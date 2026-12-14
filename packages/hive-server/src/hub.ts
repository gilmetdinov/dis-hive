import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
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
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type TextChannel,
  type VoiceBasedChannel,
  type VoiceState,
  type Webhook,
} from 'discord.js';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CHANNEL_NAMES,
  LEGACY_CHANNEL_NAMES,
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
import { renderLimits, type PersonUsage } from './limits.js';
import {
  STATE_ICON,
  alertFor,
  detailsText,
  effectiveState,
  renderOffice,
  stateText,
  type OfficeAgent,
  type OfficeRig,
} from './office.js';
import { isMeeting } from './routing.js';
import type {
  AgentStatus,
  ControlAction,
  HostInfo,
  LaunchRequest,
  ManagedSessionInfo,
} from './wire.js';

export interface HubOptions {
  token: string;
  guildId: string;
  /** Проекты, которые обслуживает этот Hub (у каждого — категория с каналами чат/офис/решения/голос). */
  projects: string[];
  port: number;
  stateFile: string;
  /** Адрес, который выдаётся в приглашениях (wss://… туннеля). */
  publicUrl?: () => string | undefined;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Голос: локальные whisper-server и tts-server. Без них бот в голосовой канал не заходит. */
  voice?: { sttUrl: string; ttsUrl: string; silenceMs?: number };
}

type ChannelKind = 'work' | 'decisions';
const KINDS: ChannelKind[] = ['work', 'decisions'];

interface Project {
  id: string;
  channels: Partial<Record<ChannelKind, TextChannel>>;
  agents: Map<string, AgentEntry>;
  voiceChannel?: VoiceBasedChannel;
  office?: TextChannel;
  officeMessage?: Message;
  officeKey?: string;
  officeTimer?: NodeJS.Timeout;
  /** Риги проекта: подключение адаптера → имя и состояние. */
  rigs?: Map<Connection, OfficeRig>;
  /** Сервисы запуска на компьютерах людей: что умеют и какие сессии держат. */
  hosts?: Map<Connection, HostState>;
}

interface HostState {
  info: HostInfo;
  sessions: ManagedSessionInfo[];
}

interface Connection {
  ws: WebSocket;
  invite: Invite;
  project: Project;
  agents: Set<string>;
  alive: boolean;
  /** Ник владельца в Discord (подпись агентов, «владелец …»). */
  ownerName: string;
}

interface AgentEntry extends OnlineAgent {
  project: string;
  conn?: Connection;
  /** Подключения-«руки» (attach): инструменты от имени агента без доставки. */
  hands?: Set<Connection>;
  lastThreadId?: string;
  queue: DeliveredMessage[];
  status?: AgentStatus;
  statusAt?: number;
  /** Сообщение тревоги в decisions (ждёт/упал) — снимаем кнопки, когда прошло. */
  alert?: { id: string; at: number };
}

/** Ссылка на агента из Discord-объекта (сообщение вебхука, тред, вопрос). */
interface AgentRef {
  project: string;
  agent: string;
}

const MEETING_HINT =
  '(Это совещание: сообщение получили все агенты проекта. Ответь одной короткой репликой от лица своего отдела — что по твоей части; без повторов за другими.)';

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

/**
 * Агент на связи: подключение есть и само подключение не говорит, что он выключен. Адаптер
 * OpenRig подключён, даже когда риг выключен, — его места тогда приходят со статусом offline.
 */
