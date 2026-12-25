import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addReported,
  inspectWorktree,
  isClean,
  journalTouched,
  listWorktrees,
  ownedWorktrees,
  parseWorktreeList,
  readReported,
  removeCleanWorktree,
  removeConfirmedWorktree,
  within,
  type Worktree,
} from '../src/worktrees';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

/** A repository with one commit and a .gitignore (`ignored/`). */
function repo(): { root: string; main: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dh-wt-')));
  const main = join(root, 'repo');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, '.gitignore'), 'ignored/\n');
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'init');
  return { root, main };
}

const wtOf = (main: string, path: string): Worktree =>
  listWorktrees(main)?.find((w) => w.path === path) as Worktree;

describe('worktree list', () => {
  it('porcelain: main first, branch, detached, locked, prunable', () => {
    const list = parseWorktreeList(
      [
        'worktree /r',
        'HEAD aaa',
        'branch refs/heads/main',
        '',
        'worktree /r/.claude/worktrees/x',
        'HEAD bbb',
        'branch refs/heads/art/x',
        '',
        'worktree /w3',
        'HEAD ccc',
        'detached',
        'locked busy',
        '',
        'worktree /gone',
        'HEAD ddd',
        'detached',
        'prunable gitdir file points to non-existent location',
        '',
      ].join('\n'),
    );
    expect(list.map((w) => [w.path, w.main, w.branch, w.locked, w.prunable])).toEqual([
      ['/r', true, 'main', false, false],
      ['/r/.claude/worktrees/x', false, 'art/x', false, false],
      ['/w3', false, undefined, true, false],
      ['/gone', false, undefined, false, true],
    ]);
  });

  it('not git: undefined; a folder inside a worktree: within', () => {
    expect(listWorktrees(mkdtempSync(join(tmpdir(), 'dh-nogit-')))).toBeUndefined();
    expect(within('/r/wt/src/deep', '/r/wt')).toBe(true);
    expect(within('/r/wt', '/r/wt')).toBe(true);
    expect(within('/r/wt2', '/r/wt')).toBe(false);
    expect(within('/r', '/r/wt')).toBe(false);
  });
});

describe('session traces in the journal', () => {
  it('where it worked (cwd, git worktree add) and what the tools touched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dh-journal-'));
    const file = join(dir, 's.jsonl');
    const lines = [
      { cwd: '/r', message: { content: 'hi' } },
      {
        cwd: '/r',
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'git worktree add -b art/x ../wt-made && ls' },
            },
            { type: 'tool_use', name: 'Read', input: { file_path: '/other/wt/README.md' } },
          ],
        },
      },
      { cwd: '/r/.claude/worktrees/x/src' },
      'not json',
    ];
    writeFileSync(
      file,
      lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'),
    );
    const touched = journalTouched(file);
    expect(touched.worked).toEqual(['/r', '/wt-made', '/r/.claude/worktrees/x/src']);
    expect(touched.mentioned).toContain('/other/wt/README.md');
    expect(journalTouched(join(dir, 'none.jsonl'))).toEqual({ worked: [], mentioned: [] });
  });

  it('claimed worktrees are stored next to the registry', () => {
    const registry = join(mkdtempSync(join(tmpdir(), 'dh-reg-')), 'departments.json');
    addReported(registry, 'p', 'art-1', '/r/wt');
    addReported(registry, 'p', 'art-1', '/r/wt');
    expect(readReported(registry, 'p', 'art-1')).toEqual(['/r/wt']);
    expect(readReported(registry, 'p', 'art-2')).toEqual([]);
  });
});

describe('whose worktree', () => {
  const wt = (path: string, extra: Partial<Worktree> = {}): Worktree => ({
    path,
    bare: false,
    locked: false,
    prunable: false,
    main: false,
    ...extra,
  });
  const worktrees = [
    wt('/r', { main: true }),
    wt('/r/old'),
    wt('/r/new'),
    wt('/r/locked', { locked: true }),
    wt('/r/shared'),
    wt('/r/untouched'),
  ];

  it('appeared during the department and the department was there: theirs; otherwise leave it', () => {
    const result = ownedWorktrees({
      worktrees,
      baseline: ['/r', '/r/old'],
      mine: ['/r', '/r/old/x', '/r/new/src', '/r/locked', '/r/shared'],
      others: ['/r/shared/deep'],
    });
    expect(result.owned.map((w) => w.path)).toEqual(['/r/new']);
    expect(result.disputed.map((w) => w.path)).toEqual(['/r/shared']);
  });

  it('no snapshot taken at launch: nothing to prove with, attribute nothing', () => {
    expect(
      ownedWorktrees({ worktrees, baseline: undefined, mine: ['/r/new'], others: [] }).owned,
    ).toEqual([]);
  });
});

