import type { PermissionRecord } from 'core';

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
  | { type: 'stop'; by?: string };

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
 * Переходы состояний. `go` всегда ведёт в `executing` (сам `go` — событие, а не
 * долгое состояние); выход за рамки договорённости возвращает в обсуждение;
 * стоп — в паузу. Итоговый ответ переводит в `reported`.
 */
export function applyEvent(
  task: GreenlightTask,
  event: GreenlightEvent,
  options: { roundLimit: number } = { roundLimit: 5 },
): GreenlightTask {
  switch (event.type) {
    case 'stop':
      return { ...task, state: 'paused', pausedBy: event.by };
    case 'go':
      if (task.state === 'canceled' || task.state === 'reported') return task;
      return {
        ...task,
        state: 'executing',
        goBy: event.by,
        goScope: event.scope,
        pausedBy: undefined,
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

export interface GoActor {
  /** Discord user id человека или id сессии-оркестратора. */
  id: string;
  kind: 'human' | 'session';
  /** Откуда пришло добро: кнопка/текст надёжнее голоса для high-риска. */
  via: 'button' | 'text' | 'voice';
  isLead?: boolean;
}

export type GoDecision =
  { ok: true } | { ok: false; reason: 'no_grant_go' | 'voice_high_risk' | 'need_session_grant' };

/**
 * Кто может дать зелёный свет (spec 7.6): человек с правом `grant_go` или
 * сессия-лид с тем же правом. Голосовое «погнали» не действует для high-риска.
 */
export function canGrantGo(
  actor: GoActor,
  permissions: PermissionRecord[],
  options: { risk?: 'low' | 'medium' | 'high'; now?: string } = {},
): GoDecision {
  const risk = options.risk ?? 'low';
  if (actor.via === 'voice' && risk === 'high') {
    return { ok: false, reason: 'voice_high_risk' };
  }

  const granted = permissions.some(
    (perm) =>
      perm.personId === actor.id &&
      perm.capability === 'grant_go' &&
      (perm.expiresAt === null || options.now === undefined || perm.expiresAt > options.now),
  );
  if (!granted) return { ok: false, reason: 'no_grant_go' };

  if (actor.kind === 'session' && !actor.isLead) {
    return { ok: false, reason: 'need_session_grant' };
  }
  return { ok: true };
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

const READ_ONLY_SEGMENT =
  /^(cat|head|tail|ls|pwd|echo|wc|grep|rg|find|stat|du|df|tree|which|whoami|date|sort|uniq|diff)\b/;
const GIT_READ_ONLY = /^git\s+(status|diff|log|show|branch|remote|rev-parse|blame|describe)\b/;
const PKG_READ_ONLY = /^(npm|pnpm|yarn)\s+(ls|list|outdated|view|why)\b/;
const TOOL_READ_ONLY = /^(node|python3?|go|rustc|cargo)\s+(--version|-V|version)\b/;

function isReadOnlyShellCommand(command: string): boolean {
  const segments = command
    .trim()
    .replace(/\s+/g, ' ')
    .split(/&&|\|\||;|\|/)
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) =>
      READ_ONLY_SEGMENT.test(segment) ||
      GIT_READ_ONLY.test(segment) ||
      PKG_READ_ONLY.test(segment) ||
      TOOL_READ_ONLY.test(segment),
  );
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

export type ToolGateDecision = { allow: true } | { allow: false; message: 'жди зелёного света' };

/**
 * Решение хука `PreToolUse` (spec 7.6, G1): в `strict` сессия в обсуждении
 * не меняет файлы и не выполняет изменяющие команды; чтение работает.
 * `soft` — только преамбула, `off` — сразу исполнение (solo).
 */
export function gateToolUse(
  mode: ToolGateMode,
  state: GreenlightState,
  toolName: string,
  input: unknown = {},
): ToolGateDecision {
  if (mode !== 'strict') return { allow: true };
  if (state !== 'discussing' && state !== 'go') return { allow: true };
  return isMutatingTool(toolName, input)
    ? { allow: false, message: 'жди зелёного света' }
    : { allow: true };
}
