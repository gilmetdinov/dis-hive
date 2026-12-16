/**
 * Оперативное состояние Hub и его сохранение между рестартами: связи сообщений с агентами и тредами,
 * карточки вопросов, разрешений, приёмки и предложений задач, версии документов, закрытые карточки
 * (почему закрыты), а с записей агентов (`AgentEntry`) — почта (`outbox`), реплика, ждущая ответа
 * (`pending`), приёмка (`review`, `docs`) и карточка «ждёт ответа» (`alert`), плюс карточки вопросов
 * сессий сервиса запуска (`hostAlerts`). Лимит частоты сообщений (`posts`) и кэши не сохраняются.
 *
 * Где лежит. Отдельный файл рядом с `hub.json` (`hub.runtime.json`), а не поле в нём:
 * - `hub.json` пишут два процесса (Hub и CLI), каждое изменение — под межпроцессной блокировкой с
 *   перечитыванием файла; оперативное состояние пишет только Hub, и часто (каждое письмо в
 *   очереди, каждый ответ человека) — гонять его через блокировку и чужие перечитывания незачем;
 * - оно в разы больше (до тысяч связей сообщений) и содержит переписку (текст писем в очереди):
 *   у него срок жизни и пределы, а у `hub.json` — нет; держать токены и переписку в одном файле
 *   хуже и для прав, и для резервных копий;
 * - повреждённый `hub.json` — остановка Hub (там токены и проекты), а повреждённое оперативное
 *   состояние можно отложить в сторону и продолжить с пустым — разные политики, разные файлы.
 *
 * Когда пишется. Связи сообщений и тредов меняются часто — их запись объединяется во времени
 * (`saveSoon`, раз в пару секунд). Почта агенту, вопросы, разрешения и решения человека — сразу
 * (`saveNow`, синхронно, до ответа Discord и до подтверждения агенту). При корректной остановке
 * (`Hub.stop()` → `stopSaving`) всё сбрасывается на диск. Файл — атомарная запись, права 0600.
 *
 * Сколько хранится. У каждой карты — срок жизни и предел числа записей (константы ниже): связи
 * сообщений без текста — 30 дней, карточки и закрытые карточки — 14 дней, письма в очереди — 7 дней
 * и не больше 100 на агента. Доставленное и отвеченное удаляется сразу.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { Outbox, type Mail, type Outgoing } from './delivery.js';
import type { AgentEntry, AgentRef, Project } from './hub-types.js';
import type {
  AskRef,
  ClosedCard,
  GoalProposal,
  HubCtx,
  PermissionRef,
  ReviewRef,
  Volatile,
} from './hub-ctx.js';
import { agentDeclSchema } from './wire.js';
import { keepCorruptCopy, writeAtomic } from './state-file.js';

const DAY = 24 * 60 * 60_000;
/** Связи сообщений и тредов: только id и имена, без текста. */
const LINK_TTL = 30 * DAY;
const LINK_MAX = 5000;
/** Карточки, ждущие решения человека: вопросы, разрешения, приёмка, предложения задач. */
export const CARD_TTL_DAYS = 14;
const CARD_TTL = CARD_TTL_DAYS * DAY;
const CARD_MAX = 500;
/** Закрытые карточки: причина для того, кто нажмёт позже. */
const CLOSED_MAX = 2000;
/** Письма в очереди (в них текст переписки): не дольше недели. */
const MAIL_TTL = 7 * DAY;
/** Отложенная запись связей. */
const SAVE_DELAY_MS = 2_000;

/** Карта с пределом числа записей и сроком жизни: старые записи вытесняются и истекают. */
export class TimedMap<V> {
  private readonly map = new Map<string, { value: V; at: number }>();

  constructor(
    readonly max: number,
    readonly ttlMs: number,
  ) {}

  get size(): number {
    return this.map.size;
  }

