import type { AgentDeliveryMode, AgentMessageKind, Capabilities } from 'protocol';
import type { PermissionRecord } from './router/policy.js';

/**
 * Межагентская шина (spec 6.11): выбор транспорта, режим по умолчанию,
 * проверка «агент не получает прав больше своего человека» и лимитер петель.
 */

export interface BusSessionRef {
  sessionId: string;
  ownerId: string;
  deviceId: string;
  projectId: string;
}

export interface TransportLike {
  id: string;
  canReach(from: BusSessionRef, to: BusSessionRef): boolean;
}

export interface BusConfig {
  /** Упорядоченный список транспортов проекта или пары департаментов. */
  transports: string[];
  defaultMode: AgentDeliveryMode;
}

export type TransportChoice =
  | { transport: TransportLike; reason: 'configured' | 'hub_required' }
  | { transport?: undefined; reason: 'hub_required_but_missing' | 'no_reachable_transport' };

/**
 * Первый транспорт из настроенного списка, у которого `canReach` = true.
 * Межлюдское и межмашинное — только `hub` (spec 6.11): прямые транспорты
 * (`openrig`) разрешены лишь между сессиями одного владельца на одной машине.
 */
export function pickTransport(
  from: BusSessionRef,
  to: BusSessionRef,
  config: BusConfig,
  transports: TransportLike[],
): TransportChoice {
  const sameOwner = from.ownerId === to.ownerId;
  const sameDevice = from.deviceId === to.deviceId;
  const byId = new Map(transports.map((transport) => [transport.id, transport]));

  const ordered = config.transports
    .map((id) => byId.get(id))
    .filter((transport): transport is TransportLike => transport !== undefined);

  if (!sameOwner || !sameDevice) {
    const hub = byId.get('hub');
    if (!hub) return { reason: 'hub_required_but_missing' };
    return hub.canReach(from, to)
      ? { transport: hub, reason: 'hub_required' }
      : { reason: 'hub_required_but_missing' };
  }

  const reachable = ordered.find((transport) => transport.canReach(from, to));
  return reachable
    ? { transport: reachable, reason: 'configured' }
    : { reason: 'no_reachable_transport' };
}

/**
 * Режим доставки по умолчанию: `question` — консультация форком, если адресат
 * умеет продолжать закрытую сессию (форк — это резюм с ветвлением); иначе и для
 * задач/ответов — `inject` (spec 6.11).
 */
export function defaultMode(kind: AgentMessageKind, targetCaps: Capabilities): AgentDeliveryMode {
  if (kind !== 'question') return 'inject';
  return targetCaps.resumeClosed === 'enforced' || targetCaps.resumeClosed === 'best_effort'
    ? 'fork'
    : 'inject';
}

export interface SessionGrantInput {
  sessionId: string;
  granteeId: string;
  expiresAt: string | null;
}

export type AgentMessageCheck =
  { ok: true } | { ok: false; reason: 'no_command_text' | 'no_session_grant' };

/**
 * Агент не получает прав больше, чем у его человека (spec 6.11, 9.3 п.4a, M10/M11):
 * межлюдская доставка требует `command_text` владельца исходной сессии на проект
 * адресата **и** гранта владельца целевой сессии. Свои сессии — без ограничений.
 */
export function checkAgentMessage(
  sender: { ownerId: string },
  target: { sessionId: string; ownerId: string; projectId: string },
  permissions: PermissionRecord[],
  grants: SessionGrantInput[],
  now: string,
): AgentMessageCheck {
  if (sender.ownerId === target.ownerId) return { ok: true };

  const canCommand = permissions.some(
    (perm) =>
      perm.personId === sender.ownerId &&
      perm.projectId === target.projectId &&
      perm.capability === 'command_text' &&
      (perm.expiresAt === null || perm.expiresAt > now),
  );
  if (!canCommand) return { ok: false, reason: 'no_command_text' };

  const hasGrant = grants.some(
    (grant) =>
      grant.sessionId === target.sessionId &&
      grant.granteeId === sender.ownerId &&
      (grant.expiresAt === null || grant.expiresAt > now),
  );
  return hasGrant ? { ok: true } : { ok: false, reason: 'no_session_grant' };
}

export interface LoopLimits {
  /** Сообщений в минуту на пару. */
  messagesPerMinute: number;
  /** Сообщений на задачу. */
  messagesPerTask: number;
  /** Максимальная глубина цепочки. */
  chainDepth: number;
  /** Сколько раз пара A↔B может обменяться, прежде чем это пинг-понг. */
  pingPongCount: number;
  /** Форков на задачу. */
  forksPerTask: number;
}

export type LoopPauseReason =
  'rate_limit' | 'task_limit' | 'chain_depth' | 'ping_pong' | 'fork_limit';

export type LoopDecision = { decision: 'allow' } | { decision: 'pause'; reason: LoopPauseReason };

export interface LoopMessage {
  from: string;
  to: string;
  taskRef: string;
  chainDepth: number;
  mode: AgentDeliveryMode;
}

/**
 * Лимитер петель (spec 6.11): минута, задача, глубина цепочки, пинг-понг A↔B,
 * форки. Разрешённые сообщения записываются в состояние; пауза — не записывается.
 * Время инъектируется, поэтому тесты детерминированные.
 */
export class LoopLimiter {
  private readonly timestamps: number[] = [];
  private readonly perTask = new Map<string, number>();
  private readonly forksPerTask = new Map<string, number>();
  private last: { from: string; to: string } | undefined;
  private pingPong = 0;

  constructor(
    private readonly limits: LoopLimits,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  observe(message: LoopMessage): LoopDecision {
    const now = this.clock();

    if (message.chainDepth > this.limits.chainDepth)
      return { decision: 'pause', reason: 'chain_depth' };

    const minuteAgo = now - 60_000;
    while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) <= minuteAgo) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.limits.messagesPerMinute) {
      return { decision: 'pause', reason: 'rate_limit' };
    }

    const taskCount = this.perTask.get(message.taskRef) ?? 0;
    if (taskCount >= this.limits.messagesPerTask) {
      return { decision: 'pause', reason: 'task_limit' };
    }

    if (
      message.mode === 'fork' &&
      (this.forksPerTask.get(message.taskRef) ?? 0) >= this.limits.forksPerTask
    ) {
      return { decision: 'pause', reason: 'fork_limit' };
    }

    // Пинг-понг: A→B, B→A, A→B … считаем подряд идущие обмены туда-обратно.
    const backAndForth =
      this.last !== undefined && this.last.from === message.to && this.last.to === message.from;
    const nextPingPong = backAndForth ? this.pingPong + 1 : 1;
    if (nextPingPong > this.limits.pingPongCount) {
      return { decision: 'pause', reason: 'ping_pong' };
    }

    this.timestamps.push(now);
    this.perTask.set(message.taskRef, taskCount + 1);
    if (message.mode === 'fork') {
      this.forksPerTask.set(message.taskRef, (this.forksPerTask.get(message.taskRef) ?? 0) + 1);
    }
    this.last = { from: message.from, to: message.to };
    this.pingPong = nextPingPong;

    return { decision: 'allow' };
  }

  /** Текущее состояние — для `#decisions` и тестов. */
  snapshot(): {
    perTask: Record<string, number>;
    forks: Record<string, number>;
    windowSize: number;
  } {
    return {
      perTask: Object.fromEntries(this.perTask),
      forks: Object.fromEntries(this.forksPerTask),
      windowSize: this.timestamps.length,
    };
  }
}
