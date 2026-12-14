import { describe, expect, it } from 'vitest';
import { describeTool, parseActivity, transcriptScreen } from '../src/activity';
import { alertFor, renderOffice, shortModel, type OfficeAgent } from '../src/office';
import { isMeeting } from '../src/routing';
import { screenWaits } from '../src/terminal';

const line = (o: unknown) => JSON.stringify(o);
const assistant = (content: unknown[], stop: string | null, extra: object = {}) =>
  line({
    type: 'assistant',
    timestamp: '2026-12-14T10:00:00Z',
    message: {
      model: 'claude-sonnet-5-5',
      stop_reason: stop,
      content,
      usage: { input_tokens: 10, cache_read_input_tokens: 50_000, output_tokens: 200 },
    },
    ...extra,
  });

describe('активность по транскрипту', () => {
  it('инструмент в работе → working с описанием шага', () => {
    const a = parseActivity([
      assistant(
        [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x/src/app.ts' } }],
        'tool_use',
      ),
    ]);
    expect(a).toMatchObject({
      state: 'working',
      activity: 'правит src/app.ts',
      model: 'claude-sonnet-5-5',
    });
    expect(a.contextTokens).toBe(50_010);
  });

  it('конец хода → idle; ожидание Discord → listening', () => {
    expect(parseActivity([assistant([{ type: 'text', text: 'готово' }], 'end_turn')]).state).toBe(
      'idle',
    );
    const listening = parseActivity([
      assistant(
        [{ type: 'tool_use', id: 'w', name: 'mcp__dis-hive__wait_for_messages', input: {} }],
        'tool_use',
      ),
    ]);
    expect(listening.state).toBe('listening');
  });

  it('субагенты считаются до их результата', () => {
    const start = assistant(
      [{ type: 'tool_use', id: 'a1', name: 'Task', input: { description: 'ревью' } }],
      'tool_use',
    );
    expect(parseActivity([start]).subagents).toBe(1);
    const done = line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'a1' }] },
    });
    expect(parseActivity([start, done]).subagents).toBeUndefined();
  });

  it('описания инструментов и экран по транскрипту', () => {
    expect(describeTool('mcp__plugin_dis-hive_dis-hive__discord_post')).toBe(
      'Discord: discord post',
    );
    expect(describeTool('Bash', { description: 'Run tests' })).toBe('$ Run tests');
    const screen = transcriptScreen([assistant([{ type: 'text', text: 'Сделал' }], 'end_turn')]);
    expect(screen).toContain('● Сделал');
  });
});

describe('офис', () => {
  const agent = (patch: Partial<OfficeAgent>): OfficeAgent => ({
    name: 'a',
    owner: 'owner',
    harness: 'claude',
    lead: false,
    online: true,
    ...patch,
  });

  it('лид первым, ждущие выше работающих, сводка', () => {
    const board = renderOffice(
      'fs',
      [
        agent({ name: 'idle-one', status: { agent: 'idle-one', state: 'idle', controls: [] } }),
        agent({
          name: 'waits',
          status: { agent: 'waits', state: 'waiting', reason: 'run rm', controls: [] },
        }),
        agent({
          name: 'lead',
          lead: true,
          status: { agent: 'lead', state: 'working', activity: 'правит x', controls: [] },
        }),
        agent({ name: 'gone', online: false }),
      ],
      [{ name: 'tl', running: 0, total: 10, owner: 'owner' }],
      Date.parse('2026-12-14T12:00:00Z'),
    );
    expect(board.fields.map((f) => f.name.split(' ')[1])).toEqual([
      'lead',
      'waits',
      'idle-one',
      'gone',
    ]);
    expect(board.summary).toContain('ждут тебя 1');
    expect(board.summary).toContain('риг **tl**');
    expect(board.fields[1]?.value).toContain('run rm');
  });

  it('тревоги только на переходах', () => {
    expect(alertFor('working', 'waiting')).toBe('waiting');
    expect(alertFor('waiting', 'waiting')).toBeUndefined();
    expect(alertFor('waiting', 'working')).toBe('resolved');
    expect(alertFor(undefined, 'error')).toBe('error');
  });

  it('модель коротко', () => {
    expect(shortModel('claude-opus-5-5')).toBe('opus 5.5');
  });
});

describe('совещание и терминал', () => {
  it('совещание — по первому слову', () => {
    expect(isMeeting('Все, что по релизу?')).toBe(true);
    expect(isMeeting('совещание: статус')).toBe(true);
    expect(isMeeting('сделай всё по плану')).toBe(false);
  });

  it('диалог разрешения на экране', () => {
    expect(screenWaits('…\nDo you want to make this edit to app.ts?\n❯ 1. Yes\n  2. No')).toBe(
      'make this edit to app.ts',
    );
    expect(screenWaits('> обычный ввод')).toBeUndefined();
  });
});
