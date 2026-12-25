import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Events } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hub } from '../src/hub';
import { FatalStartupError } from '../src/startup';
import { FakeClient, FakeGuild } from './support/fake-discord';
import { startHarness, type Harness } from './support/hub-harness';

/** Hub startup on Discord failures: retries with a pause, a clear refusal on bad configuration. */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const network = () =>
  Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' });
const quick = { baseMs: 5, maxMs: 10, jitter: 0 };
const names = (h0: Harness) => h0.events.map((e) => e.event);

class FlakyClient extends FakeClient {
  logins = 0;
  fetches = 0;
  constructor(
    guild: FakeGuild,
    private readonly failLogin: (n: number) => unknown,
    private readonly failFetch: (n: number) => unknown,
  ) {
    super(guild);
    const realFetch = this.guilds.fetch;
    this.guilds.fetch = async (id: string) => {
      this.fetches += 1;
      const error = this.failFetch(this.fetches);
      if (error) throw error;
      return realFetch(id);
    };
  }
  override async login(): Promise<string> {
    this.logins += 1;
    const error = this.failLogin(this.logins);
    if (error) throw error;
    return super.login();
  }
}

describe('Hub startup', () => {
  it('network down at login: retry with a pause, then Hub comes up', async () => {
    let client!: FlakyClient;
    h = await startHarness({
      retry: quick,
      makeClient: (guild) =>
        (client = new FlakyClient(
          guild,
          (n) => (n < 3 ? network() : undefined),
          () => undefined,
        )),
    });
    expect(client.logins).toBe(3);
    expect(names(h).filter((e) => e === 'login_retry')).toHaveLength(2);
    expect(names(h)).toContain('listening');
    expect(names(h)).toContain('ready');
  });

  it('temporary failure at ready: retry, the process does not exit', async () => {
    let client!: FlakyClient;
    h = await startHarness({
      retry: quick,
      makeClient: (guild) =>
        (client = new FlakyClient(
          guild,
          () => undefined,
          (n) => (n < 3 ? network() : undefined),
        )),
    });
    expect(client.fetches).toBe(3);
    expect(names(h).filter((e) => e === 'ready_retry')).toHaveLength(2);
  });
});

function bareHub(client: FakeClient, dir: string, port = 0) {
  const events: string[] = [];
  const hub = new Hub(
    {
      token: 't',
      guildId: client.guild.id,
      projects: [],
      port,
      stateFile: join(dir, 'state.json'),
      log: (event) => events.push(event),
      clientFactory: () => client.asClient(),
    },
    { retry: quick },
  );
  return { hub, events };
}

describe('fatal errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dis-hive-fatal-'));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('invalid token: a clear message, no retries', async () => {
    const client = new FlakyClient(
      new FakeGuild('o'),
      () => Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' }),
      () => undefined,
    );
    const { hub, events } = bareHub(client, dir);
    const error = await hub.start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FatalStartupError);
    expect((error as Error).message).toMatch(/DISCORD_TOKEN/);
    expect(client.logins).toBe(1);
    expect(events).not.toContain('login_retry');
    await hub.stop();
  });

  it('intents not enabled: a message about the Developer Portal', async () => {
    const client = new FlakyClient(
      new FakeGuild('o'),
      () =>
        Object.assign(new Error('Privileged intent provided is not enabled or whitelisted.'), {
          code: 'DisallowedIntents',
        }),
      () => undefined,
    );
    const { hub } = bareHub(client, dir);
    const error = await hub.start().catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/Message Content Intent/);
    await hub.stop();
  });

  it('Discord closed the gateway after login with code 4014: onFatal with an explanation', async () => {
    const client = new FakeClient(new FakeGuild('o'));
    const { hub } = bareHub(client, dir);
    const onFatal = vi.fn();
    hub.onFatal = onFatal;
    await hub.start();
    client.emit(Events.ShardDisconnect, { code: 4014 }, 0);
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.calls[0]?.[0]).toBeInstanceOf(FatalStartupError);
    expect(onFatal.mock.calls[0]?.[0].message).toMatch(/Intent/);
    // An ordinary disconnect: just logged, no stop.
    client.emit(Events.ShardDisconnect, { code: 1006 }, 0);
    expect(onFatal).toHaveBeenCalledTimes(1);
    await hub.stop();
  });

  it('bot not on the server (Unknown Guild at ready): onFatal, not endless retries', async () => {
    const client = new FlakyClient(
      new FakeGuild('o'),
      () => undefined,
      () => Object.assign(new Error('Unknown Guild'), { code: 10004 }),
    );
    const { hub } = bareHub(client, dir);
    const onFatal = vi.fn();
    hub.onFatal = onFatal;
    await hub.start();
    await vi.waitFor(() => expect(onFatal).toHaveBeenCalledTimes(1));
    expect(onFatal.mock.calls[0]?.[0].message).toMatch(/DISCORD_SERVER_ID/);
    expect(client.fetches).toBe(1);
    await hub.stop();
  });

  it('Discord client errors (error, shardError) are logged and do not crash the process', async () => {
    const client = new FakeClient(new FakeGuild('o'));
    const { hub, events } = bareHub(client, dir);
    await hub.start();
    expect(() => client.emit(Events.Error, new Error('socket hang up'))).not.toThrow();
    expect(() => client.emit(Events.ShardError, new Error('ws error'), 0)).not.toThrow();
    expect(events).toContain('discord_error');
    expect(events).toContain('discord_shard_error');
    await hub.stop();
  });

  it('port taken: start rejects with a clear error instead of hanging or crashing the process', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { port } = taken.address() as AddressInfo;
    const client = new FakeClient(new FakeGuild('o'));
    const { hub } = bareHub(client, dir, port);
    await expect(hub.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await hub.stop();
    taken.close();
  });
});
