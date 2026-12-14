import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Сессии агентов, которые dis-hive запускает сам: в фоне, в tmux, без участия человека
 * в терминале. Их заводит лид (отделы) или сервис запуска по кнопке из Discord.
 * Реестр `~/.dis-hive/departments.json` переживает перезагрузку: по нему сессию
 * перезапускают с тем же разговором и поднимают после старта компьютера.
 */

export type SessionHarness = 'claude' | 'codex';

export interface ManagedSession {
  project: string;
  name: string;
  role: string;
  model: string;
  /** Имя tmux-сессии. */
  session: string;
  /** id разговора Claude (--session-id / --resume). У Codex — пусто. */
  sessionId: string;
  cwd: string;
  /** Канал Claude: `server:dis-hive` или `plugin:dis-hive@dis-hive`. */
  channel: string;
  env: Record<string, string>;
  startedAt: string;
  harness?: SessionHarness;
  /** Выключена человеком: после перезагрузки сама не поднимается. */
  stopped?: boolean;
  /** Конфиг MCP dis-hive для папок, где он не настроен (JSON для --mcp-config). */
  mcpConfig?: string;
  /** Доп. настройки Claude Code (JSON для --settings): строка состояния dis-hive — лимиты. */
  settings?: string;
}

export const REGISTRY_FILE = join(homedir(), '.dis-hive', 'departments.json');

