import { hasCapability, type CapabilityScope, type PermissionRecord } from 'core';

/**
 * Протокол «зелёного света» (spec 7.6): обсуждаем, пока не дали добро.
 * Здесь только чистые функции; перехват инструментов — будущий `PreToolUse`-хук.
 */

export type GreenlightState =
  'discussing' | 'go' | 'executing' | 'reported' | 'paused' | 'canceled';

export type GreenlightEvent =
  | { type: 'deliver' }
  | { type: 'agent_reply'; final?: boolean }
  | { type: 'go'; by: string; scope: 'all' | 'subtask'; via: 'button' | 'text' | 'voice' }
  | { type: 'scope_exceeded' }
  | { type: 'round_tick' }
  | { type: 'stop'; by?: string }
  /**
   * Снятие паузы (spec 9.2 «Возобновление»): право `resume` проверяет вызывающий.
   * Без авто-рестарта: задача возвращается в обсуждение и ждёт нового `go`.
   */
  | { type: 'resume'; by: string };

export interface GreenlightTask {
  taskRef: string;
  state: GreenlightState;
  rounds: number;
  escalated: boolean;
  /** Кто дал зелёный свет и на что (spec 7.6). */
  goBy?: string;
  goScope?: 'all' | 'subtask';
  /** Причина паузы (kill switch или явный стоп). */
  pausedBy?: string;
}

export function createTask(taskRef: string): GreenlightTask {
  return { taskRef, state: 'discussing', rounds: 0, escalated: false };
}

/**
 * Переходы состояний. `go` ведёт в `executing` только из обсуждения (сам `go` —
 * событие, а не долгое состояние); выход за рамки договорённости возвращает в
 * обсуждение; стоп — в паузу. Пауза снимается только `resume` (отдельное право,
 * spec 9.2) и возвращает задачу в обсуждение — `go` паузу не снимает.
 * Итоговый ответ переводит в `reported`; завершённое не воскрешается.
 */
export function applyEvent(
  task: GreenlightTask,
  event: GreenlightEvent,
  options: { roundLimit: number } = { roundLimit: 5 },
): GreenlightTask {
  switch (event.type) {
    case 'stop':
      if (task.state === 'canceled' || task.state === 'reported') return task;
      return { ...task, state: 'paused', pausedBy: event.by };
    case 'resume':
      if (task.state !== 'paused') return task;
      return { ...task, state: 'discussing', pausedBy: undefined };
    case 'go':
      if (task.state !== 'discussing' && task.state !== 'go') return task;
      return {
        ...task,
        state: 'executing',
        goBy: event.by,
        goScope: event.scope,
      };
    case 'scope_exceeded':
      if (task.state === 'executing' || task.state === 'discussing') {
        return { ...task, state: 'discussing', escalated: false };
      }
      return task;
    case 'round_tick': {
      if (task.state !== 'discussing') return task;
      const rounds = task.rounds + 1;
      const guard = roundGuard({ rounds, limit: options.roundLimit });
      return {
        ...task,
        rounds,
        escalated: task.escalated || guard.decision === 'escalate',
      };
    }
    case 'agent_reply':
      if (task.state === 'executing' && event.final) return { ...task, state: 'reported' };
      return task;
    case 'deliver':
      return task;
  }
}

export type GoActor =
  | {
      kind: 'human';
      /** Discord user id. */
      id: string;
      /** Откуда пришло добро: кнопка/текст надёжнее голоса для high-риска. */
      via: 'button' | 'text' | 'voice';
    }
  | {
      kind: 'session';
      /** Id сессии-оркестратора. */
      id: string;
      via: 'button' | 'text' | 'voice';
      isLead: boolean;
      /**
       * Человек, выдавший сессии право `grant_go` на проект (spec 7.6, 9.1).
       * Сессия своих прав не имеет: проверяется право этого человека.
       */
      delegatedBy?: string;
    };

export type GoDecision =
  { ok: true } | { ok: false; reason: 'no_grant_go' | 'voice_high_risk' | 'need_session_grant' };

/**
 * Кто может дать зелёный свет (spec 7.6): человек с правом `grant_go` на этот
 * проект или сессия-лид, которой такой человек делегировал право. Право
 * проверяется в проекте и на сервере задачи, `now` обязателен. Голосовое
 * «погнали» не действует для high-риска.
 */
