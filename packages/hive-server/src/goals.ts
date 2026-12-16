import type { Messages } from './i18n/index.js';
import { roundPct } from './i18n/plural.js';

/**
 * Задача студии с бюджетом (супер-грант лида) и гранты отделов из него.
 *
 * Бюджет задаётся в процентах недельного лимита Claude: «на это ТЗ — не больше 30% недели».
 * Потрачено = собственные траты агентов задачи (стоимость их сессий, $), переведённые в
 * проценты недели по курсу `usdPerPct` (spend.ts). Общий счётчик недели в расчёте не участвует:
 * другие проекты и личные сессии владельца бюджет задачи не расходуют.
 */

export type GrantStatus = 'pending' | 'active' | 'denied' | 'closed';

export interface DeptGrant {
  /** Ключ карточки одобрения. */
  key: string;
  /** Имя отдела. */
  agent: string;
  /** Сотрудники — равные сессии с общим заданием и грантом; нет — одна сессия с именем отдела. */
  members?: string[];
  /** Из сотрудников — нанятые под эту задачу: их траты считаем с первого доллара. */
  hired?: string[];
  /** Кто с чего начинает (по порядку сотрудников). */
  parts?: string[];
  /** Кого просят добавить в текущей заявке (для расширения). */
  requestMembers?: string[];
  /** Тред внутренней переписки отдела. */
  threadId?: string;
  /** Доля недели, выделенная отделу (сумма за все одобренные заявки). */
  pct: number;
  /** Запрошено сверху в текущей заявке (для продления). */
  requestPct?: number;
  role?: string;
  model?: string;
  effort?: string;
  brief?: string;
  reason?: string;
  requestedBy: string;
  /** Отдела до заявки не было: его траты считаем с первого доллара. */
  fresh?: boolean;
  status: GrantStatus;
  /** Отдел остановлен по исчерпанию гранта. */
  stopped?: boolean;
  /** Когда остановлен (мс): не продлят за `GRANT_OVER_MS` — отдел закрывается. */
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
  /** Бюджет задачи — доля недельного лимита, %. */
  budgetPct: number;
  status: 'active' | 'paused' | 'done';
  createdAt: string;
  /** Сколько долларов весит 1% недели (сервис запуска владельца); нет — расход ещё не посчитать. */
  usdPerPct?: number;
  /** Стоимость сессий: при первом наблюдении после открытия задачи и сейчас. */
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
 * Задача, открытая до перехода на собственные траты агентов: выбросить общий недельный счётчик.
 * Паузу снимаем — она могла быть поставлена по нему; `checkGoal` сразу сверит заново.
 */
export function migrateGoal(goal: Goal): void {
  const old = goal as Goal & Record<string, unknown>;
  if (old['carried'] === undefined) return;
  for (const key of ['startPct', 'lastPct', 'lastResetsAt', 'carried']) delete old[key];
  if (goal.status === 'paused') goal.status = 'active';
  goal.warned = false;
}

/** Стоимость сессии агента (растёт с начала сессии; при перезапуске может начаться с нуля). */
export function observeCost(goal: Goal, agent: string, cost: number, usdPerPct?: number): void {
  const entry = goal.costs[agent];
  if (!entry) {
    // Отдел поднят под эту задачу — считаем с первого доллара; остальные — с открытия задачи.
    const hired = goal.grants.some(
      (g) => g.hired?.includes(agent) || (g.fresh && teamOf(g).includes(agent)),
    );
    goal.costs[agent] = { base: hired ? 0 : cost, now: cost };
  } else if (cost < entry.now) {
    // Новая сессия (счётчик с нуля): уже потраченное сохраняем.
    const spent = entry.now - entry.base;
    entry.now = cost;
    entry.base = -spent;
  } else entry.now = cost;
  // Курс сессии: на Fable доллар съедает недели больше, чем на Opus.
  const seen = goal.costs[agent];
  if (seen && usdPerPct) seen.usdPerPct = usdPerPct;
}

function costDelta(goal: Goal, agent: string): number {
  const entry = goal.costs[agent];
  return entry ? Math.max(0, entry.now - entry.base) : 0;
}

/** Сколько потратил агент по этой задаче, % недели. */
export function agentSpent(goal: Goal, agent: string): number {
  const rate = goal.costs[agent]?.usdPerPct ?? goal.usdPerPct;
  return rate ? costDelta(goal, agent) / rate : 0;
}

/** Сотрудники отдела. */
export function teamOf(grant: DeptGrant): string[] {
  return grant.members?.length ? grant.members : [grant.agent];
}

/** Сколько потратил отдел целиком, % недели. */
export function grantSpent(goal: Goal, grant: DeptGrant): number {
  return teamOf(grant).reduce((sum, name) => sum + agentSpent(goal, name), 0);
}

/** Имена отдела из `size` сотрудников: кто уже есть — остаётся, остальным — свободные номера. */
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

/** Сколько потратили все агенты задачи, % недели. */
export function goalSpent(goal: Goal): number {
  return Object.keys(goal.costs).reduce((sum, name) => sum + agentSpent(goal, name), 0);
}

/** Сколько выделено отделам (одобрено + ждёт одобрения). */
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

/** Сверка с бюджетом: события, которые ещё не поднимались (флаги ставятся здесь). */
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

/** Добавить бюджет задаче (после остановки по лимиту — снова активна). */
export function raiseBudget(goal: Goal, addPct: number): void {
  goal.budgetPct += addPct;
  goal.warned = goalSpent(goal) >= goal.budgetPct * 0.8;
  if (goal.status === 'paused') goal.status = 'active';
}

/** Одобрить заявку отдела: новый грант или прибавка к существующему. */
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

/** Грант отдела словами: «~2.2% из 6.5% · ⏸ остановлен». */
export function grantText(goal: Goal, grant: DeptGrant, m: Messages): string {
  const t = m.goals;
  return `${t.grantUsed(roundPct(grantSpent(goal, grant)), grant.pct)}${grant.stopped ? t.grantStopped : ''}${grant.requestPct ? t.grantAsks(grant.requestPct) : ''}`;
}

/**
 * Строки задачи. `board` — для доски офиса: гранты работающих отделов там стоят в строках самих
 * отделов, здесь остаются задача, бюджет и заявки.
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
 * Вводная сотруднику (для агента: текст английский). Начальника внутри отдела нет; чтобы равные
 * не взялись за одно и то же, либо лид сразу раздал части, либо первый по списку предлагает разбивку.
 */
export function teamBrief(grant: DeptGrant, me: string, lead: string, goalTitle: string): string {
  const team = teamOf(grant);
  const members = (n: number) => `${n} member${n === 1 ? '' : 's'}`;
  const budget = `Grant${team.length > 1 ? ' for the whole department' : ''}: ${grant.pct}% of the weekly limit from the task "${goalTitle}". dis-hive counts it and will warn you itself; ignore the account-wide weekly percentage, do not stop because of it.`;
  const result = `Deliver results as a document (publish_doc) with screenshots/comparisons and send the lead the link with send_to_agent to="${lead}"; the lead takes it to the owner for review.`;
  const git = gitBrief(grant.agent, me);
  if (team.length === 1)
    return `(You are the department "${grant.agent}" under the lead ${lead}. ${budget} ${result} ${git})`;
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
    `How you work together: message colleagues with send_to_agent (to="${grant.agent}" reaches everyone, to="name" reaches one); this correspondence goes to the department thread, not the main chat. The folder is shared: one person edits a file, edit another's only after agreeing. When you finish your part, take the next one or review a colleague's work. Whoever finishes last assembles the shared result: the lead gets one message from the department, not ${team.length}.`,
    budget,
    result,
    git,
  ].join('\n');
}

/**
 * Как отдел обходится с git: отдел временный, после закрытия от него остаётся только то, что
 * закоммичено; свои worktree он кладёт в предсказуемое место, чтобы dis-hive мог за ним прибрать.
 */
export function gitBrief(dept: string, me: string): string {
  const branch = `${dept}/${me}`;
  return `The department is temporary: dis-hive closes it when the task ends or the grant runs out, and only committed work survives. Commit your work to your own branch (e.g. ${branch}) as you go. If you need a separate git worktree, create it in a predictable place: git worktree add .claude/worktrees/${me} -b ${branch} (or EnterWorktree), then call report_worktree with its path. Before handing in, tell the lead your branch name. When dis-hive says the department is closing, commit and report right away.`;
}
