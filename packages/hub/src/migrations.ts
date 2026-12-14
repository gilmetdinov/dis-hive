import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';

/** Миграции лежат рядом с пакетом: и из `src` в vitest, и из `dist` в собранном виде. */
export const defaultMigrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));

const MIGRATION_RE = /^(\d+)_.+\.sql$/;

export interface MigrationResult {
  /** Версии, применённые в этом вызове (по возрастанию). */
  applied: number[];
  /** Итоговая версия схемы. */
  version: number;
}

/**
 * Применяет ещё не применённые миграции `NNN_*.sql` по возрастанию номера.
 * Версия хранится в `PRAGMA user_version`; повторный запуск ничего не делает.
 * Каждая миграция — в своей транзакции: частично применённой не бывает.
 */
export function runMigrations(db: Db, dir = defaultMigrationsDir): MigrationResult {
  const files = readdirSync(dir)
    .map((name) => {
      const match = MIGRATION_RE.exec(name);
      return match ? { name, version: Number(match[1]) } : null;
    })
    .filter((entry): entry is { name: string; version: number } => entry !== null)
    .sort((a, b) => a.version - b.version);

  const current = db.pragma('user_version', { simple: true }) as number;
  const applied: number[] = [];

  for (const file of files) {
    if (file.version <= current) continue;
    const sql = readFileSync(join(dir, file.name), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.pragma(`user_version = ${file.version}`);
      db.exec('COMMIT');
      applied.push(file.version);
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file.name} failed: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  return { applied, version: db.pragma('user_version', { simple: true }) as number };
}
