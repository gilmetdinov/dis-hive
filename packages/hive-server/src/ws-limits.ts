/**
 * Protecting the Hub's WebSocket from strangers: limits before login (size, connection count,
 * failed attempts per address), limits after login (size, message rate) and token comparison.
 * The socket is open to the internet through a tunnel, so nobody is trusted before `hello`.
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { WebSocket } from 'ws';
import { hashToken, type Invite } from './store.js';

export interface WsLimits {
  /**
   * Before login only `hello` is allowed (up to 50 agents of ~0.5 KB and the host service info).
   */
  preAuthMaxBytes: number;
  /** How long to wait for `hello` after a connection opens. */
  helloTimeoutMs: number;
  /** How long to wait for Discord during login (the person's nickname), and no longer. */
  authLookupMs: number;
  /**
   * Concurrent not-yet-logged-in connections from outside (via the tunnel) and local, separately.
   */
  maxPreAuthRemote: number;
  maxPreAuthLocal: number;
  /** …and from one address. */
  maxPreAuthPerAddress: number;
  /** Failed logins from an address per window, after which the address is paused. */
  failuresBeforeBan: number;
  failureWindowMs: number;
  /** Pause: banBaseMs on the first block, then twice as long each time, at most banMaxMs. */
  banBaseMs: number;
  banMaxMs: number;
  /** How long to remember earlier blocks (to lengthen the pause). */
  strikeMemoryMs: number;
  /** How many addresses to remember at once. */
  maxTrackedAddresses: number;
  /** Message after login: agent files (up to 5 × 8 MB in base64) and headroom. */
  postAuthMaxBytes: number;
  /** Message rate from one client: sustained and burst. */
  messagesPerSecond: number;
  burst: number;
  /** Bytes from one client per minute. */
  bytesPerMinute: number;
  /** This many dropped within 10 s: the connection is closed. */
  dropsBeforeClose: number;
}

/** 5 files of 8 MB in base64 (11.2M chars each, `wire.ts`) and 256 KB for the rest. */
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

// ── tokens ───────────────────────────────────────────────────────────────────

/** Invite by token: constant-time hash comparison, no early exit. */
export function matchInvite(invites: Invite[], token: string): Invite | undefined {
  const wanted = Buffer.from(hashToken(token), 'hex');
  let found: Invite | undefined;
  for (const invite of invites) {
    const have = Buffer.from(invite.hash, 'hex');
    if (have.length === wanted.length && timingSafeEqual(have, wanted)) found ??= invite;
  }
  return found;
}

// ── client address ───────────────────────────────────────────────────────────

export interface ClientAddress {
  /** Counter key: IPv4 as is, IPv6 by /64 subnet. */
  key: string;
  /** Local client without a tunnel header: plugin, host service, rig adapter on this machine. */
  local: boolean;
}

function stripMapped(ip: string): string {
  return ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || /^127\./.test(ip);
}

/** IPv6 → first 4 groups (/64): one client owns the subnet, changing address inside is useless. */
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
 * Client address. Behind a cloudflared tunnel everyone comes from 127.0.0.1, the real address is
 * in the CF-Connecting-IP header: trusted only on a loopback connection (else anyone forges it).
 * Loopback without the header is our own local clients.
 */
export function clientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>): ClientAddress {
  const remote = stripMapped(req.socket.remoteAddress ?? '');
  if (!isLoopback(remote)) return { key: subnetKey(remote) || 'unknown', local: false };
  const header = req.headers['cf-connecting-ip'];
  if (header === undefined) return { key: 'local', local: true };
  const value = stripMapped((Array.isArray(header) ? (header[0] ?? '') : header).trim());
  return { key: isIP(value) ? subnetKey(value) : 'tunnel:invalid', local: false };
}

// ── connections before login ─────────────────────────────────────────────────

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

  /** Forget addresses with no connections, block or recent failures; if all busy, the oldest. */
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

  /** Whether a connection from the address can be accepted now (without occupying anything). */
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

  /** Take a slot for a not-yet-logged-in connection; `release` when it logs in or closes. */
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

  /** Failed login (bad token, not `hello`, garbage): after a run, a pause that grows on repeats. */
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

// ── after login ──────────────────────────────────────────────────────────────

/** Message rate and volume from one client: a refilling bucket plus a per-minute byte budget. */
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

  /** `ok`: process, `drop`: discard the message, `close`: the client flooded us, close. */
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
 * After login, raise the max message size on this socket (before login it is minimal).
 * The public `ws` API has nothing for this, so we change a receiver field; a test checks it is
 * there. No field: return false and stay on the small limit (fail on the safe side).
 */
export function raisePayloadLimit(ws: WebSocket, bytes: number): boolean {
  const receiver = (ws as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
  if (!receiver || typeof receiver._maxPayload !== 'number') return false;
  receiver._maxPayload = bytes;
  return true;
}
