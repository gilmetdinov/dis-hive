import { randomUUID } from 'node:crypto';
import { teamOf, type Goal } from './goals.js';
import type { CloseReason, CloseReport, KeptWorktree, ManagedSessionInfo } from './wire.js';

/**
 * Departments are temporary batches of sessions under a task grant: done or failed, they close.
 * Hub closes them (not the lead): decided here, executed by the owner machine's host service.
 * A closing is recorded in the Store and finished after the service reconnects and Hub restarts.
 *
 * Reasons: the owner finished the task, the lead closed it, a human pressed "Close department",
 * the grant ran out and was not extended within 30 minutes, all department sessions have been down
 * over 15 minutes, a department session has no open task or grant (sweep). The lead, manual agents
 * and OpenRig seats never count as departments.
 */

/** Time for live members to commit and report. */
export const GRACE_MS = 2 * 60_000;
/** An exhausted grant waits for an extension. */
export const GRANT_OVER_MS = 30 * 60_000;
/** All department sessions are down. */
export const DEAD_MS = 15 * 60_000;
/** Session with no task or grant: this long since first observed (and itself no younger). */
export const ORPHAN_MS = 10 * 60_000;
/** After a Hub restart or host service (re)connect we don't trust the picture yet. */
export const SETTLE_MS = 2 * 60_000;
/** Sweep period. */
export const SWEEP_MS = 3 * 60_000;
/** Observations further apart break the chain (Hub was down, no link): start counting over. */
export const STALE_MS = 2 * SWEEP_MS + 60_000;
/** Retry of a closing the host service did not execute. */
export const RETRY_MS = 60_000;
/** How long to remember executed closings (a repeat request does not start another round). */
export const KEEP_DONE_MS = 24 * 60 * 60_000;

export interface DeptClosure {
  id: string;
  project: string;
  ownerId: string;
  dept: string;
  /** Whom to close; with `whole` the service adds all sessions labeled with this department. */
  members: string[];
  whole: boolean;
  reason: CloseReason;
  /** Who closed it (human or lead). */
  by?: string;
  requestedAt: number;
  /** Until then live members save their work. */
  graceUntil: number;
  attempts: number;
  nextTryAt?: number;
  doneAt?: number;
}

/** A repeating observation: since when, last seen, how many times in a row. */
export interface Sighting {
  since: number;
  last: number;
  seen: number;
}

/** What the sweep remembers about an owner's department between passes (Store, kept on restart). */
export interface DeptWatch {
  dead?: Sighting;
  orphans?: Record<string, Sighting>;
}

export interface SessionView {
  name: string;
  dept?: string;
  lead?: boolean;
  running: boolean;
  /** When started (ms). */
  startedAt?: number;
}

export interface HostView {
  ownerId: string;
  /** When connected (ms). */
  since: number;
  sessions: SessionView[];
}

/** A closing order issued by the sweep. */
export interface CloseOrder {
  ownerId: string;
  dept: string;
  members: string[];
  whole: boolean;
  reason: CloseReason;
}

/** A host service session as the sweep sees it. */
export function sessionView(s: ManagedSessionInfo): SessionView {
  const started = s.startedAt ? Date.parse(s.startedAt) : Number.NaN;
  return {
    name: s.name,
    ...(s.dept ? { dept: s.dept } : {}),
    ...(s.lead ? { lead: true } : {}),
    running: s.running,
    ...(Number.isFinite(started) ? { startedAt: started } : {}),
  };
}

/** Key of an owner's department within a project. */
export const deptKey = (ownerId: string, dept: string): string => `${ownerId}/${dept}`;

/** Department session: has a department label and is not the lead. Manual agents have no label. */
export function isDeptSession(session: SessionView, lead?: string): boolean {
  return Boolean(session.dept) && !session.lead && session.name !== lead;
}

/** An owner's open task holds the session: an active or approval-pending grant that includes it. */
export function coveredByGrant(goals: Goal[], ownerId: string, name: string): boolean {
  return goals.some(
    (goal) =>
      goal.ownerId === ownerId &&
      goal.status !== 'done' &&
      goal.grants.some(
        (g) =>
          (g.status === 'active' || g.status === 'pending') &&
          (teamOf(g).includes(name) || (g.requestMembers ?? []).includes(name)),
      ),
  );
}

