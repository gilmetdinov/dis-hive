import { describe, expect, it } from 'vitest';
import { actText, describeTool, parseActivity, transcriptScreen } from '../src/activity';
import { messages, renderCode } from '../src/i18n';
import { detailsText, renderOffice, shortModel, type OfficeAgent } from '../src/office';
import { isMeeting } from '../src/routing';
import { screenDialog, screenWaits, backgroundTasks } from '../src/terminal';

const ru = messages('ru');
const en = messages('en');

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

describe('activity from the transcript', () => {
  it('a tool in progress → working with a step description', () => {
    const a = parseActivity([
      assistant(
        [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x/src/app.ts' } }],
        'tool_use',
      ),
    ]);
    expect(a).toMatchObject({
      state: 'working',
      activity: 'editing src/app.ts',
      act: { code: 'act.edit', params: { file: 'src/app.ts' } },
      model: 'claude-sonnet-5-5',
    });
    expect(a.contextTokens).toBe(50_010);
  });

  it('end of turn → idle; waiting on Discord → listening', () => {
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

  it('an interrupted session is not working, it is stopped', () => {
    const step = assistant([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], 'tool_use');
    const stop = line({
      type: 'user',
      message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
    });
    expect(parseActivity([step, stop])).toMatchObject({ state: 'idle' });
    expect(parseActivity([step, stop]).activity).toBeUndefined();
  });

  it('subagents are counted until their result', () => {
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

  it('tool descriptions and the screen from the transcript', () => {
    const post = describeTool('mcp__plugin_dis-hive_dis-hive__discord_post');
    expect(post).toEqual({ code: 'act.post', params: {} });
    expect(renderCode(ru.codes, post.code, post.params)).toBe('пишет в Discord');
    expect(actText(post)).toBe('writing to Discord');
    const bash = describeTool('Bash', { description: 'Run tests' });
    expect(bash).toEqual({ code: 'act.bash', params: { what: 'Run tests' } });
    expect(renderCode(ru.codes, bash.code, bash.params)).toBe('выполняет: Run tests');
    const screen = transcriptScreen([assistant([{ type: 'text', text: 'Сделал' }], 'end_turn')]);
    expect(screen).toContain('● Сделал');
  });
});

describe('office', () => {
  const agent = (patch: Partial<OfficeAgent>): OfficeAgent => ({
    name: 'a',
    owner: 'owner',
    harness: 'claude',
    lead: false,
    online: true,
    ...patch,
  });

  it('lead first, waiting above working, summary', () => {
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
      [],
      new Map(),
      ru,
    );
    const names = [...board.description.matchAll(/\*\*([a-z-]+)\*\*/g)].map((m) => m[1]);
    expect(names.slice(0, 4)).toEqual(['lead', 'waits', 'idle-one', 'gone']);
    expect(board.description).toContain('ждут тебя 1');
    expect(board.description).toContain('Команда OpenRig **tl**: выключена');
    expect(board.description).toContain('**lead** · главный — правит x');
    expect(board.description).toContain('**gone** · 1 сотрудник — не подключён');
    expect(board.description).not.toMatch(/контекст|opus|claude/);
  });

  it('a department is a group: working count, subagents, grant, total parallelism', () => {
    const on = (name: string, state: 'working' | 'idle', patch: Partial<OfficeAgent> = {}) =>
      agent({ name, dept: 'combat', status: { agent: name, state, controls: [] }, ...patch });
    const agents = [
      on('lead', 'working', { lead: true }),
      on('combat-1', 'working', {
        subagents: [
          { task: 'прогон тестов', model: 'sonnet', since: 1 },
          { task: 'поиск', model: 'sonnet', since: 2 },
          { task: 'сводка', model: 'haiku', since: 3 },
        ],
      }),
      on('combat-2', 'working'),
      on('combat-3', 'idle'),
      on('ui', 'idle', { dept: 'ui' }),
    ];
    const text = renderOffice(
      'fs',
      agents,
      [],
      0,
      [],
      new Map([['combat', '~2% из 6%']]),
      ru,
    ).description;
    expect(text).toContain('⚡ **Сейчас параллельно: 6** — 3 сессии + 3 субагента');
    expect(text).toContain('2 отдела · 5 сессий');
    expect(text).toContain(
      '**Отдел combat** · 3 сотрудника, работают 2 · 🤖 3 субагента · ~2% из 6%',
    );
    expect(text).toContain('> 🟢 **combat-1** · 🤖 3 субагента (sonnet ×2, haiku)');
    expect(text).toContain('⚪ **ui** · 1 сотрудник');
    expect(detailsText(agents, 0, ru)).toContain('> 🤖 прогон тестов — sonnet');
  });

  it('many departments fit into a Discord message', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      agent({ name: `team${Math.floor(i / 6)}-${i}`, dept: `team${Math.floor(i / 6)}` }),
    );
    const { description } = renderOffice('fs', many, [], 0, [], new Map(), ru);
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description).toContain('60 сессий');
    expect(detailsText(many, 0, ru).length).toBeLessThanOrEqual(4096);
  });

  it('an empty office explains what to do', () => {
    expect(renderOffice('fs', [], [], 0, [], new Map(), ru).description).toContain(
      'Запустить агента',
    );
  });

  it('details: model and memory in plain words', () => {
    const text = detailsText(
      [
        agent({
          name: 'lead',
          managed: true,
          status: {
            agent: 'lead',
            state: 'idle',
            model: 'claude-opus-5-5',
            contextPct: 41,
            controls: [],
          },
        }),
      ],
      0,
      ru,
    );
    expect(text).toContain('модель opus 5.5');
    expect(text).toContain('память разговора занята на 41%');
    expect(text).toContain('запущен из Discord');
  });

  it('board in English: the same lines, not a single Russian letter', () => {
    const on = (name: string, state: 'working' | 'idle', patch: Partial<OfficeAgent> = {}) =>
      agent({ name, dept: 'combat', status: { agent: name, state, controls: [] }, ...patch });
    const agents = [
      on('lead', 'working', { lead: true }),
      on('combat-1', 'working', {
        subagents: [{ task: 'tests', model: 'sonnet', since: 1 }],
      }),
      on('combat-2', 'idle'),
      agent({ name: 'gone', online: false }),
    ];
    const text = renderOffice(
      'fs',
      agents,
      [{ name: 'tl', running: 0, total: 3, owner: 'owner' }],
      0,
      [],
      new Map([['combat', '~2% of 6%']]),
      en,
    );
    expect(text.description).toContain('Running in parallel');
    expect(text.description).toContain('Department combat');
    expect(text.description).toContain('OpenRig team **tl**: off');
    expect(`${text.title} ${text.description} ${detailsText(agents, 0, en)}`).not.toMatch(
      /[А-Яа-яЁё]/,
    );
    expect(renderOffice('fs', [], [], 0, [], new Map(), en).description).toContain(
      'Start an agent',
    );
  });

  it('short model name', () => {
    expect(shortModel('claude-opus-5-5')).toBe('opus 5.5');
  });
});

describe('meeting and terminal', () => {
  it('a meeting is detected by the first word', () => {
    expect(isMeeting('Все, что по релизу?')).toBe(true);
    expect(isMeeting('совещание: статус')).toBe(true);
    expect(isMeeting('сделай всё по плану')).toBe(false);
    expect(isMeeting('Everyone, status please')).toBe(true);
    expect(isMeeting('all hands: release plan')).toBe(true);
    expect(isMeeting('meeting — status')).toBe(true);
    expect(isMeeting('allow me to continue')).toBe(false);
  });

  it('permission dialog on screen', () => {
    expect(screenWaits('…\nDo you want to make this edit to app.ts?\n❯ 1. Yes\n  2. No')).toBe(
      'make this edit to app.ts',
    );
    expect(screenWaits('> обычный ввод')).toBeUndefined();
  });

  it('unnumbered menu: folder trust', () => {
    const dialog = screenDialog(
      [
        ' Accessing workspace:',
        ' /Users/me/game',
        " Quick safety check: take a moment to review what's in this folder first.",
        ' ❯ No, exit',
        '   Yes, I trust this folder',
        ' enter to confirm · esc to cancel',
      ].join('\n'),
    );
    expect(dialog?.reason).toBe('whether to trust the project folder');
    expect(dialog?.reasonCode).toEqual({ code: 'dialog.trust', params: {} });
    expect(renderCode(ru.codes, 'dialog.trust', {})).toBe('доверять ли папке проекта');
    expect(dialog?.options).toEqual([
      { key: 'p0', label: 'No, exit' },
      { key: 'p1', label: 'Yes, I trust this folder' },
    ]);
    expect(dialog?.question).toContain('/Users/me/game');
  });

  it('question and options from the dialog frame', () => {
    const dialog = screenDialog(
      [
        '╭──────────────────────────────╮',
        '│ Bash command                 │',
        '│   rm -rf old-levels          │',
        '│ Do you want to proceed?      │',
        '│ ❯ 1. Yes                     │',
        "│   2. Yes, and don't ask again │",
        '│   3. No (esc)                │',
        '╰──────────────────────────────╯',
      ].join('\n'),
    );
    expect(dialog?.options.map((o) => o.key)).toEqual(['1', '2', '3']);
    expect(dialog?.options[2]?.label).toBe('No (esc)');
    expect(dialog?.question).toContain('rm -rf old-levels');
    expect(dialog?.question).toContain('Do you want to proceed?');
  });
});

describe('background tasks from the screen', () => {
  it('counts the Claude and Codex footer, not the answer totals', () => {
    const claude = [
      '✻ Crunched for 6m 12s · done 2:54 AM · 1 shell still running',
      '────────────────────────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────────────────────────',
      '  dis-hive · сессия 59% · неделя 8%',
      '  ⏵⏵ auto mode on · 2 shells, 1 agent · ↓ to manage',
    ].join('\n');
    expect(backgroundTasks(claude)).toBe(3);
    expect(
      backgroundTasks(
        '────────────────────────────────────────────────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)',
      ),
    ).toBe(0);
    expect(
      backgroundTasks(
        '────────────────────────────────────────────────────────────\n  1 background terminal running · /ps to view',
      ),
    ).toBe(1);
  });
});
