import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  EXIT_CONFIG,
  background,
  describeError,
  installProcessGuards,
  redact,
  safely,
} from '../src/process-guard';

function setup(stop: () => Promise<void> = async () => undefined, stopTimeoutMs = 50) {
  const proc = new EventEmitter() as unknown as NodeJS.Process;
  const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const exit = vi.fn();
  const guards = installProcessGuards({
    log: (event, data) => events.push({ event, ...(data ? { data } : {}) }),
    stop,
    stopTimeoutMs,
    exit,
    proc,
  });
  return { proc, events, exit, guards };
}

describe('защита процесса', () => {
  it('необработанный reject пишется в лог с местом, процесс не выходит', () => {
    const { proc, events, exit } = setup();
    proc.emit('unhandledRejection', new Error('boom'), Promise.resolve());
    expect(events[0]?.event).toBe('unhandled_rejection');
    expect(events[0]?.data?.['error']).toBe('Error: boom');
    expect(String(events[0]?.data?.['where'])).toContain('process-guard.test');
    expect(exit).not.toHaveBeenCalled();
  });

  it('reject не с Error тоже логируется', () => {
    const { proc, events } = setup();
    proc.emit('unhandledRejection', 'просто строка');
    expect(events[0]?.data?.['error']).toBe('просто строка');
  });

  it('непойманное исключение: лог, stop, затем выход с кодом 1', async () => {
    const order: string[] = [];
    const { proc, events, exit } = setup(async () => {
      order.push('stop');
    });
    exit.mockImplementation(() => order.push('exit'));
    proc.emit('uncaughtException', new Error('crash'), 'uncaughtException');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(order).toEqual(['stop', 'exit']);
    expect(events.map((e) => e.event)).toEqual(['uncaught_exception', 'shutdown']);
  });

  it('SIGTERM и SIGINT останавливают с кодом 0, повторный сигнал при зависшей остановке — выход сразу', async () => {
    const { proc, exit } = setup(() => new Promise(() => undefined), 10_000);
    proc.emit('SIGTERM');
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();
    proc.emit('SIGINT');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('зависшая остановка обрывается по времени', async () => {
    const { proc, exit, events } = setup(() => new Promise(() => undefined), 30);
    proc.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(events.some((e) => e.event === 'shutdown_timeout')).toBe(true);
  });

  it('ошибка в stop не мешает выходу', async () => {
    const { proc, exit, events } = setup(async () => {
      throw new Error('disk full');
    });
    proc.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(events.some((e) => e.event === 'shutdown_error')).toBe(true);
  });

  it('shutdown по причине (неверный токен): код настройки, повторный вызов — та же остановка', async () => {
    const stop = vi.fn(async () => undefined);
    const { guards, exit } = setup(stop);
    await Promise.all([
      guards.shutdown(EXIT_CONFIG, 'configuration error'),
      guards.shutdown(EXIT_CONFIG, 'configuration error'),
    ]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(EXIT_CONFIG);
  });

  it('uninstall снимает обработчики', () => {
    const { proc, guards } = setup();
    guards.uninstall();
    expect(proc.listenerCount('unhandledRejection')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('токены не попадают в лог', () => {
  it('redact убирает токены приглашений и Discord', () => {
    const discord = `MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GabcDe.${'x'.repeat(27)}`;
    const text = redact(`failed for dh_abcdefghijklmnopqrstuvwx and ${discord}`);
    expect(text).not.toContain('dh_abcdefgh');
    expect(text).not.toContain(discord);
  });

  it('describeError прячет токен из текста ошибки', () => {
    const { error } = describeError(new Error('bad token dh_abcdefghijklmnopqrstuvwx'));
    expect(error).toBe('Error: bad token dh_***');
  });
});

describe('обёртки', () => {
  it('safely: исключение и reject одного вызова — в лог, следующий вызов работает', async () => {
    const events: string[] = [];
    let n = 0;
    const run = safely(
      (event) => events.push(event),
      'tick_error',
      () => {
        n += 1;
        if (n === 1) throw new Error('sync');
        if (n === 2) return Promise.reject(new Error('async'));
        return undefined;
      },
    );
    run();
    run();
    run();
    await Promise.resolve();
    await Promise.resolve();
    expect(n).toBe(3);
    expect(events).toEqual(['tick_error', 'tick_error']);
  });

  it('background: reject фоновой задачи — в лог', async () => {
    const events: string[] = [];
    background((event) => events.push(event), 'bg_error', Promise.reject(new Error('x')));
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['bg_error']);
  });
});
