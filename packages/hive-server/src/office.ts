import type { AgentState, AgentStatus } from './wire.js';

/**
 * Офис проекта: доска в канале `офис`. Чистые функции — Hub только собирает данные и
 * правит одно сообщение. Язык — для человека, а не для разработчика: «правит game.ts»,
 * «ждёт твоего ответа», «выключен»; модели и контекст — по кнопке «Подробнее».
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
  /** Сессию держит сервис запуска: её можно запустить, перезапустить и выключить из Discord. */
  managed?: boolean;
  /** Место команды OpenRig. */
  rigSeat?: boolean;
  /** Модель из сервиса запуска, если агент выключен (статуса нет). */
  model?: string;
}

export interface OfficeRig {
  name: string;
  running: number;
  total: number;
  owner: string;
}

export const STATE_ICON: Record<AgentState, string> = {
  working: '🟢',
  listening: '⚪',
  idle: '⚪',
  waiting: '🟡',
  compacting: '🔵',
  starting: '🔵',
  offline: '⚫',
  error: '🔴',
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

/** Что агент делает — одной фразой. */
export function stateText(agent: OfficeAgent, now: number): string {
  const s = agent.status;
  switch (effectiveState(agent)) {
    case 'working':
      return s?.activity ?? 'работает';
    case 'listening':
    case 'idle': {
      const since = ago(s?.lastAt, now);
      return since ? `свободен ${since}` : 'свободен';
    }
    case 'waiting':
      return 'ждёт твоего ответа — карточка в «решениях»';
    case 'compacting':
      return 'освобождает память (сжимает разговор)';
    case 'starting':
      return 'запускается';
    case 'error':
      return s?.reason ? `упал: ${s.reason}` : 'упал';
    case 'offline':
      return agent.managed || agent.rigSeat ? 'выключен' : 'не подключён';
  }
}

/** Строка агента на доске. */
export function agentLine(agent: OfficeAgent, now: number, showOwner = false): string {
  const icon = STATE_ICON[effectiveState(agent)];
  const lead = agent.lead ? ' · главный' : '';
  const owner = showOwner ? ` (${agent.owner})` : '';
  return `${icon} **${agent.name}**${lead}${owner} — ${stateText(agent, now)}`.slice(0, 300);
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
  description: string;
  color: number;
}

const visible = (agents: OfficeAgent[]) => agents.filter((a) => a.name !== 'setup-check');

/** Сводка одной строкой: «работают 2 · ждут тебя 1 · свободны 1». */
export function summaryLine(agents: OfficeAgent[]): string {
  const list = visible(agents);
  const count = (...states: AgentState[]) =>
    list.filter((a) => states.includes(effectiveState(a))).length;
  return [
    count('working', 'compacting', 'starting')
      ? `работают ${count('working', 'compacting', 'starting')}`
      : '',
    count('waiting') ? `ждут тебя ${count('waiting')}` : '',
    count('error') ? `упали ${count('error')}` : '',
    count('listening', 'idle') ? `свободны ${count('listening', 'idle')}` : '',
    count('offline') ? `выключены ${count('offline')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Доска целиком: описание эмбеда (до 4096 символов). */
export function renderOffice(
  project: string,
  agents: OfficeAgent[],
  rigs: OfficeRig[],
  now: number,
): OfficeBoard {
  const sorted = sortAgents(visible(agents));
  const owners = new Set(sorted.map((a) => a.owner));
  const lines: string[] = [];
  if (sorted.length === 0)
    lines.push(
      'Агентов пока нет. Нажми **Запустить агента** — он начнёт работу в папке проекта на твоём компьютере, а писать ему можно в «чате».',
    );
  else lines.push(`-# ${summaryLine(sorted)}`, '');
  const rows = sorted.map((a) => agentLine(a, now, owners.size > 1));
  let used = lines.join('\n').length;
  let shown = 0;
  for (const row of rows) {
    if (used + row.length > 3600) break;
    lines.push(row);
    used += row.length + 1;
    shown += 1;
  }
  if (shown < rows.length) lines.push(`…и ещё ${rows.length - shown}`);
  for (const r of rigs)
    lines.push(
      '',
      `Команда OpenRig **${r.name}**: ${r.running > 0 ? `работает (${r.running} из ${r.total})` : 'выключена'}`,
    );
  const busy = (s: AgentState) => sorted.some((a) => effectiveState(a) === s);
  const color = busy('waiting') || busy('error') ? 0xf1c40f : busy('working') ? 0x2ecc71 : 0x95a5a6;
  return { title: `Офис · ${project}`, description: lines.join('\n'), color };
}

/** «Подробнее»: модель, память разговора, помощники, расход — по каждому агенту. */
export function detailsText(agents: OfficeAgent[], now: number): string {
  const sorted = sortAgents(visible(agents));
  if (sorted.length === 0) return 'Агентов пока нет.';
  const blocks = sorted.map((a) => {
    const s = a.status;
    const where = a.rigSeat
      ? 'место в команде OpenRig'
      : a.managed
        ? 'запущен из Discord'
        : 'запущен вручную в терминале';
    const facts = [
      `владелец ${a.owner}`,
      a.harness === 'codex' ? 'Codex' : a.harness === 'openrig' ? 'OpenRig' : 'Claude Code',
      s?.model ? `модель ${shortModel(s.model)}` : a.model ? `модель ${a.model}` : undefined,
      s?.contextPct !== undefined
        ? `память разговора занята на ${Math.round(s.contextPct)}%`
        : s?.contextTokens
          ? `в памяти разговора ${tokens(s.contextTokens)} токенов`
          : undefined,
      s?.subagents ? `помощников сейчас ${s.subagents}` : undefined,
      s?.outputTokens ? `написал ${tokens(s.outputTokens)} токенов` : undefined,
      where,
    ].filter(Boolean);
    return `${agentLine(a, now)}\n-# ${facts.join(' · ')}`;
  });
  return blocks.join('\n').slice(0, 1990);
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
