/** Types and small helpers shared by Hub: project, agent, connection, bounded map, "online". */
import type { Client, ClientOptions, Message, TextChannel, VoiceBasedChannel } from 'discord.js';
import type { WebSocket } from 'ws';
import type { OnlineAgent, PendingAnswer } from './routing.js';
import type { Invite } from './store.js';
import type { Outbox } from './delivery.js';
import type { AgentStatus, CloseReport, HostInfo, ManagedSessionInfo } from './wire.js';
import type { OfficeRig } from './office.js';

export interface HubOptions {
  token: string;
  guildId: string;
  /** Projects served by this Hub (each a category with chat/office/decisions/voice channels). */
  projects: string[];
  port: number;
  stateFile: string;
  /** Address issued in invites (wss://… of the tunnel). */
  publicUrl?: () => string | undefined;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Voice: local whisper-server and tts-server. Without them the bot joins no voice channel. */
  voice?: { sttUrl: string; ttsUrl: string; silenceMs?: number };
  /** Discord client override (tests): by default the real `Client`. */
  clientFactory?: (options: ClientOptions) => Client;
}

export type ChannelKind = 'work' | 'decisions' | 'docs';

export const KINDS: ChannelKind[] = ['work', 'decisions', 'docs'];

export interface Project {
  id: string;
  channels: Partial<Record<ChannelKind, TextChannel>>;
  agents: Map<string, AgentEntry>;
  voiceChannel?: VoiceBasedChannel;
  office?: TextChannel;
  officeMessage?: Message;
  officeKey?: string;
  officeTimer?: NodeJS.Timeout;
  /** When the board timer was armed. */
  officeDueAt?: number;
  /** When the board was last edited in Discord (pace of ordinary changes). */
  officeEditedAt?: number;
  /** Among requests to the armed timer there were urgent ones. */
  officeUrgent?: boolean;
  /** Timer fired while the board was drawing: repeat after it (urgent or ordinary pace). */
  officeAgain?: 'calm' | 'urgent';
  /** The board is updating now: a second update waits, or two boards would appear. */
  officeBusy?: boolean;
  /** Project rigs: adapter connection → name and state. */
  rigs?: Map<Connection, OfficeRig>;
  /** Host services on people's computers: what they can do and which sessions they hold. */
  hosts?: Map<Connection, HostState>;
}

/** Result of a command to a connection: `text` in server language, `note` above agent screen. */
export interface ControlResult {
  ok: boolean;
  text: string;
  note?: string;
  /** Department closing outcome (host service). */
  closed?: CloseReport;
}

export interface HostState {
  info: HostInfo;
  /** When connected (ms): right after connecting the department sweep doesn't trust its picture. */
  since: number;
  /** Dollars per 1% of the owner's weekly Claude limit. */
  usdPerPct?: number;
  sessions: ManagedSessionInfo[];
}

export interface Connection {
  ws: WebSocket;
  invite: Invite;
  project: Project;
  agents: Set<string>;
  alive: boolean;
  /** Owner's Discord nickname (agent signatures, "owner …"). */
  ownerName: string;
  /** The client acknowledges delivery (`got`): we keep messages until it does. */
  receipts: boolean;
}

export interface AgentEntry extends OnlineAgent {
  project: string;
  conn?: Connection;
  /** "Hands" connections (attach): tools on behalf of an agent, without delivery. */
  hands?: Set<Connection>;
  /**
   * Mail to an agent: messages, answers and verdicts not yet delivered (agent offline) or not
   * acknowledged by a client that sends acknowledgements. Survives Hub restart (`volatile.ts`).
   */
  outbox: Outbox;
  status?: AgentStatus;
  statusAt?: number;
  /** Alert message in decisions (waiting/crashed): remove buttons once it has passed. */
  alert?: {
    id: string;
    kind: 'waiting' | 'error';
    key: string;
    goneAt?: number;
    /** A human answered by button: the message is already updated. */
    done?: boolean;
  };
  /** Card closing timer: the question vanished, waiting to see whether it is a flicker. */
  alertTimer?: NodeJS.Timeout;
  /** Agent alerts run in turn: two statuses in a row must not issue two cards. */
  alertChain?: Promise<void>;
  /** Session closed for good (gone from the host service): remove it once it disconnects. */
  retired?: boolean;
  /** Times of recent chat messages (rate limit). */
  posts?: number[];
  /** Submitted work for review: card key. */
  review?: string;
  /** Last human message to this agent: a reply without reply_to goes there. */
  pending?: PendingAnswer;
  /** Documents published after the last submission (message ids in "docs"). */
  docs?: string[];
}

/** Reference to an agent from a Discord object (webhook message, thread, question). */
export interface AgentRef {
  project: string;
  agent: string;
  /**
   * Whose agent it was (owner's Discord id). The name may have been freed and taken by another
   * person's agent; then the reference is not theirs. Absent on refs made before the field existed.
   */
  owner?: string;
}

/**
 * Agent is online: there is a connection and the connection doesn't report it stopped. The OpenRig
 * adapter stays connected even when the rig is off; its seats then come with status offline.
 */
export function live(agent: { conn?: unknown; status?: { state: string } }): boolean {
  return agent.conn !== undefined && agent.status?.state !== 'offline';
}
