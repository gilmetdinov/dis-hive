import { describe, expect, it } from 'vitest';
import { CARD_GRACE_MS, cardStep, cardText } from '../src/cards';
import { messages } from '../src/i18n';

const clipped = messages('ru').alert.clipped;

describe('card text', () => {
  it('the command is in a code block: * and _ do not turn into italics', () => {
    const text = cardText('🟡 **dev** ждёт', 'rm *_old_* ; echo $_VAR', clipped);
    expect(text).toBe('🟡 **dev** ждёт\n```\nrm *_old_* ; echo $_VAR\n```');
  });

  it('triple backticks inside the command do not close the block', () => {
    const text = cardText('head', 'echo ```x``` and ````y`````` end', clipped);
    const body = text.slice('head\n```\n'.length, -'\n```'.length);
    expect(body).not.toContain('```');
    expect(body.replaceAll('​', '')).toBe('echo ```x``` and ````y`````` end');
    expect(text.endsWith('\n```')).toBe(true);
  });

  it('fits the limit: block closed, start, end and question visible, truncation marked', () => {
    const body = [
      'Bash command',
      ...Array.from({ length: 400 }, (_, i) => `cmd ${i} ${'z'.repeat(20)}`),
      'Do you want to proceed?',
    ].join('\n');
    const text = cardText('🟡 **dev** ждёт (<@1>)', body, clipped, 1900);
    expect(text.length).toBeLessThanOrEqual(1900);
    expect(text.endsWith('\n```')).toBe(true);
    expect(text).toContain('Bash command');
    expect(text).toContain('Do you want to proceed?');
    expect(text).toMatch(/пропущено \d+ симв/);
  });

  it('in English the truncation mark is English', () => {
    const body = Array.from({ length: 400 }, (_, i) => `cmd ${i} ${'z'.repeat(20)}`).join('\n');
    const text = cardText('head', body, messages('en').alert.clipped, 1900);
    expect(text).toMatch(/\d+ chars skipped/);
    expect(text).not.toMatch(/[А-Яа-я]/);
  });

  it('empty question: header only', () => {
    expect(cardText('head', '', clipped)).toBe('head');
  });
});

describe('card and question', () => {
  const waiting = (key: string) => ({ kind: 'waiting' as const, key });
  const now = 1_000_000;

  it('no card: a question raises one, no question does nothing', () => {
    expect(cardStep(undefined, waiting('q'), now)).toBe('raise');
    expect(cardStep(undefined, undefined, now)).toBe('none');
  });

  it('the same question: the card stays, however many times the status arrives', () => {
    for (let i = 0; i < 5; i += 1)
      expect(cardStep({ ...waiting('q') }, waiting('q'), now + i * 4000)).toBe('keep');
  });

  it('a new question closes the old card and raises a new one', () => {
    expect(cardStep(waiting('q1'), waiting('q2'), now)).toBe('replace');
    expect(cardStep(waiting('q'), { kind: 'error', key: 'error' }, now)).toBe('replace');
  });

  it('question gone: the card is not closed at once, only if it does not return within the pause', () => {
    expect(cardStep(waiting('q'), undefined, now)).toBe('fade');
    const gone = { ...waiting('q'), goneAt: now };
    expect(cardStep(gone, undefined, now + CARD_GRACE_MS - 1)).toBe('fade');
    expect(cardStep(gone, undefined, now + CARD_GRACE_MS)).toBe('close');
  });

  it('a button answer: a vanished question closes the card at once, the same question adds none', () => {
    const answered = { ...waiting('q'), done: true };
    expect(cardStep(answered, waiting('q'), now)).toBe('keep');
    expect(cardStep(answered, undefined, now)).toBe('close');
    expect(cardStep(answered, waiting('other'), now)).toBe('replace');
  });

  it('flicker waiting → working → waiting on the same question does not recreate the card', () => {
    let card: { kind: 'waiting'; key: string; goneAt?: number } | undefined;
    const seq: Array<[number, string | undefined]> = [
      [0, 'q'],
      [4000, undefined],
      [8000, 'q'],
      [12_000, 'q'],
    ];
    const steps = seq.map(([t, key]) => {
      const step = cardStep(card, key ? waiting(key) : undefined, now + t);
      if (step === 'raise') card = { ...waiting('q') };
      if (step === 'fade' && card) card.goneAt ??= now + t;
      if (step === 'keep' && card) delete card.goneAt;
      return step;
    });
    expect(steps).toEqual(['raise', 'fade', 'keep', 'keep']);
  });
});
