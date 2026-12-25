import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * MCP plugin smoke: a real process (built from sources the same way as dist/dis-hive-mcp.mjs),
 * JSON-RPC over stdio and a fake Hub on a local WebSocket. Checks the contract, not code layout.
 */

interface Socket {
  send(data: string): void;
  on(event: 'message', listener: (data: Buffer) => void): void;
  close(): void;
}
interface FakeServer {
  on(event: 'connection', listener: (socket: Socket) => void): void;
  once(event: 'listening', listener: () => void): void;
  address(): { port: number };
  close(): void;
}
const wsModule = createRequire(createRequire(import.meta.url).resolve('hive-server/wire'))(
  'ws',
) as {
  WebSocketServer: new (options: { port: number; host: string }) => FakeServer;
};

type Json = Record<string, unknown>;

let dir: string;
let bundle: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dis-hive-mcp-smoke-'));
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

/** Fake Hub: accepts the token, answers plugin requests, records everything it got. */
class Hub {
  readonly received: Json[] = [];
  private socket?: Socket;
  readonly server: FakeServer;
  /** What Hub announces in `welcome` (`receipts`: delivery acknowledgements). */
  features?: string[];
  /** New Hub: the acknowledgement carries the request's `ackId`. */
  ackIds = false;
  /** Hub holds requests of these types (Discord is slow): the reply comes via `release`. */
  readonly hold = new Set<string>();
  private held: Json[] = [];
  /** A request of this type fails on Hub: the reply is `error` with its `ackId`. */
  failing?: { t: string; message: string };
  constructor() {
    this.server = new wsModule.WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.server.on('connection', (socket) => {
      this.socket = socket;
      socket.on('message', (data) => this.onMessage(JSON.parse(data.toString()) as Json));
    });
  }
  async listening(): Promise<this> {
    await new Promise<void>((resolve) => this.server.once('listening', resolve));
    return this;
  }
  get url(): string {
    return `ws://127.0.0.1:${this.server.address().port}`;
  }
  push(message: Json): void {
    this.socket?.send(JSON.stringify(message));
  }
  private reply(message: Json): void {
    this.socket?.send(JSON.stringify(message));
  }
  private onMessage(msg: Json): void {
    this.received.push(msg);
    const reqId = msg['reqId'];
    switch (msg['t']) {
      case 'hello':
        this.reply({
          t: 'welcome',
          v: 1,
          project: 'proj',
          user: { id: 'u1', name: 'owner' },
          agents: (msg['agents'] as Array<{ name: string }>).map((a) => a.name),
          lang: 'en',
          ...(this.features ? { features: this.features } : {}),
        });
        return;
      case 'post':
      case 'permission':
      case 'ask':
      case 'send':
      case 'note':
      case 'review':
      case 'goal':
        if (this.failing?.t === msg['t']) {
          this.reply({ t: 'error', message: this.failing.message, ackId: msg['ackId'] });
          return;
        }
        if (this.hold.has(String(msg['t']))) {
          this.held.push(msg);
          return;
        }
        this.reply(this.ack(msg, { ok: true }));
        return;
      case 'list':
        this.reply({
          t: 'list',
          reqId,
          agents: [{ name: 'smoke-agent', owner: 'owner', harness: 'claude', online: true }],
        });
        return;
      case 'history':
        this.reply({
          t: 'history',
          reqId,
          ok: true,
          where: 'chat',
          messages: [
            { id: '1', at: '2026-01-01T10:00:00.000Z', author: 'Owner', kind: 'human', text: 'hi' },
          ],
        });
        return;
      case 'threads':
        this.reply({ t: 'threads', reqId, threads: [] });
        return;
      case 'doc':
        this.reply({ t: 'reply', reqId, ok: true, text: 'https://discord.test/doc' });
        return;
      default:
    }
  }
  private ack(msg: Json, result: Json): Json {
    return { t: 'ack', of: msg['t'], ...result, ...(this.ackIds ? { id: msg['ackId'] } : {}) };
  }
  /** Reply to held requests (with this result). */
  release(result: Json): void {
    for (const msg of this.held.splice(0)) this.reply(this.ack(msg, result));
  }
  /** Cut the connection to the plugin (Hub restarting). */
  drop(): void {
    this.socket?.close();
  }
  close(): void {
    this.server.close();
  }
}

class Mcp {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  readonly out: Json[] = [];
  private nextId = 1;

