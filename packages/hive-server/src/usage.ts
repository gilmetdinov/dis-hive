import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import type { UsageAccount } from './wire.js';

/**
 * Лимиты подписок без токенов и без запросов к провайдерам:
 * - Claude Code сам передаёт `rate_limits` (сессия 5 ч, неделя) в команду строки состояния —
 *   строка состояния dis-hive (`--statusline`) сохраняет их в `~/.dis-hive/usage/claude.json`;
 * - Codex пишет `rate_limits` в журнал сессии (`~/.codex/sessions/…`, события token_count).
 */

export const USAGE_DIR = join(homedir(), '.dis-hive', 'usage');

type Window = UsageAccount['windows'][number];

function pct(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

/** `rate_limits` из строки состояния Claude Code → окна. */
export function claudeWindows(rateLimits: unknown): Window[] {
  if (!rateLimits || typeof rateLimits !== 'object') return [];
  const out: Window[] = [];
  for (const [key, raw] of Object.entries(rateLimits as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as { used_percentage?: unknown; utilization?: unknown; resets_at?: unknown };
    const used = pct(r.used_percentage) ?? pct(r.utilization);
    if (used === undefined) continue;
    const resetsAt = typeof r.resets_at === 'number' ? Math.round(r.resets_at) : undefined;
    const base = { usedPct: used, ...(resetsAt ? { resetsAt } : {}) };
    if (key === 'five_hour') out.push({ kind: 'session', ...base });
    else if (key === 'seven_day') out.push({ kind: 'week', ...base });
    else if (key.startsWith('seven_day_')) {
      const model = key.slice('seven_day_'.length);
      out.push({
        kind: 'week_model',
        label: model.charAt(0).toUpperCase() + model.slice(1),
        ...base,
      });
    }
  }
  const order = { session: 0, week: 1, week_model: 2 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Сохранить лимиты из входа строки состояния (вызывается каждым обновлением строки). */
export function recordClaudeStatusline(input: unknown, dir = USAGE_DIR): void {
  const limits = (input as { rate_limits?: unknown } | null)?.rate_limits;
  if (!limits) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'claude.json'),
    `${JSON.stringify({ at: new Date().toISOString(), rate_limits: limits })}\n`,
    { mode: 0o600 },
  );
}

export function readClaudeUsage(dir = USAGE_DIR): UsageAccount | undefined {
  try {
    const data = JSON.parse(readFileSync(join(dir, 'claude.json'), 'utf8')) as {
      at?: string;
      rate_limits?: unknown;
    };
    const windows = claudeWindows(data.rate_limits);
    if (windows.length === 0 || !data.at) return undefined;
    return { provider: 'claude', windows, at: data.at };
  } catch {
    return undefined;
  }
}

interface CodexWindowRaw {
  used_percent?: unknown;
  window_minutes?: unknown;
  resets_at?: unknown;
  resets_in_seconds?: unknown;
}

/** `rate_limits` из события Codex → окна (основное ~5 ч, второе — неделя). */
export function codexWindows(rateLimits: unknown, at: number): Window[] {
  if (!rateLimits || typeof rateLimits !== 'object') return [];
  const out: Window[] = [];
  for (const raw of [
    (rateLimits as { primary?: unknown }).primary,
    (rateLimits as { secondary?: unknown }).secondary,
  ]) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as CodexWindowRaw;
    const used = pct(r.used_percent);
    if (used === undefined) continue;
    const minutes = typeof r.window_minutes === 'number' ? r.window_minutes : undefined;
    const resetsAt =
      typeof r.resets_at === 'number'
        ? Math.round(r.resets_at)
        : typeof r.resets_in_seconds === 'number'
          ? Math.round(at / 1000 + r.resets_in_seconds)
          : undefined;
    out.push({
      kind: minutes !== undefined && minutes > 24 * 60 ? 'week' : 'session',
      usedPct: used,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return out;
}

function decompress(file: string): string {
  const buf = readFileSync(file);
  if (!file.endsWith('.zst')) return buf.toString('utf8');
  const z = zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer };
  if (!z.zstdDecompressSync) return '';
  return z.zstdDecompressSync(buf).toString('utf8');
}

/** Свежие журналы сессий Codex (последние дни), новые первыми. */
function codexSessionFiles(root: string, days = 8): string[] {
  const files: Array<{ f: string; m: number }> = [];
  const now = Date.now();
  for (let d = 0; d < days; d += 1) {
    const day = new Date(now - d * 86_400_000);
    const dir = join(
      root,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    );
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir))
      if (/\.jsonl(\.zst)?$/.test(name)) {
        const f = join(dir, name);
        files.push({ f, m: statSync(f).mtimeMs });
      }
  }
  return files.sort((a, b) => b.m - a.m).map((x) => x.f);
}

export function readCodexUsage(
  root = join(homedir(), '.codex', 'sessions'),
): UsageAccount | undefined {
  for (const file of codexSessionFiles(root).slice(0, 5)) {
    let text = '';
    try {
      text = decompress(file);
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line?.includes('"rate_limits"')) continue;
      try {
        const entry = JSON.parse(line) as {
          timestamp?: string;
          payload?: { rate_limits?: { plan_type?: unknown } | null };
        };
        const limits = entry.payload?.rate_limits;
        if (!limits) continue;
        const at = entry.timestamp ? Date.parse(entry.timestamp) : statSync(file).mtimeMs;
        const windows = codexWindows(limits, at);
        if (windows.length === 0) continue;
        return {
          provider: 'codex',
          ...(typeof limits.plan_type === 'string' ? { plan: limits.plan_type } : {}),
          windows,
          at: new Date(at).toISOString(),
        };
      } catch {
        // битая строка
      }
    }
  }
  return undefined;
}

/** Строка состояния dis-hive: коротко лимиты, если своей строки у человека нет. */
export function statuslineText(input: unknown): string {
  const windows = claudeWindows((input as { rate_limits?: unknown } | null)?.rate_limits);
  const label = { session: 'сессия', week: 'неделя', week_model: 'неделя' };
  return windows.length
    ? `dis-hive · ${windows.map((w) => `${w.label ?? label[w.kind]} ${Math.round(w.usedPct)}%`).join(' · ')}`
    : 'dis-hive';
}
