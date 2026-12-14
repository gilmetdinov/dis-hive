import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  USAGE_PANEL_MAX_CHARS,
  formatUsagePanel,
  parseOpenRigProviderSignals,
  type UsageAccountSnapshot,
} from '../src/index';

const providerSignalsFixture = fileURLToPath(
  new URL('../../../fixtures/openrig/0.7.27/provider-signals.json', import.meta.url),
);

const NOW = '2026-12-14T13:40:00Z';

const account = (overrides: Partial<UsageAccountSnapshot>): UsageAccountSnapshot => ({
  id: 'claude-max',
  label: 'Claude (Max)',
  source: 'claude_statusline_snapshot',
  capturedAt: '2026-12-14T13:38:00Z',
  ...overrides,
});

describe('parseOpenRigProviderSignals (spec 10.1)', () => {
  it('читает пустую фикстуру 0.7.27 и помечает отсутствие сигналов', () => {
    const raw: unknown = JSON.parse(readFileSync(providerSignalsFixture, 'utf8'));
    expect(parseOpenRigProviderSignals(raw)).toEqual({ signals: [], note: 'нет сигналов' });
  });

  it('разбирает сигнал с окном и не выдумывает отсутствующие поля', () => {
    const result = parseOpenRigProviderSignals({
      signals: [
        {
          account: 'claude-max',
          provider: 'anthropic',
          seat: 'orch-lead@tl',
          window: 'session_5h',
          usedPercent: 42,
          windowDurationMins: 300,
          resetsAt: '2026-12-14T16:10:00Z',
          status: 'ok',
        },
        { account: 'codex' },
      ],
    });
    expect(result.note).toBeUndefined();
    expect(result.signals[0]).toEqual({
      account: 'claude-max',
      provider: 'anthropic',
      seat: 'orch-lead@tl',
      windowId: 'session_5h',
      usedPercent: 42,
      windowDurationMins: 300,
      resetsAt: '2026-12-14T16:10:00Z',
      status: 'ok',
    });
    expect(result.signals[1]).toEqual({ account: 'codex' });
  });

  it('отбрасывает поля неверного типа, а не падает', () => {
    const result = parseOpenRigProviderSignals([
      { account: 42, usedPercent: 'много', resetsAt: null, provider: 'anthropic' },
    ]);
    expect(result.signals).toEqual([{ provider: 'anthropic' }]);
  });

  it('сообщает о нераспознанном формате', () => {
    expect(parseOpenRigProviderSignals({ providers: [] })).toEqual({
      signals: [],
      note: 'формат не распознан',
    });
    expect(parseOpenRigProviderSignals('не json')).toEqual({
      signals: [],
      note: 'формат не распознан',
    });
    expect(parseOpenRigProviderSignals(null)).toEqual({
      signals: [],
      note: 'формат не распознан',
    });
  });
});

describe('formatUsagePanel (spec 10.1, 8j)', () => {
  it('печатает шапку, окна и время сброса в часовом поясе пользователя', () => {
    const panel = formatUsagePanel({
      timezone: 'Asia/Yerevan',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [
        account({
          windows: [
            {
              id: 'session_5h',
              label: 'сессия 5ч',
              usedPercent: 42,
              resetsAt: '2026-12-14T12:10:00Z',
            },
            {
              id: 'seven_day',
              label: 'неделя',
              usedPercent: 18,
              resetsAt: '2026-12-14T05:00:00Z',
            },
          ],
        }),
      ],
    });
    expect(panel.split('\n')[0]).toBe('Usage · Asia/Yerevan · обновлено 17:40');
    // Сброс переведён в Ереван (+4): 12:10Z → 16:10, 05:00Z → 09:00 с днём недели.
    expect(panel).toContain('сессия 5ч: 42% · сброс 16:10');
    expect(panel).toContain('неделя: 18% · сброс');
    expect(panel).toContain('09:00');
    expect(panel).toContain('(снимок 17:38)');
  });

  it('без данных пишет «недоступно» с причиной и не показывает ноль', () => {
    const panel = formatUsagePanel({
      timezone: 'Asia/Yerevan',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [
        account({
          id: 'codex',
          label: 'Codex (ChatGPT)',
          source: 'codex_app_server',
          capturedAt: '2026-12-14T11:02:00Z',
          unavailableReason: 'app-server не запущен',
        }),
      ],
    });
    expect(panel).toContain('Codex (ChatGPT)  недоступно — app-server не запущен');
    expect(panel).toContain('снимок 15:02, устарело');
    expect(panel).not.toContain('0%');
  });

  it('окно без процента — «неизвестно», не ноль', () => {
    const panel = formatUsagePanel({
      timezone: 'UTC',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [
        account({
          windows: [{ id: 'session_5h', label: 'сессия 5ч' }],
        }),
      ],
    });
    expect(panel).toContain('сессия 5ч: неизвестно');
  });

  it('не помечает устаревшим свежий снимок и помечает старый', () => {
    const fresh = formatUsagePanel({
      timezone: 'UTC',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [account({ capturedAt: '2026-12-14T13:35:00Z' })],
    });
    expect(fresh).toContain('(снимок 13:35)');
    expect(fresh).not.toContain('устарело');

    const old = formatUsagePanel({
      timezone: 'UTC',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [account({ capturedAt: '2026-12-14T13:00:00Z' })],
    });
    expect(old).toContain('(снимок 13:00, устарело)');
  });

  it('аккаунт без окон и без причины — «неизвестно», «данных нет»', () => {
    const panel = formatUsagePanel({
      timezone: 'UTC',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [{ id: 'x', label: 'X', source: 'none' }],
    });
    expect(panel.split('\n')[1]).toBe('X  неизвестно   (данных нет)');
  });

  it('соблюдает лимит 2000 символов (D16)', () => {
    const accounts: UsageAccountSnapshot[] = Array.from({ length: 40 }, (_, index) =>
      account({
        id: `acc-${index}`,
        label: `Аккаунт ${index} ${'x'.repeat(60)}`,
        windows: [{ id: 'session_5h', label: 'сессия 5ч', usedPercent: index }],
      }),
    );
    const panel = formatUsagePanel({
      timezone: 'Asia/Yerevan',
      now: NOW,
      staleAfterMinutes: 15,
      accounts,
    });
    expect(panel.length).toBeLessThanOrEqual(USAGE_PANEL_MAX_CHARS);
    expect(panel.endsWith('…')).toBe(true);
  });

  it('совпадает со снапшотом (набросок 10.1)', () => {
    const panel = formatUsagePanel({
      timezone: 'Asia/Yerevan',
      now: NOW,
      staleAfterMinutes: 15,
      accounts: [
        account({
          windows: [
            {
              id: 'session_5h',
              label: 'сессия 5ч',
              usedPercent: 42,
              resetsAt: '2026-12-14T12:10:00Z',
            },
            {
              id: 'seven_day',
              label: 'неделя',
              usedPercent: 18,
              resetsAt: '2026-12-14T05:00:00Z',
            },
          ],
        }),
        account({
          id: 'codex',
          label: 'Codex (ChatGPT)',
          source: 'codex_app_server',
          capturedAt: '2026-12-14T11:02:00Z',
          unavailableReason: 'app-server не запущен',
        }),
      ],
    });
    expect(panel).toMatchSnapshot();
  });
});
