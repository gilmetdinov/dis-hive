import { describe, expect, it } from 'vitest';
import { parseActivity } from '../src/activity';
import { clipMiddle, dialogKey, screenCompacting, screenDialog } from '../src/terminal';

const NOTICE = (t: string) =>
  `⚠ Claude Code will automatically block this request in ${t}, to avoid holding up an unattended session`;

/** Диалог Claude Code в новой раскладке: линия сверху, без боковых рамок. */
const bashDialog = (command: string[], timer = '1:25') =>
  [
    '● Bash(echo hi)',
    '  ⎿  hi',
    '',
    '────────────────────────────────────────────────────────────',
    ' Bash command',
    '',
    ...command.map((l) => `   ${l}`),
    '   Run the thing',
    '',
    NOTICE(timer),
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    "   2. Yes, and don't ask again for similar commands",
    '   3. No, and tell Claude what to do differently (esc)',
  ].join('\n');

describe('вопрос диалога целиком', () => {
  it('команда не обрезается сверху: берём от начала диалога', () => {
    const command = Array.from({ length: 20 }, (_, i) => `step-${i + 1} --flag`);
    const dialog = screenDialog(bashDialog(command));
    expect(dialog?.question).toContain('step-1 --flag');
    expect(dialog?.question).toContain('step-20 --flag');
    expect(dialog?.question).toContain('Bash command');
    expect(dialog?.question).toContain('Do you want to proceed?');
    // выше диалога — прошлый ответ агента, в карточку он не относится
    expect(dialog?.question).not.toContain('echo hi');
  });

  it('рамки и разделители из чёрточек в вопрос не попадают', () => {
    const boxed = screenDialog(
      [
        '╭──────────────────────────────╮',
        '│ Bash command                 │',
        '│   rm -rf old-levels          │',
        '│ Do you want to proceed?      │',
        '│ ❯ 1. Yes                     │',
        '│   2. No (esc)                │',
        '╰──────────────────────────────╯',
      ].join('\n'),
    );
    expect(boxed?.question).toBe(
      ['Bash command', '  rm -rf old-levels', 'Do you want to proceed?'].join('\n'),
    );
    const ruled = screenDialog(bashDialog(['ls']));
    expect(ruled?.question).not.toMatch(/[─━│╭╮╰╯]/);
  });

  it('отступы внутри команды сохраняются, правая рамка в конце строки команды — тоже', () => {
    const dialog = screenDialog(
      [
        '────────────────────────────',
        ' Bash command',
        '   python - <<EOF',
        '   if x:',
        '       print(1) |',
        '   EOF',
        ' Do you want to proceed?',
        ' ❯ 1. Yes',
        '   2. No',
      ].join('\n'),
    );
    expect(dialog?.question).toContain('    print(1) |');
    expect(dialog?.question).toContain('python - <<EOF');
  });

  it('тот же диалог с другим отсчётом на экране — тот же ключ, другая команда — другой', () => {
    const key = (command: string[], timer: string) => {
      const dialog = screenDialog(bashDialog(command, timer));
      return dialog ? dialogKey(dialog) : '';
    };
    expect(key(['kill 1234'], '1:25')).toBe(key(['kill 1234'], '1:21'));
    expect(key(['kill 1234'], '1:25')).not.toBe(key(['kill 5678'], '1:25'));
  });

  it('отсчёт «будет заблокирован через …» в вопрос не попадает', () => {
    const dialog = screenDialog(bashDialog(['ls'], '1:25'));
    expect(dialog?.question).not.toContain('automatically block');
    expect(dialog?.question).not.toContain('1:25');
  });

  it('длинный запрос режется явно: начало, конец и вопрос видны', () => {
    const command = Array.from({ length: 200 }, (_, i) => `echo line-${i + 1}-${'x'.repeat(30)}`);
    command.push('rm -rf /important');
    const dialog = screenDialog(bashDialog(command));
    const q = dialog?.question ?? '';
    expect(q.length).toBeLessThanOrEqual(1500);
    expect(q).toContain('Bash command');
    expect(q).toContain('line-1-');
    expect(q).toContain('rm -rf /important');
    expect(q).toContain('Do you want to proceed?');
    expect(q).toMatch(/пропущено \d+ симв/);
  });

  it('clipMiddle: влезает — как есть; иначе метка и концы', () => {
    expect(clipMiddle('abc', 10)).toBe('abc');
    const long = `${'a'.repeat(500)}\n${'b'.repeat(500)}\n${'c'.repeat(500)}`;
    const clipped = clipMiddle(long, 400);
    expect(clipped.length).toBeLessThanOrEqual(400);
    expect(clipped.startsWith('a')).toBe(true);
    expect(clipped.endsWith('c')).toBe(true);
    expect(clipped).toMatch(/пропущено \d+ симв/);
  });
});

