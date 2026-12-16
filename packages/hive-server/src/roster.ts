/** Состав проекта: сервисы запуска, отделы и гранты, кто чей — выборки без побочных действий (и мелкие правки состава). */
import type { OfficeRig } from './office.js';
import { teamOf, type DeptGrant, type Goal } from './goals.js';
import {
  type AgentEntry,
  type AgentRef,
  type Connection,
  type HostState,
  type Project,
  live,
} from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';
import type { AgentListing } from './wire.js';
import { listing } from './delivery.js';

/**
 * Имя агента по ссылке из Discord (reply на его сообщение, его тред). Имя теперь у агента другого
 * человека — ссылка не его: `undefined`.
 */
export function agentOf(ref: AgentRef | undefined, project: Project): string | undefined {
  if (!ref || ref.project !== project.id) return undefined;
  const now = project.agents.get(ref.agent);
  return ref.owner && now && now.ownerId !== ref.owner ? undefined : ref.agent;
}

/** Выключенные агенты человека, которых можно убрать из офиса (кроме лида и мест рига). */
export function offlineOf(ctx: HubCtx, project: Project, userId: string): string[] {
  const lead = ctx.store.lead(project.id);
  const names = [...project.agents.values()]
    .filter((a) => a.ownerId === userId && !live(a) && a.harness !== 'openrig')
    .map((a) => a.name);
  for (const s of hostFor(project, userId)?.host.sessions ?? [])
    if (!s.running && !project.agents.has(s.name)) names.push(s.name);
  return names.filter((name) => name !== lead).sort((a, b) => a.localeCompare(b));
}

/** Совещание: все агенты автора в сети + открытые чужие. */
export function meetingRoute(project: Project, authorId: string) {
  const targets = [...project.agents.values()]
    .filter((a) => live(a) && a.name !== 'setup-check' && (a.ownerId === authorId || a.open))
    .map((a) => a.name);
  return {
    targets,
    denied: [] as Array<{ agent: string; reason: 'operator' | 'owner'; owner: string }>,
    unknown: [] as string[],
  };
}

export function goalOf(ctx: HubCtx, projectId: string, ownerId: string): Goal | undefined {
  return ctx.store.goals(projectId).find((g) => g.ownerId === ownerId);
}

/** Бюджет задачи держит агента: задача на паузе или грант отдела исчерпан. */
export function budgetHold(ctx: HubCtx, project: Project, to: AgentEntry): string | undefined {
  const goal = goalOf(ctx, project.id, to.ownerId);
  if (!goal) return undefined;
  if (goal.status === 'paused')
    return 'the task budget is used up — agents stand still until the owner decides';
  const grant = goal.grants.find((g) => g.status === 'active' && teamOf(g).includes(to.name));
  if (grant?.stopped)
    return `department ${grant.agent} used up its ${grant.pct}% grant — an extension is needed (spawn_department with the same name), the owner approves`;
  return undefined;
}

export function leadOf(ctx: HubCtx, project: Project, ownerId: string): AgentEntry | undefined {
  const name = ctx.store.lead(project.id);
  const lead = name ? project.agents.get(name) : undefined;
  return lead?.ownerId === ownerId ? lead : undefined;
}

export function agentFor(ctx: HubCtx, ref: AgentRef | undefined): AgentEntry | undefined {
  const check = ref ? checkRef(ctx, ref) : undefined;
  return check && 'agent' in check ? check.agent : undefined;
}

/**
 * Кому принадлежит ссылка карточки: агент, или почему его нет — сессия закрыта (`gone`), имя
 * занял агент другого человека (`owner`), агент перезапущен и спросившей сессии нет (`session`).
 */
export function checkRef(
  ctx: HubCtx,
  ref: AgentRef & { session?: string },
): { agent: AgentEntry } | { why: 'gone' | 'owner' | 'session' } {
  const agent = ctx.projects.get(ref.project)?.agents.get(ref.agent);
  if (!agent) return { why: 'gone' };
  if (ref.owner && agent.ownerId !== ref.owner) return { why: 'owner' };
  if (ref.session && agent.session && agent.session !== ref.session) return { why: 'session' };
  return { agent };
}

/** Сервис запуска человека в проекте (на его компьютере). */
export function hostFor(
  project: Project,
  userId: string,
): { conn: Connection; host: HostState } | undefined {
  for (const [conn, host] of project.hosts ?? [])
    if (conn.invite.userId === userId && conn.ws.readyState === 1) return { conn, host };
  return undefined;
}

