/**
 * Файлы состояния на диске: атомарная запись и межпроцессная блокировка.
 *
 * Запись — во временный файл с уникальным именем (pid + случайный хвост: два процесса не пишут в
 * один и тот же `.tmp`), `fsync` и `rename` поверх. Читатель видит либо старый файл целиком, либо
 * новый целиком; права — 0600 (в файлах хеши токенов и переписка).
 *
 * Блокировка — файл `<имя>.lock`, созданный с `O_EXCL`: кто создал, тот и держит. Внутри — pid,
 * хост, время и случайная метка владельца. Блокировку умершего процесса (тот же хост, pid не
 * отвечает) или слишком старую (держат миллисекунды, а не минуты) забирают переименованием —
 * переименовать один файл может только один из спорящих.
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

/** Записать файл целиком: уникальный временный файл, fsync, rename. Права 0600. */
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
      // временного файла уже нет
    }
    throw error;
  }
}

/** Отложить копию повреждённого файла рядом с ним; сам файл не трогаем. Возвращает путь копии. */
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
  /** Сколько ждать чужую живую блокировку, прежде чем сдаться. */
  timeoutMs?: number;
  /** Блокировка старше этого считается брошенной, даже если процесс вроде бы жив. */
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
    // EPERM — процесс есть, просто чужой.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Брошенная ли блокировка, и если да — забрать её. `true` — пробовать взять снова сразу,
 * `false` — блокировка живая, ждать.
 */
function breakIfStale(lock: string, staleMs: number, log: StateLog | undefined): boolean {
  let raw: string;
  let mtime: number;
  try {
    raw = readFileSync(lock, 'utf8');
    mtime = statSync(lock).mtimeMs;
  } catch {
    return true; // её уже сняли
  }
  const info = parseLock(raw);
  // Пустой файл — владелец ещё не успел записать о себе: возраст считаем по времени файла.
  const age = Date.now() - (info?.at ?? mtime);
  const dead = info !== undefined && info.host === hostname() && !processAlive(info.pid);
  if (!dead && age < staleMs) return false;
  const aside = `${lock}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lock, aside);
  } catch {
    return true; // другой сборщик успел первым
  }
  let taken = '';
  try {
    taken = readFileSync(aside, 'utf8');
  } catch {
    // переименованный файл исчез — нечего проверять
  }
  if (taken !== raw) {
    // Между чтением и переименованием блокировку взял живой процесс: возвращаем её на место.
    try {
      linkSync(aside, lock);
    } catch {
      // место уже занято новой блокировкой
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
    // уже убран
  }
  return true;
}

/** Выполнить `fn` под межпроцессной блокировкой файла `file` (блокировка — `file.lock`). */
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
        // блокировку сняли прямо сейчас
      }
      throw new LockTimeoutError(lock, holder);
    }
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    // Снимаем только свою: если её забрали как брошенную, чужую не трогаем.
    try {
      if (parseLock(readFileSync(lock, 'utf8'))?.token === token) unlinkSync(lock);
    } catch {
      // блокировки уже нет
    }
  }
}
