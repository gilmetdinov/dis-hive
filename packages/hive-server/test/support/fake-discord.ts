import { EventEmitter } from 'node:events';
import { ChannelType, Collection, MessageFlags, type Client } from 'discord.js';

/**
 * Поддельный Discord для смоук-тестов Hub: ровно та часть discord.js, которой Hub пользуется.
 * Всё, что бот отправил, остаётся в каналах (`messages`), а то, что делали с взаимодействиями, —
 * в `calls`. Сети нет: `rest` отвечает отказом, Hub в этих местах уже умеет жить дальше.
 */

let counter = 1_000_000_000_000_000_000n;
export const nextId = (): string => String((counter += 1n));

export const BOT_ID = 'bot-1';

interface SendOptions {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  files?: unknown[];
  username?: string;
  threadId?: string;
}

export class FakeMessage {
  readonly id = nextId();
  readonly createdAt = new Date();
  content: string;
  embeds: Array<{ title?: string; description?: string; data?: Record<string, unknown> }>;
  components: unknown[];
  files: unknown[];
  author: { id: string; bot: boolean; username: string };
  webhookId: string | null = null;
  member: FakeMember | null = null;
  guildId: string;
  reference: { messageId: string } | null = null;
  attachments = new Collection<string, unknown>();
  mentions = {
    users: new Collection<string, unknown>(),
    roles: new Collection<string, { name: string }>(),
  };
  thread?: FakeChannel;
  flags = { has: (_flag: unknown) => false };

  constructor(
    readonly channel: FakeChannel,
    options: SendOptions & { author: FakeMessage['author'] },
  ) {
    this.content = options.content ?? '';
    this.embeds = (options.embeds ?? []).map(plain) as FakeMessage['embeds'];
    this.components = options.components ?? [];
    this.files = options.files ?? [];
    this.author = options.author;
    this.guildId = channel.guild.id;
  }

  get cleanContent(): string {
    return this.content;
  }
  get url(): string {
    return `https://discord.com/channels/${this.guildId}/${this.channel.id}/${this.id}`;
  }

  async edit(options: SendOptions): Promise<this> {
    if (options.content !== undefined) this.content = options.content;
    if (options.embeds) this.embeds = options.embeds.map(plain) as FakeMessage['embeds'];
    if (options.components) this.components = options.components;
    return this;
  }
  async delete(): Promise<void> {
    this.channel.removeMessage(this.id);
  }
  async startThread(options: { name: string }): Promise<FakeChannel> {
    // Тред, начатый от сообщения, имеет тот же id (так Hub и находит его).
    const thread = new FakeChannel(this.channel.guild, {
      id: this.id,
      name: options.name,
      type: ChannelType.PublicThread,
      parentId: this.channel.id,
    });
    this.thread = thread;
    this.channel.guild.register(thread);
    this.channel.threadList.push(thread);
    return thread;
  }
  async reply(options: SendOptions): Promise<FakeMessage> {
    return this.channel.send(options);
  }
}

/** Билдеры (embed, строки кнопок) сводим к JSON, чтобы тесты читали их как обычные данные. */
function plain(value: unknown): Record<string, unknown> {
  const builder = value as { toJSON?: () => Record<string, unknown> };
  return builder.toJSON ? builder.toJSON() : (value as Record<string, unknown>);
}

export interface FakeRole {
  id: string;
  name: string;
  managed: boolean;
  permissions: { bitfield: bigint };
  delete: (reason?: string) => Promise<void>;
}

export class FakeMember {
  readonly roles: {
    cache: Collection<string, FakeRole>;
    add: (role: FakeRole) => Promise<void>;
    remove: (role: FakeRole) => Promise<void>;
  };
  readonly user: { id: string; bot: boolean; username: string };
  constructor(
    readonly id: string,
    readonly displayName: string,
    roles: FakeRole[] = [],
  ) {
    this.user = { id, bot: false, username: displayName };
    const cache = new Collection<string, FakeRole>(roles.map((r) => [r.id, r]));
    this.roles = {
      cache,
      add: async (role) => void cache.set(role.id, role),
      remove: async (role) => void cache.delete(role.id),
    };
  }
}

