/** Socket delivery: connection sends, agent mail (boxed if offline or unacked), agent lists. */
import { randomUUID } from 'node:crypto';
import type { AgentListing, DeliveredMessage, ServerMessage } from './wire.js';
import { type AgentEntry, type Connection, type Project, live } from './hub-types.js';

/** Agent mail must not get lost: a message, an answer to a question, a permission verdict. */
export type Mail = Extract<ServerMessage, { t: 'deliver' | 'answer' | 'verdict' }>;

export interface Outgoing {
  /** Acknowledgement id: message id, `ask-…` or `perm-…`. */
  id: string;
  /** When it was put in the mailbox (ms): older than the term is dropped (`volatile.ts`). */
  at: number;
  msg: Mail;
}

/** No more than this many messages kept per agent: the oldest goes (with a log entry). */
export const OUTBOX_MAX = 100;

export function mailId(msg: Mail): string {
  return msg.t === 'deliver' ? msg.msg.id : (msg.id ?? '');
}

/**
 * Agent mailbox. Every change goes to disk at once (`changed`): a queued message and a human's
 * decision must not be lost if Hub crashes.
 */
export class Outbox {
  items: Outgoing[];

  constructor(
    private readonly hooks: {
      changed: () => void;
      dropped: (item: Outgoing, why: 'overflow' | 'expired') => void;
    },
    items: Outgoing[] = [],
  ) {
    this.items = items;
  }

  get length(): number {
    return this.items.length;
  }

  put(item: Outgoing): void {
    this.items = this.items.filter((other) => other.id !== item.id);
    this.items.push(item);
    while (this.items.length > OUTBOX_MAX) {
      const oldest = this.items.shift();
      if (oldest) this.hooks.dropped(oldest, 'overflow');
    }
    this.hooks.changed();
  }

  /** The client acknowledged: remove. */
  take(ids: string[]): void {
    const wanted = new Set(ids);
    const kept = this.items.filter((item) => !wanted.has(item.id));
    if (kept.length === this.items.length) return;
    this.items = kept;
    this.hooks.changed();
  }

  find(match: (msg: Mail) => boolean): Outgoing | undefined {
    return this.items.find((item) => match(item.msg));
  }

  /** Drop anything older than `before` (ms). Does not write to disk: the caller does. */
  expire(before: number): void {
    const kept: Outgoing[] = [];
    for (const item of this.items) {
      if (item.at >= before) kept.push(item);
      else this.hooks.dropped(item, 'expired');
    }
    this.items = kept;
  }
}

/** Message to an agent from dis-hive (budget, review, grants). */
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

/** true: delivered at once; false: agent offline, message is in the Hub mailbox (not lost). */
export function deliver(agent: AgentEntry, msg: DeliveredMessage): boolean {
  return dispatch(agent, { t: 'deliver', agent: agent.name, msg });
}

/**
 * Send mail to an agent. Offline: boxed until it connects. Online with an acknowledging client:
 * send and keep boxed until acknowledged (if the link drops during delivery, resend with the same
 * id). An old client sends no acknowledgements: as before, send and forget.
 */
export function dispatch(agent: AgentEntry, msg: Mail): boolean {
  const conn = live(agent) ? agent.conn : undefined;
  const open = conn !== undefined && conn.ws.readyState === 1;
  if (open) {
    send(conn, msg);
    if (!conn.receipts) return true;
  }
  agent.outbox.put({ id: mailId(msg), at: Date.now(), msg });
  return open;
}

/** Agent is online: hand over everything boxed. Without acknowledgements the box is then empty. */
export function flushOutbox(agent: AgentEntry): void {
  const conn = agent.conn;
  if (!conn || !live(agent) || conn.ws.readyState !== 1 || agent.outbox.length === 0) return;
  const items = [...agent.outbox.items];
  for (const item of items) send(conn, item.msg);
  if (!conn.receipts) agent.outbox.take(items.map((item) => item.id));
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

type Ack = Extract<ServerMessage, { t: 'ack' }>;

/** Request acknowledgement: carries its `ackId` so the client hands it to the calling request. */
export function ack(
  conn: Connection | undefined,
  request: { ackId?: string | undefined },
  body: Omit<Ack, 't' | 'id'>,
): void {
  send(conn, { t: 'ack', ...body, ...(request.ackId ? { id: request.ackId } : {}) });
}
