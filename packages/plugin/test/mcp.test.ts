import { describe, expect, it } from 'vitest';
import { defaultAgentName, formatDelivered } from '../src/mcp';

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
});
