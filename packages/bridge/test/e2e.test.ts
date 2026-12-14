import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeToHubMessageSchema,
  hubToBridgeMessageSchema,
  type BridgeToHubMessage,
  type SessionInfo,
  type StopReport,
  type UiEvent,
} from 'protocol';
import { FakeConnector, InMemoryChannel, makeSession } from 'testing';
import { BridgeRuntime } from '../src/index';

const NOW = '2026-12-14T10:00:00Z';
const BRIDGE_ID = 'br-1';

/** Фикстура Discord-сообщения: настоящие mentions, а не текст «@Backend» (spec 8.4). */
interface DiscordMessageFixture {
  id: string;
  author: string;
  text: string;
  channelId: string;
  projectId: string;
  mentions: Array<{ id: string }>;
}

const discordFixture: DiscordMessageFixture = {
  id: 'dm-1',
  author: 'u1',
  text: 'почини лимитер',
  channelId: 'c-work',
  projectId: 'proj-x',
  mentions: [{ id: 'role-backend' }],
};

/** Заглушка Hub: роль → сессия, реестр сессий, журнал событий. */
class DemoHub {
  readonly sessions: SessionInfo[] = [];
  readonly events: Array<{ sessionId: string; event: UiEvent }> = [];
  readonly received: BridgeToHubMessage[] = [];
  private roleMap = new Map<string, string>();

  constructor(readonly channel: InMemoryChannel) {
    channel.connectHub((_bridgeId, message) => {
      this.received.push(message);
      bridgeToHubMessageSchema.parse(message);
      switch (message.type) {
        case 'sessions':
          this.sessions.push(...message.payload.list);
          return;
        case 'event':
          this.events.push(message.payload);
          return;
        default:
          return;
      }
    });
  }

  bindRole(roleId: string, sessionId: string): void {
    this.roleMap.set(roleId, sessionId);
  }

  /** Упрощённый путь 8.4: авторизация опущена, адресация по настоящему mention. */
  deliverMention(fixture: DiscordMessageFixture, mode: 'live' | 'resume' | 'queue' = 'live'): void {
    const addressee = fixture.mentions
      .map((mention) => this.roleMap.get(mention.id))
      .find((sessionId): sessionId is string => sessionId !== undefined);
    if (!addressee) return;
    this.channel.sendToBridge(BRIDGE_ID, {
      type: 'deliver',
      id: `hub-${fixture.id}`,
      ts: NOW,
      payload: {
        sessionId: addressee,
        message: {
          id: fixture.id,
          text: fixture.text,
          author: fixture.author,
          attachments: [],
        },
        mode,
      },
    });
  }
}

function setup(): {
  channel: InMemoryChannel;
  hub: DemoHub;
  connector: FakeConnector;
  runtime: BridgeRuntime;
} {
  const channel = new InMemoryChannel();
  const hub = new DemoHub(channel);
  const connector = new FakeConnector({
    reportDelayMs: 100,
    now: () => NOW,
    sessions: [
      makeSession({ id: 'fake-1', role: 'Backend' }),
      makeSession({ id: 'fake-2', state: 'closed' }),
      makeSession({ id: 'other-1', projectId: 'proj-y' }),
    ],
  });
  const runtime = new BridgeRuntime({
    bridgeId: BRIDGE_ID,
    userId: 'u1',
    device: 'macbook',
    version: '0.0.0',
    connectors: [connector],
    link: channel.connectBridge(BRIDGE_ID, (message) => {
      hubToBridgeMessageSchema.parse(message);
      runtime.handle(message);
    }),
    now: () => NOW,
  });

  hub.bindRole('role-backend', 'fake-1');
  runtime.start();
  return { channel, hub, connector, runtime };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('петля Hub ↔ Bridge в памяти (F7)', () => {
  it('при старте объявляет hello и сессии, всё валидно по протоколу', () => {
    const { channel, hub } = setup();
    expect(hub.received.map((message) => message.type)).toEqual(['hello', 'sessions']);
    expect(hub.sessions.map((session) => session.id)).toEqual(['fake-1', 'fake-2', 'other-1']);
    for (const message of channel.protocolMessages()) {
      expect(() =>
        bridgeToHubMessageSchema.or(hubToBridgeMessageSchema).parse(message),
      ).not.toThrow();
    }
  });

  it('сообщение из Discord-фикстуры доходит до сессии и возвращается событием', async () => {
    vi.useFakeTimers();
    const { hub, connector } = setup();

    hub.deliverMention(discordFixture);
    expect(connector.delivered).toHaveLength(1);
    expect(connector.delivered[0]).toMatchObject({
      sessionId: 'fake-1',
      mode: 'live',
      message: { id: 'dm-1', text: 'почини лимитер', author: 'u1' },
    });

    expect(hub.events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);

    expect(hub.events).toHaveLength(1);
    expect(hub.events[0]?.sessionId).toBe('fake-1');
    expect(hub.events[0]?.event.type).toBe('report');
    expect(hub.events[0]?.event.summary).toBe('эхо: почини лимитер');
    expect(hub.events[0]?.event.ref).toBe('dm-1');
  });

  it('повторная доставка того же сообщения не даёт второго события', async () => {
    vi.useFakeTimers();
    const { hub } = setup();

    hub.deliverMention(discordFixture);
    hub.deliverMention(discordFixture);
    await vi.advanceTimersByTimeAsync(200);
    expect(hub.events).toHaveLength(1);
  });

  it('стоп проекта подтверждается отчётом и не трогает другой проект (spec 9.2)', () => {
    const { channel, hub } = setup();
    channel.sendToBridge(BRIDGE_ID, {
      type: 'stop',
      id: 'hub-stop-1',
      ts: NOW,
      payload: { scope: 'project', target: 'proj-x' },
    });

    const reports = hub.received.filter(
      (message): message is Extract<BridgeToHubMessage, { type: 'stopReport' }> =>
        message.type === 'stopReport',
    );
    expect(reports).toHaveLength(1);
    const report = reports[0]?.payload as StopReport;
    expect(report).toMatchObject({ scope: 'project', target: 'proj-x' });
    expect(report.results.map((result) => result.sessionId)).toEqual(['fake-1', 'fake-2']);
    expect(report.results.every((result) => result.status === 'stopped_confirmed')).toBe(true);
  });

  it('сообщение в неизвестную сессию не ломает Bridge', () => {
    const { channel, hub, connector } = setup();
    channel.sendToBridge(BRIDGE_ID, {
      type: 'deliver',
      id: 'hub-x',
      ts: NOW,
      payload: {
        sessionId: 'nope',
        message: { id: 'dm-x', text: 'x', author: 'u1', attachments: [] },
        mode: 'queue',
      },
    });
    expect(connector.delivered).toHaveLength(0);
    expect(hub.events).toHaveLength(0);
  });
});
