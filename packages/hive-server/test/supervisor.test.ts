import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_CONFIG } from '../src/process-guard';
import { Supervisor, TunnelKeeper, type ChildLike } from '../src/supervisor';

class FakeChild extends EventEmitter {
  pid = 1;
  killed: string[] = [];
  stdout = new PassThrough();
  stderr = new PassThrough();
  constructor(private readonly dieOnSigterm = true) {
    super();
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(signal);
    if (signal === 'SIGKILL' || this.dieOnSigterm) setImmediate(() => this.exit(null, signal));
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
  }
}
const asChild = (c: FakeChild) => c as unknown as ChildLike;

type Log = Array<{ event: string; data?: Record<string, unknown> }>;
const logTo =
  (events: Log) =>
  (event: string, data?: Record<string, unknown>): void => {
    events.push({ event, ...(data ? { data } : {}) });
  };

describe('Hub supervision', () => {
  it('a crash: restart with a growing delay; a clean exit: done', async () => {
    const events: Log = [];
    const children: FakeChild[] = [];
    const supervisor = new Supervisor({
      log: logTo(events),
      baseMs: 5,
      maxMs: 40,
      jitter: 0,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        // The first three crash, the fourth exits normally.
        setImmediate(() => child.exit(children.length < 4 ? 1 : 0));
        return asChild(child);
      },
    });
    expect(await supervisor.run()).toBe(0);
    expect(children).toHaveLength(4);
    const delays = events.filter((e) => e.event === 'restart').map((e) => e.data?.['afterMs']);
    expect(delays).toEqual([5, 10, 20]);
  });

  it('bad configuration (code 78): no retries', async () => {
    let spawned = 0;
    const supervisor = new Supervisor({
      log: () => undefined,
      baseMs: 1,
      spawn: () => {
        spawned += 1;
        const child = new FakeChild();
        setImmediate(() => child.exit(EXIT_CONFIG));
        return asChild(child);
      },
    });
    expect(await supervisor.run()).toBe(EXIT_CONFIG);
    expect(spawned).toBe(1);
  });

  it('launch error (missing env variable, bad argument: codes 2 and 64): no retries either', async () => {
    for (const code of [2, 64]) {
      let spawned = 0;
      const supervisor = new Supervisor({
        log: () => undefined,
        baseMs: 1,
        spawn: () => {
          spawned += 1;
          const child = new FakeChild();
          setImmediate(() => child.exit(code));
          return asChild(child);
        },
      });
      expect(await supervisor.run()).toBe(code);
      expect(spawned).toBe(1);
    }
  });

  it('killed by a signal: a failure, restart', async () => {
    let spawned = 0;
    const supervisor = new Supervisor({
      log: () => undefined,
      baseMs: 1,
      jitter: 0,
      spawn: () => {
        spawned += 1;
        const child = new FakeChild();
        setImmediate(() => (spawned === 1 ? child.exit(null, 'SIGKILL') : child.exit(0)));
        return asChild(child);
      },
    });
    expect(await supervisor.run()).toBe(0);
    expect(spawned).toBe(2);
  });

  it('a process spawn error also restarts it, without crashing the supervisor', async () => {
    let spawned = 0;
    const supervisor = new Supervisor({
      log: () => undefined,
      baseMs: 1,
      jitter: 0,
      spawn: () => {
        spawned += 1;
        if (spawned === 1) throw new Error('EAGAIN');
        const child = new FakeChild();
        setImmediate(() => child.exit(0));
        return asChild(child);
      },
    });
    expect(await supervisor.run()).toBe(0);
    expect(spawned).toBe(2);
  });

  it('if the process ran long, the delay starts over', async () => {
    const events: Log = [];
    let clock = 0;
    let spawned = 0;
    const supervisor = new Supervisor({
      log: logTo(events),
      baseMs: 5,
      maxMs: 1000,
      jitter: 0,
      stableMs: 100,
      now: () => clock,
      spawn: () => {
        spawned += 1;
        const child = new FakeChild();
        // 1st and 2nd crash at once, 3rd "ran" 200 ms, 4th crashes at once, 5th exits normally.
        setImmediate(() => {
          if (spawned === 3) clock += 200;
          child.exit(spawned < 5 ? 1 : 0);
        });
        return asChild(child);
      },
    });
    expect(await supervisor.run()).toBe(0);
    const delays = events.filter((e) => e.event === 'restart').map((e) => e.data?.['afterMs']);
    expect(delays).toEqual([5, 10, 5, 10]);
  });

  it('a tunnel address change restarts Hub at once, without a delay', async () => {
    const envs: Array<Record<string, string>> = [];
    const children: FakeChild[] = [];
    const supervisor = new Supervisor({
      log: () => undefined,
      baseMs: 60_000,
      spawn: (env) => {
        envs.push(env);
        const child = new FakeChild();
        children.push(child);
        if (children.length === 2) setTimeout(() => child.exit(0), 20);
        return asChild(child);
      },
    });
    const run = supervisor.run();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    supervisor.setEnv({ DISHIVE_PUBLIC_URL: 'wss://a.trycloudflare.com' }, true);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(children[0]?.killed).toEqual(['SIGTERM']);
    expect(envs[1]).toEqual({ DISHIVE_PUBLIC_URL: 'wss://a.trycloudflare.com' });
    expect(await run).toBe(0);
  });

  it('stop: SIGTERM, and if ignored, SIGKILL after a wait', async () => {
    const child = new FakeChild(false);
    const supervisor = new Supervisor({
      log: () => undefined,
      stopGraceMs: 30,
      spawn: () => asChild(child),
    });
    const run = supervisor.run();
    await vi.waitFor(() => expect(supervisor['child']).toBeDefined());
    await supervisor.stop();
    expect(child.killed).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await run).toBe(0);
  });
});

