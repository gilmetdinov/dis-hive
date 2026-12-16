import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, Events } from 'discord.js';
import { WebSocket } from 'ws';
import { expect, vi } from 'vitest';
import { Hub } from '../../src/hub';
import { messages, type Language } from '../../src/i18n';
import { Store, type MemberRole } from '../../src/store';
import {
  FakeClient,
  FakeGuild,
  FakeInteraction,
  FakeMessage,
  type FakeChannel,
  type FakeMember,
} from './fake-discord';

export const PROJECT = 'proj';
export const OWNER = 'u-owner';
export const OPERATOR = 'u-operator';
export const STRANGER = 'u-stranger';

type Wire = Record<string, unknown> & { t: string };

/** Подключение «плагина» к настоящему сокету Hub: что пришло — в `inbox`. */
export class Peer {
  readonly inbox: Wire[] = [];
  closed?: { code: number };

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.inbox.push(JSON.parse(data.toString()) as Wire));
    ws.on('close', (code) => {
      this.closed = { code };
    });
  }

  static async open(port: number): Promise<Peer> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return new Peer(ws);
  }

  send(message: Wire): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Дождаться сообщения (и забрать его из очереди). */
  async take(match: (m: Wire) => boolean): Promise<Wire> {
    let found: Wire | undefined;
    await vi.waitFor(
      () => {
        const index = this.inbox.findIndex(match);
        expect(
          index,
          `wire message not received; inbox: ${JSON.stringify(this.inbox)}`,
        ).toBeGreaterThanOrEqual(0);
        found = this.inbox.splice(index, 1)[0];
      },
      { timeout: 4000, interval: 15 },
    );
    return found as Wire;
  }

  takeType(t: string, extra: (m: Wire) => boolean = () => true): Promise<Wire> {
    return this.take((m) => m.t === t && extra(m));
  }

  close(): void {
    this.ws.close();
  }
}

export interface Harness {
  hub: Hub;
  guild: FakeGuild;
  client: FakeClient;
  store: Store;
  port: number;
  events: Array<{ event: string; data?: Record<string, unknown> }>;
  channels: Record<'work' | 'office' | 'decisions' | 'docs' | 'journal' | 'limits', FakeChannel>;
  /** Участники сервера: владелец, оператор проекта, посторонний. */
  members: { owner: FakeMember; operator: FakeMember; stranger: FakeMember };
  tokens: { owner: string; operator: string };
  peers: Peer[];
  connect(
    token: string,
    agents: Array<Record<string, unknown>>,
    host?: Record<string, unknown>,
  ): Promise<Peer>;
  button(customId: string, userId: string, message: FakeMessage): FakeInteraction;
  modal(customId: string, userId: string, fields: Record<string, string>): FakeInteraction;
  command(
    userId: string,
    name: string,
    parts?: { group?: string; sub?: string; strings?: Record<string, string> },
    channel?: FakeChannel,
  ): FakeInteraction;
  human(userId: string, channel: FakeChannel, content: string): FakeMessage;
  /** Все сообщения канала и его тредов (кроме отправленных до вызова — их тоже видно). */
  texts(channel: FakeChannel): string[];
  state(): string;
  stop(): Promise<void>;
}

export interface HarnessOptions {
  language?: Language;
}

