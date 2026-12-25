/**
 * State files on disk: atomic writes and an inter-process lock.
 *
 * A write goes to a temporary file with a unique name (pid + random tail: two processes never write
 * the same `.tmp`), then `fsync` and `rename` over. A reader sees either the whole old file or the
 * whole new one; mode 0600 (the files hold token hashes and messages).
 *
 * The lock is a `<name>.lock` file created with `O_EXCL`: whoever creates it holds it. Inside: pid,
 * host, time and a random owner tag. The lock of a dead process (same host, pid not responding) or
 * a too old one (it's held for milliseconds, not minutes) is taken over by renaming — only one of
 * the contenders can rename a given file.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

export type StateLog = (event: string, data?: Record<string, unknown>) => void;

/** Write a whole file: unique temporary file, fsync, rename. Mode 0600. */
export function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temporary file is already gone
    }
    throw error;
  }
}

/**
 * Put a copy of a damaged file next to it; the file itself is untouched. Returns the copy's path.
 */
export function keepCorruptCopy(file: string): string {
  const copy = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(file, copy);
  return copy;
}

export class LockTimeoutError extends Error {
  constructor(
    readonly lockFile: string,
    readonly holder: string,
  ) {
    super(`state file lock ${lockFile} is held by ${holder}`);
    this.name = 'LockTimeoutError';
  }
}

export interface LockOptions {
  /** How long to wait for someone's live lock before giving up. */
  timeoutMs?: number;
  /** A lock older than this counts as abandoned even if the process seems alive. */
  staleMs?: number;
  log?: StateLog;
}

interface LockInfo {
  pid: number;
  host: string;
  at: number;
  token: string;
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

function parseLock(raw: string): LockInfo | undefined {
  try {
    const data = JSON.parse(raw) as Partial<LockInfo>;
    return typeof data.pid === 'number' &&
      typeof data.host === 'string' &&
      typeof data.at === 'number' &&
      typeof data.token === 'string'
      ? (data as LockInfo)
      : undefined;
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists, it's just someone else's.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether the lock is abandoned, and if so, take it. `true`: try to acquire again at once,
 * `false`: the lock is live, wait.
 */
function breakIfStale(lock: string, staleMs: number, log: StateLog | undefined): boolean {
  let raw: string;
  let mtime: number;
  try {
    raw = readFileSync(lock, 'utf8');
    mtime = statSync(lock).mtimeMs;
  } catch {
    return true; // already removed
  }
  const info = parseLock(raw);
  // Empty file: the owner hasn't written itself yet; take age from the file time.
  const age = Date.now() - (info?.at ?? mtime);
  const dead = info !== undefined && info.host === hostname() && !processAlive(info.pid);
  if (!dead && age < staleMs) return false;
  const aside = `${lock}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lock, aside);
  } catch {
    return true; // another collector got there first
  }
  let taken = '';
  try {
    taken = readFileSync(aside, 'utf8');
  } catch {
    // the renamed file vanished: nothing to check
  }
  if (taken !== raw) {
    // A live process took the lock between the read and the rename: put it back.
    try {
      linkSync(aside, lock);
    } catch {
      // the place is already taken by a new lock
    }
  } else {
    log?.('state_lock_broken', {
      lock,
      holder: info ? `${info.host}:${info.pid}` : 'unknown',
      ageMs: Math.round(age),
      dead,
    });
  }
  try {
    unlinkSync(aside);
  } catch {
    // already removed
  }
  return true;
}

/** Run `fn` under the inter-process lock of `file` (the lock is `file.lock`). */
export function withFileLock<T>(file: string, fn: () => T, options: LockOptions = {}): T {
  const lock = `${file}.lock`;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 30_000;
  const token = randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fd !== undefined) {
      try {
        writeSync(
          fd,
          JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now(), token }),
        );
      } finally {
        closeSync(fd);
      }
      break;
    }
    if (breakIfStale(lock, staleMs, options.log)) continue;
    if (Date.now() > deadline) {
      let holder = 'unknown';
      try {
        const info = parseLock(readFileSync(lock, 'utf8'));
        if (info) holder = `${info.host}:${info.pid}`;
      } catch {
        // the lock was removed just now
      }
      throw new LockTimeoutError(lock, holder);
    }
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    // Remove only our own: if it was taken as abandoned, leave the other one.
    try {
      if (parseLock(readFileSync(lock, 'utf8'))?.token === token) unlinkSync(lock);
    } catch {
      // the lock is already gone
    }
  }
}
