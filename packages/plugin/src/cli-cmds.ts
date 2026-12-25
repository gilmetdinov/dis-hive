import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type ServerMessage } from 'hive-server/wire';
import { checkHubUrl } from 'hive-server/hub-url';
import { recapHook } from 'hive-server/recap';
import { recordClaudeStatusline, statuslineText } from 'hive-server/usage';
import { readRegistry, sessionAlive } from 'hive-server/sessions';
import { relaunch } from './departments.js';
import { CONFIG_FILE, type FileConfig } from './config.js';

/** `--revive`: bring up registry departments whose tmux sessions are gone (after a reboot). */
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
 * `--statusline`: the Claude Code status line for sessions started by dis-hive. Saves the
 * subscription limits (Claude Code passes them in here itself) and shows the person's own
 * status line, if one is configured in ~/.claude/settings.json.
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
      // not JSON: just save nothing
    }
    let own: string | undefined;
    try {
      const settings = JSON.parse(
        readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'),
      ) as { statusLine?: { command?: string } };
      own = settings.statusLine?.command;
    } catch {
      // no settings of their own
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
 * `--recap`: the SessionStart hook after compaction (wired via `--settings`, see recap.ts).
 * Prints a reminder for the agent; on any error exits silently with 0 so the session survives.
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
      // the reminder is optional
    }
    process.exit(0);
  });
}

const SETUP_USAGE =
  'usage: node dis-hive-mcp.mjs --setup <wss://hub-address> [--agent name] [--role department] [--open]\n' +
  'The token is read from the DISHIVE_TOKEN environment variable or from stdin, e.g.\n' +
  '  echo dh_YOURTOKEN | node dis-hive-mcp.mjs --setup wss://hub-address --agent name\n' +
  '(run without a pipe in a terminal, it asks for the token with hidden input).';

export interface SetupArgs {
  url: string;
  agent?: string;
  role?: string;
  open: boolean;
}

/**
 * Parses `--setup`: address and flags; no token on the command line (the process list shows it).
 */
export function parseSetupArgs(argv: string[]): SetupArgs {
  const out: SetupArgs = { url: '', open: false };
  let url: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--open') out.open = true;
    else if (arg === '--agent' || arg === '--role') {
      const value = argv[(i += 1)];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value\n${SETUP_USAGE}`);
      if (arg === '--agent') out.agent = value.toLowerCase();
      else out.role = value.toLowerCase();
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}\n${SETUP_USAGE}`);
    else if (url === undefined) url = arg;
    else
      throw new Error(
        'The token must not be passed on the command line: it would be visible to every user in the process list. ' +
          `Pass it through stdin or the DISHIVE_TOKEN environment variable.\n${SETUP_USAGE}`,
      );
  }
  if (!url) throw new Error(`the Hub address is missing\n${SETUP_USAGE}`);
  out.url = checkHubUrl(url);
  return out;
}

export interface SetupIo {
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadStream;
  /** Where to write the prompt when the token is typed in a terminal. */
  prompt: (text: string) => void;
  configFile: string;
  /** Hub check; replaced in tests. */
  check: (url: string, token: string) => Promise<number>;
}

/**
 * Token: DISHIVE_TOKEN, otherwise stdin (from a pipe: all of it; from a terminal: hidden input).
 */
export async function readToken(io: Pick<SetupIo, 'env' | 'stdin' | 'prompt'>): Promise<string> {
  const fromEnv = io.env['DISHIVE_TOKEN']?.trim();
  if (fromEnv) return fromEnv;
  const { stdin } = io;
  if (stdin.isTTY) {
    io.prompt('Token (input is hidden): ');
    return readHidden(stdin, io.prompt);
  }
  stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of stdin) raw += String(chunk);
  return raw.trim().split(/\s+/)[0] ?? '';
}

function readHidden(stdin: NodeJS.ReadStream, prompt: (text: string) => void): Promise<string> {
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          prompt('\n');
          resolve(value.trim());
          return;
        }
        if (char === '\u0003') process.exit(130);
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * `--setup`: save address and token to `~/.dis-hive/plugin.json` (0600), check Hub. Returns exit
 * code.
 */
export async function setup(argv: string[], io: Partial<SetupIo> = {}): Promise<number> {
  const env = io.env ?? process.env;
  const configFile = io.configFile ?? CONFIG_FILE;
  let args: SetupArgs;
  try {
    args = parseSetupArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const token = await readToken({
    env,
    stdin: io.stdin ?? process.stdin,
    prompt: io.prompt ?? ((text) => void process.stderr.write(text)),
  });
  if (token.length < 16 || token.length > 256) {
    console.error(`the token is missing or malformed\n${SETUP_USAGE}`);
    return 2;
  }
  const config: FileConfig = { hubUrl: args.url, token };
  if (args.agent) config.agent = args.agent;
  if (args.role) config.role = args.role;
  if (args.open) {
    config.open = true;
    console.warn(
      "dis-hive: --open — other operators of the project will be able to give tasks to your agent. On a Claude/ChatGPT subscription this may violate the provider's terms (accounts are not shared with others); use an API key for shared agents.",
    );
  }
  mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // mode applies only when the file is created: an existing one may have had wider permissions.
  try {
    chmodSync(configFile, 0o600);
  } catch {
    // Windows: permissions come from the user's folder
  }
  console.log(`dis-hive: settings saved to ${configFile}`);
  return (io.check ?? checkHub)(args.url, token);
}

/** The `--setup` check: Hub responds and accepts the token. Returns the exit code. */
function checkHub(url: string, token: string): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      console.error('dis-hive: Hub did not answer within 15 s — check the address');
      resolve(1);
    }, 15_000);
    const done = (code: number) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(code);
    };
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
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      if (msg.t === 'welcome') {
        console.log(
          `dis-hive: Hub accepted the token — project ${msg.project}, user ${msg.user.name}`,
        );
        done(0);
      }
    });
    socket.addEventListener('close', (event) => {
      if (event.code === 4003) {
        console.error(`dis-hive: Hub rejected the token (${event.reason})`);
        done(1);
      }
    });
    socket.addEventListener('error', () => {
      console.error(`dis-hive: cannot reach ${url}`);
      done(1);
    });
  });
}
