/**
 * Парсер `rig provider signals --json` (spec 10.1, адаптер `openrig_provider`).
 * Формат 0.7.27 на машине владельца пуст (`{"signals":[]}`), поэтому разбор
 * терпимый: известные поля берём, если они того типа, которого ожидаем; остальное
 * не выдумываем. Проценты и остатки не пересчитываются.
 */

export interface OpenRigProviderSignal {
  account?: string;
  provider?: string;
  seat?: string;
  windowId?: string;
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: string;
  status?: string;
}

export interface OpenRigSignalsResult {
  signals: OpenRigProviderSignal[];
  /** Пометка для панели: почему данных нет (не ноль и не «всё хорошо»). */
  note?: 'нет сигналов' | 'формат не распознан';
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function pickSignal(record: Record<string, unknown>): OpenRigProviderSignal {
  const signal: OpenRigProviderSignal = {};
  const account = asString(record['account']) ?? asString(record['accountId']);
  const provider = asString(record['provider']);
  const seat = asString(record['seat']) ?? asString(record['seatId']);
  const windowId = asString(record['windowId']) ?? asString(record['window']);
  const usedPercent = asNumber(record['usedPercent']) ?? asNumber(record['used_percentage']);
  const windowDurationMins =
    asNumber(record['windowDurationMins']) ?? asNumber(record['window_duration_mins']);
  const resetsAt = asString(record['resetsAt']) ?? asString(record['resets_at']);
  const status = asString(record['status']);

  if (account !== undefined) signal.account = account;
  if (provider !== undefined) signal.provider = provider;
  if (seat !== undefined) signal.seat = seat;
  if (windowId !== undefined) signal.windowId = windowId;
  if (usedPercent !== undefined) signal.usedPercent = usedPercent;
  if (windowDurationMins !== undefined) signal.windowDurationMins = windowDurationMins;
  if (resetsAt !== undefined) signal.resetsAt = resetsAt;
  if (status !== undefined) signal.status = status;
  return signal;
}

export function parseOpenRigProviderSignals(json: unknown): OpenRigSignalsResult {
  const root = typeof json === 'string' ? safeJson(json) : json;
  if (root === undefined) return { signals: [], note: 'формат не распознан' };

  const list = Array.isArray(root)
    ? root
    : typeof root === 'object' &&
        root !== null &&
        Array.isArray((root as { signals?: unknown }).signals)
      ? (root as { signals: unknown[] }).signals
      : undefined;

  if (list === undefined) return { signals: [], note: 'формат не распознан' };

  const signals = list
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map(pickSignal);

  return signals.length === 0 ? { signals, note: 'нет сигналов' } : { signals };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
