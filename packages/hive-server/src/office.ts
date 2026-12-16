import { renderCode } from './i18n/codes.js';
import type { Messages } from './i18n/index.js';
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

function ago(iso: string | undefined, now: number, m: Messages): string | undefined {
  if (!iso) return undefined;
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return undefined;
  if (minutes < 60) return m.office.agoMin(minutes);
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? m.office.agoHour(hours) : m.office.agoDay(Math.floor(hours / 24));
}

/** Что делает агент: фраза по коду на языке сервера, иначе запасной текст подключения. */
export function activityText(status: AgentStatus | undefined, m: Messages): string | undefined {
  if (status?.act)
    return renderCode(m.codes, status.act.code, status.act.params) ?? status.activity;
  return status?.activity;
}

/** Почему агент ждёт или упал: так же — по коду, иначе запасной текст. */
export function reasonText(status: AgentStatus | undefined, m: Messages): string | undefined {
  if (status?.reasonCode)
    return renderCode(m.codes, status.reasonCode.code, status.reasonCode.params) ?? status.reason;
  return status?.reason;
}

/** Что агент делает — одной фразой. */
export function stateText(agent: OfficeAgent, now: number, m: Messages): string {
  const s = agent.status;
  const t = m.office.state;
  switch (effectiveState(agent)) {
    case 'working':
      return activityText(s, m) ?? t.working;
    case 'listening':
    case 'idle': {
      const since = ago(s?.lastAt, now, m);
      return since ? t.idleFor(since) : t.idle;
    }
    case 'waiting':
      return t.waiting;
    case 'compacting':
      return t.compacting;
    case 'starting':
      return t.starting;
    case 'error': {
      const reason = reasonText(s, m);
      return reason ? t.errorWhy(reason) : t.error;
    }
    case 'offline':
      return agent.managed || agent.rigSeat ? t.offlineManaged : t.offlineManual;
  }
}

/** Сколько субагентов у агента сейчас: список от сервиса запуска или число от плагина. */
export function subagentCount(agent: OfficeAgent): number {
  return agent.online ? (agent.subagents?.length ?? agent.status?.subagents ?? 0) : 0;
}

/** «🤖 3 субагента (sonnet ×2, haiku)». */
function subagentText(agent: OfficeAgent, m: Messages): string {
  const count = subagentCount(agent);
  if (count === 0) return '';
  const models = new Map<string, number>();
  for (const s of agent.subagents ?? [])
    if (s.model) models.set(shortModel(s.model), (models.get(shortModel(s.model)) ?? 0) + 1);
  const list = [...models].map(([m, n]) => (n > 1 ? `${m} ×${n}` : m)).join(', ');
  return m.office.subagentsLine(m.office.subagents(count), list);
}

