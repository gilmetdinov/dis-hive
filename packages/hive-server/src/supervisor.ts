/**
 * Присмотр за процессом: упал — поднять с нарастающей паузой. Нужен, потому что launchd/tmux
 * запускают Hub один раз и после выхода его никто не поднимает. Туннель cloudflared держит
 * присмотрщик, а не сам Hub: Hub перезапускается, адрес туннеля остаётся прежним.
 */
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import {
  EXIT_CONFIG,
  NO_RESTART_CODES,
  installProcessGuards,
  type GuardLog,
} from './process-guard.js';
import { Sleeper, backoffDelay } from './startup.js';

/** Минимум от дочернего процесса, что нужен присмотрщику (подменяется в тестах). */
export interface ChildLike {
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  stdout?: Readable | null;
  stderr?: Readable | null;
}

export interface SupervisorOptions {
  /** Запустить процесс; `env` — добавка к окружению (адрес туннеля). */
  spawn: (env: Record<string, string>) => ChildLike;
  log: GuardLog;
  /** Пауза перед первым перезапуском и потолок, мс. */
  baseMs?: number;
  maxMs?: number;
  /** Проработал столько — считаем запуск удачным, пауза начинается заново. */
  stableMs?: number;
  /** Сколько ждать корректной остановки, прежде чем убить, мс. */
  stopGraceMs?: number;
  now?: () => number;
  /** Без случайного разброса паузы (тесты). */
  jitter?: number;
}

interface ExitOutcome {
  code: number | null;
  signal: string | null;
  error?: string;
}

export class Supervisor {
  private readonly sleeper = new Sleeper();
  private child?: ChildLike;
  private stopped = false;
  private restartRequested = false;
  private env: Record<string, string> = {};

  constructor(private readonly options: SupervisorOptions) {}

  /** Добавка к окружению следующих запусков; `restart` — перезапустить текущий процесс уже сейчас. */
  setEnv(env: Record<string, string>, restart = false): void {
    const changed = Object.entries(env).some(([key, value]) => this.env[key] !== value);
    this.env = { ...this.env, ...env };
    if (restart && changed && this.child && !this.stopped) {
      this.restartRequested = true;
      this.child.kill('SIGTERM');
    }
  }

  /** Код выхода: 0 — остановили или процесс вышел сам, `EXIT_CONFIG` — настройка неверна, иначе — ошибка запуска. */
  async run(): Promise<number> {
    const { log, now = Date.now } = this.options;
    const backoff = {
      baseMs: this.options.baseMs ?? 1_000,
      maxMs: this.options.maxMs ?? 60_000,
      jitter: this.options.jitter ?? 0.2,
    };
    const stableMs = this.options.stableMs ?? 60_000;
    let attempt = 0;
    while (!this.stopped) {
      const startedAt = now();
      const outcome = await this.runOnce();
      if (this.stopped) return outcome.code === EXIT_CONFIG ? EXIT_CONFIG : 0;
      if (this.restartRequested) {
        this.restartRequested = false;
        attempt = 0;
        log('restart', { reason: 'settings changed', afterMs: 0 });
        continue;
      }
      if (outcome.code === 0) {
        log('child_exit', { code: 0, note: 'clean exit, not restarting' });
        return 0;
      }
      if (outcome.code !== null && NO_RESTART_CODES.includes(outcome.code)) {
        log('child_exit', { code: outcome.code, note: 'configuration error, not restarting' });
        return outcome.code;
      }
      if (now() - startedAt >= stableMs) attempt = 0;
      const delay = backoffDelay(attempt, backoff);
      attempt += 1;
      log('restart', {
        code: outcome.code,
        signal: outcome.signal,
        ...(outcome.error ? { error: outcome.error } : {}),
        attempt,
        afterMs: delay,
      });
      await this.sleeper.sleep(delay);
    }
    return 0;
  }

  private runOnce(): Promise<ExitOutcome> {
    return new Promise<ExitOutcome>((resolve) => {
      let child: ChildLike;
      try {
        child = this.options.spawn(this.env);
      } catch (error) {
        resolve({ code: null, signal: null, error: String(error) });
        return;
      }
      this.child = child;
      let done = false;
      const finish = (result: ExitOutcome) => {
        if (done) return;
        done = true;
        if (this.child === child) delete this.child;
        resolve(result);
      };
      child.once('exit', (code, signal) => finish({ code, signal }));
      child.once('error', (error) => finish({ code: null, signal: null, error: String(error) }));
    });
  }

  /** Остановить: SIGTERM, ждать stopGraceMs, затем SIGKILL. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.sleeper.stop();
    const child = this.child;
    if (!child) return;
    const grace = this.options.stopGraceMs ?? 15_000;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => {
        this.options.log('child_kill', { pid: child.pid });
        child.kill('SIGKILL');
      }, grace);
      const done = () => {
        clearTimeout(kill);
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
      if (!child.kill('SIGTERM')) done();
    });
  }
}

// ── туннель ──────────────────────────────────────────────────────────────────

export interface TunnelOptions {
  spawn: () => ChildLike;
  log: GuardLog;
  /** Адрес туннеля узнан (wss://…) или потерян (`undefined`). */
  onUrl: (url: string | undefined) => void;
  /** Программы туннеля нет — повторов не будет. */
  onUnavailable?: () => void;
  baseMs?: number;
  maxMs?: number;
}

