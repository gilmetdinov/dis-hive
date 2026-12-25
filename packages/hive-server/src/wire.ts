import { z } from 'zod';
import type { Language } from './i18n/index.js';

/**
 * MVP protocol "plugin ↔ Hub" (wire v1): one JSON object per WebSocket message.
 *
 * MVP simplification: the Bridge is not a separate device daemon but an MCP server inside each
 * session (Claude/Codex plugin) or the OpenRig adapter, which declares several agents. Fields are
 * named so they can later map onto the `protocol` envelope without loss.
 */

export const WIRE_VERSION = 1;

export const harnessSchema = z.enum(['claude', 'codex', 'openrig', 'other']);
export type Harness = z.infer<typeof harnessSchema>;

/** Agent name: visible in Discord and used for addressing (`@name`, `send_to_agent`). */
/** We don't bring up more staff than this in one department. */
export const MAX_TEAM = 6;

export const agentNameSchema = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'agent name: lowercase latin letters, digits, . _ -');

export const agentDeclSchema = z.object({
  name: agentNameSchema,
  harness: harnessSchema,
  /** Department for mention by the `<project>-dept-<role>` role. */
  role: z
    .string()
    .regex(/^[a-z0-9-]{2,24}$/)
    .optional(),
  cwd: z.string().max(300).optional(),
  /** Accept assignments not only from the owner but also from other project operators. */
  open: z.boolean().default(false),
  /**
   * "Hands" of an already existing agent of the same owner (plugin inside an OpenRig seat): tools
   * act on behalf of the agent, but delivery stays on its main connection (the rig adapter).
   */
  attach: z.boolean().default(false),
  /**
   * Permanent agent (department from the registry): stays in the office offline, with a restart
   * button.
   */
  persistent: z.boolean().default(false),
  /**
   * Session process tag (random on every plugin start). The Hub compares it with the one at the
   * question or permission: a different tag means the asking session is gone. Old clients omit it.
   */
  session: z.string().min(1).max(64).optional(),
});
export type AgentDecl = z.infer<typeof agentDeclSchema>;

/** Agent state for the office (and alerts): the same from the plugin and the rig adapter. */
export const agentStateSchema = z.enum([
  'working',
  'idle',
  'listening',
  'waiting',
  'compacting',
  'starting',
  'offline',
  'error',
]);

/** What the connection can do with the agent via Discord buttons. */
export type AgentState = z.infer<typeof agentStateSchema>;

export const controlSchema = z.enum(['peek', 'keys', 'restart']);
export type Control = z.infer<typeof controlSchema>;

/**
 * A phrase for a human, as a code: the Hub builds it in the server language (`i18n/codes.ts`). An
 * old Hub doesn't know the code and shows the plain text next to it, so it adds to `text` only.
 */
export const codedSchema = z.object({
  code: z.string().min(1).max(64),
  params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
});
export type CodedMessage = z.infer<typeof codedSchema>;

export const dialogSchema = z.object({
  question: z.string().max(1500),
  options: z
    .array(z.object({ key: z.string().min(1).max(2), label: z.string().min(1).max(80) }))
    .max(6),
});

export const agentStatusSchema = z.object({
  agent: agentNameSchema,
  state: agentStateSchema,
  activity: z.string().max(200).optional(),
  model: z.string().max(60).optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextPct: z.number().min(0).max(100).optional(),
  subagents: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  lastAt: z.string().max(40).optional(),
  /** What it's doing: code with parameters; `activity` is the English fallback text. */
  act: codedSchema.optional(),
  /** Why it waits/crashed, for the alert. */
  reason: z.string().max(300).optional(),
  /** Reason as a code (`dialog.*`, `rig.waiting`); `reason` is the English fallback text. */
  reasonCode: codedSchema.optional(),
  /**
   * Question in the terminal (Claude/Codex dialog): text and options, as buttons in "decisions".
   */
  dialog: dialogSchema.optional(),
  controls: z.array(controlSchema).default([]),
});
export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** Attached file: name and base64 content (up to 8 MB). */
const fileSchema = z.object({
  name: z.string().min(1).max(120),
  data: z.string().max(11_200_000),
});

