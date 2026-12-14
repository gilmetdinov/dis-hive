import { beforeEach, describe, expect, it } from 'vitest';
import {
  canTaskSession,
  claimDueDeliveries,
  clearStop,
  countPendingBySession,
  countRecentAgentMessages,
  createApproval,
  decideApproval,
  enqueueDelivery,
  expireApprovals,
  expireDeliveries,
  findMessageLink,
  findPermission,
  getApproval,
  getBridge,
  getPerson,
  getProject,
  getSession,
  getTransportConfig,
  getStop,
  grantPermission,
  grantSessionAccess,
  isStopped,
  linkMessage,
  listActiveStops,
  listAgentMessagesByTask,
  listAudit,
  listDeniedAudit,
  listDepartmentsByProject,
  listPermissions,
  listProjects,
  listSessionsByOwner,
  listSessionsByProject,
  markDelivery,
  openDatabase,
  projectStopKey,
  recordAgentMessage,
  recordAudit,
  revokePermission,
  revokeSessionAccess,
  runMigrations,
  setSessionOnline,
  setSessionState,
  setStop,
  setTransportConfig,
  touchBridge,
  updateAgentMessageStatus,
  upsertBridge,
  upsertDepartment,
  upsertPerson,
  upsertProject,
  upsertSession,
  type Db,
} from '../src/index';

const NOW = '2026-12-14T10:00:00Z';
const LATER = '2026-12-14T11:00:00Z';
const EXPIRED = '2026-12-14T09:00:00Z';

const capabilities = {
  deliverLive: 'enforced',
  resumeClosed: 'best_effort',
  discoverSessions: 'enforced',
  events: 'enforced',
  askUser: 'enforced',
  approveTool: 'best_effort',
  stop: 'best_effort',
  usage: 'display_only',
  spawnGate: 'none',
} as const;

function seed(db: Db): void {
  upsertProject(db, { id: 'p1', name: 'Проект 1', guildId: 'g1' }, NOW);
  upsertProject(db, { id: 'p2', name: 'Проект 2', guildId: 'g1' }, NOW);
  upsertPerson(db, { discordUserId: 'u1', displayName: 'Владелец' }, NOW);
  upsertPerson(db, { discordUserId: 'u2', displayName: 'Друг' }, NOW);
  upsertBridge(db, { id: 'b1', personId: 'u1', device: 'macbook', version: '0.0.0' });
  upsertBridge(db, { id: 'b2', personId: 'u2', device: 'linux' });
  upsertSession(
    db,
    {
      id: 's1',
      ownerId: 'u1',
      bridgeId: 'b1',
      info: {
        id: 's1',
        kind: 'claude',
        projectId: 'p1',
        cwd: '/home/u1/api',
        title: 'Лимитер',
        state: 'live',
        role: 'backend',
        capabilities,
      },
      online: true,
    },
    NOW,
  );
}

let db: Db;

beforeEach(() => {
  db = openDatabase(':memory:');
  runMigrations(db);
  seed(db);
});

describe('миграции', () => {
  it('создают все таблицы F3 и ставят версию', () => {
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    for (const table of [
      'projects',
      'people',
      'bridges',
      'sessions',
      'departments',
      'perms',
      'session_grants',
      'transport_config',
      'agent_messages',
      'audit',
      'approvals',
      'message_map',
      'stop_state',
      'pending_deliveries',
    ]) {
      expect(tables).toContain(table);
    }
    expect(db.pragma('user_version', { simple: true })).toBe(1);
  });

  it('идемпотентны: повторный запуск ничего не применяет', () => {
    expect(runMigrations(db)).toEqual({ applied: [], version: 1 });
  });

  it('в sessions нет содержимого сессии — только метаданные', () => {
    const columns = (
      db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columns).not.toContain('content');
    expect(columns).not.toContain('transcript');
    expect(columns).toContain('cwd');
  });
});

