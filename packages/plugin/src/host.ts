import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  FEATURE_CLOSE_DEPT,
  closeRequestSchema,
  effortSchema,
  launchRequestSchema,
  worktreeRemovalSchema,
  type CloseReport,
  type LaunchRequest,
  type ServerMessage,
} from 'hive-server/wire';
import { listWorktrees, removeConfirmedWorktree } from 'hive-server/worktrees';
import { cleanInbox } from 'hive-server/attachments';
import { hubUrlProblem } from 'hive-server/hub-url';
import { EXIT_CONFIG, describeError, installProcessGuards } from 'hive-server/process-guard';
import { closeDepartment } from './closing.js';
import { installClaudeSkills, installCodexSkills } from './skills.js';
import {
  readClaudeUsage,
  readCodexUsage,
  readSessionCost,
  refreshPlanUsage,
} from 'hive-server/usage';
import { WeekMeter } from 'hive-server/spend';
import {
  CodedError,
  LANGUAGE_NAME_FOR_AGENTS,
  isLanguage,
  said,
  welcomeLanguage,
  type Language,
  type Said,
} from 'hive-server/i18n';
import { rememberLanguage } from 'hive-server/recap';
import { readSubagents } from 'hive-server/subagents';
import { backgroundTasks, chooseOption, cleanScreen, screenDialog } from 'hive-server/terminal';
import { execFileSync } from 'node:child_process';
import {
  folderForConfig,
  folderHasDisHive,
  hasTmux,
  newSession,
  readRegistry,
  refreshedSession,
  relaunchSession,
  removeSession,
  sessionAlive,
  sessionCommand,
  startSession,
  autoCompactWindow,
  stopSession,
  upsertSession,
  type ManagedSession,
  claudeProjectDir,
  processStartedAt,
} from 'hive-server/sessions';

/**
 * Host service (`dis-hive-mcp.mjs --host`): runs on the owner's computer and, on Discord button
 * presses, starts, restarts and stops Claude Code and Codex sessions in the background (tmux).
 * After a reboot it brings up the sessions that were not stopped by hand.
 *
 * Projects come from config files in `~/.dis-hive/*.json` (Hub address and token); the project
 * folder comes from `~/.dis-hive/host.json`, Claude Code settings or the Discord launch form.
 */

/** Config directory; DISHIVE_HOST_DIR is for the test rig. */
const DIR = process.env['DISHIVE_HOST_DIR'] ?? join(homedir(), '.dis-hive');
const HOST_FILE = join(DIR, 'host.json');

interface HostFile {
  /** Project folder by id: where to start agents. */
  folders?: Record<string, string>;
  /** Explicit list of config files; otherwise all ~/.dis-hive/*.json with hubUrl and token. */
  configs?: string[];
  /** Claude auto-compaction threshold, tokens (at least 100000); default 400000. */
  autoCompact?: number;
}

interface ProjectLink {
  config: string;
  hubUrl: string;
  token: string;
  project?: string;
  ws?: WebSocket;
  sessionsKey?: string;
  retry: number;
  /** Hub has sent welcome for the current connection. */
  welcomed?: boolean;
  /** Server language (from welcome and on language change): the agent writes to people in it. */
  language?: Language;
}

type Log = (text: string) => void;

function readHostFile(): HostFile {
  try {
    return JSON.parse(readFileSync(HOST_FILE, 'utf8')) as HostFile;
  } catch {
    return {};
  }
}

