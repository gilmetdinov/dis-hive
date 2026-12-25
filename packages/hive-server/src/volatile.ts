/**
 * The Hub's operational state and its persistence across restarts: links of messages to agents and
 * threads, cards of questions, permissions, review and goal proposals, document versions, closed
 * cards (why), and from agent entries (`AgentEntry`): mail (`outbox`), a remark awaiting an answer
 * (`pending`), review (`review`, `docs`), the "waiting for an answer" card (`alert`), plus host
 * service sessions' question cards (`hostAlerts`). Message rate limit (`posts`) and caches aren't.
 *
 * Where it lives. A separate file next to `hub.json` (`hub.runtime.json`), not a field in it:
 * - two processes write `hub.json` (Hub and CLI), each change under an inter-process lock with a
 *   reread of the file; only the Hub writes operational state, and often (every queued message,
 *   every human answer) — no need to push it through the lock and others' rereads;
 * - it is many times bigger (up to thousands of message links) and holds messages (queued text):
 *   it has lifetimes and limits, `hub.json` has none; keeping tokens and messages in one file is
 *   worse for permissions and backups too;
 * - a damaged `hub.json` stops the Hub (it holds tokens and projects), while damaged operational
 *   state can be set aside and started empty — different policies, different files.
 *
 * When it's written. Message and thread links change often, so their writes are batched in time
 * (`saveSoon`, every couple of seconds). Agent mail, questions, permissions and human decisions are
 * written at once (`saveNow`, synchronous, before answering Discord and acknowledging the agent).
 * A clean stop (`Hub.stop()` → `stopSaving`) flushes all. Atomic file write, mode 0600.
 *
 * How long it's kept. Each map has a lifetime and a max entry count (constants below): message
 * links without text 30 days, cards and closed cards 14 days, queued messages 7 days and at most
 * 100 per agent. Delivered and answered ones are removed at once.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { Outbox, type Mail, type Outgoing } from './delivery.js';
import type { AgentEntry, AgentRef, Project } from './hub-types.js';
import type {
  AskRef,
  ClosedCard,
  GoalProposal,
  HubCtx,
  PermissionRef,
  ReviewRef,
  Volatile,
} from './hub-ctx.js';
import { agentDeclSchema } from './wire.js';
import { keepCorruptCopy, writeAtomic } from './state-file.js';

const DAY = 24 * 60 * 60_000;
/** Links of messages and threads: ids and names only, no text. */
const LINK_TTL = 30 * DAY;
const LINK_MAX = 5000;
/** Cards awaiting a human decision: questions, permissions, review, goal proposals. */
export const CARD_TTL_DAYS = 14;
const CARD_TTL = CARD_TTL_DAYS * DAY;
const CARD_MAX = 500;
/** Closed cards: the reason, for whoever clicks later. */
const CLOSED_MAX = 2000;
/** Queued messages (they hold message text): no longer than a week. */
const MAIL_TTL = 7 * DAY;
/** Deferred write of links. */
const SAVE_DELAY_MS = 2_000;

/** Map with a max entry count and lifetime: old entries are evicted and expire. */
export class TimedMap<V> {
  private readonly map = new Map<string, { value: V; at: number }>();

  constructor(
    readonly max: number,
    readonly ttlMs: number,
  ) {}

  get size(): number {
    return this.map.size;
  }