  constructor(env: Record<string, string>) {
    const clean = { ...process.env, ...env } as Record<string, string | undefined>;
    for (const key of ['VITEST', 'TMUX', 'CLAUDE_PLUGIN_ROOT', 'DISHIVE_SESSION_ID'])
      delete clean[key];
    this.child = spawn(process.execPath, [bundle], { env: clean, stdio: 'pipe' });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line) this.out.push(JSON.parse(line) as Json);
      }
    });
    this.child.stderr.resume();
  }

  async call(method: string, params: Json = {}): Promise<Json> {
    const id = this.nextId++;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    let found: Json | undefined;
    await vi.waitFor(
      () => {
        found = this.out.find((m) => m['id'] === id);
        expect(found, `no answer to ${method}`).toBeDefined();
      },
      { timeout: 5000, interval: 15 },
    );
    return found as Json;
  }

  async tool(name: string, args: Json = {}): Promise<{ text: string; isError: boolean }> {
    const reply = await this.call('tools/call', { name, arguments: args });
    const result = reply['result'] as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
  }

  async init(client = 'claude-code'): Promise<Json> {
    return this.call('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: client, version: '1' },
      capabilities: {},
    });
  }

  /** JSON-RPC notification (no id), as Claude Code sends it. */
  notify(method: string, params: Json): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  stop(): void {
    this.child.kill();
  }
}

const hubs: Hub[] = [];
const sessions: Mcp[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
  for (const h of hubs.splice(0)) h.close();
});

async function start(extra: Record<string, string> = {}): Promise<{ mcp: Mcp; hub: Hub }> {
  const hub = await new Hub().listening();
  hubs.push(hub);
  const mcp = new Mcp({
    HOME: dir,
    DISHIVE_CONFIG: join(dir, 'none.json'),
    DISHIVE_HUB_URL: hub.url,
    DISHIVE_TOKEN: 'dh_smoke-token-0123456789',
    ...extra,
  });
  sessions.push(mcp);
  return { mcp, hub };
}

const toolNames = async (mcp: Mcp): Promise<string[]> =>
  (
    ((await mcp.call('tools/list'))['result'] as { tools: Array<{ name: string }> }).tools ?? []
  ).map((t) => t.name);

