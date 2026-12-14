import { DELIVERY_HINT } from '../src/format';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptTail } from 'connector-openrig';
import { RigAdapter } from '../src/adapter.js';
import type { RigPort } from '../src/rig.js';
import type { Seat } from '../src/seats.js';

const mkSeat = (patch: Partial<Seat> = {}): Seat => ({
  id: 'dev-build@tl',
  runtime: 'claude-code',
  nodeKind: 'agent',
  lifecycleState: 'running',
  sessionStatus: 'running',
  needsAttention: false,
  activity: 'idle',
  transcriptPath: '/t.jsonl',
  role: 'dev',
  ...patch,
});

function setup(opts: { dryRun?: boolean } = {}) {
  let t = 1_000_000;
  const state = { seat: mkSeat(), screen: '' };
  const rig: RigPort = {
    listSeats: async () => [state.seat],
    capture: async () => state.screen,
    send: vi.fn(async () => undefined),
    screen: async () => state.screen,
    key: vi.fn(async () => undefined),
    lifecycle: vi.fn(async () => 'ok'),
  };
  const posts: Array<[string, string, string | undefined]> = [];
  const pollQueue: Array<{
    inputs: string[];
    turns: Array<{ final: string; interim: string; tools: number }>;
  }> = [];
  const tail = {
    seekEnd: vi.fn(),
    currentPath: () => '/t.jsonl',
    switchPath: vi.fn(),
    poll: () => pollQueue.shift() ?? { inputs: [], turns: [] },
  } as unknown as TranscriptTail;
  const adapter = new RigAdapter({
    rig,
    post: (a, text, r) => posts.push([a, text, r]),
    now: () => t,
    makeTail: () => tail,
    ...opts,
  });
  return { adapter, rig, state, posts, pollQueue, advance: (ms: number) => (t += ms) };
}

const msg = {
  id: '9',
  kind: 'human' as const,
  author: 'owner',
  authorId: '1',
  text: 'привет',
  channel: 'c',
};

describe('RigAdapter', () => {
  it('объявляет места агентами', async () => {
    const { adapter } = setup();
    expect(await adapter.discover()).toEqual([
      {
        name: 'dev-build.tl',
        harness: 'openrig',
        open: false,
        attach: false,
        persistent: true,
        role: 'dev',
      },
    ]);
  });

  it('доставляет свободному месту и зеркалит ответ', async () => {
    const { adapter, rig, posts, pollQueue } = setup();
    await adapter.discover();
    adapter.onDeliver('dev-build.tl', msg);
    await adapter.tick();
    expect(rig.send).toHaveBeenCalledWith(
      'dev-build@tl',
      `[из Discord от md, msg 9] привет${DELIVERY_HINT}`,
    );
    pollQueue.push({ inputs: ['[из Discord от md, msg 9] привет'], turns: [] });
    await adapter.tick();
    pollQueue.push({ inputs: [], turns: [{ final: 'сделано', interim: '', tools: 2 }] });
    await adapter.tick();
    expect(posts).toEqual([['dev-build.tl', 'сделано', '9']]);
  });

  it('при компакции держит в очереди, один раз пишет уведомление, ретрай через 15 с', async () => {
    const { adapter, rig, state, posts, advance } = setup();
    await adapter.discover();
    state.screen = '✻ Compacting conversation… (3s)\n';
    adapter.onDeliver('dev-build.tl', msg);
    await adapter.tick();
    advance(5_000);
    await adapter.tick();
    expect(rig.send).not.toHaveBeenCalled();
    expect(posts).toEqual([['dev-build.tl', '⏳ место занято, доставлю позже', undefined]]);
    state.screen = '';
    advance(16_000);
    await adapter.tick();
    expect(rig.send).toHaveBeenCalledTimes(1);
    expect(adapter.queued).toBe(0);
  });

  it('stop снимает недоставленные задачи и уходит как сообщение', async () => {
    const { adapter, rig, state } = setup();
    await adapter.discover();
    state.seat = mkSeat({ needsAttention: true });
    adapter.onDeliver('dev-build.tl', msg);
    adapter.onStop('dev-build.tl', 'owner');
    state.seat = mkSeat();
    await adapter.tick();
    expect(rig.send).toHaveBeenCalledTimes(1);
    expect(rig.send).toHaveBeenCalledWith(
      'dev-build@tl',
      '🛑 СТОП из Discord от md: прекрати текущую работу',
    );
  });

  it('dry-run не вызывает rig send', async () => {
    const { adapter, rig } = setup({ dryRun: true });
    await adapter.discover();
    adapter.onDeliver('dev-build.tl', msg);
    await adapter.tick();
    expect(rig.send).not.toHaveBeenCalled();
    expect(adapter.queued).toBe(0);
  });

  it('сдаётся через 30 минут', async () => {
    const { adapter, state, posts, advance } = setup();
    await adapter.discover();
    state.seat = mkSeat({ lifecycleState: 'recoverable' });
    adapter.onDeliver('dev-build.tl', msg);
    advance(4_000);
    await adapter.tick();
    advance(31 * 60_000);
    await adapter.tick();
    expect(adapter.queued).toBe(0);
    expect(posts.at(-1)?.[1]).toContain('не доставлено');
  });

  it('статус места для офиса: работает / ждёт / не в сети', async () => {
    const { adapter, state, advance } = setup();
    await adapter.discover();
    state.seat = { ...state.seat, activity: 'running' };
    advance(5_000);
    expect((await adapter.statuses())[0]).toMatchObject({
      agent: 'dev-build.tl',
      state: 'working',
    });
    state.seat = { ...state.seat, needsAttention: true };
    state.screen = 'Do you want to proceed?\n❯ 1. Yes';
    advance(5_000);
    expect((await adapter.statuses())[0]).toMatchObject({ state: 'waiting', reason: 'proceed' });
    state.seat = { ...state.seat, lifecycleState: 'stopped', intentionallyStopped: true };
    advance(5_000);
    expect((await adapter.statuses())[0]).toMatchObject({ state: 'offline' });
  });
});
