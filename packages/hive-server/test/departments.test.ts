import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEAD_MS,
  DeptCloser,
  GRACE_MS,
  GRANT_OVER_MS,
  ORPHAN_MS,
  RETRY_MS,
  SETTLE_MS,
  STALE_MS,
  SWEEP_MS,
  closingNotice,
  coveredByGrant,
  isDeptSession,
  leadReport,
  sweep,
  type CloseOutcome,
  type CloserPort,
  type DeptClosure,
  type DeptWatch,
  type HostView,
  type SessionView,
  type SweepInput,
} from '../src/departments';
import {
  approveGrant,
  checkGoal,
  newGoal,
  teamBrief,
  type DeptGrant,
  type Goal,
} from '../src/goals';
import { Store } from '../src/store';

const MIN = 60_000;
const T0 = 1_000_000_000_000;

function goalWith(grants: DeptGrant[], status: Goal['status'] = 'active'): Goal {
  const g = newGoal({
    id: 'g1',
    project: 'p',
    ownerId: 'u1',
    ownerName: 'owner',
    title: 'HUD',
    budgetPct: 30,
  });
  g.grants = grants;
  g.status = status;
  return g;
}

const grant = (agent: string, extra: Partial<DeptGrant> = {}): DeptGrant => ({
  key: agent,
  agent,
  members: [`${agent}-1`, `${agent}-2`],
  pct: 5,
  requestedBy: 'lead',
  status: 'active',
  ...extra,
});

const s = (name: string, extra: Partial<SessionView> = {}): SessionView => ({
  name,
  running: true,
  startedAt: T0 - 60 * MIN,
  ...extra,
});

/** Сверка проекта с разумными умолчаниями: Hub и сервис давно на связи. */
function run(over: Partial<SweepInput> & { now: number }) {
  return sweep({
    hubSince: T0 - 60 * MIN,
    lead: 'lead',
    goals: [],
    hosts: [],
    reviewing: () => false,
    closing: new Set(),
    watch: {},
    ...over,
  });
}

const host = (sessions: SessionView[], since = T0 - 60 * MIN): HostView => ({
  ownerId: 'u1',
  since,
  sessions,
});

/** Прогнать сверку раз в SWEEP_MS от `from` до `to` включительно; вернуть все приказы. */
function sweepsOver(from: number, to: number, input: (now: number) => Partial<SweepInput>) {
  let watch: Record<string, DeptWatch> = {};
  const orders: Array<{ at: number; order: ReturnType<typeof run>['orders'][number] }> = [];
  for (let now = from; now <= to; now += SWEEP_MS) {
    const result = run({ now, watch, ...input(now) });
    watch = result.watch;
    for (const order of result.orders) orders.push({ at: now, order });
  }
  return { orders, watch };
}

describe('кто считается сессией отдела', () => {
  it('метка отдела и не лид; лид по флагу или по имени; ручной агент без метки', () => {
    expect(isDeptSession(s('art-1', { dept: 'art' }), 'lead')).toBe(true);
    expect(isDeptSession(s('lead', { dept: 'art' }), 'lead')).toBe(false);
    expect(isDeptSession(s('boss', { dept: 'art', lead: true }), 'lead')).toBe(false);
    expect(isDeptSession(s('manual'), 'lead')).toBe(false);
  });

  it('сессию держит активный или ждущий одобрения грант открытой задачи', () => {
    const goals = [goalWith([grant('art'), grant('qa', { status: 'pending' })])];
    expect(coveredByGrant(goals, 'u1', 'art-1')).toBe(true);
    expect(coveredByGrant(goals, 'u1', 'qa-2')).toBe(true);
    expect(coveredByGrant(goals, 'u2', 'art-1')).toBe(false);
    expect(coveredByGrant([goalWith([grant('art')], 'done')], 'u1', 'art-1')).toBe(false);
    expect(coveredByGrant([goalWith([grant('art', { status: 'closed' })])], 'u1', 'art-1')).toBe(
      false,
    );
    const extension = goalWith([grant('art', { requestMembers: ['art-3'] })]);
    expect(coveredByGrant([extension], 'u1', 'art-3')).toBe(true);
  });
});

