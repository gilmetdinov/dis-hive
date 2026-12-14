import { describe, expect, it } from 'vitest';
import type { Capabilities } from 'protocol';
import {
  LoopLimiter,
  checkAgentMessage,
  defaultMode,
  pickTransport,
  type BusSessionRef,
  type PermissionRecord,
  type TransportLike,
} from '../src/index';

const NOW = '2026-12-14T10:00:00Z';
const EXPIRED = '2026-12-14T09:00:00Z';

const ref = (
  overrides: Partial<BusSessionRef> & Pick<BusSessionRef, 'sessionId'>,
): BusSessionRef => ({
  ownerId: 'u1',
  deviceId: 'd1',
  projectId: 'proj-x',
  ...overrides,
});

const transport = (
  id: string,
  reach: (from: BusSessionRef, to: BusSessionRef) => boolean = () => true,
): TransportLike => ({
  id,
  canReach: reach,
});

const caps = (overrides: Partial<Capabilities> = {}): Capabilities => ({
  deliverLive: 'enforced',
  resumeClosed: 'best_effort',
  discoverSessions: 'enforced',
  events: 'enforced',
  askUser: 'enforced',
  approveTool: 'best_effort',
  stop: 'best_effort',
  usage: 'display_only',
  spawnGate: 'none',
  ...overrides,
});

const perm = (overrides: Partial<PermissionRecord> = {}): PermissionRecord => ({
  personId: 'u2',
  guildId: 'g1',
  projectId: 'proj-x',
  capability: 'command_text',
  grantedBy: 'u1',
  expiresAt: null,
  ...overrides,
});

describe('pickTransport (spec 6.11)', () => {
  const sameOwner = { from: ref({ sessionId: 'a' }), to: ref({ sessionId: 'b' }) };
  const otherOwner = {
    from: ref({ sessionId: 'a' }),
    to: ref({ sessionId: 'b', ownerId: 'u9' }),
  };

  it('берёт первый достижимый транспорт из списка', () => {
    const choice = pickTransport(
      sameOwner.from,
      sameOwner.to,
      { transports: ['openrig', 'hub'], defaultMode: 'inject' },
      [transport('openrig'), transport('hub')],
    );
    expect(choice.transport?.id).toBe('openrig');
    expect(choice.reason).toBe('configured');
  });

  it('падает на второй транспорт, если первый недостижим', () => {
    const choice = pickTransport(
      sameOwner.from,
      sameOwner.to,
      { transports: ['openrig', 'hub'], defaultMode: 'inject' },
      [transport('openrig', () => false), transport('hub')],
    );
    expect(choice.transport?.id).toBe('hub');
  });

  it('межлюдское — только hub, даже если openrig «достижим»', () => {
    const choice = pickTransport(
      otherOwner.from,
      otherOwner.to,
      { transports: ['openrig', 'hub'], defaultMode: 'inject' },
      [transport('openrig'), transport('hub')],
    );
    expect(choice.transport?.id).toBe('hub');
    expect(choice.reason).toBe('hub_required');
  });

  it('межмашинное того же владельца — тоже только hub (M11)', () => {
    const choice = pickTransport(
      sameOwner.from,
      { ...sameOwner.to, deviceId: 'd2' },
      { transports: ['openrig', 'hub'], defaultMode: 'inject' },
      [transport('openrig'), transport('hub')],
    );
    expect(choice.transport?.id).toBe('hub');
  });

  it('если hub не настроен для межлюдского — отказа, а не openrig', () => {
    const choice = pickTransport(
      otherOwner.from,
      otherOwner.to,
      { transports: ['openrig'], defaultMode: 'inject' },
      [transport('openrig')],
    );
    expect(choice.transport).toBeUndefined();
    expect(choice.reason).toBe('hub_required_but_missing');
  });

  it('если ни один транспорт не достижим — no_reachable_transport', () => {
    const choice = pickTransport(
      sameOwner.from,
      sameOwner.to,
      { transports: ['hub'], defaultMode: 'inject' },
      [transport('hub', () => false)],
    );
    expect(choice.reason).toBe('no_reachable_transport');
  });
});

describe('defaultMode (spec 6.11)', () => {
  it('вопрос адресату с резюмом — fork', () => {
    expect(defaultMode('question', caps({ resumeClosed: 'enforced' }))).toBe('fork');
    expect(defaultMode('question', caps({ resumeClosed: 'best_effort' }))).toBe('fork');
  });

  it('вопрос адресату без резюма — inject', () => {
    expect(defaultMode('question', caps({ resumeClosed: 'none' }))).toBe('inject');
    expect(defaultMode('question', caps({ resumeClosed: 'display_only' }))).toBe('inject');
  });

  it('задачи и ответы всегда inject', () => {
    for (const kind of ['task', 'answer', 'fyi'] as const) {
      expect(defaultMode(kind, caps())).toBe('inject');
    }
  });
});

