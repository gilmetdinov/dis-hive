import type { AddressInfo } from 'node:net';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { WebSocketServer } from 'ws';
import { onCommand } from './command-handlers.js';
import { DeptDesk } from './dept-desk.js';
import { trafficKind } from './discord-io.js';
import { controlConn, forgetAgent } from './agent-control.js';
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
import { createVolatile } from './volatile.js';
import { audit } from './discord-io.js';
import { heartbeat, onConnection } from './ws-server.js';

/**
 * Hub: сборка частей, запуск и остановка. Вся работа — в модулях, которые получают общий
 * контекст `HubCtx` явно: гильдия (`guild-setup`), сообщения людей (`inbound`), команды и кнопки
 * (`command-handlers`, `buttons`), WebSocket агентов (`ws-server`, `ws-chat`, `ws-state`),
 * офис, карточки, студия и голос — см. модули рядом.
 */
export class Hub {
  private readonly ctx: HubCtx;
  private wss?: WebSocketServer;

  constructor(options: HubOptions) {
    const store = new Store(options.stateFile);
    const lang = store.initLanguage(options.projects.length > 0);
    const projects = new Map<string, Project>();
    for (const id of new Set([...options.projects, ...store.projects()]))
      projects.set(id, { id, channels: {}, agents: new Map() });
    const log: HubCtx['log'] =
      options.log ??
      ((event, data) =>
        console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data })));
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
      mem: createVolatile(),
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
  }

  async start(): Promise<void> {
    const { ctx } = this;
    const { client, log } = ctx;
    client.once(
      Events.ClientReady,
      () =>
        void onReady(ctx).catch((error) => {
          log('fatal', { error: String(error) });
          process.exit(1);
        }),
    );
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
    client.rest.on('response', (request, response) => {
      if (response.status < 300) ctx.traffic.record(request.method, request.path);
    });
    setInterval(() => {
      const traffic = ctx.traffic.drain();
      if (traffic) log('discord_traffic', { perMinute: trafficLog(traffic) });
    }, 60_000).unref();
    await client.login(ctx.options.token);

    const wss = new WebSocketServer({
      port: ctx.options.port,
      host: '127.0.0.1',
      // Вложения агентов (до 5 файлов по 8 МБ, base64) идут тем же сокетом.
      maxPayload: 64 * 1024 * 1024,
    });
    this.wss = wss;
    wss.on('connection', (ws, req) => onConnection(ctx, ws, req));
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    setInterval(() => heartbeat(ctx), 30_000).unref();
    ctx.desk.start();
    // Офис: «свободен N мин» стареет — перерисовка раз в минуту (без изменений не трогаем).
    setInterval(() => {
      for (const project of ctx.projects.values()) scheduleOffice(ctx, project);
    }, 60_000).unref();
    log('listening', { port: (wss.address() as AddressInfo).port });
  }

  async stop(): Promise<void> {
    this.ctx.renamer.stop();
    this.wss?.close();
    await this.ctx.client.destroy();
  }
}
