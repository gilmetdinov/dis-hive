import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { USAGE_DIR, readSessionCost, type ScopedShare } from './usage.js';

/**
 * Сколько долларов весит 1% недельного лимита Claude на этом компьютере.
 *
 * Claude отдаёт стоимость каждой сессии ($) и общий недельный процент аккаунта, но не процент
 * на сессию. Складываем расход ВСЕХ сессий за текущую неделю по журналам Claude Code и делим
 * на недельный процент — получаем курс, которым собственные траты агента переводятся в
 * проценты недели. Из журналов берутся только модель, время и счётчики токенов.
 * У Fable свой потолок внутри недели, и доллар на нём съедает недели больше, чем доллар на
 * Opus/Sonnet: если Claude отдал долю Fable (plan.json), курс считаем отдельно для неё и для
 * остальных, а курс сессии — по её смеси моделей.
 * Расход с других устройств и из claude.ai в журналах не виден: он делает курс чуть ниже, а
 * траты агентов — чуть выше настоящих.
 */

const WEEK_S = 7 * 86_400;
/** Ниже этого процента курс грубый (процент целый) — берём сохранённый. */
const MIN_PCT = 5;
/** Доля модели (и остатка), с которой отдельный курс уже не грубый, % недели. */
const MIN_SHARE = 3;

/** $ за 1M токенов: вход, выход, чтение кэша (запись: ×1.25 на 5 минут, ×2 на час). */
const PRICES: Array<[RegExp, [number, number, number]]> = [
  [/fable-5-2|mythos-5-2/, [8, 40, 0.2]],
  [/fable|mythos/, [10, 50, 1]],
  [/opus-5-5/, [4, 20, 0.2]],
  [/opus/, [5, 25, 0.5]],
  [/sonnet-5-5/, [2, 10, 0.1]],
  [/sonnet-5/, [2, 10, 0.2]],
  [/sonnet/, [3, 15, 0.3]],
  [/haiku-5-5/, [0.1, 0.5, 0.01]],
  [/haiku/, [1, 5, 0.1]],
];

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
  speed?: string | null;
}

export function messageCost(model: string, usage: RawUsage): number {
  const price = PRICES.find(([re]) => re.test(model))?.[1];
  if (!price) return 0;
  const [input, output, cacheRead] = price;
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const short = Math.max(0, (usage.cache_creation_input_tokens ?? 0) - hour);
  const usd =
    ((usage.input_tokens ?? 0) * input +
      (usage.output_tokens ?? 0) * output +
      (usage.cache_read_input_tokens ?? 0) * cacheRead +
      short * input * 1.25 +
      hour * input * 2) /
    1e6;
  return usage.speed === 'fast' ? usd * 2 : usd;
}

/** Курсы, $ на 1% недели. */
export interface Rates {
  /** Средний по всем моделям. */
  all: number;
  /** Модель со своим потолком (Fable) и все остальные. */
  scoped?: { model: string; rate: number; rest: number };
}