/** Строка агента на доске. */
export function agentLine(
  agent: OfficeAgent,
  now: number,
  m: Messages,
  showOwner = false,
  about = agent.lead ? m.office.lead : '',
): string {
  const icon = STATE_ICON[effectiveState(agent)];
  const owner = showOwner ? ` (${agent.owner})` : '';
  const review = agent.review ? m.office.review : '';
  const bg = agent.background ? m.office.background(agent.background) : '';
  return `${icon} **${agent.name}**${about}${owner}${review}${subagentText(agent, m)}${bg} — ${stateText(agent, now, m)}`.slice(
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
export function summaryLine(agents: OfficeAgent[], m: Messages): string {
  const list = visible(agents);
  const count = (...states: AgentState[]) =>
    list.filter((a) => states.includes(effectiveState(a))).length;
  const s = m.office.summary;
  return [
    count('working', 'compacting', 'starting')
      ? s.working(count('working', 'compacting', 'starting'))
      : '',
    count('waiting') ? s.waiting(count('waiting')) : '',
    count('error') ? s.error(count('error')) : '',
    count('listening', 'idle') ? s.idle(count('listening', 'idle')) : '',
    count('offline') ? s.offline(count('offline')) : '',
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
export function parallelLine(agents: OfficeAgent[], m: Messages): string {
  const sessions = agents.filter(isBusy).length;
  const subs = agents.reduce((sum, a) => sum + subagentCount(a), 0);
  return m.office.parallel(sessions + subs, m.office.sessions(sessions), m.office.subagents(subs));
}

/** Строки отдела: шапка с итогами и сотрудники; отдел из одного — одной строкой. */
function teamLines(
  team: OfficeTeam,
  now: number,
  showOwner: boolean,
  m: Messages,
  grant?: string,
): string[] {
  const only = team.members.length === 1 ? team.members[0] : undefined;
  if (only)
    return [
      agentLine(only, now, m, showOwner, ` · ${m.office.people(1)}${grant ? ` · ${grant}` : ''}`),
    ];
  const busy = team.members.filter(isBusy).length;
  const subs = team.members.reduce((sum, a) => sum + subagentCount(a), 0);
  const facts = [
    m.office.teamWorking(m.office.people(team.members.length), busy),
    subs ? `🤖 ${m.office.subagents(subs)}` : '',
    grant ?? '',
    showOwner ? (team.members[0]?.owner ?? '') : '',
  ].filter(Boolean);
  return [
    `${m.office.department(team.name)} · ${facts.join(' · ')}`,
    ...team.members.map((a) => `> ${agentLine(a, now, m)}`),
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
  m: Messages,
): OfficeBoard {
  const sorted = sortAgents(visible(agents));
  const teams = teamsOf(sorted);
  const showOwner = new Set(sorted.map((a) => a.owner)).size > 1;
  const lines: string[] = [];
  for (const goal of goals) lines.push(...goal, '');
  if (sorted.length === 0) lines.push(m.office.empty);
  else
    lines.push(
      parallelLine(sorted, m),
      m.office.overview(
        m.office.departments(teams.length),
        m.office.sessions(sorted.length),
        summaryLine(sorted, m),
      ),
      '',
    );
  const blocks = [
    ...sorted.filter((a) => a.lead).map((a) => [agentLine(a, now, m, showOwner)]),
    ...teams.map((t) => teamLines(t, now, showOwner, m, t.rig ? undefined : grants.get(t.name))),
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
  if (hidden > 0) lines.push(m.office.more(m.office.rows(hidden)));
  for (const r of rigs) lines.push('', m.office.rigLine(r.name, r.running, r.total));
  const busy = (s: AgentState) => sorted.some((a) => effectiveState(a) === s);
  const color = busy('waiting') || busy('error') ? 0xf1c40f : busy('working') ? 0x2ecc71 : 0x95a5a6;
  return { title: m.office.title(project), description: lines.join('\n').slice(0, 4096), color };
}

/** «Подробнее»: по отделам — кто на какой модели и что делают его субагенты (до 4096 символов). */
export function detailsText(agents: OfficeAgent[], now: number, m: Messages): string {
  const sorted = sortAgents(visible(agents));
  if (sorted.length === 0) return m.office.detailsEmpty;
  const block = (a: OfficeAgent): string[] => {
    const s = a.status;
    const f = m.office.facts;
    const where = a.rigSeat
      ? m.office.where.rigSeat
      : a.managed
        ? m.office.where.managed
        : m.office.where.manual;
    const facts = [
      f.owner(a.owner),
      a.harness === 'codex' ? 'Codex' : a.harness === 'openrig' ? 'OpenRig' : 'Claude Code',
      s?.model ? f.model(shortModel(s.model)) : a.model ? f.model(a.model) : undefined,
      a.effort ? f.effort(a.effort) : undefined,
      s?.contextPct !== undefined
        ? f.contextPct(Math.round(s.contextPct))
        : s?.contextTokens
          ? f.contextTokens(tokens(s.contextTokens))
          : undefined,
      a.subagentsTotal ? f.subagentsTotal(a.subagentsTotal) : undefined,
      where,
    ].filter(Boolean);
    return [
      agentLine(a, now, m),
      `-# ${facts.join(' · ')}`,
      ...(a.online ? (a.subagents ?? []) : []).map((sub) => {
        const time = ago(new Date(sub.since * 1000).toISOString(), now, m);
        const about = [sub.model ? shortModel(sub.model) : '', time ?? ''].filter(Boolean);
        return `> 🤖 ${sub.task || m.office.subagentFallback}${about.length ? ` — ${about.join(', ')}` : ''}`;
      }),
    ];
  };
  const lines = [
    parallelLine(sorted, m),
    ...sorted.filter((a) => a.lead).flatMap(block),
    ...teamsOf(sorted).flatMap((t) => [
      ...(t.members.length > 1
        ? ['', `${m.office.department(t.name)} · ${m.office.people(t.members.length)}`]
        : []),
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
