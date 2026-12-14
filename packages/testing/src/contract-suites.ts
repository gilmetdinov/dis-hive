import { describe, expect, it } from 'vitest';
import {
  capabilitiesSchema,
  deliveryReceiptSchema,
  sessionInfoSchema,
  stopReportSchema,
  type AgentMessage,
  type AgentTransport,
  type SessionConnector,
} from 'protocol';

const flushDefault = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

const THANKS: AgentMessage = {
  fromSession: 'session-a',
  to: 'session-b',
  text: 'привет',
  kind: 'fyi',
  mode: 'inject',
  channel: 'text',
};

/**
 * Набор проверок контракта `SessionConnector` (spec 6.2). Гоняется на фейках (F7)
 * и на настоящих коннекторах: если коннектор не проходит — он не готов.
 */
export function connectorContractSuite(
  name: string,
  factory: () => SessionConnector,
  options: { flush?: () => Promise<void> } = {},
): void {
  const flush = options.flush ?? flushDefault;

  describe(`${name}: контракт SessionConnector`, () => {
    it('честно отвечает по всем точкам возможностей', () => {
      const capabilities = factory().capabilities();
      expect(() => capabilitiesSchema.parse(capabilities)).not.toThrow();
      expect(Object.keys(capabilities).sort()).toEqual(
        [
          'approveTool',
          'askUser',
          'deliverLive',
          'discoverSessions',
          'events',
          'resumeClosed',
          'spawnGate',
          'stop',
          'usage',
        ].sort(),
      );
    });

    it('discover отдаёт валидные SessionInfo с уникальными id', () => {
      const connector = factory();
      const sessions = connector.discover();
      expect(sessions.length).toBeGreaterThan(0);
      for (const session of sessions) {
        expect(() => sessionInfoSchema.parse(session)).not.toThrow();
      }
      const ids = sessions.map((session) => session.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('attach подтверждает известную сессию и отказывает чужой', () => {
      const connector = factory();
      const [first] = connector.discover();
      expect(first).toBeDefined();
      if (!first) return;
      expect(connector.attach(first.id).ok).toBe(true);
      expect(connector.attach('unknown-session').ok).toBe(false);
    });

    it('deliver идемпотентен по message.id', async () => {
      const connector = factory();
      const [first] = connector.discover();
      expect(first).toBeDefined();
      if (!first) return;

      const events: string[] = [];
      const unsubscribe = connector.events(({ event }) => events.push(event.event_id));
      const message = { id: 'contract-msg-1', text: 'проверка', author: 'u1', attachments: [] };

      expect(connector.deliver(first.id, message, 'live').ok).toBe(true);
      expect(connector.deliver(first.id, message, 'live').ok).toBe(true);
      await flush();
      unsubscribe();

      expect(events).toHaveLength(1);
    });

    it('deliver в неизвестную сессию отклоняется', () => {
      const connector = factory();
      const ack = connector.deliver(
        'unknown-session',
        { id: 'contract-msg-2', text: 'x', author: 'u1', attachments: [] },
        'queue',
      );
      expect(ack.ok).toBe(false);
    });

    it('stop проекта трогает только сессии этого проекта (spec 9.2)', () => {
      const connector = factory();
      if (!connector.stop) return;
      const sessions = connector.discover();
      const [first] = sessions;
      expect(first).toBeDefined();
      if (!first) return;

      const report = connector.stop({ scope: 'project', target: first.projectId });
      expect(() => stopReportSchema.parse(report)).not.toThrow();
      expect(report.target).toBe(first.projectId);
      expect(report.results.map((result) => result.sessionId).sort()).toEqual(
        sessions
          .filter((session) => session.projectId === first.projectId)
          .map((session) => session.id)
          .sort(),
      );

      const foreign = connector.stop({ scope: 'project', target: '__contract_no_such_project__' });
      expect(foreign.results).toEqual([]);
    });

    it('stop сессии трогает только её, global — все', () => {
      const connector = factory();
      if (!connector.stop) return;
      const sessions = connector.discover();
      const [first] = sessions;
      if (!first) return;

      const one = connector.stop({ scope: 'session', target: first.id });
      expect(one.results.map((result) => result.sessionId)).toEqual([first.id]);

      const all = connector.stop({ scope: 'global' });
      expect(() => stopReportSchema.parse(all)).not.toThrow();
      expect(all.results).toHaveLength(sessions.length);
    });

    it('usage, если заявлен, помечает время снимка', () => {
      const connector = factory();
      if (!connector.usage) return;
      const usage = connector.usage();
      expect(Number.isNaN(Date.parse(usage.capturedAt))).toBe(false);
      expect(usage.source.length).toBeGreaterThan(0);
    });
  });
}

/**
 * Набор проверок контракта `AgentTransport` (spec 6.11): квитанция валидна,
 * транспорт не заявляет доставку, которую не подтверждает.
 */
export function transportContractSuite(name: string, factory: () => AgentTransport): void {
  const from = { sessionId: 'session-a', ownerId: 'u1', deviceId: 'd1', projectId: 'proj-x' };
  const to = { sessionId: 'session-b', ownerId: 'u1', deviceId: 'd1', projectId: 'proj-x' };

  describe(`${name}: контракт AgentTransport`, () => {
    it('canReach возвращает boolean', () => {
      const transport = factory();
      expect(typeof transport.canReach(from, to)).toBe('boolean');
    });

    it('deliver отдаёт валидную квитанцию со своим id', () => {
      const transport = factory();
      const receipt = transport.deliver(from, to, THANKS, 'inject');
      expect(() => deliveryReceiptSchema.parse(receipt)).not.toThrow();
      expect(receipt.transportId).toBe(transport.id);
      expect(receipt.mode).toBe('inject');
    });

    it('режим fork отражается в квитанции', () => {
      const transport = factory();
      expect(transport.deliver(from, to, { ...THANKS, kind: 'question' }, 'fork').mode).toBe(
        'fork',
      );
    });

    it('observe, если реализован, даёт отписку', () => {
      const transport = factory();
      if (!transport.observe) return;
      const unsubscribe = transport.observe(() => {});
      expect(typeof unsubscribe).toBe('function');
      unsubscribe();
    });
  });
}
