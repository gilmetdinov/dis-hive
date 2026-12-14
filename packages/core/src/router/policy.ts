import type { CapabilityName } from 'protocol';

/**
 * Авторизация действия (spec 9.1): проверка в момент выполнения, deny-by-default.
 * Источник истины — список разрешений приложения, не роль Discord.
 */

/** Запись разрешения в том виде, как её отдаёт хранилище Hub (F3). */
export interface PermissionRecord {
  personId: string;
  guildId: string;
  projectId: string;
  capability: CapabilityName;
  grantedBy: string;
  expiresAt: string | null;
}

export type DenyReason = 'foreign_project' | 'guild_mismatch' | 'no_permission' | 'expired';

export type AuthorizationDecision =
  { decision: 'allow'; reason: 'granted' } | { decision: 'deny'; reason: DenyReason };

/**
 * Проверяет право `userId` на действие в проекте `actionProject`.
 * `channelProject` — проект канала, из которого пришло действие: управлять
 * чужим проектом из канала проекта нельзя. Причины отказа — из списка аудита 9.1.
 */
export function authorize(
  userId: string,
  guildId: string,
  channelProject: string,
  actionProject: string,
  capability: CapabilityName,
  perms: PermissionRecord[],
  now: string,
): AuthorizationDecision {
  if (channelProject !== actionProject) return { decision: 'deny', reason: 'foreign_project' };

  const candidates = perms.filter(
    (perm) =>
      perm.personId === userId &&
      perm.projectId === actionProject &&
      perm.capability === capability &&
      perm.guildId === guildId,
  );

  if (candidates.length === 0) return { decision: 'deny', reason: 'no_permission' };

  const active = candidates.find((perm) => perm.expiresAt === null || perm.expiresAt > now);
  if (!active) return { decision: 'deny', reason: 'expired' };

  return { decision: 'allow', reason: 'granted' };
}

/**
 * Кто может утверждать опасное действие (spec 9, 9.1): автор запроса не может
 * утвердить свой же запрос, если он не владелец. Возвращает причину отказа.
 */
export type ApprovalCheck =
  | { ok: true }
  | { ok: false; reason: 'self_approval' | 'not_approver' | 'expired' | 'already_decided' };

export function canDecideApproval(
  input: {
    requestId: string;
    requestedBy: string;
    decidedBy: string;
    ownerId: string;
    status: 'pending' | 'approved' | 'denied' | 'expired' | 'superseded';
    expiresAt: string;
    capability: 'approve_medium' | 'approve_high';
  },
  perms: PermissionRecord[],
  now: string,
): ApprovalCheck {
  if (input.status !== 'pending') return { ok: false, reason: 'already_decided' };
  if (input.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (input.decidedBy === input.requestedBy && input.decidedBy !== input.ownerId) {
    return { ok: false, reason: 'self_approval' };
  }

  const hasRight = perms.some(
    (perm) =>
      perm.personId === input.decidedBy &&
      perm.capability === input.capability &&
      (perm.expiresAt === null || perm.expiresAt > now),
  );
  return hasRight ? { ok: true } : { ok: false, reason: 'not_approver' };
}
