import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Git worktree отделов. Отдел временный: после закрытия от него не должно оставаться
 * worktree, но и чужую или несохранённую работу трогать нельзя. Поэтому worktree
 * приписывается отделу только при доказательстве (появился за время жизни отдела и сессия
 * отдела там была), удаляется сам только чистый и влитый, остальное решает человек.
 */

export interface Worktree {
  path: string;
  head?: string;
  /** Ветка без `refs/heads/`; нет — detached HEAD. */
  branch?: string;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  /** Главный worktree репозитория (первый в списке git). */
  main: boolean;
}

/** `git worktree list --porcelain` → записи; первая — главный worktree. */
export function parseWorktreeList(text: string): Worktree[] {
  const out: Worktree[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter(Boolean);
    const path = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
    if (!path) continue;
    const head = lines.find((l) => l.startsWith('HEAD '))?.slice('HEAD '.length);
    const ref = lines.find((l) => l.startsWith('branch '))?.slice('branch '.length);
    out.push({
      path,
      ...(head ? { head } : {}),
      ...(ref ? { branch: ref.replace(/^refs\/heads\//, '') } : {}),
      bare: lines.includes('bare'),
      locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
      prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')),
      main: out.length === 0,
    });
  }
  return out;
}

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

function git(cwd: string, args: string[]): GitResult {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: result.status === 0,
    out: result.stdout ?? '',
    err: (result.stderr ?? '').trim() || (result.error ? String(result.error) : ''),
  };
}

/** Worktree репозитория, в котором лежит папка; `undefined` — это не git (или git нет). */
export function listWorktrees(cwd: string): Worktree[] | undefined {
  if (!existsSync(cwd)) return undefined;
  const result = git(cwd, ['worktree', 'list', '--porcelain']);
  if (!result.ok) return undefined;
  const list = parseWorktreeList(result.out);
  return list.length > 0 ? list : undefined;
}

/** Путь в каноническом виде (симлинки раскрыты), если он есть на диске. */
export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Варианты написания одной папки: на macOS /tmp и /var — ссылки на /private/…. */
function spellings(dir: string): string[] {
  const out = new Set([dir, canonical(dir)]);
  for (const d of [...out]) {
    const short = d.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
    out.add(short);
  }
  return [...out];
}

/** `path` — сама папка `dir` или что-то внутри неё. */
export function within(path: string, dir: string): boolean {
  const base = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  return path === base || path.startsWith(`${base}${sep}`);
}

/** Есть ли среди путей хотя бы один в папке (в любом её написании). */
export function touches(paths: Iterable<string>, dir: string): boolean {
  const names = spellings(dir);
  for (const path of paths) if (names.some((name) => within(path, name))) return true;
  return false;
}

/** Путь из `git worktree add [опции] <путь>` в команде шелла. */
function worktreeAddTargets(command: string, cwd: string | undefined): string[] {
  const out: string[] = [];
  const tokens = command.split(/[\s;&|()]+/).filter(Boolean);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i] !== 'worktree' || tokens[i + 1] !== 'add') continue;
    for (let j = i + 2; j < tokens.length; j += 1) {
      const token = (tokens[j] ?? '').replace(/^['"]|['"]$/g, '');
      if (['-b', '-B', '--reason', '--orphan'].includes(token)) {
        j += 1;
        continue;
      }
      if (token.startsWith('-')) continue;
      const target = token.replace(/^~(?=\/|$)/, homedir());
      if (isAbsolute(target)) out.push(resolve(target));
      else if (cwd) out.push(resolve(cwd, target));
      break;
    }
  }
  return out;
}

/** Абсолютные пути в строке (аргументы инструментов: file_path, команды шелла). */
function absolutePaths(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s"'`=;|&()<>,]+/)) {
    const token = raw.replace(/^~(?=\/|$)/, homedir());
    if (token.length > 1 && isAbsolute(token)) out.push(token.replace(/[:.]+$/, ''));
  }
  return out;
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) strings(item, out);
  return out;
}

