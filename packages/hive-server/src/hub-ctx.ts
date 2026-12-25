/** Shared Hub context (`HubCtx`) and shapes of state owned by individual modules. */
import type { Client, Guild, Message, TextChannel, Webhook } from 'discord.js';
import type { WebSocket } from 'ws';
import type { DeptDesk } from './dept-desk.js';
import type { AgentRef, Connection, ControlResult, HubOptions, Project } from './hub-types.js';
import type { Language, Messages } from './i18n/index.js';
import type { PersonUsage } from './limits.js';
import type { ChannelRenamer } from './rename.js';
import type { Store } from './store.js';
import type { TrafficMeter } from './traffic.js';
import type { VoiceRoom } from './voice.js';
import type { TimedMap } from './volatile.js';

/** Review card: whose submission and which documents belong to it. */
export type ReviewRef = AgentRef & { docs?: string[] };
/** A super-grant proposal from the lead. */
export type GoalProposal = AgentRef & { title: string; summary: string; budgetPct: number };
/** Where the card is in Discord, to fix it later (asked again, session ended). */
interface CardPlace {
  channelId?: string;
  messageId?: string;
  /** Process mark of the asking session (`AgentDecl.session`). */
  session?: string;
}
/** An agent's question to a human with choice buttons. `question` is its fingerprint, not text. */
export type AskRef = AgentRef & CardPlace & { options: string[]; askId: string; question?: string };
/** A permission request to a human. `fingerprint` identifies the request (tool, description). */
export type PermissionRef = AgentRef &
  CardPlace & { requestId: string; tool: string; fingerprint?: string };
/** A closed card: why, so a later presser is told the reason rather than just "closed". */
export interface ClosedCard {
  why: 'answered' | 'superseded' | 'gone' | 'owner';
  agent: string;
  /** Who answered (`answered`). */
  by?: string;
  /** Link to the new card (`superseded`). */
  link?: string;
}

/**
 * Operational Hub state: links of messages to agents and threads, cards with questions,
 * permissions, reviews and task proposals. Owned by `volatile.ts`: other modules go through its
 * functions, and it also saves this (with mail and agent cards) to disk and restores it
 * after a restart.
 */
export interface Volatile {
  /** Webhook message → agent (a human's reply to it goes to that agent). */
  messageAgent: TimedMap<AgentRef>;
  /** Thread → the agent it is assigned to. */
  threadAgent: TimedMap<AgentRef>;
  /** Human message delivered to an agent → thread where it should be answered. */
  messageThread: TimedMap<string>;
  /** Review cards: key → agent. */
  reviews: TimedMap<ReviewRef>;
  /** Latest document version: project/agent/title → message id (the old one gets 🗄). */
  docVersions: TimedMap<string>;
  /** Super-grant proposals from the lead: key → task awaiting approval. */
  goalProposals: TimedMap<GoalProposal>;
  asks: TimedMap<AskRef>;
  permissions: TimedMap<PermissionRef>;
  /** Closed cards (questions, permissions, reviews, proposals): key → why. */
  closed: TimedMap<ClosedCard>;
  /** Disk writing: file, deferred write, last written. */
  saver: {
    file: string;
    timer?: NodeJS.Timeout;
    /** Last written text: unchanged means the file is not rewritten. */
    written?: string;
    /** Hub stopped (or crashed in a test): write no more, a new Hub may already read the file. */
    stopped: boolean;
  };
}

/** "limits" channel: subscription limits panel (owner: `limits-panel.ts`). */
interface LimitsState {
  channel?: TextChannel;
  message?: Message;
  key?: string;
  timer?: NodeJS.Timeout;
  /** Latest figures per person (from their host services). */
  byUser: Map<string, PersonUsage>;
}

/**
 * Voice conversation (owner: `voice-session.ts`). One bot has one voice connection per server:
 * the project whose channel was entered first holds the voice.
 */
export interface VoiceState {
  current?: { project: Project; room: VoiceRoom; threadId?: string };
  /** Missing TTS model: what people were already told in this conversation (language). */
  noticed?: Language;
  ttsSeen?: { at: number; languages: Set<string> | undefined };
}

/** Question card of a session not yet connected (owner: `alerts.ts`). */
export interface HostAlert {
  id: string;
  key: string;
  goneAt?: number;
  done?: boolean;
  timer?: NodeJS.Timeout;
}

/**
 * Shared context: state and Discord client that modules receive explicitly as the first argument.
 * Each part of state belongs to one module (comment on the field), others work with it through
 * its functions; common ones (`options`, `client`, `store`, `projects`, `connections`, `guild`,
 * `journal`, `lang`, `t`) are read directly.
 */
export interface HubCtx {
  readonly options: HubOptions;
  readonly client: Client;
  readonly store: Store;
  readonly log: NonNullable<HubOptions['log']>;
  readonly projects: Map<string, Project>;
  readonly connections: Map<WebSocket, Connection>;
  /** Bot messages in Discord per minute: board, cards, limits, other (`hub.ts`). */
  readonly traffic: TrafficMeter;
  /** Language renaming: a Discord rate refusal errors, retried by timer (`guild-setup.ts`). */
  readonly renamer: ChannelRenamer;
  /** Departments: closings, sweep, worktrees (`dept-desk.ts`, `departments.ts`). */
  readonly desk: DeptDesk;
  /** In-memory state (`volatile.ts`). */
  readonly mem: Volatile;
  readonly limits: LimitsState;
  readonly voice: VoiceState;
  /** Session question cards, key is project/name (`alerts.ts`). */
  readonly hostAlerts: Map<string, HostAlert>;
  /** Requests to connections awaiting a reply, key is reqId (`agent-control.ts`). */
  readonly controls: Map<string, { conn: Connection; resolve: (r: ControlResult) => void }>;
  /** Channel webhooks, key is channel id (`discord-io.ts`). */
  readonly webhooks: Map<string, Webhook>;
  /** Department threads being opened now: two writing at once get one thread (`discord-io.ts`). */
  readonly deptThreads: Record<string, Promise<string>>;
  /** Discord server, log and language are set by `guild-setup.ts`. */
  guild?: Guild;
  /** Server log: events of all projects (owner only). */
  journal?: TextChannel;
  /** Server language and its texts: one for all, changed by the owner (`/language`). */
  lang: Language;
  t: Messages;
}