function live(agent: { conn?: unknown; status?: { state: string } }): boolean {
  return agent.conn !== undefined && agent.status?.state !== 'offline';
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
  private readonly pendingControls = new Map<
    string,
    { conn: Connection; resolve: (r: { ok: boolean; text: string }) => void }
  >();
  /** Журнал сервера: события всех проектов (только владельцу). */
  private journal?: TextChannel;
  /** Канал «лимиты»: панель лимитов подписок. */
  private limits: {
    channel?: TextChannel;
    message?: Message;
    key?: string;
    timer?: NodeJS.Timeout;
    /** Последние цифры по людям (от их сервисов запуска). */
    byUser: Map<string, PersonUsage>;
  } = { byUser: new Map() };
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
      else if (interaction.isStringSelectMenu())
        void this.onSelect(interaction).catch((error) =>
          this.log('select_error', { error: String(error) }),
        );
      else if (interaction.isModalSubmit())
        void this.onModal(interaction).catch((error) =>
          this.log('modal_error', { error: String(error) }),
        );
    });
    await this.client.login(this.options.token);

    this.wss = new WebSocketServer({
      port: this.options.port,
      host: '127.0.0.1',
      // Вложения агентов (до 5 файлов по 8 МБ, base64) идут тем же сокетом.
      maxPayload: 64 * 1024 * 1024,
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    setInterval(() => this.heartbeat(), 30_000).unref();
    // Офис: «свободен N мин» стареет — перерисовка раз в минуту (без изменений не трогаем).
    setInterval(() => {
      for (const project of this.projects.values()) this.scheduleOffice(project, 0);
    }, 60_000).unref();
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
    await this.migrateLayout().catch((error) =>
      this.log('migrate_error', { error: String(error) }),
    );
    for (const project of [...this.projects.values()]) {
      await this.loadChannels(project);
      if (!project.channels.work) {
        this.log('project_missing', {
          project: project.id,
          hint: `нет канала «${CHANNEL_NAMES.work}» в категории ${project.id}: /setup project:${project.id}`,
        });
        this.projects.delete(project.id);
      }
    }
    // Права каналов — по шаблону (идемпотентно: меняется только то, что разошлось).
    if (this.client.user && this.projects.size > 0)
      await applyGuildPlan(this.client.rest, {
        guildId: guild.id,
        botUserId: this.client.user.id,
        plan: planGuild(
          defaultGuildTemplate,
          [...this.projects.keys()].map((id) => ({ id })),
        ),
      })
        .then((result) => {
          if (result.actions.length > 0) this.log('layout_applied', { actions: result.actions });
        })
        .catch((error) => this.log('layout_error', { error: String(error) }));
    await this.syncHiveMembers().catch((error) =>
      this.log('members_error', { error: String(error) }),
    );
    const all = await guild.channels.fetch();
    const journal = all.find(
      (c) => c?.type === ChannelType.GuildText && c.name === CHANNEL_NAMES.journal && !c.parentId,
    );
    if (journal) this.journal = journal as TextChannel;
    const limits = all.find(
      (c) => c?.type === ChannelType.GuildText && c.name === CHANNEL_NAMES.limits && !c.parentId,
    );
    if (limits) {
      this.limits.channel = limits as TextChannel;
      const recent = await this.limits.channel.messages.fetch({ limit: 20 });
      this.limits.message = [...recent.values()].find(
        (m) => m.author.id === this.client.user?.id && m.content.startsWith('**Лимиты'),
      );
      this.scheduleLimits(0);
    }
    for (const project of this.projects.values()) {
      await this.loadChannels(project);
      await this.ensureOffice(project).catch((error) =>
        this.log('office_error', { project: project.id, error: String(error) }),
      );
      this.scheduleOffice(project, 0);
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
            .setDescription('Главный агент: сообщения в чате без адресата уходят ему')
            .addStringOption((o) =>
              o.setName('agent').setDescription('Имя агента; пусто — показать, «-» — снять'),
            ),
        )
        .toJSON(),
      new SlashCommandBuilder()
        .setName('setup')
        .setDescription('Завести проект: каналы чат, офис, решения и голос')
        .addStringOption((o) =>
          o
            .setName('project')
            .setDescription('Название проекта: латиница, цифры, дефис (my-game)')
            .setRequired(true),
        )
        .toJSON(),
      new SlashCommandBuilder()
        .setName('peek')
        .setDescription('Терминал агента: что у него на экране прямо сейчас')
        .addStringOption((o) => o.setName('agent').setDescription('Имя агента').setRequired(true))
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

  /**
   * Каналы проекта — в категории с его id: «чат», «офис», «решения», «голос».
   * Старые имена (`<id>-work` …) тоже узнаём: переезд мог не пройти (нет прав).
   */
  private async loadChannels(project: Project): Promise<void> {
    const all = await this.guild?.channels.fetch();
    const category = all?.find(
      (c) => c?.type === ChannelType.GuildCategory && c.name === project.id,
    );
    const find = (type: ChannelType, key: keyof typeof CHANNEL_NAMES) =>
      all?.find(
        (c) =>
          c?.type === type &&
          ((c.name === CHANNEL_NAMES[key] && category && c.parentId === category.id) ||
            c.name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', project.id)),
      ) ?? undefined;
    for (const kind of KINDS) {
      const channel = find(ChannelType.GuildText, kind);
      if (channel) project.channels[kind] = channel as TextChannel;
      else delete project.channels[kind];
    }
    const office = find(ChannelType.GuildText, 'office');
    if (office) project.office = office as TextChannel;
    else delete project.office;
    const voice = find(ChannelType.GuildVoice, 'voice');
    if (voice?.isVoiceBased()) project.voiceChannel = voice;
    else delete project.voiceChannel;
  }

  /**
   * Переезд со старой раскладки (8 каналов) на простую: `<id>-work|office|decisions|voice` →
   * «чат|офис|решения|голос» в категории проекта, `audit` → «журнал». Пустые `<id>-artifacts`
   * и панели бота `control`/`usage` удаляются; если в них писали люди или агенты — остаются.
   */
  private async migrateLayout(): Promise<void> {
    if (!this.guild) return;
    const all = await this.guild.channels.fetch();
    const onlyBot = async (channel: TextChannel) => {
      const recent = await channel.messages.fetch({ limit: 50 });
      return [...recent.values()].every(
        (m) => m.author.id === this.client.user?.id && !m.webhookId,
      );
    };
    for (const id of this.projects.keys()) {
      for (const key of ['work', 'office', 'decisions', 'voice'] as const) {
        const legacy = all.find((c) => c?.name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', id));
        if (!legacy) continue;
        await legacy.setName(CHANNEL_NAMES[key], 'dis-hive: простая раскладка каналов');
        this.log('channel_renamed', { from: legacy.name, to: CHANNEL_NAMES[key], project: id });
      }
      const artifacts = all.find((c) => c?.name === `${id}-artifacts`);
      if (artifacts?.type === ChannelType.GuildText && (await onlyBot(artifacts as TextChannel))) {
        await artifacts.delete('dis-hive: файлы теперь в чате');
        this.log('channel_removed', { name: artifacts.name });
      }
    }
    const audit = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'audit');
    if (audit) await audit.setName(CHANNEL_NAMES.journal, 'dis-hive: простая раскладка каналов');
    const usage = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'usage');
    if (usage) await usage.setName(CHANNEL_NAMES.limits, 'dis-hive: лимиты подписок');
    for (const name of ['control']) {
      const panel = all.find((c) => c?.type === ChannelType.GuildText && c.name === name);
      if (panel && (await onlyBot(panel as TextChannel))) {
        await panel.delete('dis-hive: пульт и расход теперь в офисе проекта');
        this.log('channel_removed', { name });
      }
    }
    const roles = await this.guild.roles.fetch();
    for (const role of roles.values())
      if (role.name === 'hive-control' || role.name === 'hive-usage')
        await role.delete('dis-hive: роль больше не нужна').catch(() => undefined);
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
      return agent && live(agent)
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
    const meeting = isMeeting(text);
    const result = meeting
      ? this.meetingRoute(project, userId)
      : route(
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
        text: `${text}\n\n${meeting ? `${MEETING_HINT} ` : ''}(Это сказано голосом в голосовом канале. Ответь через discord_post без channel — ответ озвучат: коротко, разговорно, 1–3 предложения, без markdown и списков. Длинное — отдельным сообщением в work.)`,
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
      channels: [
        ...defaultGuildTemplate.projectChannels.map((channel) => sub(channel.name)),
        ...Object.values(LEGACY_CHANNEL_NAMES).map(sub),
        `${id}-artifacts`,
      ].filter((name) => name !== CHANNEL_NAMES.journal && name !== 'audit'),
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
    await this.ensureOffice(project);
    this.scheduleOffice(project, 0);
    this.store.addProject(id);
    void this.audit(`проект **${id}** создан`);
    this.log('project_create', {
      project: id,
      actions: result.actions.length,
      failed: failed.length,
    });
    if (failed.length > 0) this.log('matrix_mismatch', { project: id, failed: failed.length });
    return [
      `Проект **${id}** готов.`,
      `• ${project.office ? `<#${project.office.id}>` : 'офис'} — кто из агентов чем занят; там же кнопка **Запустить агента**.`,
      `• ${project.channels.work ? `<#${project.channels.work.id}>` : 'чат'} — пиши агентам, как в обычный чат.`,
      `• ${project.channels.decisions ? `<#${project.channels.decisions.id}>` : 'решения'} — вопросы агентов к тебе, ответ — кнопкой.`,
      '',
      'Позвать человека в проект: `/hive invite` в чате проекта.',
    ].join('\n');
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
    void this.audit(`проект **${id}** удалён`);
    this.log('project_delete', { project: id, channels: removedChannels, roles: removedRoles });
    return `🗑 Проект **${id}** удалён: каналов ${removedChannels}, ролей ${removedRoles}, токены отозваны.`;
  }

  private async onProjectCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member as GuildMember | null;
    const sub = interaction.options.getSubcommand();
    if (sub === 'list') {
      const lines = [...this.projects.values()].map((project) => {
        const online = [...project.agents.values()].filter(live).length;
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
    const meeting = isMeeting(message.content);
    const mentionsPeople = [...message.mentions.users.keys()].some(
      (id) => id !== this.client.user?.id,
    );
    const defaultAgent =
      lead && kind === 'work' && !inThread && !mentionsPeople && project.agents.has(lead)
        ? lead
        : undefined;
    const result = meeting
      ? this.meetingRoute(project, message.author.id)
      : route(
          {
            text: message.content,
            authorId: message.author.id,
            authorIsOperator: await this.isOperator(member, project.id),
            mentionedRoles: [...message.mentions.roles.values()].map((role) => role.name),
            botMentioned: this.client.user
              ? message.mentions.users.has(this.client.user.id)
              : false,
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
        name: `${meeting ? '🗣 совещание' : result.targets.join(', ')} · ${
          message.cleanContent
            .replace(/@\S+\s*/g, '')
            .trim()
            .slice(0, 40) || 'задача'
        }`.slice(0, 90),
      });
      threadId = thread.id;
      if (result.targets.length === 1 && result.targets[0])
        this.threadAgent.set(thread.id, { project: project.id, agent: result.targets[0] });
    }

    const offline: string[] = [];
    for (const name of result.targets) {
      const agent = project.agents.get(name);
      if (!agent) continue;
      const attachments = [...message.attachments.values()].map((a) => ({
        name: a.name,
        url: a.url,
        size: a.size,
        ...(a.contentType ? { contentType: a.contentType } : {}),
      }));
      const msg: DeliveredMessage = {
        id: message.id,
        kind: 'human',
        author: member?.displayName ?? message.author.username,
        authorId: message.author.id,
        text: meeting ? `${message.content}\n\n${MEETING_HINT}` : message.content,
        channel: `${project.id} · ${kind === 'work' ? CHANNEL_NAMES.work : CHANNEL_NAMES.decisions}`,
        ...(threadId ? { threadId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      if (threadId) agent.lastThreadId = threadId;
      if (!this.deliver(agent, msg)) offline.push(name);
    }

    const notes: string[] = [];
    for (const denied of result.denied) notes.push(`⛔ ${denied.agent}: ${denied.reason}`);
    if (result.unknown.length > 0) {
      const online = [...project.agents.values()].filter(live).map((a) => a.name);
      notes.push(
        `Агента ${result.unknown.join(', ')} нет в проекте. Сейчас на месте: ${online.join(', ') || 'никого'}.`,
      );
    }
    if (offline.length > 0)
      notes.push(
        `${offline.join(', ')} сейчас выключен — передам, когда включится. Включить можно в ${project.office ? `<#${project.office.id}>` : 'офисе'}.`,
      );
    if (notes.length > 0) {
      const where = threadId ? await this.client.channels.fetch(threadId).catch(() => null) : null;
      const content = notes.join('\n');
      if (where?.isThread()) await where.send({ content, allowedMentions: { parse: [] } });
      else await message.reply({ content, allowedMentions: { parse: [] } });
    }
  }

  /**
   * Временные агенты (обычные сессии) после отключения через 10 минут исчезают из проекта —
   * этого хватает, чтобы пережить перезапуск Hub или сессии. Остаются: места рига (их состав
   * знает риг), отделы из реестра, слушатель проекта и те, кому ждут недоставленные сообщения.
   */
  private forgetLater(project: Project, names: string[]): void {
    setTimeout(() => {
      let changed = false;
      for (const name of names) {
        const agent = project.agents.get(name);
        if (!agent || agent.conn) continue;
        if (
          agent.harness === 'openrig' ||
          agent.persistent ||
          this.store.lead(project.id) === name ||
          this.hostWith(project, name)
        )
          continue;
        if (agent.queue.length > 0) continue;
        project.agents.delete(name);
        changed = true;
        this.log('agent_forgotten', { project: project.id, agent: name });
      }
      if (changed) this.scheduleOffice(project);
    }, 10 * 60_000).unref();
  }

  /** Совещание: все агенты автора в сети + открытые чужие. */
  private meetingRoute(project: Project, authorId: string) {
    const targets = [...project.agents.values()]
      .filter((a) => live(a) && a.name !== 'setup-check' && (a.ownerId === authorId || a.open))
      .map((a) => a.name);
    return {
      targets,
      denied: [] as Array<{ agent: string; reason: string }>,
      unknown: [] as string[],
    };
  }

  private commandProject(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
  ): Project | undefined {
    const channel = interaction.channel;
    if (!channel) return undefined;
    const located = channel.isThread()
      ? this.locate(channel.id, channel.parentId)?.project
      : this.locate(channel.id)?.project;
    return located ?? [...this.projects.values()].find((p) => p.office?.id === channel.id);
  }

  private async onCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (
      interaction.commandName === 'hive' &&
      interaction.options.getSubcommandGroup(false) === 'project'
    ) {
      await this.onProjectCommand(interaction);
      return;
    }
    if (interaction.commandName === 'setup') {
      if (!this.isAdmin(interaction.member as GuildMember | null)) {
        await interaction.reply({
          content: 'Заводить проекты может владелец сервера.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const id = interaction.options.getString('project', true).trim().toLowerCase();
      if (!PROJECT_ID.test(id)) {
        await interaction.reply({
          content: 'Название: латиница в нижнем регистре, цифры и дефис, 2–31 символ (my-game).',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await interaction.editReply({
        content: await this.createProject(id),
        allowedMentions: { parse: [] },
      });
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
        `Команду выполняют в канале проекта (чат или офис): ${[...this.projects.keys()].join(', ')}.`,
      );
      return;
    }
    const p = project.id;

    if (interaction.commandName === 'peek') {
      const name = interaction.options.getString('agent', true).toLowerCase();
      await this.showPeek(interaction, project, name);
      return;
    }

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
      void this.audit(
        `🛑 стоп (${interaction.user.username}, ${p}): ${targets.map((a) => a.name).join(', ') || '—'}`,
      );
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
          ? `👂 Слушатель **${p}**: **${agent}** — сообщения в чате без адресата уходят ему.${project.agents.has(agent) ? '' : ' (пока не подключался)'}`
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
      const member = this.guild?.roles.cache.find((r) => r.name === 'hive-member');
      if (member) await target.roles.add(member, 'dis-hive: участник улья (канал «лимиты»)');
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
      await this.syncHiveMembers().catch((error) =>
        this.log('members_error', { error: String(error) }),
      );
      this.limits.byUser.delete(user.id);
      this.scheduleLimits(0);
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
    if (interaction.customId.startsWith('ctl:')) return this.onAgentControl(interaction);
    if (interaction.customId.startsWith('rig:')) return this.onRigButton(interaction);
    if (interaction.customId === 'limits:show' || interaction.customId === 'limits:hide') {
      const show = interaction.customId === 'limits:show';
      this.store.setShareUsage(interaction.user.id, show);
      const has = this.limits.byUser.has(interaction.user.id);
      await interaction.reply({
        content: show
          ? `Твои лимиты теперь видны на сервере.${has ? '' : ' Цифры появятся, когда сервис dis-hive на твоём компьютере их пришлёт (после работы агента).'}`
          : 'Твои лимиты скрыты.',
        flags: MessageFlags.Ephemeral,
      });
      this.scheduleLimits(0);
      return;
    }
    if (interaction.customId.startsWith('office:')) {
      const [, what = '', projectId = ''] = interaction.customId.split(':');
      const project = this.projects.get(projectId);
      if (!project) return;
      if (what === 'stopall') return this.stopMine(interaction, projectId);
      if (what === 'launch') return this.onLaunchButton(interaction, project);
      if (what === 'manage') return this.onManage(interaction, project);
      if (what === 'details') {
        await interaction.reply({
          content: detailsText(this.officeAgents(project), Date.now()),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      return;
    }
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
      this.log('permission', { agent: agent.name, tool: request.tool, allow });
      void this.audit(
        `разрешение ${allow ? 'дано' : 'не дано'}: **${agent.name}** — ${request.tool} (${interaction.user.username})`,
      );
      await interaction.update({
        content: `${interaction.message.content.split('\n-#')[0]}\n${allow ? '✅ разрешено' : '⛔ запрещено'} — ${interaction.user.username}`,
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
    files: Array<{ name: string; data: string }> = [],
  ): Promise<void> {
    const hook = await this.webhook(where.channel);
    const chunks = text ? (text.match(/[\s\S]{1,1900}/g) ?? [text]) : [''];
    for (const [index, chunk] of chunks.entries()) {
      const attach =
        index === chunks.length - 1 && files.length > 0
          ? {
              files: files.map((f) => ({
                attachment: Buffer.from(f.data, 'base64'),
                name: f.name.replace(/[^\p{L}\p{N}._ -]/gu, '_'),
              })),
            }
          : {};
      if (!chunk && !('files' in attach)) continue;
      const sent = await hook.send({
        ...(chunk ? { content: chunk } : {}),
        ...attach,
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
      if (text.trim()) voice.room.say(text, speakerFor(agent.name));
  }

  /** Канал или тред проекта по `work|decisions|artifacts`, id или ссылке Discord. */
  private async resolveWhere(
    project: Project,
    where: string,
  ): Promise<TextChannel | AnyThreadChannel | undefined> {
    const alias: Record<string, ChannelKind> = {
      work: 'work',
      artifacts: 'work',
      decisions: 'decisions',
      [CHANNEL_NAMES.work]: 'work',
      [CHANNEL_NAMES.decisions]: 'decisions',
    };
    const kind = alias[where.replace(`${project.id}-`, '').replace(/^#/, '')];
    const named = kind ? project.channels[kind] : undefined;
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

  // ── Офис, терминалы, тревоги, пульт ───────────────────────────────────────

  /** Канал `<проект>-office`: доска отделов; людям только читать и жать кнопки. */
  /** Офис — канал из шаблона; здесь только находим сообщение доски. */
  private async ensureOffice(project: Project): Promise<void> {
    const channel = project.office;
    if (!channel) return;
    const recent = await channel.messages.fetch({ limit: 20 });
    const board = [...recent.values()].find(
      (m) =>
        m.author.id === this.client.user?.id &&
        (m.embeds[0]?.title?.startsWith('Офис') || m.embeds[0]?.title?.startsWith('🏢')),
    );
    if (board) project.officeMessage = board;
    else delete project.officeMessage;
    // Старые служебные сообщения бота (кроме доски) убираем, чтобы в офисе была одна доска.
    for (const message of recent.values())
      if (
        message.author.id === this.client.user?.id &&
        message.id !== board?.id &&
        !message.webhookId
      )
        await message.delete().catch(() => undefined);
  }

  private scheduleOffice(project: Project, delay = 2_000): void {
    if (project.officeTimer) return;
    project.officeTimer = setTimeout(() => {
      delete project.officeTimer;
      void this.renderOfficeBoard(project).catch((error) =>
        this.log('office_error', { project: project.id, error: String(error) }),
      );
    }, delay);
  }

  /** Сервис запуска человека в проекте (на его компьютере). */
  private hostFor(
    project: Project,
    userId: string,
  ): { conn: Connection; host: HostState } | undefined {
    for (const [conn, host] of project.hosts ?? [])
      if (conn.invite.userId === userId && conn.ws.readyState === 1) return { conn, host };
    return undefined;
  }

  /** Сервис запуска, который держит сессию с этим именем. */
  private hostWith(
    project: Project,
    name: string,
  ): { conn: Connection; host: HostState } | undefined {
    for (const [conn, host] of project.hosts ?? [])
      if (conn.ws.readyState === 1 && host.sessions.some((s) => s.name === name))
        return { conn, host };
    return undefined;
  }

  private officeAgents(project: Project): OfficeAgent[] {
    const lead = this.store.lead(project.id);
    const out: OfficeAgent[] = [...project.agents.values()].map((agent) => {
      const managed = this.hostWith(project, agent.name);
      return {
        name: agent.name,
        owner: agent.ownerName,
        harness: agent.harness,
        ...(agent.role ? { role: agent.role } : {}),
        lead: agent.name === lead,
        online: live(agent),
        ...(agent.status ? { status: agent.status } : {}),
        ...(agent.statusAt ? { statusAt: agent.statusAt } : {}),
        ...(managed ? { managed: true } : {}),
        ...(agent.harness === 'openrig' ? { rigSeat: true } : {}),
      };
    });
    for (const [conn, host] of project.hosts ?? [])
      for (const session of host.sessions)
        if (!project.agents.has(session.name) && !out.some((a) => a.name === session.name))
          out.push({
            name: session.name,
            owner: conn.ownerName,
            harness: session.harness,
            ...(session.role ? { role: session.role } : {}),
            lead: session.name === lead,
            online: false,
            managed: true,
            ...(session.model ? { model: session.model } : {}),
          });
    return out;
  }

  private rigOf(project: Project): { conn: Connection; rig: OfficeRig } | undefined {
    for (const [conn, rig] of project.rigs ?? [])
      if (conn.ws.readyState === 1) return { conn, rig };
    return undefined;
  }

  private officeComponents(project: Project) {
    const rows: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> =
      [];
    const agents = this.officeAgents(project)
      .filter((a) => a.name !== 'setup-check')
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
      .slice(0, 25);
    const now = Date.now();
    if (agents.length > 0)
      rows.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`office:peek:${project.id}`)
            .setPlaceholder('Что у агента на экране…')
            .addOptions(
              agents.map((a) => ({
                label: a.name.slice(0, 100),
                value: a.name,
                description: stateText(a, now).slice(0, 100),
                emoji: STATE_ICON[effectiveState(a)],
              })),
            ),
        ),
      );
    const buttons = [
      new ButtonBuilder()
        .setCustomId(`office:launch:${project.id}`)
        .setLabel('Запустить агента')
        .setStyle(ButtonStyle.Primary),
    ];
    const rig = this.rigOf(project);
    if (rig && rig.rig.running === 0)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`rig:${project.id}:rig_up`)
          .setLabel(`Запустить команду ${rig.rig.name}`)
          .setStyle(ButtonStyle.Secondary),
      );
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`office:details:${project.id}`)
        .setLabel('Подробнее')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`office:manage:${project.id}`)
        .setLabel('Управление')
        .setStyle(ButtonStyle.Secondary),
    );
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
    return rows;
  }

  private async renderOfficeBoard(project: Project): Promise<void> {
    const office = project.office;
    if (!office) return;
    const rig = this.rigOf(project);
    const board = renderOffice(
      project.id,
      this.officeAgents(project),
      rig ? [rig.rig] : [],
      Date.now(),
    );
    const components = this.officeComponents(project);
    const key = JSON.stringify([board, components.map((c) => c.toJSON())]);
    if (key === project.officeKey && project.officeMessage) return;
    project.officeKey = key;
    const embed = new EmbedBuilder()
      .setTitle(board.title)
      .setDescription(board.description)
      .setColor(board.color)
      .setFooter({ text: 'Обновляется само. Писать агентам — в «чате».' });
    if (project.officeMessage) {
      try {
        await project.officeMessage.edit({ embeds: [embed], components });
        return;
      } catch {
        delete project.officeMessage;
      }
    }
    project.officeMessage = await office.send({ embeds: [embed], components });
  }

  /** Запрос подключению (агенту, адаптеру рига, сервису запуска) и ожидание ответа. */
  private controlConn(
    conn: Connection | undefined,
    agent: string,
    action: ControlAction,
    by: string,
    options: { target?: string; timeoutMs?: number } = {},
  ): Promise<{ ok: boolean; text: string }> {
    if (!conn || conn.ws.readyState !== 1)
      return Promise.resolve({ ok: false, text: 'агент не подключён' });
    const reqId = randomUUID().slice(0, 12);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(reqId);
        resolve({ ok: false, text: 'не ответил вовремя (обнови dis-hive на компьютере агента)' });
      }, options.timeoutMs ?? 20_000);
      this.pendingControls.set(reqId, {
        conn,
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
      });
      this.send(conn, {
        t: 'control',
        reqId,
        agent,
        action,
        by,
        ...(options.target ? { target: options.target } : {}),
      });
    });
  }

  private control(
    agent: AgentEntry,
    action: ControlAction,
    by: string,
    options: { target?: string; timeoutMs?: number } = {},
  ): Promise<{ ok: boolean; text: string }> {
    return this.controlConn(agent.conn, agent.name, action, by, options);
  }

  /** Кнопки под экраном агента и в карточке «ждёт ответа». Владельцу — управление. */
  private agentButtons(project: Project, name: string, mode: 'peek' | 'alert' = 'peek') {
    const agent = project.agents.get(name);
    const managed = this.hostWith(project, name);
    const online = Boolean(agent && live(agent));
    const controls = new Set(agent?.status?.controls ?? []);
    const state = agent?.status?.state;
    const id = (action: string) => `ctl:${project.id}:${name}:${action}`;
    const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
    const dialog = online && state === 'waiting' ? agent?.status?.dialog : undefined;
    if (dialog && dialog.options.length > 0 && controls.has('keys'))
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          dialog.options.slice(0, 5).map((o, i) =>
            new ButtonBuilder()
              .setCustomId(id(`key:${o.key}`))
              .setLabel(`${o.key}. ${o.label}`.slice(0, 80))
              .setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
          ),
        ),
      );
    const buttons: ButtonBuilder[] = [];
    if (mode === 'alert')
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('peek'))
          .setLabel('Показать экран')
          .setStyle(ButtonStyle.Secondary),
      );
    else
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('peek'))
          .setLabel('Обновить')
          .setStyle(ButtonStyle.Secondary),
      );
    if (online && controls.has('keys')) {
      if (state === 'waiting' && !(dialog && dialog.options.length > 0))
        buttons.push(
          new ButtonBuilder()
            .setCustomId(id('enter'))
            .setLabel('Подтвердить (Enter)')
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(id('escape'))
            .setLabel('Отменить (Esc)')
            .setStyle(ButtonStyle.Secondary),
        );
      else if (state === 'working' || state === 'compacting')
        buttons.push(
          new ButtonBuilder()
            .setCustomId(id('escape'))
            .setLabel('Прервать (Esc)')
            .setStyle(ButtonStyle.Secondary),
        );
    }
    if (managed && !online)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('start'))
          .setLabel('Включить')
          .setStyle(ButtonStyle.Primary),
      );
    if (managed || controls.has('restart') || (mode === 'alert' && state === 'error'))
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('restart'))
          .setLabel('Перезапустить')
          .setStyle(ButtonStyle.Secondary),
      );
    if (mode === 'peek' && managed && online)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('shutdown'))
          .setLabel('Выключить')
          .setStyle(ButtonStyle.Danger),
      );
    if (mode === 'peek' && managed && !online)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('forget'))
          .setLabel('Убрать из офиса')
          .setStyle(ButtonStyle.Danger),
      );
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5)));
    return rows;
  }

  private async showPeek(
    interaction: ChatInputCommandInteraction | MessageComponentInteraction,
    project: Project,
    name: string,
    update = false,
  ): Promise<void> {
    const member = interaction.member as GuildMember | null;
    const agent = project.agents.get(name);
    const managed = this.hostWith(project, name);
    if (!agent && !managed) {
      await interaction.reply({
        content: `Агента ${name} нет в проекте ${project.id}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!(await this.isOperator(member, project.id))) {
      await interaction.reply({
        content: 'Смотреть экраны агентов могут участники проекта.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (update && interaction.isMessageComponent()) await interaction.deferUpdate();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const ownerId = agent?.ownerId ?? managed?.conn.invite.userId;
    const office = this.officeAgents(project).find((a) => a.name === name);
    const head = office
      ? `${STATE_ICON[effectiveState(office)]} **${name}** — ${stateText(office, Date.now())}`
      : `**${name}**`;
    let body: string;
    if (agent?.conn) {
      const result = await this.control(agent, 'peek', interaction.user.username);
      const screen = result.text.replace(/```/g, "'''").slice(-1700) || '(пусто)';
      body = `\`\`\`\n${screen}\n\`\`\`\n-# Экран агента прямо сейчас.`;
    } else
      body = managed
        ? 'Сессия выключена. **Включить** — продолжит тот же разговор; **Убрать из офиса** — забыть её.'
        : 'Агент не подключён: его сессию запускали вручную в терминале, включить её отсюда нельзя.';
    await interaction.editReply({
      content: `${head}\n${body}`.slice(0, 1990),
      components: interaction.user.id === ownerId ? this.agentButtons(project, name) : [],
      allowedMentions: { parse: [] },
    });
  }

  private static readonly CONFIRM: Record<string, { ask: string; yes: string }> = {
    restart: {
      ask: 'Перезапустить **{name}**? Текущее действие прервётся, разговор сохранится — агент продолжит с того же места.',
      yes: 'Да, перезапустить',
    },
    shutdown: {
      ask: 'Выключить **{name}**? Сессия завершится. Агент останется в офисе выключенным — включишь кнопкой, разговор сохранится.',
      yes: 'Да, выключить',
    },
    forget: {
      ask: 'Убрать **{name}** из офиса? Сессия и запись о ней будут удалены; файлы проекта не трогаются.',
      yes: 'Да, убрать',
    },
  };

  /** Кнопки `ctl:<проект>:<агент>:<действие>[:<аргумент>]` — под экраном и в карточках. */
  private async onAgentControl(interaction: ButtonInteraction): Promise<void> {
    const [, projectId = '', name = '', action = '', arg = ''] = interaction.customId.split(':');
    const project = this.projects.get(projectId);
    const agent = project?.agents.get(name);
    const managed = project ? this.hostWith(project, name) : undefined;
    if (!project || (!agent && !managed)) {
      await interaction.reply({ content: 'Этого агента уже нет.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (action === 'peek') {
      await this.showPeek(
        interaction,
        project,
        name,
        interaction.message.flags.has(MessageFlags.Ephemeral),
      );
      return;
    }
    const ownerId = agent?.ownerId ?? managed?.conn.invite.userId;
    if (interaction.user.id !== ownerId) {
      await interaction.reply({
        content: `Управляет агентом его владелец (${agent?.ownerName ?? managed?.conn.ownerName}).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const by = interaction.user.username;
    const confirm = Hub.CONFIRM[action];
    if (confirm && arg !== 'yes') {
      await interaction.reply({
        content: confirm.ask.replace('{name}', name),
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`ctl:${projectId}:${name}:${action}:yes`)
              .setLabel(confirm.yes)
              .setStyle(action === 'restart' ? ButtonStyle.Primary : ButtonStyle.Danger),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const fromAlert = !interaction.message.flags.has(MessageFlags.Ephemeral);
    const done = async (text: string) => {
      if (fromAlert && agent?.alert?.id === interaction.message.id) {
        delete agent.alert;
        await interaction.update({
          content: `~~${interaction.message.content.split('\n')[0]}~~\n${text}`.slice(0, 1990),
          components: [],
          allowedMentions: { parse: [] },
        });
      } else if (interaction.deferred || interaction.replied) await interaction.editReply(text);
      else await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
    };
    if (action === 'stop' && agent) {
      this.stopAgent(agent, by, 'session');
      void this.audit(`прервать: **${name}** (${by})`);
      await done(`${name}: попросил прервать работу.`);
      return;
    }
    if (action === 'key' && !agent?.conn && managed) {
      const result = await this.controlConn(managed.conn, name, 'key', by, { target: arg });
      const label =
        managed.host.sessions
          .find((s) => s.name === name)
          ?.dialog?.options.find((o) => o.key === arg)?.label ?? arg;
      void this.audit(`ответ при запуске **${name}**: ${label} (${by})`);
      if (!result.ok) {
        await interaction.reply({
          content: `Не вышло: ${result.text}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      this.hostAlerts.delete(`${project.id}/${name}`);
      await interaction.update({
        content: `~~${interaction.message.content.split('\n')[0]}~~\n✅ ${label} — ${by}`.slice(
          0,
          1990,
        ),
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    if ((action === 'enter' || action === 'escape' || action === 'key') && agent) {
      const result = await this.control(agent, action, by, action === 'key' ? { target: arg } : {});
      const label =
        action === 'key'
          ? (agent.status?.dialog?.options.find((o) => o.key === arg)?.label ?? arg)
          : action === 'enter'
            ? 'подтверждено'
            : 'отменено';
      void this.audit(`ответ в терминал **${name}**: ${label} (${by})`);
      await done(result.ok ? `✅ ${label} — ${by}` : `Не вышло: ${result.text}`);
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (managed && ['start', 'restart', 'shutdown', 'forget'].includes(action)) {
      const result =
        action === 'start'
          ? await this.controlConn(managed.conn, name, 'launch', by, {
              target: JSON.stringify({ name, harness: 'claude' }),
              timeoutMs: 60_000,
            })
          : await this.controlConn(managed.conn, name, action as ControlAction, by, {
              target: name,
              timeoutMs: 60_000,
            });
      void this.audit(`${action} **${name}** (${by}): ${result.ok ? 'ок' : result.text}`);
      await interaction.editReply(result.ok ? `${result.text}.` : `Не вышло: ${result.text}`);
      this.scheduleOffice(project, 1000);
      return;
    }
    if (action === 'restart' && agent) {
      // Отдел без сервиса запуска: живой перезапускается сам, упавшего поднимает сессия владельца.
      const helper = agent.conn
        ? agent
        : [...project.agents.values()].find(
            (a) => a.conn && a.ownerId === agent.ownerId && a.status?.controls.includes('restart'),
          );
      if (!helper) {
        await interaction.editReply(
          'Перезапустить отсюда нельзя: эту сессию запускали вручную в терминале. Запускай агентов кнопкой «Запустить агента» — тогда ими можно управлять из Discord.',
        );
        return;
      }
      const result = await this.control(helper, 'restart', by, { target: name, timeoutMs: 90_000 });
      void this.audit(`перезапуск **${name}** (${by}): ${result.ok ? 'ок' : result.text}`);
      await interaction.editReply(
        result.ok ? `${result.text || 'перезапускаю'}.` : `Не вышло: ${result.text}`,
      );
      return;
    }
    await interaction.editReply('Это действие сейчас недоступно.');
  }

  /** «Запустить агента»: выбор, кого запускать (новый или выключенный). */
  private async onLaunchButton(interaction: ButtonInteraction, project: Project): Promise<void> {
    if (!(await this.isOperator(interaction.member as GuildMember | null, project.id))) {
      await interaction.reply({
        content: 'Запускать агентов могут участники проекта.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const host = this.hostFor(project, interaction.user.id);
    if (!host) {
      await interaction.reply({
        content: [
          'Агенты запускаются на твоём компьютере, а там сейчас не работает сервис dis-hive.',
          'Включи его один раз командой `dis-hive up` — дальше он стартует сам при входе в систему.',
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!host.host.info.canLaunch) {
      await interaction.reply({
        content: `На твоём компьютере запуск недоступен: ${host.host.info.why ?? 'нет tmux'}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const stopped = host.host.sessions.filter((s) => !s.running).slice(0, 10);
    const options = [
      { label: 'Claude Opus', value: 'claude:opus', description: 'Главный агент и сложные задачи' },
      {
        label: 'Claude Sonnet',
        value: 'claude:sonnet',
        description: 'Обычная работа — оптимально',
      },
      {
        label: 'Claude Haiku',
        value: 'claude:haiku',
        description: 'Быстрые простые задачи, дёшево',
      },
      { label: 'Codex (ChatGPT)', value: 'codex:', description: 'Агент на подписке ChatGPT' },
      ...stopped.map((s) => ({
        label: `Включить снова: ${s.name}`.slice(0, 100),
        value: `again:${s.name}`,
        description: 'Продолжит тот же разговор',
      })),
    ];
    await interaction.reply({
      content: 'Кого запустить? Агент начнёт работу в папке проекта на твоём компьютере.',
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`launchpick:${project.id}`)
            .setPlaceholder('Выбери агента…')
            .addOptions(options),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  private async onLaunchPick(
    interaction: StringSelectMenuInteraction,
    project: Project,
  ): Promise<void> {
    const value = interaction.values[0] ?? '';
    const host = this.hostFor(project, interaction.user.id);
    if (!host) {
      await interaction.update({
        content: 'Сервис dis-hive на твоём компьютере отключился.',
        components: [],
      });
      return;
    }
    if (value.startsWith('again:')) {
      const name = value.slice('again:'.length);
      await interaction.update({ content: `Включаю **${name}**…`, components: [] });
      const result = await this.controlConn(host.conn, name, 'launch', interaction.user.username, {
        target: JSON.stringify({ name, harness: 'claude' }),
        timeoutMs: 60_000,
      });
      void this.audit(
        `включить **${name}** (${interaction.user.username}): ${result.ok ? 'ок' : result.text}`,
      );
      await interaction.editReply({
        content: result.ok
          ? `${result.text}. Через полминуты он появится в офисе.`
          : `Не вышло: ${result.text}`,
      });
      this.scheduleOffice(project, 1000);
      return;
    }
    const [harness = 'claude', model = ''] = value.split(':');
    const lead = this.store.lead(project.id);
    const names = new Set([...project.agents.keys(), ...host.host.sessions.map((s) => s.name)]);
    let suggestion = lead ? (harness === 'codex' ? 'codex' : 'helper') : 'lead';
    for (let n = 2; names.has(suggestion); n += 1)
      suggestion = `${suggestion.replace(/-\d+$/, '')}-${n}`;
    const modal = new ModalBuilder()
      .setCustomId(`launchform:${project.id}:${harness}:${model}`)
      .setTitle('Запуск агента')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('name')
            .setLabel('Имя (латиница, так его зовут в чате)')
            .setStyle(TextInputStyle.Short)
            .setMinLength(2)
            .setMaxLength(40)
            .setValue(suggestion)
            .setRequired(true),
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('cwd')
            .setLabel('Папка проекта на твоём компьютере')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(500)
            .setPlaceholder('/Users/me/projects/game')
            .setValue(host.host.info.cwd ?? '')
            .setRequired(!host.host.info.cwd),
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId('task')
            .setLabel('Что сделать (можно пусто — напишешь в чате)')
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(2000)
            .setRequired(false),
        ),
      );
    await interaction.showModal(modal);
  }

  private async onModal(interaction: ModalSubmitInteraction): Promise<void> {
    const [kind, projectId = '', harness = 'claude', model = ''] = interaction.customId.split(':');
    if (kind !== 'launchform') return;
    const project = this.projects.get(projectId);
    const host = project ? this.hostFor(project, interaction.user.id) : undefined;
    if (!project || !host) {
      await interaction.reply({
        content: 'Сервис dis-hive на твоём компьютере отключился.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const name = interaction.fields.getTextInputValue('name').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(name)) {
      await interaction.reply({
        content: `Имя «${name}» не подходит: латиница, цифры, точка, дефис, подчёркивание; 2–40 символов.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (project.agents.get(name)?.conn) {
      await interaction.reply({
        content: `**${name}** уже работает.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const isLead = !this.store.lead(project.id);
    const request: LaunchRequest = {
      name,
      harness: harness === 'codex' ? 'codex' : 'claude',
      ...(model ? { model } : {}),
      lead: isLead,
      ...(interaction.fields.getTextInputValue('cwd').trim()
        ? { cwd: interaction.fields.getTextInputValue('cwd').trim() }
        : {}),
      ...(interaction.fields.getTextInputValue('task').trim()
        ? { task: interaction.fields.getTextInputValue('task').trim() }
        : {}),
    };
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await this.controlConn(host.conn, name, 'launch', interaction.user.username, {
      target: JSON.stringify(request),
      timeoutMs: 60_000,
    });
    if (result.ok && isLead) this.store.setLead(project.id, name);
    void this.audit(
      `запуск **${name}** (${harness}${model ? ` ${model}` : ''}, ${interaction.user.username}): ${result.ok ? 'ок' : result.text}`,
    );
    await interaction.editReply(
      result.ok
        ? [
            `Запускаю **${name}**: ${result.text}.`,
            'Через полминуты он появится в офисе и поздоровается в чате.',
            isLead
              ? 'Он главный: сообщения в чате без адресата уходят ему.'
              : `Писать ему — в чате, упомянув **${name}**.`,
            `Если он о чём-то спросит (например, доверять ли папке) — карточка придёт в ${project.channels.decisions ? `<#${project.channels.decisions.id}>` : '«решения»'}.`,
          ].join('\n')
        : `Не вышло: ${result.text}`,
    );
    this.scheduleOffice(project, 1000);
  }

  /** «Управление»: действия, которые что-то останавливают, — с объяснением. */
  private async onManage(interaction: ButtonInteraction, project: Project): Promise<void> {
    const lines = [
      '**Прервать работу моих агентов** — все твои агенты в проекте бросят текущее дело и коротко отчитаются в чате. Сессии не выключаются.',
    ];
    const buttons = [
      new ButtonBuilder()
        .setCustomId(`office:stopall:${project.id}`)
        .setLabel('Прервать работу моих агентов')
        .setStyle(ButtonStyle.Secondary),
    ];
    const rig = this.rigOf(project);
    if (rig) {
      const running = rig.rig.running > 0;
      if (running) {
        lines.push(
          `**Перезапустить команду ${rig.rig.name}** — все места OpenRig перезапустятся и продолжат свои разговоры.`,
          `**Выключить команду ${rig.rig.name}** — все места OpenRig завершат работу; разговоры сохранятся до следующего запуска.`,
        );
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_restart`)
            .setLabel(`Перезапустить команду ${rig.rig.name}`)
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_down`)
            .setLabel(`Выключить команду ${rig.rig.name}`)
            .setStyle(ButtonStyle.Danger),
        );
      } else {
        lines.push(`**Запустить команду ${rig.rig.name}** — поднимет все места OpenRig.`);
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_up`)
            .setLabel(`Запустить команду ${rig.rig.name}`)
            .setStyle(ButtonStyle.Primary),
        );
      }
    }
    lines.push(
      '',
      'Отдельного агента включают, перезапускают и выключают из его экрана: меню «Что у агента на экране» на доске.',
    );
    await interaction.reply({
      content: lines.join('\n'),
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)],
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Кнопки команды OpenRig: `rig:<проект>:rig_up|rig_down|rig_restart[:yes]`. */
  private async onRigButton(interaction: ButtonInteraction): Promise<void> {
    const [, projectId = '', action = '', confirmed] = interaction.customId.split(':');
    const project = this.projects.get(projectId);
    const rig = project ? this.rigOf(project) : undefined;
    if (!project || !rig) {
      await interaction.reply({
        content: 'Связи с OpenRig сейчас нет (сервис dis-hive для команды не запущен).',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (interaction.user.id !== rig.conn.invite.userId) {
      await interaction.reply({
        content: `Командой управляет её владелец (${rig.conn.ownerName}).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (action !== 'rig_up' && confirmed !== 'yes') {
      const busy = [...project.agents.values()].filter(
        (a) => a.conn === rig.conn && a.status?.state === 'working',
      );
      await interaction.reply({
        content: `${action === 'rig_down' ? 'Выключить' : 'Перезапустить'} команду **${rig.rig.name}**?${busy.length ? ` Сейчас работают: ${busy.map((a) => a.name).join(', ')} — начатое действие прервётся.` : ''} Разговоры мест сохранятся.`,
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`rig:${projectId}:${action}:yes`)
              .setLabel(action === 'rig_down' ? 'Да, выключить' : 'Да, перезапустить')
              .setStyle(ButtonStyle.Danger),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const first = [...rig.conn.agents]
      .map((n) => project.agents.get(n))
      .find((a) => a?.conn === rig.conn);
    if (!first) {
      await interaction.reply({ content: 'В команде нет мест.', flags: MessageFlags.Ephemeral });
      return;
    }
    const verb =
      { rig_up: 'Запускаю', rig_down: 'Выключаю', rig_restart: 'Перезапускаю' }[action] ?? action;
    await interaction.reply({
      content: `${verb} команду **${rig.rig.name}**… это займёт до пары минут.`,
      flags: MessageFlags.Ephemeral,
    });
    const result = await this.control(first, action as ControlAction, interaction.user.username, {
      timeoutMs: 10 * 60_000,
    });
    void this.audit(
      `команда ${rig.rig.name}: ${action} (${interaction.user.username}) — ${result.ok ? 'ок' : 'ошибка'}`,
    );
    const out = result.text.replace(/```/g, "'''").slice(-1200);
    await interaction.editReply({
      content: (result.ok
        ? `Готово: команда **${rig.rig.name}** ${{ rig_up: 'запущена', rig_down: 'выключена', rig_restart: 'перезапущена' }[action] ?? ''}.`
        : `Не вышло.${out ? `\n\`\`\`\n${out}\n\`\`\`` : ''}`
      ).slice(0, 1990),
    });
    this.scheduleOffice(project, 0);
  }

  private async onSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    const [kind, action, projectId = ''] = interaction.customId.split(':');
    if (kind === 'launchpick') {
      const project = this.projects.get(action ?? '');
      if (project) await this.onLaunchPick(interaction, project);
      return;
    }
    if (kind !== 'office' || action !== 'peek') return;
    const project = this.projects.get(projectId);
    if (!project) return;
    await this.showPeek(interaction, project, interaction.values[0] ?? '');
  }

  private async stopMine(interaction: ButtonInteraction, projectId: string): Promise<void> {
    const project = this.projects.get(projectId);
    const member = interaction.member as GuildMember | null;
    if (!project || !(await this.isOperator(member, projectId))) {
      await interaction.reply({
        content: 'Это могут участники проекта.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const targets = [...project.agents.values()].filter(
      (a) => live(a) && a.ownerId === interaction.user.id,
    );
    for (const agent of targets) this.stopAgent(agent, interaction.user.username, 'project');
    void this.audit(
      `прервать всех своих (${interaction.user.username}, ${projectId}): ${targets.map((a) => a.name).join(', ') || '—'}`,
    );
    await interaction.reply({
      content: targets.length
        ? `Попросил прервать работу: ${targets.map((a) => a.name).join(', ')}.`
        : 'Твоих агентов сейчас нет в сети.',
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Карточка в «решениях»: агент ждёт ответа в терминале или упал. Снимается сама. */
  private async raiseAlert(
    project: Project,
    agent: AgentEntry,
    kind: 'waiting' | 'error' | 'resolved',
  ): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return;
    if (kind === 'resolved') {
      const alert = agent.alert;
      if (!alert) return;
      delete agent.alert;
      const message = await channel.messages.fetch(alert.id).catch(() => null);
      if (message)
        await message.edit({
          content: `~~${message.content.split('\n')[0]}~~\n✅ продолжил работу`,
          components: [],
          allowedMentions: { parse: [] },
        });
      return;
    }
    if (agent.alert && Date.now() - agent.alert.at < 60_000) return;
    const dialog = agent.status?.dialog;
    const quote = dialog?.question
      ? `\n${dialog.question
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n')}`
      : agent.status?.reason
        ? `\n> ${agent.status.reason}`
        : '';
    const head =
      kind === 'waiting'
        ? `🟡 **${agent.name}** ждёт твоего ответа в терминале (<@${agent.ownerId}>)`
        : `🔴 **${agent.name}** упал (<@${agent.ownerId}>)`;
    const sent = await channel.send({
      content: `${head}${quote}`.slice(0, 1900),
      components: this.agentButtons(project, agent.name, 'alert'),
      allowedMentions: { users: [agent.ownerId] },
    });
    agent.alert = { id: sent.id, at: Date.now() };
    void this.audit(
      `${kind === 'waiting' ? 'ждёт ответа' : 'упал'}: **${agent.name}** (${project.id})`,
    );
  }

  /** Карточки вопросов сессий, которые ещё не подключились (доверие папке и т.п.). */
  private readonly hostAlerts = new Map<string, { id: string; question: string }>();

  private async hostDialogs(
    project: Project,
    conn: Connection,
    sessions: ManagedSessionInfo[],
  ): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return;
    for (const session of sessions) {
      const key = `${project.id}/${session.name}`;
      const alert = this.hostAlerts.get(key);
      const dialog = project.agents.get(session.name)?.conn ? undefined : session.dialog;
      if (alert && (!dialog || dialog.question !== alert.question)) {
        this.hostAlerts.delete(key);
        const message = await channel.messages.fetch(alert.id).catch(() => null);
        if (message?.components.length)
          await message.edit({
            content: `~~${message.content.split('\n')[0]}~~\n✅ ответ дан`,
            components: [],
            allowedMentions: { parse: [] },
          });
      }
      if (!dialog || this.hostAlerts.has(key)) continue;
      const quote = dialog.question
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
      const buttons = dialog.options.slice(0, 5).map((o, i) =>
        new ButtonBuilder()
          .setCustomId(`ctl:${project.id}:${session.name}:key:${o.key}`)
          .setLabel(o.label.slice(0, 80))
          .setStyle(i === 0 ? ButtonStyle.Secondary : ButtonStyle.Primary),
      );
      const sent = await channel.send({
        content:
          `🟡 **${session.name}** запускается и спрашивает (<@${conn.invite.userId}>)\n${quote}`.slice(
            0,
            1900,
          ),
        components: buttons.length
          ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)]
          : [],
        allowedMentions: { users: [conn.invite.userId] },
      });
      this.hostAlerts.set(key, { id: sent.id, question: dialog.question });
    }
  }

  /** Роль hive-member у всех с действующим приглашением (видят «лимиты»), у остальных — снять. */
  private async syncHiveMembers(): Promise<void> {
    const guild = this.guild;
    if (!guild) return;
    await guild.roles.fetch();
    const role = guild.roles.cache.find((r) => r.name === 'hive-member');
    if (!role) return;
    const invited = new Set(
      this.store
        .allInvites()
        .filter((i) => !i.revokedAt)
        .map((i) => i.userId),
    );
    const members = await guild.members.fetch();
    for (const member of members.values()) {
      if (member.user.bot) continue;
      const has = member.roles.cache.has(role.id);
      if (invited.has(member.id) && !has)
        await member.roles.add(role, 'dis-hive: участник улья (канал «лимиты»)');
      else if (!invited.has(member.id) && has)
        await member.roles.remove(role, 'dis-hive: приглашений больше нет');
    }
  }

  private scheduleLimits(delay = 3_000): void {
    if (this.limits.timer) return;
    this.limits.timer = setTimeout(() => {
      delete this.limits.timer;
      void this.renderLimitsPanel().catch((error) =>
        this.log('limits_error', { error: String(error) }),
      );
    }, delay);
  }

  /** Показывает ли человек свои лимиты: решил сам, иначе — только владелец сервера. */
  private sharesUsage(userId: string): boolean {
    return this.store.shareUsage(userId) ?? userId === this.guild?.ownerId;
  }

  private async renderLimitsPanel(): Promise<void> {
    const channel = this.limits.channel;
    if (!channel) return;
    const entries = [...this.limits.byUser.entries()];
    const shown = entries.filter(([id]) => this.sharesUsage(id)).map(([, p]) => p);
    const content = renderLimits(
      shown,
      entries.length - shown.length,
      Math.floor(Date.now() / 1000),
    );
    const components = [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId('limits:show')
          .setLabel('Показывать мои')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId('limits:hide')
          .setLabel('Скрыть мои')
          .setStyle(ButtonStyle.Secondary),
      ),
    ];
    if (content === this.limits.key && this.limits.message) return;
    this.limits.key = content;
    if (this.limits.message) {
      try {
        await this.limits.message.edit({ content, components, allowedMentions: { parse: [] } });
        return;
      } catch {
        delete this.limits.message;
      }
    }
    this.limits.message = await channel.send({
      content,
      components,
      allowedMentions: { parse: [] },
    });
  }

  private async audit(text: string): Promise<void> {
    await this.journal
      ?.send({ content: `${text}`.slice(0, 1900), allowedMentions: { parse: [] } })
      .catch(() => undefined);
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
      conn.project.rigs?.delete(conn);
      conn.project.hosts?.delete(conn);
      this.forgetLater(conn.project, [...conn.agents]);
      this.scheduleOffice(conn.project);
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
    // Подпись агентов — ник в Discord, а не имя токена («owner» у выданных из CLI).
    const member = await this.guild?.members.fetch(invite.userId).catch(() => null);
    const ownerName = member?.displayName ?? invite.userName;
    const conn: Connection = { ws, invite, project, agents: new Set(), alive: true, ownerName };
    if (hello.host) (project.hosts ??= new Map()).set(conn, { info: hello.host, sessions: [] });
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
        ownerName,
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
    this.scheduleOffice(project);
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
        const channel =
          project.channels[msg.channel === 'decisions' ? 'decisions' : 'work'] ??
          project.channels.work;
        if (!channel) throw new Error('нет канала проекта');
        let threadId: string | undefined;
        if (!msg.channel) {
          threadId = msg.replyTo
            ? (this.threadOfMessage(msg.replyTo) ?? agent.lastThreadId)
            : agent.lastThreadId;
        }
        await this.postAs(
          agent,
          msg.text,
          threadId ? { channel, threadId } : { channel },
          msg.files,
        );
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
          content: `❔ **${agent.name}** спрашивает (<@${agent.ownerId}>):\n${msg.question}`,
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
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`perm:${key}:deny`)
            .setLabel('Запретить')
            .setStyle(ButtonStyle.Secondary),
        );
        const preview = msg.preview
          ? `\n\`\`\`\n${msg.preview.replace(/```/g, "'''").slice(0, 1200)}\n\`\`\``
          : '';
        await channel.send({
          content:
            `🟡 **${agent.name}** просит разрешения (<@${agent.ownerId}>): ${msg.description || msg.tool}${preview}\n-# Запретишь — агент не выполнит это действие и спросит, как быть дальше.`.slice(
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
                error: `не нашёл «${msg.where}» в проекте ${project.id} (чат|решения, id треда или ссылка)`,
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
      case 'status': {
        for (const status of msg.agents) {
          const agent = project.agents.get(status.agent);
          if (!agent || agent.conn !== conn) continue;
          const before = agent.status?.state;
          const beforeQuestion = agent.status?.dialog?.question;
          const wasLive = live(agent);
          agent.status = status;
          agent.statusAt = Date.now();
          // Место рига включилось — отдать то, что ждало в очереди.
          if (!wasLive && live(agent))
            for (const queued of agent.queue.splice(0))
              this.send(conn, { t: 'deliver', agent: agent.name, msg: queued });
          let alert = alertFor(before, status.state);
          // Ответил на один вопрос — следом другой: старую карточку закрыть, новую показать.
          if (
            !alert &&
            status.state === 'waiting' &&
            status.dialog?.question &&
            status.dialog.question !== beforeQuestion
          ) {
            await this.raiseAlert(project, agent, 'resolved').catch(() => undefined);
            alert = 'waiting';
          }
          if (alert)
            void this.raiseAlert(project, agent, alert).catch((error) =>
              this.log('alert_error', { error: String(error) }),
            );
        }
        if (msg.rig)
          (project.rigs ??= new Map()).set(conn, {
            ...msg.rig,
            owner:
              [...conn.agents].map((n) => project.agents.get(n)?.ownerName).find(Boolean) ??
              conn.invite.userName,
          });
        this.scheduleOffice(project);
        return;
      }
      case 'usage': {
        // Лимиты шлёт сервис запуска (Claude и Codex) и плагин в Codex (Windows — без сервиса):
        // сливаем по провайдеру, свежие цифры побеждают.
        const prev = this.limits.byUser.get(conn.invite.userId)?.accounts ?? [];
        const merged = new Map(prev.map((a) => [a.provider, a]));
        for (const account of msg.accounts) {
          const old = merged.get(account.provider);
          if (!old || Date.parse(account.at) >= Date.parse(old.at))
            merged.set(account.provider, account);
        }
        this.limits.byUser.set(conn.invite.userId, {
          name: conn.ownerName,
          accounts: [...merged.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
        });
        this.scheduleLimits();
        return;
      }
      case 'sessions': {
        const host = project.hosts?.get(conn);
        if (!host) throw new Error('sessions — только от сервиса запуска');
        host.sessions = msg.sessions;
        this.scheduleOffice(project);
        await this.hostDialogs(project, conn, msg.sessions).catch((error) =>
          this.log('alert_error', { error: String(error) }),
        );
        return;
      }
      case 'control_result': {
        const pending = this.pendingControls.get(msg.reqId);
        if (!pending || pending.conn !== conn) return;
        this.pendingControls.delete(msg.reqId);
        pending.resolve({ ok: msg.ok, text: msg.text });
        return;
      }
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
    if (live(agent)) {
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
      online: live(agent),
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
