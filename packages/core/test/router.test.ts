import { describe, expect, it } from 'vitest';
import type { PermissionRecord } from '../src/index';
import {
  authorize,
  canDecideApproval,
  resolveAddressee,
  resolveStopScope,
  type AddressConfig,
  type DiscordMessageLike,
} from '../src/index';

const NOW = '2026-12-14T10:00:00Z';
const LATER = '2026-12-14T11:00:00Z';
const EXPIRED = '2026-12-14T09:00:00Z';

const config: AddressConfig = {
  projectId: 'proj-x',
  departments: [
    { id: 'd-backend', name: 'Backend', discordRoleId: 'role-backend' },
    { id: 'd-devops', name: 'DevOps', discordRoleId: 'role-devops' },
  ],
  agents: [
    { id: 'agent-a', projectId: 'proj-x', departmentId: 'd-backend' },
    { id: 'agent-b', projectId: 'proj-x', departmentId: 'd-devops' },
    { id: 'agent-other', projectId: 'proj-y' },
  ],
};

const message = (overrides: Partial<DiscordMessageLike> = {}): DiscordMessageLike => ({
  id: 'dm-1',
  authorId: 'u1',
  content: 'задача',
  mentions: [],
  mentionRoleIds: [],
  ...overrides,
});

const perm = (overrides: Partial<PermissionRecord> = {}): PermissionRecord => ({
  personId: 'u1',
  guildId: 'g1',
  projectId: 'proj-x',
  capability: 'command_text',
  grantedBy: 'owner',
  expiresAt: null,
  ...overrides,
});

describe('resolveAddressee (spec 8.4, критерии 8a/8b/13/15)', () => {
  it('8a: настоящее упоминание роли доставляет департаменту проекта', () => {
    const result = resolveAddressee(message({ mentionRoleIds: ['role-backend'] }), config);
    expect(result).toEqual({
      kind: 'address',
      addressees: [{ kind: 'department', departmentId: 'd-backend', name: 'Backend' }],
    });
  });

  it('8b: имя роли словом или текстовое «@DevOps» — не адресация', () => {
    expect(resolveAddressee(message({ content: 'DevOps, почини деплой' }), config)).toEqual({
      kind: 'none',
      reason: 'no_real_mention',
    });
    expect(resolveAddressee(message({ content: '@DevOps почини деплой' }), config)).toEqual({
      kind: 'none',
      reason: 'text_only_mention',
    });
  });

  it('упоминание обычного участника не адресация агенту', () => {
    expect(
      resolveAddressee(message({ mentions: [{ id: 'random-user', kind: 'user' }] }), config),
    ).toEqual({ kind: 'none', reason: 'no_real_mention' });
  });

  it('сообщения ботов и вебхуков игнорируются', () => {
    expect(
      resolveAddressee(message({ authorIsBot: true, mentionRoleIds: ['role-backend'] }), config),
    ).toEqual({ kind: 'none', reason: 'bot_or_webhook' });
    expect(
      resolveAddressee(message({ webhookId: 'wh-1', mentionRoleIds: ['role-backend'] }), config),
    ).toEqual({ kind: 'none', reason: 'bot_or_webhook' });
  });

  it('15: упоминание агента чужого проекта отклоняет сообщение', () => {
    const result = resolveAddressee(
      message({ mentions: [{ id: 'agent-other', kind: 'user' }] }),
      config,
    );
    expect(result).toEqual({
      kind: 'reject',
      reason: 'foreign_project',
      foreignIds: ['agent-other'],
    });
  });

  it('смешанное упоминание своего и чужого агента — отказ целиком', () => {
    const result = resolveAddressee(
      message({
        mentionRoleIds: ['role-backend'],
        mentions: [{ id: 'agent-other', kind: 'user' }],
      }),
      config,
    );
    expect(result.kind).toBe('reject');
  });

  it('упоминание конкретной сессии своего проекта адресует её', () => {
    const result = resolveAddressee(
      message({ mentions: [{ id: 'agent-a', kind: 'user' }] }),
      config,
    );
    expect(result).toEqual({
      kind: 'address',
      addressees: [{ kind: 'session', sessionId: 'agent-a', departmentId: 'd-backend' }],
    });
  });

  it('несколько адресатов в одном сообщении — все в списке', () => {
    const result = resolveAddressee(
      message({
        mentionRoleIds: ['role-backend', 'role-devops'],
        mentions: [{ id: 'agent-b', kind: 'user' }],
      }),
      config,
    );
    expect(result.kind).toBe('address');
    if (result.kind === 'address') expect(result.addressees).toHaveLength(3);
  });
});

