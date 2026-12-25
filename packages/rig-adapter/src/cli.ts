#!/usr/bin/env node
/**
 * dis-hive-rig: the OpenRig adapter for Hub.
 *   dis-hive-rig --rig <name> [--hub ws://127.0.0.1:8790] [--dry-run]
 * The token comes from DISHIVE_TOKEN. Rig seats are announced as project agents; the rig is not
 * brought up, shut down or changed, only `rig send` into seats.
 */
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import {
  FEATURE_RECEIPTS,
  Receipts,
  WIRE_VERSION,
  receiptId,
  type ClientMessage,
  type ServerMessage,
} from 'hive-server/wire';
import {
  coded,
  CodedError,
  isLanguage,
  said,
  welcomeLanguage,
  type Coded,
  type Language,
} from 'hive-server/i18n';
import { RigAdapter } from './adapter.js';
import { managedCompactionActive } from './compaction.js';
import { RigCli } from './rig.js';
import { downloadAttachments } from 'hive-server/attachments';
import { hubUrlProblem } from 'hive-server/hub-url';

const { values } = parseArgs({
  options: {
    rig: { type: 'string' },
    hub: { type: 'string', default: 'ws://127.0.0.1:8790' },
    'dry-run': { type: 'boolean', default: false },
    'tick-ms': { type: 'string', default: '2000' },
  },
});

const log = (line: string): void => {
  console.error(`[${new Date().toISOString()}] ${line}`);
};

const rigName = values.rig;
const token = process.env.DISHIVE_TOKEN;
if (!rigName) {
  console.error('--rig <rig name> is required');
  process.exit(64);
}
if (!token || token.length < 16) {
  console.error('the DISHIVE_TOKEN environment variable is required (at least 16 characters)');
  process.exit(64);
}
const authToken: string = token;
const hubUrl = values.hub ?? 'ws://127.0.0.1:8790';
const hubProblem = hubUrlProblem(hubUrl);
if (hubProblem) {
  console.error(hubProblem);
  process.exit(64);
}
const dryRun = values['dry-run'] ?? false;
const tickMs = Math.max(500, Number(values['tick-ms']) || 2000);

let socket: WebSocket | null = null;
function sendToHub(message: ClientMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  else log(`hub unavailable, lost: ${message.t}`);
}

/** Server language: Hub reports it on connect and on change. */
let serverLanguage: Language | undefined;
/** Hub confirms acks: we acknowledge messages and drop repeats after a disconnect. */
let hubReceipts = false;
const receipts = new Receipts();

const rigCli = new RigCli(rigName);
const adapter = new RigAdapter({
  rig: rigCli,
  post: (agent, text, replyTo, notice, tail) =>
    sendToHub({
      t: 'post',
      agent,
      text,
      replyTo,
      ...(notice ? { notice } : {}),
      ...(tail ? { tail } : {}),
    }),
  language: () => serverLanguage,
  dryRun,
  log,
  compactionActive: (seat) => managedCompactionActive(seat.id, seat.cwd),
});

if (dryRun) log('dry-run: rig send is not called');
setInterval(() => void adapter.tick(), tickMs);

// Office: seat statuses every 5 s (Hub forwards only the changes).
let statusBusy = false;
setInterval(() => {
  if (statusBusy || socket?.readyState !== WebSocket.OPEN) return;
  statusBusy = true;
  void adapter
    .statuses()
    .then((agents) =>
      sendToHub({ t: 'status', agents, rig: { name: rigName, ...adapter.rigSummary() } }),
    )
    .catch((error: unknown) => log(`status: ${String(error)}`))
    .finally(() => {
      statusBusy = false;
    });
}, 5_000);