export function canGrantGo(
  actor: GoActor,
  permissions: PermissionRecord[],
  options: CapabilityScope & { now: string; risk?: 'low' | 'medium' | 'high' },
): GoDecision {
  const risk = options.risk ?? 'low';
  if (actor.via === 'voice' && risk === 'high') {
    return { ok: false, reason: 'voice_high_risk' };
  }

  const scope = { guildId: options.guildId, projectId: options.projectId, now: options.now };

  if (actor.kind === 'session') {
    if (!actor.isLead || actor.delegatedBy === undefined) {
      return { ok: false, reason: 'need_session_grant' };
    }
    return hasCapability(permissions, {
      ...scope,
      personId: actor.delegatedBy,
      capability: 'grant_go',
    })
      ? { ok: true }
      : { ok: false, reason: 'no_grant_go' };
  }

  return hasCapability(permissions, { ...scope, personId: actor.id, capability: 'grant_go' })
    ? { ok: true }
    : { ok: false, reason: 'no_grant_go' };
}

export type PreambleLang = 'ru' | 'en';

/**
 * Преамбула к доставке в состоянии обсуждения (spec 7.6). В исполнении её нет:
 * агент уже получил зелёный свет отдельным сообщением.
 */
export function preamble(state: GreenlightState, lang: PreambleLang): string | null {
  if (state !== 'discussing') return null;
  return lang === 'ru'
    ? 'Идёт обсуждение: ответь, уточни или предложи план. Изменения не начинай до зелёного света от человека или лида.'
    : 'This is a discussion: reply, ask or propose a plan. Do not make changes until green light from the person or the lead.';
}

/**
 * Разбор shell для G1 — whitelist, fail closed. Любая конструкция, которая может
 * писать или запускать что-то кроме самой команды, делает вызов изменяющим:
 * перенаправления, подстановки, фон, перевод строки, heredoc. Цитаты не
 * разбираются: `grep ">" f` тоже считается изменяющим — блокировка дешевле.
 */
