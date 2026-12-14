import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Управляемая компакция OpenRig: `<проект>/.openrig/compaction/preparation/<seat>/<attempt>/COMPACTION-STATE.json`,
 * `phase != done` и дедлайн (+10 мин) не истёк — окно открыто. Проект ищем вверх от cwd места.
 * Только чтение.
 */
export function managedCompactionActive(
  seatId: string,
  cwd: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!cwd) return false;
  let dir = cwd;
  let root: string | undefined;
  for (;;) {
    const candidate = join(dir, '.openrig', 'compaction', 'preparation', seatId);
    if (existsSync(candidate)) {
      root = candidate;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  let newest: { file: string; mtime: number } | undefined;
  try {
    for (const attempt of readdirSync(root)) {
      const file = join(root, attempt, 'COMPACTION-STATE.json');
      try {
        const mtime = statSync(file).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file, mtime };
      } catch {
        // попытка без файла состояния
      }
    }
    if (!newest) return false;
    const state = JSON.parse(readFileSync(newest.file, 'utf8')) as {
      phase?: unknown;
      deadlineAt?: unknown;
    };
    const phase = typeof state.phase === 'string' ? state.phase : 'done';
    const deadline = typeof state.deadlineAt === 'number' ? state.deadlineAt : 0;
    return phase !== 'done' && (deadline === 0 || nowMs < deadline + 600_000);
  } catch {
    return false;
  }
}
