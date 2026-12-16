import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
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
import { commandDefinitions } from './commands.js';
import {
  LEGACY_CHANNEL_NAMES,
  applyGuildPlan,
  fetchGuild,
  guildTemplate,
  liveChannelNames,
  obsoleteProjectRoleSuffixes,
  obsoleteServerRoles,
  ensureMentionableRole,
  expectedMatrix,
  planGuild,
  verifyMatrix,
  type ChannelKey,
  type ChannelNames,
} from 'discord';
import {
  LANGUAGE_NAME_FOR_AGENTS,
  inAllLanguages,
  knownChannelNames,
  isLanguage,
  messages,
  renderCode,
  roundPct,
  type Language,
  type Messages,
} from './i18n/index.js';
import {
  canTask,
  route,
  spokenAgent,
  type OnlineAgent,
  replyPlace,
  type PendingAnswer,
} from './routing.js';
import { Store, type Invite, type MemberRole } from './store.js';
import {
  MAX_TEAM,
  WIRE_VERSION,
  effortSchema,
  parseClientMessage,
  type AgentListing,
  type ClientMessage,
  type DeliveredMessage,
  type HistoryMessage,
  type ServerMessage,
  type ThreadListing,
} from './wire.js';
import {
  ANNOUNCER,
  TTS_MODEL_FILE,
  VoiceRoom,
  speakerFor,
  ttsLanguages,
  voiceVocabulary,
} from './voice.js';
import { renderLimits, type PersonUsage } from './limits.js';
import {
  STATE_ICON,
  detailsText,
  effectiveState,
  reasonText,
  renderOffice,
  stateText,
  type OfficeAgent,
  type OfficeRig,
} from './office.js';
import { ChannelRenamer, type RenameTarget } from './rename.js';
import { isMeeting } from './routing.js';
import {
  approveGrant,
  checkGoal,
  freePct,
  goalLines,
  grantSpent,
  grantText,
  teamBrief,
  teamNames,
  teamOf,
  type DeptGrant,
  goalSpent,
  migrateGoal,
  newGoal,
  observeCost,
  raiseBudget,
  type Goal,
  type GoalEvent,
} from './goals.js';
import { updateBoard } from './board.js';
import { GRANT_OVER_MS, deptKey, isDeptSession, sessionView } from './departments.js';
import { DeptDesk } from './dept-desk.js';
import { CARD_GRACE_MS, cardStep, cardText, type CardWanted } from './cards.js';
import { officeDue, sessionsUrgent, statusUrgent } from './pacing.js';
import { dialogKey } from './terminal.js';
import { TrafficMeter, trafficLog, type TrafficKind } from './traffic.js';
import type {
  AgentStatus,
  CloseReport,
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

type ChannelKind = 'work' | 'decisions' | 'docs';
const KINDS: ChannelKind[] = ['work', 'decisions', 'docs'];
/** Сообщение агента в чат: не длиннее, не чаще (остальное — документом). */
const CHAT_MAX = 500;
const CHAT_RATE = { count: 4, windowMs: 10 * 60_000 };

export interface Project {
  id: string;
  channels: Partial<Record<ChannelKind, TextChannel>>;
  agents: Map<string, AgentEntry>;
  voiceChannel?: VoiceBasedChannel;
  office?: TextChannel;
  officeMessage?: Message;
  officeKey?: string;
  officeTimer?: NodeJS.Timeout;
  /** Когда взведён таймер доски. */
  officeDueAt?: number;
  /** Когда доску в последний раз правили в Discord (темп обычных изменений). */
  officeEditedAt?: number;
  /** Среди запросов к взведённому таймеру были срочные. */
  officeUrgent?: boolean;
  /** Таймер сработал, пока доска рисовалась: повторить после неё (срочно или обычным темпом). */
  officeAgain?: 'calm' | 'urgent';
  /** Доска обновляется прямо сейчас: второе обновление подождёт, иначе выйдет две доски. */
  officeBusy?: boolean;
  /** Риги проекта: подключение адаптера → имя и состояние. */
  rigs?: Map<Connection, OfficeRig>;
  /** Сервисы запуска на компьютерах людей: что умеют и какие сессии держат. */
  hosts?: Map<Connection, HostState>;
}

/** Итог команды подключению: `text` — на языке сервера, `note` — пометка над экраном агента. */
export interface ControlResult {
  ok: boolean;
  text: string;
  note?: string;
  /** Итог закрытия отдела (сервис запуска). */
  closed?: CloseReport;
}

export interface HostState {
  info: HostInfo;
  /** Когда подключился (мс): сразу после подключения сверка отделов его картине не верит. */
  since: number;
  /** Сколько долларов весит 1% недельного лимита Claude владельца. */
  usdPerPct?: number;
  sessions: ManagedSessionInfo[];
}

export interface Connection {
  ws: WebSocket;
  invite: Invite;
  project: Project;
  agents: Set<string>;
  alive: boolean;
  /** Ник владельца в Discord (подпись агентов, «владелец …»). */
  ownerName: string;
}

export interface AgentEntry extends OnlineAgent {
  project: string;
  conn?: Connection;
  /** Подключения-«руки» (attach): инструменты от имени агента без доставки. */
  hands?: Set<Connection>;
  queue: DeliveredMessage[];
  status?: AgentStatus;
  statusAt?: number;
  /** Сообщение тревоги в decisions (ждёт/упал) — снимаем кнопки, когда прошло. */
  alert?: {
    id: string;
    kind: 'waiting' | 'error';
    key: string;
    goneAt?: number;
    /** Человек ответил кнопкой: сообщение уже обновлено. */
    done?: boolean;
  };
  /** Таймер закрытия карточки: вопрос пропал, ждём, не мигание ли это. */
  alertTimer?: NodeJS.Timeout;
  /** Тревоги агента идут по очереди: два статуса подряд не должны выпустить две карточки. */
  alertChain?: Promise<void>;
  /** Сессию закрыли насовсем (её больше нет у сервиса запуска): отключится — убрать. */
  retired?: boolean;
  /** Время последних сообщений в чат (лимит частоты). */
  posts?: number[];
  /** Сдал работу на приёмку: ключ карточки. */
  review?: string;
  /** Последняя реплика человека этому агенту: сюда уходит ответ без reply_to. */
  pending?: PendingAnswer;
  /** Документы, опубликованные после последней сдачи (id сообщений в «документах»). */
  docs?: string[];
}

/** Статус документа: эмодзи в заголовке и в названии треда; подпись — на языке сервера. */
type DocStatus = 'fresh' | 'review' | 'redo' | 'ok' | 'no' | 'old';
const DOC_ICON: Record<DocStatus, string> = {
  fresh: '📄',
  review: '⏳',
  redo: '🔁',
  ok: '✅',
  no: '❌',
  old: '🗄',
};
const docHeader = (title: string, status: DocStatus, m: Messages): string => {
  const label = m.docs.status[status];
  return `${DOC_ICON[status]} **${title}**${label ? ` · ${label}` : ''}`;
};

/** Ссылка на агента из Discord-объекта (сообщение вебхука, тред, вопрос). */
interface AgentRef {
  project: string;
  agent: string;
}

/** Агентам — по-английски: пишут они людям на языке сервера, он сообщается отдельно. */
const MEETING_HINT =
  '(This is a meeting: every agent of the project received this message. Answer with one short reply on behalf of your department — what is on your side; do not repeat what others say.)';

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Меню эффорта: у Codex нет max. `current` — отмеченный пункт. */
function effortMenu(
  m: Messages,
  customId: string,
  codex: boolean,
  current?: string,
  note = '',
): StringSelectMenuBuilder {
  const levels = EFFORT_LEVELS.filter((l) => !(codex && l === 'max'));
  return new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(m.effort.placeholder(current, note))
    .addOptions(
      levels.map((l) => ({
        label: l,
        value: l,
        description: m.effort.hint[l],
        ...(l === current ? { default: true } : {}),
      })),
    );
}

/** Сколько сотрудников — для агента (по-английски). */
const memberCount = (n: number) => `${n} member${n === 1 ? '' : 's'}`;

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
  /** Треды отделов, которые открываются прямо сейчас (двое пишут разом — тред один). */
  private readonly deptThreads: Record<string, Promise<string>> = {};
  /** Сообщение людей, доставленное агенту → тред, где на него отвечать. */
  private readonly messageThread = new BoundedMap<string>();
  /** Карточки приёмки: ключ → агент. */
  private readonly reviews = new BoundedMap<AgentRef & { docs?: string[] }>();
  /** Последняя версия документа: проект/агент/название → id сообщения (старой ставим 🗄). */
  private readonly docVersions = new BoundedMap<string>();
  /** Предложения супер-гранта от лида: ключ → задача на утверждение. */
  private readonly goalProposals = new BoundedMap<
    AgentRef & { title: string; summary: string; budgetPct: number }
  >();
  private readonly asks = new BoundedMap<AgentRef & { options: string[]; askId: string }>();
  private readonly permissions = new BoundedMap<AgentRef & { requestId: string; tool: string }>();
  private readonly webhooks = new Map<string, Webhook>();
  private readonly pendingControls = new Map<
    string,
    { conn: Connection; resolve: (r: ControlResult) => void }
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
  /** Сообщения бота в Discord за минуту: доска, карточки, лимиты, прочее. */
  private readonly traffic = new TrafficMeter((channel) => this.trafficKind(channel));
  private guild?: Guild;
  private readonly log: NonNullable<HubOptions['log']>;
  /** Язык сервера и его тексты: один на всех, меняет владелец (`/language`). */
  private lang: Language;
  private t: Messages;
  /** Переименование каналов под язык: отказ Discord по лимиту — ошибка и повтор по таймеру, а не ожидание. */
  private readonly renamer = new ChannelRenamer({
    targets: () => this.renameTargets(),
    reason: () => this.t.reasons.language,
    log: (event, data) => this.log(event, data),
  });
  /** Модель озвучки, которой нет: о чём уже сказали людям в этом разговоре (язык). */
  private voiceNoticed?: Language;
  private ttsSeen?: { at: number; languages: Set<string> | undefined };
  /** Отделы: закрытия, сверка, worktree (dept-desk.ts, departments.ts). */
  private readonly desk: DeptDesk;

  constructor(private readonly options: HubOptions) {
    this.store = new Store(options.stateFile);
    this.lang = this.store.initLanguage(options.projects.length > 0);
    this.t = messages(this.lang);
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
      // Переименования каналов Discord лимитирует жёстко (дважды за 10 минут на канал): при такой
      // остановке не ждём десять минут молча, а откладываем повтор (`ChannelRenamer`).
      rest: { rejectOnRateLimit: (data) => this.renamer.rejects(data) },
    });
    this.desk = new DeptDesk({
      t: () => this.t,
      store: this.store,
      client: this.client,
      projects: this.projects,
      live: (agent) => live(agent),
      hostFor: (project, userId) => this.hostFor(project, userId),
      hostWith: (project, name) => this.hostWith(project, name),
      controlConn: (conn, agent, action, by, options) =>
        this.controlConn(conn, agent, action, by, options),
      notice: (agent, text, authorId) => this.notice(agent, text, authorId),
      leadOf: (project, ownerId) => this.leadOf(project, ownerId),
      forgetAgent: (project, name, why) => this.forgetAgent(project, name, why),
      scheduleOffice: (project, delay) => this.scheduleOffice(project, delay),
      audit: (text) => this.audit(text),
      log: (event, data) => this.log(event, data),
      tidyRoles: (depts) => this.tidyRoles(depts),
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
    // Каждое отправленное, поправленное и удалённое сообщение — в счётчик, раз в минуту в лог.
    this.client.rest.on('response', (request, response) => {
      if (response.status < 300) this.traffic.record(request.method, request.path);
    });
    setInterval(() => {
      const traffic = this.traffic.drain();
      if (traffic) this.log('discord_traffic', { perMinute: trafficLog(traffic) });
    }, 60_000).unref();
    await this.client.login(this.options.token);

    this.wss = new WebSocketServer({
      port: this.options.port,
      host: '127.0.0.1',
      // Вложения агентов (до 5 файлов по 8 МБ, base64) идут тем же сокетом.
      maxPayload: 64 * 1024 * 1024,
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    setInterval(() => this.heartbeat(), 30_000).unref();
    this.desk.start();
    // Офис: «свободен N мин» стареет — перерисовка раз в минуту (без изменений не трогаем).
    setInterval(() => {
      for (const project of this.projects.values()) this.scheduleOffice(project);
    }, 60_000).unref();
    this.log('listening', { port: this.options.port });
  }

  /** К чему относится канал в счётчике сообщений (`undefined` — вебхук). */
  private trafficKind(channel: string | undefined): TrafficKind {
    if (!channel) return 'other';
    if (channel === this.limits.channel?.id) return 'limits';
    for (const project of this.projects.values()) {
      if (channel === project.office?.id) return 'board';
      if (channel === project.channels.decisions?.id) return 'cards';
    }
    return 'other';
  }

  async stop(): Promise<void> {
    this.renamer.stop();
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
    await this.tidyRoles(false).catch((error) => this.log('roles_error', { error: String(error) }));
    // Роли отделов — когда агенты успели переподключиться, затем раз в час.
    const sweep = () =>
      void this.tidyRoles(true).catch((error) => this.log('roles_error', { error: String(error) }));
    setTimeout(sweep, 10 * 60_000).unref();
    setInterval(sweep, 60 * 60_000).unref();
    for (const project of [...this.projects.values()]) {
      await this.loadChannels(project);
      if (!project.channels.work) {
        this.log('project_missing', {
          project: project.id,
          hint: `no "${this.t.channels.work}" channel in category ${project.id}: /setup project:${project.id}`,
        });
        this.projects.delete(project.id);
      }
    }
    // Права каналов — по шаблону (идемпотентно: меняется только то, что разошлось). Имена берём
    // те, что на сервере сейчас: смена языка могла остановиться на полпути, дублей быть не должно.
    if (this.client.user && this.projects.size > 0) {
      const existing = this.serverChannels(await guild.channels.fetch());
      await applyGuildPlan(this.client.rest, {
        guildId: guild.id,
        botUserId: this.client.user.id,
        plan: planGuild(
          guildTemplate(this.t.channels),
          [...this.projects.values()].map((project) => ({
            id: project.id,
            names: this.liveNames(project),
          })),
          existing,
        ),
      })
        .then((result) => {
          if (result.actions.length > 0) this.log('layout_applied', { actions: result.actions });
        })
        .catch((error) => this.log('layout_error', { error: String(error) }));
    }
    await this.syncHiveMembers().catch((error) =>
      this.log('members_error', { error: String(error) }),
    );
    const found = this.serverChannels(await guild.channels.fetch());
    this.journal = found.journalChannel;
    if (found.limitsChannel) {
      this.limits.channel = found.limitsChannel;
      this.limits.message = await this.findLimitsBoard(this.limits.channel);
      this.scheduleLimits(0);
    }
    for (const project of this.projects.values()) {
      await this.loadChannels(project);
      await this.ensureOffice(project).catch((error) =>
        this.log('office_error', { project: project.id, error: String(error) }),
      );
      this.scheduleOffice(project, 0);
    }
    await guild.commands.set(commandDefinitions(this.t));
    // Язык сменили, а переименование каналов не дошло до конца (лимит Discord, перезапуск): продолжаем.
    await this.renamer.sync().catch((error) => this.log('rename_error', { error: String(error) }));
    this.log('ready', {
      bot: this.client.user?.tag,
      guild: guild.name,
      projects: [...this.projects.keys()],
      language: this.lang,
    });
  }

  /** Имя канала проекта (или сервера) — на любом языке сервера или прежнее (`<id>-work`, `audit`). */
  private isChannelName(name: string, key: ChannelKey, projectId = ''): boolean {
    return (
      inAllLanguages((m) => m.channels[key]).includes(name) ||
      name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', projectId)
    );
  }

  /** Общие каналы сервера (журнал, лимиты), как они называются сейчас, — и сами каналы. */
  private serverChannels(all: Awaited<ReturnType<Guild['channels']['fetch']>>): Partial<
    Record<'journal' | 'limits', string>
  > & {
    journalChannel?: TextChannel;
    limitsChannel?: TextChannel;
  } {
    const text = (key: 'journal' | 'limits') =>
      all.find(
        (c) => c?.type === ChannelType.GuildText && !c.parentId && this.isChannelName(c.name, key),
      ) as TextChannel | undefined;
    const journal = text('journal');
    const limits = text('limits');
    return {
      ...(journal ? { journal: journal.name, journalChannel: journal } : {}),
      ...(limits ? { limits: limits.name, limitsChannel: limits } : {}),
    };
  }

  /** Имена каналов проекта на сервере сейчас: после смены языка часть ещё на прежнем языке. */
  private liveNames(project: Project): Partial<ChannelNames> {
    const live: Array<[ChannelKey, { name: string } | undefined]> = [
      ['work', project.channels.work],
      ['office', project.office],
      ['decisions', project.channels.decisions],
      ['docs', project.channels.docs],
      ['voice', project.voiceChannel],
    ];
    return Object.fromEntries(
      live.flatMap(([key, channel]) => (channel ? [[key, channel.name]] : [])),
    );
  }

  /**
   * Каналы проекта — в категории с его id: «чат», «офис», «решения», «голос» (или chat, office …
   * на английском). Узнаём имена обоих языков и прежние (`<id>-work` …): язык могли сменить на
   * полпути, а переезд — не пройти (нет прав).
   */
  private async loadChannels(project: Project): Promise<void> {
    const all = await this.guild?.channels.fetch();
    const category = all?.find(
      (c) => c?.type === ChannelType.GuildCategory && c.name === project.id,
    );
    const find = (type: ChannelType, key: ChannelKey) =>
      all?.find(
        (c) =>
          c?.type === type &&
          ((category &&
            c.parentId === category.id &&
            inAllLanguages((m) => m.channels[key]).includes(c.name)) ||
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
   * «чат|офис|решения|голос» (на языке сервера) в категории проекта, `audit` → «журнал». Пустые
   * `<id>-artifacts` и панели бота `control`/`usage` удаляются; если в них писали люди или агенты — остаются.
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
    const names = this.t.channels;
    for (const id of this.projects.keys()) {
      for (const key of ['work', 'office', 'decisions', 'voice'] as const) {
        const legacy = all.find((c) => c?.name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', id));
        if (!legacy) continue;
        const from = legacy.name;
        await legacy.setName(names[key], this.t.reasons.layout);
        this.log('channel_renamed', { from, to: names[key], project: id });
      }
      const artifacts = all.find((c) => c?.name === `${id}-artifacts`);
      if (artifacts?.type === ChannelType.GuildText && (await onlyBot(artifacts as TextChannel))) {
        await artifacts.delete(this.t.reasons.artifacts);
        this.log('channel_removed', { name: artifacts.name });
      }
    }
    const audit = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'audit');
    if (audit) await audit.setName(names.journal, this.t.reasons.layout);
    const usage = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'usage');
    if (usage) await usage.setName(names.limits, this.t.reasons.limits);
    for (const name of ['control']) {
      const panel = all.find((c) => c?.type === ChannelType.GuildText && c.name === name);
      if (panel && (await onlyBot(panel as TextChannel))) {
        await panel.delete(this.t.reasons.panel);
        this.log('channel_removed', { name });
      }
    }
  }

  /** Что нужно переименовать, чтобы имена каналов стали на языке сервера. */
  private renameTargets(): RenameTarget[] {
    const names = this.t.channels;
    const out: RenameTarget[] = [];
    const consider = (key: ChannelKey, channel: RenameTarget['channel'] | undefined) => {
      if (channel && channel.name !== names[key]) out.push({ channel, target: names[key] });
    };
    for (const project of this.projects.values()) {
      consider('work', project.channels.work);
      consider('office', project.office);
      consider('decisions', project.channels.decisions);
      consider('docs', project.channels.docs);
      consider('voice', project.voiceChannel);
    }
    consider('journal', this.journal);
    consider('limits', this.limits.channel);
    return out;
  }

  /**
   * Сменить язык сервера (не перезапуская Hub): новый язык — в хранилище, команды
   * перерегистрируются, каналы переименовываются, доски перерисовываются, агенты предупреждены.
   */
  private async changeLanguage(
    language: Language,
    by: string,
  ): Promise<{ renamed: number; pending: number; minutes: number }> {
    this.store.setLanguage(language);
    this.lang = language;
    this.t = messages(language);
    // Язык уже сменён и записан: сбой регистрации команд не должен оставить каналы и доски старыми.
    await this.guild?.commands
      .set(commandDefinitions(this.t))
      .catch((error) => this.log('commands_error', { error: String(error) }));
    const sync = await this.renamer.sync();
    for (const project of this.projects.values()) {
      delete project.officeKey;
      this.scheduleOffice(project, 0);
    }
    delete this.limits.key;
    this.scheduleLimits(0);
    for (const connection of this.connections.values())
      this.send(connection, { t: 'lang', lang: language });
    void this.audit(
      [
        this.t.language.audit(this.t.commands.languageNames[language], by),
        sync.renamed > 0 ? this.t.language.auditRenamed(sync.renamed) : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
    this.log('language_changed', { language, by, renamed: sync.renamed, pending: sync.pending });
    if (this.voice) void this.warnNoVoice(this.voice.project, this.voice.threadId);
    return {
      renamed: sync.renamed,
      pending: sync.pending,
      minutes: Math.max(1, Math.ceil(sync.retryMs / 60_000)),
    };
  }

  /**
   * Уборка ролей dis-hive: роли прежних версий, роли удалённых проектов и (`depts`) роли
   * отделов, у которых в проекте не осталось ни агента, ни сессии. Трогаем только роли без прав
   * и не принадлежащие интеграциям — такие создаёт сам dis-hive.
   */
  private async tidyRoles(depts: boolean): Promise<void> {
    if (!this.guild) return;
    const known = new Set([...this.store.projects(), ...this.projects.keys()]);
    const used = new Set<string>();
    for (const project of this.projects.values()) {
      for (const agent of project.agents.values())
        if (agent.role) used.add(`${project.id}-dept-${agent.role}`);
      for (const [, host] of project.hosts ?? [])
        for (const session of host.sessions)
          if (session.role) used.add(`${project.id}-dept-${session.role}`);
    }
    const suffixes = ['reader', 'operator-text', ...obsoleteProjectRoleSuffixes];
    const own = new RegExp(`^([a-z0-9][a-z0-9-]*?)-(?:${suffixes.join('|')}|dept-[a-z0-9-]+)$`);
    const roles = await this.guild.roles.fetch();
    const why = this.t.reasons;
    for (const role of roles.values()) {
      if (role.managed || role.id === this.guild.id || role.permissions.bitfield !== 0n) continue;
      let reason: string | undefined;
      if (obsoleteServerRoles.includes(role.name)) reason = why.roleOld;
      else {
        if (!own.test(role.name)) continue;
        // Сначала самый длинный известный проект («demo-game», а не «demo»).
        const project =
          [...known]
            .filter((p) => role.name.startsWith(`${p}-`))
            .sort((x, y) => y.length - x.length)[0] ?? own.exec(role.name)?.[1];
        if (!project) continue;
        if (!known.has(project)) reason = why.roleProjectGone;
        else if (obsoleteProjectRoleSuffixes.some((x) => role.name === `${project}-${x}`))
          reason = why.roleOld;
        else if (depts && role.name.startsWith(`${project}-dept-`) && !used.has(role.name))
          reason = why.roleDeptGone;
      }
      if (!reason) continue;
      await role.delete(why.tidy(reason)).then(
        () => this.log('role_removed', { name: role.name, why: reason }),
        (error) => this.log('roles_error', { name: role.name, error: String(error) }),
      );
    }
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
        if (thread?.isThread()) await thread.send(this.t.voice.ended).catch(() => undefined);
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
      language: () => this.lang,
      vocabulary: () => voiceVocabulary(project.id, [...project.agents.keys()], this.t),
      onUtterance: (userId, text) =>
        void this.onUtterance(userId, text).catch((error) =>
          this.log('voice_route_error', { error: String(error) }),
        ),
      // Голос по говорящему: слушаем только тех, у кого в проекте есть свои (или открытые) агенты.
      listens: (userId) => [...project.agents.values()].some((a) => canTask(a, userId)),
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
        content: this.t.voice.started(project.voiceChannel.id, lead),
        allowedMentions: { parse: [] },
      });
      const thread = await head.startThread({
        name: this.t.voice.threadName(new Date().toISOString().slice(11, 16)),
      });
      this.voice.threadId = thread.id;
    }
    delete this.voiceNoticed;
    const lead = this.store.lead(project.id);
    const greeting = this.t.voice.greeting;
    await this.voiceSay(
      !lead
        ? greeting.noLead
        : (() => {
            const agent = project.agents.get(lead);
            return agent && live(agent) ? greeting.ready(lead) : greeting.away(lead);
          })(),
    );
  }

  /** Озвучена ли речь на языке сервера: у синтезатора должна быть модель этого языка. */
  private async voiceSpeaks(): Promise<boolean> {
    const url = this.options.voice?.ttsUrl;
    if (!url) return true;
    const now = Date.now();
    if (!this.ttsSeen || now - this.ttsSeen.at > 30_000)
      this.ttsSeen = { at: now, languages: await ttsLanguages(url) };
    // Синтезатор не отвечает: пробуем (ошибки пойдут в лог), а не объявляем озвучку недоступной.
    return this.ttsSeen.languages === undefined || this.ttsSeen.languages.has(this.lang);
  }

  /** Нет озвучки на этом языке: один раз за язык сказать об этом в треде разговора. */
  private async warnNoVoice(project: Project, threadId?: string): Promise<void> {
    if (await this.voiceSpeaks()) {
      delete this.voiceNoticed;
      return;
    }
    if (this.voiceNoticed === this.lang) return;
    this.voiceNoticed = this.lang;
    this.log('voice_no_model', { project: project.id, language: this.lang });
    const thread = threadId ? await this.client.channels.fetch(threadId).catch(() => null) : null;
    if (thread?.isThread())
      await thread
        .send({ content: this.t.voice.noModel(TTS_MODEL_FILE[this.lang]) })
        .catch(() => undefined);
  }

  /**
   * Сказать голосом в разговоре. Модели на языке сервера нет — не читаем чужой моделью: говорим
   * текстом в треде (и один раз объясняем почему).
   */
  private async voiceSay(text: string, agent?: string): Promise<void> {
    const voice = this.voice;
    if (!voice) return;
    if (!(await this.voiceSpeaks())) {
      await this.warnNoVoice(voice.project, voice.threadId);
      const thread = voice.threadId
        ? await this.client.channels.fetch(voice.threadId).catch(() => null)
        : null;
      if (thread?.isThread() && !agent)
        await thread.send({ content: `-# 🎙 ${text}` }).catch(() => undefined);
      return;
    }
    voice.room.say(text, agent ? speakerFor(agent, this.lang) : ANNOUNCER[this.lang], this.lang);
  }

  private async onUtterance(userId: string, text: string): Promise<void> {
    const voice = this.voice;
    if (!voice || !this.guild) return;
    const { project, threadId } = voice;
    const member = await this.guild.members.fetch(userId).catch(() => null);
    const name = member?.displayName ?? this.t.voice.someone;
    const lead = this.store.lead(project.id);
    // Голос — по говорящему: у кого в проекте нет своих агентов, того не слушаем (фон, гости).
    const mine = [...project.agents.values()].filter((a) => canTask(a, userId));
    if (mine.length === 0) {
      this.log('voice_ignored', { project: project.id, userId, chars: text.length });
      return;
    }
    // Назвал агента (кириллицей, как слышит Whisper) — ему; не назвал — своему агенту по
    // умолчанию: лиду, если он его, иначе единственному своему агенту на связи.
    const leadAgent = lead ? project.agents.get(lead) : undefined;
    const spoken = spokenAgent(text, [...project.agents.keys()], lead);
    const online = mine.filter((a) => live(a));
    const fallback =
      leadAgent && canTask(leadAgent, userId)
        ? leadAgent.name
        : online.length === 1
          ? online[0]?.name
          : undefined;
    const defaultAgent = spoken ?? fallback;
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
            ...(defaultAgent ? { defaultAgent } : {}),
          },
          [...project.agents.values()],
          project.id,
          this.teams(project),
        );
    this.log('voice_route', {
      project: project.id,
      targets: result.targets,
      chars: text.length,
      ...(result.denied.length > 0 ? { denied: result.denied.map((d) => d.agent) } : {}),
    });
    const thread = threadId ? await this.client.channels.fetch(threadId).catch(() => null) : null;
    // Никому не адресовано или адресат чужой — бот молчит (люди говорят и между собой), но
    // заметную речь не теряем: серой строкой в тред расшифровки; короткие реплики и шум — нет.
    if (result.targets.length === 0) {
      if (text.length >= 80 && thread?.isThread())
        await thread.send({
          content: this.t.voice.unrouted(name, text).slice(0, 1990),
          allowedMentions: { parse: [] },
        });
      return;
    }
    if (thread?.isThread())
      await thread.send({
        content: this.t.voice.heard(name, text),
        allowedMentions: { parse: [] },
      });
    const offline: string[] = [];
    for (const target of result.targets) {
      const agent = project.agents.get(target);
      if (!agent) continue;
      const voiceId = `voice-${Date.now().toString(36)}`;
      if (threadId) {
        this.messageThread.set(voiceId, threadId);
        agent.pending = { threadId, at: Date.now(), voice: true };
      }
      const delivered = this.deliver(agent, {
        id: voiceId,
        kind: 'human',
        author: name,
        authorId: userId,
        text: `${text}\n\n${meeting ? `${MEETING_HINT} ` : ''}(This was said by voice in the voice channel. Answer through discord_post without channel — the answer is read aloud: short and conversational, 1-3 sentences, no markdown or lists. Put anything long in a separate message in work. Speak in ${LANGUAGE_NAME_FOR_AGENTS[this.lang]}.)`,
        channel: `${project.id}-voice`,
        ...(threadId ? { threadId } : {}),
      });
      if (!delivered) offline.push(target);
    }
    if (offline.length > 0) await this.voiceSay(this.t.voice.offline(offline.join(', ')));
  }

  /** Роли и каналы проекта по шаблону: имена каналов на любом языке сервера и прежние (без общих для сервера). */
  private projectFootprint(id: string): { roles: string[]; channels: string[] } {
    const sub = (name: string) => name.replaceAll('{proj}', id);
    const projectKeys = ['work', 'office', 'decisions', 'docs', 'voice'] as const;
    return {
      roles: guildTemplate(this.t.channels).projectRoles.map((role) => sub(role.name)),
      channels: [
        ...new Set([
          ...projectKeys.flatMap((key) => inAllLanguages((m) => m.channels[key])),
          ...projectKeys.map((key) => sub(LEGACY_CHANNEL_NAMES[key])),
          `${id}-artifacts`,
        ]),
      ],
    };
  }

  private async createProject(id: string): Promise<string> {
    if (!this.guild || !this.client.user) throw new Error(this.t.language.notReady);
    // Повторный /setup или новый проект во время смены языка: каналы, уже названные на другом
    // языке, план берёт как есть (их переименует `ChannelRenamer`), а не заводит рядом дубли.
    const live = liveChannelNames(
      await fetchGuild(this.client.rest, this.guild.id, this.client.user.id),
      id,
      knownChannelNames(),
    );
    const result = await applyGuildPlan(this.client.rest, {
      guildId: this.guild.id,
      botUserId: this.client.user.id,
      plan: planGuild(guildTemplate(this.t.channels), { id, names: live.project }, live.server),
    });
    const failed = verifyMatrix(
      result.guild,
      expectedMatrix(id, { ...this.t.channels, ...live.project, ...live.server }),
    ).filter((r) => !r.ok);
    const project: Project = this.projects.get(id) ?? { id, channels: {}, agents: new Map() };
    this.projects.set(id, project);
    await this.loadChannels(project);
    await this.ensureOffice(project);
    this.scheduleOffice(project, 0);
    this.store.addProject(id);
    if (this.renameTargets().length > 0)
      void this.renamer.sync().catch((error) => this.log('rename_error', { error: String(error) }));
    void this.audit(this.t.project.audit.created(id));
    this.log('project_create', {
      project: id,
      actions: result.actions.length,
      failed: failed.length,
    });
    if (failed.length > 0) this.log('matrix_mismatch', { project: id, failed: failed.length });
    const names = this.t.channels;
    return this.t.project.created(
      id,
      project.office ? `<#${project.office.id}>` : names.office,
      project.channels.work ? `<#${project.channels.work.id}>` : names.work,
      project.channels.decisions ? `<#${project.channels.decisions.id}>` : names.decisions,
    );
  }

  private async deleteProject(id: string): Promise<string> {
    if (!this.guild) throw new Error(this.t.language.notReady);
    const project = this.projects.get(id);
    for (const agent of project?.agents.values() ?? [])
      agent.conn?.ws.close(4003, 'project deleted');
    const { roles, channels } = this.projectFootprint(id);
    const all = await this.guild.channels.fetch();
    const category = all.find((c) => c?.type === ChannelType.GuildCategory && c.name === id);
    let removedChannels = 0;
    // Сначала каналы внутри категории проекта (только с именами из шаблона), затем сама категория.
    for (const channel of all.values()) {
      if (!channel || channel.id === category?.id) continue;
      if (channels.includes(channel.name) && (!category || channel.parentId === category.id)) {
        await channel.delete(this.t.reasons.projectDelete(id));
        removedChannels += 1;
      }
    }
    if (category) {
      await category.delete(this.t.reasons.projectDelete(id));
      removedChannels += 1;
    }
    let removedRoles = 0;
    const allRoles = await this.guild.roles.fetch();
    for (const role of allRoles.values()) {
      if (roles.includes(role.name) || role.name.startsWith(`${id}-dept-`)) {
        await role.delete(this.t.reasons.projectDelete(id));
        removedRoles += 1;
      }
    }
    this.projects.delete(id);
    this.store.removeProject(id);
    void this.audit(this.t.project.audit.deleted(id));
    this.log('project_delete', { project: id, channels: removedChannels, roles: removedRoles });
    return this.t.project.deleted(id, removedChannels, removedRoles);
  }

  private async onProjectCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member as GuildMember | null;
    const sub = interaction.options.getSubcommand();
    if (sub === 'list') {
      const lines = [...this.projects.values()].map((project) => {
        const online = [...project.agents.values()].filter(live).length;
        const lead = this.store.lead(project.id);
        return this.t.project.listLine(
          project.id,
          project.channels.work ? `<#${project.channels.work.id}>` : '',
          online,
          project.agents.size,
          lead,
        );
      });
      await interaction.reply({
        content: lines.join('\n') || this.t.project.listEmpty,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (!this.isAdmin(member)) {
      await interaction.reply({
        content: this.t.project.adminOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const id = interaction.options.getString('name', true).trim().toLowerCase();
    if (!PROJECT_ID.test(id)) {
      await interaction.reply({
        content: this.t.project.idInvalid,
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
        await interaction.reply({
          content: this.t.project.noSuch(id),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      // Каналы, как они называются сейчас (после смены языка часть может быть ещё на прежнем).
      const project = this.projects.get(id);
      const live = project ? Object.values(this.liveNames(project)) : [];
      const c = this.t.channels;
      const channels = live.length > 0 ? live : [c.work, c.office, c.decisions, c.docs, c.voice];
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`pdel:${id}:yes`)
          .setLabel(this.t.project.deleteButton(id))
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`pdel:${id}:no`)
          .setLabel(this.t.project.cancel)
          .setStyle(ButtonStyle.Secondary),
      );
      await interaction.reply({
        content: this.t.project.deleteAsk(id, channels.map((name) => `#${name}`).join(', ')),
        components: [row],
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  /** `/language`: сменить язык сервера (только владелец). Ответ — итог: что переименовано, что ждёт. */
  private async onLanguageCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.isAdmin(interaction.member as GuildMember | null)) {
      await interaction.reply({
        content: this.t.language.adminOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const wanted = interaction.options.getString('language', true);
    if (!isLanguage(wanted)) return;
    if (wanted === this.lang && this.renameTargets().length === 0) {
      await interaction.reply({
        content: this.t.language.same(this.t.commands.languageNames[wanted]),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({ content: this.t.language.working, flags: MessageFlags.Ephemeral });
    const result = await this.changeLanguage(wanted, interaction.user.username);
    // Ответ на языке, который выбрали (`this.t` уже новый).
    await interaction.editReply({
      content: this.t.language.done(
        this.t.commands.languageNames[wanted],
        result.renamed,
        result.pending,
        result.minutes,
      ),
    });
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
    const threadTeam =
      inThread && !threadAgent
        ? this.store
            .goals(project.id)
            .flatMap((g) => g.grants)
            .find((g) => g.threadId === message.channel.id)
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
            ...(threadTeam ? { threadTeam: teamOf(threadTeam) } : {}),
            ...(defaultAgent ? { defaultAgent } : {}),
          },
          [...project.agents.values()],
          project.id,
          this.teams(project),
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
        name: `${meeting ? this.t.route.meeting : result.targets.join(', ')} · ${
          message.cleanContent
            .replace(/@\S+\s*/g, '')
            .trim()
            .slice(0, 40) || this.t.route.taskFallback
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
        channel: `${project.id} · ${kind}`,
        ...(threadId ? { threadId } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      if (threadId) {
        this.messageThread.set(message.id, threadId);
        agent.pending = { threadId, at: Date.now(), voice: false };
      }
      if (!this.deliver(agent, msg)) offline.push(name);
    }

    const notes: string[] = [];
    for (const denied of result.denied)
      notes.push(
        this.t.route.deniedLine(
          denied.agent,
          denied.reason === 'operator'
            ? this.t.route.denied.operator
            : this.t.route.denied.owner(denied.owner),
        ),
      );
    if (result.unknown.length > 0) {
      const online = [...project.agents.values()].filter(live).map((a) => a.name);
      notes.push(
        this.t.route.unknown(result.unknown.join(', '), online.join(', ') || this.t.common.nobody),
      );
    }
    if (offline.length > 0)
      notes.push(
        this.t.route.offline(
          offline.join(', '),
          project.office ? `<#${project.office.id}>` : this.t.route.officeFallback,
        ),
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
      if (changed) this.scheduleOffice(project, 0);
    }, 10 * 60_000).unref();
  }

  /** Агента больше нет: пропадает из офиса, списков и адресатов. */
  private forgetAgent(project: Project, name: string, why: string): void {
    const agent = project.agents.get(name);
    if (!agent) return;
    project.agents.delete(name);
    this.log('agent_forgotten', {
      project: project.id,
      agent: name,
      why,
      ...(agent.queue.length > 0 ? { undelivered: agent.queue.length } : {}),
    });
    this.scheduleOffice(project, 1000);
  }

  /**
   * Сессия пропала из списка сервиса запуска — её закрыли насовсем (лид: retire_department,
   * человек: «Убрать из офиса»). Выключенная остаётся в списке, её не трогаем.
   */
  private dropRetired(project: Project, conn: Connection, before: ManagedSessionInfo[]): void {
    const now = new Set((project.hosts?.get(conn)?.sessions ?? []).map((s) => s.name));
    for (const name of now) {
      const back = project.agents.get(name);
      if (back) delete back.retired;
    }
    for (const { name } of before) {
      const agent = project.agents.get(name);
      if (now.has(name) || !agent || agent.ownerId !== conn.invite.userId) continue;
      if (name === this.store.lead(project.id)) continue;
      if (agent.conn) agent.retired = true;
      else this.forgetAgent(project, name, 'closed');
    }
  }

  /** Выключенные агенты человека, которых можно убрать из офиса (кроме лида и мест рига). */
  private offlineOf(project: Project, userId: string): string[] {
    const lead = this.store.lead(project.id);
    const names = [...project.agents.values()]
      .filter((a) => a.ownerId === userId && !live(a) && a.harness !== 'openrig')
      .map((a) => a.name);
    for (const s of this.hostFor(project, userId)?.host.sessions ?? [])
      if (!s.running && !project.agents.has(s.name)) names.push(s.name);
    return names.filter((name) => name !== lead).sort((a, b) => a.localeCompare(b));
  }

  /** Убрать выключенного: запись у сервиса запуска (если есть) и в офисе. */
  private async removeAgent(
    project: Project,
    name: string,
    by: string,
  ): Promise<{ ok: boolean; text: string }> {
    const managed = this.hostWith(project, name);
    if (managed) {
      const result = await this.controlConn(managed.conn, name, 'forget', by, {
        target: name,
        timeoutMs: 60_000,
      });
      if (!result.ok) return result;
      managed.host.sessions = managed.host.sessions.filter((s) => s.name !== name);
    }
    const agent = project.agents.get(name);
    if (agent?.conn) agent.retired = true;
    else this.forgetAgent(project, name, `removed by ${by}`);
    return { ok: true, text: this.t.prune.removed(name) };
  }

  /** «Убрать выключенных»: сначала список, потом — по подтверждению. */
  private async onPrune(
    interaction: ButtonInteraction,
    project: Project,
    confirmed: boolean,
  ): Promise<void> {
    const names = this.offlineOf(project, interaction.user.id);
    if (names.length === 0) {
      await interaction.reply({
        content: this.t.prune.none,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!confirmed) {
      await interaction.reply({
        content: this.t.prune.ask(names.join(', ')).slice(0, 1990),
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`office:pruneyes:${project.id}`)
              .setLabel(this.t.prune.yes)
              .setStyle(ButtonStyle.Danger),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferUpdate();
    const by = interaction.user.username;
    const failed: string[] = [];
    for (const name of names) {
      const result = await this.removeAgent(project, name, by);
      if (!result.ok) failed.push(`${name}: ${result.text}`);
    }
    void this.audit(this.t.prune.audit(by, names.join(', ')));
    await interaction.editReply({
      content: [
        this.t.prune.done(names.length - failed.length),
        failed.length > 0 ? this.t.prune.failed(failed.join('; ')) : '',
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 1990),
      components: [],
    });
  }

  /** Совещание: все агенты автора в сети + открытые чужие. */
  private meetingRoute(project: Project, authorId: string) {
    const targets = [...project.agents.values()]
      .filter((a) => live(a) && a.name !== 'setup-check' && (a.ownerId === authorId || a.open))
      .map((a) => a.name);
    return {
      targets,
      denied: [] as Array<{ agent: string; reason: 'operator' | 'owner'; owner: string }>,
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
    if (interaction.commandName === 'language') {
      await this.onLanguageCommand(interaction);
      return;
    }
    if (interaction.commandName === 'setup') {
      if (!this.isAdmin(interaction.member as GuildMember | null)) {
        await interaction.reply({
          content: this.t.project.setupAdminOnly,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const id = interaction.options.getString('project', true).trim().toLowerCase();
      if (!PROJECT_ID.test(id)) {
        await interaction.reply({
          content: this.t.project.setupInvalid,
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
      await ephemeral(this.t.project.wrongPlace([...this.projects.keys()].join(', ')));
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
        await ephemeral(this.t.project.noStopRight);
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
        this.t.project.audit.stop(
          interaction.user.username,
          p,
          targets.map((a) => a.name).join(', '),
        ),
      );
      await interaction.reply({
        content: this.t.project.stopSent(
          targets.map((a) => a.name).join(', ') || this.t.project.stopNobody,
        ),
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
      await ephemeral(this.t.project.adminOnly);
      return;
    }

    if (sub === 'lead') {
      const value = interaction.options.getString('agent');
      if (!value) {
        await ephemeral(this.t.project.leadShow(p, this.store.lead(p)));
        return;
      }
      const agent = value === '-' ? undefined : value.toLowerCase();
      this.store.setLead(p, agent);
      this.log('lead', { project: p, agent });
      await interaction.reply({
        content: agent
          ? this.t.project.leadSet(p, agent, project.agents.has(agent))
          : this.t.project.leadCleared(p),
        allowedMentions: { parse: [] },
      });
      return;
    }

    const user = interaction.options.getUser('user', true);
    const target = await this.guild?.members.fetch(user.id);
    if (!target) throw new Error('member not found');
    const roleNames = { operator: `${p}-operator-text`, reader: `${p}-reader` } as const;

    if (sub === 'invite') {
      const role = (interaction.options.getString('role') ?? 'operator') as Exclude<
        MemberRole,
        'owner'
      >;
      const discordRole = this.guild?.roles.cache.find((r) => r.name === roleNames[role]);
      if (discordRole) await target.roles.add(discordRole, this.t.reasons.invite);
      const member = this.guild?.roles.cache.find((r) => r.name === 'hive-member');
      if (member) await target.roles.add(member, this.t.reasons.member);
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
        if (r && target.roles.cache.has(r.id)) await target.roles.remove(r, this.t.reasons.revoke);
      }
      for (const agent of project.agents.values()) {
        if (agent.ownerId === user.id) agent.conn?.ws.close(4003, 'access revoked');
      }
      this.log('revoke', { project: p, user: user.id, tokens: count });
      await this.syncHiveMembers().catch((error) =>
        this.log('members_error', { error: String(error) }),
      );
      this.limits.byUser.delete(user.id);
      this.scheduleLimits(0);
      await ephemeral(this.t.project.revoked(target.displayName, p, count));
    }
  }

  inviteText(project: string, name: string, token: string): string {
    const url = this.options.publicUrl?.() ?? this.t.project.inviteUrlPlaceholder;
    return this.t.project.inviteText(project, name, url, token);
  }

  private agentsText(project: Project): string {
    const list = this.listing(project);
    const lead = this.store.lead(project.id);
    if (list.length === 0) return this.t.project.agentsEmpty(lead);
    return [
      ...list.map(
        (a) =>
          `${a.online ? '🟢' : '⚪'} **${a.name}**${a.name === lead ? ' 👂' : ''} · ${a.owner} · ${a.harness}${a.role ? ` · ${project.id}-dept-${a.role}` : ''}`,
      ),
      lead ? this.t.project.agentsLead : this.t.project.agentsNoLead,
    ].join('\n');
  }

  // ── Студия: чат, документы, приёмка, бюджет задачи и гранты отделов ─────────

  /** Почему сообщение агента не пускаем в чат (длина, частота) — или ничего. */
  private chatRefusal(agent: AgentEntry, text: string, answer = false): string | undefined {
    if (text.length > CHAT_MAX)
      return `Too long for chat: ${text.length} characters, the limit is ${CHAT_MAX}. Put full text, tables and comparisons in publish_doc (a document with screenshots); in chat write one or two lines that matter.`;
    // Ответ человеку (и живой голосовой разговор) — не спам: частоту не считаем.
    if (answer) return undefined;
    const now = Date.now();
    const recent = (agent.posts ?? []).filter((at) => now - at < CHAT_RATE.windowMs);
    if (recent.length >= CHAT_RATE.count)
      return `Too often: already ${recent.length} messages in 10 minutes. Write to chat only when you took a task, have a result, a blocker or a question; collect intermediate notes and send them as one message or a document.`;
    agent.posts = [...recent, now];
    return undefined;
  }

  private goalOf(projectId: string, ownerId: string): Goal | undefined {
    return this.store.goals(projectId).find((g) => g.ownerId === ownerId);
  }

  /** Бюджет задачи держит агента: задача на паузе или грант отдела исчерпан. */
  private budgetHold(project: Project, to: AgentEntry): string | undefined {
    const goal = this.goalOf(project.id, to.ownerId);
    if (!goal) return undefined;
    if (goal.status === 'paused')
      return 'the task budget is used up — agents stand still until the owner decides';
    const grant = goal.grants.find((g) => g.status === 'active' && teamOf(g).includes(to.name));
    if (grant?.stopped)
      return `department ${grant.agent} used up its ${grant.pct}% grant — an extension is needed (spawn_department with the same name), the owner approves`;
    return undefined;
  }

  /** Сообщение агенту от dis-hive (бюджет, приёмка, гранты). */
  private notice(agent: AgentEntry | undefined, text: string, authorId: string): void {
    if (!agent) return;
    this.deliver(agent, {
      id: `hive-${randomUUID()}`,
      kind: 'human',
      author: 'dis-hive',
      authorId,
      text,
      channel: 'dis-hive',
    });
  }

  private leadOf(project: Project, ownerId: string): AgentEntry | undefined {
    const name = this.store.lead(project.id);
    const lead = name ? project.agents.get(name) : undefined;
    return lead?.ownerId === ownerId ? lead : undefined;
  }

  private async publishDoc(
    project: Project,
    agent: AgentEntry,
    msg: Extract<ClientMessage, { t: 'doc' }>,
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const docs = project.channels.docs;
    if (!docs)
      return {
        ok: false,
        error: `there is no "${this.t.channels.docs}" channel: the server owner should run /setup project:${project.id}`,
      };
    const files = [...(msg.files ?? [])];
    if (msg.markdown.trim()) {
      const slug =
        msg.title
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 60) || 'doc';
      files.unshift({
        name: `${slug}.md`,
        data: Buffer.from(msg.markdown, 'utf8').toString('base64'),
      });
    }
    const sent = await this.postAs(
      agent,
      `${docHeader(msg.title, 'fresh', this.t)}\n${msg.summary}`,
      { channel: docs },
      files.slice(0, 10),
    );
    if (!sent) return { ok: false, error: 'the document was not published' };
    const thread = await docs.threads
      .create({ name: this.t.docs.threadName(msg.title).slice(0, 90), startMessage: sent.id })
      .catch(() => undefined);
    if (thread) this.threadAgent.set(thread.id, { project: project.id, agent: agent.name });
    // Новая версия того же документа — старой ставим «устарел».
    const versionKey = `${project.id}/${agent.name}/${msg.title.toLowerCase()}`;
    const previous = this.docVersions.get(versionKey);
    this.docVersions.set(versionKey, sent.id);
    if (previous) void this.setDocStatus(project, previous, 'old');
    agent.docs = [...(agent.docs ?? []).filter((id) => id !== previous), sent.id].slice(-10);
    const work = project.channels.work;
    if (work)
      await this.postAs(agent, this.t.docs.chatLine(msg.title, sent.url), { channel: work });
    this.log('doc', { project: project.id, agent: agent.name, files: files.length });
    return { ok: true, text: sent.url };
  }

  /** Эмодзи статуса в заголовке документа и в названии его треда. */
  private async setDocStatus(project: Project, id: string, status: DocStatus): Promise<void> {
    const docs = project.channels.docs;
    if (!docs) return;
    try {
      const message = await docs.messages.fetch(id);
      const [first = '', ...rest] = message.content.split('\n');
      const title = /\*\*(.+?)\*\*/.exec(first)?.[1];
      if (!title) return;
      const hook = await this.webhook(docs);
      await hook.editMessage(id, {
        content: [docHeader(title, status, this.t), ...rest].join('\n'),
      });
      const thread = message.thread ?? (await docs.threads.fetch(id).catch(() => null));
      if (thread) {
        const name = `${DOC_ICON[status]} ${title}`.slice(0, 90);
        if (thread.name !== name) await thread.setName(name).catch(() => undefined);
      }
    } catch (error) {
      this.log('doc_status_error', { project: project.id, id, error: String(error) });
    }
  }

  private async requestReview(
    project: Project,
    agent: AgentEntry,
    msg: Extract<ClientMessage, { t: 'review' }>,
  ): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) throw new Error(this.t.common.noProjectChannel);
    const key = randomUUID().slice(0, 8);
    // Документы этой сдачи: ссылки на «документы» в заявке + опубликованные после прошлой сдачи.
    const docsId = project.channels.docs?.id;
    const linked = msg.links.flatMap((link) => {
      const m = /channels\/\d+\/(\d+)\/(\d+)/.exec(link);
      return m && m[1] === docsId && m[2] ? [m[2]] : [];
    });
    const docs = [...new Set([...linked, ...(agent.docs ?? [])])].slice(0, 10);
    delete agent.docs;
    this.reviews.set(key, { project: project.id, agent: agent.name, docs });
    for (const id of docs) void this.setDocStatus(project, id, 'review');
    agent.review = key;
    const links = msg.links.length > 0 ? `\n${msg.links.map((l) => `• ${l}`).join('\n')}` : '';
    await channel.send({
      content: this.t.review
        .card(agent.name, agent.ownerId, `${msg.summary}${links}`)
        .slice(0, 1990),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`rev:${key}:ok`)
            .setLabel(this.t.review.accept)
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`rev:${key}:redo`)
            .setLabel(this.t.review.redo)
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`rev:${key}:no`)
            .setLabel(this.t.review.reject)
            .setStyle(ButtonStyle.Danger),
        ),
      ],
      files: (msg.files ?? []).map((f) => ({
        attachment: Buffer.from(f.data, 'base64'),
        name: f.name.replace(/[^\p{L}\p{N}._ -]/gu, '_'),
      })),
      allowedMentions: { users: [agent.ownerId] },
    });
    void this.audit(this.t.review.audit.submitted(agent.name, project.id));
    this.scheduleOffice(project);
  }

  /** Решение по приёмке: агенту — сообщение, карточке — итог. */
  private resolveReview(
    key: string,
    verdict: 'ok' | 'redo' | 'no',
    by: { id: string; name: string },
    comment: string,
  ): string | undefined {
    const ref = this.reviews.get(key);
    const agent = this.agentFor(ref);
    if (!ref || !agent) return undefined;
    this.reviews.delete(key);
    if (agent.review === key) delete agent.review;
    const note = comment ? ` ${comment}` : '';
    const text = {
      ok: `✅ Review: the owner accepted the work.${note}`,
      redo: `🔁 Review: rework needed. The owner's notes:${note}\nFix it, show the result (screenshots/document) and submit again with request_review.`,
      no: `❌ Review: the owner rejected the work.${note}\nDo not continue in this direction without the owner's new word.`,
    }[verdict];
    this.deliver(agent, {
      id: `review-${key}`,
      kind: 'human',
      author: by.name,
      authorId: by.id,
      text,
      channel: `${ref.project} · decisions`,
    });
    const project = this.projects.get(ref.project);
    if (project) {
      this.scheduleOffice(project, 0);
      for (const id of ref.docs ?? []) void this.setDocStatus(project, id, verdict);
    }
    void this.audit(this.t.review.audit.decided(agent.name, verdict, by.name));
    return this.t.review.result(this.t.review.verdict[verdict], by.name, note);
  }

  private async requestGrant(
    project: Project,
    agent: AgentEntry,
    msg: Extract<ClientMessage, { t: 'grant' }>,
  ): Promise<string | undefined> {
    const leadName = this.store.lead(project.id);
    if (agent.name !== leadName)
      return `grants for departments are requested by the project lead (${leadName ?? 'not set'}): tell it whom to start and why`;
    const goal = this.goalOf(project.id, agent.ownerId);
    if (!goal)
      return 'there is no approved task with a budget: call propose_goal first (task, plan, budget from your talk with the owner) — departments do not start without it';
    if (goal.status === 'paused')
      return 'the task budget is used up — waiting for the owner to decide';
    const free = freePct(goal);
    if (msg.pct > free)
      return `the task budget has ${roundPct(free)}% free but you ask for ${msg.pct}%: ask for less or ask the owner to add budget`;
    const existing = goal.grants.find(
      (g) => g.agent === msg.name && (g.status === 'active' || g.status === 'pending'),
    );
    if (existing?.status === 'pending')
      return `the request for ${msg.name} is already waiting for approval`;
    if (existing?.requestPct)
      return `the extension for ${msg.name} is already waiting for approval`;
    if (msg.name === leadName) return 'the lead needs no grant: it spends from the task budget';
    const namesake = project.agents.get(msg.name);
    if (namesake && namesake.ownerId !== agent.ownerId)
      return `the agent ${msg.name} belongs to ${namesake.ownerName}, only its owner can grant it: pick another name`;
    // Отдел уже есть (остался от прошлой задачи) — грант получает он же, в том же разговоре.
    const present = this.presentIn(project, msg.name, agent.ownerId);
    // Закрытых сотрудников не считаем (их траты в гранте остаются); сервис не на связи — верим гранту.
    const current =
      existing && !this.hostFor(project, agent.ownerId)
        ? teamOf(existing)
        : present.filter((name) => !existing || teamOf(existing).includes(name));
    const size = msg.sessions ?? msg.parts?.length ?? current.length;
    if (size === 0)
      return `how many members does department ${msg.name} have? Repeat the request with the sessions parameter (number of sessions, 1-${MAX_TEAM}) as in the approved plan; parts is an array of strings, who starts with what (optional). The parameters are new: if you do not see them in the spawn_department description, pass them anyway`;
    if (size < current.length)
      return `department ${msg.name} already has ${memberCount(current.length)}: close the extras first (retire_department with the member's name)`;
    const held = new Set([
      ...project.agents.keys(),
      ...[...(project.hosts?.values() ?? [])].flatMap((h) => h.sessions.map((x) => x.name)),
      ...this.store
        .goals(project.id)
        .flatMap((g) =>
          g.grants
            .filter((x) => x.status === 'active' || x.status === 'pending')
            .flatMap((x) => [x.agent, ...teamOf(x), ...(x.requestMembers ?? [])]),
        ),
    ]);
    const team = teamNames(msg.name, size, current, (name) => held.has(name));
    const joining = team.filter((name) => !current.includes(name));
    // В прибавке лид описывает части только новеньких — ставим их на места новеньких.
    const parts =
      msg.parts && existing && msg.parts.length <= joining.length
        ? [...teamOf(existing).map(() => ''), ...msg.parts]
        : msg.parts;
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return 'the project has no channel';
    const key = randomUUID().slice(0, 8);
    let what: string;
    if (existing) {
      existing.key = key;
      existing.requestPct = msg.pct;
      existing.reason = msg.reason;
      if (joining.length > 0) {
        existing.requestMembers = joining;
        if (msg.brief) existing.brief = msg.brief;
      }
      if (parts) existing.parts = parts;
      what = this.t.grant.extension(
        msg.pct,
        msg.name,
        existing.pct,
        roundPct(grantSpent(goal, existing)),
        joining.length
          ? this.t.grant.extensionJoining(this.t.office.people(joining.length), team.length)
          : '',
      );
    } else {
      const model = msg.model ?? 'sonnet';
      goal.grants.push({
        key,
        agent: msg.name,
        members: team,
        hired: joining,
        pct: msg.pct,
        model,
        ...(msg.role ? { role: msg.role } : {}),
        ...(msg.effort ? { effort: msg.effort } : {}),
        ...(msg.brief ? { brief: msg.brief } : {}),
        ...(parts ? { parts } : {}),
        reason: msg.reason,
        requestedBy: agent.name,
        status: 'pending',
      });
      const crew = this.t.office.people(team.length);
      what =
        joining.length === 0
          ? this.t.grant.existing(msg.pct, msg.name, crew)
          : this.t.grant.fresh(msg.name, crew, model, msg.effort ?? '', msg.pct);
    }
    this.store.putGoal(goal);
    const split = existing
      ? ''
      : (parts ?? []).map((part, i) => `\n· ${team[i] ?? ''}: ${part.slice(0, 120)}`).join('');
    const brief =
      !existing && msg.brief
        ? this.t.grant.briefLabel(msg.brief.slice(0, split ? 350 : 700), split)
        : '';
    await channel.send({
      content: this.t.grant
        .card(
          agent.name,
          what,
          goal.title,
          goal.ownerId,
          msg.reason,
          brief,
          roundPct(free),
          goal.budgetPct,
          roundPct(goalSpent(goal)),
        )
        .slice(0, 1990),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`gr:${key}:ok`)
            .setLabel(this.t.grant.approve)
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`gr:${key}:no`)
            .setLabel(this.t.grant.deny)
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
      allowedMentions: { users: [goal.ownerId] },
    });
    void this.audit(this.t.grant.audit.requested(agent.name, what.replace(/\*/g, ''), project.id));
    this.scheduleOffice(project);
    return undefined;
  }

  /** Владелец ответил на заявку гранта. */
  private async decideGrant(
    interaction: ButtonInteraction,
    key: string,
    approve: boolean,
  ): Promise<void> {
    const goal = this.store.goals().find((g) => g.grants.some((x) => x.key === key));
    const grant = goal?.grants.find((x) => x.key === key);
    const project = goal ? this.projects.get(goal.project) : undefined;
    // Грант закрыт (задача завершена, отдел закрыт или закрывается) — одобрять нечего.
    if (
      !goal ||
      !grant ||
      !project ||
      (grant.status !== 'pending' && grant.status !== 'active') ||
      this.desk.closer.closing(project.id).has(deptKey(goal.ownerId, grant.agent))
    ) {
      await interaction.reply({ content: this.t.grant.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== goal.ownerId) {
      await interaction.reply({
        content: this.t.common.goalOwner(goal.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const by = interaction.user.username;
    const lead = this.leadOf(project, goal.ownerId);
    const extension = grant.status === 'active';
    if (!approve) {
      if (extension) {
        delete grant.requestPct;
        delete grant.requestMembers;
      } else grant.status = 'denied';
      this.store.putGoal(goal);
      this.notice(
        lead,
        `❌ The owner declined ${extension ? `the extension for department ${grant.agent}` : `department ${grant.agent}`}. Make do with the current team or propose another plan.`,
        goal.ownerId,
      );
      await interaction.update({
        content: `${interaction.message.content}\n\n${this.t.grant.denied(by)}`.slice(0, 1990),
        components: [],
      });
      this.scheduleOffice(project, 0);
      return;
    }
    const added = grant.requestPct ?? 0;
    const joining = grant.requestMembers ?? [];
    approveGrant(goal, key);
    this.store.putGoal(goal);
    await interaction.update({
      content: `${interaction.message.content}\n\n${this.t.grant.approved(by)}`.slice(0, 1990),
      components: [],
    });
    const leadName = lead?.name ?? this.store.lead(project.id) ?? 'lead';
    if (extension) {
      const news = joining.length
        ? ` Joining the department: ${joining.join(', ')} — bring them up to speed and split the work again.`
        : '';
      for (const name of teamOf(grant))
        if (!joining.includes(name))
          this.notice(
            project.agents.get(name),
            `💳 Grant extended: +${added}% (${grant.pct}% of the week in total). You can continue.${news}`,
            goal.ownerId,
          );
    }
    // Поднять или уведомить: при прибавке — только новых сотрудников.
    const failed: string[] = [];
    const team = extension ? joining : teamOf(grant);
    const started = await Promise.all(
      team.map(async (name) => {
        const intro = teamBrief(grant, name, leadName, goal.title);
        const task = `${(grant.brief ?? '').slice(0, 4000)}\n\n${intro}`.trim();
        const result = await this.startMember(project, goal, grant, name, task, by);
        if (!result.ok) failed.push(`${name}: ${result.text}`);
        return result.ok;
      }),
    );
    const up = started.filter(Boolean).length;
    this.notice(
      lead,
      [
        extension
          ? `✅ Department ${grant.agent} got +${added}% (${grant.pct}% in total).`
          : `✅ The owner approved department ${grant.agent}: grant ${grant.pct}%, ${memberCount(teamOf(grant).length)} (${teamOf(grant).join(', ')}).`,
        up > 0 ? `In about half a minute they are online: ${up} of ${team.length}.` : '',
        team.length > 1 || extension
          ? `To write to the whole department: send_to_agent to="${grant.agent}".`
          : '',
        failed.length > 0 ? `⚠️ Failed to start — ${failed.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join(' '),
      goal.ownerId,
    );
    void this.audit(
      this.t.grant.audit.approved(
        grant.agent,
        grant.pct,
        by,
        teamOf(grant).length,
        failed.join('; '),
      ),
    );
    this.scheduleOffice(project, 1000);
  }

  /** Сотрудник отдела: живому — задание сообщением, остальных поднимает сервис запуска. */
  private async startMember(
    project: Project,
    goal: Goal,
    grant: DeptGrant,
    name: string,
    task: string,
    by: string,
  ): Promise<{ ok: boolean; text: string }> {
    const present = project.agents.get(name);
    const brief = `💳 The owner approved your grant. Task:\n${task}`;
    if (present && live(present)) {
      this.notice(present, brief, goal.ownerId);
      return { ok: true, text: 'already online' };
    }
    const host = this.hostFor(project, goal.ownerId);
    if (!host) return { ok: false, text: "the launch service on the owner's computer is offline" };
    const known = host.host.sessions.some((s) => s.name === name);
    const request: LaunchRequest = {
      name,
      dept: grant.agent,
      harness: 'claude',
      model: grant.model ?? 'sonnet',
      ...(grant.effort ? { effort: effortSchema.parse(grant.effort) } : {}),
      // Роль — на весь отдел: упоминание роли в Discord доходит до всех сотрудников.
      role: grant.role ?? grant.agent.slice(0, 24),
      task,
      lead: false,
    };
    const result = await this.controlConn(host.conn, name, 'launch', by, {
      target: JSON.stringify(request),
      timeoutMs: 60_000,
    });
    // Выключенный включается в старом разговоре — задание дойдёт сообщением.
    if (result.ok && known) this.notice(present, brief, goal.ownerId);
    return result;
  }

  /** Новые траты агентов владельца в проекте → сверка бюджета его задач. */
  private async observeGoals(
    userId: string,
    projectId: string,
    sessions: ManagedSessionInfo[],
    usdPerPct?: number,
  ): Promise<void> {
    const goals = this.store.goals(projectId).filter((g) => g.ownerId === userId);
    for (const goal of goals) {
      const before = JSON.stringify(goal);
      migrateGoal(goal);
      if (usdPerPct) goal.usdPerPct = usdPerPct;
      for (const s of sessions)
        if (s.costUsd !== undefined && s.harness === 'claude')
          observeCost(goal, s.name, s.costUsd, s.usdPerPct);
      const events = checkGoal(goal);
      if (JSON.stringify(goal) !== before) this.store.putGoal(goal);
      if (events.length > 0)
        await this.goalEvents(goal, events).catch((error) =>
          this.log('goal_error', { error: String(error) }),
        );
      const project = this.projects.get(goal.project);
      if (project) this.scheduleOffice(project);
    }
  }

  private goalButtons(goal: Goal) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`goal:${goal.id}:add10`)
        .setLabel(this.t.goal.add10)
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`goal:${goal.id}:add20`)
        .setLabel(this.t.goal.add20)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`goal:${goal.id}:done`)
        .setLabel(this.t.goal.finish)
        .setStyle(ButtonStyle.Danger),
    );
  }

  private teamIn(goal: Goal, dept: string): string[] {
    const grant = goal.grants.find((g) => g.agent === dept && g.status === 'active');
    return grant ? teamOf(grant) : [dept];
  }

  private async goalEvents(goal: Goal, events: GoalEvent[]): Promise<void> {
    const project = this.projects.get(goal.project);
    if (!project) return;
    const channel = project.channels.decisions ?? project.channels.work;
    const lead = this.leadOf(project, goal.ownerId);
    for (const event of events) {
      if (event.kind === 'goal_warn') {
        await channel?.send({
          content: this.t.goal.warn(
            goal.title,
            roundPct(event.spent),
            goal.budgetPct,
            goal.ownerId,
          ),
          allowedMentions: { users: [goal.ownerId] },
        });
        this.notice(
          lead,
          `⚠️ Budget of the task "${goal.title}": ${roundPct(event.spent)}% of ${goal.budgetPct}% spent. Finish the main things, do not start new ones.`,
          goal.ownerId,
        );
      } else if (event.kind === 'goal_over') {
        for (const agent of project.agents.values())
          if (agent.ownerId === goal.ownerId && live(agent))
            this.stopAgent(agent, 'task budget', 'session');
        await channel?.send({
          content: this.t.goal.over(
            goal.title,
            goal.budgetPct,
            roundPct(event.spent),
            goal.ownerId,
          ),
          components: [this.goalButtons(goal)],
          allowedMentions: { users: [goal.ownerId] },
        });
        void this.audit(this.t.goal.audit.over(goal.title, project.id));
      } else if (event.kind === 'grant_warn') {
        const text = `⚠️ Department ${event.agent}: ~${roundPct(event.spent)}% of the ${event.pct}% grant spent.`;
        this.notice(lead, text, goal.ownerId);
        for (const name of this.teamIn(goal, event.agent))
          this.notice(
            project.agents.get(name),
            `${text} Finish the main things and report.`,
            goal.ownerId,
          );
      } else {
        for (const name of this.teamIn(goal, event.agent)) {
          const member = project.agents.get(name);
          if (member && live(member)) this.stopAgent(member, 'grant used up', 'session');
        }
        this.notice(
          lead,
          `⏸ Department ${event.agent} used up its grant (~${roundPct(event.spent)}% of ${event.pct}%) and is stopped. If more is needed: spawn_department with the same name and budget_pct as the extension; the owner approves. Without an extension within ${GRANT_OVER_MS / 60_000} minutes dis-hive closes the department.`,
          goal.ownerId,
        );
        await channel?.send({
          content: this.t.goal.grantOver(event.agent, event.pct, GRANT_OVER_MS / 60_000),
          allowedMentions: { parse: [] },
        });
      }
    }
  }

  /** Кнопки карточек задачи: прибавить бюджет, завершить. */
  private async onGoalButton(interaction: ButtonInteraction, id: string, action: string) {
    const goal = this.store.goals().find((g) => g.id === id);
    const project = goal ? this.projects.get(goal.project) : undefined;
    if (!goal || !project) {
      await interaction.reply({ content: this.t.goal.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== goal.ownerId) {
      await interaction.reply({
        content: this.t.common.goalOwner(goal.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const lead = this.leadOf(project, goal.ownerId);
    let result: string;
    if (action === 'done') {
      const working = goal.grants.filter((g) => g.status === 'active');
      goal.status = 'done';
      for (const grant of goal.grants)
        if (grant.status === 'active' || grant.status === 'pending') grant.status = 'closed';
      this.store.putGoal(goal);
      const by = interaction.user.username;
      for (const grant of working)
        this.desk.closeDept(
          project,
          goal.ownerId,
          grant.agent,
          teamOf(grant),
          true,
          'goal_done',
          by,
        );
      this.notice(
        lead,
        `🏁 The owner closed the task "${goal.title}". Deliver the result as one document. dis-hive closes the task's departments itself: they have 2 minutes to commit and report to you, then you get a summary. For a new task departments start again — propose_goal first, spawn_department after approval (the names can be the same).`,
        goal.ownerId,
      );
      result = this.t.goal.closedBy(interaction.user.username);
    } else {
      const add = action === 'add20' ? 20 : 10;
      const wasPaused = goal.status === 'paused';
      raiseBudget(goal, add);
      this.store.putGoal(goal);
      this.notice(
        lead,
        `💳 The budget of the task "${goal.title}" was raised to ${goal.budgetPct}% of the week.${wasPaused ? ' Work is allowed again — continue where you stopped.' : ''}`,
        goal.ownerId,
      );
      result = this.t.goal.raised(add, goal.budgetPct, interaction.user.username);
    }
    void this.audit(this.t.goal.audit.result(goal.title, result));
    this.scheduleOffice(project, 0);
    if (interaction.message.flags.has(MessageFlags.Ephemeral))
      await interaction.update({
        content: `${goalLines(goal, this.t).join('\n')}\n\n${result}`,
        components: [],
      });
    else
      await interaction.update({
        content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
        components: [],
      });
  }

  /** Кнопка «Задача» в офисе: своя задача и бюджет; без задачи — как её открыть. */
  private async onGoalOffice(interaction: ButtonInteraction, project: Project): Promise<void> {
    const goal = this.goalOf(project.id, interaction.user.id);
    if (goal) {
      await interaction.reply({
        content: goalLines(goal, this.t).join('\n').slice(0, 1990),
        components: [this.goalButtons(goal)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: this.t.goal.none,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`office:goalnew:${project.id}`)
            .setLabel(this.t.goal.openManual)
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  private async onGoalManual(interaction: ButtonInteraction, project: Project): Promise<void> {
    if (!(await this.isOperator(interaction.member as GuildMember | null, project.id))) {
      await interaction.reply({
        content: this.t.goal.membersOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`goalform:${project.id}`)
        .setTitle(this.t.goal.formTitle)
        .addLabelComponents(
          new LabelBuilder()
            .setLabel(this.t.goal.formTitleField)
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('title')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true),
            ),
          this.budgetLabel('30'),
          new LabelBuilder()
            .setLabel(this.t.goal.formBrief)
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('brief')
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1500)
                .setRequired(false),
            ),
        ),
    );
  }

  private budgetLabel(value: string): LabelBuilder {
    return new LabelBuilder()
      .setLabel(this.t.goal.budgetLabel)
      .setDescription(this.t.goal.budgetHint)
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('budget')
          .setStyle(TextInputStyle.Short)
          .setMaxLength(5)
          .setValue(value)
          .setRequired(true),
      );
  }

  private static parseBudget(raw: string): number | undefined {
    const budget = Number(raw.replace(',', '.').replace('%', '').trim());
    return Number.isFinite(budget) && budget >= 1 && budget <= 100
      ? Math.round(budget * 10) / 10
      : undefined;
  }

  /** Открыть задачу: сохранить, сообщить лиду (он распоряжается бюджетом), в журнал. */
  private createGoal(
    project: Project,
    owner: { id: string; name: string },
    fields: { title: string; brief: string; budgetPct: number },
    fromLead: boolean,
  ): Goal {
    const goal = newGoal({
      id: randomUUID().slice(0, 8),
      project: project.id,
      ownerId: owner.id,
      ownerName: owner.name,
      ...fields,
    });
    // Точка отсчёта — траты агентов на момент открытия: прошлое в бюджет не попадает.
    const host = this.hostFor(project, owner.id)?.host;
    if (host?.usdPerPct) goal.usdPerPct = host.usdPerPct;
    for (const s of host?.sessions ?? [])
      if (s.costUsd !== undefined && s.harness === 'claude')
        observeCost(goal, s.name, s.costUsd, s.usdPerPct);
    this.store.putGoal(goal);
    this.notice(
      this.leadOf(project, goal.ownerId),
      [
        fromLead
          ? `✅ The owner approved the super-grant "${goal.title}": ${goal.budgetPct}% of the weekly Claude limit for everything (you and the departments).`
          : `🎯 The owner opened the task "${goal.title}". The budget is ${goal.budgetPct}% of the weekly Claude limit for everything (you and the departments).`,
        !fromLead && goal.brief ? `Spec: ${goal.brief}` : '',
        "dis-hive counts the spending from your agents' costs, not from the account-wide weekly percentage: do not check against it and do not set timers on it; you get a message at 80% and 100%. You manage the budget: a department only through spawn_department with budget_pct and a reason, the owner approves. Departments hand you results as documents; you check them and take them to the owner for review (request_review). Chat is short and rare; details go to publish_doc with screenshots and comparisons.",
      ]
        .filter(Boolean)
        .join('\n'),
      goal.ownerId,
    );
    void this.audit(
      this.t.goal.audit.opened(goal.title, goal.budgetPct, goal.ownerName, project.id),
    );
    this.scheduleOffice(project, 500);
    return goal;
  }

  private async onGoalForm(interaction: ModalSubmitInteraction, projectId: string): Promise<void> {
    const project = this.projects.get(projectId);
    if (!project) return;
    const budget = Hub.parseBudget(interaction.fields.getTextInputValue('budget'));
    if (budget === undefined) {
      await interaction.reply({
        content: this.t.goal.budgetInvalid,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (this.goalOf(project.id, interaction.user.id)) {
      await interaction.reply({
        content: this.t.goal.alreadyOpen,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const member = interaction.member as GuildMember | null;
    const goal = this.createGoal(
      project,
      { id: interaction.user.id, name: member?.displayName ?? interaction.user.username },
      {
        title: interaction.fields.getTextInputValue('title').trim(),
        brief: interaction.fields.getTextInputValue('brief').trim(),
        budgetPct: budget,
      },
      false,
    );
    await interaction.reply({
      content: this.t.goal.opened(goal.title, goal.budgetPct),
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Лид собрал задачу из разговора с владельцем — карточка супер-гранта на утверждение. */
  private async proposeGoal(
    project: Project,
    agent: AgentEntry,
    msg: Extract<ClientMessage, { t: 'goal' }>,
  ): Promise<string | undefined> {
    const leadName = this.store.lead(project.id);
    if (agent.name !== leadName)
      return `the super-grant is proposed by the project lead (${leadName ?? 'not set'})`;
    const open = this.goalOf(project.id, agent.ownerId);
    if (open)
      return `the task "${open.title}" is already open (${open.budgetPct}%): the owner adds budget with the Task button in the office, and a new task starts after this one is finished`;
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return 'the project has no channel';
    const key = randomUUID().slice(0, 8);
    this.goalProposals.set(key, {
      project: project.id,
      agent: agent.name,
      title: msg.title,
      summary: msg.summary,
      budgetPct: msg.budgetPct,
    });
    const plan = msg.plan ? this.t.goal.proposalPlan(msg.plan) : '';
    const links = msg.links.length > 0 ? `\n${msg.links.map((l) => `• ${l}`).join('\n')}` : '';
    await channel.send({
      content: this.t.goal
        .proposal(agent.name, msg.title, msg.budgetPct, agent.ownerId, msg.summary, plan, links)
        .slice(0, 1990),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`gp:${key}:ok`)
            .setLabel(this.t.goal.approveBudget(msg.budgetPct))
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`gp:${key}:edit`)
            .setLabel(this.t.goal.otherBudget)
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`gp:${key}:no`)
            .setLabel(this.t.goal.notThat)
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
      allowedMentions: { users: [agent.ownerId] },
    });
    void this.audit(this.t.goal.audit.proposed(agent.name, msg.title, msg.budgetPct));
    return undefined;
  }

  private async onGoalProposalButton(
    interaction: ButtonInteraction,
    key: string,
    action: string,
  ): Promise<void> {
    const proposal = this.goalProposals.get(key);
    const agent = this.agentFor(proposal);
    const project = proposal ? this.projects.get(proposal.project) : undefined;
    if (!proposal || !agent || !project) {
      await interaction.reply({ content: this.t.common.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== agent.ownerId) {
      await interaction.reply({
        content: this.t.common.proposalOwner(agent.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (action === 'ok') {
      await this.acceptGoalProposal(interaction, key, proposal.budgetPct, '');
      return;
    }
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`gpform:${key}:${action === 'edit' ? 'edit' : 'no'}`)
        .setTitle(action === 'edit' ? this.t.goal.modalEdit : this.t.goal.modalNo)
        .addLabelComponents(
          ...(action === 'edit' ? [this.budgetLabel(String(proposal.budgetPct))] : []),
          new LabelBuilder()
            .setLabel(action === 'edit' ? this.t.goal.commentLead : this.t.goal.commentFix)
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('comment')
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1500)
                .setRequired(action !== 'edit'),
            ),
        ),
    );
  }

  private async onGoalProposalForm(
    interaction: ModalSubmitInteraction,
    key: string,
    action: string,
  ): Promise<void> {
    const proposal = this.goalProposals.get(key);
    const agent = this.agentFor(proposal);
    if (!proposal || !agent) {
      await interaction.reply({ content: this.t.common.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    const comment = interaction.fields.getTextInputValue('comment').trim();
    if (action === 'edit') {
      const budget = Hub.parseBudget(interaction.fields.getTextInputValue('budget'));
      if (budget === undefined) {
        await interaction.reply({
          content: this.t.goal.budgetInvalid,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await this.acceptGoalProposal(interaction, key, budget, comment);
      return;
    }
    this.goalProposals.delete(key);
    this.notice(
      agent,
      `↩️ The owner did not approve the task "${proposal.title}": ${comment}\nFix it and propose again (propose_goal).`,
      agent.ownerId,
    );
    const result = this.t.goal.sentBack(interaction.user.username, comment);
    if (interaction.isFromMessage())
      await interaction.update({
        content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
        components: [],
      });
    else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
  }

  private async acceptGoalProposal(
    interaction: ButtonInteraction | ModalSubmitInteraction,
    key: string,
    budgetPct: number,
    comment: string,
  ): Promise<void> {
    const proposal = this.goalProposals.get(key);
    const agent = this.agentFor(proposal);
    const project = proposal ? this.projects.get(proposal.project) : undefined;
    if (!proposal || !agent || !project) return;
    this.goalProposals.delete(key);
    if (this.goalOf(project.id, agent.ownerId)) {
      await interaction.reply({
        content: this.t.goal.alreadyOpenShort,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const goal = this.createGoal(
      project,
      { id: agent.ownerId, name: agent.ownerName },
      { title: proposal.title, brief: proposal.summary, budgetPct },
      true,
    );
    if (comment) this.notice(agent, `The owner's comment on the task: ${comment}`, agent.ownerId);
    const result = this.t.goal.accepted(goal.budgetPct, interaction.user.username, comment);
    if (interaction.isButton() || interaction.isFromMessage())
      await interaction.update({
        content: `${interaction.message?.content ?? ''}\n\n${result}`.slice(0, 1990),
        components: [],
      });
    else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
  }

  private async onReviewButton(interaction: ButtonInteraction, key: string, verdict: string) {
    const ref = this.reviews.get(key);
    const agent = this.agentFor(ref);
    if (!ref || !agent) {
      await interaction.reply({ content: this.t.common.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== agent.ownerId) {
      await interaction.reply({
        content: this.t.common.reviewOwner(agent.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (verdict === 'ok') {
      const result = this.resolveReview(
        key,
        'ok',
        { id: interaction.user.id, name: interaction.user.username },
        '',
      );
      await interaction.update({
        content: `${interaction.message.content}\n\n${result ?? ''}`.slice(0, 1990),
        components: [],
      });
      return;
    }
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(`revform:${key}:${verdict === 'redo' ? 'redo' : 'no'}`)
        .setTitle(verdict === 'redo' ? this.t.review.modalRedo : this.t.review.modalNo)
        .addLabelComponents(
          new LabelBuilder().setLabel(this.t.review.modalLabel).setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('comment')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(1500)
              .setRequired(verdict === 'redo'),
          ),
        ),
    );
  }

  private async onReviewForm(
    interaction: ModalSubmitInteraction,
    key: string,
    verdict: 'redo' | 'no',
  ): Promise<void> {
    const result = this.resolveReview(
      key,
      verdict,
      { id: interaction.user.id, name: interaction.user.username },
      interaction.fields.getTextInputValue('comment').trim(),
    );
    if (!result) {
      await interaction.reply({ content: this.t.common.closed, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.isFromMessage())
      await interaction.update({
        content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
        components: [],
      });
    else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
  }

  private agentFor(ref: AgentRef | undefined): AgentEntry | undefined {
    return ref ? this.projects.get(ref.project)?.agents.get(ref.agent) : undefined;
  }

  private async onButton(interaction: ButtonInteraction): Promise<void> {
    if (interaction.customId.startsWith('ctl:')) return this.onAgentControl(interaction);
    if (interaction.customId.startsWith('rig:')) return this.onRigButton(interaction);
    {
      const [kind = '', key = '', value = ''] = interaction.customId.split(':');
      if (kind === 'rev') return this.onReviewButton(interaction, key, value);
      if (kind === 'gr') return this.decideGrant(interaction, key, value === 'ok');
      if (kind === 'goal') return this.onGoalButton(interaction, key, value);
      if (kind === 'gp') return this.onGoalProposalButton(interaction, key, value);
      if (kind === 'wt') return this.desk.onWorktreeButton(interaction, key, value);
    }
    if (interaction.customId === 'limits:show' || interaction.customId === 'limits:hide') {
      const show = interaction.customId === 'limits:show';
      this.store.setShareUsage(interaction.user.id, show);
      const has = this.limits.byUser.has(interaction.user.id);
      await interaction.reply({
        content: show
          ? has
            ? this.t.limits.nowShown
            : this.t.limits.nowShownWait
          : this.t.limits.nowHidden,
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
      if (what === 'goal') return this.onGoalOffice(interaction, project);
      if (what === 'goalnew') return this.onGoalManual(interaction, project);
      if (what === 'manage') return this.onManage(interaction, project);
      if (what === 'prune') return this.onPrune(interaction, project, false);
      if (what === 'pruneyes') return this.onPrune(interaction, project, true);
      if (what === 'details') {
        await interaction.reply({
          embeds: [
            new EmbedBuilder()
              .setTitle(this.t.office.detailsTitle(project.id))
              .setDescription(detailsText(this.officeAgents(project), Date.now(), this.t)),
          ],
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
        await interaction.update({ content: this.t.project.deleteCancelled, components: [] });
        return;
      }
      await interaction.update({ content: this.t.project.deleting(key), components: [] });
      // Канал, где нажали, может быть удалён вместе с проектом — итог пишем в ответ на кнопку.
      await interaction.editReply({ content: await this.deleteProject(key) });
      return;
    }
    const closed = async () => {
      await interaction.reply({ content: this.t.common.closed, flags: MessageFlags.Ephemeral });
    };
    // Отвечает только владелец агента: чужой сессией (и её подпиской) распоряжается он сам.
    const ownerOnly = async (agent: AgentEntry): Promise<boolean> => {
      if (interaction.user.id === agent.ownerId) return true;
      await interaction.reply({
        content: this.t.common.ownerAnswers(agent.ownerName),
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
        content: `${interaction.message.content}\n\n${this.t.ask.answered(answer, interaction.user.username)}`,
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
        this.t.permission.audit(allow, agent.name, request.tool, interaction.user.username),
      );
      await interaction.update({
        content: `${interaction.message.content.split('\n-#')[0]}\n${(allow ? this.t.permission.allowed : this.t.permission.denied)(interaction.user.username)}`,
        components: [],
      });
      return;
    }

    if (kind === 'stop') {
      const agent = this.agentFor({ project: key, agent: value });
      if (!agent) return closed();
      if (!(await ownerOnly(agent))) return;
      this.stopAgent(agent, interaction.user.username, 'session');
      await interaction.reply({ content: this.t.ctl.stopSentTo(agent.name) });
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
  ): Promise<Message | undefined> {
    const hook = await this.webhook(where.channel);
    let last: Message | undefined;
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
      last = sent;
    }
    // Ответ агента в треде голосового разговора — озвучиваем его голосом.
    const voice = this.voice;
    if (
      voice &&
      where.threadId &&
      where.threadId === voice.threadId &&
      voice.project.id === agent.project
    )
      if (text.trim()) void this.voiceSay(text, agent.name);
    return last;
  }

  /** Канал или тред проекта по `work|decisions|artifacts`, id или ссылке Discord. */
  private async resolveWhere(
    project: Project,
    where: string,
  ): Promise<TextChannel | AnyThreadChannel | undefined> {
    // Агент называет канал по-английски (`work`) или так, как он зовётся на сервере — на любом языке.
    const alias: Record<string, ChannelKind> = { work: 'work', artifacts: 'work' };
    for (const kind of KINDS)
      for (const name of [kind, ...inAllLanguages((m) => m.channels[kind])]) alias[name] = kind;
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

  /** Доска офиса по заголовку: на любом языке сервера (до смены языка доска была на прежнем). */
  private isOfficeBoard(title: string | null | undefined): boolean {
    return (
      !!title &&
      (title.startsWith('🏢') ||
        inAllLanguages((m) => m.office.titlePrefix).some((x) => title.startsWith(x)))
    );
  }

  /** Офис — канал из шаблона (людям только читать и жать кнопки); здесь только находим сообщение доски. */
  private async ensureOffice(project: Project): Promise<void> {
    const channel = project.office;
    if (!channel) return;
    const recent = await channel.messages.fetch({ limit: 100 });
    const board = [...recent.values()].find(
      (m) => m.author.id === this.client.user?.id && this.isOfficeBoard(m.embeds[0]?.title),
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

  /**
   * Перерисовать доску офиса. Без `delay` — обычное изменение: доску правим не чаще раза в 15 с,
   * а в срок рисуется свежее состояние, так что последнее изменение не теряется. С `delay` (мс,
   * 0 — сразу) — срочное: «ждёт ответа», «упал», агент появился или пропал, нажата кнопка.
   */
  private scheduleOffice(project: Project, delay?: number): void {
    const now = Date.now();
    if (delay !== undefined) project.officeUrgent = true;
    const due = officeDue({
      now,
      ...(project.officeEditedAt !== undefined ? { editedAt: project.officeEditedAt } : {}),
      ...(project.officeDueAt !== undefined ? { pending: project.officeDueAt } : {}),
      ...(delay !== undefined ? { delay } : {}),
    });
    if (project.officeTimer && due >= (project.officeDueAt ?? Infinity)) return;
    clearTimeout(project.officeTimer);
    project.officeDueAt = due;
    project.officeTimer = setTimeout(
      () => {
        delete project.officeTimer;
        delete project.officeDueAt;
        const urgent = project.officeUrgent === true;
        delete project.officeUrgent;
        if (project.officeBusy) {
          project.officeAgain = urgent ? 'urgent' : (project.officeAgain ?? 'calm');
          return;
        }
        project.officeBusy = true;
        void this.renderOfficeBoard(project)
          .then((edited) => {
            if (edited) project.officeEditedAt = Date.now();
          })
          .catch((error) => {
            this.log('office_error', { project: project.id, error: String(error) });
            this.scheduleOffice(project, 15_000);
          })
          .finally(() => {
            project.officeBusy = false;
            const again = project.officeAgain;
            delete project.officeAgain;
            if (again) this.scheduleOffice(project, again === 'urgent' ? 0 : undefined);
          });
      },
      Math.max(0, due - now),
    );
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

  /** Грант отдела, где работает агент (из открытых задач). */
  private grantOf(
    project: Project,
    name: string,
    goals = this.store.goals(project.id),
  ): { goal: Goal; grant: DeptGrant } | undefined {
    for (const goal of goals)
      for (const grant of goal.grants)
        if (grant.status === 'active' && teamOf(grant).includes(name)) return { goal, grant };
    return undefined;
  }

  /** Отдел агента: по гранту, иначе — как записал сервис запуска. */
  private deptOf(project: Project, name: string, goals?: Goal[]): string | undefined {
    const granted = this.grantOf(project, name, goals)?.grant.agent;
    if (granted) return granted;
    for (const host of project.hosts?.values() ?? []) {
      const session = host.sessions.find((s) => s.name === name);
      if (session?.dept) return session.dept;
    }
    return undefined;
  }

  /** Отделы из нескольких сотрудников: обращение к отделу — всем сразу. */
  private teams(project: Project): Map<string, string[]> {
    const goals = this.store.goals(project.id);
    const out = new Map<string, string[]>();
    for (const agent of project.agents.values()) {
      const dept = this.deptOf(project, agent.name, goals);
      if (dept && dept !== agent.name) out.set(dept, [...(out.get(dept) ?? []), agent.name]);
    }
    // Сотрудник с именем самого отдела (отдел вырос из одной сессии) — тоже в нём.
    for (const [dept, names] of out) if (project.agents.has(dept)) names.unshift(dept);
    return out;
  }

  /** Кто уже работает в отделе владельца: живые агенты и сессии сервиса запуска. */
  private presentIn(project: Project, dept: string, ownerId: string): string[] {
    const goals = this.store.goals(project.id);
    const names = new Set<string>();
    for (const agent of project.agents.values())
      if (
        agent.ownerId === ownerId &&
        live(agent) &&
        (agent.name === dept || this.deptOf(project, agent.name, goals) === dept)
      )
        names.add(agent.name);
    for (const s of this.hostFor(project, ownerId)?.host.sessions ?? [])
      if (s.name === dept || s.dept === dept) names.add(s.name);
    return [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  }

  private officeAgents(project: Project): OfficeAgent[] {
    const lead = this.store.lead(project.id);
    const goals = this.store.goals(project.id);
    const out: OfficeAgent[] = [...project.agents.values()].map((agent) => {
      const managed = this.hostWith(project, agent.name);
      const session = managed?.host.sessions.find((s) => s.name === agent.name);
      const effort = session?.effort;
      const background = session?.running ? session.background : undefined;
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
        ...(effort ? { effort } : {}),
        ...(background ? { background } : {}),
        ...(session?.running && session.subagents ? { subagents: session.subagents } : {}),
        ...(session?.subagentsTotal ? { subagentsTotal: session.subagentsTotal } : {}),
        dept: this.deptOf(project, agent.name, goals) ?? agent.name,
        ...(agent.review ? { review: true } : {}),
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
            dept: this.deptOf(project, session.name, goals) ?? session.name,
            managed: true,
            ...(session.model ? { model: session.model } : {}),
            ...(session.effort ? { effort: session.effort } : {}),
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
            .setPlaceholder(this.t.office.peekPlaceholder)
            .addOptions(
              agents.map((a) => ({
                label: a.name.slice(0, 100),
                value: a.name,
                description: stateText(a, now, this.t).slice(0, 100),
                emoji: STATE_ICON[effectiveState(a)],
              })),
            ),
        ),
      );
    const buttons = [
      new ButtonBuilder()
        .setCustomId(`office:launch:${project.id}`)
        .setLabel(this.t.office.launch)
        .setStyle(ButtonStyle.Primary),
    ];
    const rig = this.rigOf(project);
    if (rig && rig.rig.running === 0)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`rig:${project.id}:rig_up`)
          .setLabel(this.t.office.rigStart(rig.rig.name))
          .setStyle(ButtonStyle.Secondary),
      );
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`office:goal:${project.id}`)
        .setLabel(this.t.office.goal)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`office:details:${project.id}`)
        .setLabel(this.t.office.details)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`office:manage:${project.id}`)
        .setLabel(this.t.office.manage)
        .setStyle(ButtonStyle.Secondary),
    );
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
    return rows;
  }

  /** Нарисовать доску; `true` — правка или новое сообщение ушли в Discord. */
  private async renderOfficeBoard(project: Project): Promise<boolean> {
    const office = project.office;
    if (!office) return false;
    const rig = this.rigOf(project);
    const board = renderOffice(
      project.id,
      this.officeAgents(project),
      rig ? [rig.rig] : [],
      Date.now(),
      this.store.goals(project.id).map((goal) => goalLines(goal, this.t, true)),
      new Map(
        this.store
          .goals(project.id)
          .flatMap((goal) =>
            goal.grants
              .filter((g) => g.status === 'active')
              .map((g): [string, string] => [g.agent, grantText(goal, g, this.t)]),
          ),
      ),
      this.t,
    );
    const components = this.officeComponents(project);
    const key = JSON.stringify([board, components.map((c) => c.toJSON())]);
    if (key === project.officeKey && project.officeMessage) return false;
    const embed = new EmbedBuilder()
      .setTitle(board.title)
      .setDescription(board.description)
      .setColor(board.color)
      .setFooter({ text: this.t.office.footer });
    project.officeMessage = await updateBoard<Message>({
      current: project.officeMessage,
      edit: (message) => message.edit({ embeds: [embed], components }),
      find: async () => {
        await this.ensureOffice(project);
        return project.officeMessage;
      },
      send: () => office.send({ embeds: [embed], components }),
    });
    project.officeKey = key;
    return true;
  }

  /** Запрос подключению (агенту, адаптеру рига, сервису запуска) и ожидание ответа. */
  private controlConn(
    conn: Connection | undefined,
    agent: string,
    action: ControlAction,
    by: string,
    options: { target?: string; timeoutMs?: number } = {},
  ): Promise<ControlResult> {
    if (!conn || conn.ws.readyState !== 1)
      return Promise.resolve({ ok: false, text: this.t.ctl.notConnected });
    const reqId = randomUUID().slice(0, 12);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(reqId);
        resolve({ ok: false, text: this.t.ctl.timeout });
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
  ): Promise<ControlResult> {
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
          .setLabel(this.t.ctl.button.show)
          .setStyle(ButtonStyle.Secondary),
      );
    else
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('peek'))
          .setLabel(this.t.ctl.button.refresh)
          .setStyle(ButtonStyle.Secondary),
      );
    if (online && controls.has('keys')) {
      if (state === 'waiting' && !(dialog && dialog.options.length > 0))
        buttons.push(
          new ButtonBuilder()
            .setCustomId(id('enter'))
            .setLabel(this.t.ctl.button.enter)
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(id('escape'))
            .setLabel(this.t.ctl.button.escape)
            .setStyle(ButtonStyle.Secondary),
        );
      else if (state === 'working' || state === 'compacting')
        buttons.push(
          new ButtonBuilder()
            .setCustomId(id('escape'))
            .setLabel(this.t.ctl.button.interrupt)
            .setStyle(ButtonStyle.Secondary),
        );
    }
    if (managed && !online)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('start'))
          .setLabel(this.t.ctl.button.start)
          .setStyle(ButtonStyle.Primary),
      );
    if (managed || controls.has('restart') || (mode === 'alert' && state === 'error'))
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('restart'))
          .setLabel(this.t.ctl.button.restart)
          .setStyle(ButtonStyle.Secondary),
      );
    if (mode === 'peek' && managed && online)
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('shutdown'))
          .setLabel(this.t.ctl.button.shutdown)
          .setStyle(ButtonStyle.Danger),
      );
    if (mode === 'peek' && !online && (managed || (agent && agent.harness !== 'openrig')))
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('forget'))
          .setLabel(this.t.ctl.button.forget)
          .setStyle(ButtonStyle.Danger),
      );
    const rowsAll: Array<
      ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
    > = [...rows, new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))];
    const session = managed?.host.sessions.find((s) => s.name === name);
    if (
      mode === 'peek' &&
      session &&
      isDeptSession(sessionView(session), this.store.lead(project.id))
    )
      rowsAll.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(id('closedept'))
            .setLabel(this.t.depts.button)
            .setStyle(ButtonStyle.Danger),
        ),
      );
    if (mode === 'peek' && session)
      rowsAll.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          effortMenu(
            this.t,
            `effort:${project.id}:${name}`,
            session.harness === 'codex',
            session.effort,
            session.running ? this.t.effort.restartNote : '',
          ),
        ),
      );
    return rowsAll;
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
        content: this.t.peek.notIn(name, project.id),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!(await this.isOperator(member, project.id))) {
      await interaction.reply({
        content: this.t.peek.membersOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (update && interaction.isMessageComponent()) await interaction.deferUpdate();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const ownerId = agent?.ownerId ?? managed?.conn.invite.userId;
    const office = this.officeAgents(project).find((a) => a.name === name);
    const head = office
      ? `${STATE_ICON[effectiveState(office)]} **${name}** — ${stateText(office, Date.now(), this.t)}`
      : `**${name}**`;
    let body: string;
    if (agent?.conn) {
      const result = await this.control(agent, 'peek', interaction.user.username);
      const screen = result.text.replace(/```/g, "'''").slice(-1700) || this.t.peek.empty;
      body = `${result.note ? `-# ${result.note}\n` : ''}\`\`\`\n${screen}\n\`\`\`\n${this.t.peek.caption}`;
    } else body = managed ? this.t.peek.off : this.t.peek.manual;
    await interaction.editReply({
      content: `${head}\n${body}`.slice(0, 1990),
      components: interaction.user.id === ownerId ? this.agentButtons(project, name) : [],
      allowedMentions: { parse: [] },
    });
  }

  /** Кнопки `ctl:<проект>:<агент>:<действие>[:<аргумент>]` — под экраном и в карточках. */
  private async onAgentControl(interaction: ButtonInteraction): Promise<void> {
    const [, projectId = '', name = '', action = '', arg = ''] = interaction.customId.split(':');
    const project = this.projects.get(projectId);
    const agent = project?.agents.get(name);
    const managed = project ? this.hostWith(project, name) : undefined;
    if (!project || (!agent && !managed)) {
      await interaction.reply({ content: this.t.ctl.gone, flags: MessageFlags.Ephemeral });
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
        content: this.t.ctl.ownerOnly(agent?.ownerName ?? managed?.conn.ownerName ?? ''),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const by = interaction.user.username;
    if (action === 'closedept')
      return this.desk.onCloseDeptButton(interaction, project, name, arg === 'yes');
    const confirm =
      action === 'restart' || action === 'shutdown' || action === 'forget'
        ? this.t.ctl.confirm[action]
        : undefined;
    if (confirm && arg !== 'yes') {
      await interaction.reply({
        content: confirm.ask(name),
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
        agent.alert.done = true;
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
      void this.audit(this.t.ctl.audit.interrupt(name, by));
      await done(this.t.ctl.stopAsked(name));
      return;
    }
    if (action === 'key' && !agent?.conn && managed) {
      const result = await this.controlConn(managed.conn, name, 'key', by, { target: arg });
      const label =
        managed.host.sessions
          .find((s) => s.name === name)
          ?.dialog?.options.find((o) => o.key === arg)?.label ?? arg;
      void this.audit(this.t.ctl.audit.answerLaunch(name, label, by));
      if (!result.ok) {
        await interaction.reply({
          content: this.t.ctl.failed(result.text),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const asked = this.hostAlerts.get(`${project.id}/${name}`);
      if (asked) asked.done = true;
      await interaction.update({
        content:
          `~~${interaction.message.content.split('\n')[0]}~~\n${this.t.ctl.done(label, by)}`.slice(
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
            ? this.t.ctl.confirmed
            : this.t.ctl.cancelled;
      void this.audit(this.t.ctl.audit.answerTerminal(name, label, by));
      await done(result.ok ? this.t.ctl.done(label, by) : this.t.ctl.failed(result.text));
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (action === 'forget') {
      const result = await this.removeAgent(project, name, by);
      void this.audit(
        this.t.ctl.audit.forget(name, by, result.ok ? this.t.ctl.audit.ok : result.text),
      );
      await interaction.editReply(result.ok ? `${result.text}.` : this.t.ctl.failed(result.text));
      return;
    }
    if (managed && ['start', 'restart', 'shutdown'].includes(action)) {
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
      void this.audit(
        this.t.ctl.audit.action(action, name, by, result.ok ? this.t.ctl.audit.ok : result.text),
      );
      await interaction.editReply(result.ok ? `${result.text}.` : this.t.ctl.failed(result.text));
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
        await interaction.editReply(this.t.ctl.noRestartHere);
        return;
      }
      const result = await this.control(helper, 'restart', by, { target: name, timeoutMs: 90_000 });
      void this.audit(
        this.t.ctl.audit.restart(name, by, result.ok ? this.t.ctl.audit.ok : result.text),
      );
      await interaction.editReply(
        result.ok
          ? `${result.text || this.t.ctl.restartingDefault}.`
          : this.t.ctl.failed(result.text),
      );
      return;
    }
    await interaction.editReply(this.t.ctl.unavailable);
  }

  /** Почему на компьютере человека нельзя запускать агентов — словами языка сервера. */
  private hostWhy(info: HostInfo): string {
    const text = info.whyCode
      ? renderCode(this.t.codes, info.whyCode.code, info.whyCode.params)
      : undefined;
    return text ?? info.why ?? this.t.launch.noTmux;
  }

  /** «Запустить агента»: выбор, кого запускать (новый или выключенный). */
  private async onLaunchButton(interaction: ButtonInteraction, project: Project): Promise<void> {
    if (!(await this.isOperator(interaction.member as GuildMember | null, project.id))) {
      await interaction.reply({
        content: this.t.launch.membersOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const host = this.hostFor(project, interaction.user.id);
    if (!host) {
      await interaction.reply({
        content: this.t.launch.noHost,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!host.host.info.canLaunch) {
      await interaction.reply({
        content: this.t.launch.unavailable(this.hostWhy(host.host.info)),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const stopped = host.host.sessions.filter((s) => !s.running).slice(0, 10);
    const options = [
      { label: 'Claude Fable', value: 'claude:fable', description: this.t.launch.options.fable },
      { label: 'Claude Opus', value: 'claude:opus', description: this.t.launch.options.opus },
      { label: 'Claude Sonnet', value: 'claude:sonnet', description: this.t.launch.options.sonnet },
      { label: 'Claude Haiku', value: 'claude:haiku', description: this.t.launch.options.haiku },
      { label: 'Codex (ChatGPT)', value: 'codex:', description: this.t.launch.options.codex },
      ...stopped.map((s) => ({
        label: this.t.launch.options.again(s.name).slice(0, 100),
        value: `again:${s.name}`,
        description: this.t.launch.options.againHint,
      })),
    ];
    await interaction.reply({
      content: this.t.launch.prompt,
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`launchpick:${project.id}`)
            .setPlaceholder(this.t.launch.placeholder)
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
        content: this.t.launch.hostGone,
        components: [],
      });
      return;
    }
    if (value.startsWith('again:')) {
      const name = value.slice('again:'.length);
      await interaction.update({ content: this.t.launch.enabling(name), components: [] });
      const result = await this.controlConn(host.conn, name, 'launch', interaction.user.username, {
        target: JSON.stringify({ name, harness: 'claude' }),
        timeoutMs: 60_000,
      });
      void this.audit(
        this.t.launch.auditEnable(
          name,
          interaction.user.username,
          result.ok ? this.t.ctl.audit.ok : result.text,
        ),
      );
      await interaction.editReply({
        content: result.ok ? this.t.launch.enabled(result.text) : this.t.ctl.failed(result.text),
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
      .setTitle(this.t.launch.formTitle)
      .addLabelComponents(
        new LabelBuilder()
          .setLabel(this.t.launch.formName)
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('name')
              .setStyle(TextInputStyle.Short)
              .setMinLength(2)
              .setMaxLength(40)
              .setValue(suggestion)
              .setRequired(true),
          ),
        new LabelBuilder().setLabel(this.t.launch.formCwd).setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('cwd')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(500)
            .setPlaceholder('/Users/me/projects/game')
            .setValue(host.host.info.cwd ?? '')
            .setRequired(!host.host.info.cwd),
        ),
        new LabelBuilder()
          .setLabel(this.t.effort.formLabel)
          .setDescription(this.t.effort.formHint)
          .setStringSelectMenuComponent(
            effortMenu(this.t, 'effort', harness === 'codex').setRequired(false),
          ),
        new LabelBuilder()
          .setLabel(this.t.launch.formTask)
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('task')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(2000)
              .setRequired(false),
          ),
      );
    await interaction.showModal(modal);
  }

  private async onModal(interaction: ModalSubmitInteraction): Promise<void> {
    const [kind, projectId = '', harness = 'claude', model = ''] = interaction.customId.split(':');
    if (kind === 'goalform') return this.onGoalForm(interaction, projectId);
    if (kind === 'gpform') return this.onGoalProposalForm(interaction, projectId, harness);
    if (kind === 'revform')
      return this.onReviewForm(interaction, projectId, harness === 'redo' ? 'redo' : 'no');
    if (kind !== 'launchform') return;
    const project = this.projects.get(projectId);
    const host = project ? this.hostFor(project, interaction.user.id) : undefined;
    if (!project || !host) {
      await interaction.reply({
        content: this.t.launch.hostGone,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const name = interaction.fields.getTextInputValue('name').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(name)) {
      await interaction.reply({
        content: this.t.launch.nameInvalid(name),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (project.agents.get(name)?.conn) {
      await interaction.reply({
        content: this.t.launch.alreadyRunning(name),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const isLead = !this.store.lead(project.id);
    const effort = effortSchema.safeParse(interaction.fields.getStringSelectValues('effort')[0]);
    const request: LaunchRequest = {
      name,
      harness: harness === 'codex' ? 'codex' : 'claude',
      ...(model ? { model } : {}),
      ...(effort.success ? { effort: effort.data } : {}),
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
      this.t.launch.audit(
        name,
        `${harness}${model ? ` ${model}` : ''}${effort.success ? ` ${effort.data}` : ''}`,
        interaction.user.username,
        result.ok ? this.t.ctl.audit.ok : result.text,
      ),
    );
    await interaction.editReply(
      result.ok
        ? this.t.launch.started(
            name,
            result.text,
            isLead,
            project.channels.decisions
              ? `<#${project.channels.decisions.id}>`
              : this.t.channels.decisions,
          )
        : this.t.ctl.failed(result.text),
    );
    this.scheduleOffice(project, 1000);
  }

  /** «Управление»: действия, которые что-то останавливают, — с объяснением. */
  private async onManage(interaction: ButtonInteraction, project: Project): Promise<void> {
    const lines: string[] = [this.t.manage.interruptInfo];
    const buttons = [
      new ButtonBuilder()
        .setCustomId(`office:stopall:${project.id}`)
        .setLabel(this.t.manage.interrupt)
        .setStyle(ButtonStyle.Secondary),
    ];
    const offline = this.offlineOf(project, interaction.user.id);
    if (offline.length > 0) {
      lines.push(this.t.manage.pruneInfo(offline.join(', ').slice(0, 600)));
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`office:prune:${project.id}`)
          .setLabel(this.t.manage.prune(offline.length))
          .setStyle(ButtonStyle.Danger),
      );
    }
    const rig = this.rigOf(project);
    if (rig) {
      const running = rig.rig.running > 0;
      if (running) {
        lines.push(
          this.t.manage.rigRestartInfo(rig.rig.name),
          this.t.manage.rigDownInfo(rig.rig.name),
        );
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_restart`)
            .setLabel(this.t.manage.rigRestart(rig.rig.name))
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_down`)
            .setLabel(this.t.manage.rigDown(rig.rig.name))
            .setStyle(ButtonStyle.Danger),
        );
      } else {
        lines.push(this.t.manage.rigUpInfo(rig.rig.name));
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`rig:${project.id}:rig_up`)
            .setLabel(this.t.office.rigStart(rig.rig.name))
            .setStyle(ButtonStyle.Primary),
        );
      }
    }
    lines.push('', this.t.manage.footer);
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
        content: this.t.rig.noLink,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (interaction.user.id !== rig.conn.invite.userId) {
      await interaction.reply({
        content: this.t.rig.ownerOnly(rig.conn.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (action !== 'rig_up' && confirmed !== 'yes') {
      const busy = [...project.agents.values()].filter(
        (a) => a.conn === rig.conn && a.status?.state === 'working',
      );
      await interaction.reply({
        content: this.t.rig.ask(
          action === 'rig_down',
          rig.rig.name,
          busy.map((a) => a.name).join(', '),
        ),
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`rig:${projectId}:${action}:yes`)
              .setLabel(this.t.rig.yes(action === 'rig_down'))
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
      await interaction.reply({ content: this.t.rig.noSeats, flags: MessageFlags.Ephemeral });
      return;
    }
    if (action !== 'rig_up' && action !== 'rig_down' && action !== 'rig_restart') return;
    await interaction.reply({
      content: this.t.rig.doing(action, rig.rig.name),
      flags: MessageFlags.Ephemeral,
    });
    const result = await this.control(first, action as ControlAction, interaction.user.username, {
      timeoutMs: 10 * 60_000,
    });
    void this.audit(this.t.rig.audit(rig.rig.name, action, interaction.user.username, result.ok));
    const out = result.text.replace(/```/g, "'''").slice(-1200);
    await interaction.editReply({
      content: (result.ok ? this.t.rig.done(action, rig.rig.name) : this.t.rig.failed(out)).slice(
        0,
        1990,
      ),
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
    if (kind === 'effort') {
      await this.onEffort(interaction, action ?? '', projectId);
      return;
    }
    if (kind !== 'office' || action !== 'peek') return;
    const project = this.projects.get(projectId);
    if (!project) return;
    await this.showPeek(interaction, project, interaction.values[0] ?? '');
  }

  /** Выбор эффорта под экраном агента: `effort:<проект>:<агент>`. */
  private async onEffort(
    interaction: StringSelectMenuInteraction,
    projectId: string,
    name: string,
  ): Promise<void> {
    const project = this.projects.get(projectId);
    const managed = project ? this.hostWith(project, name) : undefined;
    if (!project || !managed) {
      await interaction.reply({ content: this.t.ctl.gone, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== managed.conn.invite.userId) {
      await interaction.reply({
        content: this.t.ctl.ownerOnly(managed.conn.ownerName),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const level = interaction.values[0] ?? '';
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await this.controlConn(managed.conn, name, 'effort', interaction.user.username, {
      target: level,
    });
    void this.audit(
      this.t.ctl.audit.effort(
        name,
        level,
        interaction.user.username,
        result.ok ? this.t.ctl.audit.ok : result.text,
      ),
    );
    await interaction.editReply(
      result.ok ? `${name}: ${result.text}.` : this.t.ctl.failed(result.text),
    );
    this.scheduleOffice(project, 2000);
  }

  private async stopMine(interaction: ButtonInteraction, projectId: string): Promise<void> {
    const project = this.projects.get(projectId);
    const member = interaction.member as GuildMember | null;
    if (!project || !(await this.isOperator(member, projectId))) {
      await interaction.reply({
        content: this.t.common.operatorsOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const targets = [...project.agents.values()].filter(
      (a) => live(a) && a.ownerId === interaction.user.id,
    );
    for (const agent of targets) this.stopAgent(agent, interaction.user.username, 'project');
    void this.audit(
      this.t.manage.audit(
        interaction.user.username,
        projectId,
        targets.map((a) => a.name).join(', '),
      ),
    );
    await interaction.reply({
      content: targets.length
        ? this.t.manage.interrupted(targets.map((a) => a.name).join(', '))
        : this.t.manage.noneOnline,
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Что агент сейчас просит у человека: вопрос в терминале или сбой. Нет просьбы — `undefined`. */
  private wantedCard(agent: AgentEntry): CardWanted | undefined {
    const status = agent.status;
    if (status?.state === 'error') return { kind: 'error', key: 'error' };
    if (status?.state !== 'waiting') return undefined;
    const key = dialogKey(status.dialog ?? { question: status.reason ?? '', options: [] });
    return { kind: 'waiting', key };
  }

  /**
   * Карточка в «решениях»: агент ждёт ответа в терминале или упал. Один вопрос — одна карточка
   * (сравниваем ключ вопроса, не текст: на экране тикает отсчёт), новый вопрос закрывает старую
   * карточку и показывает новую, пропавший — закрывает карточку после паузы (мигание экрана
   * не создаёт карточку заново). Вызовы по одному агенту идут по очереди.
   */
  private syncAlert(project: Project, agent: AgentEntry): Promise<void> {
    const run = (agent.alertChain ?? Promise.resolve())
      .then(() => this.applyAlert(project, agent))
      .catch((error) => this.log('alert_error', { error: String(error) }));
    agent.alertChain = run;
    return run;
  }

  private async applyAlert(project: Project, agent: AgentEntry): Promise<void> {
    const wanted = this.wantedCard(agent);
    const now = Date.now();
    const step = cardStep(agent.alert, wanted, now);
    const card = agent.alert;
    if (step === 'keep' && card) {
      delete card.goneAt;
      clearTimeout(agent.alertTimer);
      delete agent.alertTimer;
      return;
    }
    if (step === 'fade' && card) {
      card.goneAt ??= now;
      agent.alertTimer ??= setTimeout(
        () => {
          delete agent.alertTimer;
          void this.syncAlert(project, agent);
        },
        Math.max(1_000, card.goneAt + CARD_GRACE_MS - now + 100),
      );
      return;
    }
    if (step === 'close' || step === 'replace') await this.closeAlert(project, agent);
    if ((step === 'raise' || step === 'replace') && wanted)
      await this.sendAlert(project, agent, wanted);
  }

  /** Снять карточку: кнопки убрать, сообщение зачеркнуть («продолжил работу»). */
  private async closeAlert(project: Project, agent: AgentEntry): Promise<void> {
    clearTimeout(agent.alertTimer);
    delete agent.alertTimer;
    const alert = agent.alert;
    if (!alert) return;
    delete agent.alert;
    // Человек уже ответил кнопкой: сообщение обновлено, второй раз его не трогаем.
    if (alert.done) return;
    const channel = project.channels.decisions ?? project.channels.work;
    const message = await channel?.messages.fetch(alert.id).catch(() => null);
    if (message)
      await message.edit({
        content: `~~${message.content.split('\n')[0]}~~\n${this.t.alert.resumed}`,
        components: [],
        allowedMentions: { parse: [] },
      });
  }

  private async sendAlert(project: Project, agent: AgentEntry, wanted: CardWanted): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return;
    const dialog = agent.status?.dialog;
    const body = dialog?.question || reasonText(agent.status, this.t) || '';
    const head =
      wanted.kind === 'waiting'
        ? this.t.alert.waiting(agent.name, agent.ownerId)
        : this.t.alert.crashed(agent.name, agent.ownerId);
    const sent = await channel.send({
      content: cardText(head, body, this.t.alert.clipped),
      components: this.agentButtons(project, agent.name, 'alert'),
      allowedMentions: { users: [agent.ownerId] },
    });
    agent.alert = { id: sent.id, kind: wanted.kind, key: wanted.key };
    void this.audit(this.t.alert.audit(wanted.kind === 'waiting', agent.name, project.id));
  }

  /** Карточки вопросов сессий, которые ещё не подключились (доверие папке и т.п.). */
  private readonly hostAlerts = new Map<
    string,
    { id: string; key: string; goneAt?: number; done?: boolean; timer?: NodeJS.Timeout }
  >();

  /**
   * Вопросы сессий сервиса запуска, пока агент не подключился: те же правила, что у карточек
   * агентов. Сессию читаем из состояния проекта в момент вызова — так же срабатывает и таймер.
   */
  private async hostDialogs(project: Project, conn: Connection): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return;
    const sessions = project.hosts?.get(conn)?.sessions ?? [];
    const prefix = `${project.id}/`;
    const names = new Set([
      ...sessions.map((s) => s.name),
      ...[...this.hostAlerts.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length)),
    ]);
    for (const name of names) {
      const key = `${prefix}${name}`;
      const session = sessions.find((s) => s.name === name);
      const dialog = project.agents.get(name)?.conn ? undefined : session?.dialog;
      const shown = this.hostAlerts.get(key);
      const wanted: CardWanted | undefined = dialog
        ? { kind: 'waiting', key: dialogKey(dialog) }
        : undefined;
      const step = cardStep(shown && { kind: 'waiting', ...shown }, wanted, Date.now());
      if (step === 'keep' && shown) {
        delete shown.goneAt;
        clearTimeout(shown.timer);
        delete shown.timer;
      } else if (step === 'fade' && shown) {
        shown.goneAt ??= Date.now();
        shown.timer ??= setTimeout(
          () => {
            delete this.hostAlerts.get(key)?.timer;
            void this.hostDialogs(project, conn).catch((error) =>
              this.log('alert_error', { error: String(error) }),
            );
          },
          Math.max(1_000, shown.goneAt + CARD_GRACE_MS - Date.now() + 100),
        );
      } else if (step === 'close' || step === 'replace') {
        if (shown) {
          clearTimeout(shown.timer);
          this.hostAlerts.delete(key);
          const message = shown.done
            ? null
            : await channel.messages.fetch(shown.id).catch(() => null);
          if (message?.components.length)
            await message.edit({
              content: `~~${message.content.split('\n')[0]}~~\n${this.t.alert.answered}`,
              components: [],
              allowedMentions: { parse: [] },
            });
        }
      }
      if ((step === 'raise' || step === 'replace') && dialog && wanted) {
        const buttons = dialog.options.slice(0, 5).map((o, i) =>
          new ButtonBuilder()
            .setCustomId(`ctl:${project.id}:${name}:key:${o.key}`)
            .setLabel(o.label.slice(0, 80))
            .setStyle(i === 0 ? ButtonStyle.Secondary : ButtonStyle.Primary),
        );
        const sent = await channel.send({
          content: cardText(
            this.t.alert.starting(name, conn.invite.userId),
            dialog.question,
            this.t.alert.clipped,
          ),
          components: buttons.length
            ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)]
            : [],
          allowedMentions: { users: [conn.invite.userId] },
        });
        this.hostAlerts.set(key, { id: sent.id, key: wanted.key });
      }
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
      if (invited.has(member.id) && !has) await member.roles.add(role, this.t.reasons.member);
      else if (!invited.has(member.id) && has)
        await member.roles.remove(role, this.t.reasons.memberGone);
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

  /** Доска лимитов в канале; лишние копии убираем. */
  private async findLimitsBoard(channel: TextChannel): Promise<Message | undefined> {
    const recent = await channel.messages.fetch({ limit: 100 });
    const [board, ...extra] = [...recent.values()].filter(
      (m) =>
        m.author.id === this.client.user?.id &&
        inAllLanguages((x) => x.limits.titlePrefix).some((prefix) => m.content.startsWith(prefix)),
    );
    for (const message of extra) await message.delete().catch(() => undefined);
    return board;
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
      this.t,
    );
    const components = [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId('limits:show')
          .setLabel(this.t.limits.show)
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId('limits:hide')
          .setLabel(this.t.limits.hide)
          .setStyle(ButtonStyle.Secondary),
      ),
    ];
    if (content === this.limits.key && this.limits.message) return;
    const body = { content, components, allowedMentions: { parse: [] } };
    this.limits.message = await updateBoard<Message>({
      current: this.limits.message,
      edit: (message) => message.edit(body),
      find: () => this.findLimitsBoard(channel),
      send: () => channel.send(body),
    });
    this.limits.key = content;
  }

  private async audit(text: string): Promise<void> {
    await this.journal
      ?.send({ content: `${text}`.slice(0, 1900), allowedMentions: { parse: [] } })
      .catch(() => undefined);
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const pending = { alive: true };
    const timer = setTimeout(() => ws.close(4001, 'no hello'), 10_000);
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
        ws.close(4001, 'hello first');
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
          if (agent.retired) this.forgetAgent(conn.project, name, 'closed');
        }
      }
      conn.project.rigs?.delete(conn);
      conn.project.hosts?.delete(conn);
      this.forgetLater(conn.project, [...conn.agents]);
      this.scheduleOffice(conn.project, 0);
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
        ws.send(JSON.stringify({ t: 'error', message: 'token rejected', fatal: true }));
      ws.close(4003, 'token rejected');
      this.log('hello_rejected', {});
      return;
    }
    // Подпись агентов — ник в Discord, а не имя токена («owner» у выданных из CLI).
    const member = await this.guild?.members.fetch(invite.userId).catch(() => null);
    const ownerName = member?.displayName ?? invite.userName;
    const conn: Connection = { ws, invite, project, agents: new Set(), alive: true, ownerName };
    if (hello.host)
      (project.hosts ??= new Map()).set(conn, {
        info: hello.host,
        sessions: [],
        since: Date.now(),
      });
    this.connections.set(ws, conn);
    const hands: string[] = [];
    for (const original of hello.agents) {
      if (original.attach) {
        const target = project.agents.get(original.name);
        if (!target || target.ownerId !== invite.userId) {
          this.send(conn, {
            t: 'error',
            message: `there is no agent ${original.name} for ${invite.userName}: "hands" attach to an existing one (is the rig adapter running?)`,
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
          message: `the name ${decl.name} is taken by an agent of ${existing.ownerName}`,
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
        // Переподключение — тот же агент: ответ, приёмка и лимит чата не сбрасываются.
        ...(existing?.pending ? { pending: existing.pending } : {}),
        ...(existing?.posts ? { posts: existing.posts } : {}),
        ...(existing?.review ? { review: existing.review } : {}),
        ...(existing?.docs ? { docs: existing.docs } : {}),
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
      lang: this.lang,
    });
    this.log('hello', { project: project.id, user: invite.userId, agents: [...conn.agents] });
    this.scheduleOffice(project, 0);
  }

  private owns(conn: Connection, agent: string): AgentEntry {
    const entry = conn.project.agents.get(agent);
    if (!entry || (entry.conn !== conn && !entry.hands?.has(conn)))
      throw new Error(`agent ${agent} is not declared in this connection`);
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
        const voice = this.voice;
        const place = msg.channel
          ? { answer: false, consume: false }
          : replyPlace({
              replyTo: msg.replyTo,
              replyThread: msg.replyTo
                ? (this.messageThread.get(msg.replyTo) ?? this.threadOfMessage(msg.replyTo))
                : undefined,
              pending: agent.pending,
              liveVoiceThread: voice?.project.id === project.id ? voice.threadId : undefined,
              now: Date.now(),
            });
        // Служебные фразы адаптера рига приходят кодом: на языке сервера, а `text` — запасной вариант.
        const said =
          (msg.notice ? renderCode(this.t.codes, msg.notice.code, msg.notice.params) : undefined) ??
          msg.text;
        const tail = msg.tail
          ? renderCode(this.t.codes, msg.tail.code, msg.tail.params)
          : undefined;
        const text = tail ? `${said}\n${tail}`.trim() : said;
        const refusal = this.chatRefusal(agent, text, place.answer);
        if (refusal) {
          this.send(conn, { t: 'ack', of: 'post', ok: false, error: refusal });
          return;
        }
        if (place.consume) delete agent.pending;
        const channel =
          project.channels[msg.channel === 'decisions' ? 'decisions' : 'work'] ??
          project.channels.work;
        if (!channel) throw new Error(this.t.common.noProjectChannel);
        const threadId = 'threadId' in place ? place.threadId : undefined;
        await this.postAs(agent, text, threadId ? { channel, threadId } : { channel }, msg.files);
        this.send(conn, { t: 'ack', of: 'post', ok: true });
        return;
      }
      case 'ask': {
        const agent = this.owns(conn, msg.agent);
        const channel = project.channels.decisions ?? project.channels.work;
        if (!channel) throw new Error(this.t.common.noProjectChannel);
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
          content: this.t.ask.head(agent.name, agent.ownerId, msg.question),
          components: [row],
          allowedMentions: { users: [agent.ownerId] },
        });
        this.send(conn, { t: 'ack', of: 'ask', ok: true });
        return;
      }
      case 'permission': {
        const agent = this.owns(conn, msg.agent);
        const channel = project.channels.decisions ?? project.channels.work;
        if (!channel) throw new Error(this.t.common.noProjectChannel);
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
            .setLabel(this.t.permission.allow)
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`perm:${key}:deny`)
            .setLabel(this.t.permission.deny)
            .setStyle(ButtonStyle.Secondary),
        );
        const preview = msg.preview
          ? `\n\`\`\`\n${msg.preview.replace(/```/g, "'''").slice(0, 1200)}\n\`\`\``
          : '';
        await channel.send({
          content:
            `${this.t.permission.head(agent.name, agent.ownerId, msg.description || msg.tool, preview)}\n-# ${this.t.permission.hint}`.slice(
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
        const team = this.teams(project).get(msg.to);
        const names = (team ?? [msg.to]).filter((name) => name !== from.name);
        const held: string[] = [];
        const offline: string[] = [];
        let sent = 0;
        for (const name of names) {
          const to = project.agents.get(name);
          if (!to) throw new Error(`there is no agent ${name}`);
          const refusal =
            to.ownerId !== from.ownerId && !to.open
              ? `${to.name} is an agent of ${to.ownerName}: only its owner gives it tasks. To share information, use send_note.`
              : this.budgetHold(project, to);
          if (refusal) {
            held.push(refusal);
            continue;
          }
          const delivered = this.deliver(to, {
            id: `bus-${randomUUID()}`,
            kind: 'agent',
            author: from.name,
            authorId: from.ownerId,
            text: team ? `(to the whole department ${msg.to}) ${msg.text}` : msg.text,
            channel: 'bus',
          });
          sent += 1;
          if (!delivered) offline.push(name);
        }
        if (sent === 0) {
          this.send(conn, {
            t: 'ack',
            of: 'send',
            ok: false,
            error: held[0] ?? `there is nobody in department ${msg.to} except you`,
          });
          return;
        }
        await this.mirrorMail(project, from, names, msg.to, msg.text);
        this.send(conn, {
          t: 'ack',
          of: 'send',
          ok: true,
          ...(offline.length > 0 ? { error: `offline, queued: ${offline.join(', ')}` } : {}),
        });
        return;
      }
      case 'note': {
        const from = this.owns(conn, msg.agent);
        const to = project.agents.get(msg.to);
        if (!to) throw new Error(`there is no agent ${msg.to}`);
        const delivered = this.deliver(to, {
          id: `note-${randomUUID()}`,
          kind: 'note',
          author: `${from.name} · ${from.ownerName}`,
          authorId: from.ownerId,
          text: msg.text,
          channel: 'note',
        });
        await this.mirror(from, this.t.docs.mirrorNote(to.name, msg.text));
        this.send(conn, {
          t: 'ack',
          of: 'note',
          ok: true,
          ...(delivered ? {} : { error: 'the addressee is offline, queued' }),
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
                error: `could not find "${msg.where}" in project ${project.id} (work|decisions|docs, a thread id or a link)`,
                messages: [],
              },
        );
        return;
      }
      case 'archive': {
        const agent = this.owns(conn, msg.agent);
        if (conn.invite.role === 'reader') throw new Error('a reader cannot archive threads');
        const archived: string[] = [];
        const failed: Array<{ id: string; error: string }> = [];
        for (const id of msg.threadIds) {
          try {
            const thread = await this.client.channels.fetch(id);
            if (
              !thread?.isThread() ||
              this.locate(thread.id, thread.parentId)?.project.id !== project.id
            )
              throw new Error('not a thread of this project');
            if (this.voice?.threadId === id) throw new Error('a voice conversation is in progress');
            await thread.setArchived(true, this.t.reasons.archive(agent.name, msg.reason ?? ''));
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
      case 'doc': {
        const agent = this.owns(conn, msg.agent);
        const result = await this.publishDoc(project, agent, msg).catch((error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        }));
        this.send(conn, { t: 'reply', reqId: msg.reqId, ...result });
        return;
      }
      case 'review': {
        const agent = this.owns(conn, msg.agent);
        await this.requestReview(project, agent, msg);
        this.send(conn, { t: 'ack', of: 'review', ok: true });
        return;
      }
      case 'goal': {
        const agent = this.owns(conn, msg.agent);
        const error = await this.proposeGoal(project, agent, msg);
        this.send(
          conn,
          error ? { t: 'ack', of: 'goal', ok: false, error } : { t: 'ack', of: 'goal', ok: true },
        );
        return;
      }
      case 'grant': {
        const agent = this.owns(conn, msg.agent);
        const error = await this.requestGrant(project, agent, msg);
        this.send(
          conn,
          error ? { t: 'ack', of: 'grant', ok: false, error } : { t: 'ack', of: 'grant', ok: true },
        );
        return;
      }
      case 'status': {
        let urgent = false;
        for (const status of msg.agents) {
          const agent = project.agents.get(status.agent);
          if (!agent || agent.conn !== conn) continue;
          const before = agent.status?.state;
          const wasLive = live(agent);
          agent.status = status;
          agent.statusAt = Date.now();
          // Место рига включилось — отдать то, что ждало в очереди.
          if (!wasLive && live(agent))
            for (const queued of agent.queue.splice(0))
              this.send(conn, { t: 'deliver', agent: agent.name, msg: queued });
          urgent ||= statusUrgent(before, status.state, wasLive, live(agent));
          void this.syncAlert(project, agent);
        }
        if (msg.rig)
          (project.rigs ??= new Map()).set(conn, {
            ...msg.rig,
            owner:
              [...conn.agents].map((n) => project.agents.get(n)?.ownerName).find(Boolean) ??
              conn.invite.userName,
          });
        this.scheduleOffice(project, urgent ? 0 : undefined);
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
        if (!host) throw new Error('sessions come only from the launch service');
        const before = host.sessions;
        host.sessions = msg.sessions;
        this.dropRetired(project, conn, before);
        if (msg.usdPerPct) host.usdPerPct = msg.usdPerPct;
        this.scheduleOffice(project, sessionsUrgent(before, msg.sessions) ? 0 : undefined);
        await this.observeGoals(conn.invite.userId, project.id, msg.sessions, msg.usdPerPct);
        await this.hostDialogs(project, conn).catch((error) =>
          this.log('alert_error', { error: String(error) }),
        );
        // Сервис запуска снова на связи — довести закрытия, которые его ждали.
        void this.desk.closer.tick();
        return;
      }
      case 'retire': {
        const agent = this.owns(conn, msg.agent);
        const result = this.desk.retireByLead(project, agent, msg.name);
        this.send(conn, {
          t: 'reply',
          reqId: msg.reqId,
          ok: result.ok,
          ...(result.ok ? { text: result.text } : { error: result.text }),
        });
        return;
      }
      case 'control_result': {
        const pending = this.pendingControls.get(msg.reqId);
        if (!pending || pending.conn !== conn) return;
        this.pendingControls.delete(msg.reqId);
        const say = (
          coded: { code: string; params: Record<string, string | number> } | undefined,
        ) => (coded ? renderCode(this.t.codes, coded.code, coded.params) : undefined);
        const note = say(msg.note);
        pending.resolve({
          ok: msg.ok,
          text: say(msg.result) ?? msg.text,
          ...(note ? { note } : {}),
          ...(msg.closed ? { closed: msg.closed } : {}),
        });
        return;
      }
      case 'hello':
        return;
    }
  }

  /**
   * Переписка агентов видна людям: между отделами — в чате, внутри отдела — в его треде, чтобы
   * рабочий разговор сотрудников не забивал чат.
   */
  private async mirrorMail(
    project: Project,
    from: AgentEntry,
    names: string[],
    to: string,
    text: string,
  ): Promise<void> {
    const line = `→ **${to}**: ${text}`;
    const own = this.grantOf(project, from.name);
    const work = project.channels.work;
    const team = own ? teamOf(own.grant) : [];
    if (!own || !work || team.length < 2 || !names.every((name) => team.includes(name)))
      return this.mirror(from, line);
    const key = `${own.goal.id}/${own.grant.agent}`;
    let threadId = own.grant.threadId;
    try {
      if (!threadId) {
        threadId = await (this.deptThreads[key] ??= this.openDeptThread(work, own.grant).finally(
          () => {
            delete this.deptThreads[key];
          },
        ));
        this.saveDeptThread(own.goal.id, own.grant.agent, threadId);
      }
      await this.postAs(from, line.slice(0, 1900), { channel: work, threadId });
    } catch (error) {
      this.log('dept_thread_error', { dept: own.grant.agent, error: String(error) });
      // Тред удалили — следующий разговор откроет новый; доставку адресатам это не задевает.
      if ([10003, 10008].includes(Number((error as { code?: unknown }).code)))
        this.saveDeptThread(own.goal.id, own.grant.agent, undefined);
    }
  }

  private async openDeptThread(work: TextChannel, grant: DeptGrant): Promise<string> {
    const head = await work.send({
      content: this.t.docs.teamThreadHead(grant.agent, this.t.office.people(teamOf(grant).length)),
      allowedMentions: { parse: [] },
    });
    const thread = await head.startThread({
      name: this.t.docs.teamThreadName(grant.agent).slice(0, 90),
    });
    return thread.id;
  }

  /** Пока ждали Discord, траты в задаче могли обновиться — пишем в свежую копию. */
  private saveDeptThread(goalId: string, dept: string, threadId: string | undefined): void {
    const goal = this.store.goals().find((g) => g.id === goalId);
    const grant = goal?.grants.find((g) => g.agent === dept && g.status === 'active');
    if (!goal || !grant) return;
    if (threadId) grant.threadId = threadId;
    else delete grant.threadId;
    this.store.putGoal(goal);
  }

  /** Сообщение агента агенту видно людям: в последнем треде отправителя или в -work. */
  private async mirror(from: AgentEntry, text: string): Promise<void> {
    const work = this.projects.get(from.project)?.channels.work;
    if (!work) return;
    // Людям — суть, не простыня: полный текст получает адресат.
    const short = text.length > 240 ? `${text.slice(0, 240).trimEnd()}…` : text;
    await this.postAs(from, short, { channel: work });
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
