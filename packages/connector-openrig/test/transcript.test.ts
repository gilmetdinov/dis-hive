import { appendFileSync, copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TranscriptTail, cleanTui } from '../src/index';

const fixture = (name: string): string =>
  fileURLToPath(new URL(`../../../fixtures/openrig-transcripts/${name}`, import.meta.url));

function tempCopy(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dis-hive-transcript-'));
  const target = join(dir, name);
  copyFileSync(fixture(name), target);
  return target;
}

function clockAt(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('TranscriptTail: ordinary turn', () => {
  it("collects the person's message and the final text by turn_duration", () => {
    const tail = new TranscriptTail(fixture('normal.jsonl'));
    const result = tail.poll();
    expect(result.inputs).toEqual(['Привет, почини лимитер']);
    expect(result.turns).toEqual([
      { final: 'Здравствуйте, смотрю лимитер', interim: '', tools: 0, interrupted: false },
    ]);
  });

  it('a second poll does not repeat what was read', () => {
    const tail = new TranscriptTail(fixture('normal.jsonl'));
    tail.poll();
    expect(tail.poll()).toEqual({ inputs: [], turns: [] });
  });

  it('seekEnd skips old content and reads only new', () => {
    const path = tempCopy('normal.jsonl');
    const tail = new TranscriptTail(path);
    tail.seekEnd();

    appendFileSync(
      path,
      '{"type":"user","message":{"role":"user","content":"новая реплика"}}\n' +
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ответ"}],"stop_reason":"end_turn"}}\n' +
        '{"type":"system","subtype":"turn_duration"}\n',
    );
    const result = tail.poll();
    expect(result.inputs).toEqual(['новая реплика']);
    expect(result.turns[0]?.final).toBe('ответ');
  });
});

describe('TranscriptTail: turn with tools', () => {
  it('narration before tool_use goes to interim, the answer to final', () => {
    const tail = new TranscriptTail(fixture('tools.jsonl'));
    const [turn] = tail.poll().turns;
    expect(turn).toEqual({
      final: 'Тесты проходят',
      interim: 'Смотрю файлы тестов',
      tools: 1,
      interrupted: false,
    });
  });
});

describe('TranscriptTail: queued_command message taken in', () => {
  it('the prompt from the attachment lands in inputs', () => {
    const tail = new TranscriptTail(fixture('queued.jsonl'));
    const result = tail.poll();
    expect(result.inputs).toEqual(['добавь тест на таймаут']);
    expect(result.turns[0]?.final).toBe('Добавил');
  });
});

describe('TranscriptTail: timeout after end_turn (8 s)', () => {
  it('without turn_duration the turn closes on timeout', () => {
    const clock = clockAt(1000);
    const tail = new TranscriptTail(fixture('no-turn-duration.jsonl'), {
      now: clock.now,
      endTurnTimeoutMs: 8_000,
    });

    const first = tail.poll();
    expect(first.inputs).toEqual(['Ответь без turn_duration']);
    expect(first.turns).toEqual([]);

    clock.advance(8_001);
    const second = tail.poll();
    expect(second.turns).toEqual([{ final: 'Готово', interim: '', tools: 0, interrupted: false }]);
  });

  it('the turn does not close before the timeout', () => {
    const clock = clockAt(1000);
    const tail = new TranscriptTail(fixture('no-turn-duration.jsonl'), {
      now: clock.now,
      endTurnTimeoutMs: 8_000,
    });
    tail.poll();
    clock.advance(1_000);
    expect(tail.poll().turns).toEqual([]);
  });
});

describe('TranscriptTail: truncated last line', () => {
  it('an incomplete line is not consumed: once completed, the turn is read', () => {
    const path = tempCopy('truncated.jsonl');
    const tail = new TranscriptTail(path);
    const first = tail.poll();
    expect(first.inputs).toEqual(['Обрезанная строка']);
    expect(first.turns).toEqual([]);

    appendFileSync(
      path,
      'ant","content":[{"type":"text","text":"Дочитано"}],"stop_reason":"end_turn"}}\n' +
        '{"type":"system","subtype":"turn_duration"}\n',
    );
    const second = tail.poll();
    expect(second.turns[0]?.final).toBe('Дочитано');
  });
});

describe('TranscriptTail: transcript switch', () => {
  it('a new path is read from the start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dis-hive-switch-'));
    const firstPath = join(dir, 'first.jsonl');
    writeFileSync(
      firstPath,
      '{"type":"user","message":{"role":"user","content":"старое"}}\n{"type":"system","subtype":"turn_duration"}\n',
    );
    const secondPath = join(dir, 'second.jsonl');
    writeFileSync(
      secondPath,
      '{"type":"user","message":{"role":"user","content":"новое"}}\n{"type":"system","subtype":"turn_duration"}\n',
    );

    const tail = new TranscriptTail(firstPath);
    tail.poll();
    expect(tail.currentOffset()).toBeGreaterThan(0);

    tail.switchPath(secondPath);
    expect(tail.currentOffset()).toBe(0);
    expect(tail.poll().inputs).toEqual(['новое']);
  });
});

describe('cleanTui', () => {
  it('strips ANSI, frames and key hints', () => {
    const raw = [
      '\x1b[32mответ агента\x1b[0m',
      '─────',
      'esc to interrupt',
      'Tip: нажмите shift+tab',
      '╭─╮',
      '',
      '',
    ].join('\n');
    expect(cleanTui(raw)).toEqual(['ответ агента']);
  });

  it('keeps meaningful lines and trims trailing spaces', () => {
    expect(cleanTui('строка   \nвторая\n\n')).toEqual(['строка', 'вторая']);
  });

  it('removes the ❯ prompt line', () => {
    expect(cleanTui('❯\nготово')).toEqual(['готово']);
  });
});

describe('TranscriptTail: interrupted turn', () => {
  it('closes the turn marked interrupted, without the marker text', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tail-')), 'run.jsonl');
    writeFileSync(
      path,
      '{"type":"user","message":{"role":"user","content":"[Request interrupted by user]"}}\n',
    );
    const result = new TranscriptTail(path).poll();
    expect(result.turns).toEqual([{ final: '', interim: '', tools: 0, interrupted: true }]);
  });
});
