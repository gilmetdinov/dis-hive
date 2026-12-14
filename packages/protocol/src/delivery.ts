import { z } from 'zod';

/**
 * Режим доставки сообщения из Discord в сессию (spec 6.9):
 * `live` — в открытую подключённую сессию, `resume` — продолжить закрытую,
 * `queue` — ждать в Bridge, пока сессия станет доступна.
 */
export const deliveryModeSchema = z.enum(['live', 'resume', 'queue']);

export type DeliveryMode = z.infer<typeof deliveryModeSchema>;

/**
 * Вложение из Discord. Недоверенный контекст: агент не получает от него
 * полномочий (spec 9.1, «косвенная передача команд»).
 */
export const attachmentSchema = z.object({
  name: z.string().min(1),
  url: z.url(),
  contentType: z.string().min(1).optional(),
  size: z.number().int().nonnegative().optional(),
});

export type Attachment = z.infer<typeof attachmentSchema>;

/** Сообщение человека из Discord, которое доставляется в сессию (spec 6.2, `deliver`). */
export const deliverMessageSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  /** Discord user id автора; не текст сообщения. */
  author: z.string().min(1),
  attachments: z.array(attachmentSchema).default([]),
  /** ID сообщения агента, на которое это ответ. */
  replyTo: z.string().min(1).optional(),
});

export type DeliverMessage = z.infer<typeof deliverMessageSchema>;

/** Короткий ответ коннектора на действие (spec 6.2, `Ack`). */
export const ackSchema = z.object({
  ok: z.boolean(),
  reason: z.string().min(1).optional(),
});

export type Ack = z.infer<typeof ackSchema>;