export const controlActionSchema = z.enum([
  'peek',
  'enter',
  'escape',
  'restart',
  /** Press the key of an answer option (target: "1", "2"…). */
  'key',
  /** Host service: start a new session (target: JSON LaunchRequest). */
  'launch',
  /** Host service: stop a session (the agent stays in the list as switched off). */
  'shutdown',
  /** Host service: remove a switched-off session from the list. */
  'forget',
  /** Host service: change session effort (target: level). */
  'effort',
  'rig_up',
  'rig_down',
  'rig_restart',
  /** Host service: close a whole department or some staff (target: JSON CloseRequest). */
  'close_dept',
  /** Host service: delete a worktree by human decision (target: JSON WorktreeRemoval). */
  'worktree_remove',
]);
export type ControlAction = z.infer<typeof controlActionSchema>;

/** Claude Code effort levels (`--effort`); for Codex max → xhigh. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const effortSchema = z.enum(EFFORTS);
export type Effort = z.infer<typeof effortSchema>;

/** What to launch: harness and model, agent name, folder, first task. */
export const launchRequestSchema = z.object({
  name: agentNameSchema,
  harness: z.enum(['claude', 'codex']),
  model: z.string().max(40).optional(),
  effort: effortSchema.optional(),
  role: z.string().max(24).optional(),
  /** Department this session is hired into. */
  dept: agentNameSchema.optional(),
  cwd: z.string().max(500).optional(),
  task: z.string().max(8000).optional(),
  lead: z.boolean().default(false),
});
export type LaunchRequest = z.infer<typeof launchRequestSchema>;

/** Session held by the host service on the owner's computer. */
export const managedSessionSchema = z.object({
  name: agentNameSchema,
  harness: z.string().max(20),
  model: z.string().max(40).optional(),
  effort: z.string().max(10).optional(),
  /** Background tasks of the session (shells, subagents): the number from the screen footer. */
  background: z.number().int().min(0).max(99).optional(),
  /** Subagents running right now. */
  subagents: z
    .array(
      z.object({
        task: z.string().max(80),
        model: z.string().max(40).optional(),
        since: z.number().int().nonnegative(),
      }),
    )
    .max(50)
    .optional(),
  /** How many subagents the session has launched in total. */
  subagentsTotal: z.number().int().nonnegative().optional(),
  role: z.string().max(24).optional(),
  dept: agentNameSchema.optional(),
  /** Project lead: departments get closed, the lead never. */
  lead: z.boolean().optional(),
  /** When the session was put in the registry (ISO): reconciliation leaves a fresh one alone. */
  startedAt: z.string().max(40).optional(),
  /** Conversation cost per the Claude status line, USD (to estimate department spend). */
  costUsd: z.number().min(0).optional(),
  /** How many dollars make 1% of the week on this session's models. */
  usdPerPct: z.number().positive().optional(),
  running: z.boolean(),
  /** Question on the session screen before the agent has connected (folder trust etc.). */
  dialog: dialogSchema.optional(),
});
export type ManagedSessionInfo = z.infer<typeof managedSessionSchema>;

/** Subscription limit window: session (5 h), week, week per model. */
export const usageWindowSchema = z.object({
  kind: z.enum(['session', 'week', 'week_model']),
  /** For week_model: which model ("Fable"). */
  label: z.string().max(40).optional(),
  usedPct: z.number().min(0).max(1000),
  /** Unix time of the reset, seconds. */
  resetsAt: z.number().int().optional(),
});
export const usageAccountSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  plan: z.string().max(40).optional(),
  windows: z.array(usageWindowSchema).max(6),
  /** When the figures were taken (ISO). */
  at: z.string().max(40),
});
export type UsageAccount = z.infer<typeof usageAccountSchema>;