  set(key: string, value: V, at = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { value, at });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get(key: string, now = Date.now()): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (now - entry.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  /** Live entries: key, value, when written. */
  entries(now = Date.now()): Array<[string, V, number]> {
    const out: Array<[string, V, number]> = [];
    for (const [key, entry] of this.map)
      if (now - entry.at <= this.ttlMs) out.push([key, entry.value, entry.at]);
    return out;
  }

  /** Remove expired ones. */
  prune(now = Date.now()): void {
    for (const [key, entry] of this.map) if (now - entry.at > this.ttlMs) this.map.delete(key);
  }
}

/** Operational state file next to the Hub file: `hub.json` → `hub.runtime.json`. */
export function runtimeFile(stateFile: string): string {
  return `${stateFile.replace(/\.json$/, '')}.runtime.json`;
}

/** Empty state in memory; `file` is where to save it. */
export function createVolatile(file: string): Volatile {
  return {
    messageAgent: new TimedMap<AgentRef>(LINK_MAX, LINK_TTL),
    threadAgent: new TimedMap<AgentRef>(LINK_MAX, LINK_TTL),
    messageThread: new TimedMap<string>(LINK_MAX, LINK_TTL),
    reviews: new TimedMap<ReviewRef>(CARD_MAX, CARD_TTL),
    docVersions: new TimedMap<string>(LINK_MAX, LINK_TTL),
    goalProposals: new TimedMap<GoalProposal>(CARD_MAX, CARD_TTL),
    asks: new TimedMap<AskRef>(CARD_MAX, CARD_TTL),
    permissions: new TimedMap<PermissionRef>(CARD_MAX, CARD_TTL),
    closed: new TimedMap<ClosedCard>(CLOSED_MAX, CARD_TTL),
    saver: { file, stopped: false },
  };
}

// ── state access ────────────────────────────────────────────────────────────

export function rememberMessageAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.messageAgent.set(id, ref);
  saveSoon(ctx);
}
export function messageAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.messageAgent.get(id);
}
export function rememberThreadAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.threadAgent.set(id, ref);
  saveSoon(ctx);
}
export function threadAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.threadAgent.get(id);
}
export function isThreadAgent(ctx: HubCtx, id: string): boolean {
  return ctx.mem.threadAgent.has(id);
}
export function rememberMessageThread(ctx: HubCtx, messageId: string, threadId: string): void {
  ctx.mem.messageThread.set(messageId, threadId);
  saveSoon(ctx);
}
export function messageThreadOf(ctx: HubCtx, messageId: string): string | undefined {
  return ctx.mem.messageThread.get(messageId);
}
export function rememberReview(ctx: HubCtx, key: string, review: ReviewRef): void {
  ctx.mem.reviews.set(key, review);
  saveNow(ctx);
}
export function reviewOf(ctx: HubCtx, key: string): ReviewRef | undefined {
  return ctx.mem.reviews.get(key);
}
export function forgetReview(ctx: HubCtx, key: string): void {
  ctx.mem.reviews.delete(key);
  saveNow(ctx);
}
export function rememberDocVersion(ctx: HubCtx, versionKey: string, messageId: string): void {
  ctx.mem.docVersions.set(versionKey, messageId);
  saveSoon(ctx);
}
export function docVersionOf(ctx: HubCtx, versionKey: string): string | undefined {
  return ctx.mem.docVersions.get(versionKey);
}
export function rememberProposal(ctx: HubCtx, key: string, proposal: GoalProposal): void {
  ctx.mem.goalProposals.set(key, proposal);
  saveNow(ctx);
}
export function proposalOf(ctx: HubCtx, key: string): GoalProposal | undefined {
  return ctx.mem.goalProposals.get(key);
}
export function forgetProposal(ctx: HubCtx, key: string): void {
  ctx.mem.goalProposals.delete(key);
  saveNow(ctx);
}
export function rememberAsk(ctx: HubCtx, key: string, ask: AskRef): void {
  ctx.mem.asks.set(key, ask);
  saveNow(ctx);
}
export function askOf(ctx: HubCtx, key: string): AskRef | undefined {
  return ctx.mem.asks.get(key);
}
export function openAsks(ctx: HubCtx): Array<[string, AskRef]> {
  return ctx.mem.asks.entries().map(([key, ref]) => [key, ref]);
}
export function forgetAsk(ctx: HubCtx, key: string): void {
  ctx.mem.asks.delete(key);
  saveNow(ctx);
}
export function rememberPermission(ctx: HubCtx, key: string, request: PermissionRef): void {
  ctx.mem.permissions.set(key, request);
  saveNow(ctx);
}
export function permissionOf(ctx: HubCtx, key: string): PermissionRef | undefined {
  return ctx.mem.permissions.get(key);
}
export function openPermissions(ctx: HubCtx): Array<[string, PermissionRef]> {
  return ctx.mem.permissions.entries().map(([key, ref]) => [key, ref]);
}
export function forgetPermission(ctx: HubCtx, key: string): void {
  ctx.mem.permissions.delete(key);
  saveNow(ctx);
}
/** A card was closed: remember why (someone clicks later and we explain). */
export function rememberClosed(ctx: HubCtx, key: string, closed: ClosedCard): void {
  ctx.mem.closed.set(key, closed);
  saveNow(ctx);
}
export function closedOf(ctx: HubCtx, key: string): ClosedCard | undefined {
  return ctx.mem.closed.get(key);
}