function sight(previous: Sighting | undefined, now: number): Sighting {
  return previous && now - previous.last <= STALE_MS
    ? { since: previous.since, last: now, seen: previous.seen + 1 }
    : { since: now, last: now, seen: 1 };
}

export interface SweepInput {
  now: number;
  /** When Hub started (ms). */
  hubSince: number;
  lead?: string;
  /** Unfinished tasks of the project. */
  goals: Goal[];
  /** Host services online. */
  hosts: HostView[];
  /** The agent has work awaiting human review: timer-based closing waits. */
  reviewing: (name: string) => boolean;
  /** Departments (`deptKey`) already being closed. */
  closing: Set<string>;
  watch: Record<string, DeptWatch>;
}

/**
 * Sweep of a project's departments: what to close on timers and what to remember until next pass.
 * Decides only on a confirmed picture: Hub and host service online at least `SETTLE_MS`, an orphan
 * seen twice in a row at least `ORPHAN_MS` apart, the session no younger than that.
 */
export function sweep(input: SweepInput): {
  orders: CloseOrder[];
  watch: Record<string, DeptWatch>;
} {
  const { now } = input;
  const orders: CloseOrder[] = [];
  const watch: Record<string, DeptWatch> = structuredClone(input.watch);
  const taken = (key: string) =>
    input.closing.has(key) || orders.some((o) => deptKey(o.ownerId, o.dept) === key);

  // Exhausted grant not extended: the sessions are not needed, nor is the service to decide that.
  for (const goal of input.goals) {
    if (goal.status === 'done') continue;
    for (const grant of goal.grants) {
      if (grant.status !== 'active' || !grant.stopped || grant.stoppedAt === undefined) continue;
      if (now - grant.stoppedAt < GRANT_OVER_MS) continue;
      // An extension request is waiting for a human who hasn't decided yet: too early to close.
      if (grant.requestPct !== undefined) continue;
      const key = deptKey(goal.ownerId, grant.agent);
      const team = teamOf(grant).filter((name) => name !== input.lead);
      if (taken(key) || team.some(input.reviewing)) continue;
      orders.push({
        ownerId: goal.ownerId,
        dept: grant.agent,
        members: team,
        whole: true,
        reason: 'grant_over',
      });
    }
  }

  if (now - input.hubSince < SETTLE_MS) return { orders, watch };
  for (const host of input.hosts) {
    // Just connected: its state may not have arrived yet; leave observations alone.
    if (now - host.since < SETTLE_MS) continue;
    const depts = new Map<string, SessionView[]>();
    for (const session of host.sessions)
      if (isDeptSession(session, input.lead) && session.dept)
        depts.set(session.dept, [...(depts.get(session.dept) ?? []), session]);
    const seen = new Set<string>();
    for (const [dept, list] of depts) {
      const key = deptKey(host.ownerId, dept);
      seen.add(key);
      const w: DeptWatch = { ...watch[key] };
      if (taken(key)) continue;
      const held = list.some((s) => input.reviewing(s.name));
      if (list.every((s) => !s.running)) w.dead = sight(w.dead, now);
      else delete w.dead;
      if (w.dead && now - w.dead.since >= DEAD_MS && !held) {
        orders.push({
          ownerId: host.ownerId,
          dept,
          members: list.map((s) => s.name),
          whole: true,
          reason: 'dead',
        });
        delete watch[key];
        continue;
      }
      const orphans: Record<string, Sighting> = {};
      for (const s of list) {
        if (coveredByGrant(input.goals, host.ownerId, s.name)) continue;
        if (s.startedAt !== undefined && now - s.startedAt < ORPHAN_MS) continue;
        orphans[s.name] = sight(w.orphans?.[s.name], now);
      }
      if (Object.keys(orphans).length > 0) w.orphans = orphans;
      else delete w.orphans;
      const due = Object.entries(orphans)
        .filter(([, x]) => x.seen >= 2 && now - x.since >= ORPHAN_MS)
        .map(([name]) => name);
      if (due.length > 0 && !held) {
        orders.push({
          ownerId: host.ownerId,
          dept,
          members: due,
          whole: due.length === list.length,
          reason: 'orphan',
        });
        delete watch[key];
        continue;
      }
      if (w.dead || w.orphans) watch[key] = w;
      else delete watch[key];
    }
    // Forget this owner's departments that no longer exist.
    for (const key of Object.keys(watch))
      if (key.startsWith(`${host.ownerId}/`) && !seen.has(key)) delete watch[key];
  }
  return { orders, watch };
}

