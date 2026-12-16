import { describe, expect, it } from 'vitest';
import {
  claudeWindows,
  codexWindows,
  mergeLimits,
  parsePlanUsage,
  statuslineText,
} from '../src/usage';
import { messages } from '../src/i18n';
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
      'dis-hive · session 7%',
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
      messages('ru'),
    );
    expect(text).toContain('Claude · неделя `██████████` 98% ⚠️ · сброс <t:2000000000:R>');
    expect(text).toContain('Ещё 1 чел. не показывают');
  });

  it('панель на английском: та же полоска, слова английские', () => {
    const people = [
      {
        name: 'owner',
        accounts: [
          {
            provider: 'claude' as const,
            windows: [{ kind: 'week' as const, usedPct: 98, resetsAt: 2_000_000_000 }],
            at: '2026-12-14T17:00:00Z',
          },
        ],
      },
    ];
    const text = renderLimits(people, 1, 1_900_000_000, messages('en'));
    expect(text).toContain('`██████████` 98% ⚠️');
    expect(text).toContain('<t:2000000000:R>');
    expect(text).not.toMatch(/[А-Яа-яЁё]/);
  });
});

describe('лимиты из нескольких сессий', () => {
  const w = (used_percentage: number, resets_at: number) => ({
    seven_day: { used_percentage, resets_at },
  });
  it('старое меньшее число не перетирает свежее, новое окно — принимается', () => {
    expect(mergeLimits(w(30, 9000), w(24, 9000), 100)).toEqual(w(30, 9000));
    expect(mergeLimits(w(30, 9000), w(31, 9000), 100)).toEqual(w(31, 9000));
    expect(mergeLimits(w(90, 9000), w(2, 90_000), 9001)).toEqual(w(2, 90_000));
    expect(mergeLimits(w(2, 90_000), w(90, 9000), 9001)).toEqual(w(2, 90_000));
  });
});

describe('лимит по модели из /usage', () => {
  const resets = '2026-12-21T20:00:00.000000+00:00';
  const plan = parsePlanUsage({
    limits: [
      { kind: 'session', percent: 9, percent_precise: 8.2, resets_at: resets, scope: null },
      { kind: 'weekly_all', percent: 33, percent_precise: 32.7, resets_at: resets, scope: null },
      {
        kind: 'weekly_scoped',
        percent: 48,
        resets_at: resets,
        scope: { model: { id: null, display_name: 'Fable' }, surface: null },
      },
    ],
    weekly_scoped_shares: [
      { limit_index: 2, used_percent_of_weekly: 24, allowance_percent_of_weekly: 50 },
    ],
  });
  it('Fable — отдельным окном и долей общей недели', () => {
    expect(claudeWindows(plan.rateLimits)).toContainEqual({
      kind: 'week_model',
      label: 'Fable',
      usedPct: 48,
      resetsAt: 1797883200,
    });
    expect(plan.scoped).toEqual([{ model: 'fable', ofWeek: 24 }]);
  });
  it('строка состояния без Fable его не стирает', () => {
    const line = { seven_day: { used_percentage: 33, resets_at: 1797883200 } };
    const merged = mergeLimits(plan.rateLimits, line, 1797300000);
    expect(merged['seven_day_fable']?.used_percentage).toBe(48);
    expect(merged['seven_day']?.used_percentage).toBe(33);
  });
});
