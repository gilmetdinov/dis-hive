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
 * Сервис запуска (`dis-hive-mcp.mjs --host`): живёт на компьютере владельца и по кнопкам
 * из Discord запускает, перезапускает и выключает сессии Claude Code и Codex в фоне (tmux).
 * После перезагрузки поднимает сессии, которые не выключали руками.
 *
 * Проекты — по файлам настроек в `~/.dis-hive/*.json` (адрес Hub и токен); папка проекта —
 * из `~/.dis-hive/host.json`, из настроек Claude Code или из формы запуска в Discord.
 */

/** Каталог настроек; DISHIVE_HOST_DIR — для стенда проверки. */
const DIR = process.env['DISHIVE_HOST_DIR'] ?? join(homedir(), '.dis-hive');
const HOST_FILE = join(DIR, 'host.json');

interface HostFile {
  /** Папка проекта по id: куда запускать агентов. */
  folders?: Record<string, string>;
  /** Явный список файлов настроек; иначе — все ~/.dis-hive/*.json с hubUrl и token. */
  configs?: string[];
  /** Порог автосжатия контекста Claude, токены (не меньше 100000); по умолчанию 400000. */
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
  /** Hub прислал welcome на текущее подключение. */
  welcomed?: boolean;
  /** Язык сервера (из welcome и от смены языка): на нём агент пишет людям. */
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

/** Файлы настроек с адресом Hub и токеном: по одному подключению на проект. */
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
      // ws:// не на этом компьютере отправил бы токен открытым текстом.
      const problem = hubUrlProblem(data.hubUrl);
      if (problem) {
        onProblem?.(config, problem);
        continue;
      }
      if (seen.has(data.token)) continue;
      seen.add(data.token);
      out.push({ config, hubUrl: data.hubUrl, token: data.token });
    } catch {
      // не наш файл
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
    log('нет настроек проектов в ~/.dis-hive (подключи папку: dis-hive connect)');
    // Повторный запуск ничего не изменит — присмотрщик такой код не перезапускает.
    process.exit(EXIT_CONFIG);
  }

  // Ошибка в фоновой задаче не должна ронять сервис запуска: необработанный reject — в лог; исключение — выход
  // (сессии tmux живут отдельно, при следующем запуске сервис подхватит их из реестра).
  installProcessGuards({
    log: (event, data) => log(`${event} ${JSON.stringify(data ?? {})}`),
    stop: async () => {
      for (const link of links) link.ws?.close();
    },
    stopTimeoutMs: 3_000,
  });
  /** Сбой в одном обработчике или у одного проекта не мешает остальным. */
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
    log(`host.json: autoCompact ${String(configured)} не подходит (целое от 100000), беру 400000`);
  /** Скиллы dis-hive для сессий Claude: плагин только со скиллами, обновляется при каждом старте. */
  let skillsDir: string | undefined;
  try {
    skillsDir = installClaudeSkills(join(DIR, 'agent-skills'));
    if (!skillsDir) log('скиллы dis-hive не найдены рядом с сервером: сессии запустятся без них');
  } catch (error) {
    log(`скиллы dis-hive не установлены: ${JSON.stringify(describeError(error))}`);
  }
  /** Codex берёт скиллы из папки пользователя: обновить её перед запуском сессии Codex. */
  const codexSkills = () => {
    try {
      if (!installCodexSkills()) log('скиллы dis-hive не найдены рядом с сервером: Codex без них');
    } catch (error) {
      log(`скиллы dis-hive для Codex не установлены: ${JSON.stringify(describeError(error))}`);
    }
  };
  /** Настройки запуска (строка состояния, хук после сжатия, порог, скиллы) — свежие и у старых записей реестра. */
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
   * Экран сессии: стартовое окно dis-hive подтверждаем сами (это загрузка канала), остальные
   * вопросы (доверие папке и т.п.) отдаём в Discord — пока агент не подключился, кроме нас
   * о них сообщить некому.
   */
  const screenOf = (dep: ManagedSession) => {
    try {
      const screen = cleanScreen(
        // История выше экрана: длинная команда в диалоге не должна упираться в верх окна.
        execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-100', '-t', `=${dep.session}:`], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
      if (/I am using this for local development/.test(screen)) {
        execFileSync('tmux', ['send-keys', '-t', `=${dep.session}:`, 'Enter']);
        log(`${dep.project}/${dep.name}: подтверждён канал dis-hive`);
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

  // Раз в 5 минут: лимиты из `/usage` (в т.ч. Fable) и курс «$ на 1% недели» для бюджета задач.
  const meter = new WeekMeter();
  let usdPerPct = meter.refresh()?.all;
  let askPlan = true;
  const refreshLimits = async () => {
    if (askPlan) {
      const result = await refreshPlanUsage();
      if (result === 'paid') {
        askPlan = false;
        log('claude /usage ушла модели — больше не спрашиваю, лимита по Fable не будет');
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
  // Скачанные вложения (~/.dis-hive/inbox) старше недели удаляем раз в час.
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
        // Фоновые субагенты стоят и в счётчике фоновых задач на экране — там их не повторяем.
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
      // Новая вводная (отдел взяли на следующую задачу) заменяет прежнюю в памятке после сжатия.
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
    // Снимок worktree при запуске: при закрытии отдела по нему видно, что появилось при нём.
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
      `${link.project}/${req.name}: запущен (${req.harness}${req.model ? ` ${req.model}` : ''}) в ${cwd}`,
    );
    return said('host.started', { name: req.name, cwd });
  };

  /** Закрыть отдел по приказу Hub: сессии, реестр, worktree; итог — отчётом в ответе. */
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
      // Не всех удалось остановить — Hub повторит (повтор не трогает уже закрытых).
      ok = closed.stopFailed.length === 0;
      result = said('host.closed', { dept: req.dept, count: report.stopped.length });
      text = result.text;
      log(
        `${link.project}: отдел ${req.dept} закрыт (${req.reason}, ${msg.by}) — остановлены: ${report.stopped.join(', ') || 'никто'}; worktree удалены: ${report.removed.length}, оставлены: ${report.kept.length}${report.errors.length ? `; ошибки: ${report.errors.join('; ')}` : ''}`,
      );
    } catch (error) {
      ok = false;
      text = error instanceof Error ? error.message : String(error);
      if (error instanceof CodedError) result = { text, coded: error.coded };
      log(`${link.project}: закрыть отдел не вышло — ${text}`);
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

  /** Удалить worktree, который человек решил не оставлять (работа в нём пропадёт). */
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
      log(`${link.project}: удалить worktree не вышло — ${text}`);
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
        // Не /effort в терминале: Claude сохраняет его дефолтом модели в настройках владельца.
        // Перезапуск с --effort продолжает тот же разговор и настройки не трогает.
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
      log(`${link.project}: ${msg.action} не вышел — ${text}`);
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

  /** После перезагрузки: поднять сессии проекта, которые не выключали руками. */
  const revive = (link: ProjectLink) => {
    for (const dep of readRegistry()) {
      if (dep.project !== link.project || dep.stopped || sessionAlive(dep.session)) continue;
      try {
        const next = withSettings(dep);
        upsertSession(next);
        relaunchSession(next, self, log);
        log(`${dep.project}/${dep.name}: поднят после перезапуска`);
      } catch (error) {
        log(`${dep.project}/${dep.name}: не поднялся — ${String(error)}`);
      }
    }
  };

  const connect = (link: ProjectLink) => {
    const ws = new WebSocket(link.hubUrl);
    link.ws = ws;
    link.welcomed = false;
    ws.addEventListener('open', () => {
      // Брошенная (зависшая) попытка всё-таки открылась — закрыть, у ссылки уже новая.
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
      // Исключение в обработчике события Node считает непойманным и роняет процесс: одно сообщение
      // не должно останавливать сервис, а с ним сессии и остальные проекты.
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
        log(`${msg.project}: на связи (${link.config})`);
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
    // Встроенный WebSocket Node при неудачном подключении шлёт только `error`, без `close`:
    // повтор планируем из обоих, но один раз.
    let retrying = false;
    const retry = () => {
      if (retrying) return;
      retrying = true;
      if (link.ws === ws) link.ws = undefined;
      link.retry = Math.min(link.retry + 1, 5);
      setTimeout(() => connect(link), 1000 * 2 ** link.retry);
    };
    // Попытка может зависнуть без событий — через 15 с без приветствия Hub начинаем заново.
    const stuck = setTimeout(() => {
      if (link.ws === ws && !link.welcomed) {
        log(`${link.config}: Hub не ответил, пробую снова`);
        retry();
      }
    }, 15_000);
    ws.addEventListener('close', (event) => {
      clearTimeout(stuck);
      if (link.ws !== ws) return; // брошенная попытка: повтор уже запланирован
      link.welcomed = false;
      if (event.code === 4003) {
        retrying = true;
        if (link.ws === ws) link.ws = undefined;
        log(`${link.config}: Hub не принял токен — пропускаю`);
        return;
      }
      if (link.project) log(`${link.project}: связь с Hub потеряна, переподключаюсь`);
      retry();
    });
    // close() на сокете в CONNECTING снова шлёт error — не вызываем, просто бросаем его.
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