describe('грант исчерпан и не продлён', () => {
  const stopped = (at: number) => goalWith([grant('art', { stopped: true, stoppedAt: at })]);

  it('checkGoal отмечает время остановки, продление его снимает', () => {
    const g = goalWith([grant('art', { pct: 1 })]);
    g.usdPerPct = 1;
    g.costs = { 'art-1': { base: 0, now: 2 } };
    checkGoal(g, 0.8, T0);
    expect(g.grants[0]).toMatchObject({ stopped: true, stoppedAt: T0 });
    g.grants[0]!.requestPct = 3;
    approveGrant(g, 'art');
    expect(g.grants[0]?.stoppedAt).toBeUndefined();
    expect(g.grants[0]?.stopped).toBe(false);
  });

  it('заявка на продление ждёт человека — не закрываем', () => {
    const g = stopped(T0);
    const grant = g.grants[0];
    if (!grant) throw new Error('нет гранта');
    grant.requestPct = 3;
    expect(run({ now: T0 + GRANT_OVER_MS * 4, goals: [g] }).orders).toEqual([]);
    delete grant.requestPct;
    expect(run({ now: T0 + GRANT_OVER_MS * 4, goals: [g] }).orders).toHaveLength(1);
  });

  it('через 30 минут — закрыть весь отдел; раньше — нет', () => {
    expect(run({ now: T0 + GRANT_OVER_MS - 1, goals: [stopped(T0)] }).orders).toEqual([]);
    expect(run({ now: T0 + GRANT_OVER_MS, goals: [stopped(T0)] }).orders).toEqual([
      {
        ownerId: 'u1',
        dept: 'art',
        members: ['art-1', 'art-2'],
        whole: true,
        reason: 'grant_over',
      },
    ]);
  });

  it('продлили — не закрывать; работа на приёмке — отложить; уже закрывается — не повторять', () => {
    const extended = stopped(T0);
    extended.grants[0]!.requestPct = 2;
    approveGrant(extended, 'art');
    expect(run({ now: T0 + 2 * GRANT_OVER_MS, goals: [extended] }).orders).toEqual([]);
    expect(
      run({ now: T0 + GRANT_OVER_MS, goals: [stopped(T0)], reviewing: (n) => n === 'art-2' })
        .orders,
    ).toEqual([]);
    expect(
      run({ now: T0 + GRANT_OVER_MS, goals: [stopped(T0)], closing: new Set(['u1/art']) }).orders,
    ).toEqual([]);
  });

  it('лид в команде отдела не попадает в закрытие', () => {
    const g = goalWith([
      grant('art', { members: ['lead', 'art-1'], stopped: true, stoppedAt: T0 }),
    ]);
    expect(run({ now: T0 + GRANT_OVER_MS, goals: [g] }).orders[0]?.members).toEqual(['art-1']);
  });
});

