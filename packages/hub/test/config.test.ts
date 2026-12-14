import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatIssues } from 'core';
import { loadHubConfig, parseHubConfig } from '../src/config';

const hubExample = fileURLToPath(new URL('../../../examples/hub.yaml', import.meta.url));

const validHub = `
discord:
  guildId: g1
projects:
  - id: proj-x
    name: Проект X
    transports: [hub]
    defaultMode: inject
limits:
  bus:
    messagesPerMinute: 30
    chainDepth: 3
    forksPerTask: 2
    roundsBeforeDecisions: 5
  queueTtlMinutes: 1440
  usage:
    timezone: Asia/Yerevan
    staleAfterMinutes: 15
`;

function issuesOf(text: string): string[] {
  const result = parseHubConfig(text);
  expect(result.ok).toBe(false);
  return result.ok ? [] : formatIssues(result.issues).split('\n');
}

describe('hub.yaml', () => {
  it('принимает пример из examples/', () => {
    const result = loadHubConfig(hubExample);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.discord.guildId).toBe('<discord-guild-id>');
    expect(result.config.projects[0]?.departments.map((d) => d.name)).toEqual([
      'Lead',
      'Backend',
      'DevOps',
    ]);
    expect(result.config.limits.usage.timezone).toBe('Asia/Yerevan');
  });

  it('подставляет пустой список департаментов', () => {
    const result = parseHubConfig(validHub);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.projects[0]?.departments).toEqual([]);
  });

  it('ловит опечатку в имени поля', () => {
    const text = issuesOf(validHub.replace('guildId', 'guildID')).join('\n');
    expect(text).toContain('guildID');
    expect(text).toContain('Unrecognized key');
  });

  it('ловит неизвестный транспорт', () => {
    const lines = issuesOf(validHub.replace('[hub]', '[telegram]'));
    expect(lines[0]).toContain('projects.0.transports.0');
  });

  it('ловит повтор project id', () => {
    const duplicated = validHub.replace(
      '    defaultMode: inject',
      `    defaultMode: inject
  - id: proj-x
    name: Копия
    transports: [hub]
    defaultMode: inject`,
    );
    const lines = issuesOf(duplicated);
    expect(lines.join('\n')).toContain('id проекта повторяется: proj-x');
  });

  it('ловит неизвестный часовой пояс', () => {
    const lines = issuesOf(validHub.replace('Asia/Yerevan', 'Mars/Base'));
    expect(lines.join('\n')).toContain('limits.usage.timezone: неизвестный часовой пояс');
  });

  it('ловит пустой список транспортов', () => {
    expect(issuesOf(validHub.replace('[hub]', '[]')).join('\n')).toContain('projects.0.transports');
  });

  it('ловит неположительные лимиты', () => {
    const lines = issuesOf(validHub.replace('messagesPerMinute: 30', 'messagesPerMinute: 0'));
    expect(lines.join('\n')).toContain('limits.bus.messagesPerMinute');
  });

  it('сообщает о битом YAML', () => {
    const result = parseHubConfig('projects: [');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.path).toBe('(yaml)');
  });

  it('сообщает о недостающем файле', () => {
    const result = loadHubConfig('/nonexistent/hub.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.path).toBe('(file)');
  });
});
