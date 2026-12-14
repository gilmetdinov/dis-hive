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
  type AnyThreadChannel,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type Message,
  type TextChannel,
  type VoiceBasedChannel,
  type VoiceState,
  type Webhook,
} from 'discord.js';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  applyGuildPlan,
  defaultGuildTemplate,
  ensureMentionableRole,
  expectedMatrix,
  planGuild,
  verifyMatrix,
} from 'discord';
import { route, type OnlineAgent } from './routing.js';
import { Store, type Invite, type MemberRole } from './store.js';
import {
  WIRE_VERSION,
  parseClientMessage,
  type AgentListing,
  type ClientMessage,
  type DeliveredMessage,
  type HistoryMessage,
  type ServerMessage,
  type ThreadListing,
} from './wire.js';
import { VoiceRoom, speakerFor, voiceVocabulary } from './voice.js';

export interface HubOptions {
  token: string;
  guildId: string;
  /** Проекты, которые обслуживает этот Hub (у каждого — свои каналы `<id>-work|decisions|artifacts`). */
  projects: string[];
  port: number;
  stateFile: string;
  /** Адрес, который выдаётся в приглашениях (wss://… туннеля). */
  publicUrl?: () => string | undefined;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Голос: локальные whisper-server и tts-server. Без них бот в голосовой канал не заходит. */
  voice?: { sttUrl: string; ttsUrl: string; silenceMs?: number };
}

type ChannelKind = 'work' | 'decisions' | 'artifacts';
const KINDS: ChannelKind[] = ['work', 'decisions', 'artifacts'];

interface Project {
  id: string;
  channels: Partial<Record<ChannelKind, TextChannel>>;
  agents: Map<string, AgentEntry>;
  voiceChannel?: VoiceBasedChannel;
}

interface Connection {
  ws: WebSocket;
  invite: Invite;
  project: Project;
  agents: Set<string>;
  alive: boolean;
}

interface AgentEntry extends OnlineAgent {
  project: string;
  conn?: Connection;
  /** Подключения-«руки» (attach): инструменты от имени агента без доставки. */
  hands?: Set<Connection>;
  lastThreadId?: string;
  queue: DeliveredMessage[];
}

/** Ссылка на агента из Discord-объекта (сообщение вебхука, тред, вопрос). */
interface AgentRef {
  project: string;
  agent: string;
}

