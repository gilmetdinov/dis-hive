import { randomUUID } from 'node:crypto';
import { Receipts, type Harness, type ServerMessage } from 'hive-server/wire';
import { type Language } from 'hive-server/i18n';

/**
 * MCP process state as one object: modules read and change it through `state` instead of keeping
 * their own top-level variables.
 */
export const state = {
  harness: 'other' as Harness,
  agentName: '',
  channelCapable: false,
  ws: undefined as WebSocket | undefined,
  connected: false,
  welcome: undefined as Extract<ServerMessage, { t: 'welcome' }> | undefined,
  lastError: '',
  /** Server language: Hub reports it on connect and on change; the agent writes to people in it. */
  serverLanguage: undefined as Language | undefined,
  backoff: 1000,
  /** Inbox; `live`: already shown in the session by the channel (check/wait: one line, no text). */
  inbox: [] as Array<{ text: string; live: boolean }>,
  waiters: [] as Array<() => void>,
  /** Hub replies to requests with reqId: list, history, threads. */
  pendingReqs: new Map<
    string,
    { resolve: (msg: ServerMessage) => void; reject: (error: Error) => void }
  >(),
  /**
   * Waiting for Hub acks. A Hub with `ackId` support replies with the id, so the ack goes to
   * whoever asked; an old Hub replies without one, so queue order applies.
   */
  pendingAcks: [] as Array<{
    id: string;
    resolve: (ack: Extract<ServerMessage, { t: 'ack' }>) => void;
    reject: (error: Error) => void;
  }>,
  /** Counter for `ackId`. */
  ackSeq: 0,
  /** This process's tag: Hub uses it to know this very session asked the question. */
  session: randomUUID(),
  /**
   * Hub confirms acks (announced in `welcome`): we send `got` for messages, answers and verdicts.
   */
  hubReceipts: false,
  /** What was already received: a repeat after a drop is not shown to the agent. */
  receipts: new Receipts(),
  /**
   * Permission requests with no verdict yet: sent again after reconnecting (including to a
   * restarted Hub). Hub recognizes them by id and does not create a new card.
   */
  pendingPermissions: new Map<string, { payload: Record<string, unknown>; at: number }>(),
  /** The OpenRig seat we live in (if any). */
  rigSeat: undefined as string | undefined,
  mode: 'off' as 'studio' | 'member' | 'off',
  /**
   * Codex does not receive messages by itself, only inside wait_for_messages. A session started
   * by dis-hive (DISHIVE_WAKE, its own tmux pane) is woken by a line typed into its terminal.
   */
  wakeTimer: undefined as NodeJS.Timeout | undefined,
  /**
   * Codex limits come from the Codex session log on this machine. The plugin inside Codex sends
   * them: Windows has no host service, and the person chooses whether to show them in "limits".
   */
  usageKey: '',
  listeningSince: 0,
  lastToolAt: 0,
  recentTools: [] as string[],
  tagCheckedAt: 0,
  ownTranscript: undefined as string | undefined,
  statusKey: '',
  statusAt: 0,
};
