#!/usr/bin/env node
/**
 * dis-hive-rig — адаптер OpenRig для Hub.
 *   dis-hive-rig --rig <имя> [--hub ws://127.0.0.1:8790] [--dry-run]
 * Токен — из переменной окружения DISHIVE_TOKEN. Места рига объявляются агентами проекта;
 * риг не поднимается, не гасится и не меняется — только `rig send` в места.
 */
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { WIRE_VERSION, type ClientMessage, type ServerMessage } from 'hive-server/wire';
import { RigAdapter } from './adapter.js';
import { managedCompactionActive } from './compaction.js';
import { RigCli } from './rig.js';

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
  console.error('нужен --rig <имя рига>');
  process.exit(64);
}
if (!token || token.length < 16) {
  console.error('нужна переменная окружения DISHIVE_TOKEN (≥ 16 символов)');
  process.exit(64);
}
const authToken: string = token;
const hubUrl = values.hub ?? 'ws://127.0.0.1:8790';
const dryRun = values['dry-run'] ?? false;
const tickMs = Math.max(500, Number(values['tick-ms']) || 2000);

let socket: WebSocket | null = null;
function sendToHub(message: ClientMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  else log(`hub недоступен, потеряно: ${message.t}`);
}

const adapter = new RigAdapter({
  rig: new RigCli(rigName),
  post: (agent, text, replyTo) => sendToHub({ t: 'post', agent, text, replyTo }),
  dryRun,
  log,
  compactionActive: (seat) => managedCompactionActive(seat.id, seat.cwd),
});

if (dryRun) log('dry-run: rig send не вызывается');
setInterval(() => void adapter.tick(), tickMs);

let backoff = 1_000;
async function connect(): Promise<void> {
  let decls;
  try {
    decls = await adapter.discover();
  } catch (error) {
    log(`rig ps не удался: ${error instanceof Error ? error.message : String(error)}`);
    setTimeout(() => void connect(), backoff);
    backoff = Math.min(backoff * 2, 30_000);
    return;
  }
  log(`места рига ${rigName}: ${decls.map((d) => d.name).join(', ') || '—'}`);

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
    switch (msg.t) {
      case 'welcome':
        log(`подключено к проекту ${msg.project}, агентов: ${msg.agents.length}`);
        break;
      case 'deliver':
        adapter.onDeliver(msg.agent, msg.msg);
        void adapter.tick();
        break;
      case 'stop':
        adapter.onStop(msg.agent, msg.by);
        void adapter.tick();
        break;
      case 'error':
        log(`hub: ${msg.message}`);
        break;
      case 'ack':
        if (!msg.ok) log(`ack ${msg.of}: ${msg.error ?? 'отказ'}`);
        break;
      default:
        break;
    }
  });
  ws.on('error', (error) => log(`ws: ${error.message}`));
  ws.on('close', () => {
    if (pinger) clearInterval(pinger);
    log(`соединение закрыто, повтор через ${backoff / 1000} с`);
    setTimeout(() => void connect(), backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });
}

void connect();
