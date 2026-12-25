import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPARTMENT_SKILL } from 'hive-server/sessions';
import { VERSION } from './config.js';

/**
 * Skills installed along with the plugin (`packages/plugin/skills`). Sessions started from
 * Discord get them like this: Claude via a skills-only plugin through `--plugin-dir`, Codex from
 * the user skills folder `~/.agents/skills`, where the host service puts its own folder.
 * The Claude and Codex marketplaces get the same folder in the plugin package
 * (`scripts/bundle.mjs`).
 */

/** Skills folder next to the server: `<dist|server>/../skills` or (archive) beside it. */
export function skillsSource(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  for (const dir of [join(from, '..', 'skills'), join(from, 'skills')])
    if (existsSync(join(dir, DEPARTMENT_SKILL, 'SKILL.md'))) return dir;
  return undefined;
}

/**
 * Skills-only plugin for `claude --plugin-dir`. No `.mcp.json`: a second dis-hive in the same
 * session would connect to Hub again. Rewritten on every start so skills match the plugin.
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

/** Codex reads user skills from `~/.agents/skills`: we put only our own folder there. */
export function installCodexSkills(home = homedir(), source = skillsSource()): string | undefined {
  if (!source) return undefined;
  const dest = join(home, '.agents', 'skills', DEPARTMENT_SKILL);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(source, DEPARTMENT_SKILL), dest, { recursive: true });
  return dest;
}
