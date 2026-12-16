import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agentSpent,
  approveGrant,
  checkGoal,
  freePct,
  goalLines,
  goalSpent,
  migrateGoal,
  newGoal,
  observeCost,
  raiseBudget,
  type Goal,
} from '../src/goals';
import { messages } from '../src/i18n';
import { WeekMeter, messageCost } from '../src/spend';

/** Задача с бюджетом 30%; 1% недели стоит $2. */
function goal(): Goal {
  const g = newGoal({
    id: 'g1',
    project: 'p',
    ownerId: 'u1',
    ownerName: 'owner',
    title: 'HUD',
    budgetPct: 30,
  });
  g.usdPerPct = 2;
  return g;
}
const grant = (agent: string, pct: number) => ({
  key: agent,
  agent,
  pct,
  requestedBy: 'lead',
  status: 'active' as const,
});

describe('бюджет задачи', () => {
  it('потрачено — только траты агентов задачи с её открытия', () => {
    const g = goal();
    observeCost(g, 'lead', 50);
    expect(goalSpent(g)).toBe(0);
    observeCost(g, 'lead', 60);
    expect(goalSpent(g)).toBe(5);
    expect(agentSpent(g, 'lead')).toBe(5);
  });

  it('отдел, поднятый под задачу, считается с первого доллара', () => {
    const g = goal();
    g.grants.push({ ...grant('combat', 5), fresh: true }, grant('old', 5));
    observeCost(g, 'combat', 4);
    expect(agentSpent(g, 'combat')).toBe(2);
    // Отдел из прошлой задачи: прежние траты в новую не переходят.
    observeCost(g, 'old', 40);
    expect(agentSpent(g, 'old')).toBe(0);
  });

  it('без курса расход не посчитан и никого не останавливает', () => {
    const g = goal();
    delete g.usdPerPct;
    observeCost(g, 'lead', 0);
    observeCost(g, 'lead', 900);
    expect(checkGoal(g)).toEqual([]);
    expect(goalLines(g, messages('ru')).join()).toContain('не посчитан');
    expect(goalLines(g, messages('en')).join()).toContain('not counted');
  });

  it('80% бюджета — предупреждение один раз, 100% — пауза', () => {
    const g = goal();
    observeCost(g, 'lead', 0);
    observeCost(g, 'lead', 50);
    expect(checkGoal(g).map((e) => e.kind)).toEqual(['goal_warn']);
    expect(checkGoal(g)).toEqual([]);
    observeCost(g, 'lead', 60);
    expect(checkGoal(g).map((e) => e.kind)).toEqual(['goal_over']);
    expect(g.status).toBe('paused');
    raiseBudget(g, 10);
    expect(g.status).toBe('active');
    expect(checkGoal(g)).toEqual([]);
  });

  it('грант отдела исчерпан его тратами — стоп только ему', () => {
    const g = goal();
    g.grants.push({ ...grant('combat', 5), status: 'pending' });
    expect(freePct(g)).toBe(25);
    approveGrant(g, 'combat');
    observeCost(g, 'lead', 0);
    observeCost(g, 'lead', 10);
    observeCost(g, 'combat', 0);
    observeCost(g, 'combat', 10);
    expect(checkGoal(g)).toEqual([{ kind: 'grant_over', agent: 'combat', spent: 5, pct: 5 }]);
    expect(g.grants[0]?.stopped).toBe(true);
    expect(g.status).toBe('active');
  });

  it('перезапуск сессии не обнуляет уже потраченное', () => {
    const g = goal();
    observeCost(g, 'a', 2);
    observeCost(g, 'a', 5);
    observeCost(g, 'a', 1);
    expect(agentSpent(g, 'a')).toBe(2);
  });

  it('старая задача: общий счётчик выброшен, ложная пауза снята', () => {
    const g = Object.assign(goal(), { carried: 24, startPct: 0, lastPct: 32, status: 'paused' });
    observeCost(g, 'lead', 0);
    observeCost(g, 'lead', 20);
    migrateGoal(g);
    expect(checkGoal(g)).toEqual([]);
    expect(g.status).toBe('active');
    expect(goalSpent(g)).toBe(10);
    expect(g).not.toHaveProperty('carried');
  });

  it('прибавка к гранту снимает остановку', () => {
    const g = goal();
    g.grants.push({ ...grant('a', 2), stopped: true, requestPct: 3 });
    expect(freePct(g)).toBe(25);
    approveGrant(g, 'a');
    expect(g.grants[0]).toMatchObject({ pct: 5, stopped: false });
  });
});

