import { describe, expect, it } from 'vitest';
import { claudeWindows, codexWindows, statuslineText } from '../src/usage';
import { renderLimits } from '../src/limits';

describe('лимиты подписок', () => {
  it('Claude: сессия, неделя и неделя по модели из строки состояния', () => {
    const windows = claudeWindows({
      seven_day: { used_percentage: 98, resets_at: 1797278400 },
      five_hour: { used_percentage: 7, resets_at: 1797284400 },
      seven_day_fable: { used_percentage: 40 },
    });
    expect(windows.map((w) => [w.kind, w.usedPct])).toEqual([
      ['session', 7],
      ['week', 98],
      ['week_model', 40],
    ]);
    expect(windows[2]?.label).toBe('Fable');
    expect(statuslineText({ rate_limits: { five_hour: { used_percentage: 7 } } })).toBe(
      'dis-hive · сессия 7%',
    );
  });

  it('Codex: основное окно и неделя из журнала', () => {
    const windows = codexWindows(
      {
        primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 600 },
        secondary: { used_percent: 61, window_minutes: 10080, resets_at: 1797300000 },
      },
      1797200000_000,
    );
    expect(windows).toEqual([
      { kind: 'session', usedPct: 12.5, resetsAt: 1797200600 },
      { kind: 'week', usedPct: 61, resetsAt: 1797300000 },
    ]);
  });

  it('панель: только разрешившие, полоска, предупреждение и время сброса', () => {
    const text = renderLimits(
      [
        {
          name: 'owner',
          accounts: [
            {
              provider: 'claude',
              windows: [{ kind: 'week', usedPct: 98, resetsAt: 2_000_000_000 }],
              at: '2026-12-14T17:00:00Z',
            },
          ],
        },
      ],
      1,
      1_900_000_000,
    );
    expect(text).toContain('Claude · неделя `██████████` 98% ⚠️ · сброс <t:2000000000:R>');
    expect(text).toContain('Ещё 1 чел. не показывают');
  });
});
