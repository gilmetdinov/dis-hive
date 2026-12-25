import type { Messages } from './i18n/index.js';
import { roundPct } from './i18n/plural.js';
import { DEPARTMENT_SKILL } from './sessions.js';

/**
 * A studio task with a budget (the lead's super-grant) and department grants from it.
 *
 * The budget is set as a percentage of the weekly Claude limit: "no more than 30% of the week".
 * Spent = the task agents' own spending (their session cost, $) converted into percent of the week
 * at the `usdPerPct` rate (spend.ts). The overall weekly counter plays no part: the owner's other
 * projects and personal sessions do not consume the task budget.
 */

export type GrantStatus = 'pending' | 'active' | 'denied' | 'closed';

export interface DeptGrant {
  /** Approval card key. */
  key: string;
  /** Department name. */
  agent: string;
  /** Members: peer sessions with a shared assignment and grant; none: one session named as dept. */
  members?: string[];
  /** Members hired for this task: their spending counts from the first dollar. */
  hired?: string[];
  /** Who starts with what (in member order). */
  parts?: string[];
  /** Whom the current request asks to add (for an expansion). */
  requestMembers?: string[];
  /** Thread for the department's internal talk. */
  threadId?: string;
  /** Share of the week granted to the department (sum of all approved requests). */
  pct: number;
  /** Requested on top in the current request (for an extension). */
  requestPct?: number;
  role?: string;
  model?: string;
  effort?: string;
  brief?: string;
  reason?: string;
  requestedBy: string;
  /** The department did not exist before the request: its spending counts from the first dollar. */
  fresh?: boolean;
  status: GrantStatus;
  /** Department stopped because the grant ran out. */
  stopped?: boolean;
  /** When stopped (ms): not extended within `GRANT_OVER_MS` means the department closes. */
  stoppedAt?: number;
  warned?: boolean;
}

export interface Goal {
  id: string;
  project: string;
  ownerId: string;
  ownerName: string;
  title: string;
  brief: string;
  /** Task budget: share of the weekly limit, %. */
  budgetPct: number;
  status: 'active' | 'paused' | 'done';
  createdAt: string;
  /** Dollars per 1% of the week (owner's host service); without it spend can't be computed yet. */
  usdPerPct?: number;
  /** Session costs: at first observation after the task opened, and now. */
  costs: Record<string, { base: number; now: number; usdPerPct?: number }>;
  warned?: boolean;
  grants: DeptGrant[];
}

export function newGoal(fields: {
  id: string;
  project: string;
  ownerId: string;
  ownerName: string;
  title: string;
  brief?: string;
  budgetPct: number;
  now?: Date;
}): Goal {
  return {
    id: fields.id,
    project: fields.project,
    ownerId: fields.ownerId,
    ownerName: fields.ownerName,
    title: fields.title,
    brief: fields.brief ?? '',
    budgetPct: fields.budgetPct,
    status: 'active',
    createdAt: (fields.now ?? new Date()).toISOString(),
    costs: {},
    grants: [],
  };
}

/**
 * A task opened before the switch to agents' own spending: discard the overall weekly counter.
 * Lift the pause, which may have been set by it; `checkGoal` re-checks right away.
 */
export function migrateGoal(goal: Goal): void {
  const old = goal as Goal & Record<string, unknown>;
  if (old['carried'] === undefined) return;
  for (const key of ['startPct', 'lastPct', 'lastResetsAt', 'carried']) delete old[key];
  if (goal.status === 'paused') goal.status = 'active';
  goal.warned = false;
}

/** Agent session cost (grows from session start; may begin from zero after a restart). */
export function observeCost(goal: Goal, agent: string, cost: number, usdPerPct?: number): void {
  const entry = goal.costs[agent];
  if (!entry) {
    // Department raised for this task: count from the first dollar; others from task opening.
    const hired = goal.grants.some(
      (g) => g.hired?.includes(agent) || (g.fresh && teamOf(g).includes(agent)),
    );
    goal.costs[agent] = { base: hired ? 0 : cost, now: cost };
  } else if (cost < entry.now) {
    // New session (counter from zero): keep what was already spent.
    const spent = entry.now - entry.base;
    entry.now = cost;
    entry.base = -spent;
  } else entry.now = cost;
  // Session rate: on Fable a dollar eats more of the week than on Opus.
  const seen = goal.costs[agent];
  if (seen && usdPerPct) seen.usdPerPct = usdPerPct;
}

