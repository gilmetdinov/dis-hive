import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Agent sessions that dis-hive launches itself: in the background, in tmux, with no human at a
 * terminal. The lead creates them (departments) or the host service on a button press in Discord.
 * The `~/.dis-hive/departments.json` registry survives a reboot: from it a session is restarted
 * with the same conversation and brought up after the computer starts.
 */

export type SessionHarness = 'claude' | 'codex';

export interface ManagedSession {
  project: string;
  name: string;
  role: string;
  /**
   * Department where this session is one of the staff; absent: the session is its own department.
   */
  dept?: string;
  model: string;
  /** Effort (`--effort` for Claude, model_reasoning_effort for Codex); empty: default. */
  effort?: string;
  /** tmux session name. */
  session: string;
  /** Claude conversation id (--session-id / --resume). Empty for Codex. */
  sessionId: string;
  cwd: string;
  /** Claude channel: `server:dis-hive` or `plugin:dis-hive@dis-hive`. */
  channel: string;
  env: Record<string, string>;
  startedAt: string;
  harness?: SessionHarness;
  /** Switched off by a human: not brought up after a reboot. */
  stopped?: boolean;
  /** dis-hive MCP config for folders where it isn't set up (JSON for --mcp-config). */
  mcpConfig?: string;
  /** Extra Claude Code settings (JSON for --settings): dis-hive status line and compaction note. */
  settings?: string;
  /** Plugin with dis-hive skills for Claude (`--plugin-dir`): how to work in a department. */
  pluginDir?: string;
  /** The project's main agent (lead), not a department staff member. */
  lead?: boolean;
  /** Briefing at launch (first task); the post-compaction note reminds what to do from it. */
  brief?: string;
  /**
   * Claude context auto-compaction threshold, tokens (`--autocompact`); empty: AUTOCOMPACT_DEFAULT.
   */
  autoCompact?: number;
  /**
   * Worktrees of the folder's repository at launch time (paths). When a department closes, it shows
   * which worktrees appeared during it; absent: not git, or the record predates this snapshot.
   */
  worktreeBase?: string[];
}

/** Default auto-compaction threshold, tokens; Claude itself won't exceed the model window. */
export const AUTOCOMPACT_DEFAULT = 400_000;
/** Claude Code rejects a lower threshold (`--autocompact`: at least 100k). */
export const AUTOCOMPACT_MIN = 100_000;
/** Plugin launch flag for the SessionStart hook after compaction: `dis-hive-mcp.mjs --recap`. */
export const RECAP_FLAG = '--recap';

/** Auto-compaction threshold from settings; an unsuitable value means the default. */
export function autoCompactWindow(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= AUTOCOMPACT_MIN
    ? value
    : AUTOCOMPACT_DEFAULT;
}

