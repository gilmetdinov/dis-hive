import { describe, expect, it } from 'vitest';
import {
  FatalStartupError,
  Sleeper,
  backoffDelay,
  fatalCloseMessage,
  fatalMessage,
  retryStartup,
} from '../src/startup';

describe('which Discord errors are fatal', () => {
  it('invalid token', () => {
    expect(fatalMessage({ code: 'TokenInvalid', message: 'x' }, 'login')).toMatch(/DISCORD_TOKEN/);
    expect(fatalMessage({ status: 401 }, 'login')).toMatch(/DISCORD_TOKEN/);
    expect(fatalMessage(new Error('An invalid token was provided.'), 'login')).toMatch(/token/);
  });

  it('missing intents', () => {
    const message = fatalMessage({ code: 'DisallowedIntents' }, 'login');
    expect(message).toMatch(/Message Content Intent/);
    expect(message).toMatch(/Server Members Intent/);
    expect(fatalMessage(new Error('Used disallowed intents'), 'login')).toBeDefined();
    expect(fatalCloseMessage(4014)).toBe(message);
    expect(fatalCloseMessage(4004)).toMatch(/token/);
    expect(fatalCloseMessage(1000)).toBeUndefined();
  });

  it('bot not on the server: only at the ready stage', () => {
    expect(fatalMessage({ code: 10004 }, 'ready')).toMatch(/DISCORD_SERVER_ID/);
    expect(fatalMessage({ code: 50001 }, 'ready')).toMatch(/DISCORD_SERVER_ID/);
    expect(fatalMessage({ code: 50001 }, 'login')).toBeUndefined();
  });

  it('network and Discord failures are retryable', () => {
    for (const error of [
      Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('fetch failed'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      { status: 503, message: 'Service Unavailable' },
      { status: 429 },
      'string',
      undefined,
    ])
      expect(fatalMessage(error, 'login'), String(error)).toBeUndefined();
  });
});

describe('growing delay', () => {
  it('doubles up to the cap', () => {
    const delays = [0, 1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) =>
      backoffDelay(n, { baseMs: 1000, maxMs: 60_000, jitter: 0 }),
    );
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  });

  it('jitter within the fraction', () => {
    expect(backoffDelay(2, { baseMs: 1000, jitter: 0.2, random: () => 0 })).toBe(3200);
    expect(backoffDelay(2, { baseMs: 1000, jitter: 0.2, random: () => 1 })).toBe(4800);
  });
});

describe('startup retry', () => {
  const quick = { baseMs: 1, maxMs: 2, jitter: 0 };

  it('temporary errors: retry, then success', async () => {
    const events: string[] = [];
    let n = 0;
    const ok = await retryStartup(
      async () => {
        n += 1;
        if (n < 3) throw new Error('getaddrinfo ENOTFOUND discord.com');
      },
      { phase: 'login', sleeper: new Sleeper(), log: (e) => events.push(e), ...quick },
    );
    expect(ok).toBe(true);
    expect(n).toBe(3);
    expect(events).toEqual(['login_retry', 'login_retry']);
  });

  it('fatal error: FatalStartupError with an explanation, no retry', async () => {
    let n = 0;
    await expect(
      retryStartup(
        async () => {
          n += 1;
          throw Object.assign(new Error('x'), { code: 'DisallowedIntents' });
        },
        { phase: 'login', sleeper: new Sleeper(), log: () => undefined, ...quick },
      ),
    ).rejects.toBeInstanceOf(FatalStartupError);
    expect(n).toBe(1);
  });

  it('stop interrupts the retries', async () => {
    const sleeper = new Sleeper();
    let n = 0;
    const run = retryStartup(
      async () => {
        n += 1;
        throw new Error('network down');
      },
      { phase: 'ready', sleeper, log: () => undefined, baseMs: 60_000, maxMs: 60_000, jitter: 0 },
    );
    await new Promise((r) => setTimeout(r, 20));
    sleeper.stop();
    expect(await run).toBe(false);
    expect(n).toBe(1);
  });
});
