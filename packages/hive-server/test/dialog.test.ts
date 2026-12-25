import { describe, expect, it } from 'vitest';
import { parseActivity } from '../src/activity';
import { clipMiddle, dialogKey, screenCompacting, screenDialog } from '../src/terminal';

const NOTICE = (t: string) =>
  `⚠ Claude Code will automatically block this request in ${t}, to avoid holding up an unattended session`;

/** The Claude Code dialog in the new layout: a line on top, no side borders. */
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

describe('the whole dialog question', () => {
  it('the command is not cut at the top: taken from the start of the dialog', () => {
    const command = Array.from({ length: 20 }, (_, i) => `step-${i + 1} --flag`);
    const dialog = screenDialog(bashDialog(command));
    expect(dialog?.question).toContain('step-1 --flag');
    expect(dialog?.question).toContain('step-20 --flag');
    expect(dialog?.question).toContain('Bash command');
    expect(dialog?.question).toContain('Do you want to proceed?');
    // above the dialog is the agent's previous answer, it does not belong in the card
    expect(dialog?.question).not.toContain('echo hi');
  });

  it('frames and dash separators do not get into the question', () => {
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

  it('indents inside the command are kept, so is a right border at the end of a command line', () => {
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

  it('the same dialog with a different countdown has the same key, another command another one', () => {
    const key = (command: string[], timer: string) => {
      const dialog = screenDialog(bashDialog(command, timer));
      return dialog ? dialogKey(dialog) : '';
    };
    expect(key(['kill 1234'], '1:25')).toBe(key(['kill 1234'], '1:21'));
    expect(key(['kill 1234'], '1:25')).not.toBe(key(['kill 5678'], '1:25'));
  });

  it('the "will be blocked in …" countdown does not get into the question', () => {
    const dialog = screenDialog(bashDialog(['ls'], '1:25'));
    expect(dialog?.question).not.toContain('automatically block');
    expect(dialog?.question).not.toContain('1:25');
  });

  it('a long request is cut explicitly: start, end and question are visible', () => {
    const command = Array.from({ length: 200 }, (_, i) => `echo line-${i + 1}-${'x'.repeat(30)}`);
    command.push('rm -rf /important');
    const dialog = screenDialog(bashDialog(command));
    const q = dialog?.question ?? '';
    expect(q.length).toBeLessThanOrEqual(1500);
    expect(q).toContain('Bash command');
    expect(q).toContain('line-1-');
    expect(q).toContain('rm -rf /important');
    expect(q).toContain('Do you want to proceed?');
    expect(q).toMatch(/\d+ chars skipped/);
  });

  it('clipMiddle: fits as is; otherwise a mark and both ends', () => {
    expect(clipMiddle('abc', 10)).toBe('abc');
    const long = `${'a'.repeat(500)}\n${'b'.repeat(500)}\n${'c'.repeat(500)}`;
    const clipped = clipMiddle(long, 400);
    expect(clipped.length).toBeLessThanOrEqual(400);
    expect(clipped.startsWith('a')).toBe(true);
    expect(clipped.endsWith('c')).toBe(true);
    expect(clipped).toMatch(/\d+ chars skipped/);
  });
});

describe('question key', () => {
  const opts = [
    { key: '1', label: 'Yes' },
    { key: '2', label: 'No' },
  ];
  const key = (question: string, options = opts) => dialogKey({ question, options });

  it('a ticking countdown does not change the key', () => {
    const q = (t: string) => `Bash command\n  ls\n${NOTICE(t)}\nDo you want to proceed?`;
    expect(key(q('1:25'))).toBe(key(q('1:21')));
    expect(key(q('0:09'))).toBe(key(q('1:25')));
    expect(key('Waiting in 12s\nok?')).toBe(key('Waiting in 8s\nok?'));
    expect(key('Retry in 1m 5s\nok?')).toBe(key('Retry in 59s\nok?'));
  });

  it('a spinner and timer on its line do not change the key', () => {
    expect(key('Run?\n✻ Cogitating… (12s · ↓ 1.2k tokens)')).toBe(
      key('Run?\n✽ Cogitating… (13s · ↓ 1.3k tokens)'),
    );
  });

  it('different commands differing by a number are different questions', () => {
    expect(key('Bash command\n  kill 1234')).not.toBe(key('Bash command\n  kill 5678'));
    expect(key('Bash command\n  sleep 10s')).not.toBe(key('Bash command\n  sleep 5s'));
    expect(key('Bash command\n  ffmpeg -ss 1:25 a.mp4')).not.toBe(
      key('Bash command\n  ffmpeg -ss 2:30 a.mp4'),
    );
  });

  it('other options mean another question', () => {
    expect(key('Run?')).not.toBe(key('Run?', [{ key: '1', label: 'Yes' }]));
  });

  it('extra spaces do not matter', () => {
    expect(key('Run?  \n\n  ls')).toBe(key('Run?\n  ls'));
  });
});

describe('conversation compaction', () => {
  it('a compact_boundary journal entry sets no state: compaction is already over', () => {
    const a = parseActivity([
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
      }),
    ]);
    expect(a.state).toBe('idle');
  });

  it('no system entry with the word compact sets the state', () => {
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

  it('ongoing compaction is detected from the screen', () => {
    expect(screenCompacting('...\n✻ Compacting conversation… (12s · esc to interrupt)\n❯ ')).toBe(
      true,
    );
    expect(screenCompacting('· Compacting conversation…')).toBe(true);
    expect(screenCompacting('● Сжатие кончилось\n❯ ')).toBe(false);
    // a word in an old message above the bottom of the screen does not count
    const old = ['Compacting conversation…', ...Array.from({ length: 12 }, (_, i) => `line ${i}`)];
    expect(screenCompacting(old.join('\n'))).toBe(false);
  });
});
