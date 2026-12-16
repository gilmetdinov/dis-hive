import { RateLimitError, type RateLimitData } from 'discord.js';

/** Канал, который можно переименовать (текстовый или голосовой). */
export interface Renamable {
  id: string;
  name: string;
  setName(name: string, reason?: string): Promise<unknown>;
}

export interface RenameTarget {
  channel: Renamable;
  target: string;
}

export interface RenameResult {
  renamed: number;
  /** Сколько каналов упёрлось в лимит Discord и ждёт повтора. */
  pending: number;
  /** Через сколько мс Discord позволит повторить самый строгий из них. */
  retryMs: number;
}

export interface RenamerOptions {
  /** Что переименовать сейчас: считается заново при каждом проходе (по именам каналов на сервере). */
  targets: () => RenameTarget[];
  /** Причина для журнала аудита Discord. */
  reason: () => string;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Не раньше, чем через сколько мс повторять после лимита (Discord: дважды за 10 минут на канал). */
  minRetryMs?: number;
}

/**
 * Сколько ждать после отказа по лимиту. Лимит на имя канала у Discord — «подлимит»: заголовки
 * корзины в ответе 429 обычные (`timeToReset` — секунды), а настоящее ожидание (до 10 минут)
 * только в `Retry-After` — его discord.js кладёт в `retryAfter` и `sublimitTimeout`.
 */
export function rateLimitWait(error: RateLimitError): number {
  return Math.max(error.retryAfter, error.sublimitTimeout, error.timeToReset, 0);
}

/**
 * Приведение имён каналов к языку сервера: переименование на месте, история остаётся. Discord
 * разрешает менять имя канала дважды за 10 минут: канал, упёршийся в лимит, ждёт таймер
 * (ожидание не блокирует бота), остальные переименовываются сразу. Что переименовывать,
 * определяет само состояние каналов, поэтому повторный проход и проход после перезапуска
 * безопасны: переименованное уже не цель, дублей не бывает. Проходы идут строго по одному.
 */
export class ChannelRenamer {
  /** Канал, который переименовывается прямо сейчас: только его запрос при лимите отклоняется сразу. */
  private current?: string;
  private timer?: NodeJS.Timeout;
  private running: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RenamerOptions) {}

  get scheduled(): boolean {
    return this.timer !== undefined;
  }

  /**
   * Для `rest.rejectOnRateLimit` клиента discord.js: по умолчанию он молча ждёт конца лимита
   * (до 10 минут) в очереди. Отклоняем только переименование, которое делает этот класс, —
   * остальные запросы бота (треды документов, правки прав) ждут, как обычно.
   */
  rejects(data: Pick<RateLimitData, 'method' | 'url'>): boolean {
    if (this.current === undefined || data.method.toUpperCase() !== 'PATCH') return false;
    try {
      return new URL(data.url).pathname.endsWith(`/channels/${this.current}`);
    } catch {
      return false;
    }
  }

  /** Проход по всем целям. Вызов во время другого прохода ждёт его конца, а не идёт параллельно. */
  sync(): Promise<RenameResult> {
    const run = this.running.then(() => this.pass());
    this.running = run.catch(() => undefined);
    return run;
  }

  private async pass(): Promise<RenameResult> {
    this.stop();
    let renamed = 0;
    let retryMs = 0;
    let waiting = 0;
    for (const { channel, target } of this.options.targets()) {
      const from = channel.name;
      this.current = channel.id;
      try {
        await channel.setName(target, this.options.reason());
        renamed += 1;
        this.options.log('channel_renamed', { from, to: target, channel: channel.id });
      } catch (error) {
        if (error instanceof RateLimitError) {
          waiting += 1;
          retryMs = Math.max(retryMs, rateLimitWait(error));
        } else {
          this.options.log('rename_error', {
            channel: channel.id,
            from,
            to: target,
            error: String(error),
          });
        }
      } finally {
        delete this.current;
      }
    }
    if (waiting > 0) {
      const delay = Math.max(retryMs, this.options.minRetryMs ?? 30_000) + 2_000;
      this.options.log('rename_deferred', { channels: waiting, retryInMs: delay });
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.sync().catch((error) =>
          this.options.log('rename_error', { error: String(error) }),
        );
      }, delay);
      this.timer.unref();
    }
    return { renamed, pending: waiting, retryMs };
  }

  /** Отменить отложенный повтор (остановка Hub, новый проход). */
  stop(): void {
    clearTimeout(this.timer);
    delete this.timer;
  }
}
