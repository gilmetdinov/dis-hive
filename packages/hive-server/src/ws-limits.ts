/**
 * Защита WebSocket Hub от посторонних: пределы до входа (размер, число соединений, неудачные
 * попытки по адресу), пределы после входа (размер, частота сообщений) и сравнение токенов.
 * Сокет открыт в интернет через туннель, поэтому до `hello` никому не верим.
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { WebSocket } from 'ws';
import { hashToken, type Invite } from './store.js';

export interface WsLimits {
  /** Сообщение до входа — только `hello` (до 50 агентов по ~0,5 КБ и описание сервиса запуска). */
  preAuthMaxBytes: number;
  /** Сколько ждать `hello` после открытия соединения. */
  helloTimeoutMs: number;
  /** Сколько ждать Discord при входе (ник человека) — и не дольше. */
  authLookupMs: number;
  /** Одновременно не вошедших соединений извне (через туннель) и локальных — отдельно. */
  maxPreAuthRemote: number;
  maxPreAuthLocal: number;
  /** …и с одного адреса. */
  maxPreAuthPerAddress: number;
  /** Неудачных входов с адреса за окно — и адрес на паузу. */
  failuresBeforeBan: number;
  failureWindowMs: number;
  /** Пауза: banBaseMs при первой блокировке, дальше вдвое дольше, не больше banMaxMs. */
  banBaseMs: number;
  banMaxMs: number;
  /** Сколько помнить предыдущие блокировки (для удлинения паузы). */
  strikeMemoryMs: number;
  /** Сколько адресов помнить одновременно. */
  maxTrackedAddresses: number;
  /** Сообщение после входа: файлы агента (до 5 × 8 МБ в base64) и запас. */
  postAuthMaxBytes: number;
  /** Частота сообщений от одного клиента: установившаяся и всплеск. */
  messagesPerSecond: number;
  burst: number;
  /** Байтов от одного клиента в минуту. */
  bytesPerMinute: number;
  /** Столько отброшенных за 10 с — соединение закрывается. */
  dropsBeforeClose: number;
}

/** 5 файлов по 8 МБ в base64 (11,2 млн знаков каждый, `wire.ts`) и 256 КБ на остальное сообщение. */
const ATTACHMENT_BYTES = 5 * 11_200_000;

export const DEFAULT_WS_LIMITS: WsLimits = {
  preAuthMaxBytes: 40 * 1024,
  helloTimeoutMs: 10_000,
  authLookupMs: 5_000,
  maxPreAuthRemote: 100,
  maxPreAuthLocal: 50,
  maxPreAuthPerAddress: 5,
  failuresBeforeBan: 5,
  failureWindowMs: 10 * 60_000,
  banBaseMs: 60_000,
  banMaxMs: 15 * 60_000,
  strikeMemoryMs: 60 * 60_000,
  maxTrackedAddresses: 10_000,
  postAuthMaxBytes: ATTACHMENT_BYTES + 256 * 1024,
  messagesPerSecond: 50,
  burst: 100,
  bytesPerMinute: 3 * (ATTACHMENT_BYTES + 256 * 1024),
  dropsBeforeClose: 100,
};

// ── токены ───────────────────────────────────────────────────────────────────

/** Приглашение по токену: сравнение хэшей в постоянное время, без раннего выхода. */
export function matchInvite(invites: Invite[], token: string): Invite | undefined {
  const wanted = Buffer.from(hashToken(token), 'hex');
  let found: Invite | undefined;
  for (const invite of invites) {
    const have = Buffer.from(invite.hash, 'hex');
    if (have.length === wanted.length && timingSafeEqual(have, wanted)) found ??= invite;
  }
  return found;
}

// ── адрес клиента ────────────────────────────────────────────────────────────

export interface ClientAddress {
  /** Ключ для счётчиков: IPv4 как есть, IPv6 — по подсети /64. */
  key: string;
  /** Локальный клиент без заголовка туннеля: плагин, сервис запуска, адаптер рига на этой машине. */
  local: boolean;
}

function stripMapped(ip: string): string {
  return ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || /^127\./.test(ip);
}

/** IPv6 → первые 4 группы (/64): у одного клиента подсеть целиком, менять адрес внутри неё бесполезно. */
function subnetKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/**
 * Адрес клиента. За туннелем cloudflared все приходят с 127.0.0.1, настоящий адрес — в заголовке
 * CF-Connecting-IP: ему верим только при соединении с loopback (иначе заголовок подделывает кто угодно).
 * Loopback без заголовка — свои локальные клиенты.
 */
export function clientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>): ClientAddress {
  const remote = stripMapped(req.socket.remoteAddress ?? '');
  if (!isLoopback(remote)) return { key: subnetKey(remote) || 'unknown', local: false };
  const header = req.headers['cf-connecting-ip'];
  if (header === undefined) return { key: 'local', local: true };
  const value = stripMapped((Array.isArray(header) ? (header[0] ?? '') : header).trim());
  return { key: isIP(value) ? subnetKey(value) : 'tunnel:invalid', local: false };
}

// ── соединения до входа ──────────────────────────────────────────────────────

interface AddressRecord {
  failures: number[];
  strikes: number;
  strikeAt: number;
  bannedUntil: number;
  open: number;
  seen: number;
}

export type Refusal = { reason: 'banned' | 'busy'; retryAfterMs: number };

export interface Admission {
  release(): void;
}

export class ConnectionGate {
  private readonly records = new Map<string, AddressRecord>();
  private open = { remote: 0, local: 0 };