/** Hub на поддельном Discord и настоящем локальном WebSocket (порт 0), данные — во временном каталоге. */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dis-hive-smoke-'));
  const stateFile = join(dir, 'state.json');
  const store = new Store(stateFile);
  // Язык фиксируем до запуска (иначе проекты из аргументов сделали бы установку русской).
  store.setLanguage(options.language ?? 'ru');
  const names = messages(options.language ?? 'ru').channels;

  const guild = new FakeGuild(OWNER);
  const category = guild.channel(ChannelType.GuildCategory, PROJECT);
  const channels = {
    work: guild.channel(ChannelType.GuildText, names.work, category),
    office: guild.channel(ChannelType.GuildText, names.office, category),
    decisions: guild.channel(ChannelType.GuildText, names.decisions, category),
    docs: guild.channel(ChannelType.GuildText, names.docs, category),
    journal: guild.channel(ChannelType.GuildText, names.journal),
    limits: guild.channel(ChannelType.GuildText, names.limits),
  };
  guild.channel(ChannelType.GuildVoice, names.voice, category);
  guild.role('hive-owner');
  const operatorRole = guild.role(`${PROJECT}-operator-text`);
  const members = {
    owner: guild.member(OWNER, 'Owner'),
    operator: guild.member(OPERATOR, 'Operator', [operatorRole]),
    stranger: guild.member(STRANGER, 'Stranger'),
  };
  const client = new FakeClient(guild);

  const tokens = {
    owner: store.issue({
      userId: OWNER,
      userName: 'owner',
      project: PROJECT,
      role: 'owner' as MemberRole,
    }),
    operator: store.issue({
      userId: OPERATOR,
      userName: 'operator',
      project: PROJECT,
      role: 'operator' as MemberRole,
    }),
  };

  const events: Harness['events'] = [];
  const hub = new Hub({
    token: 'discord-token',
    guildId: guild.id,
    projects: [PROJECT],
    port: 0,
    stateFile,
    publicUrl: () => 'wss://hive.example/ws',
    log: (event, data) => events.push({ event, ...(data ? { data } : {}) }),
    clientFactory: () => client.asClient(),
  });
  await hub.start();
  const listening = events.find((e) => e.event === 'listening');
  const port = Number(listening?.data?.port);
  await vi.waitFor(() => expect(events.some((e) => e.event === 'ready')).toBe(true), {
    timeout: 4000,
    interval: 15,
  });

  const peers: Peer[] = [];
  const harness: Harness = {
    hub,
    guild,
    client,
    store,
    port,
    events,
    channels,
    members,
    tokens,
    peers,
    async connect(token, agents, host) {
      const peer = await Peer.open(port);
      peers.push(peer);
      peer.send({ t: 'hello', v: 1, token, agents, ...(host ? { host } : {}) });
      return peer;
    },
    button(customId, userId, message) {
      const interaction = new FakeInteraction(
        'button',
        { id: userId, username: `name-${userId}` },
        guild.memberList.get(userId) ?? null,
        message.channel,
        message,
      );
      interaction.customId = customId;
      client.emit(Events.InteractionCreate, interaction);
      return interaction;
    },
    modal(customId, userId, fields) {
      const interaction = new FakeInteraction(
        'modal',
        { id: userId, username: `name-${userId}` },
        guild.memberList.get(userId) ?? null,
        null,
        null,
      ).form(fields);
      interaction.customId = customId;
      client.emit(Events.InteractionCreate, interaction);
      return interaction;
    },
    command(userId, name, parts = {}, channel = channels.work) {
      const interaction = new FakeInteraction(
        'command',
        { id: userId, username: `name-${userId}` },
        guild.memberList.get(userId) ?? null,
        channel,
        null,
      ).command(name, parts);
      client.emit(Events.InteractionCreate, interaction);
      return interaction;
    },
    human(userId, channel, content) {
      const member = guild.memberList.get(userId);
      const message = new FakeMessage(channel, {
        content,
        author: { id: userId, bot: false, username: `name-${userId}` },
      });
      message.member = member ?? null;
      channel.sent.push(message);
      client.emit(Events.MessageCreate, message);
      return message;
    },
    texts(channel) {
      return [channel, ...channel.threadList].flatMap((c) =>
        c.sent.map((m) => `${m.content}\n${JSON.stringify(m.embeds)}`),
      );
    },
    state: () => stateFile,
    async stop() {
      for (const peer of peers) peer.close();
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

/** Последнее сообщение канала (или треда), в котором есть кнопка с таким префиксом. */
export function cardWith(channel: FakeChannel, prefix: string): FakeMessage {
  const found = [...channel.sent]
    .reverse()
    .find((m) => JSON.stringify(m.components).includes(`"custom_id":"${prefix}`));
  if (!found) throw new Error(`no message with a "${prefix}" button in ${channel.name}`);
  return found;
}
