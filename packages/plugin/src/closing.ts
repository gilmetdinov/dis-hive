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
 * Closing a department on the owner's computer (host service, on Hub's order): stop sessions,
 * remove registry records, clean up worktrees that provably belong to the department.
 * Safe to repeat: whoever is no longer in the registry is left alone.
 */

export interface CloseOptions {
  registry?: string;
  home?: string;
  /** Stop a session (by default, kill its tmux session). */
  stop?: (dep: ManagedSession) => void;
  /** How long to wait for the closed sessions' processes to leave a worktree, ms. */
  settleMs?: number;
}

/** Who gets closed: the department's sessions (department label, not the lead); others stay. */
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
 * Where a session has been: launch folder, declared worktrees and logs (itself and subagents).
 * `strong` is only where it worked or what it created: other sessions are judged by that, so a
 * lead that read a department's files does not make the department's worktree disputed.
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

/** Wait until no processes remain in the folders (or time runs out); `undefined`: can't check. */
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

  // Traces and repositories before stopping: declared worktrees lie next to the registry.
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
    // The department has lived since the launch of its earliest member that has a snapshot.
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
