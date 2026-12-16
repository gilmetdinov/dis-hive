import { describe, expect, it } from 'vitest';
import { CARD_GRACE_MS, cardStep, cardText } from '../src/cards';
import { messages } from '../src/i18n';

const clipped = messages('ru').alert.clipped;

describe('текст карточки', () => {
  it('команда — в блоке кода: * и _ не превращаются в курсив', () => {
    const text = cardText('🟡 **dev** ждёт', 'rm *_old_* ; echo $_VAR', clipped);
    expect(text).toBe('🟡 **dev** ждёт\n```\nrm *_old_* ; echo $_VAR\n```');
  });

  it('тройные обратные кавычки внутри команды не закрывают блок', () => {
    const text = cardText('head', 'echo ```x``` and ````y`````` end', clipped);
    const body = text.slice('head\n```\n'.length, -'\n```'.length);
    expect(body).not.toContain('```');
    expect(body.replaceAll('​', '')).toBe('echo ```x``` and ````y`````` end');
    expect(text.endsWith('\n```')).toBe(true);
  });

  it('влезает в лимит: блок закрыт, начало, конец и вопрос видны, обрезка помечена', () => {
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

  it('на английском пометка обрезки английская', () => {
    const body = Array.from({ length: 400 }, (_, i) => `cmd ${i} ${'z'.repeat(20)}`).join('\n');
    const text = cardText('head', body, messages('en').alert.clipped, 1900);
    expect(text).toMatch(/\d+ chars skipped/);
    expect(text).not.toMatch(/[А-Яа-я]/);
  });

  it('пустой вопрос — только заголовок', () => {
    expect(cardText('head', '', clipped)).toBe('head');
  });
});

describe('карточка и вопрос', () => {
  const waiting = (key: string) => ({ kind: 'waiting' as const, key });
  const now = 1_000_000;

  it('нет карточки: вопрос — поднять, нет вопроса — ничего', () => {
    expect(cardStep(undefined, waiting('q'), now)).toBe('raise');
    expect(cardStep(undefined, undefined, now)).toBe('none');
  });

  it('тот же вопрос — карточка остаётся, сколько бы раз ни пришёл статус', () => {
    for (let i = 0; i < 5; i += 1)
      expect(cardStep({ ...waiting('q') }, waiting('q'), now + i * 4000)).toBe('keep');
  });

  it('новый вопрос закрывает старую карточку и поднимает новую', () => {
    expect(cardStep(waiting('q1'), waiting('q2'), now)).toBe('replace');
    expect(cardStep(waiting('q'), { kind: 'error', key: 'error' }, now)).toBe('replace');
  });

  it('вопрос пропал: карточку закрываем не сразу, а когда он не вернулся за паузу', () => {
    expect(cardStep(waiting('q'), undefined, now)).toBe('fade');
    const gone = { ...waiting('q'), goneAt: now };
    expect(cardStep(gone, undefined, now + CARD_GRACE_MS - 1)).toBe('fade');
    expect(cardStep(gone, undefined, now + CARD_GRACE_MS)).toBe('close');
  });

  it('человек ответил кнопкой: пропавший вопрос закрывает карточку сразу, тот же вопрос — не плодит', () => {
    const answered = { ...waiting('q'), done: true };
    expect(cardStep(answered, waiting('q'), now)).toBe('keep');
    expect(cardStep(answered, undefined, now)).toBe('close');
    expect(cardStep(answered, waiting('other'), now)).toBe('replace');
  });

  it('мигание waiting → working → waiting на том же вопросе карточку не пересоздаёт', () => {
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
