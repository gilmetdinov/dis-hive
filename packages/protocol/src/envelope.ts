import { z } from 'zod';

/**
 * Общий конверт сообщений Hub ↔ Bridge (spec 6.2): `{type, id, ts, payload}`.
 * `type` у конкретного сообщения — литерал, поэтому весь протокол сходится
 * в discriminated union по полю `type`.
 */
export const messageIdSchema = z.string().min(1);

export const isoDateTimeSchema = z.iso.datetime({ offset: true });

export const envelopeSchema = <const TType extends string, TPayload extends z.ZodType>(
  type: TType,
  payload: TPayload,
) =>
  z.object({
    type: z.literal(type),
    id: messageIdSchema,
    ts: isoDateTimeSchema,
    payload,
  });

export type Envelope<TType extends string, TPayload> = {
  type: TType;
  id: string;
  ts: string;
  payload: TPayload;
};
