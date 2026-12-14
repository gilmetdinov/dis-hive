import { z } from 'zod';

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
export const agentNameSchema = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'имя агента: строчные латинские буквы, цифры, . _ -');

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
});
export type AgentDecl = z.infer<typeof agentDeclSchema>;

// ── плагин → Hub ─────────────────────────────────────────────────────────────

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    v: z.literal(WIRE_VERSION),
    token: z.string().min(16),
    agents: z.array(agentDeclSchema).min(1).max(50),
  }),
  z.object({
    t: z.literal('post'),
    agent: agentNameSchema,
    text: z.string().min(1).max(8000),
    /** Discord message id, на который отвечаем (иначе — в последний тред агента). */
    replyTo: z.string().optional(),
    /** Публиковать в основной канал проекта, а не в тред. */
    channel: z.enum(['work', 'decisions', 'artifacts']).optional(),
  }),
  z.object({
    t: z.literal('ask'),
    agent: agentNameSchema,
    askId: z.string().min(1).max(64),
    question: z.string().min(1).max(1500),
    options: z.array(z.string().min(1).max(80)).min(1).max(5),
  }),
  z.object({
    t: z.literal('send'),
    agent: agentNameSchema,
    to: agentNameSchema,
    text: z.string().min(1).max(8000),
  }),
  /** Пометка «к сведению» агенту любого владельца: информация, не задача. */
  z.object({
    t: z.literal('note'),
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
    agent: agentNameSchema,
    requestId: z.string().min(1).max(64),
    tool: z.string().min(1).max(100),
    description: z.string().max(1000).default(''),
    preview: z.string().max(1500).default(''),
  }),
  z.object({ t: z.literal('list'), reqId: z.string().min(1).max(64) }),
  z.object({ t: z.literal('ping') }),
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
  text: string;
  channel: string;
  threadId?: string;
}

export interface AgentListing {
  name: string;
  owner: string;
  harness: Harness;
  role?: string;
  online: boolean;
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
    }
  | { t: 'deliver'; agent: string; msg: DeliveredMessage }
  | { t: 'answer'; agent: string; askId: string; answer: string; author: string }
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
  | { t: 'verdict'; agent: string; requestId: string; behavior: 'allow' | 'deny'; by: string }
  | { t: 'ack'; of: 'post' | 'ask' | 'send' | 'note' | 'permission'; ok: boolean; error?: string }
  | { t: 'pong' }
  | { t: 'error'; message: string; fatal?: boolean };

export function parseClientMessage(raw: string): ClientMessage | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: 'не JSON' };
  }
  const parsed = clientMessageSchema.safeParse(data);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'неверное сообщение' };
  return parsed.data;
}
