/**
 * Панель usage (spec 10.1): одно закреплённое сообщение, которое редактируется.
 * Показываем только то, что сообщил источник; нет данных — «неизвестно» /
 * «недоступно», но не ноль (критерий 8j). Лимит сообщения Discord — 2000 символов (D16).
 */

export interface UsageWindowSnapshot {
  id: string;
  /** Как окно называется у провайдера (например «сессия 5ч»). */
  label: string;
  usedPercent?: number;
  resetsAt?: string;
  durationMins?: number;
}

export interface UsageAccountSnapshot {
  /** Например `claude-max`, `codex`. */
  id: string;
  label: string;
  /** Имя источника: `claude_statusline_snapshot`, `codex_app_server`, `openrig_provider`. */
  source: string;
  capturedAt?: string;
  windows?: UsageWindowSnapshot[];
  /** Почему данных нет: «app-server не запущен». */
  unavailableReason?: string;
}

export interface UsagePanelInput {
  timezone: string;
  /** Момент сборки панели. */
  now: string;
  staleAfterMinutes: number;
  accounts: UsageAccountSnapshot[];
}

const MAX_PANEL_CHARS = 2000;

const timeFormatter = (timezone: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

const weekdayFormatter = (timezone: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    weekday: 'short',
  });

function formatClock(iso: string | undefined, timezone: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return timeFormatter(timezone).format(date);
  } catch {
    return undefined;
  }
}

function formatReset(iso: string, timezone: string, withWeekday: boolean): string {
  const clock = formatClock(iso, timezone);
  if (clock === undefined) return 'неизвестно';
  if (!withWeekday) return clock;
  try {
    return `${weekdayFormatter(timezone).format(new Date(iso))} ${clock}`;
  } catch {
    return clock;
  }
}

function isStale(capturedAt: string | undefined, now: string, staleAfterMinutes: number): boolean {
  if (capturedAt === undefined) return true;
  const captured = Date.parse(capturedAt);
  const current = Date.parse(now);
  if (Number.isNaN(captured) || Number.isNaN(current)) return true;
  return current - captured > staleAfterMinutes * 60_000;
}

function formatWindow(window: UsageWindowSnapshot, timezone: string): string {
  const percent =
    window.usedPercent === undefined
      ? 'неизвестно'
      : `${Math.round(window.usedPercent * 10) / 10}%`;
  const weekly = window.id === 'seven_day' || window.id === 'week';
  const reset =
    window.resetsAt === undefined
      ? ''
      : ` · сброс ${formatReset(window.resetsAt, timezone, weekly)}`;
  return `${window.label}: ${percent}${reset}`;
}

function formatAccount(account: UsageAccountSnapshot, input: UsagePanelInput): string {
  const resetParts: string[] = [];

  if (account.windows !== undefined && account.windows.length > 0) {
    for (const window of account.windows) {
      resetParts.push(formatWindow(window, input.timezone));
    }
  } else if (account.unavailableReason !== undefined) {
    resetParts.push(`недоступно — ${account.unavailableReason}`);
  } else {
    resetParts.push('неизвестно');
  }

  const notes: string[] = [];
  const captured = formatClock(account.capturedAt, input.timezone);
  if (captured !== undefined) {
    notes.push(
      isStale(account.capturedAt, input.now, input.staleAfterMinutes)
        ? `снимок ${captured}, устарело`
        : `снимок ${captured}`,
    );
  } else if (account.windows === undefined) {
    notes.push('данных нет');
  }

  const suffix = notes.length > 0 ? `   (${notes.join('; ')})` : '';
  return `${account.label}  ${resetParts.join('   ')}${suffix}`;
}

/**
 * Текст панели по наброску 10.1. Часовой пояс — из конфига (`limits.usage`),
 * время сброса переводится в него. Длина гарантированно ≤ 2000 символов.
 */
export function formatUsagePanel(input: UsagePanelInput): string {
  const updated = formatClock(input.now, input.timezone) ?? 'неизвестно';
  const header = `Usage · ${input.timezone} · обновлено ${updated}`;
  const lines = input.accounts.map((account) => formatAccount(account, input));
  const panel = [header, ...lines].join('\n');
  return panel.length <= MAX_PANEL_CHARS ? panel : `${panel.slice(0, MAX_PANEL_CHARS - 1)}…`;
}

export const USAGE_PANEL_MAX_CHARS = MAX_PANEL_CHARS;
