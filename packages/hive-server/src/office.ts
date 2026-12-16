import { people, plural } from './goals.js';
import type { SubagentInfo } from './subagents.js';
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
  /** Эффорт из сервиса запуска. */
  effort?: string;
  /** Сколько фоновых задач запущено (только число, без списка). */
  background?: number;
  /** Отдел; нет — агент сам по себе (лид, чужой терминал). */
  dept?: string;
  /** Субагенты, которые работают прямо сейчас. */
  subagents?: SubagentInfo[];
  /** Сколько субагентов запустил за всё время. */
  subagentsTotal?: number;
  /** Сдал работу на приёмку и ждёт решения владельца. */
  review?: boolean;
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

/** Сколько субагентов у агента сейчас: список от сервиса запуска или число от плагина. */
export function subagentCount(agent: OfficeAgent): number {
  return agent.online ? (agent.subagents?.length ?? agent.status?.subagents ?? 0) : 0;
}

/** «🤖 3 субагента (sonnet ×2, haiku)». */
function subagentText(agent: OfficeAgent): string {
  const count = subagentCount(agent);
  if (count === 0) return '';
  const models = new Map<string, number>();
  for (const s of agent.subagents ?? [])
    if (s.model) models.set(shortModel(s.model), (models.get(shortModel(s.model)) ?? 0) + 1);
  const list = [...models].map(([m, n]) => (n > 1 ? `${m} ×${n}` : m)).join(', ');
  return ` · 🤖 ${plural(count, 'субагент', 'субагента', 'субагентов')}${list ? ` (${list})` : ''}`;
}

