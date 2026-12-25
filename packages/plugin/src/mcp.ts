/**
 * dis-hive plugin: an MCP server (stdio, JSON-RPC without SDK) inside a Claude Code or Codex
 * session.
 * Connects the session to Hub (WebSocket) as an agent of a Discord project.
 *
 * Claude: Discord messages arrive live through the channel (`claude/channel`) if the session was
 *   started with `--dangerously-load-development-channels plugin:dis-hive@dis-hive` (or
 *   server:dis-hive).
 * Codex and Claude without the channel: messages queue up: `wait_for_messages` / `check_messages`.
 *
 * Environment: DISHIVE_HUB_URL, DISHIVE_TOKEN are required; DISHIVE_AGENT (name),
 * DISHIVE_ROLE (department), DISHIVE_OPEN=1 (accept tasks from other operators).
 */
import { runHost } from './host.js';
import { superviseSelf } from 'hive-server/supervisor';
import { recap, revive, setup, statusline } from './cli-cmds.js';
import { selfServer } from './departments.js';
import { main } from './rpc.js';
import { RECAP_FLAG } from 'hive-server/sessions';

export { CONFIG_FILE, defaultAgentName, hiveMode, rigSeatAgent } from './config.js';
export { departmentSession } from './departments.js';
export { formatDelivered, languageHint, toolName } from './hub-link.js';

if (!process.env['VITEST']) {
  if (process.argv[2] === '--setup')
    void setup(process.argv.slice(3)).then((code) => process.exit(code));
  else if (process.argv[2] === '--revive') {
    revive();
    // Wait out the dev channel startup screens (confirmDevChannel confirms them), then exit.
    setTimeout(() => process.exit(0), 45_000);
  } else if (process.argv[2] === '--statusline') statusline();
  else if (process.argv[2] === RECAP_FLAG) recap();
  else if (process.argv[2] === '--host') {
    // Supervised: if it crashes, restart with growing delay (nothing else restarts the host
    // service).
    if (process.env['DISHIVE_SUPERVISED'] === '1')
      runHost(selfServer(), (text) => console.log(`${new Date().toISOString()} ${text}`));
    else void superviseSelf({ label: 'dis-hive-host', args: ['--host'] });
  } else main();
}
