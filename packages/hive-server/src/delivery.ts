/** Доставка по сокету: отправка подключению, сообщение агенту (с очередью, если он не на связи), списки агентов. */
import { randomUUID } from 'node:crypto';
import type { AgentListing, DeliveredMessage, ServerMessage } from './wire.js';
import { type AgentEntry, type Connection, type Project, live } from './hub-types.js';

/** Сообщение агенту от dis-hive (бюджет, приёмка, гранты). */
export function notice(agent: AgentEntry | undefined, text: string, authorId: string): void {
  if (!agent) return;
  deliver(agent, {
    id: `hive-${randomUUID()}`,
    kind: 'human',
    author: 'dis-hive',
    authorId,
    text,
    channel: 'dis-hive',
  });
}

/** true — доставлено сразу; false — агент офлайн, сообщение в очереди Hub (без молчаливой потери). */
export function deliver(agent: AgentEntry, msg: DeliveredMessage): boolean {
  if (live(agent)) {
    send(agent.conn, { t: 'deliver', agent: agent.name, msg });
    return true;
  }
  agent.queue.push(msg);
  if (agent.queue.length > 100) agent.queue.shift();
  return false;
}

export function listing(project: Project): AgentListing[] {
  return [...project.agents.values()].map((agent) => ({
    name: agent.name,
    owner: agent.ownerName,
    harness: agent.harness,
    online: live(agent),
    ...(agent.role ? { role: agent.role } : {}),
  }));
}

export function send(conn: Connection | undefined, msg: ServerMessage): void {
  if (conn && conn.ws.readyState === 1) conn.ws.send(JSON.stringify(msg));
}
