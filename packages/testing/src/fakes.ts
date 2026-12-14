import type {
  Ack,
  AgentMessage,
  AgentTransport,
  Capabilities,
  DeliveryMode,
  DeliveryReceipt,
  DeliverMessage,
  SessionConnector,
  SessionEvent,
  SessionInfo,
  SessionRef,
  StopReport,
  StopRequest,
  UiEvent,
  Unsubscribe,
  UsageInfo,
} from 'protocol';

/** Фейковый коннектор для тестов: без процессов, но с честным контрактом. */
export const fakeCapabilities: Capabilities = {
  deliverLive: 'enforced',
  resumeClosed: 'best_effort',
  discoverSessions: 'enforced',
  events: 'enforced',
  askUser: 'enforced',
  approveTool: 'best_effort',
  stop: 'best_effort',
  usage: 'display_only',
  spawnGate: 'none',
};

export function makeSession(
  overrides: Partial<SessionInfo> & Pick<SessionInfo, 'id'>,
): SessionInfo {
  return {
    kind: 'claude',
    projectId: 'proj-x',
    cwd: `/home/user/code/${overrides.id}`,
    title: `Сессия ${overrides.id}`,
    state: 'live',
    capabilities: fakeCapabilities,
    ...overrides,
  };
}

export interface FakeConnectorOptions {
  sessions?: SessionInfo[];
  /** Задержка события-эха после deliver (spec 6.9: ход занимает время). */
  reportDelayMs?: number;
  now?: () => string;
}

/**
 * FakeConnector (F7): `discover` отдаёт 2 сессии, `deliver` через `reportDelayMs`
 * эмитит событие `report` с эхом текста, `stop` подтверждает остановку.
 * Повторный `deliver` с тем же `message.id` не создаёт второго события.
 */
export class FakeConnector implements SessionConnector {
  readonly kind = 'claude' as const;

  private readonly sessions: SessionInfo[];
  private readonly reportDelayMs: number;
  private readonly clock: () => string;
  private readonly handlers = new Set<(event: SessionEvent) => void>();
  private readonly deliveredIds = new Set<string>();

  /** Что коннектор получил — удобно проверять в тестах. */
  readonly delivered: Array<{ sessionId: string; message: DeliverMessage; mode: DeliveryMode }> =
    [];
  readonly stops: StopRequest[] = [];

  constructor(options: FakeConnectorOptions = {}) {
    this.sessions = options.sessions ?? [
      makeSession({ id: 'fake-1' }),
      makeSession({ id: 'fake-2' }),
    ];
    this.reportDelayMs = options.reportDelayMs ?? 100;
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  capabilities(): Capabilities {
    return fakeCapabilities;
  }

  discover(): SessionInfo[] {
    return this.sessions.map((session) => ({ ...session }));
  }

  attach(sessionId: string): Ack {
    return this.sessions.some((session) => session.id === sessionId)
      ? { ok: true }
      : { ok: false, reason: 'unknown_session' };
  }

  deliver(sessionId: string, message: DeliverMessage, mode: DeliveryMode): Ack {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return { ok: false, reason: 'unknown_session' };
    if (this.deliveredIds.has(message.id)) return { ok: true };

    this.deliveredIds.add(message.id);
    this.delivered.push({ sessionId, message, mode });
    const event = this.buildReport(session, message);
    setTimeout(() => {
      for (const handler of this.handlers) handler({ sessionId, event });
    }, this.reportDelayMs);
    return { ok: true };
  }

  events(handler: (event: SessionEvent) => void): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  stop(request: StopRequest): StopReport {
    this.stops.push(request);
    const inScope = this.sessions.filter((session) => {
      if (request.scope === 'global') return true;
      if (request.scope === 'project') return session.projectId === request.target;
      return session.id === request.target;
    });
    const report: StopReport = {
      scope: request.scope,
      requestedAt: this.clock(),
      results: inScope.map((session) => ({
        sessionId: session.id,
        status: 'stopped_confirmed' as const,
        at: this.clock(),
      })),
    };
    if (request.target !== undefined) report.target = request.target;
    return report;
  }

  usage(): UsageInfo {
    return {
      source: 'fake',
      capturedAt: this.clock(),
      windows: [{ id: 'session_5h', usedPercent: 42, resetsAt: this.clock(), durationMins: 300 }],
    };
  }

  private buildReport(session: SessionInfo, message: DeliverMessage): UiEvent {
    return {
      schema: 'ui.event/v0-proposed',
      event_id: `evt-${message.id}`,
      type: 'report',
      project: session.projectId,
      ref: message.id,
      actor: session.role ?? session.id,
      summary: `эхо: ${message.text}`,
      links: [],
      options: [],
      source: 'backend',
      ts: this.clock(),
    };
  }
}

export interface FakeTransportOptions {
  id?: string;
  reachable?: (from: SessionRef, to: SessionRef) => boolean;
  now?: () => string;
}

/** FakeTransport (F7): детерминированная доставка в памяти, без сети. */
export class FakeTransport implements AgentTransport {
  readonly id: string;

  private readonly reachable: (from: SessionRef, to: SessionRef) => boolean;
  private readonly clock: () => string;
  private readonly handlers = new Set<(message: AgentMessage) => void>();

  readonly deliveries: Array<{
    from: SessionRef;
    to: SessionRef;
    message: AgentMessage;
    mode: DeliveryReceipt['mode'];
  }> = [];

  constructor(options: FakeTransportOptions = {}) {
    this.id = options.id ?? 'fake';
    this.reachable = options.reachable ?? (() => true);
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  canReach(from: SessionRef, to: SessionRef): boolean {
    return this.reachable(from, to);
  }

  deliver(
    from: SessionRef,
    to: SessionRef,
    message: AgentMessage,
    mode: DeliveryReceipt['mode'],
  ): DeliveryReceipt {
    this.deliveries.push({ from, to, message, mode });
    return {
      transportId: this.id,
      mode,
      status: mode === 'fork' ? 'delivered' : 'queued',
      ref: `${this.id}-${this.deliveries.length}`,
      at: this.clock(),
    };
  }

  observe(handler: (message: AgentMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Сообщение, ушедшее мимо транспорта (напр. `rig send`) — для проверки `observe`. */
  emitObserved(message: AgentMessage): void {
    for (const handler of this.handlers) handler(message);
  }
}

export const sessionRef = (
  overrides: Partial<SessionRef> & Pick<SessionRef, 'sessionId'>,
): SessionRef => ({
  ownerId: 'u1',
  deviceId: 'd1',
  projectId: 'proj-x',
  ...overrides,
});
