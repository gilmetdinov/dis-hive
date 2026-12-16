import { describe, expect, it } from 'vitest';
import { OFFICE_CALM_MS, officeDue, sessionsUrgent, statusUrgent } from '../src/pacing';

describe('когда перерисовать доску офиса', () => {
  const now = 1_000_000;

  it('обычное изменение — не раньше 15 с после прошлой правки', () => {
    expect(officeDue({ now, editedAt: now - 2000 })).toBe(now - 2000 + OFFICE_CALM_MS);
    expect(officeDue({ now, editedAt: now - 60_000 })).toBe(now);
    expect(officeDue({ now })).toBe(now);
  });

  it('срочное — сразу, с задержкой, если её просили', () => {
    expect(officeDue({ now, editedAt: now - 500, delay: 0 })).toBe(now);
    expect(officeDue({ now, editedAt: now - 500, delay: 1000 })).toBe(now + 1000);
  });

  it('срочное обгоняет уже взведённое обычное, обычное срочное не откладывает', () => {
    const calm = now - 2000 + OFFICE_CALM_MS;
    expect(officeDue({ now, editedAt: now - 2000, pending: calm, delay: 0 })).toBe(now);
    expect(officeDue({ now, editedAt: now - 2000, pending: now + 100 })).toBe(now + 100);
  });

  it('последнее изменение не теряется: обычные запросы сходятся в один срок', () => {
    const first = officeDue({ now, editedAt: now - 1000 });
    const second = officeDue({ now: now + 3000, editedAt: now - 1000, pending: first });
    expect(second).toBe(first);
  });
});

describe('что срочно для доски', () => {
  it('уход в «ждёт ответа» и «упал» — срочно, обычная работа — нет', () => {
    expect(statusUrgent('working', 'waiting', true, true)).toBe(true);
    expect(statusUrgent('working', 'error', true, true)).toBe(true);
    expect(statusUrgent('waiting', 'waiting', true, true)).toBe(false);
    expect(statusUrgent('idle', 'working', true, true)).toBe(false);
    expect(statusUrgent('waiting', 'working', true, true)).toBe(false);
  });

  it('появление и исчезновение агента — срочно', () => {
    expect(statusUrgent(undefined, 'idle', false, true)).toBe(true);
    expect(statusUrgent('idle', 'offline', true, false)).toBe(true);
  });

  it('сессии сервиса запуска: новая, пропавшая, включилась или остановилась — срочно', () => {
    const a = [{ name: 'dev', running: true }];
    expect(sessionsUrgent(a, [...a])).toBe(false);
    expect(sessionsUrgent(a, [...a, { name: 'qa', running: false }])).toBe(true);
    expect(sessionsUrgent(a, [])).toBe(true);
    expect(sessionsUrgent(a, [{ name: 'dev', running: false }])).toBe(true);
  });
});
