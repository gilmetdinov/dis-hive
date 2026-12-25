/**
 * Process supervision: if it crashes, bring it up with a growing pause. Needed because launchd/tmux
 * start the Hub once and nobody restarts it after exit. The cloudflared tunnel is held by the
 * supervisor, not the Hub itself: the Hub restarts while the tunnel address stays the same.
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

/** The minimum the supervisor needs from a child process (replaced in tests). */
export interface ChildLike {
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  stdout?: Readable | null;
  stderr?: Readable | null;
}

export interface SupervisorOptions {
  /** Start the process; `env` is added to the environment (tunnel address). */
  spawn: (env: Record<string, string>) => ChildLike;
  log: GuardLog;
  /** Pause before the first restart and its ceiling, ms. */
  baseMs?: number;
  maxMs?: number;
  /** Ran this long: the start counts as successful, the pause starts over. */
  stableMs?: number;
  /** How long to wait for a clean stop before killing, ms. */
  stopGraceMs?: number;
  now?: () => number;
  /** No random jitter in the pause (tests). */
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

  /** Environment additions for next starts; `restart`: restart the current process right away. */
  setEnv(env: Record<string, string>, restart = false): void {
    const changed = Object.entries(env).some(([key, value]) => this.env[key] !== value);
    this.env = { ...this.env, ...env };
    if (restart && changed && this.child && !this.stopped) {
      this.restartRequested = true;
      this.child.kill('SIGTERM');
    }
  }

  /**
   * Exit code: 0 — stopped or the process exited itself, `EXIT_CONFIG` — bad setup, else start
   * error.
   */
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

  /** Stop: SIGTERM, wait stopGraceMs, then SIGKILL. */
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

// ── tunnel ───────────────────────────────────────────────────────────────────

export interface TunnelOptions {
  spawn: () => ChildLike;
  log: GuardLog;
  /** Tunnel address learned (wss://…) or lost (`undefined`). */
  onUrl: (url: string | undefined) => void;
  /** The tunnel program is missing: no retries. */
  onUnavailable?: () => void;
  baseMs?: number;
  maxMs?: number;
}

/** Cloudflare quick tunnel: a temporary https address without an account; if lost, raise anew. */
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

  /** Waits for the tunnel to exit; true: an address did appear. */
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
    // The program itself is missing: retrying is pointless; the Hub stays reachable locally.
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

// ── starting supervision from the command line ───────────────────────────────

export interface SuperviseCommand {
  /** Name in the log and the process list. */
  label: string;
  /** Child process arguments after the script path. */
  args: string[];
  /** Raise a cloudflared tunnel on this port and pass the address in DISHIVE_PUBLIC_URL. */
  tunnelPort?: number;
}

/** Spawns itself as a child (`node <script> …args` with DISHIVE_SUPERVISED=1) and supervises it. */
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
      // The address changed: the Hub restarts so invites carry the new one.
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
    // The Hub needs the address from the start; none in 20 s: start without it, pick it up later.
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