/**
 * Где сессия была по журналу Claude Code (`~/.claude/projects/…/<id>.jsonl`). `worked` — где она
 * работала: рабочие папки записей и папки, созданные `git worktree add`; `mentioned` — пути в
 * аргументах её инструментов (читала, правила, запускала там).
 */
export function journalTouched(file: string): { worked: string[]; mentioned: string[] } {
  const worked = new Set<string>();
  const mentioned = new Set<string>();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { worked: [], mentioned: [] };
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: { cwd?: unknown; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : undefined;
    if (cwd) worked.add(cwd);
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as Array<{ type?: unknown; input?: unknown }>) {
      if (part?.type !== 'tool_use') continue;
      for (const value of strings(part.input)) {
        for (const path of absolutePaths(value)) mentioned.add(path);
        for (const path of worktreeAddTargets(value, cwd)) worked.add(path);
      }
    }
  }
  return { worked: [...worked], mentioned: [...mentioned] };
}

/** Журналы сессии Claude: сам разговор и её субагенты. */
export function sessionJournals(projectDir: string, sessionId: string): string[] {
  if (!sessionId) return [];
  const out = [join(projectDir, `${sessionId}.jsonl`)].filter((f) => existsSync(f));
  const subagents = join(projectDir, sessionId, 'subagents');
  try {
    for (const name of readdirSync(subagents))
      if (name.endsWith('.jsonl')) out.push(join(subagents, name));
  } catch {
    // субагентов не было
  }
  return out;
}

/** Файл, куда сессия отдела записывает свои worktree (`report_worktree`). */
export function reportedFile(registry: string, project: string, name: string): string {
  return join(dirname(registry), 'worktrees', `${project}--${name}.json`);
}