async function onControl(msg: Extract<ServerMessage, { t: 'control' }>): Promise<void> {
  let ok = true;
  let text = '';
  let result: Coded | undefined;
  try {
    switch (msg.action) {
      case 'peek':
        text = await adapter.screen(msg.agent);
        break;
      case 'enter':
      case 'escape':
        if (dryRun) throw new Error('dry-run');
        await adapter.key(msg.agent, msg.action);
        result = coded('rig.pressed', {});
        break;
      case 'key':
        if (dryRun) throw new Error('dry-run');
        if (!msg.target || !/^p?\d$/.test(msg.target)) throw new CodedError('rig.needOption', {});
        await adapter.choose(msg.agent, msg.target);
        result = coded('rig.chosen', { key: msg.target });
        break;
      case 'rig_up':
      case 'rig_down':
      case 'rig_restart':
        if (dryRun) throw new Error('dry-run');
        log(`rig ${rigName}: ${msg.action} by button, ${msg.by}`);
        text = await rigCli.lifecycle(msg.action.slice(4) as 'up' | 'down' | 'restart');
        break;
      default:
        throw new CodedError('rig.useTeamButtons', { action: msg.action });
    }
  } catch (error) {
    ok = false;
    text = error instanceof Error ? error.message : String(error);
    if (error instanceof CodedError) result = error.coded;
  }
  if (result && !text) text = said(result.code, result.params as never).text;
  sendToHub({
    t: 'control_result',
    reqId: msg.reqId,
    ok,
    text: text.slice(-6000),
    ...(result ? { result } : {}),
  });
}

let backoff = 1_000;
async function connect(): Promise<void> {
  let decls;
  try {
    decls = await adapter.discover();
  } catch (error) {
    log(`rig ps failed: ${error instanceof Error ? error.message : String(error)}`);
    setTimeout(() => void connect(), backoff);
    backoff = Math.min(backoff * 2, 30_000);
    return;
  }
  log(`rig seats ${rigName}: ${decls.map((d) => d.name).join(', ') || '—'}`);

  const ws = new WebSocket(hubUrl);
  socket = ws;
  let pinger: NodeJS.Timeout | undefined;

  ws.on('open', () => {
    backoff = 1_000;
    ws.send(
      JSON.stringify({
        t: 'hello',
        v: WIRE_VERSION,
        token: authToken,
        agents: decls,
        features: [FEATURE_RECEIPTS],
      } satisfies ClientMessage),
    );
    pinger = setInterval(() => sendToHub({ t: 'ping' }), 25_000);
  });
  ws.on('message', (raw) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(raw)) as ServerMessage;
    } catch {
      return;
    }
    // Message accepted into the adapter queue: acknowledge; a repeat after a drop is not queued
    // again.
    const receipt = receiptId(msg);
    if (receipt) {
      if (hubReceipts) sendToHub({ t: 'got', agent: receipt.agent, ids: [receipt.id] });
      if (!receipts.fresh(receipt.agent, receipt.id)) return;
    }
    switch (msg.t) {
      case 'welcome':
        log(`connected to project ${msg.project}, agents: ${msg.agents.length}`);
        serverLanguage = welcomeLanguage(msg.lang);
        hubReceipts = msg.features?.includes(FEATURE_RECEIPTS) ?? false;
        break;
      case 'lang':
        if (isLanguage(msg.lang)) serverLanguage = msg.lang;
        break;
      case 'deliver': {
        const { agent, msg: delivered } = msg;
        if (!delivered.attachments?.length) {
          adapter.onDeliver(agent, delivered);
          void adapter.tick();
          break;
        }
        void downloadAttachments(delivered)
          .catch((error: unknown) => `\n(attachments failed to download: ${String(error)})`)
          .then((files) => {
            adapter.onDeliver(agent, { ...delivered, text: `${delivered.text}${files}` });
            void adapter.tick();
          });
        break;
      }
      case 'control':
        void onControl(msg);
        break;
      case 'stop':
        adapter.onStop(msg.agent, msg.by);
        void adapter.tick();
        break;
      case 'error':
        log(`hub: ${msg.message}`);
        break;
      case 'ack':
        if (!msg.ok) log(`ack ${msg.of}: ${msg.error ?? 'refused'}`);
        break;
      default:
        break;
    }
  });
  ws.on('error', (error) => log(`ws: ${error.message}`));
  ws.on('close', () => {
    if (pinger) clearInterval(pinger);
    log(`connection closed, retrying in ${backoff / 1000} s`);
    setTimeout(() => void connect(), backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });
}

void connect();
