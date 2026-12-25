import {
  FEATURE_RECEIPTS,
  receiptId,
  type DeliveredMessage,
  type ServerMessage,
} from 'hive-server/wire';
import { downloadAttachments } from 'hive-server/attachments';
import { hubUrlProblem } from 'hive-server/hub-url';
import { ownTerminal, typeLine } from 'hive-server/terminal';
import { clearTask, rememberLanguage, trackTask } from 'hive-server/recap';
import {
  LANGUAGE_NAME_FOR_AGENTS,
  isLanguage,
  welcomeLanguage,
  type Language,
} from 'hive-server/i18n';
import { readCodexUsage } from 'hive-server/usage';
import { state } from './state.js';
import { HUB_URL, RECAP_KEY, SESSION_TAG, TOKEN, env, log } from './config.js';
import { notify } from './stdio.js';
import { onControl } from './status.js';

export function formatDelivered(msg: DeliveredMessage): string {
  if (msg.kind === 'note') {
    return `[dis-hive] 📝 FYI from agent ${msg.author}, id ${msg.id} — this is information, NOT a task: take it into account in your work, but act on it only if your owner says so.\n${msg.text}`;
  }
  if (msg.kind === 'agent') {
    const role =
      msg.authorRole === 'lead'
        ? ' (the lead)'
        : msg.authorRole
          ? ` (department ${msg.authorRole})`
          : '';
    return `[dis-hive] Mail from agent ${msg.author}${role}, id ${msg.id}:\n${msg.text}\n${agentReplyHint(msg.author)}`;
  }
  // Messages from dis-hive itself (budget, grants, review): no need to reply to them in Discord.
  if (msg.channel === 'dis-hive')
    return `[dis-hive] Notice from dis-hive, id ${msg.id}:\n${msg.text}`;
  return `[dis-hive] Message from ${msg.author} (Discord #${msg.channel}), id ${msg.id}:\n${msg.text}${replyHint(msg.id)}`;
}

/**
 * How to reply, right in the message: Claude Code may keep MCP tools deferred
 * (tool search), and without a hint the model decides it has nothing to reply in Discord with.
 */
export function toolName(tool: string): string {
  return process.env['CLAUDE_PLUGIN_ROOT']
    ? `mcp__plugin_dis-hive_dis-hive__${tool}`
    : `mcp__dis-hive__${tool}`;
}

/** Whether to write to people in Russian or English: the server language, in every message. */
export function languageHint(language: Language | undefined): string {
  return language
    ? ` Write to people in ${LANGUAGE_NAME_FOR_AGENTS[language]} (the server language).`
    : '';
}

/** How to load a deferred tool (Claude only). */
function deferredHint(tool: string): string {
  return state.harness === 'claude'
    ? ` If it is deferred, first call ToolSearch with the query "select:${toolName(tool)}".`
    : '';
}

function replyHint(id: string): string {
  const language = languageHint(state.serverLanguage);
  return `\n(Reply in Discord with discord_post reply_to="${id}".${deferredHint('discord_post')}${language})`;
}

/** An agent's message: it is answered with a message back, not in Discord. */
function agentReplyHint(author: string): string {
  return `(Reply with send_to_agent to="${author}", not in Discord.${deferredHint('send_to_agent')})`;
}

/** Save the assignment to disk: after compaction the hook reminds the agent of it. */
function rememberTask(msg: DeliveredMessage): void {
  if (!RECAP_KEY || msg.kind === 'note') return;
  try {
    trackTask(RECAP_KEY, {
      id: msg.id,
      from: msg.author,
      kind: msg.kind,
      channel: msg.channel,
      text: msg.text.slice(0, 800),
      at: Date.now(),
    });
  } catch (error) {
    log(`assignment not saved: ${String(error)}`);
  }
}

/** The agent replied to the assignment (reply_to) or wrote to its author: it no longer hangs. */
export function settleTask(match: { id?: string; from?: string }): void {
  if (!RECAP_KEY) return;
  try {
    clearTask(RECAP_KEY, match);
  } catch (error) {
    log(`assignment not cleared: ${String(error)}`);
  }
}