  set(key: string, value: V, at = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { value, at });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get(key: string, now = Date.now()): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (now - entry.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  /** Живые записи: ключ, значение, когда записано. */
  entries(now = Date.now()): Array<[string, V, number]> {
    const out: Array<[string, V, number]> = [];
    for (const [key, entry] of this.map)
      if (now - entry.at <= this.ttlMs) out.push([key, entry.value, entry.at]);
    return out;
  }

  /** Убрать истёкшие. */
  prune(now = Date.now()): void {
    for (const [key, entry] of this.map) if (now - entry.at > this.ttlMs) this.map.delete(key);
  }
}

/** Файл оперативного состояния рядом с файлом Hub: `hub.json` → `hub.runtime.json`. */
export function runtimeFile(stateFile: string): string {
  return `${stateFile.replace(/\.json$/, '')}.runtime.json`;
}

/** Пустое состояние в памяти; `file` — куда его сохранять. */
export function createVolatile(file: string): Volatile {
  return {
    messageAgent: new TimedMap<AgentRef>(LINK_MAX, LINK_TTL),
    threadAgent: new TimedMap<AgentRef>(LINK_MAX, LINK_TTL),
    messageThread: new TimedMap<string>(LINK_MAX, LINK_TTL),
    reviews: new TimedMap<ReviewRef>(CARD_MAX, CARD_TTL),
    docVersions: new TimedMap<string>(LINK_MAX, LINK_TTL),
    goalProposals: new TimedMap<GoalProposal>(CARD_MAX, CARD_TTL),
    asks: new TimedMap<AskRef>(CARD_MAX, CARD_TTL),
    permissions: new TimedMap<PermissionRef>(CARD_MAX, CARD_TTL),
    closed: new TimedMap<ClosedCard>(CLOSED_MAX, CARD_TTL),
    saver: { file, stopped: false },
  };
}

// ── доступ к состоянию ──────────────────────────────────────────────────────

export function rememberMessageAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.messageAgent.set(id, ref);
  saveSoon(ctx);
}
export function messageAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.messageAgent.get(id);
}
export function rememberThreadAgent(ctx: HubCtx, id: string, ref: AgentRef): void {
  ctx.mem.threadAgent.set(id, ref);
  saveSoon(ctx);
}
export function threadAgentOf(ctx: HubCtx, id: string): AgentRef | undefined {
  return ctx.mem.threadAgent.get(id);
}
export function isThreadAgent(ctx: HubCtx, id: string): boolean {
  return ctx.mem.threadAgent.has(id);
}
export function rememberMessageThread(ctx: HubCtx, messageId: string, threadId: string): void {
  ctx.mem.messageThread.set(messageId, threadId);
  saveSoon(ctx);
}
export function messageThreadOf(ctx: HubCtx, messageId: string): string | undefined {
  return ctx.mem.messageThread.get(messageId);
}
export function rememberReview(ctx: HubCtx, key: string, review: ReviewRef): void {
  ctx.mem.reviews.set(key, review);
  saveNow(ctx);
}
export function reviewOf(ctx: HubCtx, key: string): ReviewRef | undefined {
  return ctx.mem.reviews.get(key);
}
export function forgetReview(ctx: HubCtx, key: string): void {
  ctx.mem.reviews.delete(key);
  saveNow(ctx);
}
export function rememberDocVersion(ctx: HubCtx, versionKey: string, messageId: string): void {
  ctx.mem.docVersions.set(versionKey, messageId);
  saveSoon(ctx);
}
export function docVersionOf(ctx: HubCtx, versionKey: string): string | undefined {
  return ctx.mem.docVersions.get(versionKey);
}
export function rememberProposal(ctx: HubCtx, key: string, proposal: GoalProposal): void {
  ctx.mem.goalProposals.set(key, proposal);
  saveNow(ctx);
}
export function proposalOf(ctx: HubCtx, key: string): GoalProposal | undefined {
  return ctx.mem.goalProposals.get(key);
}
export function forgetProposal(ctx: HubCtx, key: string): void {
  ctx.mem.goalProposals.delete(key);
  saveNow(ctx);
}
export function rememberAsk(ctx: HubCtx, key: string, ask: AskRef): void {
  ctx.mem.asks.set(key, ask);
  saveNow(ctx);
}
export function askOf(ctx: HubCtx, key: string): AskRef | undefined {
  return ctx.mem.asks.get(key);
}
export function openAsks(ctx: HubCtx): Array<[string, AskRef]> {
  return ctx.mem.asks.entries().map(([key, ref]) => [key, ref]);
}
export function forgetAsk(ctx: HubCtx, key: string): void {
  ctx.mem.asks.delete(key);
  saveNow(ctx);
}
export function rememberPermission(ctx: HubCtx, key: string, request: PermissionRef): void {
  ctx.mem.permissions.set(key, request);
  saveNow(ctx);
}
export function permissionOf(ctx: HubCtx, key: string): PermissionRef | undefined {
  return ctx.mem.permissions.get(key);
}
export function openPermissions(ctx: HubCtx): Array<[string, PermissionRef]> {
  return ctx.mem.permissions.entries().map(([key, ref]) => [key, ref]);
}
export function forgetPermission(ctx: HubCtx, key: string): void {
  ctx.mem.permissions.delete(key);
  saveNow(ctx);
}
/** Карточку закрыли: запомнить почему (нажмут позже — объясним). */
export function rememberClosed(ctx: HubCtx, key: string, closed: ClosedCard): void {
  ctx.mem.closed.set(key, closed);
  saveNow(ctx);
}
export function closedOf(ctx: HubCtx, key: string): ClosedCard | undefined {
  return ctx.mem.closed.get(key);
}

