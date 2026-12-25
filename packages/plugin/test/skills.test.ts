import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEPARTMENT_SKILL,
  newSession,
  refreshedSession,
  sessionCommand,
} from 'hive-server/sessions';
import { installClaudeSkills, installCodexSkills, skillsSource } from '../src/skills';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dis-hive-skills-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the department skill is installed with the plugin', () => {
  it('the skill lies next to the server and is described for the model', () => {
    const source = skillsSource();
    expect(source).toBeDefined();
    const skill = readFileSync(join(source!, DEPARTMENT_SKILL, 'SKILL.md'), 'utf8');
    expect(skill).toMatch(new RegExp(`^---\\nname: ${DEPARTMENT_SKILL}\\ndescription: .+\\n---`));
    expect(skill.split('\n').length).toBeLessThan(80);
  });

  it('Claude: skills-only plugin (no second MCP), the path goes into --plugin-dir', () => {
    const target = installClaudeSkills(join(temp(), 'agent-skills'))!;
    expect(existsSync(join(target, 'skills', DEPARTMENT_SKILL, 'SKILL.md'))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(target, '.claude-plugin', 'plugin.json'), 'utf8')),
    ).toMatchObject({
      name: 'dis-hive-skills',
    });
    expect(existsSync(join(target, '.mcp.json'))).toBe(false);
    const self = { command: 'node', args: ['/x/dis-hive-mcp.mjs'] };
    const dep = refreshedSession(
      newSession({ project: 'p', name: 'dev', cwd: '/w', env: {} }),
      self,
      undefined,
      target,
    );
    const cmd = sessionCommand(dep, { kind: 'new' }, 'go', self);
    expect(cmd.slice(cmd.indexOf('--plugin-dir'), cmd.indexOf('--plugin-dir') + 2)).toEqual([
      '--plugin-dir',
      target,
    ]);
    // An old registry record keeps the path when restarted without it.
    expect(refreshedSession(dep, self).pluginDir).toBe(target);
  });

  it('Codex: own folder in ~/.agents/skills, other skills untouched', () => {
    const home = temp();
    const other = join(home, '.agents', 'skills', 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'SKILL.md'), 'x');
    const dest = installCodexSkills(home)!;
    expect(dest).toBe(join(home, '.agents', 'skills', DEPARTMENT_SKILL));
    expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toContain(`name: ${DEPARTMENT_SKILL}`);
    expect(readFileSync(join(other, 'SKILL.md'), 'utf8')).toBe('x');
  });

  it('no skills next to the server: nothing is installed', () => {
    expect(skillsSource(temp())).toBeUndefined();
  });
});