/** Claude Code transcript folder for a working directory. */
export function claudeProjectDir(cwd: string, home = homedir()): string {
  return join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

/**
 * When the session's current process started (ms): tmux survives a restart, the process doesn't.
 */
export function processStartedAt(session: string, now = Date.now()): number | undefined {
  const pid = spawnSync('tmux', ['list-panes', '-t', `=${session}`, '-F', '#{pane_pid}'], {
    encoding: 'utf8',
  }).stdout?.split('\n')[0];
  if (!pid || !/^\d+$/.test(pid)) return undefined;
  const etime = spawnSync('ps', ['-o', 'etime=', '-p', pid], { encoding: 'utf8' }).stdout;
  const seconds = parseEtime(etime ?? '');
  return seconds === undefined ? undefined : now - seconds * 1000;
}

/** `[[dd-]hh:]mm:ss` from ps → seconds. */
export function parseEtime(text: string): number | undefined {
  const m = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!m) return undefined;
  const [days, hours, minutes, seconds] = m.slice(1).map((v) => Number(v ?? 0));
  return (days ?? 0) * 86_400 + (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

/**
 * The "how to work in a DisHive department" skill (ships with the plugin; the briefing cites it).
 */
export const DEPARTMENT_SKILL = 'dishive-department';

/** DISHIVE_REGISTRY: for the test stand, a separate registry, not the working one. */
export const REGISTRY_FILE =
  process.env['DISHIVE_REGISTRY'] ?? join(homedir(), '.dis-hive', 'departments.json');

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

/**
 * Whether the folder has its own dis-hive in Claude Code MCP (local ~/.claude.json or .mcp.json).
 */
export function folderHasDisHive(cwd: string, home = homedir()): boolean {
  try {
    const mcp = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    if (mcp.mcpServers?.['dis-hive']) return true;
  } catch {
    // no .mcp.json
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

/** Project folder where Claude Code has dis-hive connected with this config. */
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
    // no ~/.claude.json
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
  // Test stand: sessions write notes and limits into its directory, not the working ~/.dis-hive.
  if (process.env['DISHIVE_REGISTRY']) all['DISHIVE_REGISTRY'] = process.env['DISHIVE_REGISTRY'];
  if (dep.harness === 'codex') all['DISHIVE_WAKE'] = '1';
  for (const [key, value] of Object.entries(all)) if (value) out.push('-e', `${key}=${value}`);
  return out;
}

/** TOML string for `codex -c`. */
function toml(value: string): string {
  return JSON.stringify(value);
}

/**
 * Codex model context window from its model cache (`~/.codex/models_cache.json`) or config.toml.
 */
function codexContextWindow(model: string, home: string): number | undefined {
  try {
    let slug = model;
    if (!slug) {
      const config = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
      slug = /^model\s*=\s*"([^"]+)"/m.exec(config)?.[1] ?? '';
    }
    const cache = JSON.parse(readFileSync(join(home, '.codex', 'models_cache.json'), 'utf8')) as {
      models?: Array<{ slug?: string; context_window?: number }>;
    };
    return cache.models?.find((m) => m.slug === slug)?.context_window;
  } catch {
    return undefined;
  }
}

/**
 * Auto-compaction threshold for Codex (`model_auto_compact_token_limit`). Codex model windows are
 * below 400K, and a threshold above the window wouldn't fire before overflow, so we pass it only
 * when below the model's own threshold (90% of the window); otherwise Codex's default stays.
 */
export function codexCompactLimit(dep: ManagedSession, home = homedir()): number | undefined {
  const limit = autoCompactWindow(dep.autoCompact);
  const window = codexContextWindow(dep.model, home);
  return window !== undefined && limit < Math.floor(window * 0.9) ? limit : undefined;
}

/** Launch command. `mode`: new session, resume of the same conversation, or fork of another. */
export function sessionCommand(
  dep: ManagedSession,
  mode: { kind: 'new' } | { kind: 'resume' } | { kind: 'fork'; from: string },
  prompt: string,
  mcpServer?: { command: string; args: string[] },
): string[] {
  if (dep.harness === 'codex') {
    const cmd = ['codex'];
    if (dep.model) cmd.push('--model', dep.model);
    if (dep.effort)
      cmd.push('-c', `model_reasoning_effort=${toml(dep.effort === 'max' ? 'xhigh' : dep.effort)}`);
    const compact = codexCompactLimit(dep);
    if (compact) cmd.push('-c', `model_auto_compact_token_limit=${compact}`);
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
    // The channel flag goes first: it takes several values.
    '--dangerously-load-development-channels',
    dep.channel,
    '--permission-mode',
    'auto',
  ];
  if (dep.model) cmd.push('--model', dep.model);
  if (dep.effort) cmd.push('--effort', dep.effort);
  if (dep.mcpConfig) cmd.push('--mcp-config', dep.mcpConfig);
  // Compaction threshold: the flag beats user settings; Claude Code won't raise it above the
  // window.
  cmd.push('--autocompact', String(autoCompactWindow(dep.autoCompact)));
  if (dep.settings) cmd.push('--settings', dep.settings);
  if (dep.pluginDir) cmd.push('--plugin-dir', dep.pluginDir);
  if (mode.kind === 'resume') cmd.push('--resume', dep.sessionId);
  else if (mode.kind === 'fork')
    cmd.push('--resume', mode.from, '--fork-session', '--session-id', dep.sessionId);
  else cmd.push('--session-id', dep.sessionId);
  cmd.push(prompt);
  return cmd;
}

/**
 * We confirm the dev channel start screen ("I am using this for local development") ourselves:
 * it is dis-hive itself being loaded. Other questions (folder trust, permissions) reach the human
 * as a card in Discord.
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
      log(`${session}: dev channel confirmed`);
      return;
    }
    if (Date.now() < deadline) setTimeout(tick, 1000).unref();
  };
  setTimeout(tick, 1500).unref();
}

/** Start (or restart in place) a session in tmux. */
export function startSession(
  dep: ManagedSession,
  command: string[],
  log: (text: string) => void = () => undefined,
): void {
  if (!hasTmux()) throw new Error('tmux is required (macOS/Linux: brew install tmux)');
  if (sessionAlive(dep.session))
    // respawn-pane is run by the tmux server: the old process is killed, a new one starts in place.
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
  'You were restarted from Discord. Continue where you left off; briefly tell people in Discord what you are on.';

/**
 * Restart: Claude keeps the conversation (--resume), Codex gets a new session with the same role.
 */
export function relaunchSession(
  dep: ManagedSession,
  mcpServer?: { command: string; args: string[] },
  log: (text: string) => void = () => undefined,
): void {
  const mode = dep.harness === 'codex' ? { kind: 'new' as const } : { kind: 'resume' as const };
  const prompt =
    dep.harness === 'codex'
      ? `${RESTART_PROMPT} You are the dis-hive agent "${dep.name}": messages arrive through the wait_for_messages tool — call it.`
      : RESTART_PROMPT;
  startSession(dep, sessionCommand(dep, mode, prompt, mcpServer), log);
}

export function stopSession(dep: ManagedSession): void {
  if (sessionAlive(dep.session)) tmux(['kill-session', '-t', `=${dep.session}`]);
}

/**
 * `--settings` for dis-hive sessions: the status line (it saves subscription limits, see usage.ts)
 * and the SessionStart hook after compaction, which returns role and task to the agent (recap.ts).
 * It adds to the human's settings in ~/.claude/settings.json rather than replacing them.
 */
export function agentSettings(self: { command: string; args: string[] }): string {
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  const run = (flag: string) => [self.command, ...self.args, flag].map(quote).join(' ');
  return JSON.stringify({
    statusLine: { type: 'command', command: run('--statusline') },
    hooks: {
      SessionStart: [
        { matcher: 'compact', hooks: [{ type: 'command', command: run(RECAP_FLAG), timeout: 10 }] },
      ],
    },
  });
}

/**
 * Registry record with current launch settings: old sessions get the hook and threshold on restart.
 */
export function refreshedSession(
  dep: ManagedSession,
  self: { command: string; args: string[] },
  autoCompact?: number,
  pluginDir?: string,
): ManagedSession {
  const next = { ...dep, ...(autoCompact === undefined ? {} : { autoCompact }) };
  return dep.harness === 'codex'
    ? next
    : { ...next, settings: agentSettings(self), ...(pluginDir ? { pluginDir } : {}) };
}

/** A new registry record (not launched yet). */
export function newSession(fields: {
  project: string;
  name: string;
  role?: string;
  dept?: string;
  model?: string;
  effort?: string;
  harness?: SessionHarness;
  cwd: string;
  channel?: string;
  env: Record<string, string>;
  mcpConfig?: string;
  settings?: string;
  lead?: boolean;
  brief?: string;
  autoCompact?: number;
}): ManagedSession {
  return {
    project: fields.project,
    name: fields.name,
    role: fields.role ?? fields.name,
    ...(fields.dept ? { dept: fields.dept } : {}),
    model: fields.model ?? '',
    ...(fields.effort ? { effort: fields.effort } : {}),
    session: sessionName(fields.project, fields.name),
    sessionId: fields.harness === 'codex' ? '' : randomUUID(),
    cwd: fields.cwd,
    channel: fields.channel ?? 'server:dis-hive',
    env: fields.env,
    startedAt: new Date().toISOString(),
    harness: fields.harness ?? 'claude',
    ...(fields.mcpConfig ? { mcpConfig: fields.mcpConfig } : {}),
    ...(fields.settings ? { settings: fields.settings } : {}),
    ...(fields.lead ? { lead: true } : {}),
    ...(fields.brief ? { brief: fields.brief } : {}),
    ...(fields.autoCompact === undefined ? {} : { autoCompact: fields.autoCompact }),
  };
}
