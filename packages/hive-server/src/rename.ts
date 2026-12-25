import { RateLimitError, type RateLimitData } from 'discord.js';

/** A channel that can be renamed (text or voice). */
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
  /** How many channels hit the Discord limit and are waiting for a retry. */
  pending: number;
  /** In how many ms Discord will allow retrying the strictest of them. */
  retryMs: number;
}

export interface RenamerOptions {
  /** What to rename now: recomputed on every pass (from the channel names on the server). */
  targets: () => RenameTarget[];
  /** Reason for the Discord audit log. */
  reason: () => string;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Minimum ms before retrying after a limit (Discord: twice per 10 minutes per channel). */
  minRetryMs?: number;
}

/**
 * How long to wait after a rate limit refusal. Discord's channel name limit is a "sublimit": the
 * bucket headers in the 429 response are ordinary (`timeToReset` is seconds), while the real wait
 * (up to 10 minutes) is only in `Retry-After` — discord.js puts it in `retryAfter` and
 * `sublimitTimeout`.
 */
export function rateLimitWait(error: RateLimitError): number {
  return Math.max(error.retryAfter, error.sublimitTimeout, error.timeToReset, 0);
}

/**
 * Brings channel names to the server language: renamed in place, history stays. Discord allows
 * changing a channel name twice per 10 minutes: a channel that hit the limit waits on a timer
 * (the wait doesn't block the bot), the rest are renamed at once. What to rename is defined by
 * the channels' own state, so a repeat pass and a pass after a restart are safe: a renamed
 * channel is no longer a target, there are no duplicates. Passes run strictly one at a time.
 */
export class ChannelRenamer {
  /** Channel being renamed right now: only its request is rejected at once on a limit. */
  private current?: string;
  private timer?: NodeJS.Timeout;
  private running: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RenamerOptions) {}

  get scheduled(): boolean {
    return this.timer !== undefined;
  }

  /**
   * For the discord.js client's `rest.rejectOnRateLimit`: by default it silently waits out the
   * limit
   * (up to 10 minutes) in a queue. We reject only the rename this class performs — the bot's other
   * requests (document threads, permission edits) wait as usual.
   */
  rejects(data: Pick<RateLimitData, 'method' | 'url'>): boolean {
    if (this.current === undefined || data.method.toUpperCase() !== 'PATCH') return false;
    try {
      return new URL(data.url).pathname.endsWith(`/channels/${this.current}`);
    } catch {
      return false;
    }
  }

  /**
   * Pass over all targets. A call during another pass waits for it instead of running in parallel.
   */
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

  /** Cancel the scheduled retry (Hub stop, new pass). */
  stop(): void {
    clearTimeout(this.timer);
    delete this.timer;
  }
}