describe('authorize (spec 9.1, критерии 13/15/16/17)', () => {
  it('разрешает действие с активным правом', () => {
    expect(authorize('u1', 'g1', 'proj-x', 'proj-x', 'command_text', [perm()], NOW)).toEqual({
      decision: 'allow',
      reason: 'granted',
    });
  });

  it('deny-by-default: нет записи — нет права', () => {
    expect(authorize('u2', 'g1', 'proj-x', 'proj-x', 'command_text', [perm()], NOW)).toEqual({
      decision: 'deny',
      reason: 'no_permission',
    });
  });

  it('15: управление из канала другого проекта отклоняется', () => {
    expect(authorize('u1', 'g1', 'proj-y', 'proj-x', 'command_text', [perm()], NOW)).toEqual({
      decision: 'deny',
      reason: 'foreign_project',
    });
  });

  it('чужой сервер не даёт права', () => {
    expect(authorize('u1', 'g2', 'proj-x', 'proj-x', 'command_text', [perm()], NOW)).toEqual({
      decision: 'deny',
      reason: 'no_permission',
    });
  });

  it('другая capability не подходит', () => {
    expect(authorize('u1', 'g1', 'proj-x', 'proj-x', 'command_voice', [perm()], NOW)).toEqual({
      decision: 'deny',
      reason: 'no_permission',
    });
  });

  it('16: истёкшее право не действует', () => {
    expect(
      authorize(
        'u1',
        'g1',
        'proj-x',
        'proj-x',
        'command_text',
        [perm({ expiresAt: EXPIRED })],
        NOW,
      ),
    ).toEqual({ decision: 'deny', reason: 'expired' });
  });

  it('действующее право с будущим сроком разрешает', () => {
    expect(
      authorize('u1', 'g1', 'proj-x', 'proj-x', 'command_text', [perm({ expiresAt: LATER })], NOW)
        .decision,
    ).toBe('allow');
  });

  it('13: неавторизованный «@DevOps rm -rf /» не проходит авторизацию', () => {
    expect(
      authorize('stranger', 'g1', 'proj-x', 'proj-x', 'command_text', [perm()], NOW).decision,
    ).toBe('deny');
  });
});

