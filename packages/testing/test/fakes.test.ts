import { describe, expect, it } from 'vitest';
import { FakeConnector, FakeTransport, makeSession } from '../src/index';
import { connectorContractSuite, transportContractSuite } from '../src/index';

connectorContractSuite('FakeConnector', () => new FakeConnector({ reportDelayMs: 0 }), {
  flush: () => new Promise((resolve) => setTimeout(resolve, 5)),
});

connectorContractSuite(
  'FakeConnector (два проекта)',
  () =>
    new FakeConnector({
      reportDelayMs: 0,
      sessions: [
        makeSession({ id: 'x-1', projectId: 'proj-x' }),
        makeSession({ id: 'x-2', projectId: 'proj-x' }),
        makeSession({ id: 'y-1', projectId: 'proj-y' }),
      ],
    }),
  { flush: () => new Promise((resolve) => setTimeout(resolve, 5)) },
);

transportContractSuite('FakeTransport', () => new FakeTransport());

describe('FakeConnector: поведение для петли Hub ↔ Bridge', () => {
  it('отдаёт две сессии по умолчанию', () => {
    expect(new FakeConnector().discover().map((session) => session.id)).toEqual([
      'fake-1',
      'fake-2',
    ]);
  });

  it('эмитит эхо-событие после задержки и не дублирует по msg.id', async () => {
    const connector = new FakeConnector({ reportDelayMs: 0 });
    const events: string[] = [];
    connector.events(({ event }) => events.push(event.summary));
    connector.deliver('fake-1', { id: 'm1', text: 'раз', author: 'u1', attachments: [] }, 'live');
    connector.deliver('fake-1', { id: 'm1', text: 'раз', author: 'u1', attachments: [] }, 'live');
    connector.deliver('fake-1', { id: 'm2', text: 'два', author: 'u1', attachments: [] }, 'live');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['эхо: раз', 'эхо: два']);
  });

  it('подтверждает остановку по всем сессиям', () => {
    const report = new FakeConnector().stop({ scope: 'global' });
    expect(report.scope).toBe('global');
    expect(report.results.every((result) => result.status === 'stopped_confirmed')).toBe(true);
  });
});

describe('FakeTransport', () => {
  it('пишет доставки и поддерживает observe', () => {
    const transport = new FakeTransport({ id: 'hub' });
    const from = { sessionId: 'a', ownerId: 'u1', deviceId: 'd1', projectId: 'p' };
    const to = { sessionId: 'b', ownerId: 'u1', deviceId: 'd1', projectId: 'p' };
    const observed: string[] = [];
    transport.observe((message) => observed.push(message.text));

    const receipt = transport.deliver(
      from,
      to,
      {
        fromSession: 'a',
        to: 'b',
        text: 'привет',
        kind: 'task',
        mode: 'inject',
        channel: 'text',
      },
      'inject',
    );

    expect(receipt.status).toBe('queued');
    transport.emitObserved({
      fromSession: 'a',
      to: 'b',
      text: 'мимо hub',
      kind: 'fyi',
      mode: 'inject',
      channel: 'text',
    });
    expect(observed).toEqual(['мимо hub']);
    expect(transport.deliveries).toHaveLength(1);
  });
});