describe('реестр: проекты, люди, Bridge, сессии, департаменты', () => {
  it('хранит проекты и людей', () => {
    expect(listProjects(db).map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(getProject(db, 'p1')?.name).toBe('Проект 1');
    expect(getPerson(db, 'u1')?.displayName).toBe('Владелец');
  });

  it('обновляет last_seen у Bridge', () => {
    expect(getBridge(db, 'b1')?.lastSeen).toBeNull();
    touchBridge(db, 'b1', NOW);
    expect(getBridge(db, 'b1')?.lastSeen).toBe(NOW);
  });

  it('сохраняет метаданные сессии и переключает состояние', () => {
    const session = getSession(db, 's1');
    expect(session).toMatchObject({
      ownerId: 'u1',
      harness: 'claude',
      role: 'backend',
      online: true,
    });
    setSessionState(db, 's1', 'closed', LATER);
    setSessionOnline(db, 's1', false, LATER);
    expect(getSession(db, 's1')).toMatchObject({
      state: 'closed',
      online: false,
      updatedAt: LATER,
    });
    expect(listSessionsByProject(db, 'p1')).toHaveLength(1);
    expect(listSessionsByOwner(db, 'u1')).toHaveLength(1);
  });

  it('требует существующий Bridge (внешний ключ)', () => {
    expect(() =>
      upsertSession(
        db,
        {
          id: 's-bad',
          ownerId: 'u1',
          bridgeId: 'missing',
          info: {
            id: 's-bad',
            kind: 'codex',
            projectId: 'p1',
            cwd: '/tmp',
            title: 'x',
            state: 'closed',
            capabilities,
          },
          online: false,
        },
        NOW,
      ),
    ).toThrow();
  });

  it('не даёт двум департаментам одно имя в проекте', () => {
    upsertDepartment(db, { id: 'd1', projectId: 'p1', name: 'DevOps' });
    expect(() => upsertDepartment(db, { id: 'd2', projectId: 'p1', name: 'DevOps' })).toThrow();
    upsertDepartment(db, { id: 'd3', projectId: 'p2', name: 'DevOps' });
    expect(listDepartmentsByProject(db, 'p1')).toHaveLength(1);
  });
});

describe('права (spec 9.1)', () => {
  it('выдаёт и находит право только в своём guild/проекте', () => {
    grantPermission(db, {
      personId: 'u2',
      guildId: 'g1',
      projectId: 'p1',
      capability: 'command_text',
      grantedBy: 'u1',
      expiresAt: null,
    });
    expect(
      findPermission(db, {
        personId: 'u2',
        guildId: 'g1',
        projectId: 'p1',
        capability: 'command_text',
        now: NOW,
      }),
    ).toBeDefined();
    expect(
      findPermission(db, {
        personId: 'u2',
        guildId: 'g1',
        projectId: 'p2',
        capability: 'command_text',
        now: NOW,
      }),
    ).toBeUndefined();
    expect(
      findPermission(db, {
        personId: 'u2',
        guildId: 'g1',
        projectId: 'p1',
        capability: 'command_voice',
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it('не действует после истечения и после отзыва', () => {
    grantPermission(db, {
      personId: 'u2',
      guildId: 'g1',
      projectId: 'p1',
      capability: 'command_text',
      grantedBy: 'u1',
      expiresAt: EXPIRED,
    });
    expect(
      findPermission(db, {
        personId: 'u2',
        guildId: 'g1',
        projectId: 'p1',
        capability: 'command_text',
        now: NOW,
      }),
    ).toBeUndefined();

    grantPermission(db, {
      personId: 'u2',
      guildId: 'g1',
      projectId: 'p1',
      capability: 'command_text',
      grantedBy: 'u1',
      expiresAt: null,
    });
    revokePermission(db, {
      personId: 'u2',
      guildId: 'g1',
      projectId: 'p1',
      capability: 'command_text',
    });
    expect(listPermissions(db, 'u2', 'p1', NOW)).toEqual([]);
  });

  it('отклоняет неизвестное имя capability', () => {
    expect(() =>
      grantPermission(db, {
        personId: 'u2',
        guildId: 'g1',
        projectId: 'p1',
        capability: 'root' as never,
        grantedBy: 'u1',
        expiresAt: null,
      }),
    ).toThrow();
  });
});

describe('доступ к чужой сессии (spec 9.3 п.4a)', () => {
  it('владельцу можно, остальным по умолчанию нет', () => {
    expect(canTaskSession(db, { sessionId: 's1', personId: 'u1', now: NOW })).toBe(true);
    expect(canTaskSession(db, { sessionId: 's1', personId: 'u2', now: NOW })).toBe(false);
  });

  it('грант открывает доступ, истечение и отзыв закрывают', () => {
    grantSessionAccess(db, { sessionId: 's1', granteeId: 'u2', grantedBy: 'u1' });
    expect(canTaskSession(db, { sessionId: 's1', personId: 'u2', now: NOW })).toBe(true);
    revokeSessionAccess(db, 's1', 'u2');
    expect(canTaskSession(db, { sessionId: 's1', personId: 'u2', now: NOW })).toBe(false);

    grantSessionAccess(db, {
      sessionId: 's1',
      granteeId: 'u2',
      grantedBy: 'u1',
      expiresAt: EXPIRED,
    });
    expect(canTaskSession(db, { sessionId: 's1', personId: 'u2', now: NOW })).toBe(false);
  });
});

describe('подтверждения (spec 9)', () => {
  it('одобряет пending и не даёт решить дважды', () => {
    createApproval(db, {
      id: 'a1',
      projectId: 'p1',
      requestRef: 'req-1',
      risk: 'high',
      summary: 'terraform apply в prod',
      requestedBy: 'u1',
      expiresAt: LATER,
      createdAt: NOW,
    });
    expect(
      decideApproval(db, { id: 'a1', decision: 'approve', decidedBy: 'u1', now: NOW }),
    ).toEqual({
      ok: true,
    });
    expect(getApproval(db, 'a1')?.status).toBe('approved');
    expect(decideApproval(db, { id: 'a1', decision: 'deny', decidedBy: 'u1', now: NOW })).toEqual({
      ok: false,
      reason: 'not_pending',
    });
  });

  it('истёкшее подтверждение отклоняется и помечается expired', () => {
    createApproval(db, {
      id: 'a2',
      projectId: 'p1',
      requestRef: 'req-2',
      risk: 'medium',
      summary: 'force push',
      requestedBy: 'u1',
      expiresAt: NOW,
      createdAt: EXPIRED,
    });
    expect(
      decideApproval(db, { id: 'a2', decision: 'approve', decidedBy: 'u1', now: NOW }),
    ).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(getApproval(db, 'a2')?.status).toBe('expired');
  });

  it('массово истекает просроченные', () => {
    createApproval(db, {
      id: 'a3',
      projectId: 'p1',
      requestRef: 'req-3',
      risk: 'low',
      summary: 'x',
      requestedBy: 'u1',
      expiresAt: LATER,
      createdAt: NOW,
    });
    expect(expireApprovals(db, EXPIRED)).toBe(0);
    expect(expireApprovals(db, LATER)).toBe(1);
  });
});

describe('аудит (spec 9.1)', () => {
  it('пишет разрешённые и отклонённые действия, отказы отдельно', () => {
    recordAudit(db, {
      ts: NOW,
      actorId: 'u2',
      projectId: 'p1',
      channel: 'text',
      actionKind: 'text',
      capability: 'command_text',
      decision: 'deny',
      reason: 'нет права',
      details: { mention: 'DevOps' },
    });
    recordAudit(db, {
      ts: NOW,
      actorId: 'u1',
      projectId: 'p1',
      actionKind: 'button',
      decision: 'allow',
    });
    expect(listAudit(db)).toHaveLength(2);
    const denied = listDeniedAudit(db);
    expect(denied).toHaveLength(1);
    expect(denied[0]?.reason).toBe('нет права');
    expect(denied[0]?.details).toEqual({ mention: 'DevOps' });
  });
});

describe('шина: транспорты и журнал (spec 6.11)', () => {
  it('настройка пары перекрывает проект, порядок транспортов сохраняется', () => {
    setTransportConfig(db, {
      projectId: 'p1',
      transports: ['hub'],
      defaultMode: 'inject',
    });
    setTransportConfig(db, {
      projectId: 'p1',
      fromRole: 'backend',
      toRole: 'devops',
      transports: ['openrig', 'hub'],
      defaultMode: 'fork',
    });
    expect(
      getTransportConfig(db, { projectId: 'p1', fromRole: 'backend', toRole: 'devops' }),
    ).toMatchObject({ transports: ['openrig', 'hub'], defaultMode: 'fork' });
    expect(
      getTransportConfig(db, { projectId: 'p1', fromRole: 'ui', toRole: 'devops' }),
    ).toMatchObject({ transports: ['hub'], defaultMode: 'inject' });
    expect(getTransportConfig(db, { projectId: 'p2' })).toBeUndefined();
  });

  it('ведёт журнал сообщений и считает недавние для лимитера', () => {
    const base = {
      fromSession: 's1',
      toRef: 'backend',
      kind: 'question' as const,
      mode: 'fork' as const,
      channel: 'text' as const,
      transport: 'hub',
      status: 'delivered' as const,
    };
    recordAgentMessage(db, { ...base, id: 'm1', taskRef: 't1', createdAt: EXPIRED });
    recordAgentMessage(db, { ...base, id: 'm2', taskRef: 't1', createdAt: NOW });
    recordAgentMessage(db, { ...base, id: 'm3', taskRef: 't2', createdAt: NOW });
    expect(listAgentMessagesByTask(db, 't1').map((m) => m.id)).toEqual(['m1', 'm2']);
    updateAgentMessageStatus(db, 'm1', 'failed');
    expect(listAgentMessagesByTask(db, 't1')[0]?.status).toBe('failed');
    expect(countRecentAgentMessages(db, { fromSession: 's1', toRef: 'backend', since: NOW })).toBe(
      2,
    );
  });

  it('связывает сообщение Discord с сессией', () => {
    linkMessage(db, { discordMessageId: 'dm1', sessionId: 's1', direction: 'in', now: NOW });
    linkMessage(db, {
      discordMessageId: 'dm1',
      sessionId: 's1',
      eventId: 'evt-1',
      direction: 'out',
      now: NOW,
    });
    expect(findMessageLink(db, 'dm1')).toEqual({
      sessionId: 's1',
      eventId: 'evt-1',
      direction: 'out',
    });
  });
});

describe('очередь офлайн-Bridge (spec 6)', () => {
  it('выдаёт готовые по порядку, уважает лимит и TTL', () => {
    enqueueDelivery(db, {
      id: 'q1',
      sessionId: 's1',
      payload: { text: 'первое' },
      mode: 'queue',
      now: NOW,
      expiresAt: LATER,
    });
    enqueueDelivery(db, {
      id: 'q2',
      sessionId: 's1',
      payload: { text: 'второе' },
      mode: 'queue',
      now: '2026-12-14T10:01:00Z',
      expiresAt: LATER,
    });
    enqueueDelivery(db, {
      id: 'q3',
      sessionId: 's1',
      payload: { text: 'просрочено' },
      mode: 'queue',
      now: EXPIRED,
      expiresAt: NOW,
    });
    expect(countPendingBySession(db, 's1')).toBe(3);
    expect(expireDeliveries(db, NOW)).toBe(1);

    const first = claimDueDeliveries(db, { now: NOW, limit: 1 });
    expect(first.map((d) => d.id)).toEqual(['q1']);
    expect(first[0]?.payload).toEqual({ text: 'первое' });
    expect(claimDueDeliveries(db, { now: NOW }).map((d) => d.id)).toEqual(['q2']);

    markDelivery(db, 'q1', 'delivered');
    expect(countPendingBySession(db, 's1')).toBe(0);
  });
});

describe('аварийная остановка (spec 9.2)', () => {
  it('стоп проекта не трогает другой проект', () => {
    setStop(db, { scope: projectStopKey('p1'), byUser: 'u1', now: NOW });
    expect(isStopped(db, { projectId: 'p1' })).toBe(true);
    expect(isStopped(db, { projectId: 'p2' })).toBe(false);
    expect(getStop(db, projectStopKey('p1'))?.byUser).toBe('u1');
  });

  it('глобальный стоп блокирует возобновление проекта', () => {
    setStop(db, { scope: projectStopKey('p1'), byUser: 'u1', now: NOW });
    setStop(db, { scope: 'global', byUser: 'u1', now: NOW });
    expect(isStopped(db, { projectId: 'p2' })).toBe(true);
    expect(clearStop(db, projectStopKey('p1'))).toEqual({
      ok: false,
      reason: 'global_stop_active',
    });
    expect(listActiveStops(db)).toHaveLength(2);

    expect(clearStop(db, 'global')).toEqual({ ok: true });
    expect(isStopped(db, { projectId: 'p1' })).toBe(true);
    expect(clearStop(db, projectStopKey('p1'))).toEqual({ ok: true });
    expect(isStopped(db, { projectId: 'p1' })).toBe(false);
  });

  it('повторное снятие несуществующего стопа — not_stopped', () => {
    expect(clearStop(db, 'global')).toEqual({ ok: false, reason: 'not_stopped' });
  });
});