/** Host service (dis-hive host): what it can do and where it runs. */
export const hostInfoSchema = z.object({
  platform: z.string().max(20),
  canLaunch: z.boolean(),
  harnesses: z.array(z.enum(['claude', 'codex'])).max(2),
  cwd: z.string().max(500).optional(),
  why: z.string().max(300).optional(),
  /** Same as `why`, as a code (`host.why*`). */
  whyCode: codedSchema.optional(),
  /** What the host service can do beyond before (`close_dept`): old ones don't send them. */
  features: z.array(z.string().max(40)).max(20).optional(),
});
export type HostInfo = z.infer<typeof hostInfoSchema>;

/** The host service can close a department itself (sessions, registry, worktrees). */
export const FEATURE_CLOSE_DEPT = 'close_dept';

/**
 * Delivery acknowledgements. The Hub keeps a message, answer or verdict (and on disk) until the
 * client sends `got` with its id; after a drop and reconnect it resends the same id. The client
 * recognises a repeat by id and doesn't show it (`Receipts`): nothing is lost or doubled.
 */
export const FEATURE_RECEIPTS = 'receipts';

/** How many recent ids the client remembers to drop repeats. */
const RECEIPTS_SEEN = 2000;

/** Client side: what is already received (don't show a repeat) and what to acknowledge. */
export class Receipts {
  private readonly seen = new Set<string>();

