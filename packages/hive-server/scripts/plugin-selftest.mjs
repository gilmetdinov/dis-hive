/* global process, console, setTimeout, Buffer, URL */
// Plugin test stand without a model: poses as the Hub and drives dist/dis-hive-mcp.mjs.
// Run inside tmux (to check the screen): node scripts/plugin-selftest.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';

const results = {};
const http = createServer((_, res) => res.end(Buffer.from('PNGDATA'))).listen(8798, '127.0.0.1');
const wss = new WebSocketServer({ port: 8799, host: '127.0.0.1' });
const plugin = spawn(
  'node',
  [new URL('../../plugin/dist/dis-hive-mcp.mjs', import.meta.url).pathname],
  {
    env: {
      ...process.env,
      DISHIVE_HUB_URL: 'ws://127.0.0.1:8799',
      DISHIVE_TOKEN: 'selftest-token-0123456789',
      DISHIVE_AGENT: 'probe',
      DISHIVE_CONFIG: '/nonexistent/plugin.json',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  },
);
const rpc = (id, method, params) =>
  plugin.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
let out = '';
plugin.stdout.on('data', (d) => (out += d));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.t === 'hello') {
      results.hello = msg.agents[0];
      ws.send(
        JSON.stringify({
          t: 'welcome',
          v: 1,
          project: 'selftest',
          user: { id: '1', name: 'owner' },
          agents: ['probe'],
        }),
      );
    } else if (msg.t === 'status') results.status ??= msg.agents[0];
    else if (msg.t === 'control_result') (results.controls ??= []).push(msg);
    else if (msg.t === 'post') {
      results.post = {
        text: msg.text,
        files: msg.files?.map((f) => [f.name, Buffer.from(f.data, 'base64').length]),
      };
      ws.send(JSON.stringify({ t: 'ack', of: 'post', ok: true }));
    }
  });
  setTimeout(async () => {
    ws.send(
      JSON.stringify({ t: 'control', reqId: 'c1', agent: 'probe', action: 'peek', by: 'owner' }),
    );
    await wait(500);
    ws.send(
      JSON.stringify({ t: 'control', reqId: 'c2', agent: 'probe', action: 'restart', by: 'owner' }),
    );
    ws.send(
      JSON.stringify({
        t: 'deliver',
        agent: 'probe',
        msg: {
          id: '999',
          kind: 'human',
          author: 'owner',
          authorId: '1',
          text: 'look at the screenshot',
          channel: 'selftest-work',
          attachments: [
            {
              name: 'shot.png',
              url: 'http://127.0.0.1:8798/shot.png',
              size: 7,
              contentType: 'image/png',
            },
          ],
        },
      }),
    );
  }, 6000);
});

rpc(1, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'claude-code', version: 'x' },
});
await wait(9000);
writeFileSync('/tmp/dh-selftest.txt', 'hello file');
rpc(2, 'tools/call', {
  name: 'discord_post',
  arguments: { text: 'report', files: ['/tmp/dh-selftest.txt'] },
});
await wait(1500);
rpc(3, 'tools/call', { name: 'check_messages', arguments: {} });
await wait(1000);
const inbox = out
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .find((m) => m.id === 3);
results.inbox = inbox?.result?.content?.[0]?.text;
results.downloaded = existsSync(`${process.env.HOME}/.dis-hive/inbox/999/shot.png`);
console.log(JSON.stringify(results, null, 2));
plugin.kill();
wss.close();
http.close();
process.exit(0);
