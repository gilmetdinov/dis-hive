import { ruPlural } from '../plural.js';

/** Office board, "Details" and everything built from agent state in them. */
export const office = {
  title: (project: string) => `Офис · ${project}`,
  /** Start of the board title: the board is found by it (in any language, also before a change). */
  titlePrefix: 'Офис',
  footer: 'Обновляется само. Писать агентам — в «чате».',
  empty:
    'Агентов пока нет. Нажми **Запустить агента** — он начнёт работу в папке проекта на твоём компьютере, а писать ему можно в «чате».',
  agoMin: (n: number) => `${n} мин`,
  agoHour: (n: number) => `${n} ч`,
  agoDay: (n: number) => `${n} д`,
  sessions: (n: number) => ruPlural(n, 'сессия', 'сессии', 'сессий'),
  subagents: (n: number) => ruPlural(n, 'субагент', 'субагента', 'субагентов'),
  departments: (n: number) => ruPlural(n, 'отдел', 'отдела', 'отделов'),
  rows: (n: number) => ruPlural(n, 'строка', 'строки', 'строк'),
  people: (n: number) => ruPlural(n, 'сотрудник', 'сотрудника', 'сотрудников'),
  state: {
    working: 'работает',
    idle: 'свободен',
    idleFor: (since: string) => `свободен ${since}`,
    waiting: 'ждёт твоего ответа — карточка в «решениях»',
    compacting: 'освобождает память (сжимает разговор)',
    starting: 'запускается',
    error: 'упал',
    errorWhy: (reason: string) => `упал: ${reason}`,
    offlineManaged: 'выключен',
    offlineManual: 'не подключён',
  },
  lead: ' · главный',
  review: ' · ⏳ ждёт приёмки',
  background: (n: number) => ` · ⚙ фоновых: ${n}`,
  subagentsLine: (count: string, models: string) => ` · 🤖 ${count}${models ? ` (${models})` : ''}`,
  summary: {
    working: (n: number) => `работают ${n}`,
    waiting: (n: number) => `ждут тебя ${n}`,
    error: (n: number) => `упали ${n}`,
    idle: (n: number) => `свободны ${n}`,
    offline: (n: number) => `выключены ${n}`,
  },
  parallel: (total: number, sessions: string, subagents: string) =>
    `⚡ **Сейчас параллельно: ${total}** — ${sessions} + ${subagents}`,
  overview: (departments: string, sessions: string, summary: string) =>
    `-# ${departments} · ${sessions}: ${summary}`,
  department: (name: string) => `**Отдел ${name}**`,
  teamWorking: (people: string, busy: number) => `${people}, работают ${busy}`,
  more: (rows: string) => `…и ещё ${rows}: «Подробнее»`,
  rigLine: (name: string, running: number, total: number) =>
    `Команда OpenRig **${name}**: ${running > 0 ? `работает (${running} из ${total})` : 'выключена'}`,
  detailsTitle: (project: string) => `Офис · ${project} · подробно`,
  detailsEmpty: 'Агентов пока нет.',
  where: {
    rigSeat: 'место в команде OpenRig',
    managed: 'запущен из Discord',
    manual: 'запущен вручную в терминале',
  },
  facts: {
    owner: (name: string) => `владелец ${name}`,
    model: (model: string) => `модель ${model}`,
    effort: (level: string) => `эффорт ${level}`,
    contextPct: (pct: number) => `память разговора занята на ${pct}%`,
    contextTokens: (tokens: string) => `в памяти разговора ${tokens} токенов`,
    subagentsTotal: (n: number) => `субагентов за всё время ${n}`,
  },
  subagentFallback: 'субагент',
  /** Buttons and menu under the board. */
  peekPlaceholder: 'Что у агента на экране…',
  launch: 'Запустить агента',
  rigStart: (name: string) => `Запустить команду ${name}`,
  goal: 'Задача',
  details: 'Подробнее',
  manage: 'Управление',
};
