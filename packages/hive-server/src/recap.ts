import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LANGUAGE_NAME_FOR_AGENTS, isLanguage, type Language } from './i18n/index.js';
import { REGISTRY_FILE, readRegistry, type ManagedSession } from './sessions.js';

/**
 * Памятка агенту после сжатия контекста. Claude Code при автосжатии (и `/compact`) оставляет
 * только краткое изложение, и агент теряет роль и задачу. Хук SessionStart с matcher `compact`
 * (его подключает `agentSettings` через `--settings`) запускает `dis-hive-mcp.mjs --recap`,
 * а тот печатает эту памятку: кто ты, какая роль, исходная задача, что осталось без ответа.
 *
 * Данные — только то, что dis-hive знает на этой машине: запись реестра сессий
 * (`departments.json`) и поручения без ответа, которые плагин ведёт в `pending/`.
 */

/** Поручение, доставленное агенту и ещё не отмеченное отвеченным. */
export interface PendingTask {
  /** id сообщения (для `reply_to`). */
  id: string;
  from: string;
  kind: 'human' | 'agent';
  channel: string;
  text: string;
  at: number;
}

/** Сколько поручений хранить и показывать, и сколько живёт файл без обновлений. */
const KEEP = 5;
const STALE_MS = 30 * 86_400_000;
const BRIEF_MAX = 3500;
const TASK_MAX = 500;

/** Рядом с реестром: у стенда проверки (DISHIVE_REGISTRY) — свой каталог. */
export const PENDING_DIR = join(dirname(REGISTRY_FILE), 'pending');

function fileOf(key: string, dir: string): string {
  return join(dir, `${key.replace(/[^A-Za-z0-9-]/g, '_')}.json`);
}

export function readPending(key: string, dir = PENDING_DIR): PendingTask[] {
  try {
    const list = JSON.parse(readFileSync(fileOf(key, dir), 'utf8')) as PendingTask[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writePending(key: string, list: PendingTask[], dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(fileOf(key, dir), `${JSON.stringify(list)}\n`, { mode: 0o600 });
}

/** Добавить поручение; старые файлы других сессий заодно чистим. */
export function trackTask(key: string, task: PendingTask, dir = PENDING_DIR): void {
  const list = [...readPending(key, dir).filter((t) => t.id !== task.id), task].slice(-KEEP);
  writePending(key, list, dir);
  try {
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      if (Date.now() - statSync(path).mtimeMs > STALE_MS) unlinkSync(path);
    }
  } catch {
    // чистка не обязательна
  }
}

/** Снять поручение: ответ с `reply_to` = id или сообщение его автору. */
export function clearTask(
  key: string,
  match: { id?: string; from?: string },
  dir = PENDING_DIR,
): void {
  const list = readPending(key, dir);
  const rest = list.filter(
    (t) =>
      !((match.id !== undefined && t.id === match.id) || (match.from && t.from === match.from)),
  );
  if (rest.length !== list.length) writePending(key, rest, dir);
}

/** Токены и пароли, попавшие в текст вводной или поручения, в памятку не идут. */
export function redact(text: string): string {
  return text
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abprs]|AKIA)[-_A-Za-z0-9]{12,}/g, '[secret hidden]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [secret hidden]')
    .replace(
      /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z0-9_]*\s*[:=]\s*)\S+/gi,
      '$1[secret hidden]',
    )
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/g, '[secret hidden]');
}

function clip(text: string, max: number): string {
  const flat = redact(text.trim());
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Главный агент: флаг при запуске или (в старых записях) роль lead без отдела. */
export function isLead(dep: ManagedSession): boolean {
  return dep.lead ?? (dep.role === 'lead' && !dep.dept);
}

/** Язык сервера, как его последний раз сообщил Hub: файл рядом с реестром сессий. */
const LANGUAGE_FILE = join(dirname(REGISTRY_FILE), 'language');

export function rememberLanguage(language: Language, file = LANGUAGE_FILE): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${language}\n`, { mode: 0o600 });
  } catch {
    // память о языке не обязательна: без неё в памятке просто нет названия языка
  }
}

export function recalledLanguage(file = LANGUAGE_FILE): Language | undefined {
  try {
    const value = readFileSync(file, 'utf8').trim();
    return isLanguage(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Текст памятки (для агента, поэтому по-английски; людям он пишет на языке сервера). */
export function recapText(
  dep: ManagedSession,
  pending: PendingTask[],
  language?: Language,
): string {
  const prefix = dep.channel.startsWith('plugin:')
    ? 'mcp__plugin_dis-hive_dis-hive__'
    : 'mcp__dis-hive__';
  const post = `${prefix}discord_post`;
  const lines = [
    `[dis-hive] This session's context was just compacted, so here is a reminder of who you are and what you were doing.`,
    `You are the dis-hive agent "${dep.name}" of project ${dep.project}, started from Discord.`,
  ];
  if (isLead(dep))
    lines.push(
      'Role: lead agent of the project: you take tasks from Discord and, when needed, start departments (spawn_department).',
    );
  else if (dep.dept)
    lines.push(
      `Role: "${dep.role}", a member of the department "${dep.dept}": the department works on a shared brief, coordinate with colleagues via send_to_agent.`,
    );
  else lines.push(`Role: "${dep.role}".`);
  lines.push(
    dep.brief
      ? `Original task or brief at launch:\n${clip(dep.brief, BRIEF_MAX)}`
      : 'There was no task at launch: work from Discord messages.',
  );
  const open = pending.slice(-KEEP);
  if (open.length > 0)
    lines.push(
      `Assignments the plugin has not seen an answer to (a reply without reply_to may not have been counted, check the history):\n${open
        .map(
          (t) =>
            `- from ${t.from}${t.kind === 'agent' ? ' (agent)' : ''}, id ${t.id}, #${t.channel}: ${clip(t.text, TASK_MAX)}`,
        )
        .join('\n')}`,
    );
  else lines.push('The plugin remembers no unanswered assignments.');
  lines.push(
    `Where to answer: Discord — with the tool ${post} (reply_to is the message id); another agent — send_to_agent. If the tool is deferred, load it through ToolSearch with the query "select:${post}".`,
    language
      ? `Write to people in Discord, in documents and by voice in ${LANGUAGE_NAME_FOR_AGENTS[language]}: it is this server's language.`
      : 'Write to people in Discord, in documents and by voice in the server language (dis_hive_status shows it).',
    'Continue where you left off.',
  );
  return lines.join('\n');
}

/**
 * Хук SessionStart: JSON события со stdin → памятка (пусто, если эту сессию dis-hive не знает).
 * Сессию находим по DISHIVE_SESSION_ID из окружения, которое ей задал сервис запуска.
 */
export function recapHook(
  input: string,
  env: NodeJS.ProcessEnv,
  registry = REGISTRY_FILE,
  dir = PENDING_DIR,
): string {
  let event: { session_id?: unknown } = {};
  try {
    event = JSON.parse(input) as typeof event;
  } catch {
    // без события обойдёмся окружением
  }
  const sid =
    env['DISHIVE_SESSION_ID'] ?? (typeof event.session_id === 'string' ? event.session_id : '');
  const all = readRegistry(registry);
  const dep =
    (sid ? all.find((d) => d.sessionId === sid) : undefined) ??
    (() => {
      const named = all.filter((d) => d.name === env['DISHIVE_AGENT']);
      return named.length === 1 ? named[0] : undefined;
    })();
  if (!dep) return '';
  const context = recapText(dep, readPending(dep.sessionId || sid, dir), recalledLanguage());
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  });
}