function costDelta(goal: Goal, agent: string): number {
  const entry = goal.costs[agent];
  return entry ? Math.max(0, entry.now - entry.base) : 0;
}

/** How much the agent spent on this task, % of the week. */
export function agentSpent(goal: Goal, agent: string): number {
  const rate = goal.costs[agent]?.usdPerPct ?? goal.usdPerPct;
  return rate ? costDelta(goal, agent) / rate : 0;
}

/** Department members. */
export function teamOf(grant: DeptGrant): string[] {
  return grant.members?.length ? grant.members : [grant.agent];
}

/** How much the whole department spent, % of the week. */
export function grantSpent(goal: Goal, grant: DeptGrant): number {
  return teamOf(grant).reduce((sum, name) => sum + agentSpent(goal, name), 0);
}

/** Department names for `size` members: existing ones stay, the rest get free numbers. */
export function teamNames(
  dept: string,
  size: number,
  present: string[],
  taken: (name: string) => boolean,
): string[] {
  if (present.length === 0 && size === 1 && !taken(dept)) return [dept];
  const names = [...present];
  for (let n = 1; names.length < size && n < 100; n += 1) {
    const name = `${dept.slice(0, 37)}-${n}`;
    if (!names.includes(name) && !taken(name)) names.push(name);
  }
  return names;
}

/** How much all task agents spent, % of the week. */
export function goalSpent(goal: Goal): number {
  return Object.keys(goal.costs).reduce((sum, name) => sum + agentSpent(goal, name), 0);
}

/** How much is granted to departments (approved + awaiting approval). */
export function allocated(goal: Goal): number {
  return goal.grants
    .filter((g) => g.status === 'active' || g.status === 'pending')
    .reduce((sum, g) => sum + g.pct + (g.status === 'active' ? (g.requestPct ?? 0) : 0), 0);
}

export function freePct(goal: Goal): number {
  return Math.max(0, goal.budgetPct - allocated(goal));
}

export type GoalEvent =
  | { kind: 'goal_warn'; spent: number }
  | { kind: 'goal_over'; spent: number }
  | { kind: 'grant_warn'; agent: string; spent: number; pct: number }
  | { kind: 'grant_over'; agent: string; spent: number; pct: number };

/** Budget check: events not raised before (flags are set here). */
export function checkGoal(goal: Goal, warnAt = 0.8, now = Date.now()): GoalEvent[] {
  if (goal.status !== 'active') return [];
  const events: GoalEvent[] = [];
  const spent = goalSpent(goal);
  if (spent >= goal.budgetPct) {
    goal.status = 'paused';
    events.push({ kind: 'goal_over', spent });
    return events;
  }
  if (spent >= goal.budgetPct * warnAt && !goal.warned) {
    goal.warned = true;
    events.push({ kind: 'goal_warn', spent });
  }
  for (const grant of goal.grants) {
    if (grant.status !== 'active' || grant.stopped) continue;
    const used = grantSpent(goal, grant);
    if (used >= grant.pct) {
      grant.stopped = true;
      grant.stoppedAt = now;
      events.push({ kind: 'grant_over', agent: grant.agent, spent: used, pct: grant.pct });
    } else if (used >= grant.pct * warnAt && !grant.warned) {
      grant.warned = true;
      events.push({ kind: 'grant_warn', agent: grant.agent, spent: used, pct: grant.pct });
    }
  }
  return events;
}

/** Add budget to a task (after a limit stop it is active again). */
export function raiseBudget(goal: Goal, addPct: number): void {
  goal.budgetPct += addPct;
  goal.warned = goalSpent(goal) >= goal.budgetPct * 0.8;
  if (goal.status === 'paused') goal.status = 'active';
}

/** Approve a department request: a new grant or a top-up of the existing one. */
export function approveGrant(goal: Goal, key: string): DeptGrant | undefined {
  const grant = goal.grants.find((g) => g.key === key);
  if (!grant) return undefined;
  if (grant.status === 'pending') grant.status = 'active';
  else if (grant.status === 'active' && grant.requestPct) {
    grant.pct += grant.requestPct;
    delete grant.requestPct;
    const added = grant.requestMembers ?? [];
    if (added.length > 0) {
      grant.members = [...teamOf(grant), ...added];
      grant.hired = [...(grant.hired ?? []), ...added];
      delete grant.requestMembers;
    }
    grant.stopped = false;
    delete grant.stoppedAt;
    grant.warned = false;
  }
  return grant;
}

