/**
 * Keeps the process from dying on a single error: an unhandled rejection is logged and we carry on;
 * an uncaught exception or a stop signal flushes state (`stop`) with a time limit and exits.
 * Exit code 0 — stopped, 1 — crashed, `EXIT_CONFIG` — bad setup, a retry won't help.
 */

export const EXIT_FAILURE = 1;
/** Like EX_CONFIG in sysexits.h: bad token, intents not enabled — a restart changes nothing. */
export const EXIT_CONFIG = 78;
/** "Bad invocation" codes (missing variable, bad argument): the supervisor doesn't retry them. */
export const NO_RESTART_CODES: readonly number[] = [2, 64, EXIT_CONFIG];

export type GuardLog = (event: string, data?: Record<string, unknown>) => void;

export interface GuardOptions {
  log: GuardLog;
  /** Flush state to disk and close connections (`Hub.stop`). */
  stop: () => Promise<void>;
  /** How long to wait for `stop`, ms. */
  stopTimeoutMs?: number;
  /** Override for tests. */
  exit?: (code: number) => void;
  proc?: Pick<NodeJS.Process, 'on' | 'off'>;
}

export interface Guards {
  /** Stop for a reason the caller knows (e.g. a bad token): stop, then exit. */
  shutdown(code: number, reason: string): Promise<void>;
  uninstall(): void;
}

/** Tokens must not reach the log, even through the text of someone else's error. */
export function redact(text: string): string {
  return text
    .replace(/\bdh_[A-Za-z0-9_-]{8,}/g, 'dh_***')
    .replace(/\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}\b/g, '***');
}

/** Error for the log: message and a few top stack lines (that's where it happened). */
export function describeError(error: unknown): { error: string; where?: string } {
  if (error instanceof Error) {
    const where = (error.stack ?? '')
      .split('\n')
      .slice(1, 7)
      .map((line) => line.trim())
      .join(' | ');
    return {
      error: redact(`${error.name}: ${error.message}`),
      ...(where ? { where: redact(where) } : {}),
    };
  }
  return {
    error: redact(typeof error === 'string' ? error : (JSON.stringify(error) ?? String(error))),
  };
}

export function installProcessGuards(options: GuardOptions): Guards {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.stopTimeoutMs ?? 10_000;
  let stopping: Promise<void> | undefined;

  const shutdown = (code: number, reason: string): Promise<void> => {
    if (stopping) return stopping;
    options.log('shutdown', { reason, code });
    stopping = (async () => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      try {
        const outcome = await Promise.race([
          options.stop().then(() => 'stopped' as const),
          timeout,
        ]);
        if (outcome === 'timeout') options.log('shutdown_timeout', { afterMs: timeoutMs });
      } catch (error) {
        options.log('shutdown_error', describeError(error));
      } finally {
        clearTimeout(timer);
      }
      exit(code);
    })();
    return stopping;
  };

  const onRejection = (reason: unknown) => {
    options.log('unhandled_rejection', describeError(reason));
  };
  const onException = (error: Error, origin?: string) => {
    options.log('uncaught_exception', { ...describeError(error), ...(origin ? { origin } : {}) });
    // A second exception during shutdown: nothing left to wait for.
    if (stopping) exit(EXIT_FAILURE);
    else void shutdown(EXIT_FAILURE, 'uncaught exception');
  };
  const onSignal = (signal: NodeJS.Signals) => {
    // A repeated signal while shutdown hangs — exit at once.
    if (stopping) exit(EXIT_FAILURE);
    else void shutdown(0, signal);
  };
  const onTerm = () => onSignal('SIGTERM');
  const onInt = () => onSignal('SIGINT');
  // Terminal window or tmux session closed: same as SIGTERM.
  const onHup = () => onSignal('SIGHUP');

  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);
  proc.on('SIGTERM', onTerm);
  proc.on('SIGINT', onInt);
  proc.on('SIGHUP', onHup);
  return {
    shutdown,
    uninstall() {
      proc.off('unhandledRejection', onRejection);
      proc.off('uncaughtException', onException);
      proc.off('SIGTERM', onTerm);
      proc.off('SIGINT', onInt);
      proc.off('SIGHUP', onHup);
    },
  };
}

/**
 * Wrapper for an event or timer handler: an exception (or rejection) from one call is logged
 * and doesn't disturb the next ones.
 */
export function safely<A extends unknown[]>(
  log: GuardLog,
  event: string,
  fn: (...args: A) => unknown,
): (...args: A) => void {
  return (...args: A) => {
    try {
      const result = fn(...args);
      if (result instanceof Promise)
        result.catch((error: unknown) => log(event, describeError(error)));
    } catch (error) {
      log(event, describeError(error));
    }
  };
}

/** Fire-and-forget background task: errors go to the log, not to an unhandled rejection. */
export function background(log: GuardLog, event: string, work: Promise<unknown>): void {
  work.catch((error: unknown) => log(event, describeError(error)));
}