describe('MCP plugin', () => {
  it('initialize and tools/list: a studio session gets all tools', async () => {
    const { mcp } = await start({ DISHIVE_AGENT: 'smoke-agent' });
    const init = (await mcp.init())['result'] as Json;
    expect(init['serverInfo']).toEqual({ name: 'dis-hive', version: '0.1.0' });
    expect(String(init['instructions'])).toContain('discord_post');
    expect((init['capabilities'] as Json)['experimental']).toHaveProperty('claude/channel');

    const names = await toolNames(mcp);
    expect(names).toEqual(
      expect.arrayContaining([
        'discord_post',
        'ask_user',
        'send_to_agent',
        'read_history',
        'publish_doc',
        'request_review',
        'propose_goal',
        'spawn_department',
        'check_messages',
        'wait_for_messages',
        'dis_hive_status',
      ]),
    );
    expect(await mcp.call('ping')).toMatchObject({ result: {} });
    expect(await mcp.call('nope')).toMatchObject({ error: { code: -32601 } });
  });

  it('modes: member without studio tools, foreign session gets an empty server', async () => {
    const member = await start({ DISHIVE_JOIN: '1' });
    await member.mcp.init();
    const names = await toolNames(member.mcp);
    expect(names).toContain('discord_post');
    expect(names).not.toContain('propose_goal');
    expect(names).not.toContain('publish_doc');

    const off = await start();
    await off.mcp.init();
    expect(await toolNames(off.mcp)).toEqual([]);
    const denied = await off.mcp.tool('discord_post', { text: 'x' });
    expect(denied).toMatchObject({ isError: true });
    expect(off.hub.received).toHaveLength(0);
  });

  it('tools go to Hub: post, ask, send, note, list, history, threads, doc, review, goal', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent', DISHIVE_ROLE: 'dev' });
    await mcp.init();
    await vi.waitFor(async () => {
      const status = JSON.parse((await mcp.tool('dis_hive_status')).text) as Json;
      expect(status).toMatchObject({
        connected: true,
        project: 'proj',
        agent: 'smoke-agent',
        language: 'English',
      });
    });
    expect(hub.received[0]).toMatchObject({
      t: 'hello',
      v: 1,
      token: 'dh_smoke-token-0123456789',
      agents: [{ name: 'smoke-agent', harness: 'claude', role: 'dev', open: false }],
    });

    expect(await mcp.tool('discord_post', { text: 'готово', reply_to: '42' })).toEqual({
      text: 'published',
      isError: false,
    });
    expect(hub.received).toContainEqual(
      expect.objectContaining({ t: 'post', agent: 'smoke-agent', text: 'готово', replyTo: '42' }),
    );
    expect((await mcp.tool('discord_post', { text: '' })).isError).toBe(true);

    const ask = await mcp.tool('ask_user', { question: 'Какой?', options: ['а', 'б'] });
    expect(ask.text).toContain('sent; the answer will arrive');
    expect(hub.received).toContainEqual(
      expect.objectContaining({ t: 'ask', question: 'Какой?', options: ['а', 'б'] }),
    );

    expect((await mcp.tool('send_to_agent', { to: 'helper', text: 'эй' })).text).toBe('delivered');
    expect((await mcp.tool('send_note', { to: 'helper', text: 'fyi' })).text).toBe(
      'note delivered',
    );
    expect((await mcp.tool('list_agents')).text).toContain('smoke-agent');
    expect((await mcp.tool('read_history', { where: 'work' })).text).toContain('Owner: hi');
    expect((await mcp.tool('list_threads')).text).toBe('no threads');
    expect(
      (await mcp.tool('publish_doc', { title: 'План', summary: 'коротко', markdown: '# 1' })).text,
    ).toBe('document published: https://discord.test/doc');
    expect((await mcp.tool('request_review', { summary: 'готово' })).text).toContain(
      'handed in for review',
    );
    expect(
      (await mcp.tool('propose_goal', { title: 'HUD', summary: 'сделать', budget_pct: 20 })).text,
    ).toContain('went to the owner');
    expect(hub.received).toContainEqual(
      expect.objectContaining({ t: 'goal', title: 'HUD', budgetPct: 20 }),
    );
    expect((await mcp.tool('unknown_tool')).isError).toBe(true);
  });

  it('messages from Hub: inbox, answer to a question, language change, stop', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent' });
    await mcp.init();
    await vi.waitFor(() => expect(hub.received.some((m) => m['t'] === 'hello')).toBe(true));
    await vi.waitFor(async () =>
      expect(JSON.parse((await mcp.tool('dis_hive_status')).text)).toMatchObject({
        connected: true,
      }),
    );
    hub.push({
      t: 'deliver',
      agent: 'smoke-agent',
      msg: {
        id: '77',
        kind: 'human',
        author: 'Owner',
        authorId: 'u1',
        text: 'посмотри сборку',
        channel: 'proj · work',
      },
    });
    hub.push({ t: 'answer', agent: 'smoke-agent', askId: 'q1', answer: 'б', author: 'Owner' });
    hub.push({ t: 'lang', lang: 'ru' });
    hub.push({ t: 'stop', agent: 'smoke-agent', scope: 'session', by: 'Owner' });
    await vi.waitFor(() =>
      expect(mcp.out.filter((m) => m['method'] === 'notifications/claude/channel')).toHaveLength(4),
    );
    const inbox = (await mcp.tool('check_messages')).text;
    expect(inbox).toContain('Message from Owner (Discord #proj · work), id 77');
    expect(inbox).toContain('посмотри сборку');
    expect(inbox).toContain('Answer to question q1 from Owner: б');
    expect(inbox).toContain('The server language changed to Russian');
    expect(inbox).toContain('STOP from Owner');
    expect((await mcp.tool('check_messages')).text).toBe('no new messages');
    const waited = await mcp.tool('wait_for_messages', { timeout_sec: 1 });
    expect(waited.text).toBe('no messages arrived while waiting');
  });

  it('parallel calls get their own acks (by ackId), a failed request goes to its call at once', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent' });
    hub.ackIds = true;
    hub.hold.add('post');
    await mcp.init();
    await vi.waitFor(async () =>
      expect(JSON.parse((await mcp.tool('dis_hive_status')).text)).toMatchObject({
        connected: true,
      }),
    );
    // discord_post waits for Discord, but the agent message is acked at once: each gets its own
    // reply.
    const post = mcp.tool('discord_post', { text: 'итог' });
    await vi.waitFor(() => expect(hub.received.some((m) => m['t'] === 'post')).toBe(true));
    expect((await mcp.tool('send_to_agent', { to: 'helper', text: 'эй' })).text).toBe('delivered');
    hub.release({ ok: false, error: 'Too often' });
    expect(await post).toEqual({ text: 'Too often', isError: true });
    const ids = hub.received.filter((m) => m['ackId']).map((m) => m['ackId']);
    expect(new Set(ids).size).toBe(ids.length);

    hub.failing = { t: 'note', message: 'there is no agent ghost: call list_agents' };
    const started = Date.now();
    expect(await mcp.tool('send_note', { to: 'ghost', text: 'fyi' })).toEqual({
      text: 'there is no agent ghost: call list_agents',
      isError: true,
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('agent message: header with role and how to reply; no inbox repeat in a channel session', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent', DISHIVE_MANAGED: '1' });
    await mcp.init();
    await vi.waitFor(async () =>
      expect(JSON.parse((await mcp.tool('dis_hive_status')).text)).toMatchObject({
        connected: true,
      }),
    );
    hub.push({
      t: 'deliver',
      agent: 'smoke-agent',
      msg: {
        id: 'bus-1',
        kind: 'agent',
        author: 'lead',
        authorId: 'u1',
        authorRole: 'lead',
        text: 'сделай hello.txt',
        channel: 'bus',
      },
    });
    await vi.waitFor(() =>
      expect(mcp.out.filter((m) => m['method'] === 'notifications/claude/channel')).toHaveLength(1),
    );
    const shown = (
      mcp.out.find((m) => m['method'] === 'notifications/claude/channel')!['params'] as Json
    )['content'] as string;
    expect(shown).toContain('Mail from agent lead (the lead), id bus-1');
    expect(shown).toContain('Reply with send_to_agent to="lead"');
    expect(shown).not.toContain('discord_post');
    const again = (await mcp.tool('check_messages')).text;
    expect(again).toContain('(already shown above)');
    expect(again).not.toContain('сделай hello.txt');
    expect((await mcp.tool('check_messages')).text).toContain('you do not need to poll');
  });

  it('acks: a message is acknowledged, a repeat after a drop is not shown to the agent', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent' });
    hub.features = ['receipts'];
    await mcp.init();
    await vi.waitFor(() => expect(hub.received.some((m) => m['t'] === 'hello')).toBe(true));
    const hello = hub.received.find((m) => m['t'] === 'hello')!;
    expect(hello['features']).toEqual(['receipts']);
    const session = (hello['agents'] as Json[])[0]?.['session'];
    expect(typeof session).toBe('string');
    await vi.waitFor(async () =>
      expect(JSON.parse((await mcp.tool('dis_hive_status')).text)).toMatchObject({
        connected: true,
      }),
    );
    const letter = {
      t: 'deliver',
      agent: 'smoke-agent',
      msg: { id: '501', kind: 'human', author: 'Owner', authorId: 'u1', text: 'раз', channel: 'c' },
    };
    hub.push(letter);
    hub.push(letter);
    hub.push({
      t: 'answer',
      agent: 'smoke-agent',
      askId: 'q1',
      answer: 'да',
      author: 'O',
      id: 'ask-k1',
    });
    await vi.waitFor(() =>
      expect(hub.received.filter((m) => m['t'] === 'got')).toEqual([
        { t: 'got', agent: 'smoke-agent', ids: ['501'] },
        { t: 'got', agent: 'smoke-agent', ids: ['501'] },
        { t: 'got', agent: 'smoke-agent', ids: ['ask-k1'] },
      ]),
    );
    const inbox = (await mcp.tool('check_messages')).text;
    expect(inbox.split('Message from Owner')).toHaveLength(2);
    expect(inbox).toContain('Answer to question q1');
    // Hub restarted and sent the same message again: the agent has already seen it.
    hub.drop();
    await vi.waitFor(() => expect(hub.received.filter((m) => m['t'] === 'hello')).toHaveLength(2), {
      timeout: 5000,
    });
    hub.push(letter);
    await vi.waitFor(() => expect(hub.received.filter((m) => m['t'] === 'got')).toHaveLength(4));
    expect((await mcp.tool('check_messages')).text).toBe('no new messages');
  });

  it('a permission request without a verdict is resent after reconnect, one with a verdict is not', async () => {
    const { mcp, hub } = await start({ DISHIVE_AGENT: 'smoke-agent' });
    hub.features = ['receipts'];
    await mcp.init();
    await vi.waitFor(async () =>
      expect(JSON.parse((await mcp.tool('dis_hive_status')).text)).toMatchObject({
        connected: true,
      }),
    );
    const request = (id: string) =>
      mcp.notify('notifications/claude/channel/permission_request', {
        request_id: id,
        tool_name: 'Bash',
        description: 'run tests',
        input_preview: 'pnpm test',
      });
    request('p1');
    request('p2');
    const permissions = () => hub.received.filter((m) => m['t'] === 'permission');
    await vi.waitFor(() => expect(permissions()).toHaveLength(2));
    hub.push({
      t: 'verdict',
      agent: 'smoke-agent',
      requestId: 'p2',
      behavior: 'allow',
      by: 'Owner',
      id: 'perm-k2',
    });
    await vi.waitFor(() =>
      expect(
        hub.received.some((m) => m['t'] === 'got' && (m['ids'] as string[])[0] === 'perm-k2'),
      ).toBe(true),
    );
    hub.drop();
    await vi.waitFor(() => expect(permissions()).toHaveLength(3), { timeout: 5000 });
    expect(permissions()[2]).toMatchObject({ requestId: 'p1', tool: 'Bash' });
  });
});
