/** Agents' WebSocket server: connection, token greeting and dispatch of messages by type. */
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { ensureMentionableRole } from 'discord';
import {
  FEATURE_RECEIPTS,
  WIRE_VERSION,
  correlation,
  parseClientMessage,
  type ClientMessage,
} from './wire.js';
import {
  RateLimiter,
  clientAddress,
  matchInvite,
  messageBytes,
  raisePayloadLimit,
  type ClientAddress,
  type ConnectionGate,
  type WsLimits,
} from './ws-limits.js';
import { flushOutbox, send } from './delivery.js';
import { agentDirectory } from './roster.js';
import { enterAgent, onGot } from './agent-entry.js';
import { onAsk, onPermission } from './questions.js';
import { forgetAgent, forgetLater, onControlResult } from './agent-control.js';
import { scheduleOffice } from './office-board.js';
import {
  onArchive,
  onDoc,
  onGoal,
  onGrant,
  onHistory,
  onNote,
  onPost,
  onReview,
  onSend,
  onThreads,
} from './ws-chat.js';
import { onRetire, onSessions, onStatus } from './ws-state.js';
import { onUsage } from './limits-panel.js';
import type { AgentEntry, Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** Close the connection at once: the peer needn't answer the close and we won't wait. */
function refuse(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    ws.terminate();
    return;
  }
  setTimeout(() => ws.terminate(), 2_000).unref();
}

function sendError(ws: WebSocket, message: string, fatal = false): void {
  if (ws.readyState === 1)
    ws.send(JSON.stringify({ t: 'error', message, ...(fatal ? { fatal } : {}) }));
}

/** What the Hub learns about a login: accepted (slot freed, post-login limits) or rejected. */
interface Access {
  address: ClientAddress;
  limits: WsLimits;
  accepted(): void;
  rejected(): void;
}

export function onConnection(
  ctx: HubCtx,
  ws: WebSocket,
  req: IncomingMessage,
  gate: ConnectionGate,
): void {
  const address = clientAddress(req);
  const limits = gate.limits;
  // One message before login — `hello`; wait at most helloTimeoutMs, at most N connections at once.
  const admission = gate.admit(address);
  if (!admission.ok) {
    ctx.log('connect_refused', { from: address.key, reason: admission.reason });
    refuse(ws, 1013, 'try again later');
    return;
  }
  let phase: 'new' | 'authing' | 'ready' = 'new';
  let limiter: RateLimiter | undefined;
  let lastNotice = 0;
  const timer = setTimeout(() => {
    ctx.log('hello_timeout', { from: address.key });
    refuse(ws, 4001, 'no hello');
  }, limits.helloTimeoutMs);
  const access: Access = {
    address,
    limits,
    accepted() {
      phase = 'ready';
      admission.release();
      gate.recordSuccess(address);
      limiter = new RateLimiter(limits);
      if (!raisePayloadLimit(ws, limits.postAuthMaxBytes))
        ctx.log('payload_limit_unavailable', { limit: limits.preAuthMaxBytes });
    },
    rejected() {
      gate.recordFailure(address);
    },
  };

  ws.on('pong', () => {
    const conn = ctx.connections.get(ws);
    if (conn) conn.alive = true;
  });
  // Without an `error` handler (oversized frame, broken protocol) ws throws for the whole process.
  ws.on('error', (error) => {
    ctx.log('ws_error', { from: address.key, error: String(error.message).slice(0, 200) });
    if (phase !== 'ready') gate.recordFailure(address);
  });
  ws.on('message', (data, isBinary) => {
    try {
      if (phase !== 'ready') {
        if (phase === 'authing') {
          refuse(ws, 4001, 'hello first');
          return;
        }
        phase = 'authing';
        clearTimeout(timer);
        const parsed = isBinary ? { error: 'binary message' } : parseClientMessage(data.toString());
        if ('error' in parsed || parsed.t !== 'hello') {
          access.rejected();
          sendError(ws, 'error' in parsed ? parsed.error : 'hello first');
          refuse(ws, 4001, 'hello first');
          return;
        }
        void onHello(ctx, ws, parsed, access).catch((error) => {
          ctx.log('hello_error', { error: String(error) });
          refuse(ws, 1011, 'hello failed');
        });
        return;
      }
      const verdict = limiter?.take(messageBytes(data)) ?? 'ok';
      if (verdict === 'close') {
        ctx.log('rate_limit_close', { from: address.key });
        refuse(ws, 4008, 'rate limit');
        return;
      }
      if (verdict === 'drop') {
        // Tell the client once a second, not on every dropped message.
        if (Date.now() - lastNotice > 1_000) {
          lastNotice = Date.now();
          sendError(ws, 'rate limit exceeded');
        }
        return;
      }
      const parsed = parseClientMessage(data.toString());
      const conn = ctx.connections.get(ws);
      if ('error' in parsed) {
        if (ws.readyState === 1)
          ws.send(JSON.stringify({ t: 'error', message: parsed.error, ...correlation(parsed) }));
        return;
      }
      if (!conn) {
        refuse(ws, 4001, 'hello first');
        return;
      }
      void onClient(ctx, conn, parsed).catch((error) => {
        ctx.log('client_error', { error: String(error) });
        try {
          const message = error instanceof Error ? error.message : String(error);
          send(conn, { t: 'error', message, ...correlation(parsed) });
        } catch (sendFailure) {
          ctx.log('client_error', { error: String(sendFailure) });
        }
      });
    } catch (error) {
      // Whatever happens with one message, other clients and messages keep working.
      ctx.log('message_error', { from: address.key, error: String(error) });
    }
  });
  ws.on('close', () => {
    clearTimeout(timer);
    admission.release();
    dropConnection(ctx, ws);
  });
  ctx.log('connect', { from: address.key });
}

