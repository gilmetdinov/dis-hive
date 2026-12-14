import { capabilityNameSchema, type CapabilityName } from 'protocol';
import type { Db } from '../db.js';

/** Запись разрешения: person × guild × project × capability (spec 9.1). */
export interface PermissionRow {
  personId: string;
  guildId: string;
  projectId: string;
  capability: CapabilityName;
  grantedBy: string;
  expiresAt: string | null;
}

export function grantPermission(db: Db, permission: PermissionRow): void {
  const capability = capabilityNameSchema.parse(permission.capability);
  db.prepare(
    `INSERT INTO perms (person_id, guild_id, project_id, capability, granted_by, expires_at)
     VALUES (@personId, @guildId, @projectId, @capability, @grantedBy, @expiresAt)
     ON CONFLICT (person_id, guild_id, project_id, capability) DO UPDATE SET
       granted_by = excluded.granted_by,
       expires_at = excluded.expires_at`,
  ).run({ ...permission, capability, expiresAt: permission.expiresAt ?? null });
}

export function revokePermission(
  db: Db,
  key: { personId: string; guildId: string; projectId: string; capability: CapabilityName },
): void {
  db.prepare(
    `DELETE FROM perms
     WHERE person_id = @personId AND guild_id = @guildId
       AND project_id = @projectId AND capability = @capability`,
  ).run(key);
}

/**
 * Право проверяется в момент действия: совпадение guild и проекта обязательно,
 * просроченное право не действует (spec 9.1).
 */
export function findPermission(
  db: Db,
  key: {
    personId: string;
    guildId: string;
    projectId: string;
    capability: CapabilityName;
    now: string;
  },
): PermissionRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM perms
       WHERE person_id = @personId AND guild_id = @guildId
         AND project_id = @projectId AND capability = @capability
         AND (expires_at IS NULL OR expires_at > @now)`,
    )
    .get(key) as
    | {
        person_id: string;
        guild_id: string;
        project_id: string;
        capability: CapabilityName;
        granted_by: string;
        expires_at: string | null;
      }
    | undefined;
  return (
    row && {
      personId: row.person_id,
      guildId: row.guild_id,
      projectId: row.project_id,
      capability: row.capability,
      grantedBy: row.granted_by,
      expiresAt: row.expires_at,
    }
  );
}

export function listPermissions(
  db: Db,
  personId: string,
  projectId: string,
  now: string,
): PermissionRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM perms
       WHERE person_id = ? AND project_id = ?
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY capability`,
    )
    .all(personId, projectId, now) as Array<{
    person_id: string;
    guild_id: string;
    project_id: string;
    capability: CapabilityName;
    granted_by: string;
    expires_at: string | null;
  }>;
  return rows.map((row) => ({
    personId: row.person_id,
    guildId: row.guild_id,
    projectId: row.project_id,
    capability: row.capability,
    grantedBy: row.granted_by,
    expiresAt: row.expires_at,
  }));
}

/**
 * 9.3 п.4a: задачу чужой сессии можно ставить только с грантом от владельца
 * сессии. Владелец своей сессии — всегда можно, грант ему не нужен.
 */
