import type {
  BridgeToHubMessage,
  HubToBridgeMessage,
  SessionConnector,
  SessionInfo,
  StopReport,
  Unsubscribe,
} from 'protocol';

/** То, что Bridge умеет делать с сообщением Hub (spec 6.2). */
export interface BridgeLink {
  send(message: BridgeToHubMessage): void;
}

export interface BridgeRuntimeOptions {
  bridgeId: string;
  /** Discord user id владельца устройства. */
  userId: string;
  device: string;
  version: string;
  connectors: SessionConnector[];
  link: BridgeLink;
  now?: () => string;
}

/**
 * Минимальный Bridge (F7): hello и список сессий при старте, `deliver` — в коннектор,
 * события коннектора — в Hub. Транспорт подставляется снаружи: WSS в продукте,
 * in-memory канал в тестах. Реальные live/resume/queue-режимы — дело коннекторов.
 */
export class BridgeRuntime {
  private readonly index = new Map<string, SessionConnector>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private readonly clock: () => string;
  private counter = 0;
  private started = false;

  constructor(private readonly options: BridgeRuntimeOptions) {
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  /** Все сессии, которые Bridge объявил Hub. */
  sessions(): SessionInfo[] {
    return this.options.connectors.flatMap((connector) => connector.discover());
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    for (const connector of this.options.connectors) {
      for (const session of connector.discover()) {
        this.index.set(session.id, connector);
      }
      this.unsubscribes.push(
        connector.events(({ sessionId, event }) => {
          this.send({
            type: 'event',
            id: this.nextId('evt'),
            ts: this.clock(),
            payload: { sessionId, event },
          });
        }),
      );
    }

    this.send({
      type: 'hello',
      id: this.nextId('hello'),
      ts: this.clock(),
      payload: {
        bridgeId: this.options.bridgeId,
        userId: this.options.userId,
        device: this.options.device,
        version: this.options.version,
        connectors: this.options.connectors.map((connector) => ({
          kind: connector.kind,
          capabilities: connector.capabilities(),
        })),
      },
    });

    this.send({
      type: 'sessions',
      id: this.nextId('sessions'),
      ts: this.clock(),
      payload: { list: this.sessions() },
    });
  }

  handle(message: HubToBridgeMessage): void {
    switch (message.type) {
      case 'deliver': {
        const connector = this.index.get(message.payload.sessionId);
        // Неизвестная сессия: Hub видит её в реестре, Bridge — нет. Без выдуманных ответов.
        connector?.deliver(
          message.payload.sessionId,
          message.payload.message,
          message.payload.mode,
        );
        return;
      }
      case 'stop': {
        const request = message.payload;
        const reports = this.options.connectors
          .map((connector) => connector.stop?.(request))
          .filter((report): report is StopReport => report !== undefined);
        // Отчёт уходит всегда: пустой список — «остановка не подтверждена» (spec 9.2 п.5),
        // а не тишина, которую Hub принял бы за успех.
        const report: StopReport = {
          scope: request.scope,
          requestedAt: reports[0]?.requestedAt ?? this.clock(),
          completedAt: this.clock(),
          results: reports.flatMap((item) => item.results),
        };
        if (request.target !== undefined) report.target = request.target;
        this.send({
          type: 'stopReport',
          id: this.nextId('stop'),
          ts: this.clock(),
          payload: report,
        });
        return;
      }
      case 'answer':
      case 'approve':
      case 'resume':
        // Требуют маппинга «запрос → сессия», который появляется вместе с реальными
        // коннекторами (I4/I5/I1r). В фейковой петле F7 этим путям делать нечего.
        return;
    }
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    this.index.clear();
    this.started = false;
  }

  private send(message: BridgeToHubMessage): void {
    this.options.link.send(message);
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }
}