/**
 * Изменилось состояние агента, которое переживает рестарт: реплика, ждущая ответа, приёмка,
 * карточка «ждёт ответа», состав агентов. `now` — решение человека или карточка: сразу на диск.
 */
export function agentChanged(ctx: HubCtx, now = false): void {
  if (now) saveNow(ctx);
  else saveSoon(ctx);
}

/** Ящик почты агента: каждое изменение — сразу на диск, выброшенное — в журнал. */
export function newOutbox(
  ctx: HubCtx,
  project: string,
  agent: string,
  items: Outgoing[] = [],
): Outbox {
  return new Outbox(
    {
      changed: () => saveNow(ctx),
      dropped: (item, why) =>
        ctx.log('mail_dropped', { project, agent, id: item.id, kind: item.msg.t, why }),
    },
    items,
  );
}

// ── запись на диск ──────────────────────────────────────────────────────────

const RUNTIME_VERSION = 1;

type SavedAlert = NonNullable<AgentEntry['alert']>;

interface SavedAgent {
  project: string;
  name: string;
  harness: AgentEntry['harness'];
  role?: string;
  cwd?: string;
  open: boolean;
  attach: boolean;
  persistent: boolean;
  session?: string;
  ownerId: string;
  ownerName: string;
  outbox: Outgoing[];
  pending?: NonNullable<AgentEntry['pending']>;
  review?: string;
  docs?: string[];
  alert?: SavedAlert;
}

type MapName = Exclude<keyof Volatile, 'saver'>;
const MAP_NAMES: MapName[] = [
  'messageAgent',
  'threadAgent',
  'messageThread',
  'reviews',
  'docVersions',
  'goalProposals',
  'asks',
  'permissions',
  'closed',
];

function snapshot(ctx: HubCtx, now: number): string {
  const agents: SavedAgent[] = [];
  for (const project of ctx.projects.values())
    for (const agent of project.agents.values()) {
      agent.outbox.expire(now - MAIL_TTL);
      agents.push({
        project: project.id,
        name: agent.name,
        harness: agent.harness,
        ...(agent.role ? { role: agent.role } : {}),
        ...(agent.cwd ? { cwd: agent.cwd } : {}),
        open: agent.open,
        attach: agent.attach,
        persistent: agent.persistent,
        ...(agent.session ? { session: agent.session } : {}),
        ownerId: agent.ownerId,
        ownerName: agent.ownerName,
        outbox: agent.outbox.items,
        ...(agent.pending ? { pending: agent.pending } : {}),
        ...(agent.review ? { review: agent.review } : {}),
        ...(agent.docs?.length ? { docs: agent.docs } : {}),
        ...(agent.alert
          ? {
              alert: {
                id: agent.alert.id,
                kind: agent.alert.kind,
                key: agent.alert.key,
                ...(agent.alert.goneAt !== undefined ? { goneAt: agent.alert.goneAt } : {}),
                ...(agent.alert.done ? { done: true } : {}),
              },
            }
          : {}),
      });
    }
  const maps: Record<string, unknown[]> = {};
  for (const name of MAP_NAMES) {
    ctx.mem[name].prune(now);
    maps[name] = ctx.mem[name].entries(now);
  }
  const hostAlerts = [...ctx.hostAlerts].map(([key, alert]) => [
    key,
    {
      id: alert.id,
      key: alert.key,
      ...(alert.goneAt !== undefined ? { goneAt: alert.goneAt } : {}),
      ...(alert.done ? { done: true } : {}),
    },
  ]);
  return `${JSON.stringify({ v: RUNTIME_VERSION, agents, maps, hostAlerts })}\n`;
}