export class FakeChannel {
  readonly id: string;
  name: string;
  readonly type: ChannelType;
  readonly parentId: string | null;
  readonly messages: { fetch: (arg: unknown) => Promise<unknown> };
  readonly threads: {
    create: (options: { name: string; startMessage?: string }) => Promise<FakeChannel>;
    fetchActive: () => Promise<{ threads: Collection<string, FakeChannel> }>;
    fetchArchived: (options?: unknown) => Promise<{ threads: Collection<string, FakeChannel> }>;
    fetch: (id: string) => Promise<FakeChannel | null>;
  };
  readonly sent: FakeMessage[] = [];
  readonly threadList: FakeChannel[] = [];
  readonly renames: string[] = [];
  members = new Collection<string, unknown>();
  archived = false;
  private hooks: FakeWebhook[] = [];

  constructor(
    readonly guild: FakeGuild,
    init: { id?: string; name: string; type: ChannelType; parentId?: string },
  ) {
    this.id = init.id ?? nextId();
    this.name = init.name;
    this.type = init.type;
    this.parentId = init.parentId ?? null;
    this.messages = {
      fetch: async (arg: unknown) => {
        if (typeof arg === 'string') {
          const found = this.sent.find((m) => m.id === arg);
          if (!found) throw new Error('Unknown Message');
          return found;
        }
        const limit = (arg as { limit?: number } | undefined)?.limit ?? 50;
        return new Collection(
          [...this.sent]
            .reverse()
            .slice(0, limit)
            .map((m) => [m.id, m]),
        );
      },
    };
    this.threads = {
      create: async (options) => {
        const start = options.startMessage
          ? this.sent.find((m) => m.id === options.startMessage)
          : undefined;
        if (start) return start.startThread({ name: options.name });
        const thread = new FakeChannel(guild, {
          name: options.name,
          type: ChannelType.PublicThread,
          parentId: this.id,
        });
        guild.register(thread);
        this.threadList.push(thread);
        return thread;
      },
      fetchActive: async () => ({
        threads: new Collection(this.threadList.filter((t) => !t.archived).map((t) => [t.id, t])),
      }),
      fetchArchived: async () => ({
        threads: new Collection(this.threadList.filter((t) => t.archived).map((t) => [t.id, t])),
      }),
      fetch: async (id) => this.threadList.find((t) => t.id === id) ?? null,
    };
  }

  get messageCount(): number {
    return this.sent.length;
  }
  get lastMessageId(): string | null {
    return this.sent.at(-1)?.id ?? null;
  }
  isThread(): boolean {
    return this.type === ChannelType.PublicThread;
  }
  isVoiceBased(): boolean {
    return this.type === ChannelType.GuildVoice;
  }
  isTextBased(): boolean {
    return this.type !== ChannelType.GuildVoice && this.type !== ChannelType.GuildCategory;
  }

  async send(options: SendOptions | string): Promise<FakeMessage> {
    const opts = typeof options === 'string' ? { content: options } : options;
    const message = new FakeMessage(this, {
      ...opts,
      author: { id: BOT_ID, bot: true, username: 'dis-hive' },
    });
    this.sent.push(message);
    return message;
  }
  removeMessage(id: string): void {
    const index = this.sent.findIndex((m) => m.id === id);
    if (index >= 0) this.sent.splice(index, 1);
  }
  async setName(name: string): Promise<this> {
    this.renames.push(name);
    this.name = name;
    return this;
  }
  async setArchived(value: boolean): Promise<this> {
    this.archived = value;
    return this;
  }
  async delete(): Promise<void> {
    this.guild.unregister(this);
  }
  async fetchWebhooks(): Promise<Collection<string, FakeWebhook>> {
    return new Collection(this.hooks.map((h) => [h.id, h]));
  }
  async createWebhook(options: { name: string }): Promise<FakeWebhook> {
    const hook = new FakeWebhook(this, options.name);
    this.hooks.push(hook);
    return hook;
  }
}

