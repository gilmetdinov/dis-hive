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

/** Место действия права: сервер и проект. Без них право не проверяется (spec 9.1). */
export interface CapabilityScope {
  guildId: string;
  projectId: string;
}

/**
 * Момент `a` раньше `b`. Время сравнивается как момент, а не как строка:
 * схемы протокола допускают смещение и разную точность (`…00Z` vs `…00.500Z`).
 * Непарсящееся время считается «уже прошло» — fail closed.
 */
export function isBefore(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (Number.isNaN(left) || Number.isNaN(right)) return true;
  return left < right;
}

/** Право действует в момент `now`: бессрочное или истекает позже. */
export function isActivePermission(
  perm: Pick<PermissionRecord, 'expiresAt'>,
  now: string,
): boolean {
  return perm.expiresAt === null || isBefore(now, perm.expiresAt);
}

/**
 * Единая проверка capability (spec 9.1): человек, сервер, проект, право и срок —
 * все пять обязательны. `authorize`, `canDecideApproval`, `canGrantGo` и шина
 * агентов опираются на неё, чтобы семантика прав не расходилась.
 */
export function hasCapability(
  perms: PermissionRecord[],
  key: CapabilityScope & { personId: string; capability: CapabilityName; now: string },
): boolean {
  return perms.some(
    (perm) =>
      perm.personId === key.personId &&
      perm.guildId === key.guildId &&
      perm.projectId === key.projectId &&
      perm.capability === key.capability &&
      isActivePermission(perm, key.now),
  );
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

  const active = candidates.find((perm) => isActivePermission(perm, now));
  if (!active) return { decision: 'deny', reason: 'expired' };

  return { decision: 'allow', reason: 'granted' };
}

/**
 * Кто может утверждать опасное действие (spec 9, 9.1): право `approve_*` именно
 * в проекте и на сервере запроса; автор запроса не может утвердить свой же
 * запрос, если он не владелец. Возвращает причину отказа.
 */
export type ApprovalCheck =
  | { ok: true }
  | { ok: false; reason: 'self_approval' | 'not_approver' | 'expired' | 'already_decided' };

export function canDecideApproval(
  input: CapabilityScope & {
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
  if (!isBefore(now, input.expiresAt)) return { ok: false, reason: 'expired' };
  if (input.decidedBy === input.requestedBy && input.decidedBy !== input.ownerId) {
    return { ok: false, reason: 'self_approval' };
  }

  const hasRight = hasCapability(perms, {
    personId: input.decidedBy,
    guildId: input.guildId,
    projectId: input.projectId,
    capability: input.capability,
    now,
  });
  return hasRight ? { ok: true } : { ok: false, reason: 'not_approver' };
}
