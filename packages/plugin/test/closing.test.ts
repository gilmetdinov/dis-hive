import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  claudeProjectDir,
  hasTmux,
  newSession,
  readRegistry,
  sessionAlive,
  writeRegistry,
  type ManagedSession,
} from 'hive-server/sessions';
import { addReported, listWorktrees, readReported } from 'hive-server/worktrees';
import { closeDepartment, closeTargets } from '../src/closing';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

/** Fixture: a repository, its own registry and its own "home" with Claude logs. */
function bench() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dh-close-')));
  const main = join(root, 'repo');
  const home = join(root, 'home');
  const registry = join(root, 'dis-hive', 'departments.json');
  mkdirSync(main);
  mkdirSync(home);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, '.gitignore'), 'ignored/\n');
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'init');
  const session = (name: string, extra: Partial<ManagedSession> = {}): ManagedSession => ({
    ...newSession({ project: 'p', name, cwd: main, env: {} }),
    ...extra,
  });
  /** Session log: entries with working directories and tool calls. */
  const journal = (dep: ManagedSession, entries: unknown[]) => {
    const dir = claudeProjectDir(dep.cwd, home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${dep.sessionId}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join('\n'),
    );
  };
  const add = (name: string, branch: string) => {
    const path = join(root, name);
    git(main, 'worktree', 'add', '-q', path, '-b', branch);
    return path;
  };
  return { root, main, home, registry, session, journal, add };
}

describe('whom the host service closes', () => {
  it('only department sessions: lead and manual agents skipped, other project untouched', () => {
    const list = [
      newSession({ project: 'p', name: 'art-1', dept: 'art', cwd: '/r', env: {} }),
      newSession({ project: 'p', name: 'art-2', dept: 'art', cwd: '/r', env: {} }),
      newSession({ project: 'p', name: 'lead', dept: 'art', lead: true, cwd: '/r', env: {} }),
      newSession({ project: 'p', name: 'manual', cwd: '/r', env: {} }),
      newSession({ project: 'q', name: 'art-3', dept: 'art', cwd: '/r', env: {} }),
    ];
    const whole = closeTargets(list, 'p', {
      dept: 'art',
      members: ['manual'],
      whole: true,
      reason: 'human',
    });
    expect(whole.targets.map((d) => d.name)).toEqual(['art-1', 'art-2']);
    expect(whole.skipped).toEqual(['lead', 'manual']);
    const one = closeTargets(list, 'p', {
      dept: 'art',
      members: ['art-2'],
      whole: false,
      reason: 'lead',
    });
    expect(one.targets.map((d) => d.name)).toEqual(['art-2']);
  });
});