export function readReported(registry: string, project: string, name: string): string[] {
  try {
    const list = JSON.parse(readFileSync(reportedFile(registry, project, name), 'utf8')) as unknown;
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

export function addReported(registry: string, project: string, name: string, path: string): void {
  const file = reportedFile(registry, project, name);
  const list = new Set(readReported(registry, project, name));
  list.add(path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify([...list], null, 2)}\n`, { mode: 0o600 });
}

export function dropReported(registry: string, project: string, name: string): void {
  rmSync(reportedFile(registry, project, name), { force: true });
}

/**
 * Какие worktree принадлежат закрываемому отделу. Нужны оба условия: worktree появился за время
 * жизни отдела (его нет в снимке при запуске; снимка нет — доказать нечем) и закрываемые сессии
 * там были (`mine`: работали, создали, трогали инструментами, заявили). Если там работала или
 * его создала другая сессия (`others`) — спорный: не приписываем. Главный, locked, bare и
 * пропавшие с диска не трогаем вообще.
 */
export function ownedWorktrees(input: {
  worktrees: Worktree[];
  baseline: string[] | undefined;
  mine: Iterable<string>;
  others: Iterable<string>;
}): { owned: Worktree[]; disputed: Worktree[] } {
  const owned: Worktree[] = [];
  const disputed: Worktree[] = [];
  if (!input.baseline) return { owned, disputed };
  const before = new Set(input.baseline.flatMap(spellings));
  const mine = [...input.mine];
  const others = [...input.others];
  for (const wt of input.worktrees) {
    if (wt.main || wt.locked || wt.bare || wt.prunable) continue;
    if (spellings(wt.path).some((p) => before.has(p))) continue;
    if (!touches(mine, wt.path)) continue;
    if (touches(others, wt.path)) disputed.push(wt);
    else owned.push(wt);
  }
  return { owned, disputed };
}

export interface WorktreeState {
  /** Изменённые отслеживаемые файлы (в индексе или на диске). */
  changed: number;
  /** Неотслеживаемые файлы не из .gitignore. */
  untracked: number;
  /** Коммиты HEAD, которых нет ни в одной другой ветке (локальной или удалённой). */
  unmerged: number;
  error?: string;
}

export function inspectWorktree(repo: string, wt: Worktree): WorktreeState {
  const status = git(wt.path, ['status', '--porcelain', '--untracked-files=all']);
  if (!status.ok) return { changed: 0, untracked: 0, unmerged: 0, error: status.err };
  const lines = status.out.split('\n').filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith('??')).length;
  const changed = lines.length - untracked;
  if (!wt.head) return { changed, untracked, unmerged: 0, error: 'no HEAD' };
  const refs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (!refs.ok) return { changed, untracked, unmerged: 0, error: refs.err };
  const own = wt.branch ? `refs/heads/${wt.branch}` : undefined;
  const others = refs.out.split('\n').filter((r) => r && r !== own);
  const count = git(repo, [
    'rev-list',
    '--count',
    wt.head,
    ...(others.length ? ['--not', ...others] : []),
  ]);
  if (!count.ok) return { changed, untracked, unmerged: 0, error: count.err };
  return { changed, untracked, unmerged: Number(count.out.trim()) || 0 };
}

export function isClean(state: WorktreeState): boolean {
  return !state.error && state.changed === 0 && state.untracked === 0 && state.unmerged === 0;
}

/**
 * Папки, где работает какой-нибудь процесс (его рабочая папка внутри). `undefined` — проверить
 * не удалось: тогда удалять нельзя.
 */
export function busyDirs(dirs: string[]): Set<string> | undefined {
  if (dirs.length === 0) return new Set();
  const result = spawnSync('lsof', ['-a', '-d', 'cwd', '-F', 'n'], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || !result.stdout) return undefined;
  const cwds = result.stdout
    .split('\n')
    .filter((l) => l.startsWith('n'))
    .map((l) => l.slice(1));
  return new Set(dirs.filter((dir) => touches(cwds, dir)));
}

/** Удалить чистый влитый worktree: `git worktree remove` без --force, ветку — только `-d`. */
export function removeCleanWorktree(
  repo: string,
  wt: Worktree,
): { removed: boolean; branchDeleted: boolean; error?: string } {
  const removed = git(repo, ['worktree', 'remove', wt.path]);
  if (!removed.ok) return { removed: false, branchDeleted: false, error: removed.err };
  if (!wt.branch) return { removed: true, branchDeleted: false };
  const branch = git(repo, ['branch', '-d', wt.branch]);
  return { removed: true, branchDeleted: branch.ok };
}

/**
 * Удалить worktree по подтверждению человека (работа в нём пропадёт). Проверяем заново: это
 * worktree этого репозитория, не главный, не locked, и в нём никто не работает.
 */
export function removeConfirmedWorktree(
  repo: string,
  path: string,
):
  | { ok: true; branch?: string; branchDeleted: boolean }
  | { ok: false; why: 'gone' | 'protected' | 'busy' | 'git'; error?: string } {
  const list = listWorktrees(repo);
  const wt = list?.find((w) => spellings(w.path).includes(canonical(path)) || w.path === path);
  if (!list || !wt) return { ok: false, why: 'gone' };
  if (wt.main || wt.locked || wt.bare) return { ok: false, why: 'protected' };
  const busy = busyDirs([wt.path]);
  if (!busy || busy.size > 0) return { ok: false, why: 'busy' };
  const removed = git(repo, ['worktree', 'remove', '--force', wt.path]);
  if (!removed.ok) return { ok: false, why: 'git', error: removed.err };
  // Ветку берём у самого worktree: имя из карточки могло с тех пор указывать на другое.
  if (!wt.branch) return { ok: true, branchDeleted: false };
  const deleted = git(repo, ['branch', '-D', wt.branch]);
  return { ok: true, branch: wt.branch, branchDeleted: deleted.ok };
}