  constructor(
    readonly limits: WsLimits = DEFAULT_WS_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  private record(key: string): AddressRecord {
    let record = this.records.get(key);
    if (!record) {
      if (this.records.size >= this.limits.maxTrackedAddresses) this.purge();
      record = { failures: [], strikes: 0, strikeAt: 0, bannedUntil: 0, open: 0, seen: 0 };
      this.records.set(key, record);
    }
    record.seen = this.now();
    return record;
  }

  /** Забыть адреса без соединений, блокировки и свежих неудач; если всё занято — самые давние. */
  private purge(): void {
    const now = this.now();
    for (const [key, record] of this.records) {
      const idle =
        record.open === 0 &&
        record.bannedUntil <= now &&
        now - record.seen > this.limits.strikeMemoryMs;
      if (idle) this.records.delete(key);
    }
    if (this.records.size < this.limits.maxTrackedAddresses) return;
    const oldest = [...this.records.entries()]
      .filter(([, r]) => r.open === 0)
      .sort((a, b) => a[1].seen - b[1].seen)
      .slice(0, Math.ceil(this.limits.maxTrackedAddresses / 10));
    for (const [key] of oldest) this.records.delete(key);
  }

  /** Можно ли сейчас принять соединение с адреса (ничего не занимая). */
  check(address: ClientAddress): Refusal | undefined {
    const now = this.now();
    const record = this.records.get(address.key);
    if (!address.local && record && record.bannedUntil > now)
      return { reason: 'banned', retryAfterMs: record.bannedUntil - now };
    const total = address.local ? this.open.local : this.open.remote;
    const cap = address.local ? this.limits.maxPreAuthLocal : this.limits.maxPreAuthRemote;
    const perAddress = address.local ? cap : this.limits.maxPreAuthPerAddress;
    if (total >= cap || (record?.open ?? 0) >= perAddress)
      return { reason: 'busy', retryAfterMs: this.limits.helloTimeoutMs };
    return undefined;
  }

  /** Занять место не вошедшего соединения; `release` — когда оно вошло или закрылось. */
  admit(address: ClientAddress): ({ ok: true } & Admission) | ({ ok: false } & Refusal) {
    const refusal = this.check(address);
    if (refusal) return { ok: false, ...refusal };
    const record = this.record(address.key);
    const pool = address.local ? 'local' : 'remote';
    record.open += 1;
    this.open[pool] += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        record.open = Math.max(0, record.open - 1);
        this.open[pool] = Math.max(0, this.open[pool] - 1);
      },
    };
  }

  /** Неудачный вход (плохой токен, не `hello`, мусор): за серию — пауза, при повторах всё длиннее. */
  recordFailure(address: ClientAddress): void {
    if (address.local) return;
    const now = this.now();
    const record = this.record(address.key);
    record.failures = record.failures.filter((at) => now - at < this.limits.failureWindowMs);
    record.failures.push(now);
    if (record.failures.length < this.limits.failuresBeforeBan) return;
    if (now - record.strikeAt > this.limits.strikeMemoryMs) record.strikes = 0;
    record.strikes += 1;
    record.strikeAt = now;
    record.failures = [];
    record.bannedUntil =
      now + Math.min(this.limits.banMaxMs, this.limits.banBaseMs * 2 ** (record.strikes - 1));
  }

  recordSuccess(address: ClientAddress): void {
    const record = this.records.get(address.key);
    if (record) record.failures = [];
  }
}

// ── после входа ──────────────────────────────────────────────────────────────

/** Частота сообщений и объём от одного клиента: корзина с пополнением плюс бюджет байт на минуту. */
export class RateLimiter {
  private tokens: number;
  private refilled: number;
  private windowStart: number;
  private windowBytes = 0;
  private dropWindowStart = 0;
  private drops = 0;

  constructor(
    private readonly limits: WsLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = limits.burst;
    this.refilled = this.windowStart = now();
  }

  /** `ok` — обработать, `drop` — отбросить сообщение, `close` — клиент завалил нас, закрыть соединение. */
  take(bytes: number): 'ok' | 'drop' | 'close' {
    const now = this.now();
    this.tokens = Math.min(
      this.limits.burst,
      this.tokens + ((now - this.refilled) / 1000) * this.limits.messagesPerSecond,
    );
    this.refilled = now;
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowBytes = 0;
    }
    if (this.tokens >= 1 && this.windowBytes + bytes <= this.limits.bytesPerMinute) {
      this.tokens -= 1;
      this.windowBytes += bytes;
      return 'ok';
    }
    if (now - this.dropWindowStart > 10_000) {
      this.dropWindowStart = now;
      this.drops = 0;
    }
    this.drops += 1;
    return this.drops >= this.limits.dropsBeforeClose ? 'close' : 'drop';
  }
}

export function messageBytes(data: unknown): number {
  if (Buffer.isBuffer(data)) return data.length;
  if (Array.isArray(data)) return data.reduce((sum: number, part) => sum + messageBytes(part), 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}

/**
 * После входа поднять предел размера сообщения на этом сокете (до входа он минимальный).
 * В публичном API `ws` для этого ничего нет, поэтому меняем поле приёмника; тест проверяет, что
 * оно на месте. Нет поля — возвращаем false и остаёмся на малом пределе (отказ в безопасную сторону).
 */
export function raisePayloadLimit(ws: WebSocket, bytes: number): boolean {
  const receiver = (ws as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
  if (!receiver || typeof receiver._maxPayload !== 'number') return false;
  receiver._maxPayload = bytes;
  return true;
}
