import { z } from 'zod';
import type { Language } from './i18n/index.js';

/**
 * Протокол MVP «плагин ↔ Hub» (wire v1): JSON-объект на WebSocket-сообщение.
 *
 * Отклонение от spec 6.2 на время MVP: Bridge не отдельный демон устройства, а MCP-сервер
 * внутри каждой сессии (плагин Claude/Codex) или адаптер OpenRig, объявляющий несколько
 * агентов. Поля названы так, чтобы позже лечь на конверт `protocol` без потерь.
 */

export const WIRE_VERSION = 1;

export const harnessSchema = z.enum(['claude', 'codex', 'openrig', 'other']);
export type Harness = z.infer<typeof harnessSchema>;

/** Имя агента: видно в Discord и используется для адресации (`@имя`, `send_to_agent`). */
/** Больше сотрудников в одном отделе не поднимаем. */
export const MAX_TEAM = 6;

export const agentNameSchema = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'agent name: lowercase latin letters, digits, . _ -');

export const agentDeclSchema = z.object({
  name: agentNameSchema,
  harness: harnessSchema,
  /** Департамент для упоминания ролью `<проект>-dept-<role>` (вариант A, 8.4). */
  role: z
    .string()
    .regex(/^[a-z0-9-]{2,24}$/)
    .optional(),
  cwd: z.string().max(300).optional(),
  /** Принимать задачи не только от владельца, но и от других операторов проекта. */
  open: z.boolean().default(false),
  /**
   * «Руки» уже существующего агента того же владельца (плагин внутри места OpenRig): инструменты
   * действуют от имени агента, но доставка остаётся у его основного подключения (адаптера рига).
   */
  attach: z.boolean().default(false),
  /** Постоянный агент (отдел из реестра): остаётся в офисе и не в сети — с кнопкой перезапуска. */
  persistent: z.boolean().default(false),
  /**
   * Метка процесса сессии (случайная при каждом запуске плагина). Hub сверяет её с той, что была
   * у вопроса или разрешения: другая метка — спрашивавшей сессии уже нет. Старые клиенты не шлют.
   */
  session: z.string().min(1).max(64).optional(),
});
export type AgentDecl = z.infer<typeof agentDeclSchema>;

/** Состояние агента для офиса (и тревог): одинаково от плагина и от адаптера рига. */
export const agentStateSchema = z.enum([
  'working',
  'idle',
  'listening',
  'waiting',
  'compacting',
  'starting',
  'offline',
  'error',
]);

/** Что подключение умеет делать с агентом по кнопкам из Discord. */
export type AgentState = z.infer<typeof agentStateSchema>;

export const controlSchema = z.enum(['peek', 'keys', 'restart']);
export type Control = z.infer<typeof controlSchema>;

/**
 * Фраза для человека кодом: Hub собирает её на языке сервера (`i18n/codes.ts`). Старый Hub код
 * не знает и показывает обычный текст рядом, поэтому поле всегда дополняет `text`, а не заменяет.
 */
export const codedSchema = z.object({
  code: z.string().min(1).max(64),
  params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
});
export type CodedMessage = z.infer<typeof codedSchema>;

export const dialogSchema = z.object({
  question: z.string().max(1500),
  options: z
    .array(z.object({ key: z.string().min(1).max(2), label: z.string().min(1).max(80) }))
    .max(6),
});

export const agentStatusSchema = z.object({
  agent: agentNameSchema,
  state: agentStateSchema,
  activity: z.string().max(200).optional(),
  model: z.string().max(60).optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextPct: z.number().min(0).max(100).optional(),
  subagents: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  lastAt: z.string().max(40).optional(),
  /** Что делает: код с параметрами; `activity` — запасной английский текст. */
  act: codedSchema.optional(),
  /** Почему ждёт/упал — для тревоги. */
  reason: z.string().max(300).optional(),
  /** Причина кодом (`dialog.*`, `rig.waiting`); `reason` — запасной английский текст. */
  reasonCode: codedSchema.optional(),
  /** Вопрос в терминале (диалог Claude/Codex): текст и варианты — кнопками в «решениях». */
  dialog: dialogSchema.optional(),
  controls: z.array(controlSchema).default([]),
});
export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** Файл во вложении: имя и содержимое base64 (до 8 МБ). */
const fileSchema = z.object({
  name: z.string().min(1).max(120),
  data: z.string().max(11_200_000),
});