class FakeWebhook {
  readonly id = nextId();
  readonly owner = { id: BOT_ID };
  constructor(
    readonly channel: FakeChannel,
    readonly name: string,
  ) {}
  async send(options: SendOptions): Promise<FakeMessage> {
    const target = options.threadId
      ? (this.channel.threadList.find((t) => t.id === options.threadId) ?? this.channel)
      : this.channel;
    const message = new FakeMessage(target, {
      ...options,
      author: { id: this.id, bot: true, username: options.username ?? this.name },
    });
    message.webhookId = this.id;
    target.sent.push(message);
    return message;
  }
  async editMessage(id: string, options: SendOptions): Promise<FakeMessage> {
    const all = [this.channel, ...this.channel.threadList].flatMap((c) => c.sent);
    const message = all.find((m) => m.id === id);
    if (!message) throw new Error('Unknown Message');
    return message.edit(options);
  }
}

export class FakeGuild {
  readonly id = nextId();
  readonly name = 'Test Hive';
  readonly byId = new Map<string, FakeChannel>();
  readonly roleList: FakeRole[] = [];
  readonly memberList = new Map<string, FakeMember>();
  readonly commandSets: unknown[] = [];
  readonly deletedRoles: string[] = [];
  readonly channels: { fetch: () => Promise<Collection<string, FakeChannel>> };
  readonly roles: {
    fetch: () => Promise<Collection<string, FakeRole>>;
    cache: Collection<string, FakeRole>;
  };
  readonly members: { fetch: (id?: string) => Promise<unknown> };
  readonly commands: { set: (defs: unknown) => Promise<void> };

  constructor(readonly ownerId: string) {
    const roleCache = new Collection<string, FakeRole>();
    this.roles = { fetch: async () => roleCache, cache: roleCache };
    this.channels = {
      fetch: async () =>
        new Collection(
          [...this.byId.values()].filter((c) => !c.isThread()).map((c) => [c.id, c] as const),
        ),
    };
    this.members = {
      fetch: async (id?: string) => {
        if (id === undefined) return new Collection(this.memberList);
        const member = this.memberList.get(id);
        if (!member) throw new Error('Unknown Member');
        return member;
      },
    };
    this.commands = {
      set: async (defs) => void this.commandSets.push(defs),
    };
  }

  register(channel: FakeChannel): void {
    this.byId.set(channel.id, channel);
  }
  unregister(channel: FakeChannel): void {
    this.byId.delete(channel.id);
  }
  channel(type: ChannelType, name: string, parent?: FakeChannel): FakeChannel {
    const channel = new FakeChannel(this, {
      name,
      type,
      ...(parent ? { parentId: parent.id } : {}),
    });
    this.register(channel);
    return channel;
  }
  role(name: string): FakeRole {
    const role: FakeRole = {
      id: nextId(),
      name,
      managed: false,
      permissions: { bitfield: 0n },
      delete: async () => {
        this.deletedRoles.push(name);
      },
    };
    this.roleList.push(role);
    this.roles.cache.set(role.id, role);
    return role;
  }
  member(id: string, displayName: string, roles: FakeRole[] = []): FakeMember {
    const member = new FakeMember(id, displayName, roles);
    this.memberList.set(id, member);
    return member;
  }
}

export class FakeClient extends EventEmitter {
  readonly user = { id: BOT_ID, tag: 'dis-hive#0001' };
  readonly rest = Object.assign(new EventEmitter(), {
    get: async () => Promise.reject(new Error('rest is not available in tests')),
    post: async () => Promise.reject(new Error('rest is not available in tests')),
    put: async () => Promise.reject(new Error('rest is not available in tests')),
    patch: async () => Promise.reject(new Error('rest is not available in tests')),
    delete: async () => Promise.reject(new Error('rest is not available in tests')),
  });
  readonly guilds: { fetch: (id: string) => Promise<FakeGuild> };
  readonly channels: { fetch: (id: string) => Promise<FakeChannel> };
  destroyed = false;