interface Split {
  /** Сколько из `usd` — на модели со своим потолком. */
  scoped: number;
  usd: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export class WeekMeter {
  /** Сколько байт журнала уже прочитано (журналы только дописываются). */
  private readonly offsets = new Map<string, number>();
  private readonly messages = new Map<
    string,
    { at: number; usd: number; session: string; model: string }
  >();
  /** Сессии, начатые до этой недели: их полная стоимость — не про неделю. */
  private readonly early = new Set<string>();
  private rates: Rates | undefined;

  constructor(
    private readonly root = join(
      process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'),
      'projects',
    ),
    private readonly usageDir = USAGE_DIR,
  ) {}

  /** Дочитать журналы и пересчитать курс; undefined — пока не из чего считать. */
  refresh(nowS = Date.now() / 1000): Rates | undefined {
    this.rates = this.measure(nowS) ?? this.saved();
    return this.rates;
  }

  /** Курс сессии по её моделям за неделю; нет данных — средний. */
  sessionRate(session: string): number | undefined {
    const rates = this.rates;
    if (!rates?.scoped) return rates?.all;
    const { usd, scoped } = this.split(rates.scoped.model).get(session) ?? { usd: 0, scoped: 0 };
    if (usd <= 0) return rates.all;
    return round2(usd / (scoped / rates.scoped.rate + (usd - scoped) / rates.scoped.rest));
  }

  private measure(nowS: number): Rates | undefined {
    const week = this.week();
    if (!week || week.resetsAt <= nowS) return undefined;
    const since = week.resetsAt - WEEK_S;
    this.scan(since);
    if (week.pct < 1 || (week.pct < MIN_PCT && this.saved())) return undefined;
    const share = this.scopedShare(since);
    const total = { usd: 0, scoped: 0 };
    for (const s of this.split(share?.model).values()) {
      total.usd += s.usd;
      total.scoped += s.scoped;
    }
    const all = round2(total.usd / week.pct);
    if (all <= 0) return undefined;
    const rates: Rates = { all };
    if (share && share.ofWeek >= MIN_SHARE && week.pct - share.ofWeek >= MIN_SHARE) {
      const rate = round2(total.scoped / share.ofWeek);
      const rest = round2((total.usd - total.scoped) / (week.pct - share.ofWeek));
      if (rate > 0 && rest > 0) rates.scoped = { model: share.model, rate, rest };
    } else {
      // Доля ещё слишком мала — соотношение моделей берём с прошлого раза.
      const before = this.saved();
      if (before?.scoped) rates.scoped = before.scoped;
    }
    try {
      writeFileSync(
        join(this.usageDir, 'rate.json'),
        `${JSON.stringify({ at: new Date().toISOString(), ...rates })}\n`,
        { mode: 0o600 },
      );
    } catch {
      // курс не сохранился — посчитаем заново
    }
    return rates;
  }

  /** Доля модели со своим потолком из последнего `/usage` этой недели. */
  private scopedShare(sinceS: number): ScopedShare | undefined {
    try {
      const plan = JSON.parse(readFileSync(join(this.usageDir, 'plan.json'), 'utf8')) as {
        at?: string;
        scoped?: ScopedShare[];
      };
      return Date.parse(plan.at ?? '') / 1000 > sinceS ? plan.scoped?.[0] : undefined;
    } catch {
      return undefined;
    }
  }

  private week(): { pct: number; resetsAt: number } | undefined {
    try {
      const data = JSON.parse(readFileSync(join(this.usageDir, 'claude.json'), 'utf8')) as {
        rate_limits?: { seven_day?: { used_percentage?: unknown; resets_at?: unknown } };
      };
      const pct = Number(data.rate_limits?.seven_day?.used_percentage);
      const resetsAt = Number(data.rate_limits?.seven_day?.resets_at);
      return Number.isFinite(pct) && resetsAt > 0 ? { pct, resetsAt } : undefined;
    } catch {
      return undefined;
    }
  }

  private saved(): Rates | undefined {
    try {
      const data = JSON.parse(readFileSync(join(this.usageDir, 'rate.json'), 'utf8')) as Rates;
      return typeof data.all === 'number' && data.all > 0
        ? { all: data.all, ...(data.scoped ? { scoped: data.scoped } : {}) }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Дочитать журналы всех сессий с начала недели. */
  private scan(sinceS: number): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.root, { recursive: true, encoding: 'utf8' });
    } catch {
      return;
    }
    for (const name of names) if (name.endsWith('.jsonl')) this.read(join(this.root, name), sinceS);
    for (const [key, m] of this.messages)
      if (m.at < sinceS) {
        this.messages.delete(key);
        this.early.add(m.session);
      }
  }

  /** Расход недели по сессиям, $. */
  private split(model: string | undefined): Map<string, Split> {
    const out = new Map<string, Split>();
    for (const m of this.messages.values()) {
      const s = out.get(m.session) ?? { usd: 0, scoped: 0 };
      s.usd += m.usd;
      if (model && m.model.includes(model)) s.scoped += m.usd;
      out.set(m.session, s);
    }
    for (const [session, s] of out) {
      // Claude знает стоимость своей сессии точнее журнала (служебные запросы туда не пишутся).
      const own = this.early.has(session) ? undefined : readSessionCost(session, this.usageDir);
      if (own && s.usd > 0 && own > s.usd) {
        s.scoped *= own / s.usd;
        s.usd = own;
      }
    }
    return out;
  }

  private read(path: string, sinceS: number): void {
    let offset = this.offsets.get(path) ?? 0;
    let fd: number | undefined;
    try {
      const stat = statSync(path);
      if (stat.mtimeMs / 1000 < sinceS || stat.size === offset) return;
      if (stat.size < offset) offset = 0;
      // <проект>/<сессия>.jsonl либо <проект>/<сессия>/…/<субагент>.jsonl
      const session = (relative(this.root, path).split(sep)[1] ?? '').replace(/\.jsonl$/, '');
      fd = openSync(path, 'r');
      const chunk = Buffer.alloc(4 * 1024 * 1024);
      let rest = Buffer.alloc(0);
      let pos = offset;
      for (;;) {
        const n = readSync(fd, chunk, 0, chunk.length, pos);
        if (n === 0) break;
        pos += n;
        const data = Buffer.concat([rest, chunk.subarray(0, n)]);
        const end = data.lastIndexOf(10);
        if (end >= 0)
          for (const line of data.toString('utf8', 0, end).split('\n'))
            this.line(line, session, sinceS);
        rest = Buffer.from(data.subarray(end + 1));
      }
      // Недописанную строку дочитаем в следующий раз.
      this.offsets.set(path, pos - rest.length);
    } catch {
      // журнал удалили или он занят — пропускаем
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private line(line: string, session: string, sinceS: number): void {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    try {
      const row = JSON.parse(line) as {
        type?: string;
        timestamp?: string;
        requestId?: string;
        message?: { id?: string; model?: string; usage?: RawUsage };
      };
      const usage = row.message?.usage;
      if (row.type !== 'assistant' || !usage || !row.timestamp) return;
      const at = Date.parse(row.timestamp) / 1000;
      if (at < sinceS) {
        this.early.add(session);
        return;
      }
      // Одно сообщение пишется несколькими строками; верна последняя.
      this.messages.set(`${row.message?.id ?? ''}/${row.requestId ?? ''}`, {
        at,
        usd: messageCost(row.message?.model ?? '', usage),
        session,
        model: row.message?.model ?? '',
      });
    } catch {
      // битая строка журнала
    }
  }
}