/** Записать сейчас (синхронно): почта, вопросы, решения человека. */
export function saveNow(ctx: HubCtx): void {
  const saver = ctx.mem.saver;
  if (saver.stopped) return;
  clearTimeout(saver.timer);
  delete saver.timer;
  try {
    const text = snapshot(ctx, Date.now());
    if (text === saver.written) return;
    writeAtomic(saver.file, text);
    saver.written = text;
  } catch (error) {
    ctx.log('runtime_save_error', { file: saver.file, error: String(error) });
  }
}

/** Записать вскоре: частые изменения (связи сообщений) объединяются в одну запись. */
export function saveSoon(ctx: HubCtx): void {
  const saver = ctx.mem.saver;
  if (saver.stopped || saver.timer) return;
  saver.timer = setTimeout(() => {
    delete saver.timer;
    saveNow(ctx);
  }, SAVE_DELAY_MS);
  saver.timer.unref();
}

/**
 * Больше не писать. `flush` — сначала сбросить всё на диск (корректная остановка); без него —
 * как при падении процесса: на диске остаётся то, что успели записать.
 */
export function stopSaving(ctx: HubCtx, flush: boolean): void {
  if (flush) saveNow(ctx);
  clearTimeout(ctx.mem.saver.timer);
  delete ctx.mem.saver.timer;
  ctx.mem.saver.stopped = true;
}

// ── чтение после рестарта ───────────────────────────────────────────────────

const refShape = {
  project: z.string(),
  agent: z.string(),
  owner: z.string().optional(),
};
const placeShape = {
  channelId: z.string().optional(),
  messageId: z.string().optional(),
  session: z.string().optional(),
};
const MAP_SCHEMAS: Record<MapName, z.ZodType> = {
  messageAgent: z.object(refShape),
  threadAgent: z.object(refShape),
  messageThread: z.string(),
  reviews: z.object({ ...refShape, docs: z.array(z.string()).optional() }),
  docVersions: z.string(),
  goalProposals: z.object({
    ...refShape,
    title: z.string(),
    summary: z.string(),
    budgetPct: z.number(),
  }),
  asks: z.object({
    ...refShape,
    ...placeShape,
    options: z.array(z.string()),
    askId: z.string(),
    question: z.string().optional(),
  }),
  permissions: z.object({
    ...refShape,
    ...placeShape,
    requestId: z.string(),
    tool: z.string(),
    fingerprint: z.string().optional(),
  }),
  closed: z.object({
    why: z.enum(['answered', 'superseded', 'gone', 'owner']),
    agent: z.string(),
    by: z.string().optional(),
    link: z.string().optional(),
  }),
};

const mailSchema = z.union([
  z.object({
    t: z.literal('deliver'),
    agent: z.string(),
    msg: z
      .object({
        id: z.string(),
        kind: z.enum(['human', 'agent', 'note']),
        author: z.string(),
        authorId: z.string(),
        text: z.string(),
        channel: z.string(),
      })
      .passthrough(),
  }),
  z.object({
    t: z.literal('answer'),
    agent: z.string(),
    askId: z.string(),
    answer: z.string(),
    author: z.string(),
    id: z.string(),
  }),
  z.object({
    t: z.literal('verdict'),
    agent: z.string(),
    requestId: z.string(),
    behavior: z.enum(['allow', 'deny']),
    by: z.string(),
    id: z.string(),
  }),
]);

const alertSchema = z.object({
  id: z.string(),
  kind: z.enum(['waiting', 'error']),
  key: z.string(),
  goneAt: z.number().optional(),
  done: z.boolean().optional(),
});

const savedAgentSchema = z.object({
  project: z.string(),
  name: agentDeclSchema.shape.name,
  harness: agentDeclSchema.shape.harness,
  role: z.string().optional(),
  cwd: z.string().optional(),
  open: z.boolean(),
  attach: z.boolean(),
  persistent: z.boolean(),
  session: z.string().optional(),
  ownerId: z.string(),
  ownerName: z.string(),
  outbox: z.array(z.object({ id: z.string(), at: z.number(), msg: mailSchema })),
  pending: z.object({ threadId: z.string(), at: z.number(), voice: z.boolean() }).optional(),
  review: z.string().optional(),
  docs: z.array(z.string()).optional(),
  alert: alertSchema.optional(),
});