function bar(used: number, total: number): string {
  const n = total > 0 ? Math.max(0, Math.min(10, Math.round((used / total) * 10))) : 0;
  return `${'█'.repeat(n)}${'░'.repeat(10 - n)}`;
}

/** Department grant in words: "~2.2% of 6.5% · ⏸ stopped". */
export function grantText(goal: Goal, grant: DeptGrant, m: Messages): string {
  const t = m.goals;
  return `${t.grantUsed(roundPct(grantSpent(goal, grant)), grant.pct)}${grant.stopped ? t.grantStopped : ''}${grant.requestPct ? t.grantAsks(grant.requestPct) : ''}`;
}

/**
 * Task lines. `board` is for the office board: grants of working departments sit there in the
 * departments' own lines, leaving the task, budget and requests here.
 */
export function goalLines(goal: Goal, m: Messages, board = false): string[] {
  const t = m.goals;
  const spent = goalSpent(goal);
  const status = goal.status === 'paused' ? t.paused : goal.status === 'done' ? t.done : '';
  const lines = [
    t.head(goal.title, goal.ownerName, status),
    t.budget(bar(spent, goal.budgetPct), roundPct(spent), goal.budgetPct, roundPct(freePct(goal))),
  ];
  const active = goal.grants.filter((g) => g.status === 'active');
  for (const grant of goal.grants) {
    const people = m.office.people(teamOf(grant).length);
    if (grant.status === 'pending') lines.push(t.pending(grant.agent, people, grant.pct));
    else if (grant.status === 'active' && !board)
      lines.push(t.active(grant.agent, people, grantText(goal, grant, m)));
  }
  const others = Object.keys(goal.costs)
    .filter((name) => !active.some((g) => teamOf(g).includes(name)))
    .map((name) => ({ name, used: agentSpent(goal, name) }))
    .filter((a) => a.used >= 0.1);
  if (others.length > 0)
    lines.push(t.noGrant(others.map((a) => `${a.name} ~${roundPct(a.used)}%`).join(', ')));
  if (!goal.usdPerPct) lines.push(t.notCounted);
  return lines;
}

/**
 * Member briefing (for the agent, in English): who they are, with whom, where to start, budget and
 * branch. How to accept work, report, hand in the branch and finish is in the
 * `DEPARTMENT_SKILL` skill (installed with the plugin), not repeated here. A department has no
 * boss; so peers don't grab the same thing, the lead assigns parts or the first proposes a split.
 */
export function teamBrief(grant: DeptGrant, me: string, lead: string, goalTitle: string): string {
  const team = teamOf(grant);
  const members = (n: number) => `${n} member${n === 1 ? '' : 's'}`;
  const budget = `Grant${team.length > 1 ? ' for the whole department' : ''}: ${grant.pct}% of the weekly limit from the task "${goalTitle}". dis-hive counts it and will warn you itself; ignore the account-wide weekly percentage, do not stop because of it.`;
  const git = gitBrief(grant.agent, me);
  const how = `How to take the job, report to ${lead}, hand over the branch and finish: follow the ${DEPARTMENT_SKILL} skill.`;
  if (team.length === 1)
    return `(You are the department "${grant.agent}" under the lead ${lead}. ${budget} ${git} ${how})`;
  const index = team.indexOf(me);
  const part = grant.parts?.[index]?.trim();
  const start = part
    ? `You start with this: ${part}\nThe others start with their own parts; no need to check the split.`
    : index === 0
      ? `Start with the split: message the department right away with who takes which part and which files, then take your own part.`
      : `${team[0] ?? ''} will send the split shortly: study the brief meanwhile and do not start editing. If you disagree, propose your own split in one message.`;
  return [
    `You are ${me}, a member of the department "${grant.agent}". The lead is ${lead}. The department has ${members(team.length)}: ${team.join(', ')}. You are equals, the brief above is shared, and you work in parallel.`,
    start,
    `Colleagues: send_to_agent to="${grant.agent}" reaches everyone, to="name" one member. Whoever finishes last sends the lead one combined report, not ${team.length}.`,
    budget,
    git,
    how,
  ].join('\n');
}

/**
 * Branch and worktree location of a member: predictable, so dis-hive can clean up after a dept.
 * Why so and when to do what is in the department skill.
 */
export function gitBrief(dept: string, me: string): string {
  const branch = `${dept}/${me}`;
  return `Your branch: ${branch} (commit as you go: only committed work survives when the department closes). If you need a separate git worktree: git worktree add .claude/worktrees/${me} -b ${branch}, then report_worktree with its path. Before handing in, tell the lead your branch and last commit.`;
}