/** Cloudflare quick tunnel: временный https-адрес без аккаунта; пропал — поднимаем заново. */
export class TunnelKeeper {
  private readonly sleeper = new Sleeper();
  private child?: ChildLike;
  private gaveUp = false;

  constructor(private readonly options: TunnelOptions) {}

  start(): void {
    void this.loop();
  }

  private async loop(): Promise<void> {
    const { log } = this.options;
    for (let attempt = 0; !this.sleeper.isStopped; attempt += 1) {
      const gotUrl = await this.runOnce();
      if (this.sleeper.isStopped || this.gaveUp) return;
      this.options.onUrl(undefined);
      const delay = backoffDelay(gotUrl ? 0 : attempt, {
        baseMs: this.options.baseMs ?? 2_000,
        maxMs: this.options.maxMs ?? 60_000,
      });
      log('tunnel_restart', { afterMs: delay });
      await this.sleeper.sleep(delay);
    }
  }

  /** Ждёт выхода туннеля; true — адрес успел появиться. */
  private runOnce(): Promise<boolean> {
    return new Promise((resolve) => {
      let child: ChildLike;
      try {
        child = this.options.spawn();
      } catch (error) {
        this.fail(error);
        resolve(false);
        return;
      }
      this.child = child;
      let gotUrl = false;
      const onData = (chunk: Buffer) => {
        const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(chunk.toString());
        if (!match) return;
        gotUrl = true;
        const url = match[0].replace('https://', 'wss://');
        this.options.log('tunnel', { url });
        this.options.onUrl(url);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', (error) => {
        this.fail(error);
        resolve(false);
      });
      child.once('exit', (code) => {
        this.options.log('tunnel_exit', { code });
        resolve(gotUrl);
      });
    });
  }

  private fail(error: unknown): void {
    const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    this.options.log('tunnel_error', {
      error: missing ? 'cloudflared is not installed (brew install cloudflared)' : String(error),
    });
    // Нет самой программы — повтор бессмысленен; Hub остаётся доступным локально.
    if (missing) {
      this.gaveUp = true;
      this.options.onUnavailable?.();
    }
  }

  stop(): void {
    this.sleeper.stop();
    this.child?.kill('SIGTERM');
  }
}

// ── запуск присмотра из командной строки ─────────────────────────────────────

export interface SuperviseCommand {
  /** Имя в журнале и в списке процессов. */
  label: string;
  /** Аргументы дочернего процесса после пути к скрипту. */
  args: string[];
  /** Поднять туннель cloudflared на этот порт и передавать адрес в DISHIVE_PUBLIC_URL. */
  tunnelPort?: number;
}

/** Запускает себя же дочерним процессом (`node <скрипт> …args` с DISHIVE_SUPERVISED=1) и присматривает за ним. */
export async function superviseSelf(command: SuperviseCommand): Promise<never> {
  const log: GuardLog = (event, data) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
  const script = process.argv[1];
  if (!script) throw new Error('cannot find the script path to supervise');
  const supervisor = new Supervisor({
    log,
    spawn: (env) =>
      spawn(process.execPath, [...process.execArgv, script, ...command.args], {
        stdio: 'inherit',
        argv0: `${command.label}-worker`,
        env: { ...process.env, ...env, DISHIVE_SUPERVISED: '1' },
      }),
  });
  let tunnel: TunnelKeeper | undefined;
  let urlSeen: (() => void) | undefined;
  if (command.tunnelPort !== undefined) {
    const port = command.tunnelPort;
    tunnel = new TunnelKeeper({
      log,
      spawn: () =>
        spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      onUnavailable: () => urlSeen?.(),
      // Адрес поменялся — Hub перезапускается, чтобы приглашения выдавали новый.
      onUrl: (url) => {
        if (url) {
          supervisor.setEnv({ DISHIVE_PUBLIC_URL: url }, true);
          urlSeen?.();
        }
      },
    });
  }
  const guards = installProcessGuards({
    log,
    stop: async () => {
      tunnel?.stop();
      await supervisor.stop();
    },
    stopTimeoutMs: 20_000,
  });
  void guards;
  if (tunnel) {
    // Адрес нужен Hub с первой секунды; не появился за 20 с — стартуем без него, подхватим позже.
    const first = new Promise<void>((resolve) => {
      urlSeen = resolve;
      setTimeout(resolve, 20_000);
    });
    tunnel.start();
    await first;
  }
  const code = await supervisor.run();
  tunnel?.stop();
  process.exit(code);
}
