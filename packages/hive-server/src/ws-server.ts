/** WebSocket-сервер агентов: подключение, приветствие по токену и разбор сообщений по типам. */
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { ensureMentionableRole } from 'discord';
import { WIRE_VERSION, parseClientMessage, type ClientMessage } from './wire.js';
import { listing, send } from './delivery.js';
import { forgetAgent, forgetLater, onControlResult } from './agent-control.js';
import { scheduleOffice } from './office-board.js';
import {
  onArchive,
  onAsk,
  onDoc,
  onGoal,
  onGrant,
  onHistory,
  onNote,
  onPermission,
  onPost,
  onReview,
  onSend,
  onThreads,
} from './ws-chat.js';
import { onRetire, onSessions, onStatus } from './ws-state.js';
import { onUsage } from './limits-panel.js';
import type { AgentEntry, Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export function onConnection(ctx: HubCtx, ws: WebSocket, req: IncomingMessage): void {
  const pending = { alive: true };
  const timer = setTimeout(() => ws.close(4001, 'no hello'), 10_000);
  ws.on('pong', () => {
    pending.alive = true;
    const conn = ctx.connections.get(ws);
    if (conn) conn.alive = true;
  });
  ws.on('message', (data) => {
    const parsed = parseClientMessage(data.toString());
    const conn = ctx.connections.get(ws);
    if ('error' in parsed) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', message: parsed.error }));
      return;
    }
    if (parsed.t === 'hello') {
      clearTimeout(timer);
      void onHello(ctx, ws, parsed).catch((error) =>
        ctx.log('hello_error', { error: String(error) }),
      );
      return;
    }
    if (!conn) {
      ws.close(4001, 'hello first');
      return;
    }
    void onClient(ctx, conn, parsed).catch((error) => {
      ctx.log('client_error', { error: String(error) });
      send(conn, { t: 'error', message: String(error) });
    });
  });
  ws.on('close', () => {
    clearTimeout(timer);
    const conn = ctx.connections.get(ws);
    ctx.connections.delete(ws);
    if (!conn) return;
    for (const name of conn.agents) {
      const agent: AgentEntry | undefined = conn.project.agents.get(name);
      agent?.hands?.delete(conn);
      if (agent && agent.conn === conn) {
        delete agent.conn;
        ctx.log('agent_offline', { project: conn.project.id, agent: name });
        if (agent.retired) forgetAgent(ctx, conn.project, name, 'closed');
      }
    }
    conn.project.rigs?.delete(conn);
    conn.project.hosts?.delete(conn);
    forgetLater(ctx, conn.project, [...conn.agents]);
    scheduleOffice(ctx, conn.project, 0);
  });
  ctx.log('connect', { from: req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress });
}

async function onHello(
  ctx: HubCtx,
  ws: WebSocket,
  hello: Extract<ClientMessage, { t: 'hello' }>,
): Promise<void> {
  const invite = ctx.store.resolve(hello.token);
  const project = invite ? ctx.projects.get(invite.project) : undefined;
  if (!invite || !project) {
    if (ws.readyState === 1)
      ws.send(JSON.stringify({ t: 'error', message: 'token rejected', fatal: true }));
    ws.close(4003, 'token rejected');
    ctx.log('hello_rejected', {});
    return;
  }
  // Подпись агентов — ник в Discord, а не имя токена («owner» у выданных из CLI).
  const member = await ctx.guild?.members.fetch(invite.userId).catch(() => null);
  const ownerName = member?.displayName ?? invite.userName;
  const conn: Connection = { ws, invite, project, agents: new Set(), alive: true, ownerName };
  if (hello.host)
    (project.hosts ??= new Map()).set(conn, {
      info: hello.host,
      sessions: [],
      since: Date.now(),
    });
  ctx.connections.set(ws, conn);
  const hands: string[] = [];
  for (const original of hello.agents) {
    if (original.attach) {
      const target = project.agents.get(original.name);
      if (!target || target.ownerId !== invite.userId) {
        send(conn, {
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
      send(conn, {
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
    if (decl.role && ctx.guild) {
      await ensureMentionableRole(
        ctx.client.rest,
        ctx.guild.id,
        `${project.id}-dept-${decl.role}`,
      ).catch((error) => ctx.log('role_error', { error: String(error) }));
    }
    for (const msg of entry.queue.splice(0))
      send(entry.conn, { t: 'deliver', agent: entry.name, msg });
  }
  send(conn, {
    t: 'welcome',
    v: WIRE_VERSION,
    project: project.id,
    user: { id: invite.userId, name: invite.userName },
    agents: [...conn.agents],
    lang: ctx.lang,
  });
  ctx.log('hello', { project: project.id, user: invite.userId, agents: [...conn.agents] });
  scheduleOffice(ctx, project, 0);
}

async function onClient(ctx: HubCtx, conn: Connection, msg: ClientMessage): Promise<void> {
  const project = conn.project;
  switch (msg.t) {
    case 'ping':
      send(conn, { t: 'pong' });
      return;
    case 'list':
      send(conn, { t: 'list', reqId: msg.reqId, agents: listing(project) });
      return;
    case 'post':
      return onPost(ctx, conn, msg);
    case 'ask':
      return onAsk(ctx, conn, msg);
    case 'permission':
      return onPermission(ctx, conn, msg);
    case 'send':
      return onSend(ctx, conn, msg);
    case 'note':
      return onNote(ctx, conn, msg);
    case 'history':
      return onHistory(ctx, conn, msg);
    case 'archive':
      return onArchive(ctx, conn, msg);
    case 'threads':
      return onThreads(conn, msg);
    case 'doc':
      return onDoc(ctx, conn, msg);
    case 'review':
      return onReview(ctx, conn, msg);
    case 'goal':
      return onGoal(ctx, conn, msg);
    case 'grant':
      return onGrant(ctx, conn, msg);
    case 'status':
      onStatus(ctx, conn, msg);
      return;
    case 'usage':
      onUsage(ctx, conn, msg);
      return;
    case 'sessions':
      return onSessions(ctx, conn, msg);
    case 'retire':
      onRetire(ctx, conn, msg);
      return;
    case 'control_result':
      onControlResult(ctx, conn, msg);
      return;
    case 'hello':
      return;
  }
}

export function heartbeat(ctx: HubCtx): void {
  for (const [ws, conn] of ctx.connections) {
    if (!conn.alive) {
      ws.terminate();
      continue;
    }
    conn.alive = false;
    ws.ping();
  }
}