describe('все сессии отдела лежат', () => {
  const goals = [goalWith([grant('art')])];
  const down = [
    s('art-1', { dept: 'art', running: false }),
    s('art-2', { dept: 'art', running: false }),
  ];

  it('дольше 15 минут подряд — закрыть весь отдел', () => {
    const { orders } = sweepsOver(T0, T0 + DEAD_MS + SWEEP_MS, () => ({
      goals,
      hosts: [host(down)],
    }));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.order).toMatchObject({ dept: 'art', whole: true, reason: 'dead' });
    expect(orders[0]!.at - T0).toBeGreaterThanOrEqual(DEAD_MS);
  });

  it('хоть одна жива — не трогать; ожила — отсчёт заново', () => {
    const one = [s('art-1', { dept: 'art', running: false }), s('art-2', { dept: 'art' })];
    expect(sweepsOver(T0, T0 + 3 * DEAD_MS, () => ({ goals, hosts: [host(one)] })).orders).toEqual(
      [],
    );
    const flapping = sweepsOver(T0, T0 + DEAD_MS + SWEEP_MS, (now) => ({
      goals,
      hosts: [host(now === T0 + 2 * SWEEP_MS ? one : down)],
    }));
    expect(flapping.orders).toEqual([]);
  });

  it('связи не было дольше STALE_MS — отсчёт заново', () => {
    const first = run({ now: T0, goals, hosts: [host(down)] });
    const later = run({ now: T0 + STALE_MS + MIN, goals, hosts: [host(down)], watch: first.watch });
    expect(later.watch['u1/art']?.dead).toMatchObject({ since: T0 + STALE_MS + MIN, seen: 1 });
    expect(later.orders).toEqual([]);
  });

  it('работа на приёмке откладывает', () => {
    const { orders } = sweepsOver(T0, T0 + 2 * DEAD_MS, () => ({
      goals,
      hosts: [host(down)],
      reviewing: (n) => n === 'art-1',
    }));
    expect(orders).toEqual([]);
  });

  it('лид и ручные агенты не закрываются, даже лежащие', () => {
    const sessions = [
      s('lead', { dept: 'art', running: false }),
      s('boss', { dept: 'ops', lead: true, running: false }),
      s('manual', { running: false }),
    ];
    expect(sweepsOver(T0, T0 + 3 * DEAD_MS, () => ({ hosts: [host(sessions)] })).orders).toEqual(
      [],
    );
  });
});

describe('сирота: сессия отдела без задачи или гранта', () => {
  const orphan = [s('art-1', { dept: 'art' }), s('art-2', { dept: 'art' })];

  it('замечена дважды с интервалом не меньше ORPHAN_MS — закрыть', () => {
    const { orders } = sweepsOver(T0, T0 + ORPHAN_MS + SWEEP_MS, () => ({ hosts: [host(orphan)] }));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.order).toMatchObject({
      dept: 'art',
      members: ['art-1', 'art-2'],
      whole: true,
      reason: 'orphan',
    });
    expect(orders[0]!.at - T0).toBeGreaterThanOrEqual(ORPHAN_MS);
  });

  it('одна сирота в отделе с грантом — закрыть только её', () => {
    const goals = [goalWith([grant('art', { members: ['art-1'] })])];
    const { orders } = sweepsOver(T0, T0 + ORPHAN_MS + SWEEP_MS, () => ({
      goals,
      hosts: [host(orphan)],
    }));
    expect(orders[0]?.order).toMatchObject({ members: ['art-2'], whole: false, reason: 'orphan' });
  });

  it('грант есть или ждёт одобрения — не сирота', () => {
    for (const status of ['active', 'pending'] as const) {
      const goals = [goalWith([grant('art', { status })])];
      expect(
        sweepsOver(T0, T0 + 3 * ORPHAN_MS, () => ({ goals, hosts: [host(orphan)] })).orders,
      ).toEqual([]);
    }
  });

  it('гонка запуска: свежая сессия не сирота', () => {
    const fresh = [s('art-1', { dept: 'art', startedAt: T0 })];
    const { orders } = sweepsOver(T0, T0 + ORPHAN_MS - 1, () => ({ hosts: [host(fresh)] }));
    expect(orders).toEqual([]);
  });

  it('Hub только что перезапущен или сервис только что подключился — не судим', () => {
    expect(
      sweepsOver(T0, T0 + 3 * ORPHAN_MS, () => ({
        hubSince: T0 + 3 * ORPHAN_MS,
        hosts: [host(orphan)],
      })).orders,
    ).toEqual([]);
    const reconnecting = sweepsOver(T0, T0 + 3 * ORPHAN_MS, (now) => ({
      hosts: [host(orphan, now - SETTLE_MS + 1)],
    }));
    expect(reconnecting.orders).toEqual([]);
    expect(reconnecting.watch).toEqual({});
  });

  it('одно наблюдение, даже старое, — мало: нужно повторное подтверждение', () => {
    const watch: Record<string, DeptWatch> = {
      'u1/art': { orphans: { 'art-1': { since: T0 - 60 * MIN, last: T0 - 60 * MIN, seen: 1 } } },
    };
    const result = run({ now: T0, hosts: [host([orphan[0]!])], watch });
    expect(result.orders).toEqual([]);
    expect(result.watch['u1/art']?.orphans?.['art-1']).toMatchObject({ since: T0, seen: 1 });
  });

  it('отдел пропал у сервиса — наблюдения о нём забываются', () => {
    const first = run({ now: T0, hosts: [host(orphan)] });
    expect(first.watch['u1/art']).toBeDefined();
    expect(run({ now: T0 + SWEEP_MS, hosts: [host([])], watch: first.watch }).watch).toEqual({});
  });
});

