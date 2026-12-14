import type { Db } from '../db.js';

/**
 * Очередь доставки для офлайн-Bridge (spec 6): сообщение ждёт с TTL,
 * без молчаливой потери. Просроченное помечается `expired` и не доставляется.
 */
export interface PendingDelivery {
  id: string;
  sessionId: string;
  payload: unknown;
  mode: 'live' | 'resume' | 'queue';
  status: 'queued' | 'claimed' | 'delivered' | 'expired' | 'dropped';
  createdAt: string;
  expiresAt: string;
}

export function enqueueDelivery(
  db: Db,
  delivery: {
    id: string;
    sessionId: string;
    payload: unknown;
    mode: PendingDelivery['mode'];
    now: string;
    expiresAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO pending_deliveries (id, session_id, payload, mode, status, created_at, expires_at)
     VALUES (@id, @sessionId, @payload, @mode, 'queued', @now, @expiresAt)`,
  ).run({ ...delivery, payload: JSON.stringify(delivery.payload) });
}

interface PendingDbRow {
  id: string;
  session_id: string;
  payload: string;
  mode: PendingDelivery['mode'];
  status: PendingDelivery['status'];
  created_at: string;
  expires_at: string;
}

const toPending = (row: PendingDbRow): PendingDelivery => ({
  id: row.id,
  sessionId: row.session_id,
  payload: JSON.parse(row.payload) as unknown,
  mode: row.mode,
  status: row.status,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

/** Забирает до `limit` сообщений, готовых к доставке; возвращает их в порядке очереди. */
export function claimDueDeliveries(
  db: Db,
  key: { now: string; limit?: number },
): PendingDelivery[] {
  const rows = db
    .prepare(
      `UPDATE pending_deliveries SET status = 'claimed'
       WHERE id IN (
         SELECT id FROM pending_deliveries
         WHERE status = 'queued' AND expires_at > @now
         ORDER BY created_at, id
         LIMIT @limit
       )
       RETURNING *`,
    )
    .all({ now: key.now, limit: key.limit ?? 100 }) as PendingDbRow[];
  return rows.map(toPending);
}

export function expireDeliveries(db: Db, now: string): number {
  const result = db
    .prepare(
      "UPDATE pending_deliveries SET status = 'expired' WHERE status = 'queued' AND expires_at <= ?",
    )
    .run(now);
  return result.changes;
}

export function markDelivery(db: Db, id: string, status: PendingDelivery['status']): void {
  db.prepare('UPDATE pending_deliveries SET status = ? WHERE id = ?').run(status, id);
}

export function countPendingBySession(db: Db, sessionId: string): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM pending_deliveries WHERE session_id = ? AND status = 'queued'",
    )
    .get(sessionId) as { n: number };
  return row.n;
}

/**
 * Состояние аварийной остановки (spec 9.2). Scope не угадывается:
 * `global` останавливает всё, `project:<id>` — один проект.
 */
export type StopKey = 'global' | `project:${string}`;

export interface StopStateRow {
  scope: StopKey;
  stoppedAt: string;
  byUser: string;
  reason: string | null;
  active: boolean;
}

export function projectStopKey(projectId: string): StopKey {
  return `project:${projectId}`;
}

export function setStop(
  db: Db,
  stop: { scope: StopKey; byUser: string; reason?: string | null; now: string },
): void {
  db.prepare(
    `INSERT INTO stop_state (scope, stopped_at, by_user, reason, active)
     VALUES (@scope, @now, @byUser, @reason, 1)
     ON CONFLICT (scope) DO UPDATE SET
       stopped_at = excluded.stopped_at,
       by_user = excluded.by_user,
       reason = excluded.reason,
       active = 1`,
  ).run({ ...stop, reason: stop.reason ?? null });
}

function getStopRow(db: Db, scope: StopKey): StopStateRow | undefined {
  const row = db.prepare('SELECT * FROM stop_state WHERE scope = ?').get(scope) as
    | { scope: StopKey; stopped_at: string; by_user: string; reason: string | null; active: number }
    | undefined;
  return (
    row && {
      scope: row.scope,
      stoppedAt: row.stopped_at,
      byUser: row.by_user,
      reason: row.reason,
      active: row.active === 1,
    }
  );
}

export function getStop(db: Db, scope: StopKey): StopStateRow | undefined {
  const row = getStopRow(db, scope);
  return row?.active ? row : undefined;
}

/** Проект остановлен, если активен его стоп или глобальный. */
export function isStopped(db: Db, key: { projectId?: string }): boolean {
  if (getStopRow(db, 'global')?.active) return true;
  if (key.projectId && getStopRow(db, projectStopKey(key.projectId))?.active) return true;
  return false;
}

export type ClearStopResult =
  { ok: true } | { ok: false; reason: 'global_stop_active' | 'not_stopped' };

/**
 * Возобновление: глобальный стоп снимается только глобальной командой
 * (spec 9.2). Возобновление проекта при активном глобальном стопе невозможно.
 * Остановленные исполнения сами не перезапускаются — это дело Hub, не хранилища.
 */
export function clearStop(db: Db, scope: StopKey): ClearStopResult {
  const row = getStopRow(db, scope);
  if (!row?.active) return { ok: false, reason: 'not_stopped' };
  if (scope !== 'global' && getStopRow(db, 'global')?.active) {
    return { ok: false, reason: 'global_stop_active' };
  }
  db.prepare('UPDATE stop_state SET active = 0 WHERE scope = ?').run(scope);
  return { ok: true };
}

export function listActiveStops(db: Db): StopStateRow[] {
  const rows = db
    .prepare('SELECT * FROM stop_state WHERE active = 1 ORDER BY scope')
    .all() as Array<{
    scope: StopKey;
    stopped_at: string;
    by_user: string;
    reason: string | null;
    active: number;
  }>;
  return rows.map((row) => ({
    scope: row.scope,
    stoppedAt: row.stopped_at,
    byUser: row.by_user,
    reason: row.reason,
    active: row.active === 1,
  }));
}