describe('closing a department and its worktrees on real git', () => {
  it('removes clean merged ones; leaves ones with work to the person; ignores foreign ones', async () => {
    const b = bench();
    const pre = b.add('pre', 'pre');
    const base = [b.main, pre];
    const art1 = b.session('art-1', {
      dept: 'art',
      worktreeBase: base,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const art2 = b.session('art-2', {
      dept: 'art',
      worktreeBase: [...base, join(b.root, 'later')],
      startedAt: '2026-01-01T00:05:00.000Z',
    });
    const lead = b.session('lead', { lead: true, worktreeBase: base });
    const manual = b.session('manual', { worktreeBase: base });

    const clean = b.add('clean', 'art/clean');
    mkdirSync(join(clean, 'ignored'));
    writeFileSync(join(clean, 'ignored', 'cache'), 'x');
    const dirty = b.add('dirty', 'art/dirty');
    writeFileSync(join(dirty, 'a.txt'), 'changed\n');
    const fresh = b.add('fresh', 'art/fresh');
    writeFileSync(join(fresh, 'new.txt'), 'new\n');
    const ahead = b.add('ahead', 'art/ahead');
    writeFileSync(join(ahead, 'b.txt'), 'b\n');
    git(ahead, 'add', '.');
    git(ahead, 'commit', '-qm', 'not merged');
    const locked = b.add('locked', 'art/locked');
    git(b.main, 'worktree', 'lock', locked);
    const nobody = b.add('nobody', 'other/nobody');
    const shared = b.add('shared', 'art/shared');
    const deep = b.add('deep', 'art/deep');
    mkdirSync(join(deep, 'src', 'deep'), { recursive: true });
    const reported = b.add('reported', 'art/reported');
    const made = join(b.root, 'made');

    b.journal(art1, [
      { cwd: b.main },
      { cwd: clean },
      { cwd: dirty },
      { cwd: `${pre}/sub` },
      {
        cwd: b.main,
        message: {
          content: [
            { type: 'tool_use', name: 'Edit', input: { file_path: join(fresh, 'new.txt') } },
            { type: 'tool_use', name: 'Bash', input: { command: `cd ${ahead} && git commit` } },
            { type: 'tool_use', name: 'Bash', input: { command: `git worktree lock ${locked}` } },
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'git worktree add ../made -b art/made' },
            },
          ],
        },
      },
    ]);
    b.journal(art2, [{ cwd: join(deep, 'src', 'deep') }, { cwd: shared }]);
    // A manual agent worked in shared: disputed; the lead only read files of deep: not a dispute.
    b.journal(manual, [{ cwd: shared }]);
    b.journal(lead, [
      {
        cwd: b.main,
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: join(deep, 'x.ts') } }],
        },
      },
    ]);
    git(b.main, 'worktree', 'add', '-q', made, '-b', 'art/made');
    writeRegistry([art1, art2, lead, manual], b.registry);
    addReported(b.registry, 'p', 'art-2', reported);

    const stopped: string[] = [];
    const { report, stopFailed } = await closeDepartment(
      'p',
      { dept: 'art', members: ['lead'], whole: true, reason: 'goal_done' },
      { registry: b.registry, home: b.home, stop: (d) => stopped.push(d.name), settleMs: 500 },
    );

    expect(stopFailed).toEqual([]);
    expect(stopped).toEqual(['art-1', 'art-2']);
    expect(report.stopped).toEqual(['art-1', 'art-2']);
    expect(report.skipped).toEqual(['lead']);
    expect(readRegistry(b.registry).map((d) => d.name)).toEqual(['lead', 'manual']);
    expect(readReported(b.registry, 'p', 'art-2')).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.removed.map((w) => [w.path, w.branch, w.branchDeleted]).sort()).toEqual(
      [
        [clean, 'art/clean', true],
        [deep, 'art/deep', true],
        [made, 'art/made', true],
        [reported, 'art/reported', true],
      ].sort(),
    );
    expect(
      [...report.kept]
        .sort((x, y) => x.path.localeCompare(y.path))
        .map((w) => ({
          path: w.path,
          changed: w.changed,
          untracked: w.untracked,
          unmerged: w.unmerged,
          busy: w.busy,
        })),
    ).toEqual([
      { path: ahead, changed: 0, untracked: 0, unmerged: 1, busy: false },
      { path: dirty, changed: 1, untracked: 0, unmerged: 0, busy: false },
      { path: fresh, changed: 0, untracked: 1, unmerged: 0, busy: false },
    ]);
    const left = listWorktrees(b.main)?.map((w) => w.path) ?? [];
    expect(left.sort()).toEqual([b.main, pre, dirty, fresh, ahead, locked, nobody, shared].sort());
    for (const path of [clean, deep, made, reported]) expect(existsSync(path)).toBe(false);
    expect(git(b.main, 'branch', '--list', '--format=%(refname:short)', 'art/ahead').trim()).toBe(
      'art/ahead',
    );

    // Repeating the same close is safe: they are gone from the registry, so nothing happens.
    const again = await closeDepartment(
      'p',
      { dept: 'art', members: [], whole: true, reason: 'goal_done' },
      { registry: b.registry, home: b.home, stop: (d) => stopped.push(d.name), settleMs: 500 },
    );
    expect(again.report.stopped).toEqual([]);
    expect(listWorktrees(b.main)).toHaveLength(8);
  });

  it('a process still runs in the worktree: keeps it with a note instead of deleting', async () => {
    const b = bench();
    const art = b.session('art-1', { dept: 'art', worktreeBase: [b.main] });
    const clean = b.add('clean', 'art/clean');
    b.journal(art, [{ cwd: clean }]);
    writeRegistry([art], b.registry);
    const child = spawn('sleep', ['30'], { cwd: clean, stdio: 'ignore' });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { report } = await closeDepartment(
        'p',
        { dept: 'art', members: [], whole: true, reason: 'human' },
        { registry: b.registry, home: b.home, stop: () => undefined, settleMs: 500 },
      );
      expect(report.removed).toEqual([]);
      expect(report.kept).toMatchObject([{ path: clean, busy: true, changed: 0, unmerged: 0 }]);
      expect(existsSync(clean)).toBe(true);
    } finally {
      child.kill();
    }
  });

  it('project without git: sessions close, nothing about worktrees', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dh-nogit-')));
    const registry = join(dir, 'reg', 'departments.json');
    const dep = newSession({ project: 'p', name: 'art-1', dept: 'art', cwd: dir, env: {} });
    writeRegistry([dep], registry);
    const { report } = await closeDepartment(
      'p',
      { dept: 'art', members: [], whole: true, reason: 'orphan' },
      { registry, home: dir, stop: () => undefined },
    );
    expect(report).toEqual({ stopped: ['art-1'], skipped: [], removed: [], kept: [], errors: [] });
  });
});

/** Live check on tmux: a harmless `sleep`, a separate registry, own session names. */
describe.skipIf(!hasTmux())('live closing on tmux', () => {
  const project = `closetest${process.pid}`;
  const started: string[] = [];
  afterAll(() => {
    for (const name of started) spawnSync('tmux', ['kill-session', '-t', `=${name}`]);
  });

  it('department sessions stopped and removed from registry; lead and manual agent alive', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dh-live-')));
    const registry = join(dir, 'dis-hive', 'departments.json');
    const make = (name: string, extra: Partial<ManagedSession> = {}) => {
      const dep = { ...newSession({ project, name, cwd: dir, env: {} }), ...extra };
      expect(dep.session.startsWith('dis-hive-')).toBe(false);
      execFileSync('tmux', ['new-session', '-d', '-s', dep.session, '-c', dir, 'sleep', '600']);
      started.push(dep.session);
      return dep;
    };
    const deps = [
      make('art-1', { dept: 'art' }),
      make('art-2', { dept: 'art' }),
      make('lead', { lead: true }),
      make('manual'),
    ];
    writeRegistry(deps, registry);
    for (const dep of deps) expect(sessionAlive(dep.session)).toBe(true);

    const { report, stopFailed } = await closeDepartment(
      project,
      { dept: 'art', members: ['lead', 'manual'], whole: true, reason: 'human' },
      { registry, home: dir },
    );
    expect(stopFailed).toEqual([]);
    expect(report.stopped).toEqual(['art-1', 'art-2']);
    expect(report.skipped).toEqual(['lead', 'manual']);
    const [art1, art2, lead, manual] = deps;
    expect(sessionAlive(art1!.session)).toBe(false);
    expect(sessionAlive(art2!.session)).toBe(false);
    expect(sessionAlive(lead!.session)).toBe(true);
    expect(sessionAlive(manual!.session)).toBe(true);
    expect(readRegistry(registry).map((d) => d.name)).toEqual(['lead', 'manual']);
  });
});