function saveFolder(project: string, cwd: string): void {
  const file = readHostFile();
  file.folders = { ...file.folders, [project]: cwd };
  mkdirSync(DIR, { recursive: true });
  writeFileSync(HOST_FILE, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

/** Config files with a Hub address and token: one connection per project. */
export function discoverConfigs(
  dir = DIR,
  onProblem?: (config: string, problem: string) => void,
): Array<{ config: string; hubUrl: string; token: string }> {
  const explicit = readHostFile().configs;
  const files =
    explicit ??
    (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []).map((f) =>
      join(dir, f),
    );
  const seen = new Set<string>();
  const out: Array<{ config: string; hubUrl: string; token: string }> = [];
  for (const config of files) {
    try {
      if (!statSync(config).isFile()) continue;
      const data = JSON.parse(readFileSync(config, 'utf8')) as {
        hubUrl?: unknown;
        token?: unknown;
      };
      if (typeof data.hubUrl !== 'string' || typeof data.token !== 'string') continue;
      // ws:// to another computer would send the token in clear text.
      const problem = hubUrlProblem(data.hubUrl);
      if (problem) {
        onProblem?.(config, problem);
        continue;
      }
      if (seen.has(data.token)) continue;
      seen.add(data.token);
      out.push({ config, hubUrl: data.hubUrl, token: data.token });
    } catch {
      // not our file
    }
  }
  return out;
}

function folderOf(link: ProjectLink): string | undefined {
  const saved = link.project ? readHostFile().folders?.[link.project] : undefined;
  if (saved && existsSync(saved)) return saved;
  return folderForConfig(link.config);
}

function capabilities(link: ProjectLink) {
  const tmux = hasTmux();
  const cwd = folderOf(link);
  return {
    platform: process.platform,
    canLaunch: tmux,
    harnesses: ['claude', 'codex'] as Array<'claude' | 'codex'>,
    features: [FEATURE_CLOSE_DEPT],
    ...(cwd ? { cwd } : {}),
    ...(tmux
      ? {}
      : (() => {
          const why = said(process.platform === 'win32' ? 'host.whyWindows' : 'host.whyNoTmux', {});
          return { why: why.text, whyCode: why.coded };
        })()),
  };
}

function prompt(req: LaunchRequest, project: string, language?: Language): string {
  const who = req.lead
    ? `the lead agent of project ${project}: you take tasks from Discord and, when needed, start departments (spawn_department)`
    : `the agent "${req.role ?? req.name}" of project ${project}`;
  const lines = [
    `You are ${who}. Your name in dis-hive is ${req.name}. You were started from Discord, and people see you only through Discord.`,
    req.harness === 'codex'
      ? 'Take messages with the dis-hive tools wait_for_messages / check_messages and answer with discord_post.'
      : 'Discord messages arrive on their own; answer with the discord_post tool (if it is deferred, load it through ToolSearch).',
    language
      ? `Write to people in Discord, in documents and by voice in ${LANGUAGE_NAME_FOR_AGENTS[language]}: it is this server's language.`
      : "Write to people in Discord, in documents and by voice in the server's language (dis_hive_status shows it).",
    req.task
      ? `First task: ${req.task}`
      : 'Say a short hello in Discord (discord_post) and wait for tasks.',
  ];
  if (req.harness === 'codex') lines.push('Call wait_for_messages now.');
  return lines.join('\n');
}

export function runHost(self: { command: string; args: string[] }, log: Log): void {
  const links: ProjectLink[] = discoverConfigs(DIR, (config, problem) =>
    log(`${config}: skipped — ${problem}`),
  ).map((c) => ({ ...c, retry: 0 }));
  if (links.length === 0) {
    log('no project settings in ~/.dis-hive (connect a folder: dis-hive connect)');
    // A rerun changes nothing: the supervisor does not restart on this code.
    process.exit(EXIT_CONFIG);
  }

  // An error in a background task must not crash the host service: an unhandled rejection is
  // logged; an exception exits (tmux sessions live on, the next start picks them up from registry).
  installProcessGuards({
    log: (event, data) => log(`${event} ${JSON.stringify(data ?? {})}`),
    stop: async () => {
      for (const link of links) link.ws?.close();
    },
    stopTimeoutMs: 3_000,
  });
  /** A failure in one handler or in one project does not affect the others. */
  const guarded = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      log(`${what}: ${JSON.stringify(describeError(error))}`);
    }
  };

  const mcpConfigFor = (config: string) =>
    JSON.stringify({
      mcpServers: {
        'dis-hive': { command: self.command, args: self.args, env: { DISHIVE_CONFIG: config } },
      },
    });

  const autoCompact = () => autoCompactWindow(readHostFile().autoCompact);
  const configured = readHostFile().autoCompact;
  if (configured !== undefined && autoCompact() !== configured)
    log(
      `host.json: autoCompact ${String(configured)} is invalid (integer from 100000), using 400000`,
    );
  /** dis-hive skills for Claude sessions: a skills-only plugin, refreshed on every start. */
  let skillsDir: string | undefined;
  try {
    skillsDir = installClaudeSkills(join(DIR, 'agent-skills'));
    if (!skillsDir)
      log('dis-hive skills not found next to the server: sessions start without them');
  } catch (error) {
    log(`dis-hive skills not installed: ${JSON.stringify(describeError(error))}`);
  }
  /** Codex reads skills from the user's folder: refresh it before starting a Codex session. */
  const codexSkills = () => {
    try {
      if (!installCodexSkills())
        log('dis-hive skills not found next to the server: Codex has none');
    } catch (error) {
      log(`dis-hive skills for Codex not installed: ${JSON.stringify(describeError(error))}`);
    }
  };
  /**
   * Launch settings (status line, compaction hook, threshold, skills): fresh for old records too.
   */
  const withSettings = (dep: ManagedSession): ManagedSession => {
    if (dep.harness === 'codex') codexSkills();
    return refreshedSession(dep, self, autoCompact(), skillsDir);
  };

  let usageKey = '';
  const reportUsage = (force = false) => {
    const accounts = [readClaudeUsage(), readCodexUsage()].filter(
      (a): a is NonNullable<typeof a> => a !== undefined,
    );
    const key = JSON.stringify(accounts);
    if (!force && key === usageKey) return;
    usageKey = key;
    for (const link of links)
      if (link.ws?.readyState === 1 && link.welcomed)
        guarded('usage', () => link.ws?.send(JSON.stringify({ t: 'usage', accounts })));
  };

  /**
   * Session screen: we confirm the dis-hive startup prompt ourselves (channel loading), other
   * questions (folder trust etc.) go to Discord: until the agent connects, nobody but us
   * can report them.
   */
  const screenOf = (dep: ManagedSession) => {
    try {
      const screen = cleanScreen(
        // History above the screen: a long command in a dialog must not be cut off at the window
        // top.
        execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-100', '-t', `=${dep.session}:`], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
      if (/I am using this for local development/.test(screen)) {
        execFileSync('tmux', ['send-keys', '-t', `=${dep.session}:`, 'Enter']);
        log(`${dep.project}/${dep.name}: dis-hive channel confirmed`);
        return undefined;
      }
      const dialog = screenDialog(screen);
      return {
        background: backgroundTasks(screen),
        ...(dialog ? { dialog: { question: dialog.question, options: dialog.options } } : {}),
      };
    } catch {
      return undefined;
    }
  };

  // Every 5 min: limits from `/usage` (incl. Fable) and the "$ per 1% of week" rate for budgets.
  const meter = new WeekMeter();
  let usdPerPct = meter.refresh()?.all;
  let askPlan = true;
  const refreshLimits = async () => {
    if (askPlan) {
      const result = await refreshPlanUsage();
      if (result === 'paid') {
        askPlan = false;
        log('claude /usage went to the model: not asking again, there will be no Fable limit');
      }
    }
    usdPerPct = meter.refresh()?.all ?? usdPerPct;
    reportUsage();
  };
  const refreshSafely = () =>
    void refreshLimits().catch((error: unknown) =>
      log(`refreshLimits: ${JSON.stringify(describeError(error))}`),
    );
  refreshSafely();
  setInterval(refreshSafely, 5 * 60_000);
  // Downloaded attachments (~/.dis-hive/inbox) older than a week are deleted once an hour.
  const tidyInbox = () =>
    guarded('cleanInbox', () => {
      const removed = cleanInbox();
      if (removed > 0) log(`inbox: removed ${removed} old attachment folders`);
    });
  tidyInbox();
  setInterval(tidyInbox, 60 * 60_000);

  const sessionsOf = (link: ProjectLink) =>
    readRegistry()
      .filter((d) => d.project === link.project)
      .map((d) => {
        const running = sessionAlive(d.session);
        const screen = running ? screenOf(d) : undefined;
        const dialog = screen?.dialog;
        const started = running ? processStartedAt(d.session) : undefined;
        const subs = d.sessionId
          ? readSubagents(join(claudeProjectDir(d.cwd), d.sessionId), started ?? Infinity)
          : undefined;
        // Background subagents are in the screen's background task counter too: don't repeat them
        // there.
        const background = Math.max(0, (screen?.background ?? 0) - (subs?.background ?? 0));
        return {
          name: d.name,
          harness: d.harness ?? 'claude',
          ...(d.model ? { model: d.model } : {}),
          ...(d.effort ? { effort: d.effort } : {}),
          ...(() => {
            const cost = d.sessionId ? readSessionCost(d.sessionId) : undefined;
            const rate = d.sessionId ? meter.sessionRate(d.sessionId) : undefined;
            return cost !== undefined
              ? { costUsd: cost, ...(rate ? { usdPerPct: rate } : {}) }
              : {};
          })(),
          role: d.role.slice(0, 24),
          running,
          ...(d.dept ? { dept: d.dept } : {}),
          ...(d.lead ? { lead: true } : {}),
          startedAt: d.startedAt,
          ...(background ? { background } : {}),
          ...(subs?.running.length ? { subagents: subs.running.slice(0, 50) } : {}),
          ...(subs?.total ? { subagentsTotal: subs.total } : {}),
          ...(dialog ? { dialog } : {}),
        };
      });

  const reportSessions = (link: ProjectLink, force = false) => {
    if (!link.ws || link.ws.readyState !== 1 || !link.project) return;
    const sessions = sessionsOf(link);
    const key = JSON.stringify([sessions, usdPerPct]);
    if (!force && key === link.sessionsKey) return;
    link.sessionsKey = key;
    link.ws.send(JSON.stringify({ t: 'sessions', sessions, ...(usdPerPct ? { usdPerPct } : {}) }));
  };

  const find = (link: ProjectLink, name: string): ManagedSession | undefined =>
    readRegistry().find((d) => d.project === link.project && d.name === name);

  const launch = (link: ProjectLink, raw: string): Said => {
    if (!link.project) throw new CodedError('host.noProject', {});
    if (!hasTmux())
      throw new CodedError(process.platform === 'win32' ? 'host.whyWindows' : 'host.whyNoTmux', {});
    const req = launchRequestSchema.parse(JSON.parse(raw));
    const existing = find(link, req.name);
    if (existing) {
      if (sessionAlive(existing.session))
        throw new CodedError('host.alreadyRunning', { name: req.name });
      // A new brief (the department got its next task) replaces the old one in the reminder.
      const next = withSettings({
        ...existing,
        stopped: false,
        ...(req.task ? { brief: req.task } : {}),
      });
      upsertSession(next);
      relaunchSession(next, self, log);
      return said('host.resumed', { name: req.name });
    }
    const cwd = req.cwd ? resolve(req.cwd.replace(/^~(?=\/|$)/, homedir())) : folderOf(link);
    if (!cwd) throw new CodedError('host.noFolder', {});
    if (!existsSync(cwd) || !statSync(cwd).isDirectory())
      throw new CodedError('host.noDir', { path: cwd });
    if (req.cwd) saveFolder(link.project, cwd);
    const role = (req.role ?? (req.lead ? 'lead' : req.name))
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .slice(0, 24);
    const dep = newSession({
      project: link.project,
      name: req.name,
      role,
      ...(req.dept ? { dept: req.dept } : {}),
      ...(req.model ? { model: req.model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      harness: req.harness,
      cwd,
      env: { DISHIVE_CONFIG: link.config, DISHIVE_AGENT: req.name, DISHIVE_ROLE: role },
      ...(req.harness === 'claude' && !folderHasDisHive(cwd)
        ? { mcpConfig: mcpConfigFor(link.config) }
        : {}),
      ...(req.lead ? { lead: true } : {}),
      ...(req.task ? { brief: req.task } : {}),
      autoCompact: autoCompact(),
    });
    // Worktree snapshot at launch: on department close it shows what appeared during its life.
    const worktrees = listWorktrees(cwd);
    if (worktrees) dep.worktreeBase = worktrees.map((w) => w.path);
    const fresh = withSettings(dep);
    upsertSession(fresh);
    startSession(
      fresh,
      sessionCommand(fresh, { kind: 'new' }, prompt(req, link.project, link.language), self),
      log,
    );
    log(
      `${link.project}/${req.name}: started (${req.harness}${req.model ? ` ${req.model}` : ''}) in ${cwd}`,
    );
    return said('host.started', { name: req.name, cwd });
  };

  /**
   * Close a department on Hub's order: sessions, registry, worktrees; the outcome is in the reply.
   */
  const onClose = async (link: ProjectLink, msg: Extract<ServerMessage, { t: 'control' }>) => {
    let ok = true;
    let text = '';
    let report: CloseReport | undefined;
    let result: Said | undefined;
    try {
      if (!link.project) throw new CodedError('host.noProject', {});
      const req = closeRequestSchema.parse(JSON.parse(msg.target ?? '{}'));
      const closed = await closeDepartment(link.project, req);
      report = closed.report;
      // Not all could be stopped: Hub will retry (a retry leaves already closed ones alone).
      ok = closed.stopFailed.length === 0;
      result = said('host.closed', { dept: req.dept, count: report.stopped.length });
      text = result.text;
      log(
        `${link.project}: department ${req.dept} closed (${req.reason}, ${msg.by}), stopped: ${report.stopped.join(', ') || 'none'}; worktrees removed: ${report.removed.length}, kept: ${report.kept.length}${report.errors.length ? `; errors: ${report.errors.join('; ')}` : ''}`,
      );
    } catch (error) {
      ok = false;
      text = error instanceof Error ? error.message : String(error);
      if (error instanceof CodedError) result = { text, coded: error.coded };
      log(`${link.project}: could not close department: ${text}`);
    }
    link.ws?.send(
      JSON.stringify({
        t: 'control_result',
        reqId: msg.reqId,
        ok,
        text,
        ...(result ? { result: result.coded } : {}),
        ...(report ? { closed: report } : {}),
      }),
    );
    setTimeout(() => reportSessions(link, true), 1500).unref();
  };

  /** Delete a worktree the person decided not to keep (the work in it is lost). */
  const onWorktreeRemove = (link: ProjectLink, msg: Extract<ServerMessage, { t: 'control' }>) => {
    let ok = false;
    let result: Said;
    try {
      const req = worktreeRemovalSchema.parse(JSON.parse(msg.target ?? '{}'));
      const done = removeConfirmedWorktree(req.repo, req.path);
      if (done.ok) {
        ok = true;
        result = said('host.wtRemoved', { path: req.path });
      } else if (done.why === 'gone') result = said('host.wtGone', { path: req.path });
      else if (done.why === 'protected') result = said('host.wtProtected', { path: req.path });
      else if (done.why === 'busy') result = said('host.wtBusy', { path: req.path });
      else result = said('host.wtGit', { path: req.path, error: (done.error ?? '').slice(0, 200) });
      log(`${link.project}: worktree ${req.path} (${msg.by}) — ${result.text}`);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      result = { text, coded: { code: 'host.wtGit', params: { path: '?', error: text } } };
      log(`${link.project}: could not delete worktree: ${text}`);
    }
    link.ws?.send(
      JSON.stringify({
        t: 'control_result',
        reqId: msg.reqId,
        ok,
        text: result.text,
        result: result.coded,
      }),
    );
  };

  const onControl = (link: ProjectLink, msg: Extract<ServerMessage, { t: 'control' }>) => {
    if (msg.action === 'close_dept') {
      void onClose(link, msg);
      return;
    }
    if (msg.action === 'worktree_remove') {
      onWorktreeRemove(link, msg);
      return;
    }
    let ok = true;
    let result: Said | undefined;
    let text = '';
    try {
      const dep =
        msg.action === 'launch'
          ? undefined
          : find(
              link,
              msg.action === 'key' || msg.action === 'effort'
                ? msg.agent
                : (msg.target ?? msg.agent),
            );
      if (msg.action === 'launch') result = launch(link, msg.target ?? '{}');
      else if (!dep) throw new CodedError('host.noSession', { name: msg.target ?? msg.agent });
      else if (msg.action === 'restart') {
        const next = withSettings({ ...dep, stopped: false });
        upsertSession(next);
        relaunchSession(next, self, log);
        result = said('host.restarting', { name: dep.name });
      } else if (msg.action === 'shutdown') {
        stopSession(dep);
        upsertSession({ ...dep, stopped: true });
        result = said('host.shutdown', { name: dep.name });
      } else if (msg.action === 'key') {
        if (!msg.target || !/^p?\d$/.test(msg.target)) throw new CodedError('host.needOption', {});
        chooseOption({ kind: 'tmux', target: `=${dep.session}:` }, msg.target);
        result = said('host.keySent', {});
      } else if (msg.action === 'effort') {
        const level = effortSchema.parse(msg.target);
        const next = withSettings({ ...dep, effort: level });
        upsertSession(next);
        // Not /effort in the terminal: Claude saves it as the default model effort in owner
        // settings.
        // A restart with --effort continues the same conversation and leaves settings alone.
        if (sessionAlive(dep.session)) {
          relaunchSession(next, self, log);
          result = said('host.effortRestart', { level });
        } else result = said('host.effortNext', { level });
      } else if (msg.action === 'forget') {
        stopSession(dep);
        removeSession(dep.project, dep.name);
        result = said('host.forgotten', { name: dep.name });
      } else throw new CodedError('host.unsupported', { action: msg.action });
      text = result?.text ?? '';
      log(`${link.project}: ${msg.action} ${msg.target ?? msg.agent} (${msg.by}) — ${text}`);
    } catch (error) {
      ok = false;
      text = error instanceof Error ? error.message : String(error);
      if (error instanceof CodedError) result = { text, coded: error.coded };
      log(`${link.project}: ${msg.action} failed: ${text}`);
    }
    link.ws?.send(
      JSON.stringify({
        t: 'control_result',
        reqId: msg.reqId,
        ok,
        text,
        ...(result ? { result: result.coded } : {}),
      }),
    );
    setTimeout(() => reportSessions(link, true), 1500).unref();
  };

  /** After a reboot: bring up the project's sessions that were not stopped by hand. */
  const revive = (link: ProjectLink) => {
    for (const dep of readRegistry()) {
      if (dep.project !== link.project || dep.stopped || sessionAlive(dep.session)) continue;
      try {
        const next = withSettings(dep);
        upsertSession(next);
        relaunchSession(next, self, log);
        log(`${dep.project}/${dep.name}: brought up after reboot`);
      } catch (error) {
        log(`${dep.project}/${dep.name}: failed to come up: ${String(error)}`);
      }
    }
  };

  const connect = (link: ProjectLink) => {
    const ws = new WebSocket(link.hubUrl);
    link.ws = ws;
    link.welcomed = false;
    ws.addEventListener('open', () => {
      // An abandoned (hung) attempt opened after all: close it, the link already has a new one.
      if (link.ws !== ws) {
        ws.close();
        return;
      }
      ws.send(
        JSON.stringify({
          t: 'hello',
          v: 1,
          token: link.token,
          agents: [],
          host: capabilities(link),
        }),
      );
    });
    ws.addEventListener('message', (event) => {
      if (link.ws !== ws) return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      // Node treats an exception in an event handler as uncaught and kills the process: one message
      // must not stop the service, and with it the sessions and other projects.
      guarded(`message ${msg.t}`, () => onHubMessage(link, msg));
    });
    const onHubMessage = (link: ProjectLink, msg: ServerMessage) => {
      if (msg.t === 'welcome') {
        const first = !link.project;
        link.project = msg.project;
        link.retry = 0;
        link.welcomed = true;
        link.language = welcomeLanguage(msg.lang);
        rememberLanguage(link.language);
        log(`${msg.project}: connected (${link.config})`);
        if (first) revive(link);
        reportSessions(link, true);
        reportUsage(true);
      } else if (msg.t === 'lang') {
        if (isLanguage(msg.lang)) {
          link.language = msg.lang;
          rememberLanguage(msg.lang);
        }
      } else if (msg.t === 'control') onControl(link, msg);
      else if (msg.t === 'error') log(`${link.project ?? link.config}: ${msg.message}`);
    };
    // Node's built-in WebSocket sends only `error`, no `close`, on a failed connection:
    // we schedule a retry from both, but only once.
    let retrying = false;
    const retry = () => {
      if (retrying) return;
      retrying = true;
      if (link.ws === ws) link.ws = undefined;
      link.retry = Math.min(link.retry + 1, 5);
      setTimeout(() => connect(link), 1000 * 2 ** link.retry);
    };
    // An attempt may hang with no events: after 15 s without a Hub welcome we start over.
    const stuck = setTimeout(() => {
      if (link.ws === ws && !link.welcomed) {
        log(`${link.config}: Hub did not respond, retrying`);
        retry();
      }
    }, 15_000);
    ws.addEventListener('close', (event) => {
      clearTimeout(stuck);
      if (link.ws !== ws) return; // abandoned attempt: a retry is already scheduled
      link.welcomed = false;
      if (event.code === 4003) {
        retrying = true;
        if (link.ws === ws) link.ws = undefined;
        log(`${link.config}: Hub rejected the token, skipping`);
        return;
      }
      if (link.project) log(`${link.project}: lost connection to Hub, reconnecting`);
      retry();
    });
    // close() on a CONNECTING socket emits error again: don't call it, just drop the socket.
    ws.addEventListener('error', () => {
      if (ws.readyState !== WebSocket.OPEN) retry();
    });
  };

  for (const link of links) connect(link);
  setInterval(() => reportUsage(), 60_000);
  setInterval(() => {
    for (const link of links) guarded(`sessions ${link.config}`, () => reportSessions(link));
    for (const link of links)
      if (link.ws?.readyState === 1 && link.welcomed)
        guarded(`ping ${link.config}`, () => link.ws?.send(JSON.stringify({ t: 'ping' })));
  }, 5_000);
}
