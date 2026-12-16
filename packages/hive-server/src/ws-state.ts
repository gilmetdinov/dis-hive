/** Сообщения подключений о состоянии: статусы агентов, сессии сервиса запуска, закрытие отделов лидом. */
import type { ClientMessage } from './wire.js';
import { sessionsUrgent, statusUrgent } from './pacing.js';
import { send } from './delivery.js';
import { hostDialogs, syncAlert } from './alerts.js';
import { scheduleOffice } from './office-board.js';
import { dropRetired } from './agent-control.js';
import { observeGoals } from './goals-ui.js';
import { owns } from './roster.js';
import { type Connection, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export function onStatus(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'status' }>,
): void {
  const project = conn.project;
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
        send(conn, { t: 'deliver', agent: agent.name, msg: queued });
    urgent ||= statusUrgent(before, status.state, wasLive, live(agent));
    void syncAlert(ctx, project, agent);
  }
  if (msg.rig)
    (project.rigs ??= new Map()).set(conn, {
      ...msg.rig,
      owner:
        [...conn.agents].map((n) => project.agents.get(n)?.ownerName).find(Boolean) ??
        conn.invite.userName,
    });
  scheduleOffice(ctx, project, urgent ? 0 : undefined);
}

export async function onSessions(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'sessions' }>,
): Promise<void> {
  const project = conn.project;
  const host = project.hosts?.get(conn);
  if (!host) throw new Error('sessions come only from the launch service');
  const before = host.sessions;
  host.sessions = msg.sessions;
  dropRetired(ctx, project, conn, before);
  if (msg.usdPerPct) host.usdPerPct = msg.usdPerPct;
  scheduleOffice(ctx, project, sessionsUrgent(before, msg.sessions) ? 0 : undefined);
  await observeGoals(ctx, conn.invite.userId, project.id, msg.sessions, msg.usdPerPct);
  await hostDialogs(ctx, project, conn).catch((error) =>
    ctx.log('alert_error', { error: String(error) }),
  );
  // Сервис запуска снова на связи — довести закрытия, которые его ждали.
  void ctx.desk.closer.tick();
}

export function onRetire(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'retire' }>,
): void {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const result = ctx.desk.retireByLead(project, agent, msg.name);
  send(conn, {
    t: 'reply',
    reqId: msg.reqId,
    ok: result.ok,
    ...(result.ok ? { text: result.text } : { error: result.text }),
  });
}