/**
 * Agent state that survives a restart changed: a remark awaiting an answer, review, the "waiting
 * for an answer" card, the set of agents. `now`: a human decision or card — to disk at once.
 */
export function agentChanged(ctx: HubCtx, now = false): void {
  if (now) saveNow(ctx);
  else saveSoon(ctx);
}

/** Agent mailbox: every change goes to disk at once, discards go to the log. */
export function newOutbox(
  ctx: HubCtx,
  project: string,
  agent: string,
  items: Outgoing[] = [],
): Outbox {
  return new Outbox(
    {
      changed: () => saveNow(ctx),
      dropped: (item, why) =>
        ctx.log('mail_dropped', { project, agent, id: item.id, kind: item.msg.t, why }),
    },
    items,
  );
}

// ── writing to disk ─────────────────────────────────────────────────────────

const RUNTIME_VERSION = 1;

type SavedAlert = NonNullable<AgentEntry['alert']>;

interface SavedAgent {
  project: string;
  name: string;
  harness: AgentEntry['harness'];
  role?: string;
  cwd?: string;
  open: boolean;
  attach: boolean;
  persistent: boolean;
  session?: string;
  ownerId: string;
  ownerName: string;
  outbox: Outgoing[];
  pending?: NonNullable<AgentEntry['pending']>;
  review?: string;
  docs?: string[];
  alert?: SavedAlert;
}

type MapName = Exclude<keyof Volatile, 'saver'>;
const MAP_NAMES: MapName[] = [
  'messageAgent',
  'threadAgent',
  'messageThread',
  'reviews',
  'docVersions',
  'goalProposals',
  'asks',
  'permissions',
  'closed',
];

function snapshot(ctx: HubCtx, now: number): string {
  const agents: SavedAgent[] = [];
  for (const project of ctx.projects.values())
    for (const agent of project.agents.values()) {
      agent.outbox.expire(now - MAIL_TTL);
      agents.push({
        project: project.id,
        name: agent.name,
        harness: agent.harness,
        ...(agent.role ? { role: agent.role } : {}),
        ...(agent.cwd ? { cwd: agent.cwd } : {}),
        open: agent.open,
        attach: agent.attach,
        persistent: agent.persistent,
        ...(agent.session ? { session: agent.session } : {}),
        ownerId: agent.ownerId,
        ownerName: agent.ownerName,
        outbox: agent.outbox.items,
        ...(agent.pending ? { pending: agent.pending } : {}),
        ...(agent.review ? { review: agent.review } : {}),
        ...(agent.docs?.length ? { docs: agent.docs } : {}),
        ...(agent.alert
          ? {
              alert: {
                id: agent.alert.id,
                kind: agent.alert.kind,
                key: agent.alert.key,
                ...(agent.alert.goneAt !== undefined ? { goneAt: agent.alert.goneAt } : {}),
                ...(agent.alert.done ? { done: true } : {}),
              },
            }
          : {}),
      });
    }
  const maps: Record<string, unknown[]> = {};
  for (const name of MAP_NAMES) {
    ctx.mem[name].prune(now);
    maps[name] = ctx.mem[name].entries(now);
  }
  const hostAlerts = [...ctx.hostAlerts].map(([key, alert]) => [
    key,
    {
      id: alert.id,
      key: alert.key,
      ...(alert.goneAt !== undefined ? { goneAt: alert.goneAt } : {}),
      ...(alert.done ? { done: true } : {}),
    },
  ]);
  return `${JSON.stringify({ v: RUNTIME_VERSION, agents, maps, hostAlerts })}\n`;
}