export function canTaskSession(
  db: Db,
  key: { sessionId: string; personId: string; now: string },
): boolean {
  const owner = db.prepare('SELECT owner_id FROM sessions WHERE id = ?').get(key.sessionId) as
    { owner_id: string } | undefined;
  if (!owner) return false;
  if (owner.owner_id === key.personId) return true;
  const grant = db
    .prepare(
      `SELECT 1 FROM session_grants
       WHERE session_id = ? AND grantee_id = ?
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(key.sessionId, key.personId, key.now);
  return grant !== undefined;
}

export function grantSessionAccess(
  db: Db,
  grant: { sessionId: string; granteeId: string; grantedBy: string; expiresAt?: string | null },
): void {
  db.prepare(
    `INSERT INTO session_grants (session_id, grantee_id, granted_by, expires_at)
     VALUES (@sessionId, @granteeId, @grantedBy, @expiresAt)
     ON CONFLICT (session_id, grantee_id) DO UPDATE SET
       granted_by = excluded.granted_by,
       expires_at = excluded.expires_at`,
  ).run({ ...grant, expiresAt: grant.expiresAt ?? null });
}

export function revokeSessionAccess(db: Db, sessionId: string, granteeId: string): void {
  db.prepare('DELETE FROM session_grants WHERE session_id = ? AND grantee_id = ?').run(
    sessionId,
    granteeId,
  );
}

/** Подтверждение опасного действия (spec 9): одноразовое, со сроком. */
export interface ApprovalRow {
  id: string;
  projectId: string;
  requestRef: string;
  risk: 'low' | 'medium' | 'high';
  summary: string;
  requestedBy: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'superseded';
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export function createApproval(
  db: Db,
  approval: Omit<ApprovalRow, 'status' | 'decidedBy' | 'decidedAt'>,
): void {
  db.prepare(
    `INSERT INTO approvals
       (id, project_id, request_ref, risk, summary, requested_by, expires_at, status, created_at)
     VALUES
       (@id, @projectId, @requestRef, @risk, @summary, @requestedBy, @expiresAt, 'pending', @createdAt)`,
  ).run(approval);
}

export function getApproval(db: Db, id: string): ApprovalRow | undefined {
  const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
    | {
        id: string;
        project_id: string;
        request_ref: string;
        risk: ApprovalRow['risk'];
        summary: string;
        requested_by: string;
        expires_at: string;
        status: ApprovalRow['status'];
        decided_by: string | null;
        decided_at: string | null;
        created_at: string;
      }
    | undefined;
  return (
    row && {
      id: row.id,
      projectId: row.project_id,
      requestRef: row.request_ref,
      risk: row.risk,
      summary: row.summary,
      requestedBy: row.requested_by,
      expiresAt: row.expires_at,
      status: row.status,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      createdAt: row.created_at,
    }
  );
}

export type DecisionResult = { ok: true } | { ok: false; reason: 'not_pending' | 'expired' };

/**
 * Решение по подтверждению. Истёкшее подтверждение решением не становится:
 * оно помечается `expired` и отклоняется (spec 9, критерий 17).
 * Кто имеет право утверждать — проверяет роутер (9.1), здесь только состояние.
 */
export function decideApproval(
  db: Db,
  decision: { id: string; decision: 'approve' | 'deny'; decidedBy: string; now: string },
): DecisionResult {
  const approval = getApproval(db, decision.id);
  if (!approval || approval.status !== 'pending') return { ok: false, reason: 'not_pending' };
  if (approval.expiresAt <= decision.now) {
    db.prepare("UPDATE approvals SET status = 'expired' WHERE id = ?").run(decision.id);
    return { ok: false, reason: 'expired' };
  }
  db.prepare('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(
    decision.decision === 'approve' ? 'approved' : 'denied',
    decision.decidedBy,
    decision.now,
    decision.id,
  );
  return { ok: true };
}

export function expireApprovals(db: Db, now: string): number {
  const result = db
    .prepare("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
    .run(now);
  return result.changes;
}

/** Аудит: каждое разрешённое и отклонённое действие (spec 9.1). */
export interface AuditEntry {
  ts: string;
  actorId?: string | null;
  projectId?: string | null;
  channel?: string | null;
  actionKind: 'text' | 'voice' | 'button' | 'system';
  capability?: CapabilityName | null;
  decision: 'allow' | 'deny';
  reason?: string | null;
  details?: unknown;
}

export function recordAudit(db: Db, entry: AuditEntry): void {
  const capability = entry.capability ? capabilityNameSchema.parse(entry.capability) : null;
  db.prepare(
    `INSERT INTO audit
       (ts, actor_id, project_id, channel, action_kind, capability, decision, reason, details)
     VALUES
       (@ts, @actorId, @projectId, @channel, @actionKind, @capability, @decision, @reason, @details)`,
  ).run({
    ...entry,
    capability,
    actorId: entry.actorId ?? null,
    projectId: entry.projectId ?? null,
    channel: entry.channel ?? null,
    reason: entry.reason ?? null,
    details: entry.details === undefined ? null : JSON.stringify(entry.details),
  });
}

export interface AuditRow extends AuditEntry {
  id: number;
}

function toAudit(row: {
  id: number;
  ts: string;
  actor_id: string | null;
  project_id: string | null;
  channel: string | null;
  action_kind: AuditEntry['actionKind'];
  capability: CapabilityName | null;
  decision: 'allow' | 'deny';
  reason: string | null;
  details: string | null;
}): AuditRow {
  return {
    id: row.id,
    ts: row.ts,
    actorId: row.actor_id,
    projectId: row.project_id,
    channel: row.channel,
    actionKind: row.action_kind,
    capability: row.capability,
    decision: row.decision,
    reason: row.reason,
    details: row.details === null ? null : JSON.parse(row.details),
  };
}

export function listAudit(db: Db, limit = 100): AuditRow[] {
  const rows = db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) as Parameters<
    typeof toAudit
  >[0][];
  return rows.map(toAudit);
}

export function listDeniedAudit(db: Db, limit = 100): AuditRow[] {
  const rows = db
    .prepare("SELECT * FROM audit WHERE decision = 'deny' ORDER BY id DESC LIMIT ?")
    .all(limit) as Parameters<typeof toAudit>[0][];
  return rows.map(toAudit);
}
