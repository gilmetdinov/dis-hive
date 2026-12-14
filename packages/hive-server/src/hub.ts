import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type Message,
  type TextChannel,
  type Webhook,
} from 'discord.js';
import { WebSocketServer, type WebSocket } from 'ws';
import { ensureMentionableRole } from 'discord';
import { route, type OnlineAgent } from './routing.js';
import { Store, type Invite, type MemberRole } from './store.js';
import {
  WIRE_VERSION,
  parseClientMessage,
  type AgentListing,
  type ClientMessage,
  type DeliveredMessage,
  type ServerMessage,
} from './wire.js';

export interface HubOptions {
  token: string;
  guildId: string;
  project: string;
  port: number;
  stateFile: string;
  /** Адрес, который выдаётся в приглашениях (wss://… туннеля). */
  publicUrl?: () => string | undefined;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

interface Connection {
  ws: WebSocket;
  invite: Invite;
  agents: Set<string>;
  alive: boolean;
}

interface AgentEntry extends OnlineAgent {
  conn?: Connection;
  lastThreadId?: string;
  queue: DeliveredMessage[];
}

const OPERATOR_ROLES = (project: string) => ['hive-owner', `${project}-operator-text`];
const MAX_MAP = 5000;

/** Ограниченная по размеру карта: старые привязки «сообщение → агент» вытесняются. */
class BoundedMap<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    super.set(key, value);
    if (this.size > MAX_MAP) {
      const first = this.keys().next().value;
      if (first !== undefined) this.delete(first);
    }
    return this;
  }
}

export class Hub {
  private readonly client: Client;
  private readonly store: Store;
  private readonly agents = new Map<string, AgentEntry>();
  private readonly messageAgent = new BoundedMap<string>();
  private readonly threadAgent = new BoundedMap<string>();
  private readonly asks = new BoundedMap<{ agent: string; options: string[]; askId: string }>();
  private readonly webhooks = new Map<string, Webhook>();
  private wss?: WebSocketServer;
  private guild?: Guild;
  private channels: Partial<Record<'work' | 'decisions' | 'artifacts', TextChannel>> = {};
  private readonly log: NonNullable<HubOptions['log']>;

