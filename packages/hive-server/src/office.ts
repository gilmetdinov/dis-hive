import type { AgentState, AgentStatus } from './wire.js';

/**
 * Офис проекта: доска отделов в `#<проект>-office`. Чистые функции — Hub только
 * собирает данные и правит одно сообщение.
 */

export interface OfficeAgent {
  name: string;
  owner: string;
  harness: string;
  role?: string;
  lead: boolean;
  online: boolean;
  status?: AgentStatus;
  /** Когда пришёл статус (мс). */
  statusAt?: number;
}

export interface OfficeRig {
  name: string;
  running: number;
  total: number;
  owner: string;
}

export const STATE_ICON: Record<AgentState, string> = {
  working: '🟢',
  listening: '👂',
  idle: '💤',
  waiting: '⚠️',
  compacting: '🗜️',
  starting: '⏳',
  offline: '⚫',
  error: '💥',
};

const STATE_TEXT: Record<AgentState, string> = {
  working: 'работает',
  listening: 'слушает Discord',
  idle: 'свободен',
  waiting: 'ждёт тебя в терминале',
  compacting: 'сжимает контекст',
  starting: 'запускается',
  offline: 'не в сети',
  error: 'упал',
};

export function effectiveState(agent: OfficeAgent): AgentState {
  if (!agent.online) return 'offline';
  return agent.status?.state ?? 'idle';
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function shortModel(model: string): string {
  const m = /claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(model);
  if (m) return `${m[1]} ${m[2]}.${m[3]}`;
  return model.replace(/^claude-/, '').slice(0, 24);
}

function ago(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined;
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return undefined;
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} ч` : `${Math.floor(hours / 24)} д`;
}

/** Строка агента на доске: состояние и шаг, ниже — модель, контекст, субагенты. */
export function agentLine(agent: OfficeAgent, now: number): { title: string; body: string } {
  const state = effectiveState(agent);
  const s = agent.status;
  const tags = [
    agent.lead ? '👂 лид' : undefined,
    agent.role ? `отдел ${agent.role}` : undefined,
    agent.harness === 'openrig' ? 'OpenRig' : agent.harness,
  ].filter(Boolean);
  const title = `${STATE_ICON[state]} ${agent.name} · ${agent.owner}`.slice(0, 256);
  const what =
    state === 'working' && s?.activity
      ? s.activity
      : state === 'idle'
        ? `${STATE_TEXT.idle}${ago(s?.lastAt, now) ? ` ${ago(s?.lastAt, now)}` : ''}`
        : state === 'waiting' && s?.reason
          ? `${STATE_TEXT.waiting}: ${s.reason}`
          : STATE_TEXT[state];
  const meta = [
    s?.model ? shortModel(s.model) : undefined,
    s?.contextPct !== undefined
      ? `контекст ${Math.round(s.contextPct)}%`
      : s?.contextTokens
        ? `контекст ${tokens(s.contextTokens)}`
        : undefined,
    s?.subagents ? `🧩 субагентов ${s.subagents}` : undefined,
    tags.join(' · '),
  ].filter(Boolean);
  return { title, body: `${what.slice(0, 300)}\n-# ${meta.join(' · ')}`.slice(0, 1024) };
}

const ORDER: AgentState[] = [
  'waiting',
  'error',
  'working',
  'compacting',
  'starting',
  'listening',
  'idle',
  'offline',
];

export function sortAgents(agents: OfficeAgent[]): OfficeAgent[] {
  return [...agents].sort(
    (a, b) =>
      Number(b.lead) - Number(a.lead) ||
      ORDER.indexOf(effectiveState(a)) - ORDER.indexOf(effectiveState(b)) ||
      a.name.localeCompare(b.name),
  );
}

export interface OfficeBoard {
  title: string;
  summary: string;
  fields: Array<{ name: string; value: string }>;
  color: number;
}

/** Доска целиком. Discord: ≤25 полей в эмбеде — остальное сводкой. */
export function renderOffice(
  project: string,
  agents: OfficeAgent[],
  rigs: OfficeRig[],
  now: number,
): OfficeBoard {
  const sorted = sortAgents(agents.filter((a) => a.name !== 'setup-check'));
  const count = (state: AgentState) => sorted.filter((a) => effectiveState(a) === state).length;
  const parts = [
    count('working') + count('compacting')
      ? `🟢 работают ${count('working') + count('compacting')}`
      : '',
    count('waiting') ? `⚠️ ждут тебя ${count('waiting')}` : '',
    count('error') ? `💥 упали ${count('error')}` : '',
    count('listening') + count('idle') ? `💤 свободны ${count('listening') + count('idle')}` : '',
    count('offline') ? `⚫ не в сети ${count('offline')}` : '',
  ].filter(Boolean);
  const rigLines = rigs.map(
    (r) =>
      `🛠 риг **${r.name}** (${r.owner}): ${r.running > 0 ? `запущен, мест ${r.running}/${r.total}` : `остановлен, мест ${r.total}`}`,
  );
  const shown = sorted.slice(0, 24);
  const fields = shown.map((a) => {
    const line = agentLine(a, now);
    return { name: line.title, value: line.body };
  });
  if (sorted.length > shown.length)
    fields.push({
      name: `…и ещё ${sorted.length - shown.length}`,
      value: sorted
        .slice(24)
        .map((a) => `${STATE_ICON[effectiveState(a)]} ${a.name}`)
        .join(', ')
        .slice(0, 1024),
    });
  const color =
    count('waiting') || count('error') ? 0xe67e22 : count('working') ? 0x2ecc71 : 0x95a5a6;
  return {
    title: `🏢 Офис · ${project}`,
    summary: [parts.join(' · ') || 'агентов пока нет', ...rigLines].join('\n'),
    fields,
    color,
  };
}

/** Тревога при смене состояния: ждёт ввода, упал. `undefined` — не тревожим. */
export function alertFor(
  before: AgentState | undefined,
  after: AgentState,
): 'waiting' | 'error' | 'resolved' | undefined {
  if (after === 'waiting' && before !== 'waiting') return 'waiting';
  if (after === 'error' && before !== 'error') return 'error';
  if ((before === 'waiting' || before === 'error') && after !== before) return 'resolved';
  return undefined;
}