/** Write now (synchronous): mail, questions, human decisions. */
export function saveNow(ctx: HubCtx): void {
  const saver = ctx.mem.saver;
  if (saver.stopped) return;
  clearTimeout(saver.timer);
  delete saver.timer;
  try {
    const text = snapshot(ctx, Date.now());
    if (text === saver.written) return;
    writeAtomic(saver.file, text);
    saver.written = text;
  } catch (error) {
    ctx.log('runtime_save_error', { file: saver.file, error: String(error) });
  }
}

/** Write soon: frequent changes (message links) are merged into one write. */
export function saveSoon(ctx: HubCtx): void {
  const saver = ctx.mem.saver;
  if (saver.stopped || saver.timer) return;
  saver.timer = setTimeout(() => {
    delete saver.timer;
    saveNow(ctx);
  }, SAVE_DELAY_MS);
  saver.timer.unref();
}

/**
 * Stop writing. `flush`: first put everything on disk (clean stop); without it, as if the
 * process crashed: only what was already written stays on disk.
 */
export function stopSaving(ctx: HubCtx, flush: boolean): void {
  if (flush) saveNow(ctx);
  clearTimeout(ctx.mem.saver.timer);
  delete ctx.mem.saver.timer;
  ctx.mem.saver.stopped = true;
}

// ── reading after a restart ─────────────────────────────────────────────────

const refShape = {
  project: z.string(),
  agent: z.string(),
  owner: z.string().optional(),
};
const placeShape = {
  channelId: z.string().optional(),
  messageId: z.string().optional(),
  session: z.string().optional(),
};
const MAP_SCHEMAS: Record<MapName, z.ZodType> = {
  messageAgent: z.object(refShape),
  threadAgent: z.object(refShape),
  messageThread: z.string(),
  reviews: z.object({ ...refShape, docs: z.array(z.string()).optional() }),
  docVersions: z.string(),
  goalProposals: z.object({
    ...refShape,
    title: z.string(),
    summary: z.string(),
    budgetPct: z.number(),
  }),
  asks: z.object({
    ...refShape,
    ...placeShape,
    options: z.array(z.string()),
    askId: z.string(),
    question: z.string().optional(),
  }),
  permissions: z.object({
    ...refShape,
    ...placeShape,
    requestId: z.string(),
    tool: z.string(),
    fingerprint: z.string().optional(),
  }),
  closed: z.object({
    why: z.enum(['answered', 'superseded', 'gone', 'owner']),
    agent: z.string(),
    by: z.string().optional(),
    link: z.string().optional(),
  }),
};

const mailSchema = z.union([
  z.object({
    t: z.literal('deliver'),
    agent: z.string(),
    msg: z
      .object({
        id: z.string(),
        kind: z.enum(['human', 'agent', 'note']),
        author: z.string(),
        authorId: z.string(),
        text: z.string(),
        channel: z.string(),
      })
      .passthrough(),
  }),
  z.object({
    t: z.literal('answer'),
    agent: z.string(),
    askId: z.string(),
    answer: z.string(),
    author: z.string(),
    id: z.string(),
  }),
  z.object({
    t: z.literal('verdict'),
    agent: z.string(),
    requestId: z.string(),
    behavior: z.enum(['allow', 'deny']),
    by: z.string(),
    id: z.string(),
  }),
]);

const alertSchema = z.object({
  id: z.string(),
  kind: z.enum(['waiting', 'error']),
  key: z.string(),
  goneAt: z.number().optional(),
  done: z.boolean().optional(),
});

const savedAgentSchema = z.object({
  project: z.string(),
  name: agentDeclSchema.shape.name,
  harness: agentDeclSchema.shape.harness,
  role: z.string().optional(),
  cwd: z.string().optional(),
  open: z.boolean(),
  attach: z.boolean(),
  persistent: z.boolean(),
  session: z.string().optional(),
  ownerId: z.string(),
  ownerName: z.string(),
  outbox: z.array(z.object({ id: z.string(), at: z.number(), msg: mailSchema })),
  pending: z.object({ threadId: z.string(), at: z.number(), voice: z.boolean() }).optional(),
  review: z.string().optional(),
  docs: z.array(z.string()).optional(),
  alert: alertSchema.optional(),
});

const runtimeSchema = z.object({
  v: z.literal(RUNTIME_VERSION),
  agents: z.array(z.unknown()),
  maps: z.record(z.string(), z.array(z.unknown())),
  hostAlerts: z.array(z.unknown()),
});

