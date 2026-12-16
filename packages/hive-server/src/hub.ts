import type { AddressInfo } from 'node:net';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { WebSocketServer } from 'ws';
import { onCommand } from './command-handlers.js';
import { DeptDesk } from './dept-desk.js';
import { trafficKind } from './discord-io.js';
import { controlConn, forgetAgent, forgetLater } from './agent-control.js';
import { onButton, onModal, onSelect } from './buttons.js';
import { notice } from './delivery.js';
import { onReady, renameTargets, tidyRoles } from './guild-setup.js';
import type { HubCtx } from './hub-ctx.js';
import { live, type HubOptions, type Project } from './hub-types.js';
import { messages } from './i18n/index.js';
import { onMessage } from './inbound.js';
import { scheduleOffice } from './office-board.js';
import { ChannelRenamer } from './rename.js';
import { hostFor, hostWith, leadOf } from './roster.js';
import { Store } from './store.js';
import { TrafficMeter, trafficLog } from './traffic.js';
import { onVoiceState } from './voice-session.js';
import { createVolatile, restoreVolatile, runtimeFile, stopSaving } from './volatile.js';
import { audit } from './discord-io.js';
import { heartbeat, onConnection } from './ws-server.js';
import { EXIT_CONFIG, describeError, safely } from './process-guard.js';
import {
  type BackoffOptions,
  FatalStartupError,
  Sleeper,
  fatalCloseMessage,
  retryStartup,
} from './startup.js';
import { ConnectionGate, DEFAULT_WS_LIMITS, clientAddress, type WsLimits } from './ws-limits.js';

/**
 * Hub: сборка частей, запуск и остановка. Вся работа — в модулях, которые получают общий
 * контекст `HubCtx` явно: гильдия (`guild-setup`), сообщения людей (`inbound`), команды и кнопки
 * (`command-handlers`, `buttons`), WebSocket агентов (`ws-server`, `ws-chat`, `ws-state`),
 * офис, карточки, студия и голос — см. модули рядом.
 */
export class Hub {
  private readonly ctx: HubCtx;
  private wss?: WebSocketServer;
  private readonly gate: ConnectionGate;
  private readonly sleeper = new Sleeper();
  private failed = false;
  /** Агенты, поднятые с диска: не вернутся за обычный срок — забываются, как любые отключившиеся. */
  private restored: Map<Project, string[]>;
  /**
   * Что делать, когда запуск не лечится повтором (неверный токен, не включены intents, бот не на
   * сервере): сообщение человеку и выход. CLI подменяет это на остановку с сохранением состояния.
   */
  onFatal: (error: FatalStartupError) => void = (error) => {
    this.ctx.log('fatal', { message: error.message });
    console.error(error.message);
    process.exit(EXIT_CONFIG);
  };

  /** Паузы повторов запуска (в тестах короткие). */
  private readonly retry: BackoffOptions;

