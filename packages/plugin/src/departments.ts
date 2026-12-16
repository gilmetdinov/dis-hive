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
 * Сессия лида — транскрипт этой папки с меткой SESSION_TAG (её несут сообщения канала), кроме
 * отделов-форков: они копируют историю лида вместе с меткой, поэтому их id мы запоминаем при запуске.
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

/** Поднять отдел заново: та же сессия (Claude --resume), тот же tmux. */
export function restartDepartment(name: string): string {
  const dep = findDepartment(name);
  if (!dep) throw new CodedError('seat.notInRegistry', { name });
  relaunch(dep);
  return said('seat.restartingOther', { name }).text;
}

export function relaunch(dep: ManagedSession): void {
  // Настройки запуска (хук после сжатия, порог) обновляем у старых записей реестра.
  const next = refreshedSession({ ...dep, stopped: false }, selfServer());
  upsertSession(next);
  relaunchSession(next, selfServer(), log);
  log(`отдел ${dep.name} перезапущен (${dep.session})`);
}

/** Этот же сервер MCP — для Codex, которому dis-hive передаётся флагами. */
export function selfServer(): { command: string; args: string[] } {
  return { command: process.execPath, args: [process.argv[1] ?? ''] };
}

/** Папка транскриптов Claude Code для cwd: все не [A-Za-z0-9] → «-». */
export const departmentSession = sessionName;