describe('checkAgentMessage (spec 6.11, M10/M11)', () => {
  const sender = { ownerId: 'u2' };
  const target = { sessionId: 's-owner', ownerId: 'u1', projectId: 'proj-x' };

  it('свои сессии — без ограничений', () => {
    expect(checkAgentMessage({ ownerId: 'u1' }, target, [], [], NOW)).toEqual({ ok: true });
  });

  it('чужой агент без command_text не доходит', () => {
    expect(checkAgentMessage(sender, target, [], [], NOW)).toEqual({
      ok: false,
      reason: 'no_command_text',
    });
  });

  it('command_text есть, но владелец сессии не дал грант — отказ (M10)', () => {
    expect(checkAgentMessage(sender, target, [perm()], [], NOW)).toEqual({
      ok: false,
      reason: 'no_session_grant',
    });
  });

  it('command_text и грант — доставка разрешена (M11)', () => {
    expect(
      checkAgentMessage(
        sender,
        target,
        [perm()],
        [{ sessionId: 's-owner', granteeId: 'u2', expiresAt: null }],
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('истёкшие право или грант не действуют', () => {
    expect(checkAgentMessage(sender, target, [perm({ expiresAt: EXPIRED })], [], NOW)).toEqual({
      ok: false,
      reason: 'no_command_text',
    });
    expect(
      checkAgentMessage(
        sender,
        target,
        [perm()],
        [{ sessionId: 's-owner', granteeId: 'u2', expiresAt: EXPIRED }],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'no_session_grant' });
  });

  it('право на другой проект не даёт доступа', () => {
    expect(
      checkAgentMessage(
        sender,
        target,
        [perm({ projectId: 'proj-y' })],
        [{ sessionId: 's-owner', granteeId: 'u2', expiresAt: null }],
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'no_command_text' });
  });
});

describe('LoopLimiter (spec 6.11, R-Loops)', () => {
  const limits = {
    messagesPerMinute: 3,
    messagesPerTask: 5,
    chainDepth: 2,
    pingPongCount: 3,
    forksPerTask: 1,
  };
  const message = (
    overrides: Partial<{
      from: string;
      to: string;
      taskRef: string;
      chainDepth: number;
      mode: 'inject' | 'fork';
    }> = {},
  ) => ({
    from: 'a',
    to: 'b',
    taskRef: 't1',
    chainDepth: 1,
    mode: 'inject' as const,
    ...overrides,
  });

  it('считает минуту и отпускает окно через минуту', () => {
    let now = 0;
    const limiter = new LoopLimiter(limits, () => now);
    expect(limiter.observe(message({ from: `a1`, to: `b1` })).decision).toBe('allow');
    expect(limiter.observe(message({ from: `a2`, to: `b2` })).decision).toBe('allow');
    expect(limiter.observe(message({ from: `a3`, to: `b3` })).decision).toBe('allow');
    expect(limiter.observe(message({ from: `a4`, to: `b4` }))).toEqual({
      decision: 'pause',
      reason: 'rate_limit',
    });

    now = 61_000;
    expect(limiter.observe(message({ from: `a5`, to: `b5` })).decision).toBe('allow');
  });

  it('останавливает на лимите задачи', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, pingPongCount: 100 },
      () => 0,
    );
    for (let index = 0; index < 5; index += 1) {
      expect(limiter.observe(message({ from: `a${index}`, to: `b${index}` })).decision).toBe(
        'allow',
      );
    }
    expect(limiter.observe(message({ from: 'a9', to: 'b9' }))).toEqual({
      decision: 'pause',
      reason: 'task_limit',
    });
  });

  it('не смешивает задачи', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, pingPongCount: 100 },
      () => 0,
    );
    for (let index = 0; index < 5; index += 1) limiter.observe(message({ taskRef: 't1' }));
    expect(limiter.observe(message({ taskRef: 't2' })).decision).toBe('allow');
    expect(limiter.snapshot().perTask).toMatchObject({ t1: 5, t2: 1 });
  });

  it('режет слишком глубокую цепочку', () => {
    const limiter = new LoopLimiter(limits, () => 0);
    expect(limiter.observe(message({ chainDepth: 3 }))).toEqual({
      decision: 'pause',
      reason: 'chain_depth',
    });
  });

  it('детектит пинг-понг A↔B больше N раз', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, messagesPerTask: 100 },
      () => 0,
    );
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'b', to: 'a' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'b', to: 'a' }))).toEqual({
      decision: 'pause',
      reason: 'ping_pong',
    });
  });

  it('одно направление подряд — не пинг-понг', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, messagesPerTask: 100, pingPongCount: 1 },
      () => 0,
    );
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('allow');
  });

  it('ограничивает форки на задачу, inject — нет', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, messagesPerTask: 100, pingPongCount: 100 },
      () => 0,
    );
    expect(limiter.observe(message({ from: 'a', to: 'b', mode: 'fork' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'c', to: 'd', mode: 'inject' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'e', to: 'f', mode: 'fork' }))).toEqual({
      decision: 'pause',
      reason: 'fork_limit',
    });
  });

  it('пауза не расходует лимит задачи', () => {
    const limiter = new LoopLimiter(
      { ...limits, messagesPerMinute: 100, pingPongCount: 2 },
      () => 0,
    );
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'b', to: 'a' })).decision).toBe('allow');
    expect(limiter.observe(message({ from: 'a', to: 'b' })).decision).toBe('pause');
    expect(limiter.snapshot().perTask['t1']).toBe(2);
  });
});