/** Connection closed: agents offline, its host service and rigs forgotten. */
function dropConnection(ctx: HubCtx, ws: WebSocket): void {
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
}

/** Don't wait for Discord beyond the deadline: the nickname is decoration, login must not hang. */
async function within<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!work) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const roleQueue = new WeakMap<HubCtx, Promise<void>>();

/**
 * Department roles for mentions. In the background: Discord creates them slowly, and logging in
 * ten agents would take a minute. One at a time for the whole Hub: parallel checks would duplicate.
 */
function ensureRoles(ctx: HubCtx, names: Iterable<string>): void {
  let queue = roleQueue.get(ctx) ?? Promise.resolve();
  for (const name of names)
    queue = queue.then(async () => {
      if (!ctx.guild) return;
      await ensureMentionableRole(ctx.client.rest, ctx.guild.id, name).catch((error) =>
        ctx.log('role_error', { error: String(error) }),
      );
    });
  roleQueue.set(ctx, queue);
}

async function onHello(
  ctx: HubCtx,
  ws: WebSocket,
  hello: Extract<ClientMessage, { t: 'hello' }>,
  access: Access,
): Promise<void> {
  const invite = matchInvite(ctx.store.allInvites(), hello.token);
  const project = invite ? ctx.projects.get(invite.project) : undefined;
  if (!invite || !project) {
    access.rejected();
    sendError(ws, 'token rejected', true);
    refuse(ws, 4003, 'token rejected');
    ctx.log('hello_rejected', { from: access.address.key });
    return;
  }
  access.accepted();
  // Agent signature is the Discord nickname, not the token name ("owner" for CLI-issued ones).
  const member = await within(
    ctx.guild?.members.fetch(invite.userId).catch(() => null),
    access.limits.authLookupMs,
  );
  if (ws.readyState !== 1) return;
  const ownerName = member?.displayName ?? invite.userName;
  const conn: Connection = {
    ws,
    invite,
    project,
    agents: new Set(),
    alive: true,
    ownerName,
    receipts: hello.features?.includes(FEATURE_RECEIPTS) ?? false,
  };
  if (hello.host)
    (project.hosts ??= new Map()).set(conn, {
      info: hello.host,
      sessions: [],
      since: Date.now(),
    });
  ctx.connections.set(ws, conn);
  const hands: string[] = [];
  const entered: AgentEntry[] = [];
  const roles = new Set<string>();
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
    // The same account already holds this name in another live session: add a suffix, don't evict
    // it.
    let decl = original;
    for (let n = 2; n < 20; n += 1) {
      const taken = project.agents.get(decl.name);
      if (!taken?.conn || taken.conn === conn || taken.ownerId !== invite.userId) break;
      // The connection is already dead, just not processed yet (client restarted): the name is
      // free.
      if (taken.conn.ws.readyState !== 1) break;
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
    const entry = enterAgent(ctx, conn, decl, existing);
    project.agents.set(decl.name, entry);
    conn.agents.add(decl.name);
    if (decl.role) roles.add(`${project.id}-dept-${decl.role}`);
    entered.push(entry);
  }
  send(conn, {
    t: 'welcome',
    v: WIRE_VERSION,
    project: project.id,
    user: { id: invite.userId, name: invite.userName },
    agents: [...conn.agents],
    lang: ctx.lang,
    features: [FEATURE_RECEIPTS],
  });
  ensureRoles(ctx, roles);
  // Mail after the greeting: the client already knows whether to acknowledge it.
  for (const entry of entered) flushOutbox(entry);
  ctx.log('hello', { project: project.id, user: invite.userId, agents: [...conn.agents] });
  // Closed during the waits above: the close handler already ran for nothing — clean up after it.
  if (ws.readyState !== 1) dropConnection(ctx, ws);
  scheduleOffice(ctx, project, 0);
}

async function onClient(ctx: HubCtx, conn: Connection, msg: ClientMessage): Promise<void> {
  const project = conn.project;
  switch (msg.t) {
    case 'ping':
      send(conn, { t: 'pong' });
      return;
    case 'list':
      send(conn, { t: 'list', reqId: msg.reqId, agents: agentDirectory(ctx, project) });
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
    case 'got':
      onGot(conn, msg);
      return;
    case 'hello':
      return;
  }
}

export function heartbeat(ctx: HubCtx): void {
  for (const [ws, conn] of [...ctx.connections]) {
    // A failure on one connection must not leave the others unchecked.
    try {
      if (!conn.alive) {
        ws.terminate();
        continue;
      }
      conn.alive = false;
      ws.ping();
    } catch (error) {
      ctx.log('heartbeat_error', { error: String(error) });
    }
  }
}
