import { claudeProjectDir } from 'hive-server/sessions';
import { describe, expect, it } from 'vitest';
import {
  rigSeatAgent,
  defaultAgentName,
  departmentSession,
  formatDelivered,
  languageHint,
} from '../src/mcp';

describe('плагин', () => {
  it('имя агента по умолчанию — харнес и папка', () => {
    expect(defaultAgentName('codex', '/Users/x/Workspace/Demo App')).toBe('codex-demo-app');
    expect(defaultAgentName('claude', '/')).toBe('claude-session');
  });

  it('сообщение из Discord помечено автором и id', () => {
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

  it('пометка от чужого агента — информация, не задача', () => {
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

  it('язык сервера называется агенту, пока он неизвестен — молчим', () => {
    expect(languageHint('en')).toContain('Write to people in English');
    expect(languageHint('ru')).toContain('Write to people in Russian');
    expect(languageHint(undefined)).toBe('');
  });

  it('служебный текст сообщения английский, русским остаётся только слово человека', () => {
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

  it('папка транскриптов Claude и имя сессии отдела', () => {
    expect(claudeProjectDir('/Users/me/projects/demo-game', '/h')).toBe(
      '/h/.claude/projects/-Users-me-projects-demo-game',
    );
    expect(departmentSession('demo-game', 'graphics')).toBe('dh-demo-game-graphics');
  });

  it('место OpenRig по имени tmux-сессии — как у адаптера рига', () => {
    expect(rigSeatAgent('orch-lead@tl')).toBe('orch-lead.tl');
    expect(rigSeatAgent('my-session')).toBeUndefined();
  });
});
