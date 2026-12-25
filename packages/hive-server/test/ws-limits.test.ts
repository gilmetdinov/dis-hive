import { describe, expect, it } from 'vitest';
import { hashToken, type Invite } from '../src/store';
import {
  ConnectionGate,
  DEFAULT_WS_LIMITS,
  RateLimiter,
  clientAddress,
  matchInvite,
  type ClientAddress,
  type WsLimits,
} from '../src/ws-limits';

const req = (remote: string, headers: Record<string, string> = {}) => ({
  socket: { remoteAddress: remote },
  headers,
});

const limits = (extra: Partial<WsLimits> = {}): WsLimits => ({ ...DEFAULT_WS_LIMITS, ...extra });
const remote = (ip: string): ClientAddress => ({ key: ip, local: false });
const LOCAL: ClientAddress = { key: 'local', local: true };

describe('client address', () => {
  it('loopback with a CF-Connecting-IP header is the address behind the tunnel', () => {
    expect(clientAddress(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }))).toEqual({
      key: '203.0.113.7',
      local: false,
    });
    expect(clientAddress(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })).key).toBe(
      '203.0.113.7',
    );
  });

  it('loopback without the header is a local client of our own', () => {
    expect(clientAddress(req('127.0.0.1'))).toEqual({ key: 'local', local: true });
    expect(clientAddress(req('::1'))).toEqual({ key: 'local', local: true });
  });

  it('the header is not trusted if the connection is not from loopback', () => {
    expect(clientAddress(req('198.51.100.9', { 'cf-connecting-ip': '1.2.3.4' }))).toEqual({
      key: '198.51.100.9',
      local: false,
    });
  });

  it('garbage in the header does not make a client "local" and does not crash', () => {
    expect(clientAddress(req('127.0.0.1', { 'cf-connecting-ip': 'не адрес' }))).toEqual({
      key: 'tunnel:invalid',
      local: false,
    });
  });

  it('IPv6 is counted by the /64 subnet', () => {
    const a = clientAddress(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8:1:2:aaaa::1' }));
    const b = clientAddress(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8:1:2:bbbb:cccc::9' }));
    const c = clientAddress(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8:1:3::1' }));
    expect(a.key).toBe('2001:db8:1:2::/64');
    expect(b.key).toBe(a.key);
    expect(c.key).not.toBe(a.key);
  });
});

describe('token comparison', () => {
  const invite = (token: string, extra: Partial<Invite> = {}): Invite =>
    ({
      hash: hashToken(token),
      userId: 'u',
      userName: 'n',
      project: 'p',
      role: 'operator',
      createdAt: '2026-01-01',
      ...extra,
    }) as Invite;

  it('finds an invite by its token and finds none for a foreign one', () => {
    const invites = [invite('dh_first-token-1234567'), invite('dh_second-token-123456')];
    expect(matchInvite(invites, 'dh_second-token-123456')).toBe(invites[1]);
    expect(matchInvite(invites, 'dh_second-token-123457')).toBeUndefined();
    expect(matchInvite(invites, '')).toBeUndefined();
    expect(matchInvite([], 'dh_first-token-1234567')).toBeUndefined();
  });
});

describe('connections before sign-in', () => {
  it('concurrent ones from one address stay within the limit; releasing frees the slot', () => {
    const gate = new ConnectionGate(limits({ maxPreAuthPerAddress: 2 }));
    const first = gate.admit(remote('1.1.1.1'));
    const second = gate.admit(remote('1.1.1.1'));
    expect(first.ok && second.ok).toBe(true);
    expect(gate.admit(remote('1.1.1.1'))).toMatchObject({ ok: false, reason: 'busy' });
    expect(gate.admit(remote('2.2.2.2')).ok).toBe(true);
    if (first.ok) first.release();
    if (first.ok) first.release(); // a repeated release does not free someone else's slot
    expect(gate.admit(remote('1.1.1.1')).ok).toBe(true);
    expect(gate.admit(remote('1.1.1.1'))).toMatchObject({ ok: false });
  });

  it('the total limit for external clients takes no slots from local ones', () => {
    const gate = new ConnectionGate(
      limits({ maxPreAuthRemote: 3, maxPreAuthPerAddress: 3, maxPreAuthLocal: 2 }),
    );
    for (const ip of ['1.1.1.1', '1.1.1.1', '2.2.2.2'])
      expect(gate.admit(remote(ip)).ok).toBe(true);
    expect(gate.admit(remote('3.3.3.3'))).toMatchObject({ ok: false, reason: 'busy' });
    expect(gate.admit(LOCAL).ok).toBe(true);
    expect(gate.admit(LOCAL).ok).toBe(true);
    expect(gate.admit(LOCAL).ok).toBe(false);
  });

  it('a series of failed logins pauses that address, others are unaffected', () => {
    let now = 1_000;
    const gate = new ConnectionGate(
      limits({ failuresBeforeBan: 3, banBaseMs: 60_000, banMaxMs: 240_000 }),
      () => now,
    );
    const bad = remote('9.9.9.9');
    for (let i = 0; i < 3; i += 1) gate.recordFailure(bad);
    expect(gate.check(bad)).toMatchObject({ reason: 'banned', retryAfterMs: 60_000 });
    expect(gate.check(remote('8.8.8.8'))).toBeUndefined();
    expect(gate.check(LOCAL)).toBeUndefined();
    now += 60_001;
    expect(gate.check(bad)).toBeUndefined();
    // Another series: the pause doubles, but not above the cap.
    for (let i = 0; i < 3; i += 1) gate.recordFailure(bad);
    expect(gate.check(bad)).toMatchObject({ reason: 'banned', retryAfterMs: 120_000 });
    now += 120_001;
    for (let i = 0; i < 3; i += 1) gate.recordFailure(bad);
    now += 1;
    expect(gate.check(bad)).toMatchObject({ retryAfterMs: expect.any(Number) });
    const last = gate.check(bad);
    expect(last && last.retryAfterMs <= 240_000).toBe(true);
  });

  it('local clients are not blocked no matter how many times they fail', () => {
    const gate = new ConnectionGate(limits({ failuresBeforeBan: 2 }));
    for (let i = 0; i < 10; i += 1) gate.recordFailure(LOCAL);
    expect(gate.check(LOCAL)).toBeUndefined();
  });

  it('failures outside the window do not add up; a successful login resets the series', () => {
    let now = 0;
    const gate = new ConnectionGate(
      limits({ failuresBeforeBan: 3, failureWindowMs: 1000 }),
      () => now,
    );
    const ip = remote('5.5.5.5');
    gate.recordFailure(ip);
    gate.recordFailure(ip);
    now += 2000;
    gate.recordFailure(ip);
    expect(gate.check(ip)).toBeUndefined();
    gate.recordFailure(ip);
    gate.recordSuccess(ip);
    gate.recordFailure(ip);
    expect(gate.check(ip)).toBeUndefined();
  });

  it('memory of addresses is bounded', () => {
    const gate = new ConnectionGate(limits({ maxTrackedAddresses: 50 }));
    for (let i = 0; i < 500; i += 1) gate.recordFailure(remote(`10.0.${i >> 8}.${i & 255}`));
    expect(gate['records'].size).toBeLessThanOrEqual(50);
  });
});

describe('message rate after sign-in', () => {
  const rate = (extra: Partial<WsLimits> = {}, now?: () => number) =>
    new RateLimiter(limits({ messagesPerSecond: 10, burst: 20, ...extra }), now);

  it('normal work (many times below the limit) is not dropped', () => {
    let now = 0;
    const limiter = rate({}, () => now);
    for (let i = 0; i < 1000; i += 1) {
      now += 200; // 5 messages per second
      expect(limiter.take(500)).toBe('ok');
    }
  });

  it('a spike up to burst passes, then dropping, then recovery', () => {
    let now = 0;
    const limiter = rate({}, () => now);
    const verdicts = Array.from({ length: 25 }, () => limiter.take(100));
    expect(verdicts.slice(0, 20).every((v) => v === 'ok')).toBe(true);
    expect(verdicts.slice(20)).toEqual(['drop', 'drop', 'drop', 'drop', 'drop']);
    now += 1000;
    expect(limiter.take(100)).toBe('ok');
  });

  it('a persistent flood closes the connection', () => {
    const now = 0;
    const limiter = rate({ dropsBeforeClose: 50 }, () => now);
    let last = 'ok';
    for (let i = 0; i < 200 && last !== 'close'; i += 1) last = limiter.take(10);
    expect(last).toBe('close');
  });

  it('byte budget per minute', () => {
    let now = 0;
    const limiter = rate({ bytesPerMinute: 1000 }, () => now);
    expect(limiter.take(600)).toBe('ok');
    expect(limiter.take(600)).toBe('drop');
    now += 60_000;
    expect(limiter.take(600)).toBe('ok');
  });
});