describe('supervising a real process', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the process crashes twice, works the third time: the supervisor brings it up itself', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dis-hive-supervise-'));
    const counter = join(dir, 'runs');
    writeFileSync(counter, '0');
    const script = join(dir, 'worker.mjs');
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from 'node:fs';
       const n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) + 1;
       writeFileSync(${JSON.stringify(counter)}, String(n));
       if (n < 3) throw new Error('crash ' + n);
       process.exit(0);`,
    );
    const supervisor = new Supervisor({
      log: () => undefined,
      baseMs: 10,
      jitter: 0,
      spawn: (env) =>
        spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: 'ignore' }),
    });
    expect(await supervisor.run()).toBe(0);
    expect(readFileSync(counter, 'utf8')).toBe('3');
  });
});

describe('tunnel', () => {
  it('the address is taken from cloudflared output and reported as wss://', async () => {
    const urls: Array<string | undefined> = [];
    const child = new FakeChild();
    const tunnel = new TunnelKeeper({
      log: () => undefined,
      spawn: () => asChild(child),
      onUrl: (url) => urls.push(url),
    });
    tunnel.start();
    child.stderr.write('INF |  https://quiet-river-abc.trycloudflare.com  |\n');
    await vi.waitFor(() => expect(urls).toEqual(['wss://quiet-river-abc.trycloudflare.com']));
    tunnel.stop();
  });

  it('the tunnel crashed: the address is reset, the process restarted', async () => {
    const urls: Array<string | undefined> = [];
    const children: FakeChild[] = [];
    const tunnel = new TunnelKeeper({
      log: () => undefined,
      baseMs: 5,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return asChild(child);
      },
      onUrl: (url) => urls.push(url),
    });
    tunnel.start();
    children[0]?.stdout.write('https://one.trycloudflare.com\n');
    await vi.waitFor(() => expect(urls).toEqual(['wss://one.trycloudflare.com']));
    children[0]?.exit(1);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1]?.stdout.write('https://two.trycloudflare.com\n');
    await vi.waitFor(() => expect(urls.at(-1)).toBe('wss://two.trycloudflare.com'));
    expect(urls).toEqual(['wss://one.trycloudflare.com', undefined, 'wss://two.trycloudflare.com']);
    tunnel.stop();
  });

  it('cloudflared is not installed: report once and stop trying', async () => {
    const events: Log = [];
    let spawned = 0;
    let unavailable = false;
    const tunnel = new TunnelKeeper({
      log: logTo(events),
      baseMs: 1,
      onUnavailable: () => (unavailable = true),
      spawn: () => {
        spawned += 1;
        const child = new FakeChild();
        setImmediate(() =>
          child.emit(
            'error',
            Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }),
          ),
        );
        return asChild(child);
      },
      onUrl: () => undefined,
    });
    tunnel.start();
    await vi.waitFor(() => expect(unavailable).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned).toBe(1);
    expect(events.find((e) => e.event === 'tunnel_error')?.data?.['error']).toMatch(
      /not installed/,
    );
  });
});

describe('superviseSelf: a real process with a signal', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the worker crashes and comes back; SIGTERM to the supervisor stops both it and the worker', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dis-hive-supervise-self-'));
    const state = join(dir, 'state.json');
    writeFileSync(state, JSON.stringify({ runs: 0, pids: [] }));
    const script = join(dir, 'parent.mjs');
    const src = new URL('../src/supervisor.ts', import.meta.url).href;
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from 'node:fs';
       const file = ${JSON.stringify(state)};
       if (process.env.DISHIVE_SUPERVISED === '1') {
         const s = JSON.parse(readFileSync(file, 'utf8'));
         s.runs += 1; s.pids.push(process.pid);
         writeFileSync(file, JSON.stringify(s));
         if (s.runs === 1) process.exit(1);
         process.on('SIGTERM', () => process.exit(0));
         setInterval(() => {}, 1000);
       } else {
         const { superviseSelf } = await import(${JSON.stringify(src)});
         await superviseSelf({ label: 'smoke', args: [] });
       }`,
    );
    const parent = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: new URL('..', import.meta.url).pathname,
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolve) =>
      parent.on('exit', (code) => resolve(code)),
    );
    const read = () => JSON.parse(readFileSync(state, 'utf8')) as { runs: number; pids: number[] };
    await vi.waitFor(() => expect(read().runs).toBe(2), { timeout: 15_000, interval: 50 });
    const worker = read().pids[1] as number;
    parent.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(() => process.kill(worker, 0)).toThrow(); // the worker is already gone
  }, 30_000);
});