  constructor(private readonly options: HubOptions) {
    this.store = new Store(options.stateFile);
    this.log =
      options.log ??
      ((event, data) =>
        console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data })));
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
      ],
      partials: [Partials.Message],
    });
  }

  get storeForCli(): Store {
    return this.store;
  }

  async start(): Promise<void> {
    this.client.once(Events.ClientReady, () => void this.onReady());
    this.client.on(
      Events.MessageCreate,
      (message) =>
        void this.onMessage(message).catch((error) =>
          this.log('message_error', { error: String(error) }),
        ),
    );
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand())
        void this.onCommand(interaction).catch((error) =>
          this.log('command_error', { error: String(error) }),
        );
      else if (interaction.isButton())
        void this.onButton(interaction.customId, interaction).catch((error) =>
          this.log('button_error', { error: String(error) }),
        );
    });
    await this.client.login(this.options.token);

    this.wss = new WebSocketServer({
      port: this.options.port,
      host: '127.0.0.1',
      maxPayload: 64 * 1024,
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    setInterval(() => this.heartbeat(), 30_000).unref();
    this.log('listening', { port: this.options.port });
  }

  async stop(): Promise<void> {
    this.wss?.close();
    await this.client.destroy();
  }

  // ── Discord ───────────────────────────────────────────────────────────────

  private async onReady(): Promise<void> {
    const guild = await this.client.guilds.fetch(this.options.guildId);
    this.guild = guild;
    const all = await guild.channels.fetch();
    const p = this.options.project;
    for (const kind of ['work', 'decisions', 'artifacts'] as const) {
      const channel = all.find(
        (c) => c?.type === ChannelType.GuildText && c.name === `${p}-${kind}`,
      );
      if (channel) this.channels[kind] = channel as TextChannel;
    }
    if (!this.channels.work) {
      this.log('fatal', { error: `нет канала ${p}-work: сначала dis-hive setup --project ${p}` });
      process.exit(1);
    }
    await guild.commands.set([
      new SlashCommandBuilder()
        .setName('hive')
        .setDescription('dis-hive: агенты проекта')
        .addSubcommand((s) =>
          s
            .setName('invite')
            .setDescription('Пригласить человека: роль в проекте и токен для плагина')
            .addUserOption((o) => o.setName('user').setDescription('Кого').setRequired(true))
            .addStringOption((o) =>
              o
                .setName('role')
                .setDescription('Роль')
                .addChoices(
                  { name: 'оператор', value: 'operator' },
                  { name: 'читатель', value: 'reader' },
                ),
            ),
        )
        .addSubcommand((s) =>
          s
            .setName('revoke')
            .setDescription('Отозвать доступ')
            .addUserOption((o) => o.setName('user').setDescription('Кого').setRequired(true)),
        )
        .addSubcommand((s) => s.setName('agents').setDescription('Кто подключён'))
        .toJSON(),
      new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Стоп агентов проекта')
        .addStringOption((o) => o.setName('agent').setDescription('Только этот агент'))
        .toJSON(),
    ]);
    this.log('ready', { bot: this.client.user?.tag, guild: guild.name, project: p });
  }

  private async isOperator(member: GuildMember | null): Promise<boolean> {
    if (!member || !this.guild) return false;
    if (member.id === this.guild.ownerId) return true;
    const names = OPERATOR_ROLES(this.options.project);
    return member.roles.cache.some((role) => names.includes(role.name));
  }

  private isAdmin(member: GuildMember | null): boolean {
    if (!member || !this.guild) return false;
    return (
      member.id === this.guild.ownerId ||
      member.roles.cache.some((role) => role.name === 'hive-owner')
    );
  }

  private projectChannelOf(message: Message): TextChannel | undefined {
    const channel = message.channel;
    const parentId = channel.isThread() ? channel.parentId : channel.id;
    return Object.values(this.channels).find((candidate) => candidate?.id === parentId);
  }

  private async onMessage(message: Message): Promise<void> {
    if (message.author.bot || message.webhookId || message.guildId !== this.options.guildId) return;
    if (!this.projectChannelOf(message)) return;

    const member =
      message.member ??
      (await this.guild?.members.fetch(message.author.id).catch(() => null)) ??
      null;
    const replyToAgent = message.reference?.messageId
      ? this.messageAgent.get(message.reference.messageId)
      : undefined;
    const threadAgent = message.channel.isThread()
      ? this.threadAgent.get(message.channel.id)
      : undefined;
    const result = route(
      {
        text: message.content,
        authorId: message.author.id,
        authorIsOperator: await this.isOperator(member),
        mentionedRoles: [...message.mentions.roles.values()].map((role) => role.name),
        botMentioned: this.client.user ? message.mentions.users.has(this.client.user.id) : false,
        ...(replyToAgent ? { replyToAgent } : {}),
        ...(threadAgent ? { threadAgent } : {}),
      },
      [...this.agents.values()],
      this.options.project,
    );

    if (result.targets.length === 0 && result.denied.length === 0 && result.unknown.length === 0)
      return;
    this.log('route', {
      msg: message.id,
      targets: result.targets,
      denied: result.denied.map((d) => d.agent),
      unknown: result.unknown,
    });

    let threadId = message.channel.isThread() ? message.channel.id : undefined;
    if (result.targets.length > 0 && !threadId && message.channel.type === ChannelType.GuildText) {
      const thread = await message.startThread({
        name: `${result.targets.join(', ')} · ${message.content.slice(0, 40) || 'задача'}`.slice(
          0,
          90,
        ),
      });
      threadId = thread.id;
      if (result.targets.length === 1 && result.targets[0])
        this.threadAgent.set(thread.id, result.targets[0]);
    }

    let queued = false;
    for (const name of result.targets) {
      const agent = this.agents.get(name);
      if (!agent) continue;
      const msg: DeliveredMessage = {
        id: message.id,
        kind: 'human',
        author: member?.displayName ?? message.author.username,
        authorId: message.author.id,
        text: message.content,
        channel: this.projectChannelOf(message)?.name ?? 'unknown',
        ...(threadId ? { threadId } : {}),
      };
      if (threadId) agent.lastThreadId = threadId;
      if (!this.deliver(agent, msg)) queued = true;
    }

    const notes: string[] = [];
    for (const denied of result.denied) notes.push(`⛔ ${denied.agent}: ${denied.reason}`);
    if (result.unknown.length > 0) {
      const online = [...this.agents.values()].filter((a) => a.conn).map((a) => a.name);
      notes.push(
        `❓ не найдено: ${result.unknown.join(', ')}. Онлайн: ${online.join(', ') || 'никого'}`,
      );
    }
    if (result.targets.length > 0) await message.react(queued ? '⏳' : '📨').catch(() => undefined);
    if (notes.length > 0)
      await message.reply({ content: notes.join('\n'), allowedMentions: { parse: [] } });
  }

  private async onCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member as GuildMember | null;
    const p = this.options.project;
    if (interaction.commandName === 'stop') {
      if (!(await this.isOperator(member))) {
        await interaction.reply({
          content: 'Нет права на стоп в этом проекте.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const only = interaction.options.getString('agent');
      const targets = [...this.agents.values()].filter(
        (agent) => agent.conn && (!only || agent.name === only),
      );
      for (const agent of targets) {
        this.send(agent.conn, {
          t: 'stop',
          agent: agent.name,
          scope: only ? 'session' : 'project',
          by: interaction.user.username,
        });
      }
      this.log('stop', { by: interaction.user.id, agents: targets.map((a) => a.name) });
      await interaction.reply({
        content: `🛑 Стоп отправлен: ${targets.map((a) => a.name).join(', ') || 'никого онлайн'}.`,
      });
      return;
    }

    const sub = interaction.options.getSubcommand();
    if (sub === 'agents') {
      await interaction.reply({
        content: this.agentsText(),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (!this.isAdmin(member)) {
      await interaction.reply({
        content: 'Только владелец сервера или hive-owner.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const user = interaction.options.getUser('user', true);
    const target = await this.guild?.members.fetch(user.id);
    if (!target) throw new Error('участник не найден');
    const roleNames = { operator: `${p}-operator-text`, reader: `${p}-reader` } as const;

    if (sub === 'invite') {
      const role = (interaction.options.getString('role') ?? 'operator') as Exclude<
        MemberRole,
        'owner'
      >;
      const discordRole = this.guild?.roles.cache.find((r) => r.name === roleNames[role]);
      if (discordRole) await target.roles.add(discordRole, 'dis-hive: приглашение');
      const token = this.store.issue({
        userId: user.id,
        userName: target.displayName,
        project: p,
        role,
      });
      this.log('invite', { user: user.id, role });
      await interaction.reply({
        content: this.inviteText(target.displayName, token),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (sub === 'revoke') {
      const count = this.store.revoke(user.id, p);
      for (const name of Object.values(roleNames)) {
        const r = this.guild?.roles.cache.find((candidate) => candidate.name === name);
        if (r && target.roles.cache.has(r.id)) await target.roles.remove(r, 'dis-hive: отзыв');
      }
      for (const agent of this.agents.values()) {
        if (agent.ownerId === user.id) agent.conn?.ws.close(4003, 'доступ отозван');
      }
      this.log('revoke', { user: user.id, tokens: count });
      await interaction.reply({
        content: `Доступ ${target.displayName} к ${p} отозван (токенов: ${count}).`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  inviteText(name: string, token: string): string {
    const url = this.options.publicUrl?.() ?? 'wss://<адрес Hub>';
    return [
      `Приглашение для **${name}** в проект **${this.options.project}**. Перешли это сообщение целиком (токен показывается один раз):`,
      'Распакуй архив dis-hive-plugin и в его папке выполни (имя агента — любое латиницей):',
      '```',
      `node dis-hive-mcp.mjs --setup ${url} ${token} --agent имя-агента`,
      '```',
      'Дальше — шаг 3 в README из архива (Codex или Claude Code).',
    ].join('\n');
  }

  private agentsText(): string {
    const list = this.listing();
    if (list.length === 0) return 'Агентов нет.';
    return list
      .map(
        (a) =>
          `${a.online ? '🟢' : '⚪'} **${a.name}** · ${a.owner} · ${a.harness}${a.role ? ` · ${this.options.project}-dept-${a.role}` : ''}`,
      )
      .join('\n');
  }

  private async onButton(
    customId: string,
    interaction: import('discord.js').ButtonInteraction,
  ): Promise<void> {
    const [kind, key, index] = customId.split(':');
    if (kind !== 'ask' || !key || index === undefined) return;
    const ask = this.asks.get(key);
    const agent = ask ? this.agents.get(ask.agent) : undefined;
    if (!ask || !agent) {
      await interaction.reply({ content: 'Вопрос уже закрыт.', flags: MessageFlags.Ephemeral });
      return;
    }
    const member = interaction.member as GuildMember | null;
    if (interaction.user.id !== agent.ownerId && !this.isAdmin(member)) {
      await interaction.reply({
        content: `Отвечает владелец агента (${agent.ownerName}).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const answer = ask.options[Number(index)] ?? '';
    this.asks.delete(key);
    this.send(agent.conn, {
      t: 'answer',
      agent: agent.name,
      askId: ask.askId,
      answer,
      author: interaction.user.username,
    });
    await interaction.update({
      content: `${interaction.message.content}\n\n✅ **${answer}** — ${interaction.user.username}`,
      components: [],
    });
  }

  private async webhook(channel: TextChannel): Promise<Webhook> {
    const cached = this.webhooks.get(channel.id);
    if (cached) return cached;
    const existing = (await channel.fetchWebhooks()).find(
      (hook) => hook.owner?.id === this.client.user?.id && hook.name === 'dis-hive',
    );
    const hook = existing ?? (await channel.createWebhook({ name: 'dis-hive' }));
    this.webhooks.set(channel.id, hook);
    return hook;
  }

  private async postAs(
    agent: AgentEntry,
    text: string,
    where: { channel: TextChannel; threadId?: string },
  ): Promise<void> {
    const hook = await this.webhook(where.channel);
    const chunks = text.match(/[\s\S]{1,1900}/g) ?? [text];
    for (const chunk of chunks) {
      const sent = await hook.send({
        content: chunk,
        username: `${agent.name} · ${agent.ownerName}`.slice(0, 80),
        allowedMentions: { parse: [] },
        ...(where.threadId ? { threadId: where.threadId } : {}),
      });
      this.messageAgent.set(sent.id, agent.name);
    }
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const conn: Partial<Connection> & { ws: WebSocket; alive: boolean } = { ws, alive: true };
    const timer = setTimeout(() => ws.close(4001, 'нет hello'), 10_000);
    ws.on('pong', () => (conn.alive = true));
    ws.on('message', (data) => {
      const parsed = parseClientMessage(data.toString());
      if ('error' in parsed) {
        this.send(conn as Connection, { t: 'error', message: parsed.error });
        return;
      }
      if (parsed.t === 'hello') {
        clearTimeout(timer);
        void this.onHello(conn, parsed);
        return;
      }
      if (!conn.invite) {
        ws.close(4001, 'сначала hello');
        return;
      }
      void this.onClient(conn as Connection, parsed).catch((error) => {
        this.log('client_error', { error: String(error) });
        this.send(conn as Connection, { t: 'error', message: String(error) });
      });
    });
    ws.on('close', () => {
      clearTimeout(timer);
      for (const name of conn.agents ?? []) {
        const agent = this.agents.get(name);
        if (agent?.conn === conn) {
          delete agent.conn;
          this.log('agent_offline', { agent: name });
        }
      }
    });
    this.log('connect', { from: req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress });
  }

  private async onHello(
    conn: Partial<Connection> & { ws: WebSocket; alive: boolean },
    hello: Extract<ClientMessage, { t: 'hello' }>,
  ): Promise<void> {
    const invite = this.store.resolve(hello.token);
    if (!invite || invite.project !== this.options.project) {
      this.send(conn as Connection, { t: 'error', message: 'токен не принят', fatal: true });
      conn.ws.close(4003, 'токен не принят');
      this.log('hello_rejected', {});
      return;
    }
    conn.invite = invite;
    conn.agents = new Set();
    for (const original of hello.agents) {
      // Та же учётка уже держит это имя в другой живой сессии — даём суффикс, а не выбиваем её.
      let decl = original;
      for (let n = 2; n < 20; n += 1) {
        const taken = this.agents.get(decl.name);
        if (!taken?.conn || taken.conn === conn || taken.ownerId !== invite.userId) break;
        decl = { ...original, name: `${original.name}-${n}`.slice(0, 40) };
      }
      const existing = this.agents.get(decl.name);
      if (existing && existing.ownerId !== invite.userId) {
        this.send(conn as Connection, {
          t: 'error',
          message: `имя ${decl.name} занято агентом ${existing.ownerName}`,
        });
        continue;
      }
      const entry: AgentEntry = {
        ...decl,
        ownerId: invite.userId,
        ownerName: invite.userName,
        conn: conn as Connection,
        queue: existing?.queue ?? [],
        ...(existing?.lastThreadId ? { lastThreadId: existing.lastThreadId } : {}),
      };
      this.agents.set(decl.name, entry);
      conn.agents.add(decl.name);
      if (decl.role && this.guild) {
        await ensureMentionableRole(
          this.client.rest,
          this.guild.id,
          `${this.options.project}-dept-${decl.role}`,
        ).catch((error) => this.log('role_error', { error: String(error) }));
      }
      for (const msg of entry.queue.splice(0))
        this.send(entry.conn, { t: 'deliver', agent: entry.name, msg });
    }
    this.send(conn as Connection, {
      t: 'welcome',
      v: WIRE_VERSION,
      project: this.options.project,
      user: { id: invite.userId, name: invite.userName },
      agents: [...conn.agents],
    });
    this.log('hello', { user: invite.userId, agents: [...conn.agents] });
    const announced = [...conn.agents].filter((name) => name !== 'setup-check');
    if (announced.length > 0 && this.channels.work) {
      await this.channels.work.send({
        content: `🟢 ${announced.map((a) => `**${a}**`).join(', ')} · ${invite.userName} — онлайн`,
        allowedMentions: { parse: [] },
      });
    }
  }

  private owns(conn: Connection, agent: string): AgentEntry {
    const entry = this.agents.get(agent);
    if (!entry || entry.conn !== conn)
      throw new Error(`агент ${agent} не объявлен в этом подключении`);
    return entry;
  }

  private async onClient(conn: Connection, msg: ClientMessage): Promise<void> {
    switch (msg.t) {
      case 'ping':
        this.send(conn, { t: 'pong' });
        return;
      case 'list':
        this.send(conn, { t: 'list', reqId: msg.reqId, agents: this.listing() });
        return;
      case 'post': {
        const agent = this.owns(conn, msg.agent);
        const channel = this.channels[msg.channel ?? 'work'] ?? this.channels.work;
        if (!channel) throw new Error('нет канала проекта');
        let threadId: string | undefined;
        if (!msg.channel) {
          threadId = msg.replyTo
            ? (this.threadOfMessage(msg.replyTo) ?? agent.lastThreadId)
            : agent.lastThreadId;
        }
        await this.postAs(agent, msg.text, threadId ? { channel, threadId } : { channel });
        this.send(conn, { t: 'ack', of: 'post', ok: true });
        return;
      }
      case 'ask': {
        const agent = this.owns(conn, msg.agent);
        const channel = this.channels.decisions ?? this.channels.work;
        if (!channel) throw new Error('нет канала проекта');
        const key = randomUUID().slice(0, 8);
        this.asks.set(key, { agent: agent.name, options: msg.options, askId: msg.askId });
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          msg.options.map((option, index) =>
            new ButtonBuilder()
              .setCustomId(`ask:${key}:${index}`)
              .setLabel(option.slice(0, 80))
              .setStyle(index === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
          ),
        );
        await channel.send({
          content: `❔ **${agent.name} · ${agent.ownerName}** спрашивает (отвечает <@${agent.ownerId}>):\n${msg.question}`,
          components: [row],
          allowedMentions: { users: [agent.ownerId] },
        });
        this.send(conn, { t: 'ack', of: 'ask', ok: true });
        return;
      }
      case 'send': {
        const from = this.owns(conn, msg.agent);
        const to = this.agents.get(msg.to);
        if (!to) throw new Error(`агента ${msg.to} нет`);
        if (to.ownerId !== from.ownerId && !to.open) {
          this.send(conn, {
            t: 'ack',
            of: 'send',
            ok: false,
            error: `${to.name} принимает задачи только от ${to.ownerName} (M10)`,
          });
          return;
        }
        const delivered = this.deliver(to, {
          id: `bus-${randomUUID()}`,
          kind: 'agent',
          author: from.name,
          authorId: from.ownerId,
          text: msg.text,
          channel: 'bus',
        });
        if (this.channels.work) {
          await this.postAs(
            from,
            `→ **${to.name}**: ${msg.text}`,
            from.lastThreadId
              ? { channel: this.channels.work, threadId: from.lastThreadId }
              : { channel: this.channels.work },
          );
        }
        this.send(conn, {
          t: 'ack',
          of: 'send',
          ok: true,
          ...(delivered ? {} : { error: 'адресат офлайн, в очереди' }),
        });
        return;
      }
      case 'hello':
        return;
    }
  }

  /** Тред, начатый от сообщения, имеет тот же id, что и сообщение. */
  private threadOfMessage(messageId: string): string | undefined {
    return this.threadAgent.has(messageId) ? messageId : undefined;
  }

  /** true — доставлено сразу; false — агент офлайн, сообщение в очереди Hub (без молчаливой потери). */
  private deliver(agent: AgentEntry, msg: DeliveredMessage): boolean {
    if (agent.conn) {
      this.send(agent.conn, { t: 'deliver', agent: agent.name, msg });
      return true;
    }
    agent.queue.push(msg);
    if (agent.queue.length > 100) agent.queue.shift();
    return false;
  }

  private listing(): AgentListing[] {
    return [...this.agents.values()].map((agent) => ({
      name: agent.name,
      owner: agent.ownerName,
      harness: agent.harness,
      online: agent.conn !== undefined,
      ...(agent.role ? { role: agent.role } : {}),
    }));
  }

  private send(conn: Connection | undefined, msg: ServerMessage): void {
    if (conn && conn.ws.readyState === 1) conn.ws.send(JSON.stringify(msg));
  }

  private heartbeat(): void {
    for (const ws of this.wss?.clients ?? []) {
      const conn = [...this.agents.values()].find((agent) => agent.conn?.ws === ws)?.conn;
      if (conn && !conn.alive) {
        ws.terminate();
        continue;
      }
      if (conn) conn.alive = false;
      ws.ping();
    }
  }
}
