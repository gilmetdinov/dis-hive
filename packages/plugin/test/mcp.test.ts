import { claudeProjectDir } from 'hive-server/sessions';
import { describe, expect, it } from 'vitest';
import {
  rigSeatAgent,
  defaultAgentName,
  departmentSession,
  formatDelivered,
  languageHint,
} from '../src/mcp';

describe('plugin', () => {
  it('default agent name is harness and folder', () => {
    expect(defaultAgentName('codex', '/Users/x/Workspace/Demo App')).toBe('codex-demo-app');
    expect(defaultAgentName('claude', '/')).toBe('claude-session');
  });

  it('a Discord message is marked with author and id', () => {
    const text = formatDelivered({
      id: '123',
      kind: 'human',
      author: 'owner',
      authorId: '1',
      text: 'привет',
      channel: 'demo-app-work',
    });
    expect(text).toContain('owner (Discord #demo-app-work)');
    expect(text).toContain('id 123');
  });

  it("a note from another owner's agent is information, not a task", () => {
    const text = formatDelivered({
      id: 'note-1',
      kind: 'note',
      author: 'astra · друг',
      authorId: '2',
      text: 'API отдаёт цены в центах',
      channel: 'note',
    });
    expect(text).toContain('FYI');
    expect(text).toContain('NOT a task');
  });

  it('the server language is told to the agent; nothing while unknown', () => {
    expect(languageHint('en')).toContain('Write to people in English');
    expect(languageHint('ru')).toContain('Write to people in Russian');
    expect(languageHint(undefined)).toBe('');
  });

  it("service text of a message is English, only the person's words stay Russian", () => {
    const text = formatDelivered({
      id: '1',
      kind: 'human',
      author: 'owner',
      authorId: '1',
      text: 'привет',
      channel: 'chat',
    });
    expect(text.replace('привет', '')).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('Claude transcript folder and department session name', () => {
    expect(claudeProjectDir('/Users/me/projects/demo-game', '/h')).toBe(
      '/h/.claude/projects/-Users-me-projects-demo-game',
    );
    expect(departmentSession('demo-game', 'graphics')).toBe('dh-demo-game-graphics');
  });

  it('OpenRig seat from the tmux session name, same as in rig-adapter', () => {
    expect(rigSeatAgent('orch-lead@tl')).toBe('orch-lead.tl');
    expect(rigSeatAgent('my-session')).toBeUndefined();
  });
});