const OPERATOR_ROLES = (project: string) => ['hive-owner', `${project}-operator-text`];
const MAX_MAP = 5000;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,30}$/;
const LINK = /discord\.com\/channels\/\d+\/(\d+)(?:\/(\d+))?/;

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
  private readonly projects = new Map<string, Project>();
  private readonly connections = new Map<WebSocket, Connection>();
  private readonly messageAgent = new BoundedMap<AgentRef>();
  private readonly threadAgent = new BoundedMap<AgentRef>();
  private readonly asks = new BoundedMap<AgentRef & { options: string[]; askId: string }>();
  private readonly permissions = new BoundedMap<AgentRef & { requestId: string; tool: string }>();
  private readonly webhooks = new Map<string, Webhook>();
  private wss?: WebSocketServer;
  private guild?: Guild;
  private readonly log: NonNullable<HubOptions['log']>;

  constructor(private readonly options: HubOptions) {
    this.store = new Store(options.stateFile);
    for (const id of new Set([...options.projects, ...this.store.projects()]))
      this.projects.set(id, { id, channels: {}, agents: new Map() });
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
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Message],
    });
  }

  async start(): Promise<void> {
    this.client.once(
      Events.ClientReady,
      () =>
        void this.onReady().catch((error) => {
          this.log('fatal', { error: String(error) });
          process.exit(1);
        }),
    );
    this.client.on(
      Events.MessageCreate,
      (message) =>
        void this.onMessage(message).catch((error) =>
          this.log('message_error', { error: String(error) }),
        ),
    );
    this.client.on(
      Events.VoiceStateUpdate,
      (before, after) =>
        void this.onVoiceState(before, after).catch((error) =>
          this.log('voice_error', { error: String(error) }),
        ),
    );
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand())
        void this.onCommand(interaction).catch((error) =>
          this.log('command_error', { error: String(error) }),
        );
      else if (interaction.isButton())
        void this.onButton(interaction).catch((error) =>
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
    for (const project of [...this.projects.values()]) {
      await this.loadChannels(project);
      if (!project.channels.work) {
        this.log('project_missing', {
          project: project.id,
          hint: `нет канала ${project.id}-work: /hive project create name:${project.id}`,
        });
        this.projects.delete(project.id);
      }
    }
    await guild.commands.set([
      new SlashCommandBuilder()
        .setName('hive')
        .setDescription('dis-hive: агенты проекта (выполнять в канале проекта)')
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
        .addSubcommandGroup((g) =>
          g
            .setName('project')
            .setDescription('Проекты сервера')
            .addSubcommand((s) =>
              s
                .setName('create')
                .setDescription('Завести проект: роли, категория и каналы')
                .addStringOption((o) =>
                  o
                    .setName('name')
                    .setDescription('id проекта: латиница, цифры, дефис (demo-game)')
                    .setRequired(true),
                ),
            )
            .addSubcommand((s) =>
              s
                .setName('delete')
                .setDescription('Удалить проект: каналы с историей, роли и токены')
                .addStringOption((o) =>
                  o.setName('name').setDescription('id проекта').setRequired(true),
                ),
            )
            .addSubcommand((s) => s.setName('list').setDescription('Проекты и их агенты')),
        )
        .addSubcommand((s) =>
          s
            .setName('lead')
            .setDescription('Слушатель проекта: сообщения без адресата в -work уходят ему')
            .addStringOption((o) =>
              o.setName('agent').setDescription('Имя агента; пусто — показать, «-» — снять'),
            ),
        )
        .toJSON(),
      new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Стоп агентов проекта (своих; администратор — всех)')
        .addStringOption((o) => o.setName('agent').setDescription('Только этот агент'))
        .toJSON(),
    ]);
    this.log('ready', {
      bot: this.client.user?.tag,
      guild: guild.name,
      projects: [...this.projects.keys()],
    });
  }

  private async loadChannels(project: Project): Promise<void> {
    const all = await this.guild?.channels.fetch();
    for (const kind of KINDS) {
      const channel = all?.find(
        (c) => c?.type === ChannelType.GuildText && c.name === `${project.id}-${kind}`,
      );
      if (channel) project.channels[kind] = channel as TextChannel;
      else delete project.channels[kind];
    }
    const voice = all?.find(
      (c) => c?.type === ChannelType.GuildVoice && c.name === `${project.id}-voice`,
    );
    if (voice?.isVoiceBased()) project.voiceChannel = voice;
    else delete project.voiceChannel;
  }

  // ── Голос ────────────────────────────────────────────────────────────────
  // Один бот — одно голосовое подключение на сервер: голос держит тот проект, в чей канал зашли первым.

  private voice?: { project: Project; room: VoiceRoom; threadId?: string };

  private async onVoiceState(before: VoiceState, after: VoiceState): Promise<void> {
    if (!this.options.voice || after.member?.user.bot) return;
    const current = this.voice;
    if (current) {
      const humans = current.room.channel.members.filter((m) => !m.user.bot).size;
      if (humans === 0) {
        current.room.leave();
        delete this.voice;
        const thread = current.threadId
          ? await this.client.channels.fetch(current.threadId).catch(() => null)
          : null;
        if (thread?.isThread()) await thread.send('🎙 Разговор закончен.').catch(() => undefined);
      }
      return;
    }
    if (!after.channelId || after.channelId === before.channelId) return;
    const project = [...this.projects.values()].find((p) => p.voiceChannel?.id === after.channelId);
    if (!project?.voiceChannel) return;
    if (!(await this.isOperator(after.member ?? null, project.id))) return;
    const room = new VoiceRoom(project.voiceChannel, {
      ...this.options.voice,
      log: this.log,
      vocabulary: () => voiceVocabulary(project.id, [...project.agents.keys()]),
      onUtterance: (userId, text) =>
        void this.onUtterance(userId, text).catch((error) =>
          this.log('voice_route_error', { error: String(error) }),
        ),
    });
    this.voice = { project, room };
    try {
      await room.join();
    } catch (error) {
      this.log('voice_join_error', { error: String(error) });
      delete this.voice;
      return;
    }
    const work = project.channels.work;
    if (work) {
      const lead = this.store.lead(project.id);
      const head = await work.send({
        content: `🎙 Голосовой разговор в <#${project.voiceChannel.id}> — расшифровка в треде. Отвечает ${lead ? `**${lead}**` : 'агент, к которому обратились по имени'}.`,
        allowedMentions: { parse: [] },
      });
      const thread = await head.startThread({
        name: `🎙 голос · ${new Date().toISOString().slice(11, 16)} UTC`,
      });
      this.voice.threadId = thread.id;
    }
    room.say(
      lead(this.store.lead(project.id), project) ??
        'Слушаю. Слушатель проекта не назначен — обращайтесь к агенту по имени.',
      'baya',
    );

    function lead(name: string | undefined, p: Project): string | undefined {
      if (!name) return undefined;
      const agent = p.agents.get(name);
      return agent?.conn
        ? `На связи. Говорите — передаю ${name}.`
        : `Я здесь, но ${name} сейчас не в сети.`;
    }
  }

  private async onUtterance(userId: string, text: string): Promise<void> {
    const voice = this.voice;
    if (!voice || !this.guild) return;
    const { project, room, threadId } = voice;
    const member = await this.guild.members.fetch(userId).catch(() => null);
    const name = member?.displayName ?? 'кто-то';
    const thread = threadId ? await this.client.channels.fetch(threadId).catch(() => null) : null;
    if (thread?.isThread())
      await thread.send({ content: `🎙 **${name}**: ${text}`, allowedMentions: { parse: [] } });
    const lead = this.store.lead(project.id);
    const result = route(
      {
        text: text.toLowerCase(),
        authorId: userId,
        authorIsOperator: await this.isOperator(member, project.id),
        mentionedRoles: [],
        botMentioned: false,
        ...(lead && project.agents.has(lead) ? { defaultAgent: lead } : {}),
      },
      [...project.agents.values()],
      project.id,
    );
    this.log('voice_route', { project: project.id, targets: result.targets, chars: text.length });
    if (result.targets.length === 0) {
      room.say(
        result.denied[0]
          ? `Не могу передать: ${result.denied[0].reason}.`
          : 'Не понял, кому передать. Назовите агента по имени или назначьте слушателя.',
        'baya',
      );
      return;
    }
    const offline: string[] = [];
    for (const target of result.targets) {
      const agent = project.agents.get(target);
      if (!agent) continue;
      if (threadId) agent.lastThreadId = threadId;
      const delivered = this.deliver(agent, {
        id: `voice-${Date.now().toString(36)}`,
        kind: 'human',
        author: name,
        authorId: userId,
        text: `${text}\n\n(Это сказано голосом в голосовом канале. Ответь через discord_post без channel — ответ озвучат: коротко, разговорно, 1–3 предложения, без markdown и списков. Длинное — отдельным сообщением в work.)`,
        channel: `${project.id}-voice`,
        ...(threadId ? { threadId } : {}),
      });
      if (!delivered) offline.push(target);
    }
    if (offline.length > 0)
      room.say(`${offline.join(', ')} сейчас не в сети, передам, когда подключится.`, 'baya');
  }

  /** Роли и каналы проекта по шаблону (без общих для сервера). */
  private projectFootprint(id: string): { roles: string[]; channels: string[] } {
    const sub = (name: string) => name.replaceAll('{proj}', id);
    return {
      roles: defaultGuildTemplate.projectRoles.map((role) => sub(role.name)),
      channels: defaultGuildTemplate.projectChannels.map((channel) => sub(channel.name)),
    };
  }

  private async createProject(id: string): Promise<string> {
    if (!this.guild || !this.client.user) throw new Error('бот ещё не готов');
    const result = await applyGuildPlan(this.client.rest, {
      guildId: this.guild.id,
      botUserId: this.client.user.id,
      plan: planGuild(defaultGuildTemplate, { id }),
    });
    const failed = verifyMatrix(result.guild, expectedMatrix(id)).filter((r) => !r.ok);
    const project: Project = this.projects.get(id) ?? { id, channels: {}, agents: new Map() };
    this.projects.set(id, project);
    await this.loadChannels(project);
    this.store.addProject(id);
    this.log('project_create', {
      project: id,
      actions: result.actions.length,
      failed: failed.length,
    });
    return `Проект **${id}** готов: ${project.channels.work ? `<#${project.channels.work.id}>` : `#${id}-work`}. Изменений: ${result.actions.length}; права: ${failed.length === 0 ? 'OK' : `${failed.length} расхождений`}.
Дальше: \`/hive invite\` людям (в канале проекта), \`/hive lead\` — кто слушает сообщения без адресата.`;
  }

  private async deleteProject(id: string): Promise<string> {
    if (!this.guild) throw new Error('бот ещё не готов');
    const project = this.projects.get(id);
    for (const agent of project?.agents.values() ?? []) agent.conn?.ws.close(4003, 'проект удалён');
    const { roles, channels } = this.projectFootprint(id);
    const all = await this.guild.channels.fetch();
    const category = all.find((c) => c?.type === ChannelType.GuildCategory && c.name === id);
    let removedChannels = 0;
    // Сначала каналы внутри категории проекта (только с именами из шаблона), затем сама категория.
    for (const channel of all.values()) {
      if (!channel || channel.id === category?.id) continue;
      if (channels.includes(channel.name) && (!category || channel.parentId === category.id)) {
        await channel.delete(`dis-hive: удаление проекта ${id}`);
        removedChannels += 1;
      }
    }
    if (category) {
      await category.delete(`dis-hive: удаление проекта ${id}`);
      removedChannels += 1;
    }
    let removedRoles = 0;
    const allRoles = await this.guild.roles.fetch();
    for (const role of allRoles.values()) {
      if (roles.includes(role.name) || role.name.startsWith(`${id}-dept-`)) {
        await role.delete(`dis-hive: удаление проекта ${id}`);
        removedRoles += 1;
      }
    }
    this.projects.delete(id);
    this.store.removeProject(id);
    this.log('project_delete', { project: id, channels: removedChannels, roles: removedRoles });
    return `🗑 Проект **${id}** удалён: каналов ${removedChannels}, ролей ${removedRoles}, токены отозваны.`;
  }

  private async onProjectCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member as GuildMember | null;
    const sub = interaction.options.getSubcommand();
    if (sub === 'list') {
      const lines = [...this.projects.values()].map((project) => {
        const online = [...project.agents.values()].filter((a) => a.conn).length;
        const lead = this.store.lead(project.id);
        return `• **${project.id}** ${project.channels.work ? `<#${project.channels.work.id}>` : ''} — агентов онлайн: ${online}/${project.agents.size}${lead ? `, слушатель ${lead}` : ''}`;
      });
      await interaction.reply({
        content: lines.join('\n') || 'Проектов нет: /hive project create',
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
    const id = interaction.options.getString('name', true).trim().toLowerCase();
    if (!PROJECT_ID.test(id)) {
      await interaction.reply({
        content:
          'id проекта: латиница в нижнем регистре, цифры и дефис, 2–31 символ (demo-game).',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (sub === 'create') {
      await interaction.deferReply();
      await interaction.editReply({
        content: await this.createProject(id),
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (sub === 'delete') {
      if (!this.projects.has(id)) {
        await interaction.reply({ content: `Проекта ${id} нет.`, flags: MessageFlags.Ephemeral });
        return;
      }
      const { channels } = this.projectFootprint(id);
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`pdel:${id}:yes`)
          .setLabel(`Удалить ${id}`)
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`pdel:${id}:no`)
          .setLabel('Отмена')
          .setStyle(ButtonStyle.Secondary),
      );
      await interaction.reply({
        content: `Удалить проект **${id}**? Будут удалены каналы ${channels.map((c) => `#${c}`).join(', ')} **вместе с историей** (не восстановить), роли проекта и отделов, токены отозваны. Агенты отключатся.`,
        components: [row],
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  private async isOperator(member: GuildMember | null, project: string): Promise<boolean> {
    if (!member || !this.guild) return false;
    if (member.id === this.guild.ownerId) return true;
    const names = OPERATOR_ROLES(project);
    return member.roles.cache.some((role) => names.includes(role.name));
  }

  private isAdmin(member: GuildMember | null): boolean {
    if (!member || !this.guild) return false;
    return (
      member.id === this.guild.ownerId ||
      member.roles.cache.some((role) => role.name === 'hive-owner')
    );
  }

  /** Проект и вид канала по id канала или треда (тред — по родителю). */
  private locate(
    channelId: string | null,
    parentId?: string | null,
  ): { project: Project; kind: ChannelKind } | undefined {
    const id = parentId ?? channelId;
    for (const project of this.projects.values()) {
      for (const kind of KINDS) if (project.channels[kind]?.id === id) return { project, kind };
    }
    return undefined;
  }

  private locateMessage(message: Message) {
    const channel = message.channel;
    return channel.isThread() ? this.locate(channel.id, channel.parentId) : this.locate(channel.id);
  }

  private agentOf(ref: AgentRef | undefined, project: Project): string | undefined {
    return ref && ref.project === project.id ? ref.agent : undefined;
  }

  private async onMessage(message: Message): Promise<void> {
    if (message.author.bot || message.webhookId || message.guildId !== this.options.guildId) return;
    const located = this.locateMessage(message);
    if (!located) return;
    const { project, kind } = located;

    const member =
      message.member ??
      (await this.guild?.members.fetch(message.author.id).catch(() => null)) ??
      null;
    const replyToAgent = message.reference?.messageId
      ? this.agentOf(this.messageAgent.get(message.reference.messageId), project)
      : undefined;
    const inThread = message.channel.isThread();
    const threadAgent = inThread
      ? this.agentOf(this.threadAgent.get(message.channel.id), project)
      : undefined;
    const lead = this.store.lead(project.id);
    const mentionsPeople = [...message.mentions.users.keys()].some(
      (id) => id !== this.client.user?.id,
    );
    const defaultAgent =
      lead && kind === 'work' && !inThread && !mentionsPeople && project.agents.has(lead)
        ? lead
        : undefined;
    const result = route(
      {
        text: message.content,
        authorId: message.author.id,
        authorIsOperator: await this.isOperator(member, project.id),
        mentionedRoles: [...message.mentions.roles.values()].map((role) => role.name),
        botMentioned: this.client.user ? message.mentions.users.has(this.client.user.id) : false,
        ...(replyToAgent ? { replyToAgent } : {}),
        ...(threadAgent ? { threadAgent } : {}),
        ...(defaultAgent ? { defaultAgent } : {}),
      },
      [...project.agents.values()],
      project.id,
    );

    if (result.targets.length === 0 && result.denied.length === 0 && result.unknown.length === 0)
      return;
    this.log('route', {
      project: project.id,
      msg: message.id,
      targets: result.targets,
      denied: result.denied.map((d) => d.agent),
      unknown: result.unknown,
    });

    let threadId = inThread ? message.channel.id : undefined;
    if (result.targets.length > 0 && !threadId && message.channel.type === ChannelType.GuildText) {
      const thread = await message.startThread({
        name: `${result.targets.join(', ')} · ${message.content.slice(0, 40) || 'задача'}`.slice(
          0,
          90,
        ),
      });
      threadId = thread.id;
      if (result.targets.length === 1 && result.targets[0])
        this.threadAgent.set(thread.id, { project: project.id, agent: result.targets[0] });
    }

    const offline: string[] = [];
    for (const name of result.targets) {
      const agent = project.agents.get(name);
      if (!agent) continue;
      const msg: DeliveredMessage = {
        id: message.id,
        kind: 'human',
        author: member?.displayName ?? message.author.username,
        authorId: message.author.id,
        text: message.content,
        channel: `${project.id}-${kind}`,
        ...(threadId ? { threadId } : {}),
      };
      if (threadId) agent.lastThreadId = threadId;
      if (!this.deliver(agent, msg)) offline.push(name);
    }

    const notes: string[] = [];
    for (const denied of result.denied) notes.push(`⛔ ${denied.agent}: ${denied.reason}`);
    if (result.unknown.length > 0) {
      const online = [...project.agents.values()].filter((a) => a.conn).map((a) => a.name);
      notes.push(
        `❓ не найдено: ${result.unknown.join(', ')}. Онлайн: ${online.join(', ') || 'никого'}`,
      );
    }
    if (offline.length > 0)
      notes.push(`⏳ офлайн: ${offline.join(', ')} — доставлю, когда подключится`);
    if (result.targets.length > 0)
      await message.react(offline.length > 0 ? '⏳' : '📨').catch(() => undefined);
    if (notes.length > 0) {
      const where = threadId ? await this.client.channels.fetch(threadId).catch(() => null) : null;
      const content = notes.join('\n');
      if (where?.isThread()) await where.send({ content, allowedMentions: { parse: [] } });
      else await message.reply({ content, allowedMentions: { parse: [] } });
    }
  }

  private commandProject(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
  ): Project | undefined {
    const channel = interaction.channel;
    if (!channel) return undefined;
    return channel.isThread()
      ? this.locate(channel.id, channel.parentId)?.project
      : this.locate(channel.id)?.project;
  }

  private async onCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (
      interaction.commandName === 'hive' &&
      interaction.options.getSubcommandGroup(false) === 'project'
    ) {
      await this.onProjectCommand(interaction);
      return;
    }
    const member = interaction.member as GuildMember | null;
    const project = this.commandProject(interaction);
    const ephemeral = async (content: string) => {
      await interaction.reply({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    };
    if (!project) {
      await ephemeral(
        `Команду выполняют в канале проекта: ${[...this.projects.keys()].map((p) => `#${p}-work`).join(', ')}.`,
      );
      return;
    }
    const p = project.id;

    if (interaction.commandName === 'stop') {
      if (!(await this.isOperator(member, p))) {
        await ephemeral('Нет права на стоп в этом проекте.');
        return;
      }
      const admin = this.isAdmin(member);
      const only = interaction.options.getString('agent');
      const targets = [...project.agents.values()].filter(
        (agent) =>
          agent.conn &&
          (!only || agent.name === only) &&
          (admin || agent.ownerId === interaction.user.id),
      );
      for (const agent of targets)
        this.stopAgent(agent, interaction.user.username, only ? 'session' : 'project');
      this.log('stop', { project: p, by: interaction.user.id, agents: targets.map((a) => a.name) });
      await interaction.reply({
        content: `🛑 Стоп отправлен: ${targets.map((a) => a.name).join(', ') || 'некому (онлайн нет своих агентов)'}.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const sub = interaction.options.getSubcommand();
    if (sub === 'agents') {
      await ephemeral(this.agentsText(project));
      return;
    }
    if (!this.isAdmin(member)) {
      await ephemeral('Только владелец сервера или hive-owner.');
      return;
    }

    if (sub === 'lead') {
      const value = interaction.options.getString('agent');
      if (!value) {
        await ephemeral(`Слушатель ${p}: ${this.store.lead(p) ?? 'не назначен'}.`);
        return;
      }
      const agent = value === '-' ? undefined : value.toLowerCase();
      this.store.setLead(p, agent);
      this.log('lead', { project: p, agent });
      await interaction.reply({
        content: agent
          ? `👂 Слушатель **${p}**: **${agent}** — сообщения без адресата в #${p}-work уходят ему.${project.agents.has(agent) ? '' : ' (пока не подключался)'}`
          : `Слушатель ${p} снят.`,
        allowedMentions: { parse: [] },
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
      this.log('invite', { project: p, user: user.id, role });
      await interaction.reply({
        content: this.inviteText(p, target.displayName, token),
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
      for (const agent of project.agents.values()) {
        if (agent.ownerId === user.id) agent.conn?.ws.close(4003, 'доступ отозван');
      }
      this.log('revoke', { project: p, user: user.id, tokens: count });
      await ephemeral(`Доступ ${target.displayName} к ${p} отозван (токенов: ${count}).`);
    }
  }

  inviteText(project: string, name: string, token: string): string {
    const url = this.options.publicUrl?.() ?? 'wss://<адрес Hub>';
    return [
      `Приглашение для **${name}** в проект **${project}**. Перешли это сообщение целиком (токен показывается один раз):`,
      'Распакуй архив dis-hive-plugin и в его папке выполни (имя агента — любое латиницей):',
      '```',
      `node dis-hive-mcp.mjs --setup ${url} ${token} --agent имя-агента`,
      '```',
      'Дальше — шаг 3 в README из архива (Codex или Claude Code).',
    ].join('\n');
  }

  private agentsText(project: Project): string {
    const list = this.listing(project);
    const lead = this.store.lead(project.id);
    if (list.length === 0) return `Агентов нет. Слушатель: ${lead ?? 'не назначен'}.`;
    return [
      ...list.map(
        (a) =>
          `${a.online ? '🟢' : '⚪'} **${a.name}**${a.name === lead ? ' 👂' : ''} · ${a.owner} · ${a.harness}${a.role ? ` · ${project.id}-dept-${a.role}` : ''}`,
      ),
      lead ? `👂 — слушатель проекта` : 'Слушатель не назначен: /hive lead',
    ].join('\n');
  }

  private agentFor(ref: AgentRef | undefined): AgentEntry | undefined {
    return ref ? this.projects.get(ref.project)?.agents.get(ref.agent) : undefined;
  }

  private async onButton(interaction: ButtonInteraction): Promise<void> {
    const [kind, key, value] = interaction.customId.split(':');
    if (!key || value === undefined) return;
    if (kind === 'pdel') {
      if (!this.isAdmin(interaction.member as GuildMember | null)) return;
      if (value !== 'yes') {
        await interaction.update({ content: 'Удаление отменено.', components: [] });
        return;
      }
      await interaction.update({ content: `Удаляю ${key}…`, components: [] });
      // Канал, где нажали, может быть удалён вместе с проектом — итог пишем в ответ на кнопку.
      await interaction.editReply({ content: await this.deleteProject(key) });
      return;
    }
    const closed = async () => {
      await interaction.reply({ content: 'Уже закрыто.', flags: MessageFlags.Ephemeral });
    };
    // Отвечает только владелец агента: чужой сессией (и её подпиской) распоряжается он сам.
    const ownerOnly = async (agent: AgentEntry): Promise<boolean> => {
      if (interaction.user.id === agent.ownerId) return true;
      await interaction.reply({
        content: `Отвечает владелец агента (${agent.ownerName}).`,
        flags: MessageFlags.Ephemeral,
      });
      return false;
    };

    if (kind === 'ask') {
      const ask = this.asks.get(key);
      const agent = this.agentFor(ask);
      if (!ask || !agent) return closed();
      if (!(await ownerOnly(agent))) return;
      const answer = ask.options[Number(value)] ?? '';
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
      return;
    }

    if (kind === 'perm') {
      const request = this.permissions.get(key);
      const agent = this.agentFor(request);
      if (!request || !agent) return closed();
      if (!(await ownerOnly(agent))) return;
      this.permissions.delete(key);
      const allow = value === 'allow';
      this.send(agent.conn, {
        t: 'verdict',
        agent: agent.name,
        requestId: request.requestId,
        behavior: allow ? 'allow' : 'deny',
        by: interaction.user.username,
      });
      if (!allow) this.stopAgent(agent, interaction.user.username, 'session');
      this.log('permission', { agent: agent.name, tool: request.tool, allow });
      await interaction.update({
        content: `${interaction.message.content}\n\n${allow ? '✅ разрешено' : '🛑 стоп'} — ${interaction.user.username}`,
        components: [],
      });
      return;
    }

    if (kind === 'stop') {
      const agent = this.agentFor({ project: key, agent: value });
      if (!agent) return closed();
      if (!(await ownerOnly(agent))) return;
      this.stopAgent(agent, interaction.user.username, 'session');
      await interaction.reply({ content: `🛑 Стоп отправлен ${agent.name}.` });
    }
  }

  private stopAgent(agent: AgentEntry, by: string, scope: 'project' | 'session'): void {
    this.send(agent.conn, { t: 'stop', agent: agent.name, scope, by });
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
      this.messageAgent.set(sent.id, { project: agent.project, agent: agent.name });
    }
    // Ответ агента в треде голосового разговора — озвучиваем его голосом.
    const voice = this.voice;
    if (
      voice &&
      where.threadId &&
      where.threadId === voice.threadId &&
      voice.project.id === agent.project
    )
      voice.room.say(text, speakerFor(agent.name));
  }

  /** Канал или тред проекта по `work|decisions|artifacts`, id или ссылке Discord. */
  private async resolveWhere(
    project: Project,
    where: string,
  ): Promise<TextChannel | AnyThreadChannel | undefined> {
    const named = project.channels[where.replace(`${project.id}-`, '') as ChannelKind];
    if (named) return named;
    const link = LINK.exec(where);
    const ids = link ? [link[2], link[1]] : [where.replace(/\D/g, '')];
    for (const id of ids) {
      if (!id) continue;
      const channel = await this.client.channels.fetch(id).catch(() => null);
      if (!channel) continue;
      const located = channel.isThread()
        ? this.locate(channel.id, channel.parentId)
        : this.locate(channel.id);
      if (located?.project.id !== project.id) continue;
      if (channel.isThread() || channel.type === ChannelType.GuildText)
        return channel as TextChannel | AnyThreadChannel;
    }
    return undefined;
  }

  private async history(project: Project, where: string, limit: number) {
    const channel = await this.resolveWhere(project, where);
    if (!channel) return undefined;
    const fetched = await channel.messages.fetch({ limit });
    const messages: HistoryMessage[] = [...fetched.values()]
      .reverse()
      .filter((m) => m.content || m.embeds.length > 0)
      .map((m) => ({
        id: m.id,
        at: m.createdAt.toISOString(),
        author: m.webhookId ? m.author.username : (m.member?.displayName ?? m.author.username),
        kind: m.webhookId ? 'agent' : m.author.bot ? 'bot' : 'human',
        text: (m.content || m.embeds.map((e) => e.description ?? '').join('\n')).slice(0, 1500),
      }));
    return { name: channel.name, messages };
  }

  private async threads(project: Project): Promise<ThreadListing[]> {
    const list: ThreadListing[] = [];
    for (const kind of KINDS) {
      const channel = project.channels[kind];
      if (!channel) continue;
      const active = await channel.threads.fetchActive().catch(() => null);
      const archived = await channel.threads.fetchArchived({ limit: 20 }).catch(() => null);
      for (const thread of [
        ...(active?.threads.values() ?? []),
        ...(archived?.threads.values() ?? []),
      ]) {
        if (thread.parentId !== channel.id) continue;
        const last = thread.lastMessageId
          ? new Date(Number((BigInt(thread.lastMessageId) >> 22n) + 1420070400000n)).toISOString()
          : undefined;
        list.push({
          id: thread.id,
          name: thread.name,
          ...(last ? { lastActive: last } : {}),
          parent: channel.name,
          messages: thread.messageCount ?? 0,
          archived: thread.archived ?? false,
        });
      }
    }
    return list.slice(0, 50);
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const pending = { alive: true };
    const timer = setTimeout(() => ws.close(4001, 'нет hello'), 10_000);
    ws.on('pong', () => {
      pending.alive = true;
      const conn = this.connections.get(ws);
      if (conn) conn.alive = true;
    });
    ws.on('message', (data) => {
      const parsed = parseClientMessage(data.toString());
      const conn = this.connections.get(ws);
      if ('error' in parsed) {
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', message: parsed.error }));
        return;
      }
      if (parsed.t === 'hello') {
        clearTimeout(timer);
        void this.onHello(ws, parsed).catch((error) =>
          this.log('hello_error', { error: String(error) }),
        );
        return;
      }
      if (!conn) {
        ws.close(4001, 'сначала hello');
        return;
      }
      void this.onClient(conn, parsed).catch((error) => {
        this.log('client_error', { error: String(error) });
        this.send(conn, { t: 'error', message: String(error) });
      });
    });
    ws.on('close', () => {
      clearTimeout(timer);
      const conn = this.connections.get(ws);
      this.connections.delete(ws);
      if (!conn) return;
      for (const name of conn.agents) {
        const agent: AgentEntry | undefined = conn.project.agents.get(name);
        agent?.hands?.delete(conn);
        if (agent && agent.conn === conn) {
          delete agent.conn;
          this.log('agent_offline', { project: conn.project.id, agent: name });
        }
      }
    });
    this.log('connect', { from: req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress });
  }

  private async onHello(
    ws: WebSocket,
    hello: Extract<ClientMessage, { t: 'hello' }>,
  ): Promise<void> {
    const invite = this.store.resolve(hello.token);
    const project = invite ? this.projects.get(invite.project) : undefined;
    if (!invite || !project) {
      if (ws.readyState === 1)
        ws.send(JSON.stringify({ t: 'error', message: 'токен не принят', fatal: true }));
      ws.close(4003, 'токен не принят');
      this.log('hello_rejected', {});
      return;
    }
    const conn: Connection = { ws, invite, project, agents: new Set(), alive: true };
    this.connections.set(ws, conn);
    const hands: string[] = [];
    for (const original of hello.agents) {
      if (original.attach) {
        const target = project.agents.get(original.name);
        if (!target || target.ownerId !== invite.userId) {
          this.send(conn, {
            t: 'error',
            message: `нет агента ${original.name} у ${invite.userName}: «руки» цепляются к существующему (адаптер рига запущен?)`,
          });
          continue;
        }
        (target.hands ??= new Set()).add(conn);
        conn.agents.add(original.name);
        hands.push(original.name);
        continue;
      }
      // Та же учётка уже держит это имя в другой живой сессии — даём суффикс, а не выбиваем её.
      let decl = original;
      for (let n = 2; n < 20; n += 1) {
        const taken = project.agents.get(decl.name);
        if (!taken?.conn || taken.conn === conn || taken.ownerId !== invite.userId) break;
        decl = { ...original, name: `${original.name}-${n}`.slice(0, 40) };
      }
      const existing = project.agents.get(decl.name);
      if (existing && existing.ownerId !== invite.userId) {
        this.send(conn, {
          t: 'error',
          message: `имя ${decl.name} занято агентом ${existing.ownerName}`,
        });
        continue;
      }
      const entry: AgentEntry = {
        ...decl,
        project: project.id,
        ownerId: invite.userId,
        ownerName: invite.userName,
        conn,
        queue: existing?.queue ?? [],
        ...(existing?.lastThreadId ? { lastThreadId: existing.lastThreadId } : {}),
      };
      project.agents.set(decl.name, entry);
      conn.agents.add(decl.name);
      if (decl.role && this.guild) {
        await ensureMentionableRole(
          this.client.rest,
          this.guild.id,
          `${project.id}-dept-${decl.role}`,
        ).catch((error) => this.log('role_error', { error: String(error) }));
      }
      for (const msg of entry.queue.splice(0))
        this.send(entry.conn, { t: 'deliver', agent: entry.name, msg });
    }
    this.send(conn, {
      t: 'welcome',
      v: WIRE_VERSION,
      project: project.id,
      user: { id: invite.userId, name: invite.userName },
      agents: [...conn.agents],
    });
    this.log('hello', { project: project.id, user: invite.userId, agents: [...conn.agents] });
    const announced = [...conn.agents].filter(
      (name) => name !== 'setup-check' && !hands.includes(name),
    );
    const lead = this.store.lead(project.id);
    if (announced.length > 0 && project.channels.work) {
      const names = announced.map((a) => {
        const entry = project.agents.get(a);
        return `**${a}**${a === lead ? ' 👂' : ''}${entry?.open ? ' (открыт для задач операторов)' : ''}`;
      });
      await project.channels.work.send({
        content: `🟢 ${names.join(', ')} · ${invite.userName} — онлайн`,
        allowedMentions: { parse: [] },
      });
    }
  }

  private owns(conn: Connection, agent: string): AgentEntry {
    const entry = conn.project.agents.get(agent);
    if (!entry || (entry.conn !== conn && !entry.hands?.has(conn)))
      throw new Error(`агент ${agent} не объявлен в этом подключении`);
    return entry;
  }

  private async onClient(conn: Connection, msg: ClientMessage): Promise<void> {
    const project = conn.project;
    switch (msg.t) {
      case 'ping':
        this.send(conn, { t: 'pong' });
        return;
      case 'list':
        this.send(conn, { t: 'list', reqId: msg.reqId, agents: this.listing(project) });
        return;
      case 'post': {
        const agent = this.owns(conn, msg.agent);
        const channel = project.channels[msg.channel ?? 'work'] ?? project.channels.work;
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
        const channel = project.channels.decisions ?? project.channels.work;
        if (!channel) throw new Error('нет канала проекта');
        const key = randomUUID().slice(0, 8);
        this.asks.set(key, {
          project: project.id,
          agent: agent.name,
          options: msg.options,
          askId: msg.askId,
        });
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
      case 'permission': {
        const agent = this.owns(conn, msg.agent);
        const channel = project.channels.decisions ?? project.channels.work;
        if (!channel) throw new Error('нет канала проекта');
        const key = randomUUID().slice(0, 8);
        this.permissions.set(key, {
          project: project.id,
          agent: agent.name,
          requestId: msg.requestId,
          tool: msg.tool,
        });
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`perm:${key}:allow`)
            .setLabel('Разрешить')
            .setEmoji('✅')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`perm:${key}:stop`)
            .setLabel('Стоп')
            .setEmoji('🛑')
            .setStyle(ButtonStyle.Danger),
        );
        const preview = msg.preview
          ? `\n\`\`\`\n${msg.preview.replace(/```/g, "'''").slice(0, 1200)}\n\`\`\``
          : '';
        await channel.send({
          content:
            `🔐 **${agent.name} · ${agent.ownerName}** просит разрешение (<@${agent.ownerId}>): **${msg.tool}** — ${msg.description}${preview}`.slice(
              0,
              1990,
            ),
          components: [row],
          allowedMentions: { users: [agent.ownerId] },
        });
        this.send(conn, { t: 'ack', of: 'permission', ok: true });
        return;
      }
      case 'send': {
        const from = this.owns(conn, msg.agent);
        const to = project.agents.get(msg.to);
        if (!to) throw new Error(`агента ${msg.to} нет`);
        if (to.ownerId !== from.ownerId && !to.open) {
          this.send(conn, {
            t: 'ack',
            of: 'send',
            ok: false,
            error: `${to.name} — агент ${to.ownerName}: задачи ему ставит только владелец. Поделиться информацией — send_note.`,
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
        await this.mirror(from, `→ **${to.name}**: ${msg.text}`);
        this.send(conn, {
          t: 'ack',
          of: 'send',
          ok: true,
          ...(delivered ? {} : { error: 'адресат офлайн, в очереди' }),
        });
        return;
      }
      case 'note': {
        const from = this.owns(conn, msg.agent);
        const to = project.agents.get(msg.to);
        if (!to) throw new Error(`агента ${msg.to} нет`);
        const delivered = this.deliver(to, {
          id: `note-${randomUUID()}`,
          kind: 'note',
          author: `${from.name} · ${from.ownerName}`,
          authorId: from.ownerId,
          text: msg.text,
          channel: 'note',
        });
        await this.mirror(from, `📝 к сведению **${to.name}**: ${msg.text}`);
        this.send(conn, {
          t: 'ack',
          of: 'note',
          ok: true,
          ...(delivered ? {} : { error: 'адресат офлайн, в очереди' }),
        });
        return;
      }
      case 'history': {
        this.owns(conn, msg.agent);
        const result = await this.history(project, msg.where, msg.limit);
        this.send(
          conn,
          result
            ? {
                t: 'history',
                reqId: msg.reqId,
                ok: true,
                where: result.name,
                messages: result.messages,
              }
            : {
                t: 'history',
                reqId: msg.reqId,
                ok: false,
                error: `не нашёл «${msg.where}» в проекте ${project.id} (work|decisions|artifacts, id треда или ссылка)`,
                messages: [],
              },
        );
        return;
      }
      case 'archive': {
        const agent = this.owns(conn, msg.agent);
        if (conn.invite.role === 'reader') throw new Error('читатель не может убирать треды');
        const archived: string[] = [];
        const failed: Array<{ id: string; error: string }> = [];
        for (const id of msg.threadIds) {
          try {
            const thread = await this.client.channels.fetch(id);
            if (
              !thread?.isThread() ||
              this.locate(thread.id, thread.parentId)?.project.id !== project.id
            )
              throw new Error('не тред этого проекта');
            if (this.voice?.threadId === id) throw new Error('идёт голосовой разговор');
            await thread.setArchived(
              true,
              `dis-hive: уборка ${agent.name}${msg.reason ? ` — ${msg.reason}` : ''}`,
            );
            archived.push(id);
          } catch (error) {
            failed.push({ id, error: error instanceof Error ? error.message : String(error) });
          }
        }
        this.log('archive', {
          project: project.id,
          agent: agent.name,
          archived: archived.length,
          failed: failed.length,
        });
        this.send(conn, { t: 'archived', reqId: msg.reqId, archived, failed });
        return;
      }
      case 'threads':
        this.owns(conn, msg.agent);
        this.send(conn, { t: 'threads', reqId: msg.reqId, threads: await this.threads(project) });
        return;
      case 'hello':
        return;
    }
  }

  /** Сообщение агента агенту видно людям: в последнем треде отправителя или в -work. */
  private async mirror(from: AgentEntry, text: string): Promise<void> {
    const work = this.projects.get(from.project)?.channels.work;
    if (!work) return;
    await this.postAs(
      from,
      text,
      from.lastThreadId ? { channel: work, threadId: from.lastThreadId } : { channel: work },
    );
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

  private listing(project: Project): AgentListing[] {
    return [...project.agents.values()].map((agent) => ({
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
    for (const [ws, conn] of this.connections) {
      if (!conn.alive) {
        ws.terminate();
        continue;
      }
      conn.alive = false;
      ws.ping();
    }
  }
}
