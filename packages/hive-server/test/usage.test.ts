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

describe('subscription limits', () => {
  it('Claude: session, week and per-model week from the status line', () => {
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

  it('Codex: primary window and week from the journal', () => {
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

  it('panel: only those who allowed it, bar, warning and reset time', () => {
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

  it('panel in English: the same bar, English words', () => {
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

describe('limits from several sessions', () => {
  const w = (used_percentage: number, resets_at: number) => ({
    seven_day: { used_percentage, resets_at },
  });
  it('an older smaller number does not overwrite a fresh one; a new window is accepted', () => {
    expect(mergeLimits(w(30, 9000), w(24, 9000), 100)).toEqual(w(30, 9000));
    expect(mergeLimits(w(30, 9000), w(31, 9000), 100)).toEqual(w(31, 9000));
    expect(mergeLimits(w(90, 9000), w(2, 90_000), 9001)).toEqual(w(2, 90_000));
    expect(mergeLimits(w(2, 90_000), w(90, 9000), 9001)).toEqual(w(2, 90_000));
  });
});

describe('per-model limit from /usage', () => {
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
  it('Fable as a separate window and a share of the common week', () => {
    expect(claudeWindows(plan.rateLimits)).toContainEqual({
      kind: 'week_model',
      label: 'Fable',
      usedPct: 48,
      resetsAt: 1797883200,
    });
    expect(plan.scoped).toEqual([{ model: 'fable', ofWeek: 24 }]);
  });
  it('a status line without Fable does not erase it', () => {
    const line = { seven_day: { used_percentage: 33, resets_at: 1797883200 } };
    const merged = mergeLimits(plan.rateLimits, line, 1797300000);
    expect(merged['seven_day_fable']?.used_percentage).toBe(48);
    expect(merged['seven_day']?.used_percentage).toBe(33);
  });
});
