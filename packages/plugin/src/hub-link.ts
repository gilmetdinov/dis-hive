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
  const who =
    msg.kind === 'agent' ? `agent ${msg.author}` : `${msg.author} (Discord #${msg.channel})`;
  return `[dis-hive] Message from ${who}, id ${msg.id}:\n${msg.text}${replyHint()}`;
}

/**
 * Как ответить — прямо в сообщении: Claude Code может держать инструменты MCP отложенными
 * (tool search), и модель без подсказки решает, что ответить в Discord нечем.
 */
export function toolName(tool: string): string {
  return process.env['CLAUDE_PLUGIN_ROOT']
    ? `mcp__plugin_dis-hive_dis-hive__${tool}`
    : `mcp__dis-hive__${tool}`;
}

/** Куда людям пишут по-русски или по-английски: язык сервера — в каждом сообщении, чтобы не забывался. */
export function languageHint(language: Language | undefined): string {
  return language
    ? ` Write to people in ${LANGUAGE_NAME_FOR_AGENTS[language]} (the server language).`
    : '';
}

function replyHint(): string {
  const language = languageHint(state.serverLanguage);
  if (state.harness !== 'claude')
    return `\n(Reply in Discord with the discord_post tool.${language})`;
  const post = toolName('discord_post');
  return `\n(Reply in Discord with the tool ${post}. If it is deferred, first call ToolSearch with the query "select:${post}".${language})`;
}

/** Поручение запоминаем на диск: после сжатия контекста хук напомнит о нём агенту. */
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
    log(`поручение не записано: ${String(error)}`);
  }
}

/** Агент ответил на поручение (reply_to) или написал его автору — оно больше не висит. */
export function settleTask(match: { id?: string; from?: string }): void {
  if (!RECAP_KEY) return;
  try {
    clearTask(RECAP_KEY, match);
  } catch (error) {
    log(`поручение не снято: ${String(error)}`);
  }
}

function pushInbox(text: string, meta: Record<string, string>): void {
  state.inbox.push(text);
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
      log(`будильник: ${String(error)}`);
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
  // Встроенный WebSocket Node при неудачном подключении шлёт только `error`, без `close`:
  // повтор планируем из обоих, но один раз.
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
    // close() на сокете в CONNECTING снова шлёт error — не вызываем, просто бросаем его.
    if (socket.readyState !== WebSocket.OPEN) retry();
  });
}

/**
 * Соединение оборвалось: ответа на запросы, отправленные в него, уже не будет. Ждущим — ошибка
 * сразу, а не через таймаут; иначе квитанция нового соединения досталась бы чужому ожиданию.
 */
function failPending(socket: WebSocket): void {
  if (state.ws !== socket) return;
  const error = new Error('connection to Hub lost');
  for (const waiter of state.pendingAcks.splice(0)) waiter.reject(error);
  state.pendingReqs.clear();
}

/** Запросы разрешения без вердикта — снова в Hub (после переподключения). */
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

/** Запрос разрешения из Claude Code — в Hub; нет связи — уйдёт, когда она появится. */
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

/** Сколько держать запрос разрешения без вердикта и сколько их помнить. */
const PERMISSION_KEEP_MS = 6 * 60 * 60_000;
const PERMISSION_MAX = 20;

function onServer(msg: ServerMessage): void {
  // Письмо, ответ, вердикт: подтвердить получение; повтор после обрыва агенту не показывать.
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
      // Hub мог выдать имя с суффиксом (вторая сессия той же учётки с тем же именем).
      if (!msg.agents.includes(state.agentName) && msg.agents.length === 1 && msg.agents[0]) {
        state.agentName = msg.agents[0];
      }
      state.lastError = msg.agents.includes(state.agentName)
        ? ''
        : `Hub did not accept the name ${state.agentName}`;
      state.serverLanguage = welcomeLanguage(msg.lang);
      rememberLanguage(state.serverLanguage);
      state.hubReceipts = msg.features?.includes(FEATURE_RECEIPTS) ?? false;
      log(`подключено: проект ${msg.project} как ${msg.user.name}`);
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
      state.pendingReqs.get(msg.reqId)?.(msg);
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
      // Ответ владельца на запрос разрешения — обратно в Claude Code (кто первый ответил: Discord или терминал).
      if (state.channelCapable)
        notify('notifications/claude/channel/permission', {
          request_id: msg.requestId,
          behavior: msg.behavior,
        });
      return;
    case 'ack':
      state.pendingAcks.shift()?.resolve(msg);
      return;
    case 'error':
      state.lastError = msg.message;
      log(`Hub: ${msg.message}`);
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

export function sendHub(
  payload: Record<string, unknown>,
): Promise<Extract<ServerMessage, { t: 'ack' }>> {
  if (!state.ws || !state.connected)
    return Promise.reject(
      new Error(`no connection to Hub${state.lastError ? `: ${state.lastError}` : ''}`),
    );
  const socket = state.ws;
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: (ack: Extract<ServerMessage, { t: 'ack' }>) => {
        clearTimeout(timer);
        resolve(ack);
      },
      reject: (error: Error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    // Не дождались — убрать себя из очереди, иначе следующая квитанция уйдёт не тому запросу.
    const timer = setTimeout(() => {
      const index = state.pendingAcks.indexOf(waiter);
      if (index >= 0) state.pendingAcks.splice(index, 1);
      reject(new Error('Hub did not answer within 15 s'));
    }, 15_000);
    state.pendingAcks.push(waiter);
    socket.send(JSON.stringify(payload));
  });
}

export function requestHub(payload: Record<string, unknown>): Promise<ServerMessage> {
  if (!state.ws || !state.connected) return Promise.reject(new Error('no connection to Hub'));
  const socket = state.ws;
  const reqId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingReqs.delete(reqId);
      reject(new Error('Hub did not answer within 20 s'));
    }, 20_000);
    state.pendingReqs.set(reqId, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    socket.send(JSON.stringify({ ...payload, reqId }));
  });
}
