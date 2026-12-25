/**
 * Hub startup and Discord errors: what a retry cures (network, temporary failure) and what only
 * fixing the settings does (token, intents, server); then the Hub says so plainly and exits.
 */

/**
 * Bad configuration: a retry won't help, a human is needed. Message in English, for console and
 * log.
 */
export class FatalStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalStartupError';
  }
}

const MESSAGE = {
  token:
    'Discord rejected the bot token (DISCORD_TOKEN). Copy the token from the Developer Portal (Bot -> Reset Token) and check it was not regenerated.',
  intents:
    'Discord refused the privileged intents. In the Developer Portal open Bot -> Privileged Gateway Intents and enable "Server Members Intent" and "Message Content Intent", then start the Hub again.',
  guild:
    'The bot cannot see the server DISCORD_SERVER_ID: check the server id and that the bot is added to this server.',
  config: 'Discord closed the connection with a configuration error',
};

/** Gateway closes after which Discord allows no reconnect (discord-api-types GatewayCloseCodes). */
const FATAL_CLOSE: Record<number, string> = {
  4004: MESSAGE.token,
  4010: `${MESSAGE.config} (invalid shard).`,
  4011: `${MESSAGE.config} (sharding required).`,
  4012: `${MESSAGE.config} (invalid API version).`,
  4013: MESSAGE.intents,
  4014: MESSAGE.intents,
};

export function fatalCloseMessage(code: number): string | undefined {
  return FATAL_CLOSE[code];
}

/**
 * Message for a fatal Discord error, or `undefined` if it is temporary (network, 5xx, limits).
 * `phase: 'ready'` also covers "no access to the server" (a setting, not a failure).
 */
export function fatalMessage(error: unknown, phase: 'login' | 'ready'): string | undefined {
  if (error instanceof FatalStartupError) return error.message;
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, status, message } = error as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const text = typeof message === 'string' ? message : '';
  if (code === 'TokenInvalid' || code === 'TokenMissing') return MESSAGE.token;
  if (code === 'DisallowedIntents' || code === 'InvalidIntents') return MESSAGE.intents;
  if (status === 401) return MESSAGE.token;
  if (typeof code === 'number' && FATAL_CLOSE[code]) return FATAL_CLOSE[code];
  if (/disallowed intents|privileged intent/i.test(text)) return MESSAGE.intents;
  if (/invalid token|authentication failed/i.test(text)) return MESSAGE.token;
  // 10004 Unknown Guild, 50001 Missing Access: at ready stage, a wrong server id or bot not added.
  if (phase === 'ready' && (code === 10004 || code === 50001)) return MESSAGE.guild;
  return undefined;
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /**
   * Share of random jitter, 0..1 (so clients don't all arrive in the same second after an outage).
   */
  jitter?: number;
  random?: () => number;
}

/** Growing pause: base, 2·base, 4·base … at most max; `attempt` counts from 0. */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs = 1_000, maxMs = 60_000, jitter = 0.2, random = Math.random } = options;
  const raw = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  const spread = raw * jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(raw + spread));
}

/** A pause that can be interrupted (Hub stop while waiting for a retry). */
export class Sleeper {
  private readonly wakers = new Set<() => void>();
  private stopped = false;

  sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }

  /** All waits end at once, new ones don't wait. */
  stop(): void {
    this.stopped = true;
    for (const wake of [...this.wakers]) wake();
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}

export interface RetryOptions extends BackoffOptions {
  phase: 'login' | 'ready';
  sleeper: Sleeper;
  log: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * Runs `attempt` until it succeeds: a temporary error retries with a growing pause, a fatal one
 * throws `FatalStartupError` with a clear message. Stopping the Hub aborts the retries.
 */
export async function retryStartup(
  attempt: () => Promise<void>,
  options: RetryOptions,
): Promise<boolean> {
  for (let n = 0; ; n += 1) {
    if (options.sleeper.isStopped) return false;
    try {
      await attempt();
      return true;
    } catch (error) {
      const fatal = fatalMessage(error, options.phase);
      if (fatal) throw new FatalStartupError(fatal);
      const delay = backoffDelay(n, options);
      options.log(`${options.phase}_retry`, {
        error: String(error instanceof Error ? error.message : error).slice(0, 300),
        attempt: n + 1,
        retryInMs: delay,
      });
      await options.sleeper.sleep(delay);
    }
  }
}
