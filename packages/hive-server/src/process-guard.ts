/**
 * Защита процесса от падения из-за одной ошибки: необработанный reject пишем в лог и живём дальше,
 * непойманное исключение и сигналы остановки — сброс состояния (`stop`) с ограничением по времени
 * и выход. Код выхода 0 — остановили, 1 — упали, `EXIT_CONFIG` — настройка неверна, повтор не поможет.
 */

export const EXIT_FAILURE = 1;
/** Как EX_CONFIG в sysexits.h: неверный токен, не включены intents — перезапуск ничего не изменит. */
export const EXIT_CONFIG = 78;
/** Коды «неверный запуск» (нет переменной, неверный аргумент): присмотрщик их не повторяет. */
export const NO_RESTART_CODES: readonly number[] = [2, 64, EXIT_CONFIG];

export type GuardLog = (event: string, data?: Record<string, unknown>) => void;

export interface GuardOptions {
  log: GuardLog;
  /** Сбросить состояние на диск и закрыть соединения (`Hub.stop`). */
  stop: () => Promise<void>;
  /** Сколько ждать `stop`, мс. */
  stopTimeoutMs?: number;
  /** Подмена для тестов. */
  exit?: (code: number) => void;
  proc?: Pick<NodeJS.Process, 'on' | 'off'>;
}

export interface Guards {
  /** Остановка по причине, известной вызывающему (например, неверный токен): stop, затем выход. */
  shutdown(code: number, reason: string): Promise<void>;
  uninstall(): void;
}

/** Токены не должны попадать в лог даже через текст чужой ошибки. */
export function redact(text: string): string {
  return text
    .replace(/\bdh_[A-Za-z0-9_-]{8,}/g, 'dh_***')
    .replace(/\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}\b/g, '***');
}

/** Ошибка для лога: текст и несколько верхних строк стека (там — место, где она случилась). */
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
    // Второе исключение посреди остановки: ждать больше нечего.
    if (stopping) exit(EXIT_FAILURE);
    else void shutdown(EXIT_FAILURE, 'uncaught exception');
  };
  const onSignal = (signal: NodeJS.Signals) => {
    // Повторный сигнал при зависшей остановке — выходим сразу.
    if (stopping) exit(EXIT_FAILURE);
    else void shutdown(0, signal);
  };
  const onTerm = () => onSignal('SIGTERM');
  const onInt = () => onSignal('SIGINT');
  // Закрыли окно терминала или tmux-сессию: так же, как SIGTERM.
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
 * Обёртка для обработчика события или таймера: исключение (и reject) одного вызова попадает в лог
 * и не мешает следующим.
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

/** Фоновая задача без ожидания: ошибка — в лог, а не в необработанный reject. */
export function background(log: GuardLog, event: string, work: Promise<unknown>): void {
  work.catch((error: unknown) => log(event, describeError(error)));
}
