import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CodedError, said } from 'hive-server/i18n';
import {
  readRegistry,
  refreshedSession,
  relaunchSession,
  sessionName,
  upsertSession,
  type ManagedSession,
  claudeProjectDir,
} from 'hive-server/sessions';
import { state } from './state.js';
import { CHILDREN_FILE, SESSION_TAG, log } from './config.js';

export function children(): string[] {
  try {
    return JSON.parse(readFileSync(CHILDREN_FILE, 'utf8')) as string[];
  } catch {
    return [];
  }
}

/**
 * The lead's session is this folder's transcript carrying SESSION_TAG (channel messages carry it),
 * except forked departments: they copy the lead's history with the tag, so we record their ids.
 */
export function leadSessionId(): string | undefined {
  const dir = claudeProjectDir(process.cwd());
  if (!existsSync(dir)) return undefined;
  const skip = new Set(children());
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.jsonl') && !skip.has(file.slice(0, -'.jsonl'.length)))
    .map((file) => ({ file, at: statSync(join(dir, file)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 30);
  const needle = `hive_tag=\\"${SESSION_TAG}\\"`;
  for (const { file } of files) {
    if (readFileSync(join(dir, file), 'utf8').includes(needle))
      return file.slice(0, -'.jsonl'.length);
  }
  return undefined;
}

function tmux(args: string[]): string {
  return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function departments(): string[] {
  const prefix = departmentSession(state.welcome?.project ?? 'x', '');
  try {
    return tmux(['ls', '-F', '#{session_name}'])
      .split('\n')
      .filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

export function findDepartment(name: string): ManagedSession | undefined {
  const project = state.welcome?.project;
  return readRegistry().find((d) => d.name === name && (!project || d.project === project));
}

/** Bring a department up again: same session (Claude --resume), same tmux. */
export function restartDepartment(name: string): string {
  const dep = findDepartment(name);
  if (!dep) throw new CodedError('seat.notInRegistry', { name });
  relaunch(dep);
  return said('seat.restartingOther', { name }).text;
}

export function relaunch(dep: ManagedSession): void {
  // Old registry records get their launch settings (compaction hook, threshold) refreshed too.
  const next = refreshedSession({ ...dep, stopped: false }, selfServer());
  upsertSession(next);
  relaunchSession(next, selfServer(), log);
  log(`department ${dep.name} restarted (${dep.session})`);
}

/** This same MCP server, for Codex, which receives dis-hive through flags. */
export function selfServer(): { command: string; args: string[] } {
  return { command: process.execPath, args: [process.argv[1] ?? ''] };
}

/** Claude Code transcript folder for a cwd: everything not [A-Za-z0-9] → "-". */
export const departmentSession = sessionName;
