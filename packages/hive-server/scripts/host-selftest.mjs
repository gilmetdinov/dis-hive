/* global console, process, setTimeout, URL */
// Host service test stand: a fake Hub on 8797, the real `dis-hive-mcp.mjs --host` and a real
// Claude (haiku) in tmux. Checks: hello with host, sessions, launch → agent connected,
// shutdown, forget. Run: node scripts/host-selftest.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

const dir = process.argv[2] ?? '/tmp/dh-host-selftest';
const cwd = process.argv[3] ?? process.cwd();
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, 'selftest.json'),
  JSON.stringify({ hubUrl: 'ws://127.0.0.1:8797', token: 'dh_selftest_token_123456' }),
);
const plugin = new URL('../../plugin/dist/dis-hive-mcp.mjs', import.meta.url).pathname;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const wss = new WebSocketServer({ port: 8797, host: '127.0.0.1' });
let host;
const seen = { sessions: [], agentHello: false, status: undefined, dialogs: [] };
const pending = new Map();
const control = (action, agent, target) =>
  new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2);
    pending.set(reqId, resolve);
    host.send(JSON.stringify({ t: 'control', reqId, agent, action, by: 'selftest', target }));
  });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.t === 'hello') {
      if (m.host) {
        host = ws;
        log('host hello', JSON.stringify(m.host));
      } else {
        seen.agentHello = true;
        log('agent hello', m.agents.map((a) => `${a.name} persistent=${a.persistent}`).join(','));
      }
      ws.send(
        JSON.stringify({
          t: 'welcome',
          v: 1,
          project: 'selftest',
          user: { id: '1', name: 'owner' },
          agents: (m.agents ?? []).map((a) => a.name),
        }),
      );
    } else if (m.t === 'sessions') {
      seen.sessions = m.sessions;
      for (const s of m.sessions) if (s.dialog) seen.dialogs.push(s.dialog);
      log('sessions', JSON.stringify(m.sessions).slice(0, 300));
    } else if (m.t === 'status') {
      seen.status = m.agents[0];
    } else if (m.t === 'usage') log('usage', JSON.stringify(m.accounts).slice(0, 300));
    else if (m.t === 'control_result') {
      pending.get(m.reqId)?.(m);
      pending.delete(m.reqId);
    }
  });
});
const proc = spawn('node', [plugin, '--host'], {
  env: { ...process.env, DISHIVE_HOST_DIR: dir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
proc.stdout.on('data', (d) => process.stdout.write(`  host: ${d}`));
proc.stderr.on('data', (d) => process.stdout.write(`  host!: ${d}`));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (why) => {
  log('FAIL', why);
  proc.kill();
  process.exit(1);
};
await wait(3000);
if (!host) fail('host did not connect');
const r1 = await control(
  'launch',
  'probe-host',
  JSON.stringify({
    name: 'probe-host',
    harness: 'claude',
    model: 'haiku',
    cwd,
    task: 'Do nothing, just wait.',
  }),
);
log('launch →', JSON.stringify(r1));
if (!r1.ok) fail('launch');
let answered = false;
for (let i = 0; i < 50 && !(seen.agentHello && seen.status); i += 1) {
  await wait(1500);
  const dialog = seen.sessions.find((x) => x.name === 'probe-host')?.dialog;
  const yes = dialog?.options.find((o) => /trust/i.test(o.label) && !/no/i.test(o.label));
  if (dialog && yes && !answered) {
    answered = true;
    log('dialog:', JSON.stringify(dialog).slice(0, 300));
    log('answer', yes.key, '→', JSON.stringify(await control('key', 'probe-host', yes.key)));
  }
}
log('agent online:', seen.agentHello, 'status:', JSON.stringify(seen.status ?? null).slice(0, 200));
log('dialogs seen:', JSON.stringify(seen.dialogs).slice(0, 300));
let screen = '';
try {
  screen = execFileSync('tmux', ['capture-pane', '-p', '-t', '=dh-selftest-probe-host:'], {
    encoding: 'utf8',
  });
} catch {
  // the session is already gone
}
log(
  'screen tail:\n' +
    screen
      .split('\n')
      .filter((l) => l.trim())
      .slice(-8)
      .join('\n'),
);
const r2 = await control('shutdown', 'probe-host', 'probe-host');
log('shutdown →', JSON.stringify(r2));
await wait(6000);
log('after shutdown running =', seen.sessions.find((s) => s.name === 'probe-host')?.running);
const r3 = await control('forget', 'probe-host', 'probe-host');
log('forget →', JSON.stringify(r3));
await wait(6000);
log('after forget sessions =', JSON.stringify(seen.sessions));
proc.kill();
wss.close();
process.exit(seen.agentHello && r2.ok && r3.ok ? 0 : 1);