  constructor(
    options: HubOptions,
    extras: { limits?: Partial<WsLimits>; retry?: BackoffOptions } = {},
  ) {
    this.gate = new ConnectionGate({ ...DEFAULT_WS_LIMITS, ...extras.limits });
    this.retry = extras.retry ?? {};
    const log: HubCtx['log'] =
      options.log ??
      ((event, data) =>
        console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data })));
    const store = new Store(options.stateFile, { log });
    const lang = store.initLanguage(options.projects.length > 0);
    const projects = new Map<string, Project>();
    for (const id of new Set([...options.projects, ...store.projects()]))
      projects.set(id, { id, channels: {}, agents: new Map() });
    const client = (options.clientFactory ?? ((clientOptions) => new Client(clientOptions)))({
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
      rest: { rejectOnRateLimit: (data) => ctx.renamer.rejects(data) },
    });
    const ctx: HubCtx = {
      options,
      client,
      store,
      log,
      projects,
      connections: new Map(),
      traffic: new TrafficMeter((channel) => trafficKind(ctx, channel)),
      renamer: new ChannelRenamer({
        targets: () => renameTargets(ctx),
        reason: () => ctx.t.reasons.language,
        log: (event, data) => log(event, data),
      }),
      desk: new DeptDesk({
        t: () => ctx.t,
        store,
        client,
        projects,
        live: (agent) => live(agent),
        hostFor: (project, userId) => hostFor(project, userId),
        hostWith: (project, name) => hostWith(project, name),
        controlConn: (conn, agent, action, by, controlOptions) =>
          controlConn(ctx, conn, agent, action, by, controlOptions),
        notice: (agent, text, authorId) => notice(agent, text, authorId),
        leadOf: (project, ownerId) => leadOf(ctx, project, ownerId),
        forgetAgent: (project, name, why) => forgetAgent(ctx, project, name, why),
        scheduleOffice: (project, delay) => scheduleOffice(ctx, project, delay),
        audit: (text) => audit(ctx, text),
        log: (event, data) => log(event, data),
        tidyRoles: (depts) => tidyRoles(ctx, depts),
      }),
      mem: createVolatile(runtimeFile(options.stateFile)),
      limits: { byUser: new Map() },
      voice: {},
      hostAlerts: new Map(),
      controls: new Map(),
      webhooks: new Map(),
      deptThreads: {},
      lang,
      t: messages(lang),
    };
    this.ctx = ctx;
    // Рестарт незаметен: почта, вопросы, карточки и связи сообщений — с диска.
    this.restored = restoreVolatile(ctx);
  }

  async start(): Promise<void> {
    const { ctx } = this;
    const { client, log } = ctx;
    for (const [project, names] of this.restored) forgetLater(ctx, project, names);
    this.restored.clear();
    client.once(Events.ClientReady, () => void this.whenReady());
    // Без этих обработчиков ошибка соединения с Discord роняет весь процесс.
    client.on(Events.Error, (error) => log('discord_error', describeError(error)));
    client.on(Events.ShardError, (error, shard) =>
      log('discord_shard_error', { shard, ...describeError(error) }),
    );
    client.on(Events.ShardDisconnect, (event, shard) => {
      const fatal = fatalCloseMessage(event.code);
      if (fatal) this.fail(new FatalStartupError(fatal));
      else log('discord_disconnect', { shard, code: event.code });
    });
    client.on(
      Events.MessageCreate,
      (message) =>
        void onMessage(ctx, message).catch((error) =>
          log('message_error', { error: String(error) }),
        ),
    );
    client.on(
      Events.VoiceStateUpdate,
      (before, after) =>
        void onVoiceState(ctx, before, after).catch((error) =>
          log('voice_error', { error: String(error) }),
        ),
    );
    client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand())
        void onCommand(ctx, interaction).catch((error) =>
          log('command_error', { error: String(error) }),
        );
      else if (interaction.isButton())
        void onButton(ctx, interaction).catch((error) =>
          log('button_error', { error: String(error) }),
        );
      else if (interaction.isStringSelectMenu())
        void onSelect(ctx, interaction).catch((error) =>
          log('select_error', { error: String(error) }),
        );
      else if (interaction.isModalSubmit())
        void onModal(ctx, interaction).catch((error) =>
          log('modal_error', { error: String(error) }),
        );
    });
    // Каждое отправленное, поправленное и удалённое сообщение — в счётчик, раз в минуту в лог.
    client.rest.on(
      'response',
      safely(log, 'traffic_error', (request, response) => {
        if (response.status < 300) ctx.traffic.record(request.method, request.path);
      }),
    );
    setInterval(
      safely(log, 'traffic_error', () => {
        const traffic = ctx.traffic.drain();
        if (traffic) log('discord_traffic', { perMinute: trafficLog(traffic) });
      }),
      60_000,
    ).unref();
    // Сеть или Discord недоступны — ждём с нарастающей паузой; неверный токен или intents — исключение с пояснением.
    const loggedIn = await retryStartup(
      async () => {
        await client.login(ctx.options.token);
      },
      { phase: 'login', sleeper: this.sleeper, log, ...this.retry },
    );
    if (!loggedIn) return;

    const limits = this.gate.limits;
    const wss = new WebSocketServer({
      port: ctx.options.port,
      host: '127.0.0.1',
      // До входа — малый предел сообщения; после `hello` ws-server поднимает его под вложения агентов.
      maxPayload: limits.preAuthMaxBytes,
      verifyClient: (info, done) => {
        const refusal = this.gate.check(clientAddress(info.req));
        if (refusal)
          done(false, 429, 'Too Many Requests', {
            'Retry-After': String(Math.ceil(refusal.retryAfterMs / 1000)),
          });
        else done(true);
      },
    });
    this.wss = wss;
    wss.on('connection', (ws, req) => {
      try {
        onConnection(ctx, ws, req, this.gate);
      } catch (error) {
        log('connection_error', describeError(error));
        ws.terminate();
      }
    });
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', resolve);
      wss.once('error', reject);
    });
    wss.on('error', (error) => log('wss_error', describeError(error)));
    setInterval(() => heartbeat(ctx), 30_000).unref();
    ctx.desk.start();
    // Офис: «свободен N мин» стареет — перерисовка раз в минуту (без изменений не трогаем).
    setInterval(
      safely(log, 'office_error', () => {
        for (const project of ctx.projects.values()) scheduleOffice(ctx, project);
      }),
      60_000,
    ).unref();
    log('listening', { port: (wss.address() as AddressInfo).port });
  }

  /** Бот подключился: готовим сервер Discord; временный сбой — повтор, неисправимый — `onFatal`. */
  private async whenReady(): Promise<void> {
    const { ctx } = this;
    try {
      await retryStartup(() => onReady(ctx), {
        phase: 'ready',
        sleeper: this.sleeper,
        log: ctx.log,
        ...this.retry,
      });
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.onFatal(error instanceof FatalStartupError ? error : new FatalStartupError(String(error)));
  }

  async stop(): Promise<void> {
    this.sleeper.stop();
    this.ctx.renamer.stop();
    // Оперативное состояние — на диск до закрытия соединений: следующий Hub продолжит с него.
    stopSaving(this.ctx, true);
    // Клиентам — «сервер останавливается» (они переподключатся сами), а не тишина и таймаут.
    for (const ws of this.wss?.clients ?? []) {
      try {
        ws.close(1001, 'hub stopping');
      } catch {
        ws.terminate();
      }
    }
    this.wss?.close();
    await this.ctx.client.destroy();
  }
}