export const controlActionSchema = z.enum([
  'peek',
  'enter',
  'escape',
  'restart',
  /** Нажать клавишу варианта ответа (target — «1», «2»…). */
  'key',
  /** Сервис запуска: поднять новую сессию (target — JSON LaunchRequest). */
  'launch',
  /** Сервис запуска: выключить сессию (агент остаётся в списке выключенным). */
  'shutdown',
  /** Сервис запуска: убрать выключенную сессию из списка. */
  'forget',
  /** Сервис запуска: сменить эффорт сессии (target — уровень). */
  'effort',
  'rig_up',
  'rig_down',
  'rig_restart',
  /** Сервис запуска: закрыть отдел целиком или часть сотрудников (target — JSON CloseRequest). */
  'close_dept',
  /** Сервис запуска: удалить worktree по решению человека (target — JSON WorktreeRemoval). */
  'worktree_remove',
]);
export type ControlAction = z.infer<typeof controlActionSchema>;

/** Уровни эффорта Claude Code (`--effort`); у Codex max → xhigh. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const effortSchema = z.enum(EFFORTS);
export type Effort = z.infer<typeof effortSchema>;

/** Что запустить: harness и модель, имя агента, папка, первая задача. */
export const launchRequestSchema = z.object({
  name: agentNameSchema,
  harness: z.enum(['claude', 'codex']),
  model: z.string().max(40).optional(),
  effort: effortSchema.optional(),
  role: z.string().max(24).optional(),
  /** Отдел, в который нанимают эту сессию. */
  dept: agentNameSchema.optional(),
  cwd: z.string().max(500).optional(),
  task: z.string().max(8000).optional(),
  lead: z.boolean().default(false),
});
export type LaunchRequest = z.infer<typeof launchRequestSchema>;

/** Сессия, которую держит сервис запуска на компьютере владельца. */
export const managedSessionSchema = z.object({
  name: agentNameSchema,
  harness: z.string().max(20),
  model: z.string().max(40).optional(),
  effort: z.string().max(10).optional(),
  /** Фоновых задач у сессии (шеллы, субагенты) — число из подвала экрана. */
  background: z.number().int().min(0).max(99).optional(),
  /** Субагенты, которые работают прямо сейчас. */
  subagents: z
    .array(
      z.object({
        task: z.string().max(80),
        model: z.string().max(40).optional(),
        since: z.number().int().nonnegative(),
      }),
    )
    .max(50)
    .optional(),
  /** Сколько субагентов сессия запустила за всё время. */
  subagentsTotal: z.number().int().nonnegative().optional(),
  role: z.string().max(24).optional(),
  dept: agentNameSchema.optional(),
  /** Лид проекта: отделы закрываются, лид — никогда. */
  lead: z.boolean().optional(),
  /** Когда сессию завели в реестре (ISO): свежую сверка не трогает. */
  startedAt: z.string().max(40).optional(),
  /** Стоимость разговора по строке состояния Claude, USD (оценка расхода отдела). */
  costUsd: z.number().min(0).optional(),
  /** Сколько долларов весит 1% недели на моделях этой сессии. */
  usdPerPct: z.number().positive().optional(),
  running: z.boolean(),
  /** Вопрос на экране сессии, пока агент ещё не подключился (доверие папке и т.п.). */
  dialog: dialogSchema.optional(),
});
export type ManagedSessionInfo = z.infer<typeof managedSessionSchema>;

/** Окно лимита подписки: сессия (5 ч), неделя, неделя по модели. */
export const usageWindowSchema = z.object({
  kind: z.enum(['session', 'week', 'week_model']),
  /** Для week_model — какая модель («Fable»). */
  label: z.string().max(40).optional(),
  usedPct: z.number().min(0).max(1000),
  /** Unix-время сброса, секунды. */
  resetsAt: z.number().int().optional(),
});
export const usageAccountSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  plan: z.string().max(40).optional(),
  windows: z.array(usageWindowSchema).max(6),
  /** Когда цифры сняты (ISO). */
  at: z.string().max(40),
});
export type UsageAccount = z.infer<typeof usageAccountSchema>;