/** Сервис запуска, который держит сессию с этим именем. */
export function hostWith(
  project: Project,
  name: string,
): { conn: Connection; host: HostState } | undefined {
  for (const [conn, host] of project.hosts ?? [])
    if (conn.ws.readyState === 1 && host.sessions.some((s) => s.name === name))
      return { conn, host };
  return undefined;
}

/** Грант отдела, где работает агент (из открытых задач). */
export function grantOf(
  ctx: HubCtx,
  project: Project,
  name: string,
  goals = ctx.store.goals(project.id),
): { goal: Goal; grant: DeptGrant } | undefined {
  for (const goal of goals)
    for (const grant of goal.grants)
      if (grant.status === 'active' && teamOf(grant).includes(name)) return { goal, grant };
  return undefined;
}

/** Отдел агента: по гранту, иначе — как записал сервис запуска. */
export function deptOf(
  ctx: HubCtx,
  project: Project,
  name: string,
  goals?: Goal[],
): string | undefined {
  const granted = grantOf(ctx, project, name, goals)?.grant.agent;
  if (granted) return granted;
  for (const host of project.hosts?.values() ?? []) {
    const session = host.sessions.find((s) => s.name === name);
    if (session?.dept) return session.dept;
  }
  return undefined;
}

/** Отделы из нескольких сотрудников: обращение к отделу — всем сразу. */
export function teams(ctx: HubCtx, project: Project): Map<string, string[]> {
  const goals = ctx.store.goals(project.id);
  const out = new Map<string, string[]>();
  for (const agent of project.agents.values()) {
    const dept = deptOf(ctx, project, agent.name, goals);
    if (dept && dept !== agent.name) out.set(dept, [...(out.get(dept) ?? []), agent.name]);
  }
  // Сотрудник с именем самого отдела (отдел вырос из одной сессии) — тоже в нём.
  for (const [dept, names] of out) if (project.agents.has(dept)) names.unshift(dept);
  return out;
}

/** Кто уже работает в отделе владельца: живые агенты и сессии сервиса запуска. */
export function presentIn(ctx: HubCtx, project: Project, dept: string, ownerId: string): string[] {
  const goals = ctx.store.goals(project.id);
  const names = new Set<string>();
  for (const agent of project.agents.values())
    if (
      agent.ownerId === ownerId &&
      live(agent) &&
      (agent.name === dept || deptOf(ctx, project, agent.name, goals) === dept)
    )
      names.add(agent.name);
  for (const s of hostFor(project, ownerId)?.host.sessions ?? [])
    if (s.name === dept || s.dept === dept) names.add(s.name);
  return [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

export function rigOf(project: Project): { conn: Connection; rig: OfficeRig } | undefined {
  for (const [conn, rig] of project.rigs ?? []) if (conn.ws.readyState === 1) return { conn, rig };
  return undefined;
}

export function owns(conn: Connection, agent: string): AgentEntry {
  const entry = conn.project.agents.get(agent);
  if (!entry || (entry.conn !== conn && !entry.hands?.has(conn)))
    throw new Error(`agent ${agent} is not declared in this connection`);
  return entry;
}

/** Агентам — по-английски: пишут они людям на языке сервера, он сообщается отдельно. */
export const MEETING_HINT =
  '(This is a meeting: every agent of the project received this message. Answer with one short reply on behalf of your department — what is on your side; do not repeat what others say.)';

/** Лид проекта: назначен в Hub или запущен сервисом запуска как лид. */
export function isLead(ctx: HubCtx, project: Project, name: string): boolean {
  if (ctx.store.lead(project.id) === name) return true;
  for (const host of project.hosts?.values() ?? [])
    if (host.sessions.some((s) => s.name === name && s.lead)) return true;
  return false;
}

/** Кто агент в проекте для шапки письма: `lead` или его отдел. */
export function roleOf(ctx: HubCtx, project: Project, name: string): string | undefined {
  return isLead(ctx, project, name) ? 'lead' : deptOf(ctx, project, name);
}

/** Список для агентов (`list_agents`): кто в каком отделе, кто лид, кто чем занят сейчас. */
export function agentDirectory(ctx: HubCtx, project: Project): AgentListing[] {
  const goals = ctx.store.goals(project.id);
  return listing(project).map((entry) => {
    const agent = project.agents.get(entry.name);
    const dept = deptOf(ctx, project, entry.name, goals);
    const status = entry.online ? agent?.status : undefined;
    return {
      ...entry,
      ...(dept ? { dept } : {}),
      ...(isLead(ctx, project, entry.name) ? { lead: true } : {}),
      ...(status ? { state: status.state } : {}),
      ...(status?.activity ? { activity: status.activity } : {}),
    };
  });
}
