import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ServerMessage } from 'hive-server/wire';
import { recapHook } from 'hive-server/recap';
import { recordClaudeStatusline, statuslineText } from 'hive-server/usage';
import { readRegistry, sessionAlive } from 'hive-server/sessions';
import { relaunch } from './departments.js';
import { CONFIG_FILE, type FileConfig } from './config.js';

/** `--revive`: поднять отделы из реестра, чьих tmux-сессий нет (после перезагрузки машины). */
export function revive(): void {
  for (const dep of readRegistry()) {
    if (dep.stopped || sessionAlive(dep.session)) continue;
    try {
      relaunch(dep);
      console.log(`${dep.project}/${dep.name}: started`);
    } catch (error) {
      console.error(
        `${dep.project}/${dep.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * `--statusline`: строка состояния Claude Code для сессий, запущенных dis-hive. Сохраняет
 * лимиты подписки (их Claude Code передаёт сюда сам) и показывает собственную строку
 * состояния человека, если она настроена в ~/.claude/settings.json.
 */
export function statusline(): void {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => (raw += chunk));
  process.stdin.on('end', () => {
    let input: unknown = null;
    try {
      input = JSON.parse(raw);
      recordClaudeStatusline(input);
    } catch {
      // не JSON — просто ничего не сохраняем
    }
    let own: string | undefined;
    try {
      const settings = JSON.parse(
        readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'),
      ) as { statusLine?: { command?: string } };
      own = settings.statusLine?.command;
    } catch {
      // своих настроек нет
    }
    if (own && !own.includes('--statusline')) {
      const result = spawnSync('sh', ['-c', own], { input: raw, encoding: 'utf8', timeout: 5000 });
      process.stdout.write(result.stdout ?? '');
      return;
    }
    process.stdout.write(statuslineText(input));
  });
}

/**
 * `--recap`: хук SessionStart после сжатия контекста (подключён через `--settings`, см. recap.ts).
 * Печатает агенту памятку; при любой ошибке молча выходит с кодом 0, чтобы не сломать сессию.
 */
export function recap(): void {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => (raw += chunk));
  setTimeout(() => process.exit(0), 8_000).unref();
  process.stdin.on('end', () => {
    try {
      process.stdout.write(recapHook(raw, process.env));
    } catch {
      // памятка не обязательна
    }
    process.exit(0);
  });
}

export function setup(argv: string[]): void {
  const [url, token] = argv;
  const flag = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  if (!url || !token || !/^wss?:\/\//.test(url)) {
    console.error(
      'usage: node dis-hive-mcp.mjs --setup <wss://hub-address> <token> [--agent name] [--role department] [--open]',
    );
    process.exit(2);
  }
  const config: FileConfig = { hubUrl: url, token };
  const agent = flag('--agent');
  const role = flag('--role');
  if (agent) config.agent = agent.toLowerCase();
  if (role) config.role = role.toLowerCase();
  if (argv.includes('--open')) {
    config.open = true;
    console.warn(
      "dis-hive: --open — other operators of the project will be able to give tasks to your agent. On a Claude/ChatGPT subscription this may violate the provider's terms (accounts are not shared with others); use an API key for shared agents.",
    );
  }
  mkdirSync(join(homedir(), '.dis-hive'), { recursive: true });
  writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  console.log(`dis-hive: settings saved to ${CONFIG_FILE}`);
  void checkHub(url, token);
}

/** Проверка из `--setup`: Hub отвечает и принимает токен. */
async function checkHub(url: string, token: string): Promise<void> {
  const socket = new WebSocket(url);
  const timer = setTimeout(() => {
    console.error('dis-hive: Hub did not answer within 15 s — check the address');
    process.exit(1);
  }, 15_000);
  socket.addEventListener('open', () =>
    socket.send(
      JSON.stringify({
        t: 'hello',
        v: 1,
        token,
        agents: [{ name: 'setup-check', harness: 'other', open: false }],
      }),
    ),
  );
  socket.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data)) as ServerMessage;
    if (msg.t === 'welcome') {
      console.log(
        `dis-hive: Hub accepted the token — project ${msg.project}, user ${msg.user.name}`,
      );
      clearTimeout(timer);
      socket.close();
      process.exit(0);
    }
  });
  socket.addEventListener('close', (event) => {
    if (event.code === 4003) {
      console.error(`dis-hive: Hub rejected the token (${event.reason})`);
      process.exit(1);
    }
  });
  socket.addEventListener('error', () => {
    console.error(`dis-hive: cannot reach ${url}`);
    process.exit(1);
  });
}
