/**
 * Запуск Hub и ошибки Discord: что лечится повтором (сеть, временный сбой), а что — только
 * исправлением настроек (токен, intents, сервер), и тогда Hub говорит об этом прямо и выходит.
 */

/** Настройка неверна: повтор не поможет, нужен человек. Сообщение — на английском, для консоли и лога. */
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

/** Закрытия шлюза, после которых Discord не даёт переподключиться (discord-api-types GatewayCloseCodes). */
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
 * Сообщение для фатальной ошибки Discord или `undefined`, если ошибка временная (сеть, 5xx, лимиты).
 * `phase: 'ready'` — ещё и «нет доступа к серверу» (это настройка, а не сбой).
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
  // 10004 Unknown Guild, 50001 Missing Access: на этапе готовности это неверный id сервера или бот не добавлен.
  if (phase === 'ready' && (code === 10004 || code === 50001)) return MESSAGE.guild;
  return undefined;
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** Доля случайного разброса, 0..1 (чтобы после общего сбоя клиенты не пришли в одну секунду). */
  jitter?: number;
  random?: () => number;
}

/** Нарастающая пауза: base, 2·base, 4·base … не больше max; `attempt` считается с 0. */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs = 1_000, maxMs = 60_000, jitter = 0.2, random = Math.random } = options;
  const raw = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  const spread = raw * jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(raw + spread));
}

/** Пауза, которую можно прервать (остановка Hub посреди ожидания повтора). */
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

  /** Все ожидания заканчиваются сразу, новые — не ждут. */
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
 * Выполняет `attempt`, пока он не удастся: временная ошибка — повтор с нарастающей паузой,
 * фатальная — `FatalStartupError` с понятным сообщением. Остановка Hub обрывает повторы.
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
