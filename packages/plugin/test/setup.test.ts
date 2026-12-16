import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { discoverConfigs } from '../src/host';
import { parseSetupArgs, readToken, setup, type SetupIo } from '../src/cli-cmds';

/** `--setup`: токен только через stdin или DISHIVE_TOKEN, адрес — wss:// (ws:// только локальный). */

const TOKEN = 'dh_test-token-0123456789abcdef';

describe('разбор --setup', () => {
  it('адрес и флаги', () => {
    expect(
      parseSetupArgs(['wss://hub.example.com', '--agent', 'Bot', '--role', 'Dev', '--open']),
    ).toEqual({
      url: 'wss://hub.example.com',
      agent: 'bot',
      role: 'dev',
      open: true,
    });
    expect(parseSetupArgs(['ws://127.0.0.1:8790']).url).toBe('ws://127.0.0.1:8790');
  });

  it('старая форма с токеном аргументом отвергается и объясняется', () => {
    expect(() => parseSetupArgs(['wss://hub.example.com', TOKEN, '--agent', 'bot'])).toThrow(
      /must not be passed on the command line.*stdin.*DISHIVE_TOKEN/s,
    );
    // Токен в любом месте среди позиционных.
    expect(() => parseSetupArgs([TOKEN, 'wss://hub.example.com'])).toThrow(/must not be passed/);
  });

  it('ws:// на чужой адрес, нет адреса, неизвестный флаг', () => {
    expect(() => parseSetupArgs(['ws://hub.example.com'])).toThrow(/clear text/);
    expect(() => parseSetupArgs([])).toThrow(/Hub address is missing/);
    expect(() => parseSetupArgs(['wss://h.example.com', '--token', TOKEN])).toThrow(
      /unknown option/,
    );
    expect(() => parseSetupArgs(['wss://h.example.com', '--agent'])).toThrow(/needs a value/);
  });
});

const streamOf = (text: string, tty = false) => {
  const stream = new PassThrough();
  stream.end(text);
  return Object.assign(stream, { isTTY: tty }) as unknown as NodeJS.ReadStream;
};

describe('откуда берётся токен', () => {
  const silent = () => undefined;

  it('переменная окружения важнее stdin', async () => {
    expect(
      await readToken({
        env: { DISHIVE_TOKEN: ` ${TOKEN} ` },
        stdin: streamOf('other'),
        prompt: silent,
      }),
    ).toBe(TOKEN);
  });

  it('stdin из канала: первая «строка», пробелы и перевод строки отброшены', async () => {
    expect(await readToken({ env: {}, stdin: streamOf(`${TOKEN} \r\n`), prompt: silent })).toBe(
      TOKEN,
    );
    expect(await readToken({ env: {}, stdin: streamOf(''), prompt: silent })).toBe('');
  });
});

describe('setup() в процессе', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dis-hive-setup-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const io = (file: string, text: string, check = vi.fn(async () => 0)): Partial<SetupIo> => ({
    env: {},
    stdin: streamOf(text),
    prompt: () => undefined,
    configFile: file,
    check,
  });

  it('сохраняет адрес и токен с правами 0600, даже если файл уже был с широкими', async () => {
    const file = join(dir, 'a', 'plugin.json');
    const check = vi.fn(async () => 0);
    expect(await setup(['wss://hub.example.com', '--agent', 'bot'], io(file, TOKEN, check))).toBe(
      0,
    );
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      hubUrl: 'wss://hub.example.com',
      token: TOKEN,
      agent: 'bot',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(check).toHaveBeenCalledWith('wss://hub.example.com', TOKEN);

    chmodSync(file, 0o644);
    await setup(['wss://hub.example.com'], io(file, TOKEN));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('без токена, со старой формой и с чужим ws:// — код 2 и файл не создаётся', async () => {
    const file = join(dir, 'b', 'plugin.json');
    const check = vi.fn(async () => 0);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await setup(['wss://hub.example.com'], io(file, '', check))).toBe(2);
    expect(await setup(['wss://hub.example.com', TOKEN], io(file, TOKEN, check))).toBe(2);
    expect(await setup(['ws://hub.example.com'], io(file, TOKEN, check))).toBe(2);
    expect(existsSync(file)).toBe(false);
    expect(check).not.toHaveBeenCalled();
    quiet.mockRestore();
  });
});

// ── настоящий процесс: собранный плагин и поддельный Hub ─────────────────────

interface FakeServer {
  on(
    event: 'connection',
    listener: (socket: {
      send(d: string): void;
      on(e: 'message', l: (d: Buffer) => void): void;
    }) => void,
  ): void;
  once(event: 'listening', listener: () => void): void;
  address(): { port: number };
  close(): void;
}
const wsModule = createRequire(createRequire(import.meta.url).resolve('hive-server/wire'))(
  'ws',
) as {
  WebSocketServer: new (options: { port: number; host: string }) => FakeServer;
};

