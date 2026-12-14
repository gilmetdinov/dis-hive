import type { AgentDeliveryMode, AgentMessageKind, DeliveryReceipt } from 'protocol';
import type { Db } from '../db.js';

/**
 * Настройка транспортов на проект и пару департаментов (spec 6.11):
 * упорядоченный список, первый с `canReach` побеждает.
 */
export interface TransportConfigRow {
  projectId: string;
  fromRole: string;
  toRole: string;
  transports: string[];
  defaultMode: AgentDeliveryMode;
}

export function setTransportConfig(
  db: Db,
  config: {
    projectId: string;
    fromRole?: string;
    toRole?: string;
    transports: string[];
    defaultMode: AgentDeliveryMode;
  },
): void {
  db.prepare(
    `INSERT INTO transport_config (project_id, from_role, to_role, transports, default_mode)
     VALUES (@projectId, @fromRole, @toRole, @transports, @defaultMode)
     ON CONFLICT (project_id, from_role, to_role) DO UPDATE SET
       transports = excluded.transports,
       default_mode = excluded.default_mode`,
  ).run({
    projectId: config.projectId,
    fromRole: config.fromRole ?? '',
    toRole: config.toRole ?? '',
    transports: JSON.stringify(config.transports),
    defaultMode: config.defaultMode,
  });
}

/**
 * Ищет настройку: точная пара → настройка проекта → `undefined`.
 * Fallback встроен, чтобы вызывающий код не повторял три запроса.
 */
export function getTransportConfig(
  db: Db,
  key: { projectId: string; fromRole?: string; toRole?: string },
): TransportConfigRow | undefined {
  const fromRole = key.fromRole ?? '';
  const toRole = key.toRole ?? '';
  const attempts: Array<[string, string]> = [
    [fromRole, toRole],
    ['', ''],
  ];
  for (const [from, to] of attempts) {
    const row = db
      .prepare(
        'SELECT * FROM transport_config WHERE project_id = ? AND from_role = ? AND to_role = ?',
      )
      .get(key.projectId, from, to) as
      | {
          project_id: string;
          from_role: string;
          to_role: string;
          transports: string;
          default_mode: AgentDeliveryMode;
        }
      | undefined;
    if (row) {
      return {
        projectId: row.project_id,
        fromRole: row.from_role,
        toRole: row.to_role,
        transports: JSON.parse(row.transports) as string[],
        defaultMode: row.default_mode,
      };
    }
  }
  return undefined;
}

/** Журнал шины: каждое сообщение агент ↔ агент (spec 6.11, 9.1). */
export interface AgentMessageRow {
  id: string;
  fromSession: string;
  toRef: string;
  kind: AgentMessageKind;
  mode: AgentDeliveryMode;
  channel: 'text' | 'voice';
  transport: string;
  status: DeliveryReceipt['status'];
  taskRef: string | null;
  createdAt: string;
}

export function recordAgentMessage(
  db: Db,
  message: Omit<AgentMessageRow, 'taskRef'> & { taskRef?: string | null },
): void {
  db.prepare(
    `INSERT INTO agent_messages
       (id, from_session, to_ref, kind, mode, channel, transport, status, task_ref, created_at)
     VALUES
       (@id, @fromSession, @toRef, @kind, @mode, @channel, @transport, @status, @taskRef, @createdAt)`,
  ).run({ ...message, taskRef: message.taskRef ?? null });
}

export function updateAgentMessageStatus(
  db: Db,
  id: string,
  status: DeliveryReceipt['status'],
): void {
  db.prepare('UPDATE agent_messages SET status = ? WHERE id = ?').run(status, id);
}

interface AgentMessageDbRow {
  id: string;
  from_session: string;
  to_ref: string;
  kind: AgentMessageKind;
  mode: AgentDeliveryMode;
  channel: 'text' | 'voice';
  transport: string;
  status: DeliveryReceipt['status'];
  task_ref: string | null;
  created_at: string;
}

const toAgentMessage = (row: AgentMessageDbRow): AgentMessageRow => ({
  id: row.id,
  fromSession: row.from_session,
  toRef: row.to_ref,
  kind: row.kind,
  mode: row.mode,
  channel: row.channel,
  transport: row.transport,
  status: row.status,
  taskRef: row.task_ref,
  createdAt: row.created_at,
});

export function listAgentMessagesByTask(db: Db, taskRef: string): AgentMessageRow[] {
  const rows = db
    .prepare('SELECT * FROM agent_messages WHERE task_ref = ? ORDER BY created_at, id')
    .all(taskRef) as AgentMessageDbRow[];
  return rows.map(toAgentMessage);
}

/** Счётчик для лимитера петель: сколько сообщений пара обменяла после `since`. */
export function countRecentAgentMessages(
  db: Db,
  key: { fromSession: string; toRef: string; since: string },
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_messages
       WHERE from_session = ? AND to_ref = ? AND created_at >= ?`,
    )
    .get(key.fromSession, key.toRef, key.since) as { n: number };
  return row.n;
}

/** Связь «сообщение Discord ↔ сессия/событие» (spec 6, 6.9). */
export function linkMessage(
  db: Db,
  link: {
    discordMessageId: string;
    sessionId: string;
    eventId?: string | null;
    direction: 'in' | 'out';
    now: string;
  },
): void {
  db.prepare(
    `INSERT INTO message_map (discord_message_id, session_id, event_id, direction, created_at)
     VALUES (@discordMessageId, @sessionId, @eventId, @direction, @now)
     ON CONFLICT (discord_message_id) DO UPDATE SET
       session_id = excluded.session_id,
       event_id = excluded.event_id,
       direction = excluded.direction`,
  ).run({ ...link, eventId: link.eventId ?? null });
}

export function findMessageLink(
  db: Db,
  discordMessageId: string,
): { sessionId: string; eventId: string | null; direction: 'in' | 'out' } | undefined {
  const row = db
    .prepare('SELECT session_id, event_id, direction FROM message_map WHERE discord_message_id = ?')
    .get(discordMessageId) as
    { session_id: string; event_id: string | null; direction: 'in' | 'out' } | undefined;
  return row && { sessionId: row.session_id, eventId: row.event_id, direction: row.direction };
}