/** Стенд для DeptCloser: часы, «сервис запуска», записи вызовов. */
function bench(file = join(mkdtempSync(join(tmpdir(), 'dh-depts-')), 'hub.json')) {
  const state = {
    now: T0,
    online: true,
    live: ['art-1'] as string[],
    outcome: { ok: true, text: '' } as CloseOutcome,
    warned: [] as string[][],
    executed: [] as DeptClosure[],
    finished: [] as DeptClosure[],
    failed: 0,
  };
  const port: CloserPort = {
    now: () => state.now,
    live: (c) => state.live.filter((n) => c.members.includes(n) || c.whole),
    warn: (_c, names) => state.warned.push(names),
    execute: (c) => {
      if (!state.online) return undefined;
      state.executed.push(c);
      return Promise.resolve(state.outcome);
    },
    finish: (c) => {
      state.finished.push(c);
      return Promise.resolve();
    },
    failed: () => {
      state.failed += 1;
    },
  };
  const store = new Store(file);
  return { state, file, store, closer: new DeptCloser(store, port), port };
}

const order = {
  project: 'p',
  ownerId: 'u1',
  dept: 'art',
  members: ['art-1', 'art-2'],
  whole: true,
  reason: 'goal_done' as const,
};

describe('закрытие отдела', () => {
  it('живым — 2 минуты на сохранение, потом исполнение и итог', async () => {
    const { state, closer } = bench();
    const closure = closer.request(order);
    expect(state.warned).toEqual([['art-1']]);
    expect(closure.graceUntil).toBe(T0 + GRACE_MS);
    await closer.tick();
    expect(state.executed).toEqual([]);
    state.now = T0 + GRACE_MS;
    await closer.tick();
    expect(state.executed).toHaveLength(1);
    expect(state.finished).toHaveLength(1);
    expect(closer.open()).toEqual([]);
  });

  it('живых нет — закрывается сразу', async () => {
    const { state, closer } = bench();
    state.live = [];
    closer.request(order);
    await closer.tick();
    expect(state.warned).toEqual([]);
    expect(state.finished).toHaveLength(1);
  });

  it('идемпотентно: повторный запрос того же отдела — то же закрытие', async () => {
    const { state, closer } = bench();
    const first = closer.request(order);
    const again = closer.request({ ...order, reason: 'lead', members: ['art-2'], whole: false });
    expect(again.id).toBe(first.id);
    expect(closer.open()).toHaveLength(1);
    expect(state.warned).toHaveLength(1);
    // часть сотрудников, потом весь отдел — растёт до целого
    const { state: s2, closer: c2 } = bench();
    s2.live = [];
    s2.online = false;
    const part = c2.request({ ...order, members: ['art-1'], whole: false, reason: 'orphan' });
    const whole = c2.request({ ...order, reason: 'human' });
    expect(whole.id).toBe(part.id);
    expect(whole).toMatchObject({ whole: true, reason: 'human', members: ['art-1', 'art-2'] });
  });

  it('сервис запуска не на связи — ждёт; после рестарта Hub доводится из Store', async () => {
    const { state, file, closer } = bench();
    state.online = false;
    state.live = [];
    closer.request(order);
    await closer.tick();
    expect(state.executed).toEqual([]);
    // «рестарт Hub»: новый объект на том же файле состояния
    const after = bench(file);
    after.state.now = T0 + 10 * MIN;
    await after.closer.tick();
    expect(after.state.executed).toHaveLength(1);
    expect(after.state.executed[0]).toMatchObject({ dept: 'art', reason: 'goal_done' });
    expect(after.closer.open()).toEqual([]);
    expect(new Store(file).closures()[0]?.doneAt).toBe(T0 + 10 * MIN);
  });

  it('сервис не смог — повтор с паузой, итог один раз', async () => {
    const { state, closer } = bench();
    state.live = [];
    state.outcome = { ok: false, text: 'tmux failed' };
    closer.request(order);
    await closer.tick();
    expect(state.failed).toBe(1);
    expect(closer.open()[0]).toMatchObject({ attempts: 1, nextTryAt: T0 + RETRY_MS });
    await closer.tick();
    expect(state.executed).toHaveLength(1);
    state.now = T0 + RETRY_MS;
    state.outcome = { ok: true, text: '' };
    await closer.tick();
    await closer.tick();
    expect(state.executed).toHaveLength(2);
    expect(state.finished).toHaveLength(1);
  });

  it('isClosing: весь отдел и отдельные сотрудники', () => {
    const { state, closer } = bench();
    state.online = false;
    closer.request({ ...order, members: ['art-1'], whole: false });
    expect(closer.isClosing('p', 'u1', 'art-1', 'art')).toBe(true);
    expect(closer.isClosing('p', 'u1', 'art-2', 'art')).toBe(false);
    closer.request(order);
    expect(closer.isClosing('p', 'u1', 'art-9', 'art')).toBe(true);
    expect(closer.closing('p')).toEqual(new Set(['u1/art']));
  });

  it('исполненные закрытия забываются через сутки', async () => {
    const { state, closer, store } = bench();
    state.live = [];
    closer.request(order);
    await closer.tick();
    expect(store.closures()).toHaveLength(1);
    state.now = T0 + 25 * 60 * MIN;
    await closer.tick();
    expect(store.closures()).toEqual([]);
  });
});