export function sessionName(project: string, name: string): string {
  return `dh-${project}-${name}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60);
}

export function readRegistry(file = REGISTRY_FILE): ManagedSession[] {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ManagedSession[];
  } catch {
    return [];
  }
}

export function writeRegistry(list: ManagedSession[], file = REGISTRY_FILE): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
}

export function upsertSession(entry: ManagedSession, file = REGISTRY_FILE): void {
  writeRegistry(
    [
      ...readRegistry(file).filter((d) => !(d.project === entry.project && d.name === entry.name)),
      entry,
    ],
    file,
  );
}

export function removeSession(project: string, name: string, file = REGISTRY_FILE): void {
  writeRegistry(
    readRegistry(file).filter((d) => !(d.project === project && d.name === name)),
    file,
  );
}

function tmux(args: string[]): string {
  return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function hasTmux(): boolean {
  return process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;
}

export function sessionAlive(session: string): boolean {
  return spawnSync('tmux', ['has-session', '-t', `=${session}`]).status === 0;
}

/** Есть ли у папки свой dis-hive в MCP Claude Code (локальный ~/.claude.json или .mcp.json). */
export function folderHasDisHive(cwd: string, home = homedir()): boolean {
  try {
    const mcp = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    if (mcp.mcpServers?.['dis-hive']) return true;
  } catch {
    // нет .mcp.json
  }
  try {
    const cfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
      mcpServers?: Record<string, unknown>;
    };
    return Boolean(cfg.projects?.[cwd]?.mcpServers?.['dis-hive'] ?? cfg.mcpServers?.['dis-hive']);
  } catch {
    return false;
  }
}

/** Папка проекта, к которой в Claude Code подключён dis-hive с этим конфигом. */
export function folderForConfig(configPath: string, home = homedir()): string | undefined {
  try {
    const cfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, { mcpServers?: Record<string, { env?: Record<string, string> }> }>;
    };
    for (const [dir, project] of Object.entries(cfg.projects ?? {}))
      if (
        project.mcpServers?.['dis-hive']?.env?.['DISHIVE_CONFIG'] === configPath &&
        existsSync(dir)
      )
        return dir;
  } catch {
    // нет ~/.claude.json
  }
  return undefined;
}

function envArgs(dep: ManagedSession): string[] {
  const out: string[] = [];
  const all: Record<string, string> = {
    ...dep.env,
    DISHIVE_SESSION_ID: dep.sessionId,
    DISHIVE_MANAGED: '1',
  };
  if (dep.harness === 'codex') all['DISHIVE_WAKE'] = '1';
  for (const [key, value] of Object.entries(all)) if (value) out.push('-e', `${key}=${value}`);
  return out;
}

/** TOML-строка для `codex -c`. */
function toml(value: string): string {
  return JSON.stringify(value);
}

/** Команда запуска. `mode`: новая сессия, продолжение того же разговора или форк чужого. */
export function sessionCommand(
  dep: ManagedSession,
  mode: { kind: 'new' } | { kind: 'resume' } | { kind: 'fork'; from: string },
  prompt: string,
  mcpServer?: { command: string; args: string[] },
): string[] {
  if (dep.harness === 'codex') {
    const cmd = ['codex'];
    if (dep.model) cmd.push('--model', dep.model);
    if (mcpServer) {
      const env = Object.entries({ ...dep.env, DISHIVE_WAKE: '1' })
        .map(([k, v]) => `${k}=${toml(v)}`)
        .join(',');
      cmd.push(
        '-c',
        `mcp_servers.dis-hive.command=${toml(mcpServer.command)}`,
        '-c',
        `mcp_servers.dis-hive.args=[${mcpServer.args.map(toml).join(',')}]`,
        '-c',
        `mcp_servers.dis-hive.env={${env}}`,
      );
    }
    cmd.push(prompt);
    return cmd;
  }
  const cmd = [
    'claude',
    // Флаг канала первым — он принимает несколько значений.
    '--dangerously-load-development-channels',
    dep.channel,
    '--permission-mode',
    'auto',
  ];
  if (dep.model) cmd.push('--model', dep.model);
  if (dep.mcpConfig) cmd.push('--mcp-config', dep.mcpConfig);
  if (dep.settings) cmd.push('--settings', dep.settings);
  if (mode.kind === 'resume') cmd.push('--resume', dep.sessionId);
  else if (mode.kind === 'fork')
    cmd.push('--resume', mode.from, '--fork-session', '--session-id', dep.sessionId);
  else cmd.push('--session-id', dep.sessionId);
  cmd.push(prompt);
  return cmd;
}

/**
 * Стартовый экран dev-канала («I am using this for local development») подтверждаем сами:
 * это загрузка самого dis-hive. Остальные вопросы (доверие папке, разрешения) приходят
 * человеку в Discord карточкой.
 */
export function confirmDevChannel(
  session: string,
  log: (text: string) => void = () => undefined,
  deadline = Date.now() + 40_000,
): void {
  const tick = () => {
    let screen = '';
    try {
      screen = tmux(['capture-pane', '-p', '-t', session]);
    } catch {
      return;
    }
    if (/I am using this for local development/.test(screen)) {
      tmux(['send-keys', '-t', session, 'Enter']);
      log(`${session}: подтверждён dev-канал`);
      return;
    }
    if (Date.now() < deadline) setTimeout(tick, 1000).unref();
  };
  setTimeout(tick, 1500).unref();
}

/** Запустить (или перезапустить на месте) сессию в tmux. */
export function startSession(
  dep: ManagedSession,
  command: string[],
  log: (text: string) => void = () => undefined,
): void {
  if (!hasTmux()) throw new Error('нужен tmux (macOS/Linux: brew install tmux)');
  if (sessionAlive(dep.session))
    // respawn-pane выполняет сервер tmux: старый процесс убивается, новый стартует в той же сессии.
    tmux(['respawn-pane', '-k', '-t', dep.session, '-c', dep.cwd, ...envArgs(dep), ...command]);
  else
    tmux([
      'new-session',
      '-d',
      '-s',
      dep.session,
      '-x',
      '200',
      '-y',
      '50',
      '-c',
      dep.cwd,
      ...envArgs(dep),
      ...command,
    ]);
  if (dep.harness !== 'codex') confirmDevChannel(dep.session, log);
}

export const RESTART_PROMPT =
  'Тебя перезапустили из Discord. Продолжай с того места, где остановился; коротко отпишись в Discord, на чём ты.';

/** Перезапуск: Claude — тот же разговор (--resume), Codex — новая сессия с той же ролью. */
export function relaunchSession(
  dep: ManagedSession,
  mcpServer?: { command: string; args: string[] },
  log: (text: string) => void = () => undefined,
): void {
  const mode = dep.harness === 'codex' ? { kind: 'new' as const } : { kind: 'resume' as const };
  const prompt =
    dep.harness === 'codex'
      ? `${RESTART_PROMPT} Ты агент dis-hive «${dep.name}»: сообщения приходят через инструмент wait_for_messages — вызови его.`
      : RESTART_PROMPT;
  startSession(dep, sessionCommand(dep, mode, prompt, mcpServer), log);
}

export function stopSession(dep: ManagedSession): void {
  if (sessionAlive(dep.session)) tmux(['kill-session', '-t', `=${dep.session}`]);
}

/** `--settings` с строкой состояния dis-hive: она сохраняет лимиты подписки (см. usage.ts). */
export function statuslineSettings(self: { command: string; args: string[] }): string {
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return JSON.stringify({
    statusLine: {
      type: 'command',
      command: [self.command, ...self.args, '--statusline'].map(quote).join(' '),
    },
  });
}

/** Новая запись реестра (ещё не запущенная). */
export function newSession(fields: {
  project: string;
  name: string;
  role?: string;
  model?: string;
  harness?: SessionHarness;
  cwd: string;
  channel?: string;
  env: Record<string, string>;
  mcpConfig?: string;
  settings?: string;
}): ManagedSession {
  return {
    project: fields.project,
    name: fields.name,
    role: fields.role ?? fields.name,
    model: fields.model ?? '',
    session: sessionName(fields.project, fields.name),
    sessionId: fields.harness === 'codex' ? '' : randomUUID(),
    cwd: fields.cwd,
    channel: fields.channel ?? 'server:dis-hive',
    env: fields.env,
    startedAt: new Date().toISOString(),
    harness: fields.harness ?? 'claude',
    ...(fields.mcpConfig ? { mcpConfig: fields.mcpConfig } : {}),
    ...(fields.settings ? { settings: fields.settings } : {}),
  };
}