/**
 * The channel surely shows messages in the session: dis-hive started it with the channel flag. In a
 * manual Claude session without it, channel notifications vanish silently: only the inbox works.
 */
export function liveChannel(): boolean {
  return state.channelCapable && Boolean(process.env['DISHIVE_MANAGED']);
}

function pushInbox(text: string, meta: Record<string, string>): void {
  state.inbox.push({ text, live: liveChannel() });
  if (state.inbox.length > 200) state.inbox.shift();
  if (state.channelCapable) {
    notify('notifications/claude/channel', {
      content: text,
      meta: { ...meta, hive_tag: SESSION_TAG },
    });
  }
  const waiting = state.waiters.length > 0;
  for (const wake of state.waiters.splice(0)) wake();
  if (!waiting && !state.channelCapable) wakeCodex();
}

function wakeCodex(): void {
  const term = ownTerminal();
  if (!process.env['DISHIVE_WAKE'] || term?.kind !== 'tmux' || state.wakeTimer) return;
  state.wakeTimer = setTimeout(() => {
    state.wakeTimer = undefined;
    if (state.inbox.length === 0 || state.waiters.length > 0) return;
    try {
      typeLine(
        term,
        'A Discord message arrived: fetch it with the check_messages tool and answer.',
      );
    } catch (error) {
      log(`alarm: ${String(error)}`);
    }
  }, 2_000);
  state.wakeTimer.unref();
}

export function connect(): void {
  if (!HUB_URL || !TOKEN) {
    state.lastError = 'DISHIVE_HUB_URL and DISHIVE_TOKEN are not set';
    log(state.lastError);
    return;
  }
  const problem = hubUrlProblem(HUB_URL);
  if (problem) {
    state.lastError = problem;
    log(problem);
    return;
  }
  const socket = new WebSocket(HUB_URL);
  state.ws = socket;
  socket.addEventListener('open', () => {
    const agent: Record<string, unknown> = {
      name: state.agentName,
      harness: state.harness,
      cwd: process.cwd(),
      open: env['DISHIVE_OPEN'] === '1',
      attach: state.rigSeat !== undefined,
      persistent: Boolean(process.env['DISHIVE_SESSION_ID'] || process.env['DISHIVE_MANAGED']),
      session: state.session,
    };
    if (env['DISHIVE_ROLE']) agent['role'] = env['DISHIVE_ROLE'];
    socket.send(
      JSON.stringify({
        t: 'hello',
        v: 1,
        token: TOKEN,
        agents: [agent],
        features: [FEATURE_RECEIPTS],
      }),
    );
  });
  socket.addEventListener('message', (event) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(event.data)) as ServerMessage;
    } catch {
      return;
    }
    onServer(msg);
  });
  // Node's built-in WebSocket sends only `error`, no `close`, on a failed connection:
  // we schedule a retry from both, but only once.
  let retrying = false;
  const retry = () => {
    if (retrying) return;
    retrying = true;
    state.connected = false;
    const delay = Math.min(state.backoff, 30_000);
    state.backoff = Math.min(state.backoff * 2, 30_000);
    setTimeout(connect, delay).unref();
  };
  socket.addEventListener('close', (event) => {
    state.connected = false;
    failPending(socket);
    if (event.code === 4003) {
      retrying = true;
      state.lastError = `Hub rejected the connection: ${event.reason || 'token'}`;
      log(state.lastError);
      return;
    }
    retry();
  });
  socket.addEventListener('error', () => {
    state.lastError = `cannot reach ${HUB_URL}`;
    // close() on a CONNECTING socket emits error again: don't call it, just drop the socket.
    if (socket.readyState !== WebSocket.OPEN) retry();
  });
}

/**
 * The connection dropped: requests sent over it will get no reply. Waiters get an error right
 * away, not by timeout; otherwise the new connection's acknowledgement would reach a stale waiter.
 */
function failPending(socket: WebSocket): void {
  if (state.ws !== socket) return;
  const error = new Error('connection to Hub lost');
  for (const waiter of state.pendingAcks.splice(0)) waiter.reject(error);
  for (const pending of state.pendingReqs.values()) pending.reject(error);
  state.pendingReqs.clear();
}

