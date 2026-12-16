import { state } from './state.js';
import {
  type Json,
  VERSION,
  defaultAgentName,
  detectRigSeat,
  env,
  hiveMode,
  log,
} from './config.js';
import { write } from './stdio.js';
import { STUDIO_TOOLS, TOOLS, instructions } from './tools-schema.js';
import { askPermission, connect } from './hub-link.js';
import { callTool, text } from './tool-handlers.js';
import { reportStatus } from './status.js';

async function handle(message: Json): Promise<void> {
  const id = message['id'];
  const method = message['method'];
  const params = (message['params'] ?? {}) as Json;
  if (method === 'initialize') {
    const client = ((params['clientInfo'] ?? {}) as Json)['name'];
    const clientName = typeof client === 'string' ? client.toLowerCase() : '';
    state.harness = clientName.includes('claude')
      ? 'claude'
      : clientName.includes('codex')
        ? 'codex'
        : 'other';
    state.channelCapable = state.harness === 'claude';
    state.rigSeat = detectRigSeat();
    if (state.rigSeat) state.channelCapable = false; // входящие месту доставляет адаптер рига (rig send)
    state.mode = hiveMode(process.env, process.argv[1] ?? '');
    if (state.mode === 'off') {
      // Не наша сессия: отвечаем пустым сервером и в Hub не ходим.
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params['protocolVersion'] === 'string'
              ? params['protocolVersion']
              : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'dis-hive', version: VERSION },
        },
      });
      return;
    }
    state.agentName = (
      env['DISHIVE_AGENT'] ??
      state.rigSeat ??
      defaultAgentName(state.harness, process.cwd())
    ).toLowerCase();
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion:
          typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18',
        capabilities: {
          tools: {},
          experimental: { 'claude/channel': {}, 'claude/channel/permission': {} },
        },
        serverInfo: { name: 'dis-hive', version: VERSION },
        instructions: instructions(),
      },
    });
    connect();
    return;
  }
  if (method === 'tools/list') {
    const tools =
      state.mode === 'off'
        ? []
        : state.mode === 'studio'
          ? TOOLS
          : TOOLS.filter((t) => !STUDIO_TOOLS.has(t.name));
    write({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }
  if (method === 'tools/call' && state.mode === 'off') {
    write({ jsonrpc: '2.0', id, result: text('dis-hive is not connected in this session', true) });
    return;
  }
  if (method === 'tools/call') {
    const result = await callTool(String(params['name']), (params['arguments'] ?? {}) as Json);
    write({ jsonrpc: '2.0', id, result });
    return;
  }
  if (method === 'notifications/claude/channel/permission_request') {
    // Claude Code (auto mode) всё-таки спросил разрешение — карточка ✅/🛑 владельцу в Discord.
    // Ждёт он вердикта сколько угодно: запрос держим, пока вердикт не придёт (и после обрыва).
    askPermission({
      t: 'permission',
      agent: state.agentName,
      requestId: String(params['request_id'] ?? ''),
      tool: String(params['tool_name'] ?? 'tool').slice(0, 100),
      description: String(params['description'] ?? '').slice(0, 1000),
      preview: String(params['input_preview'] ?? '').slice(0, 1500),
    });
    return;
  }
  if (method === 'ping') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (id !== undefined && typeof method === 'string') {
    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not supported: ${method}` },
    });
  }
}

export function main(): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        void handle(JSON.parse(line) as Json);
      } catch {
        log('не JSON на stdin');
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  setInterval(() => {
    if (state.ws && state.connected) state.ws.send(JSON.stringify({ t: 'ping' }));
  }, 25_000).unref();
  setInterval(reportStatus, 4_000).unref();
}
