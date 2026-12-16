/** Доставка по сокету: отправка подключению, почта агенту (с ящиком, если он не на связи или не подтвердил), списки агентов. */
import { randomUUID } from 'node:crypto';
import type { AgentListing, DeliveredMessage, ServerMessage } from './wire.js';
import { type AgentEntry, type Connection, type Project, live } from './hub-types.js';

/** Почта агенту — то, что не должно потеряться: письмо, ответ на вопрос, вердикт по разрешению. */
export type Mail = Extract<ServerMessage, { t: 'deliver' | 'answer' | 'verdict' }>;

export interface Outgoing {
  /** Id для квитанции: id письма, `ask-…` или `perm-…`. */
  id: string;
  /** Когда положено в ящик (мс): старше срока — выбрасывается (`volatile.ts`). */
  at: number;
  msg: Mail;
}

/** Больше писем одному агенту не держим: самое старое уходит (с записью в журнал). */
export const OUTBOX_MAX = 100;

export function mailId(msg: Mail): string {
  return msg.t === 'deliver' ? msg.msg.id : (msg.id ?? '');
}

/**
 * Почтовый ящик агента. Каждое изменение сразу уходит на диск (`changed`): письмо в очереди и
 * решение человека не должны пропасть при падении Hub.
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

  /** Клиент подтвердил: убрать. */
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

  /** Выбросить старше `before` (мс). Без записи на диск: её делает тот, кто вызвал. */
  expire(before: number): void {
    const kept: Outgoing[] = [];
    for (const item of this.items) {
      if (item.at >= before) kept.push(item);
      else this.hooks.dropped(item, 'expired');
    }
    this.items = kept;
  }
}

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

/** true — доставлено сразу; false — агент офлайн, сообщение в ящике Hub (без молчаливой потери). */
export function deliver(agent: AgentEntry, msg: DeliveredMessage): boolean {
  return dispatch(agent, { t: 'deliver', agent: agent.name, msg });
}

/**
 * Отправить почту агенту. Не на связи — в ящик до подключения. На связи и клиент с квитанциями —
 * отправить и держать в ящике, пока не подтвердит (обрыв в момент доставки — пришлём снова тем же
 * id). Старый клиент квитанций не шлёт: ему как раньше — отправили и забыли.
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

/** Агент на связи: отдать всё из ящика. Без квитанций ящик после этого пуст. */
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

/** Квитанция на запрос: с его `ackId`, чтобы клиент отдал её тому вызову, который спрашивал. */
export function ack(
  conn: Connection | undefined,
  request: { ackId?: string | undefined },
  body: Omit<Ack, 't' | 'id'>,
): void {
  send(conn, { t: 'ack', ...body, ...(request.ackId ? { id: request.ackId } : {}) });
}