/** Сервис запуска (dis-hive host): что умеет и где работает. */
export const hostInfoSchema = z.object({
  platform: z.string().max(20),
  canLaunch: z.boolean(),
  harnesses: z.array(z.enum(['claude', 'codex'])).max(2),
  cwd: z.string().max(500).optional(),
  why: z.string().max(300).optional(),
  /** То же, что `why`, кодом (`host.why*`). */
  whyCode: codedSchema.optional(),
  /** Что умеет сервис запуска сверх прежнего (`close_dept`): старый их не присылает. */
  features: z.array(z.string().max(40)).max(20).optional(),
});
export type HostInfo = z.infer<typeof hostInfoSchema>;

/** Сервис запуска умеет закрывать отдел сам (сессии, реестр, worktree). */
export const FEATURE_CLOSE_DEPT = 'close_dept';

/**
 * Квитанции о доставке. Hub держит письмо, ответ и вердикт у себя (и на диске), пока клиент не
 * пришлёт `got` с его id; после обрыва и переподключения шлёт заново тот же id. Клиент повтор
 * узнаёт по id и агенту не показывает (`Receipts`): письмо не теряется и не задваивается.
 */
export const FEATURE_RECEIPTS = 'receipts';

/** Сколько последних id помнит клиент для отсева повторов. */
const RECEIPTS_SEEN = 2000;

/** Сторона клиента: что уже получено (повтор после обрыва — не показывать) и что подтвердить. */
export class Receipts {
  private readonly seen = new Set<string>();