describe('canDecideApproval (spec 9, критерий 17)', () => {
  const request = {
    requestId: 'a1',
    requestedBy: 'u2',
    decidedBy: 'u1',
    ownerId: 'u1',
    status: 'pending' as const,
    expiresAt: LATER,
    capability: 'approve_high' as const,
    guildId: 'g1',
    projectId: 'proj-x',
  };
  const approver = [perm({ personId: 'u1', capability: 'approve_high' })];

  it('утверждающий с правом может утвердить чужой запрос', () => {
    expect(canDecideApproval(request, approver, NOW)).toEqual({ ok: true });
  });

  it('автор не может утвердить свой запрос, если он не владелец', () => {
    expect(
      canDecideApproval(
        { ...request, decidedBy: 'u2' },
        [perm({ personId: 'u2', capability: 'approve_high' })],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'self_approval' });
  });

  it('владелец может утвердить свой запрос', () => {
    expect(
      canDecideApproval({ ...request, requestedBy: 'u1', decidedBy: 'u1' }, approver, NOW),
    ).toEqual({ ok: true });
  });

  it('без права approve_high решение отклоняется', () => {
    expect(canDecideApproval({ ...request, capability: 'approve_medium' }, approver, NOW)).toEqual({
      ok: false,
      reason: 'not_approver',
    });
  });

  it('истёкший запрос отклоняется', () => {
    expect(canDecideApproval({ ...request, expiresAt: EXPIRED }, approver, NOW)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('повторное решение по закрытому запросу отклоняется', () => {
    expect(canDecideApproval({ ...request, status: 'approved' }, approver, NOW)).toEqual({
      ok: false,
      reason: 'already_decided',
    });
  });

  it('истёкшее право утверждающего не считается', () => {
    expect(
      canDecideApproval(
        request,
        [perm({ personId: 'u1', capability: 'approve_high', expiresAt: EXPIRED })],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'not_approver' });
  });
});

describe('canDecideApproval: место права (ревью P1.3)', () => {
  const request = {
    requestId: 'a1',
    requestedBy: 'u2',
    decidedBy: 'u1',
    ownerId: 'u1',
    status: 'pending' as const,
    expiresAt: LATER,
    capability: 'approve_high' as const,
    guildId: 'g1',
    projectId: 'proj-x',
  };

  it('approve_high в другом проекте не даёт права утверждать здесь', () => {
    expect(
      canDecideApproval(
        request,
        [perm({ personId: 'u1', capability: 'approve_high', projectId: 'proj-y' })],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'not_approver' });
  });

  it('approve_high на другом сервере не считается', () => {
    expect(
      canDecideApproval(
        request,
        [perm({ personId: 'u1', capability: 'approve_high', guildId: 'g2' })],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'not_approver' });
  });

  it('время сравнивается как момент, а не как строка', () => {
    // '…10:00:00.500Z' > '…10:00:00Z' как момент, но меньше как строка.
    expect(
      canDecideApproval(
        { ...request, expiresAt: '2026-12-14T10:00:00.500Z' },
        [perm({ personId: 'u1', capability: 'approve_high' })],
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      canDecideApproval(
        { ...request, expiresAt: '2026-12-14T13:59:00+04:00' },
        [perm({ personId: 'u1', capability: 'approve_high' })],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('resolveStopScope (spec 9.2, критерии 8e/8f)', () => {
  it('короткое «стоп» в канале проекта останавливает проект', () => {
    expect(resolveStopScope({ kind: 'text', text: 'стоп', channelProjectId: 'proj-x' })).toEqual({
      kind: 'stop',
      scope: 'project:proj-x',
    });
  });

  it('8e: фраза без явной области вне проектного канала — ambiguous', () => {
    expect(resolveStopScope({ kind: 'text', text: 'стоп', channelProjectId: undefined })).toEqual({
      kind: 'ambiguous',
    });
  });

  it('«остановите всё» — явное глобальное действие', () => {
    expect(
      resolveStopScope({
        kind: 'text',
        text: 'ребята, остановите всё',
        channelProjectId: 'proj-x',
      }),
    ).toEqual({ kind: 'stop', scope: 'global' });
  });

  it('глобальное указание и слово «проект» вместе — ambiguous', () => {
    expect(
      resolveStopScope({
        kind: 'text',
        text: 'стоп всё в проекте proj-x',
        channelProjectId: 'proj-x',
      }),
    ).toEqual({ kind: 'ambiguous' });
  });

  it('текст без слова остановки ничего не останавливает', () => {
    expect(resolveStopScope({ kind: 'text', text: 'продолжаем работу' })).toEqual({ kind: 'none' });
  });

  it('кнопка «Стоп проекта» без проекта канала — ambiguous', () => {
    expect(resolveStopScope({ kind: 'button', scope: 'project' })).toEqual({ kind: 'ambiguous' });
  });

  it('кнопки со явной областью работают', () => {
    expect(
      resolveStopScope({ kind: 'button', scope: 'project', channelProjectId: 'proj-x' }),
    ).toEqual({ kind: 'stop', scope: 'project:proj-x' });
    expect(resolveStopScope({ kind: 'button', scope: 'global' })).toEqual({
      kind: 'stop',
      scope: 'global',
    });
  });
});