/** Closing outcome as returned by the host service. */
export interface CloseOutcome {
  ok: boolean;
  text: string;
  report?: CloseReport;
}

/** Where closings are stored (Hub Store). */
export interface ClosureStore {
  closures(): DeptClosure[];
  putClosure(closure: DeptClosure): void;
  dropClosures(doneBefore: number): void;
}

/** Link to Hub: who is alive, whom to tell, who executes. */
export interface CloserPort {
  now(): number;
  /** Online members of the closing: they get time to save their work. */
  live(closure: DeptClosure): string[];
  /** Tell the live ones: we are closing, commit and report. */
  warn(closure: DeptClosure, names: string[]): void;
  /** Hand to the owner's host service; `undefined`: it is offline (the closing waits). */
  execute(closure: DeptClosure): Promise<CloseOutcome> | undefined;
  /** Closed: grant, office, summary to the thread, worktree cards. */
  finish(closure: DeptClosure, outcome: CloseOutcome): Promise<void>;
  /** The host service failed to close: log it (retries by itself). */
  failed(closure: DeptClosure, outcome: CloseOutcome): void;
}

/**
 * Department closings: one entry point for all reasons. Idempotent: a repeat request for the same
 * department joins the open closing. Holds nothing in memory except what is executing right now:
 * after a Hub restart everything resumes from the Store.
 */
export class DeptCloser {
  private readonly running = new Set<string>();

  constructor(
    private readonly store: ClosureStore,
    private readonly port: CloserPort,
  ) {}

  /** Unfinished closings (of a project). */
  open(project?: string): DeptClosure[] {
    return this.store.closures().filter((c) => !c.doneAt && (!project || c.project === project));
  }

  /** Project departments being closed (`deptKey` keys). */
  closing(project: string): Set<string> {
    return new Set(this.open(project).map((c) => deptKey(c.ownerId, c.dept)));
  }

  /** Whether the session is closing (its whole department or itself). */
  isClosing(project: string, ownerId: string, name: string, dept?: string): boolean {
    return this.open(project).some(
      (c) =>
        c.ownerId === ownerId &&
        (c.members.includes(name) || (c.whole && dept !== undefined && c.dept === dept)),
    );
  }

  request(order: CloseOrder & { project: string; by?: string }): DeptClosure {
    const now = this.port.now();
    const existing = this.open(order.project).find(
      (c) => c.ownerId === order.ownerId && c.dept === order.dept && !this.running.has(c.id),
    );
    if (existing) {
      const fresh = order.members.filter((m) => !existing.members.includes(m));
      if ((existing.whole || !order.whole) && fresh.length === 0) return existing;
      const grown: DeptClosure = {
        ...existing,
        members: [...existing.members, ...fresh],
        whole: existing.whole || order.whole,
        ...(order.whole && !existing.whole ? { reason: order.reason } : {}),
      };
      const before = new Set(this.port.live(existing));
      const newcomers = this.port.live(grown).filter((name) => !before.has(name));
      if (newcomers.length > 0) {
        grown.graceUntil = Math.max(existing.graceUntil, now + GRACE_MS);
        this.port.warn(grown, newcomers);
      }
      this.store.putClosure(grown);
      void this.tick();
      return grown;
    }
    const closure: DeptClosure = {
      id: randomUUID().slice(0, 12),
      project: order.project,
      ownerId: order.ownerId,
      dept: order.dept,
      members: [...new Set(order.members)],
      whole: order.whole,
      reason: order.reason,
      ...(order.by ? { by: order.by } : {}),
      requestedAt: now,
      graceUntil: now,
      attempts: 0,
    };
    const live = this.port.live(closure);
    if (live.length > 0) {
      closure.graceUntil = now + GRACE_MS;
      this.port.warn(closure, live);
    }
    this.store.putClosure(closure);
    void this.tick();
    return closure;
  }

