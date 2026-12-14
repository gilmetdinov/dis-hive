import { z } from 'zod';

/**
 * Межагентская шина (spec 6.11). Агент всегда пользуется одним инструментом
 * `send_to_agent(to, text, kind, mode?)`; как сообщение дойдёт — решает транспорт.
 */
export const agentMessageKindSchema = z.enum(['task', 'question', 'answer', 'fyi']);

export type AgentMessageKind = z.infer<typeof agentMessageKindSchema>;

/** `inject` — в основную сессию адресата; `fork` — одноразовая консультация. */
export const agentDeliveryModeSchema = z.enum(['inject', 'fork']);

export type AgentDeliveryMode = z.infer<typeof agentDeliveryModeSchema>;

export const agentChannelSchema = z.enum(['text', 'voice']);

export const agentMessageSchema = z.object({
  /** Сессия-отправитель. */
  fromSession: z.string().min(1),
  /** Адресат: сессия, роль/департамент или человек — в терминах Hub. */
  to: z.string().min(1),
  text: z.string().min(1),
  kind: agentMessageKindSchema,
  mode: agentDeliveryModeSchema,
  channel: agentChannelSchema,
});

export type AgentMessage = z.infer<typeof agentMessageSchema>;

/** Ссылка на сессию для решения `canReach` и проверок прав (spec 6.11). */
export interface SessionRef {
  sessionId: string;
  ownerId: string;
  deviceId: string;
  projectId: string;
}

/**
 * Квитанция доставки: зеркалится в Discord (spec 6.11).
 * `unobservable` — прямой транспорт без перехвата (Hub видит только предупреждение).
 */
export const deliveryReceiptStatusSchema = z.enum([
  'delivered',
  'queued',
  'failed',
  'unobservable',
]);

export const deliveryReceiptSchema = z.object({
  transportId: z.string().min(1),
  mode: agentDeliveryModeSchema,
  status: deliveryReceiptStatusSchema,
  /** Идентификатор доставки в терминах транспорта, если он его даёт. */
  ref: z.string().min(1).optional(),
  at: z.iso.datetime({ offset: true }),
  note: z.string().min(1).optional(),
});

export type DeliveryReceipt = z.infer<typeof deliveryReceiptSchema>;

/**
 * Подключаемый транспорт (spec 6.11): `hub` — всегда; `openrig` — только
 * сессии одного владельца на одной машине; межлюдское — только `hub`.
 */
export interface AgentTransport {
  readonly id: string;
  canReach(from: SessionRef, to: SessionRef): boolean;
  deliver(
    from: SessionRef,
    to: SessionRef,
    message: AgentMessage,
    mode: AgentDeliveryMode,
  ): DeliveryReceipt;
  /** Сообщения, ушедшие мимо Hub (напр. `rig send` между местами). */
  observe?(handler: (message: AgentMessage) => void): () => void;
}