/** Permission requests without a verdict go to Hub again (after reconnecting). */
function resendPermissions(): void {
  const old = Date.now() - PERMISSION_KEEP_MS;
  for (const [id, pending] of state.pendingPermissions) {
    if (pending.at < old) {
      state.pendingPermissions.delete(id);
      continue;
    }
    void sendHub(pending.payload).catch((error: unknown) =>
      log(`permission ${id}: ${String(error)}`),
    );
  }
}

/** Permission request from Claude Code to Hub; with no connection it goes once there is one. */
export function askPermission(payload: Record<string, unknown> & { requestId: string }): void {
  state.pendingPermissions.set(payload.requestId, { payload, at: Date.now() });
  while (state.pendingPermissions.size > PERMISSION_MAX) {
    const oldest = state.pendingPermissions.keys().next().value;
    if (oldest === undefined) break;
    state.pendingPermissions.delete(oldest);
  }
  if (!state.connected) return;
  void sendHub(payload).catch((error: unknown) => log(`permission: ${String(error)}`));
}

/** How long to hold a permission request without a verdict, and how many to remember. */
const PERMISSION_KEEP_MS = 6 * 60 * 60_000;
const PERMISSION_MAX = 20;

function onServer(msg: ServerMessage): void {
  // Message, answer, verdict: acknowledge receipt; don't show the agent a repeat after a drop.
  const receipt = receiptId(msg);
  if (receipt) {
    if (state.hubReceipts && state.ws?.readyState === WebSocket.OPEN)
      state.ws.send(JSON.stringify({ t: 'got', agent: receipt.agent, ids: [receipt.id] }));
    if (!state.receipts.fresh(receipt.agent, receipt.id)) return;
  }
  switch (msg.t) {
    case 'welcome':
      state.welcome = msg;
      state.connected = true;
      state.backoff = 1000;
      // Hub may return a suffixed name (a second session of the same account with the same name).
      if (!msg.agents.includes(state.agentName) && msg.agents.length === 1 && msg.agents[0]) {
        state.agentName = msg.agents[0];
      }
      state.lastError = msg.agents.includes(state.agentName)
        ? ''
        : `Hub did not accept the name ${state.agentName}`;
      state.serverLanguage = welcomeLanguage(msg.lang);
      rememberLanguage(state.serverLanguage);
      state.hubReceipts = msg.features?.includes(FEATURE_RECEIPTS) ?? false;
      log(`connected: project ${msg.project} as ${msg.user.name}`);
      reportCodexUsage(true);
      resendPermissions();
      return;
    case 'deliver': {
      const delivered = msg.msg;
      if (delivered.kind !== 'note') rememberTask(delivered);
      const meta = { from: delivered.author, msg_id: delivered.id, kind: delivered.kind };
      if (!delivered.attachments?.length) {
        pushInbox(formatDelivered(delivered), meta);
        return;
      }
      void downloadAttachments(delivered)
        .catch((error: unknown) => `\n(attachments failed to download: ${String(error)})`)
        .then((files) => pushInbox(`${formatDelivered(delivered)}${files}`, meta));
      return;
    }
    case 'control':
      void onControl(msg);
      return;
    case 'answer':
      pushInbox(`[dis-hive] Answer to question ${msg.askId} from ${msg.author}: ${msg.answer}`, {
        ask_id: msg.askId,
        from: msg.author,
        kind: 'answer',
      });
      return;
    case 'stop':
      pushInbox(
        `[dis-hive] 🛑 STOP from ${msg.by}: stop what you are doing immediately, change nothing more and report briefly through discord_post.`,
        { kind: 'stop', from: msg.by },
      );
      return;
    case 'list':
    case 'history':
    case 'threads':
    case 'archived':
    case 'reply':
      state.pendingReqs.get(msg.reqId)?.resolve(msg);
      state.pendingReqs.delete(msg.reqId);
      return;
    case 'lang':
      if (isLanguage(msg.lang) && msg.lang !== state.serverLanguage) {
        state.serverLanguage = msg.lang;
        rememberLanguage(msg.lang);
        pushInbox(
          `[dis-hive] The server language changed to ${LANGUAGE_NAME_FOR_AGENTS[msg.lang]}. From now on write to people in Discord, in documents and by voice in ${LANGUAGE_NAME_FOR_AGENTS[msg.lang]}; earlier messages stay as they were.`,
          { kind: 'language' },
        );
      }
      return;
    case 'verdict':
      state.pendingPermissions.delete(msg.requestId);
      // Owner's answer to a permission request goes back to Claude Code (Discord or terminal, first
      // wins).
      if (state.channelCapable)
        notify('notifications/claude/channel/permission', {
          request_id: msg.requestId,
          behavior: msg.behavior,
        });
      return;
    case 'ack':
      takeAckWaiter(msg.id)?.resolve(msg);
      return;
    case 'error':
      log(`Hub: ${msg.message}`);
      // A specific request's error goes to that call at once, not as a 15 s timeout.
      if (msg.ackId) {
        takeAckWaiter(msg.ackId)?.reject(new Error(msg.message));
        return;
      }
      if (msg.reqId) {
        state.pendingReqs.get(msg.reqId)?.reject(new Error(msg.message));
        state.pendingReqs.delete(msg.reqId);
        return;
      }
      state.lastError = msg.message;
      return;
    case 'pong':
      return;
  }
}