  /** Finish what is due: the save time is up, the host service is online. */
  async tick(): Promise<void> {
    const now = this.port.now();
    this.store.dropClosures(now - KEEP_DONE_MS);
    const work: Array<Promise<void>> = [];
    for (const closure of this.open()) {
      if (this.running.has(closure.id)) continue;
      if (closure.graceUntil > now) continue;
      if (closure.nextTryAt !== undefined && closure.nextTryAt > now) continue;
      const pending = this.port.execute(closure);
      if (!pending) continue;
      this.running.add(closure.id);
      work.push(
        pending
          .catch((error: unknown) => ({ ok: false, text: String(error) }))
          .then((outcome) => this.settle(closure.id, outcome))
          .finally(() => this.running.delete(closure.id)),
      );
    }
    await Promise.all(work);
  }

  private async settle(id: string, outcome: CloseOutcome): Promise<void> {
    const closure = this.store.closures().find((c) => c.id === id);
    if (!closure) return;
    const now = this.port.now();
    if (outcome.ok) {
      closure.doneAt = now;
      delete closure.nextTryAt;
      this.store.putClosure(closure);
      await this.port.finish(closure, outcome);
      return;
    }
    closure.attempts += 1;
    closure.nextTryAt = now + RETRY_MS * Math.min(closure.attempts, 10);
    this.store.putClosure(closure);
    this.port.failed(closure, outcome);
  }
}

/** Card for a worktree the department left with work in it: a human decides. */
export interface WorktreeCard extends KeptWorktree {
  id: string;
  project: string;
  ownerId: string;
  dept: string;
  at: number;
  channelId?: string;
  messageId?: string;
}

/** Why we are closing, for the agents (in English). */
export const REASON_FOR_AGENTS: Record<CloseReason, string> = {
  goal_done: 'the owner finished the task',
  lead: 'the lead closed it',
  human: 'the owner closed it from the office',
  grant_over: 'the grant ran out and was not extended within 30 minutes',
  dead: 'all its sessions were down for over 15 minutes',
  orphan: 'it has no open task or active grant',
};

/** To a live member before closing: save your work and report. */
export function closingNotice(closure: DeptClosure, lead: string | undefined): string {
  const what = closure.whole
    ? `department ${closure.dept} is closing`
    : `you are being closed in department ${closure.dept}`;
  const to = lead ? `the lead (send_to_agent to="${lead}")` : 'your department';
  return `⏹ dis-hive: ${what} (${REASON_FOR_AGENTS[closure.reason]}). You have 2 minutes: commit your work to your branch now and send ${to} one short message — what is done, what is not, the branch name. Do not start anything new; then the session stops.`;
}

/** To the lead after closing: who was stopped, what happens to the worktrees. */
export function leadReport(closure: DeptClosure, report: CloseReport): string {
  const lines = [
    `🏁 Department ${closure.dept} is closed (${REASON_FOR_AGENTS[closure.reason]}). Stopped: ${report.stopped.join(', ') || 'nobody'}.`,
  ];
  if (report.removed.length > 0)
    lines.push(
      `Clean merged worktrees removed: ${report.removed
        .map(
          (w) =>
            `${w.path}${w.branch ? ` (branch ${w.branch} ${w.branchDeleted ? 'deleted' : 'kept'})` : ''}`,
        )
        .join(', ')}.`,
    );
  if (report.kept.length > 0)
    lines.push(
      `Left for the owner to decide (work inside): ${report.kept
        .map((w) => `${w.path}${w.branch ? ` (branch ${w.branch})` : ''}`)
        .join(', ')}.`,
    );
  if (report.skipped.length > 0)
    lines.push(`Not department sessions, left running: ${report.skipped.join(', ')}.`);
  return lines.join(' ');
}
