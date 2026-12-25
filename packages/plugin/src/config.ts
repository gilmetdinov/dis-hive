import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export const VERSION = '0.1.0';

/**
 * Settings: environment variables override ~/.dis-hive/plugin.json (%USERPROFILE%\.dis-hive
 * on Windows). The file is written by `node dis-hive-mcp.mjs --setup <hub-url> [--agent name]
 * [--role department]` (token via stdin or DISHIVE_TOKEN, not an argument: arguments show in the
 * process list), to avoid fiddling with environment variables across OSes and harnesses.
 */
export const CONFIG_FILE =
  process.env['DISHIVE_CONFIG'] ?? join(homedir(), '.dis-hive', 'plugin.json');

export interface FileConfig {
  hubUrl?: string;
  token?: string;
  agent?: string;
  role?: string;
  open?: boolean;
}

function readFileConfig(): FileConfig {
  try {
    return existsSync(CONFIG_FILE)
      ? (JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as FileConfig)
      : {};
  } catch {
    return {};
  }
}

const fileConfig = readFileConfig();

export const env: Record<string, string | undefined> = {
  ...process.env,
  DISHIVE_HUB_URL: process.env['DISHIVE_HUB_URL'] ?? fileConfig.hubUrl,
  DISHIVE_TOKEN: process.env['DISHIVE_TOKEN'] ?? fileConfig.token,
  DISHIVE_AGENT: process.env['DISHIVE_AGENT'] ?? fileConfig.agent,
  DISHIVE_ROLE: process.env['DISHIVE_ROLE'] ?? fileConfig.role,
  DISHIVE_OPEN: process.env['DISHIVE_OPEN'] ?? (fileConfig.open ? '1' : undefined),
};

/** This session's tag in channel messages: the lead finds its transcript by it, to fork it. */
export const SESSION_TAG = randomUUID().slice(0, 8);

/** Department sessions started here (their transcripts copy the lead's history, so skip them). */
export const CHILDREN_FILE = join(homedir(), '.dis-hive', 'children.json');

/** Department registry: the ♻️ button restarts a department from it (and after a reboot). */
export const STARTED_AT = Date.now();

export const HUB_URL = env['DISHIVE_HUB_URL'] ?? '';

export const TOKEN = env['DISHIVE_TOKEN'] ?? '';

export function log(message: string): void {
  process.stderr.write(`[dis-hive] ${message}\n`);
}

/**
 * OpenRig seat name from the tmux session name (`orch-lead@tl` → `orch-lead.tl`, as rig-adapter).
 */
export function rigSeatAgent(session: string): string | undefined {
  const match = /^([a-z0-9][a-z0-9-]*)@([a-z0-9][a-z0-9-]*)$/i.exec(session.trim());
  return match ? `${match[1]}.${match[2]}`.toLowerCase().slice(0, 40) : undefined;
}

/** A session inside an OpenRig seat: the plugin is the seat agent's "hands", not a new agent. */
export function detectRigSeat(): string | undefined {
  if (!process.env['TMUX'] || env['DISHIVE_AGENT']) return undefined;
  try {
    const session = execFileSync('tmux', ['display-message', '-p', '#S'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    return rigSeatAgent(session);
  } catch {
    return undefined;
  }
}

/**
 * Who started us. dis-hive lives only in its own sessions:
 * - `studio`: dis-hive started the session (host service, department in DISHIVE_AGENT):
 *   all studio rules apply;
 * - `member`: a person connected the session: installed plugin (Claude/Codex) or
 *   DISHIVE_JOIN=1; Discord tools and basic rules, no budget/grants/review;
 * - `off`: everything else: a plain session in a folder where dis-hive is configured locally
 *   (terminal, Desktop, Codex, OpenRig). Empty server: no instructions, no tools, no Hub.
 */
export function hiveMode(e: NodeJS.ProcessEnv, script = ''): 'studio' | 'member' | 'off' {
  if (e['DISHIVE_AGENT']) return 'studio';
  if (e['DISHIVE_JOIN'] === '1' || /[\\/]server[\\/]dis-hive-mcp\.mjs$/.test(script))
    return 'member';
  return 'off';
}

export function defaultAgentName(h: string, cwd: string): string {
  const base = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${h}-${base || 'session'}`.slice(0, 40);
}

/** Key of the post-compaction reminder: the Claude conversation id set by the host service. */
export const RECAP_KEY = process.env['DISHIVE_SESSION_ID'];

export type Json = Record<string, unknown>;