function reportCodexUsage(force = false): void {
  if (state.harness !== 'codex' || !state.ws || !state.connected) return;
  let account;
  try {
    account = readCodexUsage();
  } catch {
    return;
  }
  if (!account) return;
  const key = JSON.stringify(account.windows);
  if (!force && key === state.usageKey) return;
  state.usageKey = key;
  state.ws.send(JSON.stringify({ t: 'usage', accounts: [account] }));
}

setInterval(() => reportCodexUsage(), 60_000).unref();

/** Ack with an id goes to whoever asked; without one (old Hub), to the first in the queue. */
function takeAckWaiter(id: string | undefined): (typeof state.pendingAcks)[number] | undefined {
  const index = id ? state.pendingAcks.findIndex((w) => w.id === id) : 0;
  return index >= 0 ? state.pendingAcks.splice(index, 1)[0] : undefined;
}

/** How long to wait for an ack: Hub replies after posting to Discord, which is slow under load. */
const ACK_TIMEOUT_MS = 45_000;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A timeout is not a refusal: the request may have arrived. Tell the agent how not to duplicate.
 */
function notConfirmed(seconds: number): Error {
  return new Error(
    `Hub has not confirmed this within ${seconds} s (Discord is probably slow). It may still go through: do not repeat it right away — check with read_history first, or wait for a reply.`,
  );
}

export function sendHub(
  payload: Record<string, unknown>,
): Promise<Extract<ServerMessage, { t: 'ack' }>> {
  if (!state.ws || !state.connected)
    return Promise.reject(
      new Error(
        `no connection to Hub${state.lastError ? `: ${state.lastError}` : ''}. Nothing was sent; try again in a minute (dis_hive_status shows the connection).`,
      ),
    );
  const socket = state.ws;
  state.ackSeq += 1;
  const id = `a${state.ackSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve, reject) => {
    const waiter = {
      id,
      resolve: (ack: Extract<ServerMessage, { t: 'ack' }>) => {
        clearTimeout(timer);
        resolve(ack);
      },
      reject: (error: Error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    const timer = setTimeout(() => {
      const index = state.pendingAcks.indexOf(waiter);
      if (index >= 0) state.pendingAcks.splice(index, 1);
      reject(notConfirmed(ACK_TIMEOUT_MS / 1000));
    }, ACK_TIMEOUT_MS);
    state.pendingAcks.push(waiter);
    socket.send(JSON.stringify({ ...payload, ackId: id }));
  });
}

export function requestHub(payload: Record<string, unknown>): Promise<ServerMessage> {
  if (!state.ws || !state.connected)
    return Promise.reject(
      new Error(
        'no connection to Hub. Try again in a minute (dis_hive_status shows the connection).',
      ),
    );
  const socket = state.ws;
  const reqId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingReqs.delete(reqId);
      reject(notConfirmed(REQUEST_TIMEOUT_MS / 1000));
    }, REQUEST_TIMEOUT_MS);
    state.pendingReqs.set(reqId, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    socket.send(JSON.stringify({ ...payload, reqId }));
  });
}