describe('курс: $ на 1% недели', () => {
  it('складывает все сессии недели с субагентами, повторы строк не задваивает', () => {
    const root = mkdtempSync(join(tmpdir(), 'spend-'));
    const usage = mkdtempSync(join(tmpdir(), 'usage-'));
    const now = Math.floor(Date.now() / 1000);
    const line = (id: string, at: number, output: number) =>
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(at * 1000).toISOString(),
        requestId: id,
        message: { id, model: 'claude-opus-5-5', usage: { output_tokens: output } },
      })}\n`;
    mkdirSync(join(root, 'p', 's1', 'subagents'), { recursive: true });
    // $20 за 1M: 100k = $2
    writeFileSync(
      join(root, 'p', 's1.jsonl'),
      line('old', now - 30 * 86_400, 9e6) + line('a', now, 10) + line('a', now, 1e6),
    );
    writeFileSync(join(root, 'p', 's1', 'subagents', 'x.jsonl'), line('b', now, 1e6));
    const limits = (pct: number) =>
      writeFileSync(
        join(usage, 'claude.json'),
        JSON.stringify({
          rate_limits: { seven_day: { used_percentage: pct, resets_at: now + 86_400 } },
        }),
      );
    limits(10);
    const meter = new WeekMeter(root, usage);
    expect(meter.refresh(now)?.all).toBe(4);
    writeFileSync(join(root, 'p', 's2.jsonl'), line('c', now, 1e6));
    expect(meter.refresh(now)?.all).toBe(6);
    // Начало недели: процент слишком грубый — держим прежний курс.
    limits(1);
    expect(meter.refresh(now)?.all).toBe(6);
  });

  it('Fable съедает недели больше: курс сессии — по её моделям', () => {
    const root = mkdtempSync(join(tmpdir(), 'spend-'));
    const usage = mkdtempSync(join(tmpdir(), 'usage-'));
    const now = Math.floor(Date.now() / 1000);
    const write = (session: string, model: string, usd: number) => {
      mkdirSync(join(root, 'p'), { recursive: true });
      const price = model.includes('fable') ? 40 : 20;
      writeFileSync(
        join(root, 'p', `${session}.jsonl`),
        `${JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now * 1000).toISOString(),
          requestId: session,
          message: { id: session, model, usage: { output_tokens: (usd / price) * 1e6 } },
        })}\n`,
      );
    };
    write('lead', 'claude-fable-5-2', 120);
    write('dept', 'claude-opus-5-5', 120);
    writeFileSync(
      join(usage, 'claude.json'),
      JSON.stringify({
        rate_limits: { seven_day: { used_percentage: 30, resets_at: now + 86_400 } },
      }),
    );
    writeFileSync(
      join(usage, 'plan.json'),
      JSON.stringify({
        at: new Date(now * 1000).toISOString(),
        scoped: [{ model: 'fable', ofWeek: 20 }],
      }),
    );
    const meter = new WeekMeter(root, usage);
    expect(meter.refresh(now)).toEqual({
      all: 8,
      scoped: { model: 'fable', rate: 6, rest: 12 },
    });
    expect(meter.sessionRate('lead')).toBe(6);
    expect(meter.sessionRate('dept')).toBe(12);
    const g = goal();
    observeCost(g, 'lead', 0, 6);
    observeCost(g, 'lead', 60, 6);
    expect(agentSpent(g, 'lead')).toBe(10);
  });

  it('журнал пропал, сервис перезапустился — курс не падает', () => {
    const root = mkdtempSync(join(tmpdir(), 'spend-'));
    const usage = mkdtempSync(join(tmpdir(), 'usage-'));
    const now = Math.floor(Date.now() / 1000);
    mkdirSync(join(root, 'p'), { recursive: true });
    mkdirSync(join(usage, 'sessions'), { recursive: true });
    const journal = (session: string, usd: number, at = now) =>
      writeFileSync(
        join(root, 'p', `${session}.jsonl`),
        `${JSON.stringify({
          type: 'assistant',
          timestamp: new Date(at * 1000).toISOString(),
          requestId: session,
          message: {
            id: session,
            model: 'claude-opus-5-5',
            usage: { output_tokens: (usd / 20) * 1e6 },
          },
        })}\n`,
      );
    const limits = (resetsAt: number) =>
      writeFileSync(
        join(usage, 'claude.json'),
        JSON.stringify({
          rate_limits: { seven_day: { used_percentage: 10, resets_at: resetsAt } },
        }),
      );
    journal('lead-session', 40);
    journal('dept-session', 60);
    limits(now + 86_400);
    expect(new WeekMeter(root, usage).refresh(now)?.all).toBe(10);
    rmSync(join(root, 'p', 'dept-session.jsonl'));
    expect(new WeekMeter(root, usage).refresh(now)?.all).toBe(10);
    // Журнала не видели вовсе — берём стоимость, которую отдал Claude.
    writeFileSync(
      join(usage, 'sessions', 'lost-session.json'),
      JSON.stringify({ at: new Date(now * 1000).toISOString(), cost: 20 }),
    );
    expect(new WeekMeter(root, usage).refresh(now)?.all).toBe(12);
    // Новая неделя прежний расход не наследует.
    limits(now + 7 * 86_400 + 3 * 86_400);
    rmSync(join(usage, 'sessions', 'lost-session.json'));
    journal('next-week', 30, now + 4 * 86_400);
    utimesSync(join(root, 'p', 'next-week.jsonl'), now + 4 * 86_400, now + 4 * 86_400);
    expect(new WeekMeter(root, usage).refresh(now + 4 * 86_400)?.all).toBe(3);
  });

  it('цена сообщения: кэш и быстрый режим', () => {
    const usage = {
      input_tokens: 1e6,
      cache_read_input_tokens: 1e6,
      cache_creation_input_tokens: 2e6,
      cache_creation: { ephemeral_1h_input_tokens: 1e6 },
    };
    expect(messageCost('claude-opus-5-5', usage)).toBeCloseTo(4 + 0.2 + 5 + 8);
    expect(messageCost('claude-opus-5-5', { ...usage, speed: 'fast' })).toBeCloseTo(34.4);
  });
});