const SHELL_UNSAFE = /[<>`\n\r]|\$\(|\$\{|(^|[^&])&($|[^&])/;

type SegmentRule = (args: string[]) => boolean;

const anyArgs: SegmentRule = () => true;
const noFlags =
  (...flags: string[]): SegmentRule =>
  (args) =>
    !args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));

/** Команды только для чтения и аргументы, которые делают их изменяющими. */
const READ_ONLY_COMMANDS: Record<string, SegmentRule> = {
  cat: anyArgs,
  head: anyArgs,
  tail: anyArgs,
  ls: anyArgs,
  pwd: anyArgs,
  echo: anyArgs,
  wc: anyArgs,
  grep: anyArgs,
  stat: anyArgs,
  du: anyArgs,
  df: anyArgs,
  which: anyArgs,
  whoami: anyArgs,
  cd: anyArgs,
  diff: noFlags('--output'),
  rg: noFlags('--pre', '--pre-glob'),
  tree: noFlags('-o'),
  sort: noFlags('-o', '--output'),
  date: noFlags('-s', '--set'),
  // `uniq in out` пишет во второй позиционный аргумент.
  uniq: (args) => args.filter((arg) => !arg.startsWith('-')).length <= 1,
  find: noFlags(
    '-delete',
    '-exec',
    '-execdir',
    '-ok',
    '-okdir',
    '-fprint',
    '-fprint0',
    '-fprintf',
    '-fls',
  ),
};

const GIT_READ_ONLY: Record<string, SegmentRule> = {
  status: anyArgs,
  log: noFlags('--output'),
  diff: noFlags('--output'),
  show: noFlags('--output'),
  blame: anyArgs,
  describe: anyArgs,
  'rev-parse': anyArgs,
  // Только перечисление: `git branch -D x`, `git branch new` — изменения.
  branch: (args) =>
    args.every((arg) =>
      ['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current'].includes(arg),
    ),
  remote: (args) =>
    args.length === 0 ||
    (args.length === 1 && args[0] === '-v') ||
    (args[0] === 'get-url' && args.length === 2) ||
    (args[0] === 'show' && args.length <= 2),
};

const PKG_READ_ONLY = new Set(['ls', 'list', 'outdated', 'view', 'why']);
const VERSION_FLAGS = new Set(['--version', '-V', 'version']);
const VERSION_TOOLS = new Set(['node', 'python', 'python3', 'go', 'rustc', 'cargo']);

function isReadOnlySegment(segment: string): boolean {
  const [command, ...args] = segment.split(' ');
  if (command === undefined) return false;

  const rule = READ_ONLY_COMMANDS[command];
  if (rule) return rule(args);

  if (command === 'git') {
    const [sub, ...rest] = args;
    const gitRule = sub === undefined ? undefined : GIT_READ_ONLY[sub];
    return gitRule !== undefined && gitRule(rest);
  }
  if (command === 'npm' || command === 'pnpm' || command === 'yarn') {
    return args[0] !== undefined && PKG_READ_ONLY.has(args[0]);
  }
  if (VERSION_TOOLS.has(command)) {
    return args.length === 1 && VERSION_FLAGS.has(args[0] ?? '');
  }
  return false;
}

export function isReadOnlyShellCommand(command: string): boolean {
  if (SHELL_UNSAFE.test(command)) return false;
  const segments = command
    .split(/&&|\|\||;|\|/)
    .map((segment) => segment.trim().replace(/[ \t]+/g, ' '))
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every(isReadOnlySegment);
}

const MUTATING_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'str_replace_editor',
  'create_file',
  'delete_file',
  'move_file',
]);

const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'sh', 'zsh', 'run_command', 'terminal']);

const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'glob',
  'grep',
  'webfetch',
  'websearch',
  'todowrite',
  'task',
  'agent',
  'list',
  'search',
]);

const MCP_WRITE_HINT =
  /(write|edit|create|update|delete|remove|deploy|push|apply|merge|drop|set|patch)/;
const MCP_READ_HINT = /(read|get|list|search|find|fetch|query|describe)/;

/**
 * Изменяющий ли инструмент (spec 7.6, G1). Чтение и исследование разрешены;
 * файловые правки, изменяющий shell, `git push` и MCP-инструменты с записью —
 * нет. Неизвестное считается изменяющим (fail closed): блокировка дешевле
 * потерянной работы.
 */
export function isMutatingTool(toolName: string, input: unknown = {}): boolean {
  const name = toolName.toLowerCase();

  if (SHELL_TOOL_NAMES.has(name)) {
    const command =
      typeof input === 'object' && input !== null && 'command' in input
        ? String((input as { command?: unknown }).command ?? '')
        : '';
    return !isReadOnlyShellCommand(command);
  }

  if (MUTATING_TOOL_NAMES.has(name)) return true;
  if (READ_ONLY_TOOL_NAMES.has(name)) return false;

  if (name.startsWith('mcp__') || name.startsWith('mcp.')) {
    if (MCP_READ_HINT.test(name) && !MCP_WRITE_HINT.test(name)) return false;
    if (MCP_WRITE_HINT.test(name)) return true;
    return true;
  }

  return true;
}

export type RoundGuardDecision =
  { decision: 'continue' } | { decision: 'escalate'; reason: 'rounds' | 'disagreement' };

/**
 * Защита от бесконечного обсуждения (spec 7.6, G3): после N раундов или при
 * явном разногласии вопрос выносится людям в `#decisions`.
 */
export function roundGuard(input: {
  rounds: number;
  limit: number;
  disagreement?: boolean;
}): RoundGuardDecision {
  if (input.disagreement) return { decision: 'escalate', reason: 'disagreement' };
  if (input.rounds >= input.limit) return { decision: 'escalate', reason: 'rounds' };
  return { decision: 'continue' };
}

export type ToolGateMode = 'strict' | 'soft' | 'off';

export type ToolGateDecision =
  { allow: true } | { allow: false; message: 'жди зелёного света' | 'задача остановлена' };

/**
 * Решение хука `PreToolUse` (spec 7.6, G1; 9.2).
 * - `paused`/`canceled` — остановка (kill switch): изменяющие инструменты
 *   блокируются в любом режиме, чтение остаётся (агенту нужно отчитаться).
 * - `strict`: изменения разрешены только после зелёного света (`go`/`executing`);
 *   в обсуждении и после отчёта — только чтение.
 * - `soft` — только преамбула, `off` — сразу исполнение (solo).
 */
export function gateToolUse(
  mode: ToolGateMode,
  state: GreenlightState,
  toolName: string,
  input: unknown = {},
): ToolGateDecision {
  const mutating = isMutatingTool(toolName, input);
  if (state === 'paused' || state === 'canceled') {
    return mutating ? { allow: false, message: 'задача остановлена' } : { allow: true };
  }
  if (mode !== 'strict') return { allow: true };
  if (state === 'go' || state === 'executing') return { allow: true };
  return mutating ? { allow: false, message: 'жди зелёного света' } : { allow: true };
}