describe('тексты для агентов', () => {
  const closure: DeptClosure = {
    id: 'x',
    project: 'p',
    ownerId: 'u1',
    dept: 'art',
    members: ['art-1'],
    whole: true,
    reason: 'grant_over',
    requestedAt: T0,
    graceUntil: T0,
    attempts: 0,
  };

  it('просьба сохранить работу: закоммитить, отчитаться лиду, назвать ветку', () => {
    const text = closingNotice(closure, 'lead');
    expect(text).toContain('commit');
    expect(text).toContain('to="lead"');
    expect(text).toContain('branch');
  });

  it('сводка лиду: остановленные, удалённые и оставленные worktree', () => {
    const text = leadReport(closure, {
      stopped: ['art-1'],
      skipped: ['manual'],
      removed: [{ path: '/r/wt1', branch: 'art/art-1', branchDeleted: true }],
      kept: [
        {
          repo: '/r',
          path: '/r/wt2',
          branch: 'art/art-2',
          changed: 1,
          untracked: 0,
          unmerged: 2,
          busy: false,
        },
      ],
      errors: [],
    });
    expect(text).toContain('Stopped: art-1');
    expect(text).toContain('/r/wt1 (branch art/art-1 deleted)');
    expect(text).toContain('/r/wt2 (branch art/art-2)');
    expect(text).toContain('manual');
  });

  it('вводная отдела: коммитить в ветку, worktree в предсказуемом месте, ветку — лиду', () => {
    const text = teamBrief(grant('art'), 'art-2', 'lead', 'HUD');
    expect(text).toContain('art/art-2');
    expect(text).toContain('.claude/worktrees/art-2');
    expect(text).toContain('report_worktree');
    expect(text).toContain('tell the lead your branch');
    expect(text).toContain('dishive-department');
  });
});
