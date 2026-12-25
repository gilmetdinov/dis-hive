/**
 * Project roster: host services, departments and grants, who is whose — side-effect-free queries
 * (and small roster edits).
 */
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
 * Agent name from a Discord reference (a reply to its message, its thread). If the name now belongs
 * to another person's agent, the reference isn't theirs: `undefined`.
 */
export function agentOf(ref: AgentRef | undefined, project: Project): string | undefined {
  if (!ref || ref.project !== project.id) return undefined;
  const now = project.agents.get(ref.agent);
  return ref.owner && now && now.ownerId !== ref.owner ? undefined : ref.agent;
}

/**
 * A person's switched-off agents that can be removed from the office (except lead and rig seats).
 */
export function offlineOf(ctx: HubCtx, project: Project, userId: string): string[] {
  const lead = ctx.store.lead(project.id);
  const names = [...project.agents.values()]
    .filter((a) => a.ownerId === userId && !live(a) && a.harness !== 'openrig')
    .map((a) => a.name);
  for (const s of hostFor(project, userId)?.host.sessions ?? [])
    if (!s.running && !project.agents.has(s.name)) names.push(s.name);
  return names.filter((name) => name !== lead).sort((a, b) => a.localeCompare(b));
}

/** Meeting: all of the author's online agents + others' open ones. */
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

/** The goal budget holds the agent: the goal is paused or the department grant is used up. */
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
 * Whom a card reference belongs to: the agent, or why it's gone — session closed (`gone`), name
 * taken by another person's agent (`owner`), agent restarted and the asking session is gone
 * (`session`).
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

/** A person's host service in the project (on their computer). */
export function hostFor(
  project: Project,
  userId: string,
): { conn: Connection; host: HostState } | undefined {
  for (const [conn, host] of project.hosts ?? [])
    if (conn.invite.userId === userId && conn.ws.readyState === 1) return { conn, host };
  return undefined;
}

/** The host service that holds the session with this name. */
export function hostWith(
  project: Project,
  name: string,
): { conn: Connection; host: HostState } | undefined {
  for (const [conn, host] of project.hosts ?? [])
    if (conn.ws.readyState === 1 && host.sessions.some((s) => s.name === name))
      return { conn, host };
  return undefined;
}

/** Grant of the department the agent works in (from open goals). */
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

/** Agent's department: by grant, otherwise as the host service recorded it. */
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

/** Departments with several staff: addressing the department means all of them. */
export function teams(ctx: HubCtx, project: Project): Map<string, string[]> {
  const goals = ctx.store.goals(project.id);
  const out = new Map<string, string[]>();
  for (const agent of project.agents.values()) {
    const dept = deptOf(ctx, project, agent.name, goals);
    if (dept && dept !== agent.name) out.set(dept, [...(out.get(dept) ?? []), agent.name]);
  }
  // A staff member named after the department (it grew from a single session) is in it too.
  for (const [dept, names] of out) if (project.agents.has(dept)) names.unshift(dept);
  return out;
}

/** Who already works in the owner's department: live agents and host service sessions. */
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

/**
 * For agents, in English: they write to people in the server language, which is reported
 * separately.
 */
export const MEETING_HINT =
  '(This is a meeting: every agent of the project received this message. Answer with one short reply on behalf of your department — what is on your side; do not repeat what others say.)';

/** Project lead: appointed in the Hub or started by the host service as lead. */
export function isLead(ctx: HubCtx, project: Project, name: string): boolean {
  if (ctx.store.lead(project.id) === name) return true;
  for (const host of project.hosts?.values() ?? [])
    if (host.sessions.some((s) => s.name === name && s.lead)) return true;
  return false;
}

/** Who the agent is in the project, for the message header: `lead` or its department. */
export function roleOf(ctx: HubCtx, project: Project, name: string): string | undefined {
  return isLead(ctx, project, name) ? 'lead' : deptOf(ctx, project, name);
}

/**
 * List for agents (`list_agents`): who is in which department, who is lead, who is doing what now.
 */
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
