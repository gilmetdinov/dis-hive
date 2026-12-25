import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import * as zlib from 'node:zlib';
import { REGISTRY_FILE } from './sessions.js';
import type { UsageAccount } from './wire.js';

/**
 * Subscription limits without tokens and without calling providers:
 * - Claude Code itself passes `rate_limits` (5 h session, week) to the status line command; the
 *   dis-hive status line (`--statusline`) saves them to `~/.dis-hive/usage/claude.json`;
 * - Codex writes `rate_limits` to the session log (`~/.codex/sessions/…`, token_count events).
 */

/** Next to the session registry: a test stand (DISHIVE_REGISTRY) has its own directory. */
export const USAGE_DIR = join(dirname(REGISTRY_FILE), 'usage');

type Window = UsageAccount['windows'][number];

function pct(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

/** `rate_limits` from the Claude Code status line → windows. */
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

/** Save limits from the status line input (called on every line update). */
interface RawWindow {
  used_percentage?: unknown;
  resets_at?: unknown;
}

/**
 * All sessions write the limits file, and an idle one holds old numbers. Same window: take the
 * higher percent; if the reading's window is already over, keep what is written.
 */
export function mergeLimits(previous: unknown, incoming: unknown, nowS = Date.now() / 1000) {
  const prev = (previous ?? {}) as Record<string, RawWindow | undefined>;
  const out = { ...(incoming as Record<string, RawWindow | undefined>) };
  // The status line gives not all windows (no per-model limit): keep live earlier ones.
  for (const [name, old] of Object.entries(prev))
    if (!out[name] && Number(old?.resets_at) > nowS) out[name] = old;
  for (const [name, next] of Object.entries(out)) {
    const old = prev[name];
    const oldReset = Number(old?.resets_at);
    const nextReset = Number(next?.resets_at);
    if (!old || !next || !(oldReset > nowS) || !Number.isFinite(nextReset)) continue;
    const stale =
      nextReset <= nowS ||
      (Math.abs(nextReset - oldReset) <= 3600 &&
        Number(next.used_percentage) < Number(old.used_percentage));
    if (stale) out[name] = old;
  }
  return out;
}

export function recordClaudeStatusline(input: unknown, dir = USAGE_DIR): void {
  const data = input as {
    rate_limits?: unknown;
    session_id?: unknown;
    cost?: { total_cost_usd?: unknown };
  } | null;
  // Session cost: to estimate a department's spend in the goal budget.
  const cost = data?.cost?.total_cost_usd;
  if (
    typeof data?.session_id === 'string' &&
    /^[\w-]{8,80}$/.test(data.session_id) &&
    typeof cost === 'number'
  ) {
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    writeFileSync(
      join(dir, 'sessions', `${data.session_id}.json`),
      `${JSON.stringify({ at: new Date().toISOString(), cost })}\n`,
      { mode: 0o600 },
    );
  }
  if (data?.rate_limits) saveClaudeLimits(data.rate_limits, dir);
}

function saveClaudeLimits(limits: unknown, dir: string): void {
  mkdirSync(dir, { recursive: true });
  let previous: unknown;
  try {
    previous = (
      JSON.parse(readFileSync(join(dir, 'claude.json'), 'utf8')) as { rate_limits?: unknown }
    ).rate_limits;
  } catch {
    // nothing to compare the first record with
  }
  writeFileSync(
    join(dir, 'claude.json'),
    `${JSON.stringify({ at: new Date().toISOString(), rate_limits: mergeLimits(previous, limits) })}\n`,
    { mode: 0o600 },
  );
}

/** Share of the total week taken by the model with its own cap (Fable). */
export interface ScopedShare {
  /** Model, as in the id: `fable`. */
  model: string;
  /** Spent by this model, % of the total week. */
  ofWeek: number;
}

export interface PlanUsage {
  rateLimits: Record<string, { used_percentage: number; resets_at: number }>;
  week?: number;
  scoped: ScopedShare[];
}

/**
 * Claude Code `/usage` answer (`cachedUsageUtilization.utilization` in ~/.claude.json) → windows.
 */
export function parsePlanUsage(utilization: unknown): PlanUsage {
  const data = (utilization ?? {}) as {
    limits?: unknown;
    weekly_scoped_shares?: unknown;
  };
  const out: PlanUsage = { rateLimits: {}, scoped: [] };
  const shares = (Array.isArray(data.weekly_scoped_shares) ? data.weekly_scoped_shares : []) as {
    limit_index?: unknown;
    allowance_percent_of_weekly?: unknown;
  }[];
  const rows = (Array.isArray(data.limits) ? data.limits : []) as {
    kind?: unknown;
    percent?: unknown;
    percent_precise?: unknown;
    resets_at?: unknown;
    scope?: { model?: { display_name?: unknown } | null } | null;
  }[];
  rows.forEach((row, index) => {
    // Show the percent as Claude itself rounded it; shares are computed from the exact one.
    const used = pct(row.percent) ?? pct(row.percent_precise);
    const precise = pct(row.percent_precise) ?? used;
    const resetsAt = Math.round(Date.parse(String(row.resets_at)) / 1000);
    if (used === undefined || precise === undefined || !Number.isFinite(resetsAt)) return;
    const window = { used_percentage: used, resets_at: resetsAt };
    if (row.kind === 'session') out.rateLimits['five_hour'] = window;
    else if (row.kind === 'weekly_all') {
      out.rateLimits['seven_day'] = window;
      out.week = precise;
    } else if (row.kind === 'weekly_scoped') {
      const name = row.scope?.model?.display_name;
      if (typeof name !== 'string' || !name.trim()) return;
      const model = name.trim().toLowerCase();
      out.rateLimits[`seven_day_${model}`] = window;
      const allowance = pct(
        shares.find((s) => s.limit_index === index)?.allowance_percent_of_weekly,
      );
      if (allowance) out.scoped.push({ model, ofWeek: (precise * allowance) / 100 });
    }
  });
  return out;
}

/**
 * Ask Claude Code for its `/usage`: a command of the program itself — no model tokens, no access to
 * keys. It's the only way to see the per-model (Fable) limit. Claude Code puts the answer in
 * `~/.claude.json`; we take one record with percents from there. `paid`: a new version sent the
 * command to the model: don't ask again.
 */
export async function refreshPlanUsage(dir = USAGE_DIR): Promise<'ok' | 'failed' | 'paid'> {
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(DISHIVE_|CLAUDECODE$)/.test(key)) delete env[key];
  // Under autostart PATH is short: add the usual install locations.
  env['PATH'] = [
    env['PATH'],
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
    .filter(Boolean)
    .join(delimiter);
  const startedAt = Date.now();
  const stdout = await new Promise<string | undefined>((resolve) => {
    const child = execFile(
      'claude',
      [
        '-p',
        '/usage',
        '--model',
        'haiku',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--settings',
        '{"disableAllHooks":true}',
        '--output-format',
        'json',
      ],
      { cwd: dir, env, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? undefined : out),
    );
    child.stdin?.end();
  });
  if (stdout === undefined) return 'failed';
  try {
    const reply = JSON.parse(stdout) as { num_turns?: number; total_cost_usd?: number };
    if ((reply.num_turns ?? 0) > 0 || (reply.total_cost_usd ?? 0) > 0) return 'paid';
    const cached = (
      JSON.parse(
        readFileSync(join(process.env['CLAUDE_CONFIG_DIR'] ?? homedir(), '.claude.json'), 'utf8'),
      ) as { cachedUsageUtilization?: { fetchedAtMs?: number; utilization?: unknown } }
    ).cachedUsageUtilization;
    // Not updated (no network, Claude gave old data): don't pass old numbers off as fresh.
    if (!cached || (cached.fetchedAtMs ?? 0) < startedAt - 10 * 60_000) return 'failed';
    const plan = parsePlanUsage(cached.utilization);
    if (Object.keys(plan.rateLimits).length === 0) return 'failed';
    saveClaudeLimits(plan.rateLimits, dir);
    writeFileSync(
      join(dir, 'plan.json'),
      `${JSON.stringify({ at: new Date().toISOString(), week: plan.week, scoped: plan.scoped })}\n`,
      { mode: 0o600 },
    );
    return 'ok';
  } catch {
    return 'failed';
  }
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

/** `rate_limits` from a Codex event → windows (primary ~5 h, second: week). */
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

/** Recent Codex session logs (last days), newest first. */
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
        // broken line
      }
    }
  }
  return undefined;
}

/** dis-hive status line: limits in brief, if the user has no status line of their own. */
export function statuslineText(input: unknown): string {
  const windows = claudeWindows((input as { rate_limits?: unknown } | null)?.rate_limits);
  const label = { session: 'session', week: 'week', week_model: 'week' };
  return windows.length
    ? `dis-hive · ${windows.map((w) => `${w.label ?? label[w.kind]} ${Math.round(w.usedPct)}%`).join(' · ')}`
    : 'dis-hive';
}

/** Claude session cost by its id (from the status line), USD. */
export function readSessionCost(sessionId: string, dir = USAGE_DIR): number | undefined {
  if (!/^[\w-]{8,80}$/.test(sessionId)) return undefined;
  try {
    const data = JSON.parse(readFileSync(join(dir, 'sessions', `${sessionId}.json`), 'utf8')) as {
      cost?: unknown;
    };
    return typeof data.cost === 'number' ? data.cost : undefined;
  } catch {
    return undefined;
  }
}