describe('state and removal on real git', () => {
  it('clean and merged: removed without --force, branch with -d; ignored files do not matter', () => {
    const { root, main } = repo();
    const path = join(root, 'clean');
    git(main, 'worktree', 'add', '-q', path, '-b', 'art/clean');
    mkdirSync(join(path, 'ignored'));
    writeFileSync(join(path, 'ignored', 'cache'), 'x');
    const state = inspectWorktree(main, wtOf(main, path));
    expect(state).toEqual({ changed: 0, untracked: 0, unmerged: 0 });
    expect(isClean(state)).toBe(true);
    expect(removeCleanWorktree(main, wtOf(main, path))).toEqual({
      removed: true,
      branchDeleted: true,
    });
    expect(listWorktrees(main)?.map((w) => w.path)).toEqual([main]);
    expect(git(main, 'branch', '--list', 'art/clean')).toBe('');
  });

  it('dirty, untracked files and unmerged commits are not clean', () => {
    const { root, main } = repo();
    const dirty = join(root, 'dirty');
    const fresh = join(root, 'fresh');
    const ahead = join(root, 'ahead');
    git(main, 'worktree', 'add', '-q', dirty, '-b', 'art/dirty');
    git(main, 'worktree', 'add', '-q', fresh, '-b', 'art/fresh');
    git(main, 'worktree', 'add', '-q', ahead, '-b', 'art/ahead');
    writeFileSync(join(dirty, 'a.txt'), 'changed\n');
    writeFileSync(join(fresh, 'new.txt'), 'new\n');
    writeFileSync(join(ahead, 'b.txt'), 'b\n');
    git(ahead, 'add', '.');
    git(ahead, 'commit', '-qm', 'work');
    expect(inspectWorktree(main, wtOf(main, dirty))).toEqual({
      changed: 1,
      untracked: 0,
      unmerged: 0,
    });
    expect(inspectWorktree(main, wtOf(main, fresh))).toEqual({
      changed: 0,
      untracked: 1,
      unmerged: 0,
    });
    expect(inspectWorktree(main, wtOf(main, ahead))).toEqual({
      changed: 0,
      untracked: 0,
      unmerged: 1,
    });
    // the commit was merged into main: the worktree is clean again
    git(main, 'merge', '-q', 'art/ahead');
    expect(isClean(inspectWorktree(main, wtOf(main, ahead)))).toBe(true);
  });

  it("with a person's confirmation: removed with its work; main, locked and missing ones are not", () => {
    const { root, main } = repo();
    const dirty = join(root, 'dirty');
    const locked = join(root, 'locked');
    git(main, 'worktree', 'add', '-q', dirty, '-b', 'art/dirty');
    git(main, 'worktree', 'add', '-q', locked, '-b', 'art/locked');
    git(main, 'worktree', 'lock', locked);
    writeFileSync(join(dirty, 'b.txt'), 'b\n');
    git(dirty, 'add', '.');
    git(dirty, 'commit', '-qm', 'unmerged');
    writeFileSync(join(dirty, 'c.txt'), 'c\n');
    expect(removeConfirmedWorktree(main, main)).toEqual({ ok: false, why: 'protected' });
    expect(removeConfirmedWorktree(main, locked)).toEqual({ ok: false, why: 'protected' });
    expect(removeConfirmedWorktree(main, join(root, 'nope'))).toEqual({ ok: false, why: 'gone' });
    expect(removeConfirmedWorktree(main, dirty)).toEqual({
      ok: true,
      branch: 'art/dirty',
      branchDeleted: true,
    });
    expect(listWorktrees(main)?.map((w) => w.path)).toEqual([main, locked]);
  });
});
