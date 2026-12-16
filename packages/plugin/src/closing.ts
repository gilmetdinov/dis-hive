import {
  REGISTRY_FILE,
  claudeProjectDir,
  readRegistry,
  removeSession,
  stopSession,
  type ManagedSession,
} from 'hive-server/sessions';
import {
  busyDirs,
  canonical,
  dropReported,
  inspectWorktree,
  isClean,
  journalTouched,
  listWorktrees,
  ownedWorktrees,
  readReported,
  removeCleanWorktree,
  sessionJournals,
  within,
  type Worktree,
} from 'hive-server/worktrees';
import type { CloseReport, CloseRequest, KeptWorktree } from 'hive-server/wire';

/**
 * Закрытие отдела на компьютере владельца (сервис запуска по приказу Hub): остановить сессии,
 * убрать записи реестра, прибрать worktree, которые доказуемо принадлежат отделу.
 * Повтор безопасен: кого уже нет в реестре — того и не трогаем.
 */

export interface CloseOptions {
  registry?: string;
  home?: string;
  /** Остановить сессию (по умолчанию — убить её tmux-сессию). */
  stop?: (dep: ManagedSession) => void;
  /** Сколько ждать, пока процессы закрытых сессий уйдут из worktree, мс. */
  settleMs?: number;
}

/** Кого закрываем: сессии отдела (метка отдела, не лид); остальных из просьбы — не трогаем. */
export function closeTargets(
  list: ManagedSession[],
  project: string,
  req: CloseRequest,
): { targets: ManagedSession[]; skipped: string[] } {
  const wanted = list.filter(
    (d) =>
      d.project === project && (req.members.includes(d.name) || (req.whole && d.dept === req.dept)),
  );
  const targets = wanted.filter((d) => Boolean(d.dept) && !d.lead);
  const skipped = wanted.filter((d) => !targets.includes(d)).map((d) => d.name);
  return { targets, skipped };
}

/**
 * Где бывала сессия: папка запуска, заявленные worktree и журналы (сам разговор и субагенты).
 * `strong` — только где она работала или что создала: так считаются чужие сессии, чтобы лид,
 * прочитавший файлы отдела, не делал worktree отдела спорным.
 */
export function sessionTraces(
  dep: ManagedSession,
  registry: string,
  home?: string,
  strong = false,
): string[] {
  const journals = sessionJournals(claudeProjectDir(dep.cwd, home), dep.sessionId).map(
    journalTouched,
  );
  return [
    canonical(dep.cwd),
    ...readReported(registry, dep.project, dep.name),
    ...journals.flatMap((j) => (strong ? j.worked : [...j.worked, ...j.mentioned])),
  ];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Подождать, пока в папках не останется процессов (или выйдет время); `undefined` — не проверить. */
async function idle(dirs: string[], ms: number): Promise<Set<string> | undefined> {
  const until = Date.now() + ms;
  let busy = busyDirs(dirs);
  while (busy && busy.size > 0 && Date.now() < until) {
    await sleep(500);
    busy = busyDirs(dirs);
  }
  return busy;
}

interface RepoGroup {
  repo: string;
  members: ManagedSession[];
  mine: string[];
}

export async function closeDepartment(
  project: string,
  req: CloseRequest,
  options: CloseOptions = {},
): Promise<{ report: CloseReport; stopFailed: string[] }> {
  const registry = options.registry ?? REGISTRY_FILE;
  const { targets, skipped } = closeTargets(readRegistry(registry), project, req);

  // Следы и репозитории — до остановки: заявленные worktree лежат рядом с реестром.
  const repos = new Map<string, RepoGroup>();
  for (const dep of targets) {
    const repo = listWorktrees(dep.cwd)?.[0]?.path;
    if (!repo) continue;
    const group = repos.get(repo) ?? { repo, members: [], mine: [] };
    group.members.push(dep);
    group.mine.push(...sessionTraces(dep, registry, options.home));
    repos.set(repo, group);
  }

  const stopped: string[] = [];
  const stopFailed: string[] = [];
  const errors: string[] = [];
  for (const dep of targets) {
    try {
      (options.stop ?? stopSession)(dep);
      removeSession(dep.project, dep.name, registry);
      dropReported(registry, dep.project, dep.name);
      stopped.push(dep.name);
    } catch (error) {
      stopFailed.push(dep.name);
      errors.push(`${dep.name}: ${String(error).slice(0, 200)}`);
    }
  }

  const removed: CloseReport['removed'] = [];
  const kept: KeptWorktree[] = [];
  const remaining = readRegistry(registry);
  for (const group of repos.values()) {
    const worktrees = listWorktrees(group.repo);
    if (!worktrees) continue;
    // Отдел жил с запуска самого раннего сотрудника, у которого есть снимок.
    const baseline = [...group.members]
      .filter((d) => d.worktreeBase)
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0]?.worktreeBase;
    const inRepo = (dep: ManagedSession) =>
      worktrees.some((w) => within(canonical(dep.cwd), w.path));
    const others = remaining
      .filter(inRepo)
      .flatMap((dep) => sessionTraces(dep, registry, options.home, true));
    const { owned } = ownedWorktrees({ worktrees, baseline, mine: group.mine, others });
    if (owned.length === 0) continue;
    const busy = await idle(
      owned.map((w) => w.path),
      options.settleMs ?? 10_000,
    );
    for (const wt of owned) {
      const state = inspectWorktree(group.repo, wt);
      if (state.error) {
        errors.push(`${wt.path}: ${state.error.slice(0, 200)}`);
        continue;
      }
      const occupied = !busy || busy.has(wt.path);
      if (!occupied && isClean(state)) {
        const result = removeCleanWorktree(group.repo, wt);
        if (result.removed) {
          removed.push({
            path: wt.path,
            ...(wt.branch ? { branch: wt.branch } : {}),
            branchDeleted: result.branchDeleted,
          });
          continue;
        }
        errors.push(`${wt.path}: ${(result.error ?? '').slice(0, 200)}`);
      }
      kept.push(keptOf(group.repo, wt, state, occupied));
    }
  }
  return { report: { stopped, skipped, removed, kept, errors }, stopFailed };
}

function keptOf(
  repo: string,
  wt: Worktree,
  state: { changed: number; untracked: number; unmerged: number },
  busy: boolean,
): KeptWorktree {
  return {
    repo,
    path: wt.path,
    ...(wt.branch ? { branch: wt.branch } : {}),
    changed: state.changed,
    untracked: state.untracked,
    unmerged: state.unmerged,
    busy,
  };
}