  /** Первый раз видим это письмо: `true` — показать агенту; `false` — повтор. */
  fresh(agent: string, id: string): boolean {
    const key = `${agent}/${id}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > RECEIPTS_SEEN) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

/** Id сообщения Hub, на которое нужна квитанция (`deliver`, `answer`, `verdict`). */
export function receiptId(msg: ServerMessage): { agent: string; id: string } | undefined {
  if (msg.t === 'deliver') return { agent: msg.agent, id: msg.msg.id };
  if ((msg.t === 'answer' || msg.t === 'verdict') && msg.id)
    return { agent: msg.agent, id: msg.id };
  return undefined;
}

/** Почему отдел закрывается. */
export const closeReasonSchema = z.enum([
  'goal_done',
  'lead',
  'human',
  'grant_over',
  'dead',
  'orphan',
]);
export type CloseReason = z.infer<typeof closeReasonSchema>;

/** Закрыть отдел: `whole` — все его сессии (по метке отдела в реестре), иначе только `members`. */
export const closeRequestSchema = z.object({
  dept: agentNameSchema,
  members: z.array(agentNameSchema).max(50),
  whole: z.boolean(),
  reason: closeReasonSchema,
});
export type CloseRequest = z.infer<typeof closeRequestSchema>;

/** Worktree, который отдел оставил с работой: решение за человеком. */
export const keptWorktreeSchema = z.object({
  repo: z.string().max(500),
  path: z.string().max(500),
  branch: z.string().max(200).optional(),
  /** Изменённых отслеживаемых файлов. */
  changed: z.number().int().nonnegative(),
  /** Неотслеживаемых файлов не из .gitignore. */
  untracked: z.number().int().nonnegative(),
  /** Коммитов, которых нет ни в одной другой ветке. */
  unmerged: z.number().int().nonnegative(),
  /** Там ещё работает процесс. */
  busy: z.boolean().default(false),
});
export type KeptWorktree = z.infer<typeof keptWorktreeSchema>;

/** Итог закрытия от сервиса запуска. */
export const closeReportSchema = z.object({
  stopped: z.array(agentNameSchema).max(50),
  /** Не отдел (лид, ручной агент) или нет в реестре: не тронуты. */
  skipped: z.array(agentNameSchema).max(50).default([]),
  removed: z
    .array(
      z.object({
        path: z.string().max(500),
        branch: z.string().max(200).optional(),
        /** Ветку удалили (`git branch -d`); нет — осталась (не влита в текущую). */
        branchDeleted: z.boolean().default(false),
      }),
    )
    .max(50)
    .default([]),
  kept: z.array(keptWorktreeSchema).max(50).default([]),
  errors: z.array(z.string().max(300)).max(20).default([]),
});
export type CloseReport = z.infer<typeof closeReportSchema>;

/** Удалить worktree по решению человека: работа в нём пропадёт. */
export const worktreeRemovalSchema = z.object({
  repo: z.string().max(500),
  path: z.string().max(500),
});
export type WorktreeRemoval = z.infer<typeof worktreeRemovalSchema>;

// ── плагин → Hub ─────────────────────────────────────────────────────────────

/**
 * Id запроса, на который Hub отвечает `ack`: Hub возвращает его в `ack.id` (и в `error.ackId`).
 * Hub обрабатывает запросы параллельно, и квитанции приходят не по порядку: без id клиент
 * сопоставлял их очередью и при параллельных вызовах отдавал инструменту чужой ответ.
 * Старый клиент id не шлёт — ему квитанции по-прежнему без id, по порядку.
 */
const ackIdSchema = z.string().min(1).max(64).optional();

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    v: z.literal(WIRE_VERSION),
    token: z.string().min(16).max(256),
    agents: z.array(agentDeclSchema).max(50),
    /** Подключение — сервис запуска сессий на компьютере владельца (без своих агентов). */
    host: hostInfoSchema.optional(),
    /** Что клиент умеет сверх v1 (`receipts`); старый Hub поле отбрасывает. */
    features: z.array(z.string().max(40)).max(20).optional(),
  }),
  z.object({
    t: z.literal('post'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    text: z.string().max(8000),
    /** Discord message id, на который отвечаем (иначе — в последний тред агента). */
    replyTo: z.string().optional(),
    /** Публиковать в основной канал проекта, а не в тред. */
    channel: z.enum(['work', 'decisions', 'artifacts']).optional(),
    /** Служебная фраза кодом (адаптер рига): `text` — запасной английский вариант. */
    notice: codedSchema.optional(),
    /** Пометка в конце текста кодом (адаптер рига: «ход прерван»); старый Hub её не покажет. */
    tail: codedSchema.optional(),
    files: z.array(fileSchema).max(5).optional(),
  }),
  z.object({
    t: z.literal('ask'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    askId: z.string().min(1).max(64),
    question: z.string().min(1).max(1500),
    options: z.array(z.string().min(1).max(80)).min(1).max(5),
  }),
  z.object({
    t: z.literal('send'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    to: agentNameSchema,
    text: z.string().min(1).max(8000),
  }),
  /** Пометка «к сведению» агенту любого владельца: информация, не задача. */
  z.object({
    t: z.literal('note'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    to: agentNameSchema,
    text: z.string().min(1).max(8000),
  }),
  /** История канала проекта или треда: work|decisions|artifacts, id треда или ссылка Discord. */
  z.object({
    t: z.literal('history'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    where: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  z.object({ t: z.literal('threads'), reqId: z.string().min(1).max(64), agent: agentNameSchema }),
  /** Уборка: архивировать треды проекта (обратимо — тред оживает, если в него написать). */
  z.object({
    t: z.literal('archive'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    threadIds: z
      .array(z.string().regex(/^\d{5,25}$/))
      .min(1)
      .max(50),
    reason: z.string().max(200).default(''),
  }),
  /** Запрос разрешения из сессии (канал Claude): карточка ✅/🛑 владельцу в decisions. */
  z.object({
    t: z.literal('permission'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    requestId: z.string().min(1).max(64),
    tool: z.string().min(1).max(100),
    description: z.string().max(1000).default(''),
    preview: z.string().max(1500).default(''),
  }),
  /** Документ: полный текст и вложения — в канал «документы», в чат — одна строка со ссылкой. */
  z.object({
    t: z.literal('doc'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    title: z.string().min(1).max(100),
    summary: z.string().min(1).max(400),
    markdown: z.string().max(200_000).default(''),
    files: z.array(fileSchema).max(5).optional(),
  }),
  /** Приёмка: карточка владельцу в «решения» — принять / доработать / отклонить. */
  z.object({
    t: z.literal('review'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    summary: z.string().min(1).max(600),
    links: z.array(z.string().max(300)).max(5).default([]),
    files: z.array(fileSchema).max(5).optional(),
  }),
  /** Лид предлагает супер-грант: задачу, собранную из разговора с владельцем, и её бюджет. */
  z.object({
    t: z.literal('goal'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    title: z.string().min(1).max(100),
    summary: z.string().min(1).max(1500),
    plan: z.string().max(1500).default(''),
    budgetPct: z.number().min(1).max(100),
    links: z.array(z.string().max(300)).max(5).default([]),
  }),
  /** Заявка лида на грант отдела из бюджета задачи (новый отдел или прибавка). */
  z.object({
    t: z.literal('grant'),
    ackId: ackIdSchema,
    agent: agentNameSchema,
    name: agentNameSchema,
    pct: z.number().min(0.5).max(100),
    reason: z.string().min(1).max(600),
    brief: z.string().max(4000).default(''),
    /** Сколько сотрудников (сессий) в отделе. */
    sessions: z.number().int().min(1).max(MAX_TEAM).optional(),
    /** Кто с чего начинает: по строке на сотрудника. */
    parts: z.array(z.string().max(600)).max(MAX_TEAM).optional(),
    role: z.string().max(24).optional(),
    model: z.string().max(40).optional(),
    effort: effortSchema.optional(),
  }),
  /** Статус агентов подключения (шлётся при изменении и раз в ~30 с). */
  z.object({
    t: z.literal('status'),
    agents: z.array(agentStatusSchema).max(50),
    /** Подключение — адаптер рига: имя и состояние рига (для кнопок up/down/restart). */
    rig: z
      .object({ name: z.string().max(60), running: z.number().int(), total: z.number().int() })
      .optional(),
  }),
  /** Ответ на `control` из Discord. */
  z.object({
    t: z.literal('control_result'),
    reqId: z.string().min(1).max(64),
    ok: z.boolean(),
    text: z.string().max(6000).default(''),
    /** Итог кодом: Hub скажет его на языке сервера; `text` — запасной английский вариант. */
    result: codedSchema.optional(),
    /** Пометка над текстом (над экраном агента: «экрана нет, вот шаги по журналу»). */
    note: codedSchema.optional(),
    /** Итог `close_dept`: старый Hub это поле не знает и отбрасывает. */
    closed: closeReportSchema.optional(),
  }),
  /** Лид закрывает отдел или сотрудника: закрывает Hub через сервис запуска владельца. */
  z.object({
    t: z.literal('retire'),
    reqId: z.string().min(1).max(64),
    agent: agentNameSchema,
    name: agentNameSchema,
  }),
  /** Сервис запуска: лимиты подписок владельца компьютера (Claude, Codex). */
  z.object({ t: z.literal('usage'), accounts: z.array(usageAccountSchema).max(4) }),
  /** Сервис запуска: сессии, которые он держит (включённые и выключенные). */
  z.object({
    t: z.literal('sessions'),
    sessions: z.array(managedSessionSchema).max(50),
    /** Сколько долларов весит 1% недельного лимита Claude владельца (для бюджета задач). */
    usdPerPct: z.number().positive().optional(),
  }),
  z.object({ t: z.literal('list'), reqId: z.string().min(1).max(64) }),
  z.object({ t: z.literal('ping') }),
  /**
   * Квитанция: письма (`deliver`), ответы (`answer`) и вердикты (`verdict`) с этими id получены.
   * Шлёт только клиент, которому Hub в `welcome` объявил `receipts`.
   */
  z.object({
    t: z.literal('got'),
    agent: agentNameSchema,
    ids: z.array(z.string().min(1).max(100)).min(1).max(100),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ── Hub → плагин ─────────────────────────────────────────────────────────────

export interface DeliveredMessage {
  /** Discord message id (для `replyTo`) или id сообщения шины. */
  id: string;
  /** human — человек; agent — задача от агента того же владельца; note — «к сведению» от чужого агента. */
  kind: 'human' | 'agent' | 'note';
  /** Отображаемое имя автора: ник Discord или имя агента. */
  author: string;
  authorId: string;
  /** Письмо агента: кто он в проекте — `lead` или его отдел (для шапки письма). */
  authorRole?: string;
  text: string;
  channel: string;
  threadId?: string;
  /** Вложения сообщения Discord: подключение само скачивает их и даёт агенту путь. */
  attachments?: Array<{ name: string; url: string; size: number; contentType?: string }>;
}

export interface AgentListing {
  name: string;
  owner: string;
  harness: Harness;
  role?: string;
  online: boolean;
  /** Отдел агента (по гранту или по записи сервиса запуска). */
  dept?: string;
  /** Лид проекта. */
  lead?: boolean;
  /** Состояние по последнему статусу: working, idle, listening, waiting… */
  state?: AgentState;
  /** Что делает сейчас (по последнему статусу). */
  activity?: string;
}

export interface HistoryMessage {
  id: string;
  at: string;
  /** Ник человека или подпись вебхука агента («имя · владелец»). */
  author: string;
  kind: 'human' | 'agent' | 'bot';
  text: string;
}

export interface ThreadListing {
  id: string;
  name: string;
  /** Последняя активность (ISO), если известна. */
  lastActive?: string;
  parent: string;
  messages: number;
  archived: boolean;
}

export type ServerMessage =
  | {
      t: 'welcome';
      v: typeof WIRE_VERSION;
      project: string;
      user: { id: string; name: string };
      agents: string[];
      /** Язык сервера: на нём пишем людям в Discord, в документах и голосом. */
      lang?: Language;
      /** Что Hub умеет сверх v1 (`receipts`): клиент включает это, только увидев здесь. */
      features?: string[];
    }
  /** Язык сервера сменили. */
  | { t: 'lang'; lang: Language }
  | { t: 'deliver'; agent: string; msg: DeliveredMessage }
  /** `id` — для квитанции и защиты от повтора (нет у старого Hub). */
  | { t: 'answer'; agent: string; askId: string; answer: string; author: string; id?: string }
  | { t: 'list'; reqId: string; agents: AgentListing[] }
  | { t: 'stop'; agent: string; scope: 'project' | 'session'; by: string }
  | {
      t: 'history';
      reqId: string;
      ok: boolean;
      error?: string;
      where?: string;
      messages: HistoryMessage[];
    }
  | { t: 'threads'; reqId: string; threads: ThreadListing[] }
  | {
      t: 'archived';
      reqId: string;
      archived: string[];
      failed: Array<{ id: string; error: string }>;
    }
  | {
      t: 'verdict';
      agent: string;
      requestId: string;
      behavior: 'allow' | 'deny';
      by: string;
      /** `id` — для квитанции и защиты от повтора (нет у старого Hub). */
      id?: string;
    }
  | {
      t: 'ack';
      of: 'post' | 'ask' | 'send' | 'note' | 'permission' | 'review' | 'grant' | 'goal';
      ok: boolean;
      error?: string;
      /** `ackId` запроса; нет — запрос пришёл без него (старый клиент). */
      id?: string;
    }
  /** Ответ на запрос с reqId (документ): ссылка или ошибка. */
  | { t: 'reply'; reqId: string; ok: boolean; text?: string; error?: string }
  | {
      t: 'control';
      reqId: string;
      agent: string;
      action: ControlAction;
      by: string;
      /** Для restart: отдел, который поднять заново (если он сам не в сети). */
      target?: string;
    }
  | { t: 'pong' }
  /** Сбой запроса: `ackId`/`reqId` — какого именно (клиент сразу отдаёт ошибку этому вызову). */
  | { t: 'error'; message: string; fatal?: boolean; ackId?: string; reqId?: string };

/** Чей это запрос: `ackId` или `reqId` из сообщения клиента (даже не прошедшего проверку). */
export function correlation(data: unknown): { ackId?: string; reqId?: string } {
  if (typeof data !== 'object' || data === null) return {};
  const out: { ackId?: string; reqId?: string } = {};
  for (const key of ['ackId', 'reqId'] as const) {
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 64) out[key] = value;
  }
  return out;
}

export function parseClientMessage(
  raw: string,
): ClientMessage | { error: string; ackId?: string; reqId?: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'not JSON' };
  }
  const parsed = clientMessageSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.');
    return {
      error: `invalid message${field ? ` (${field})` : ''}: ${issue?.message ?? 'unknown shape'}`,
      ...correlation(data),
    };
  }
  return parsed.data;
}