  /** First time we see this message: `true` — show the agent; `false` — a repeat. */
  fresh(agent: string, id: string): boolean {
    const key = `${agent}/${id}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > RECEIPTS_SEEN) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

/** Id of a Hub message that needs an acknowledgement (`deliver`, `answer`, `verdict`). */
export function receiptId(msg: ServerMessage): { agent: string; id: string } | undefined {
  if (msg.t === 'deliver') return { agent: msg.agent, id: msg.msg.id };
  if ((msg.t === 'answer' || msg.t === 'verdict') && msg.id)
    return { agent: msg.agent, id: msg.id };
  return undefined;
}

/** Why the department is closing. */
export const closeReasonSchema = z.enum([
  'goal_done',
  'lead',
  'human',
  'grant_over',
  'dead',
  'orphan',
]);
export type CloseReason = z.infer<typeof closeReasonSchema>;

/** Close a department: `whole` — all its sessions (by department tag), else only `members`. */
export const closeRequestSchema = z.object({
  dept: agentNameSchema,
  members: z.array(agentNameSchema).max(50),
  whole: z.boolean(),
  reason: closeReasonSchema,
});
export type CloseRequest = z.infer<typeof closeRequestSchema>;

/** Worktree the department left with work in it: a human decides. */
export const keptWorktreeSchema = z.object({
  repo: z.string().max(500),
  path: z.string().max(500),
  branch: z.string().max(200).optional(),
  /** Modified tracked files. */
  changed: z.number().int().nonnegative(),
  /** Untracked files not in .gitignore. */
  untracked: z.number().int().nonnegative(),
  /** Commits not present in any other branch. */
  unmerged: z.number().int().nonnegative(),
  /** A process is still working there. */
  busy: z.boolean().default(false),
});
export type KeptWorktree = z.infer<typeof keptWorktreeSchema>;

/** Closing result from the host service. */
export const closeReportSchema = z.object({
  stopped: z.array(agentNameSchema).max(50),
  /** Not a department (lead, manual agent) or not in the registry: untouched. */
  skipped: z.array(agentNameSchema).max(50).default([]),
  removed: z
    .array(
      z.object({
        path: z.string().max(500),
        branch: z.string().max(200).optional(),
        /** Branch deleted (`git branch -d`); no: it remains (not merged into the current one). */
        branchDeleted: z.boolean().default(false),
      }),
    )
    .max(50)
    .default([]),
  kept: z.array(keptWorktreeSchema).max(50).default([]),
  errors: z.array(z.string().max(300)).max(20).default([]),
});
export type CloseReport = z.infer<typeof closeReportSchema>;

/** Delete a worktree by human decision: work in it will be lost. */
export const worktreeRemovalSchema = z.object({
  repo: z.string().max(500),
  path: z.string().max(500),
});
export type WorktreeRemoval = z.infer<typeof worktreeRemovalSchema>;

// ── plugin → Hub ─────────────────────────────────────────────────────────────

/**
 * Request id the Hub answers with `ack`: it returns it in `ack.id` (and `error.ackId`). The Hub
 * handles requests in parallel and acks arrive out of order: without an id the client matched them
 * by queue and, on parallel calls, handed a tool someone else's answer.
 * An old client sends no id: it still gets acks without id, in order.
 */
const ackIdSchema = z.string().min(1).max(64).optional();

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    v: z.literal(WIRE_VERSION),
    token: z.string().min(16).max(256),
    agents: z.array(agentDeclSchema).max(50),
    /** The connection is the session host service on the owner's computer (no own agents). */
    host: hostInfoSchema.optional(),
    /** What the client can do beyond v1 (`receipts`); an old Hub drops the field. */
    features: z.array(z.string().max(40)).max(20).optional(),
  }),
  z.object({
    t: z.literal('post'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    text: z.string().max(8000),
    /** Discord message id we reply to (otherwise, the agent's last thread). */
    replyTo: z.string().optional(),
    /** Publish in the project's main channel, not a thread. */
    channel: z.enum(['work', 'decisions', 'artifacts']).optional(),
    /** Service phrase as a code (rig adapter): `text` is the English fallback. */
    notice: codedSchema.optional(),
    /**
     * Note at the end of the text as a code (rig adapter: "turn interrupted"); old Hub won't show
     * it.
     */
    tail: codedSchema.optional(),
    files: z.array(fileSchema).max(5).optional(),
  }),
  z.object({
    t: z.literal('ask'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    askId: z.string().min(1).max(64),
    question: z.string().min(1).max(1500),
    options: z.array(z.string().min(1).max(80)).min(1).max(5),
  }),
  z.object({
    t: z.literal('send'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    to: agentNameSchema,
    text: z.string().min(1).max(8000),
  }),
  /** An FYI note to any owner's agent: information, not a task. */
  z.object({
    t: z.literal('note'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    to: agentNameSchema,
    text: z.string().min(1).max(8000),
  }),
  /**
   * History of a project channel or thread: work|decisions|artifacts, thread id or Discord link.
   */
  z.object({
    t: z.literal('history'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    where: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  z.object({ t: z.literal('threads'), reqId: z.string().min(1).max(64), agent: agentNameSchema }),
  /** Cleanup: archive project threads (reversible — a thread revives if written to). */
  z.object({
    t: z.literal('archive'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    threadIds: z
      .array(z.string().regex(/^\d{5,25}$/))
      .min(1)
      .max(50),
    reason: z.string().max(200).default(''),
  }),
  /** Permission request from a session (Claude channel): ✅/🛑 card to the owner in decisions. */
  z.object({
    t: z.literal('permission'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    requestId: z.string().min(1).max(64),
    tool: z.string().min(1).max(100),
    description: z.string().max(1000).default(''),
    preview: z.string().max(1500).default(''),
  }),
  /** Document: full text and attachments go to the "documents" channel, chat gets a link line. */
  z.object({
    t: z.literal('doc'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    title: z.string().min(1).max(100),
    summary: z.string().min(1).max(400),
    markdown: z.string().max(200_000).default(''),
    files: z.array(fileSchema).max(5).optional(),
  }),
  /** Review: a card to the owner in "decisions": accept / rework / reject. */
  z.object({
    t: z.literal('review'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    summary: z.string().min(1).max(600),
    links: z.array(z.string().max(300)).max(5).default([]),
    files: z.array(fileSchema).max(5).optional(),
  }),
  /** The lead proposes a super-grant: a goal assembled from talk with the owner, and its budget. */
  z.object({
    t: z.literal('goal'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    title: z.string().min(1).max(100),
    summary: z.string().min(1).max(1500),
    plan: z.string().max(1500).default(''),
    budgetPct: z.number().min(1).max(100),
    links: z.array(z.string().max(300)).max(5).default([]),
  }),
  /** The lead's request for a department grant from the goal budget (new department or top-up). */
  z.object({
    t: z.literal('grant'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    name: agentNameSchema,
    pct: z.number().min(0.5).max(100),
    reason: z.string().min(1).max(600),
    brief: z.string().max(4000).default(''),
    /** How many staff (sessions) in the department. */
    sessions: z.number().int().min(1).max(MAX_TEAM).optional(),
    /** Who starts with what: one line per staff member. */
    parts: z.array(z.string().max(600)).max(MAX_TEAM).optional(),
    role: z.string().max(24).optional(),
    model: z.string().max(40).optional(),
    effort: effortSchema.optional(),
  }),
  /** Status of the connection's agents (sent on change and every ~30 s). */
  z.object({
    t: z.literal('status'),
    agents: z.array(agentStatusSchema).max(50),
    /** The connection is a rig adapter: rig name and state (for up/down/restart buttons). */
    rig: z
      .object({ name: z.string().max(60), running: z.number().int(), total: z.number().int() })
      .optional(),
  }),
  /** Answer to a `control` from Discord. */
  z.object({
    t: z.literal('control_result'),
    reqId: z.string().min(1).max(64),
    ok: z.boolean(),
    text: z.string().max(6000).default(''),
    /** Result as a code: the Hub says it in the server language; `text` is the English fallback. */
    result: codedSchema.optional(),
    /**
     * Note above the text (above the agent screen: "no screen, here are the steps from the log").
     */
    note: codedSchema.optional(),
    /** `close_dept` result: an old Hub doesn't know the field and drops it. */
    closed: closeReportSchema.optional(),
  }),
  /** The lead closes a department or staff member: the Hub does it via the owner's host service. */
  z.object({
    t: z.literal('retire'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    name: agentNameSchema,
  }),
  /** Host service: subscription limits of the computer's owner (Claude, Codex). */
  z.object({ t: z.literal('usage'), accounts: z.array(usageAccountSchema).max(4) }),
  /** Host service: the sessions it holds (on and off). */
  z.object({
    t: z.literal('sessions'),
    sessions: z.array(managedSessionSchema).max(50),
    /** How many dollars make 1% of the owner's Claude weekly limit (for goal budgets). */
    usdPerPct: z.number().positive().optional(),
  }),
  z.object({ t: z.literal('list'), reqId: z.string().min(1).max(64) }),
  z.object({ t: z.literal('ping') }),
  /**
   * Acknowledgement: messages (`deliver`), answers (`answer`) and verdicts (`verdict`) with these
   * ids are received. Sent only by a client the Hub told `receipts` in `welcome`.
   */
  z.object({
    t: z.literal('got'),
    agent: agentNameSchema,
    ids: z.array(z.string().min(1).max(100)).min(1).max(100),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ── Hub → plugin ─────────────────────────────────────────────────────────────

export interface DeliveredMessage {
  /** Discord message id (for `replyTo`) or bus message id. */
  id: string;
  /**
   * human — a person; agent — a task from the same owner's agent; note — FYI from another's agent.
   */
  kind: 'human' | 'agent' | 'note';
  /** Author's display name: Discord nickname or agent name. */
  author: string;
  authorId: string;
  /**
   * A message from an agent: who it is in the project — `lead` or its department (for the header).
   */
  authorRole?: string;
  text: string;
  channel: string;
  threadId?: string;
  /** Discord message attachments: the connection downloads them and gives the agent the path. */
  attachments?: Array<{ name: string; url: string; size: number; contentType?: string }>;
}

export interface AgentListing {
  name: string;
  owner: string;
  harness: Harness;
  role?: string;
  online: boolean;
  /** Agent's department (by grant or the host service record). */
  dept?: string;
  /** Project lead. */
  lead?: boolean;
  /** State per the last status: working, idle, listening, waiting… */
  state?: AgentState;
  /** What it's doing now (per the last status). */
  activity?: string;
}

export interface HistoryMessage {
  id: string;
  at: string;
  /** A person's nickname or an agent webhook signature ("name · owner"). */
  author: string;
  kind: 'human' | 'agent' | 'bot';
  text: string;
}

export interface ThreadListing {
  id: string;
  name: string;
  /** Last activity (ISO), if known. */
  lastActive?: string;
  parent: string;
  messages: number;
  archived: boolean;
}

export type ServerMessage =
  | {
      t: 'welcome';
      v: typeof WIRE_VERSION;
      project: string;
      user: { id: string; name: string };
      agents: string[];
      /** Server language: we write to people in Discord, documents and voice in it. */
      lang?: Language;
      /**
       * What the Hub can do beyond v1 (`receipts`): the client enables it only on seeing it here.
       */
      features?: string[];
    }
  /** The server language was changed. */
  | { t: 'lang'; lang: Language }
  | { t: 'deliver'; agent: string; msg: DeliveredMessage }
  /** `id`: for the acknowledgement and repeat protection (absent with an old Hub). */
  | { t: 'answer'; agent: string; askId: string; answer: string; author: string; id?: string }
  | { t: 'list'; reqId: string; agents: AgentListing[] }
  | { t: 'stop'; agent: string; scope: 'project' | 'session'; by: string }
  | {
      t: 'history';
      reqId: string;
      ok: boolean;
      error?: string;
      where?: string;
      messages: HistoryMessage[];
    }
  | { t: 'threads'; reqId: string; threads: ThreadListing[] }
  | {
      t: 'archived';
      reqId: string;
      archived: string[];
      failed: Array<{ id: string; error: string }>;
    }
  | {
      t: 'verdict';
      agent: string;
      requestId: string;
      behavior: 'allow' | 'deny';
      by: string;
      /** `id`: for the acknowledgement and repeat protection (absent with an old Hub). */
      id?: string;
    }
  | {
      t: 'ack';
      of: 'post' | 'ask' | 'send' | 'note' | 'permission' | 'review' | 'grant' | 'goal';
      ok: boolean;
      error?: string;
      /** `ackId` of the request; absent: the request came without one (old client). */
      id?: string;
    }
  /** Answer to a request with reqId (document): a link or an error. */
  | { t: 'reply'; reqId: string; ok: boolean; text?: string; error?: string }
  | {
      t: 'control';
      reqId: string;
      agent: string;
      action: ControlAction;
      by: string;
      /** For restart: the department to bring up again (if it isn't online itself). */
      target?: string;
    }
  | { t: 'pong' }
  /** Request failure: `ackId`/`reqId` — which one (the client returns the error to that call). */
  | { t: 'error'; message: string; fatal?: boolean; ackId?: string; reqId?: string };

/** Whose request: `ackId` or `reqId` from the client message (even one that failed validation). */
export function correlation(data: unknown): { ackId?: string; reqId?: string } {
  if (typeof data !== 'object' || data === null) return {};
  const out: { ackId?: string; reqId?: string } = {};
  for (const key of ['ackId', 'reqId'] as const) {
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 64) out[key] = value;
  }
  return out;
}

export function parseClientMessage(
  raw: string,
): ClientMessage | { error: string; ackId?: string; reqId?: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'not JSON' };
  }
  const parsed = clientMessageSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.');
    return {
      error: `invalid message${field ? ` (${field})` : ''}: ${issue?.message ?? 'unknown shape'}`,
      ...correlation(data),
    };
  }
  return parsed.data;
}