describe('собранный плагин: --setup', () => {
  let dir: string;
  let bundle: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dis-hive-setup-e2e-'));
    bundle = join(dir, 'dis-hive-mcp.mjs');
    buildSync({
      entryPoints: [fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      outfile: bundle,
      logLevel: 'silent',
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[], stdin: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; out: string; err: string; argv: string[] }>(
      (resolve) => {
        const argv = [bundle, ...args];
        const child = spawn(process.execPath, argv, {
          env: { ...process.env, VITEST: '', ...env },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => resolve({ code, out, err, argv }));
        child.stdin.end(stdin);
      },
    );
  }

  it('токен из stdin: сохранён, Hub получил его в hello, в аргументах процесса токена нет', async () => {
    const server = new wsModule.WebSocketServer({ port: 0, host: '127.0.0.1' });
    const hello: Array<Record<string, unknown>> = [];
    server.on('connection', (socket) => {
      socket.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        hello.push(msg);
        socket.send(
          JSON.stringify({
            t: 'welcome',
            v: 1,
            project: 'proj',
            user: { id: 'u', name: 'owner' },
            agents: [],
            lang: 'en',
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const url = `ws://127.0.0.1:${server.address().port}`;
    const file = join(dir, 'plugin.json');
    writeFileSync(file, '{}', { mode: 0o644 });
    const result = await run(['--setup', url, '--agent', 'Bot'], `${TOKEN}\n`, {
      DISHIVE_CONFIG: file,
    });
    server.close();
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Hub accepted the token');
    expect(hello[0]).toMatchObject({ t: 'hello', token: TOKEN });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      hubUrl: url,
      token: TOKEN,
      agent: 'bot',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(result.argv.join(' ')).not.toContain(TOKEN);
  });

  it('токен через DISHIVE_TOKEN работает так же', async () => {
    const file = join(dir, 'env.json');
    // Hub недоступен — проверяем только сохранение и код 1 «не достучались».
    const result = await run(['--setup', 'ws://127.0.0.1:9'], '', {
      DISHIVE_CONFIG: file,
      DISHIVE_TOKEN: TOKEN,
    });
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe(TOKEN);
    expect(result.code).toBe(1);
    expect(result.err).toContain('cannot reach');
  });

  it('старая форма (токен аргументом) не принимается и ничего не пишет', async () => {
    const file = join(dir, 'legacy.json');
    const result = await run(['--setup', 'wss://hub.example.com', TOKEN, '--agent', 'bot'], '', {
      DISHIVE_CONFIG: file,
    });
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/must not be passed on the command line/);
    expect(existsSync(file)).toBe(false);
  });

  it('ws:// на чужой адрес отвергается до сохранения', async () => {
    const file = join(dir, 'foreign.json');
    const result = await run(['--setup', 'ws://hub.example.com'], TOKEN, { DISHIVE_CONFIG: file });
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/clear text/);
    expect(existsSync(file)).toBe(false);
  });
});

describe('плагин не подключается к чужому ws://', () => {
  it('адрес из окружения проверяется при запуске: в stderr отказ, соединения нет', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dis-hive-plugin-url-'));
    const bundle = join(dir, 'dis-hive-mcp.mjs');
    buildSync({
      entryPoints: [fileURLToPath(new URL('../src/mcp.ts', import.meta.url))],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      outfile: bundle,
      logLevel: 'silent',
    });
    const child = spawn(process.execPath, [bundle], {
      env: {
        ...process.env,
        VITEST: '',
        HOME: dir,
        DISHIVE_CONFIG: join(dir, 'none.json'),
        DISHIVE_AGENT: 'url-test',
        DISHIVE_HUB_URL: 'ws://hub.example.com:8790',
        DISHIVE_TOKEN: TOKEN,
      },
      stdio: 'pipe',
    });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-code', version: '1' }, capabilities: {} } })}\n`,
    );
    try {
      await vi.waitFor(() => expect(err).toMatch(/Refusing ws:\/\/hub\.example\.com:8790/), {
        timeout: 5000,
      });
      expect(err).not.toContain(TOKEN);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('адрес Hub у сервиса запуска', () => {
  it('файлы настроек с ws:// не на этом компьютере пропускаются, с сообщением', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dis-hive-host-cfg-'));
    try {
      const make = (name: string, hubUrl: string, token: string) =>
        writeFileSync(join(dir, name), JSON.stringify({ hubUrl, token }));
      make('ok.json', 'wss://hub.example.com', 'dh_one-0123456789abcdef');
      make('local.json', 'ws://127.0.0.1:8790', 'dh_two-0123456789abcdef');
      make('bad.json', 'ws://hub.example.com', 'dh_three-0123456789abcdef');
      const problems: string[] = [];
      const found = discoverConfigs(dir, (config, problem) =>
        problems.push(`${config}: ${problem}`),
      );
      expect(found.map((c) => c.hubUrl).sort()).toEqual(
        ['wss://hub.example.com', 'ws://127.0.0.1:8790'].sort(),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('bad.json');
      expect(problems[0]).toMatch(/clear text/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
