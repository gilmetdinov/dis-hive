/**
 * dis-hive плагин: MCP-сервер (stdio, JSON-RPC без SDK) внутри сессии Claude Code или Codex.
 * Подключает сессию к Hub (WebSocket) как агента проекта Discord.
 *
 * Claude: сообщения из Discord приходят вживую через канал (`claude/channel`), если сессия
 *   запущена с `--dangerously-load-development-channels plugin:dis-hive@dis-hive` (или server:dis-hive).
 * Codex и Claude без канала: сообщения копятся во входящих — `wait_for_messages` / `check_messages`.
 *
 * Окружение: DISHIVE_HUB_URL, DISHIVE_TOKEN — обязательные; DISHIVE_AGENT (имя),
 * DISHIVE_ROLE (департамент), DISHIVE_OPEN=1 (принимать задачи от других операторов).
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
    // Подождать стартовые экраны dev-канала (их подтверждает confirmDevChannel), потом выйти.
    setTimeout(() => process.exit(0), 45_000);
  } else if (process.argv[2] === '--statusline') statusline();
  else if (process.argv[2] === RECAP_FLAG) recap();
  else if (process.argv[2] === '--host') {
    // Под присмотром: упал — поднимается с нарастающей паузой (никто другой сервис запуска не перезапустит).
    if (process.env['DISHIVE_SUPERVISED'] === '1')
      runHost(selfServer(), (text) => console.log(`${new Date().toISOString()} ${text}`));
    else void superviseSelf({ label: 'dis-hive-host', args: ['--host'] });
  } else main();
}
