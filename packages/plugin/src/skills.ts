import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPARTMENT_SKILL } from 'hive-server/sessions';
import { VERSION } from './config.js';

/**
 * Скиллы, которые ставятся вместе с плагином (`packages/plugin/skills`). Сессии, запущенные из
 * Discord, получают их так: Claude — плагином только со скиллами через `--plugin-dir`, Codex — из
 * пользовательской папки скиллов `~/.agents/skills`, куда сервис запуска кладёт свою папку.
 * Маркетплейсы Claude и Codex получают ту же папку в пакете плагина (`scripts/bundle.mjs`).
 */

/** Папка скиллов рядом с сервером: `<dist|server>/../skills` или (архив) рядом с ним. */
export function skillsSource(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  for (const dir of [join(from, '..', 'skills'), join(from, 'skills')])
    if (existsSync(join(dir, DEPARTMENT_SKILL, 'SKILL.md'))) return dir;
  return undefined;
}

/**
 * Плагин только со скиллами для `claude --plugin-dir`. Без `.mcp.json`: второй dis-hive в той же
 * сессии подключился бы к Hub ещё раз. Пишется заново при каждом старте — скиллы как у плагина.
 */
export function installClaudeSkills(target: string, source = skillsSource()): string | undefined {
  if (!source) return undefined;
  mkdirSync(join(target, '.claude-plugin'), { recursive: true });
  writeFileSync(
    join(target, '.claude-plugin', 'plugin.json'),
    `${JSON.stringify(
      {
        name: 'dis-hive-skills',
        version: VERSION,
        description: 'How agents work in dis-hive departments',
      },
      null,
      2,
    )}\n`,
  );
  rmSync(join(target, 'skills'), { recursive: true, force: true });
  cpSync(source, join(target, 'skills'), { recursive: true });
  return target;
}

/** Codex читает скиллы пользователя из `~/.agents/skills`: кладём туда только свою папку. */
export function installCodexSkills(home = homedir(), source = skillsSource()): string | undefined {
  if (!source) return undefined;
  const dest = join(home, '.agents', 'skills', DEPARTMENT_SKILL);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(source, DEPARTMENT_SKILL), dest, { recursive: true });
  return dest;
}