describe('ключ вопроса', () => {
  const opts = [
    { key: '1', label: 'Yes' },
    { key: '2', label: 'No' },
  ];
  const key = (question: string, options = opts) => dialogKey({ question, options });

  it('тикающий отсчёт ключ не меняет', () => {
    const q = (t: string) => `Bash command\n  ls\n${NOTICE(t)}\nDo you want to proceed?`;
    expect(key(q('1:25'))).toBe(key(q('1:21')));
    expect(key(q('0:09'))).toBe(key(q('1:25')));
    expect(key('Waiting in 12s\nok?')).toBe(key('Waiting in 8s\nok?'));
    expect(key('Retry in 1m 5s\nok?')).toBe(key('Retry in 59s\nok?'));
  });

  it('спиннер и таймер на его строке не меняют ключ', () => {
    expect(key('Run?\n✻ Cogitating… (12s · ↓ 1.2k tokens)')).toBe(
      key('Run?\n✽ Cogitating… (13s · ↓ 1.3k tokens)'),
    );
  });

  it('разные команды, отличающиеся числом, — разные вопросы', () => {
    expect(key('Bash command\n  kill 1234')).not.toBe(key('Bash command\n  kill 5678'));
    expect(key('Bash command\n  sleep 10s')).not.toBe(key('Bash command\n  sleep 5s'));
    expect(key('Bash command\n  ffmpeg -ss 1:25 a.mp4')).not.toBe(
      key('Bash command\n  ffmpeg -ss 2:30 a.mp4'),
    );
  });

  it('другие варианты — другой вопрос', () => {
    expect(key('Run?')).not.toBe(key('Run?', [{ key: '1', label: 'Yes' }]));
  });

  it('лишние пробелы не важны', () => {
    expect(key('Run?  \n\n  ls')).toBe(key('Run?\n  ls'));
  });
});

describe('сжатие разговора', () => {
  it('запись журнала compact_boundary состояния не ставит: сжатие уже кончилось', () => {
    const a = parseActivity([
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
      }),
    ]);
    expect(a.state).toBe('idle');
  });

  it('любая system-запись со словом compact состояния не ставит', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-14T10:00:00Z',
        message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] },
      }),
      JSON.stringify({ type: 'system', subtype: 'local_command', content: '/compact done' }),
    ];
    expect(parseActivity(lines).state).toBe('idle');
  });

  it('идущее сжатие — по экрану', () => {
    expect(screenCompacting('...\n✻ Compacting conversation… (12s · esc to interrupt)\n❯ ')).toBe(
      true,
    );
    expect(screenCompacting('· Compacting conversation…')).toBe(true);
    expect(screenCompacting('● Сжатие кончилось\n❯ ')).toBe(false);
    // слово в старой реплике выше низа экрана — не считаем
    const old = ['Compacting conversation…', ...Array.from({ length: 12 }, (_, i) => `line ${i}`)];
    expect(screenCompacting(old.join('\n'))).toBe(false);
  });
});
