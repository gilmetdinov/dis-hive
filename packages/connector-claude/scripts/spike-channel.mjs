/* global process */
// Минимальный канал Claude Code (спайк 3): stdio JSON-RPC без SDK + HTTP-пульт на 127.0.0.1.
import http from 'node:http';
import { appendFileSync } from 'node:fs';
const LOG = process.env.CHAN_LOG;
const PORT = Number(process.env.CHAN_PORT ?? 8787);
const log = (event, data = {}) =>
  LOG &&
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), event, ...data }) + '\n');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
function handle(msg) {
  log('in', {
    method: msg.method,
    id: msg.id,
    params:
      msg.method?.startsWith('notifications/claude') ||
      msg.method === 'tools/call' ||
      msg.method === 'initialize'
        ? msg.params
        : undefined,
  });
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {},
          experimental: { 'claude/channel': {}, 'claude/channel/permission': {} },
        },
        serverInfo: { name: 'spikechan', version: '0.0.1' },
        instructions:
          'Messages arrive as <channel source="spikechan" chat_id="...">. Always answer them with the reply tool, passing chat_id back.',
      },
    });
  } else if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'reply',
            description: 'Reply to the channel chat',
            inputSchema: {
              type: 'object',
              properties: { chat_id: { type: 'string' }, text: { type: 'string' } },
              required: ['chat_id', 'text'],
            },
          },
        ],
      },
    });
  } else if (msg.method === 'tools/call') {
    log('reply', msg.params.arguments);
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'sent' }] } });
  } else if (msg.method === 'notifications/claude/channel/permission_request') {
    log('permission_request', msg.params);
  } else if (msg.id !== undefined && msg.method) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
}
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const data = body ? JSON.parse(body) : {};
      if (req.url === '/push') {
        send({
          jsonrpc: '2.0',
          method: 'notifications/claude/channel',
          params: { content: data.content, meta: { chat_id: data.chat_id ?? 'c1', user: 'spike' } },
        });
        log('push', data);
      } else if (req.url === '/verdict') {
        send({
          jsonrpc: '2.0',
          method: 'notifications/claude/channel/permission',
          params: { request_id: data.request_id, behavior: data.behavior },
        });
        log('verdict', data);
      }
      res.end('ok\n');
    });
  })
  .listen(PORT, '127.0.0.1', () => log('listening', { port: PORT }));
