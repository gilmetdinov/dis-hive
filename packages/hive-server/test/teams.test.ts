import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enPlural, ruPlural } from '../src/i18n/plural';
import { describe, expect, it } from 'vitest';
import {
  approveGrant,
  checkGoal,
  grantSpent,
  newGoal,
  observeCost,
  teamBrief,
  teamNames,
  teamOf,
  type DeptGrant,
} from '../src/goals';
import { route } from '../src/routing';
import { parseEtime } from '../src/sessions';
import { readSubagents } from '../src/subagents';

const grant = (patch: Partial<DeptGrant> = {}): DeptGrant => ({
  key: 'k',
  agent: 'combat',
  members: ['combat-1', 'combat-2'],
  hired: ['combat-1', 'combat-2'],
  pct: 5,
  requestedBy: 'lead',
  status: 'active',
  ...patch,
});
const goal = (g: DeptGrant) => {
  const out = newGoal({
    id: 'g',
    project: 'p',
    ownerId: 'u',
    ownerName: 'o',
    title: 'HUD',
    budgetPct: 30,
  });
  out.usdPerPct = 2;
  out.grants.push(g);
  return out;
};

describe('a department of several members', () => {
  it('names: new department, growth from a single session, taken numbers', () => {
    const free = () => false;
    expect(teamNames('ui', 3, [], free)).toEqual(['ui-1', 'ui-2', 'ui-3']);
    expect(teamNames('ui', 1, [], free)).toEqual(['ui']);
    expect(teamNames('ui', 3, ['ui'], (n) => n === 'ui-1')).toEqual(['ui', 'ui-2', 'ui-3']);
  });

  it('shared grant: spend of all members, stop by the total', () => {
    const g = goal(grant());
    observeCost(g, 'combat-1', 6);
    observeCost(g, 'combat-2', 2);
    expect(grantSpent(g, g.grants[0]!)).toBe(4);
    observeCost(g, 'combat-2', 4);
    expect(checkGoal(g)).toEqual([{ kind: 'grant_over', agent: 'combat', spent: 5, pct: 5 }]);
  });

  it('top-up with people: newcomers join the department and count from the first dollar', () => {
    const g = goal(grant({ requestPct: 3, requestMembers: ['combat-3'] }));
    const added = approveGrant(g, 'k')!;
    expect(teamOf(added)).toEqual(['combat-1', 'combat-2', 'combat-3']);
    expect(added.pct).toBe(8);
    observeCost(g, 'combat-3', 4);
    expect(grantSpent(g, added)).toBe(2);
  });

  it('brief: the first member proposes the split, with parts each gets their own', () => {
    expect(teamBrief(grant(), 'combat-1', 'lead', 'HUD')).toContain('Start with the split');
    expect(teamBrief(grant(), 'combat-2', 'lead', 'HUD')).toContain('combat-1 will send the split');
    const split = teamBrief(grant({ parts: ['ядро', 'эффекты'] }), 'combat-2', 'lead', 'HUD');
    expect(split).toContain('You start with this: эффекты');
  });

  it('a message to the department by name and in its thread goes to all members', () => {
    const agents = ['combat-1', 'combat-2', 'ui'].map((name) => ({
      name,
      ownerId: 'u',
      ownerName: 'o',
      harness: 'claude' as const,
      open: false,
    }));
    const base = { authorId: 'u', authorIsOperator: true, mentionedRoles: [], botMentioned: false };
    const teams = new Map([['combat', ['combat-1', 'combat-2']]]);
    expect(route({ ...base, text: 'combat: как дела?' }, agents, 'p', teams).targets).toEqual([
      'combat-1',
      'combat-2',
    ]);
    expect(
      route({ ...base, text: 'ок', threadTeam: ['combat-1', 'combat-2'] }, agents, 'p').targets,
    ).toEqual(['combat-1', 'combat-2']);
  });

  it('a number in English', () => {
    expect([1, 2, 0].map((n) => enPlural(n, 'session'))).toEqual([
      '1 session',
      '2 sessions',
      '0 sessions',
    ]);
  });

  it('a number in Russian', () => {
    const say = (n: number) => ruPlural(n, 'сессия', 'сессии', 'сессий');
    expect([1, 2, 5, 11, 12, 21, 22].map(say).map((t) => t.split(' ')[1])).toEqual([
      'сессия',
      'сессии',
      'сессий',
      'сессий',
      'сессий',
      'сессия',
      'сессии',
    ]);
  });
});

describe('subagents from Claude Code files', () => {
  it('running ones have no finished mark; leftovers of a previous run are not counted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'subs-'));
    mkdirSync(join(dir, 'subagents'));
    const put = (id: string, meta: object) =>
      writeFileSync(join(dir, 'subagents', `agent-${id}.meta.json`), JSON.stringify(meta));
    put('a', { description: 'тесты', model: 'sonnet', requestShape: 'background' });
    put('b', { description: 'поиск', model: 'inherit', requestShape: 'foreground' });
    put('c', { description: 'готово', model: 'haiku', finished: true });
    const now = Date.now();
    const live = readSubagents(dir, now - 60_000, now);
    expect(live).toMatchObject({ total: 3, background: 1 });
    expect(live.running.map((s) => s.task).sort()).toEqual(['поиск', 'тесты']);
    expect(live.running.find((s) => s.task === 'поиск')).not.toHaveProperty('model');
    expect(readSubagents(dir, now + 60_000, now).running).toEqual([]);
    expect(readSubagents(join(dir, 'нет'), 0)).toEqual({ running: [], background: 0, total: 0 });
  });

  it('process time from ps', () => {
    expect(parseEtime('   05:07\n')).toBe(307);
    expect(parseEtime('14:03:51')).toBe(50_631);
    expect(parseEtime('2-01:00:00')).toBe(176_400);
    expect(parseEtime('')).toBeUndefined();
  });
});