const hostAlertSchema = z.tuple([
  z.string(),
  z.object({
    id: z.string(),
    key: z.string(),
    goneAt: z.number().optional(),
    done: z.boolean().optional(),
  }),
]);

/** Read the file. Missing: empty; damaged: copy aside, log loudly, continue with empty. */
function readRuntime(ctx: HubCtx): z.infer<typeof runtimeSchema> | undefined {
  const file = ctx.mem.saver.file;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let problem: string;
  try {
    const parsed = runtimeSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    problem = parsed.error.issues[0]?.message ?? 'invalid';
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const copy = keepCorruptCopy(file);
  ctx.log('runtime_state_corrupt', { file, copy, error: problem });
  console.error(ctx.t.state.runtimeCorrupt(file, copy));
  return undefined;
}

/**
 * Restore state after a restart. Agents return to projects switched off (they connect and get
 * their mail); agents of projects that no longer exist are dropped. Broken entries are skipped one
 * by one (with a log line) instead of failing everything.
 * Returns restored agents by project: like any disconnected ones, they need
 * `forgetLater`.
 */
export function restoreVolatile(ctx: HubCtx): Map<Project, string[]> {
  const restored = new Map<Project, string[]>();
  const data = readRuntime(ctx);
  if (!data) return restored;
  ctx.mem.saver.written = undefined;
  let skipped = 0;
  for (const raw of data.agents) {
    const parsed = savedAgentSchema.safeParse(raw);
    const project = parsed.success ? ctx.projects.get(parsed.data.project) : undefined;
    if (!parsed.success || !project) {
      skipped += 1;
      continue;
    }
    const saved = parsed.data;
    if (project.agents.has(saved.name)) continue;
    const entry: AgentEntry = {
      name: saved.name,
      harness: saved.harness,
      ...(saved.role ? { role: saved.role } : {}),
      ...(saved.cwd ? { cwd: saved.cwd } : {}),
      open: saved.open,
      attach: saved.attach,
      persistent: saved.persistent,
      ...(saved.session ? { session: saved.session } : {}),
      project: project.id,
      ownerId: saved.ownerId,
      ownerName: saved.ownerName,
      outbox: newOutbox(
        ctx,
        project.id,
        saved.name,
        saved.outbox.map((item) => ({ ...item, msg: item.msg as Mail })),
      ),
      ...(saved.pending ? { pending: saved.pending } : {}),
      ...(saved.review ? { review: saved.review } : {}),
      ...(saved.docs ? { docs: saved.docs } : {}),
      ...(saved.alert ? { alert: saved.alert } : {}),
    };
    project.agents.set(saved.name, entry);
    restored.set(project, [...(restored.get(project) ?? []), saved.name]);
  }
  for (const name of MAP_NAMES) {
    const schema = MAP_SCHEMAS[name];
    const map = ctx.mem[name] as TimedMap<unknown>;
    for (const raw of data.maps[name] ?? []) {
      const entry = z.tuple([z.string(), schema, z.number()]).safeParse(raw);
      if (entry.success) map.set(entry.data[0], entry.data[1], entry.data[2]);
      else skipped += 1;
    }
    map.prune();
  }
  for (const raw of data.hostAlerts) {
    const entry = hostAlertSchema.safeParse(raw);
    if (!entry.success) {
      skipped += 1;
      continue;
    }
    const [key, alert] = entry.data;
    if (ctx.projects.has(key.split('/')[0] ?? ''))
      ctx.hostAlerts.set(key, {
        id: alert.id,
        key: alert.key,
        ...(alert.goneAt !== undefined ? { goneAt: alert.goneAt } : {}),
        ...(alert.done ? { done: true } : {}),
      });
  }
  ctx.log('runtime_restored', {
    agents: [...restored.values()].reduce((n, names) => n + names.length, 0),
    mail: [...ctx.projects.values()].reduce(
      (n, p) => n + [...p.agents.values()].reduce((m, a) => m + a.outbox.length, 0),
      0,
    ),
    asks: ctx.mem.asks.size,
    permissions: ctx.mem.permissions.size,
    ...(skipped > 0 ? { skipped } : {}),
  });
  return restored;
}