/** Строка агента на доске. */
export function agentLine(
  agent: OfficeAgent,
  now: number,
  showOwner = false,
  about = agent.lead ? ' · главный' : '',
): string {
  const icon = STATE_ICON[effectiveState(agent)];
  const owner = showOwner ? ` (${agent.owner})` : '';
  const review = agent.review ? ' · ⏳ ждёт приёмки' : '';
  const bg = agent.background ? ` · ⚙ фоновых: ${agent.background}` : '';
  return `${icon} **${agent.name}**${about}${owner}${review}${subagentText(agent)}${bg} — ${stateText(agent, now)}`.slice(
    0,
    300,
  );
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

const BUSY: AgentState[] = ['working', 'compacting', 'starting'];
const isBusy = (a: OfficeAgent) => BUSY.includes(effectiveState(a));

export interface OfficeTeam {
  name: string;
  /** Место в команде OpenRig: отдел — её группа. */
  rig: boolean;
  members: OfficeAgent[];
}

/** Отделы по порядку: сначала те, где ждут человека или работают. */
export function teamsOf(agents: OfficeAgent[]): OfficeTeam[] {
  const teams = new Map<string, OfficeTeam>();
  for (const agent of agents) {
    if (agent.lead) continue;
    // Места рига называются `<группа>-<место>.<риг>`.
    const name = agent.rigSeat
      ? (agent.name.split('-')[0] ?? agent.name)
      : (agent.dept ?? agent.name);
    const key = `${agent.owner}/${agent.rigSeat ? 'rig/' : ''}${name}`;
    const team = teams.get(key) ?? { name, rig: agent.rigSeat === true, members: [] };
    team.members.push(agent);
    teams.set(key, team);
  }
  const rank = (t: OfficeTeam) =>
    Math.min(...t.members.map((a) => ORDER.indexOf(effectiveState(a))));
  return [...teams.values()]
    .map((t) => ({ ...t, members: sortAgents(t.members) }))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Сколько всего параллелится: работающие сессии плюс их субагенты. */
export function parallelLine(agents: OfficeAgent[]): string {
  const sessions = agents.filter(isBusy).length;
  const subs = agents.reduce((sum, a) => sum + subagentCount(a), 0);
  return `⚡ **Сейчас параллельно: ${sessions + subs}** — ${plural(sessions, 'сессия', 'сессии', 'сессий')} + ${plural(subs, 'субагент', 'субагента', 'субагентов')}`;
}

/** Строки отдела: шапка с итогами и сотрудники; отдел из одного — одной строкой. */
function teamLines(team: OfficeTeam, now: number, showOwner: boolean, grant?: string): string[] {
  const only = team.members.length === 1 ? team.members[0] : undefined;
  if (only)
    return [agentLine(only, now, showOwner, ` · ${people(1)}${grant ? ` · ${grant}` : ''}`)];
  const busy = team.members.filter(isBusy).length;
  const subs = team.members.reduce((sum, a) => sum + subagentCount(a), 0);
  const facts = [
    `${people(team.members.length)}, работают ${busy}`,
    subs ? `🤖 ${plural(subs, 'субагент', 'субагента', 'субагентов')}` : '',
    grant ?? '',
    showOwner ? (team.members[0]?.owner ?? '') : '',
  ].filter(Boolean);
  return [
    `**Отдел ${team.name}** · ${facts.join(' · ')}`,
    ...team.members.map((a) => `> ${agentLine(a, now)}`),
  ];
}

/** Доска целиком: описание эмбеда (до 4096 символов). */
export function renderOffice(
  project: string,
  agents: OfficeAgent[],
  rigs: OfficeRig[],
  now: number,
  goals: string[][] = [],
  /** Гранты отделов словами: имя отдела → «~2% из 5%». */
  grants: ReadonlyMap<string, string> = new Map(),
): OfficeBoard {
  const sorted = sortAgents(visible(agents));
  const teams = teamsOf(sorted);
  const showOwner = new Set(sorted.map((a) => a.owner)).size > 1;
  const lines: string[] = [];
  for (const goal of goals) lines.push(...goal, '');
  if (sorted.length === 0)
    lines.push(
      'Агентов пока нет. Нажми **Запустить агента** — он начнёт работу в папке проекта на твоём компьютере, а писать ему можно в «чате».',
    );
  else
    lines.push(
      parallelLine(sorted),
      `-# ${plural(teams.length, 'отдел', 'отдела', 'отделов')} · ${plural(sorted.length, 'сессия', 'сессии', 'сессий')}: ${summaryLine(sorted)}`,
      '',
    );
  const blocks = [
    ...sorted.filter((a) => a.lead).map((a) => [agentLine(a, now, showOwner)]),
    ...teams.map((t) => teamLines(t, now, showOwner, t.rig ? undefined : grants.get(t.name))),
  ];
  let used = lines.join('\n').length;
  let hidden = 0;
  for (const block of blocks)
    for (const row of block) {
      if (hidden > 0 || used + row.length > 3700) {
        hidden += 1;
        continue;
      }
      lines.push(row);
      used += row.length + 1;
    }
  if (hidden > 0) lines.push(`…и ещё ${plural(hidden, 'строка', 'строки', 'строк')}: «Подробнее»`);
  for (const r of rigs)
    lines.push(
      '',
      `Команда OpenRig **${r.name}**: ${r.running > 0 ? `работает (${r.running} из ${r.total})` : 'выключена'}`,
    );
  const busy = (s: AgentState) => sorted.some((a) => effectiveState(a) === s);
  const color = busy('waiting') || busy('error') ? 0xf1c40f : busy('working') ? 0x2ecc71 : 0x95a5a6;
  return { title: `Офис · ${project}`, description: lines.join('\n').slice(0, 4096), color };
}

/** «Подробнее»: по отделам — кто на какой модели и что делают его субагенты (до 4096 символов). */
export function detailsText(agents: OfficeAgent[], now: number): string {
  const sorted = sortAgents(visible(agents));
  if (sorted.length === 0) return 'Агентов пока нет.';
  const block = (a: OfficeAgent): string[] => {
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
      a.effort ? `эффорт ${a.effort}` : undefined,
      s?.contextPct !== undefined
        ? `память разговора занята на ${Math.round(s.contextPct)}%`
        : s?.contextTokens
          ? `в памяти разговора ${tokens(s.contextTokens)} токенов`
          : undefined,
      a.subagentsTotal ? `субагентов за всё время ${a.subagentsTotal}` : undefined,
      where,
    ].filter(Boolean);
    return [
      agentLine(a, now),
      `-# ${facts.join(' · ')}`,
      ...(a.online ? (a.subagents ?? []) : []).map((sub) => {
        const time = ago(new Date(sub.since * 1000).toISOString(), now);
        const about = [sub.model ? shortModel(sub.model) : '', time ?? ''].filter(Boolean);
        return `> 🤖 ${sub.task}${about.length ? ` — ${about.join(', ')}` : ''}`;
      }),
    ];
  };
  const lines = [
    parallelLine(sorted),
    ...sorted.filter((a) => a.lead).flatMap(block),
    ...teamsOf(sorted).flatMap((t) => [
      ...(t.members.length > 1 ? ['', `**Отдел ${t.name}** · ${people(t.members.length)}`] : []),
      ...t.members.flatMap(block),
    ]),
  ];
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > 4000) {
      out.push('…');
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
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