const runtimeSchema = z.object({
  v: z.literal(RUNTIME_VERSION),
  agents: z.array(z.unknown()),
  maps: z.record(z.string(), z.array(z.unknown())),
  hostAlerts: z.array(z.unknown()),
});

const hostAlertSchema = z.tuple([
  z.string(),
  z.object({
    id: z.string(),
    key: z.string(),
    goneAt: z.number().optional(),
    done: z.boolean().optional(),
  }),
]);

/** Прочитать файл. Нет — пусто; повреждён — копию в сторону, громко в журнал, продолжаем с пустым. */
function readRuntime(ctx: HubCtx): z.infer<typeof runtimeSchema> | undefined {
  const file = ctx.mem.saver.file;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let problem: string;
  try {
    const parsed = runtimeSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    problem = parsed.error.issues[0]?.message ?? 'invalid';
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const copy = keepCorruptCopy(file);
  ctx.log('runtime_state_corrupt', { file, copy, error: problem });
  console.error(ctx.t.state.runtimeCorrupt(file, copy));
  return undefined;
}

/**
 * Поднять состояние после рестарта. Агенты возвращаются в проекты выключенными (подключатся —
 * получат почту); агенты проектов, которых больше нет, отбрасываются. Испорченные записи
 * пропускаются по одной (в журнал), а не валят всё.
 * Возвращает восстановленных агентов по проектам — им, как любым отключившимся, нужен
 * `forgetLater`.
 */
export function restoreVolatile(ctx: HubCtx): Map<Project, string[]> {
  const restored = new Map<Project, string[]>();
  const data = readRuntime(ctx);
  if (!data) return restored;
  ctx.mem.saver.written = undefined;
  let skipped = 0;
  for (const raw of data.agents) {
    const parsed = savedAgentSchema.safeParse(raw);
    const project = parsed.success ? ctx.projects.get(parsed.data.project) : undefined;
    if (!parsed.success || !project) {
      skipped += 1;
      continue;
    }
    const saved = parsed.data;
    if (project.agents.has(saved.name)) continue;
    const entry: AgentEntry = {
      name: saved.name,
      harness: saved.harness,
      ...(saved.role ? { role: saved.role } : {}),
      ...(saved.cwd ? { cwd: saved.cwd } : {}),
      open: saved.open,
      attach: saved.attach,
      persistent: saved.persistent,
      ...(saved.session ? { session: saved.session } : {}),
      project: project.id,
      ownerId: saved.ownerId,
      ownerName: saved.ownerName,
      outbox: newOutbox(
        ctx,
        project.id,
        saved.name,
        saved.outbox.map((item) => ({ ...item, msg: item.msg as Mail })),
      ),
      ...(saved.pending ? { pending: saved.pending } : {}),
      ...(saved.review ? { review: saved.review } : {}),
      ...(saved.docs ? { docs: saved.docs } : {}),
      ...(saved.alert ? { alert: saved.alert } : {}),
    };
    project.agents.set(saved.name, entry);
    restored.set(project, [...(restored.get(project) ?? []), saved.name]);
  }
  for (const name of MAP_NAMES) {
    const schema = MAP_SCHEMAS[name];
    const map = ctx.mem[name] as TimedMap<unknown>;
    for (const raw of data.maps[name] ?? []) {
      const entry = z.tuple([z.string(), schema, z.number()]).safeParse(raw);
      if (entry.success) map.set(entry.data[0], entry.data[1], entry.data[2]);
      else skipped += 1;
    }
    map.prune();
  }
  for (const raw of data.hostAlerts) {
    const entry = hostAlertSchema.safeParse(raw);
    if (!entry.success) {
      skipped += 1;
      continue;
    }
    const [key, alert] = entry.data;
    if (ctx.projects.has(key.split('/')[0] ?? ''))
      ctx.hostAlerts.set(key, {
        id: alert.id,
        key: alert.key,
        ...(alert.goneAt !== undefined ? { goneAt: alert.goneAt } : {}),
        ...(alert.done ? { done: true } : {}),
      });
  }
  ctx.log('runtime_restored', {
    agents: [...restored.values()].reduce((n, names) => n + names.length, 0),
    mail: [...ctx.projects.values()].reduce(
      (n, p) => n + [...p.agents.values()].reduce((m, a) => m + a.outbox.length, 0),
      0,
    ),
    asks: ctx.mem.asks.size,
    permissions: ctx.mem.permissions.size,
    ...(skipped > 0 ? { skipped } : {}),
  });
  return restored;
}