  constructor(readonly guild: FakeGuild) {
    super();
    this.guilds = { fetch: async () => guild };
    this.channels = {
      fetch: async (id) => {
        const channel = guild.byId.get(id);
        if (!channel) throw new Error('Unknown Channel');
        return channel;
      },
    };
  }
  async login(): Promise<string> {
    queueMicrotask(() => this.emit('clientReady'));
    return 'token';
  }
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
  asClient(): Client {
    return this as unknown as Client;
  }
}

type Kind = 'button' | 'select' | 'modal' | 'command';

interface CallRecord {
  method: string;
  options: unknown;
}

/** Взаимодействие (кнопка, меню, форма, команда): что с ним сделали, лежит в `calls`. */
export class FakeInteraction {
  readonly calls: CallRecord[] = [];
  replied = false;
  deferred = false;
  commandName = '';
  customId = '';
  values: string[] = [];
  fields = {
    getTextInputValue: (id: string): string => this.texts[id] ?? '',
    getStringSelectValues: (id: string): string[] => (this.texts[id] ? [this.texts[id]] : []),
  };
  readonly options = {
    getSubcommand: (): string => this.sub,
    getSubcommandGroup: (): string | null => this.group,
    getString: (name: string): string | null => this.strings[name] ?? null,
    getUser: (name: string): { id: string } => ({ id: this.strings[name] ?? '' }),
  };
  private sub = '';
  private group: string | null = null;
  private strings: Record<string, string> = {};
  private texts: Record<string, string> = {};

  constructor(
    readonly kind: Kind,
    readonly user: { id: string; username: string },
    readonly member: FakeMember | null,
    readonly channel: FakeChannel | null,
    readonly message: FakeMessage | null,
  ) {}

  command(
    name: string,
    parts: { group?: string; sub?: string; strings?: Record<string, string> } = {},
  ): this {
    this.commandName = name;
    this.group = parts.group ?? null;
    this.sub = parts.sub ?? '';
    this.strings = parts.strings ?? {};
    return this;
  }
  form(texts: Record<string, string>): this {
    this.texts = texts;
    return this;
  }

  isChatInputCommand(): boolean {
    return this.kind === 'command';
  }
  isButton(): boolean {
    return this.kind === 'button';
  }
  isStringSelectMenu(): boolean {
    return this.kind === 'select';
  }
  isModalSubmit(): boolean {
    return this.kind === 'modal';
  }
  isMessageComponent(): boolean {
    return this.kind === 'button' || this.kind === 'select';
  }
  isFromMessage(): boolean {
    return this.message !== null && this.kind !== 'command';
  }

  private record(method: string, options: unknown): void {
    this.calls.push({ method, options });
  }
  async reply(options: unknown): Promise<void> {
    this.replied = true;
    this.record('reply', options);
  }
  async update(options: unknown): Promise<void> {
    this.replied = true;
    this.record('update', options);
  }
  async deferReply(options?: unknown): Promise<void> {
    this.deferred = true;
    this.record('deferReply', options);
  }
  async deferUpdate(): Promise<void> {
    this.deferred = true;
    this.record('deferUpdate', undefined);
  }
  async editReply(options: unknown): Promise<void> {
    this.record('editReply', options);
  }
  async showModal(modal: unknown): Promise<void> {
    this.record('showModal', plain(modal));
  }

  /** Текст всех ответов подряд: по нему тесты узнают, что человеку сказали. */
  get said(): string {
    return this.calls
      .map((c) => {
        const o = c.options;
        if (typeof o === 'string') return o;
        return typeof (o as { content?: unknown } | undefined)?.content === 'string'
          ? (o as { content: string }).content
          : JSON.stringify(o ?? '');
      })
      .join('\n');
  }
  called(method: string): boolean {
    return this.calls.some((c) => c.method === method);
  }
}

export const ephemeralFlags = MessageFlags.Ephemeral;

/** Идентификаторы кнопок и меню в сообщении. */
export function customIds(message: { components: unknown[] }): string[] {
  const ids: string[] = [];
  for (const row of message.components) {
    const json = plain(row) as { components?: Array<{ custom_id?: string }> };
    for (const item of json.components ?? []) if (item.custom_id) ids.push(item.custom_id);
  }
  return ids;
}
