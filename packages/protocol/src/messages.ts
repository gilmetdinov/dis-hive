import { z } from 'zod';
import { capabilitiesSchema } from './capabilities.js';
import { deliverMessageSchema, deliveryModeSchema } from './delivery.js';
import { envelopeSchema } from './envelope.js';
import { sessionInfoSchema, sessionKindSchema } from './session.js';
import { stopReportSchema, stopRequestSchema } from './stop.js';
import { agentMessageSchema } from './transport.js';
import { uiEventSchema } from './ui-event.js';

/**
 * Сообщения Hub ↔ Bridge (spec 6.2) в общем конверте `{type, id, ts, payload}`.
 * Тексты сообщений протокола — забота Bridge/Hub; здесь только форма.
 */

// ── Bridge → Hub ────────────────────────────────────────────────────────────

export const helloPayloadSchema = z.object({
  bridgeId: z.string().min(1),
  /** Discord user id владельца устройства. */
  userId: z.string().min(1),
  device: z.string().min(1),
  version: z.string().min(1),
  connectors: z.array(
    z.object({
      kind: sessionKindSchema,
      capabilities: capabilitiesSchema,
    }),
  ),
});

export const sessionsPayloadSchema = z.object({
  list: z.array(sessionInfoSchema),
});

export const eventPayloadSchema = z.object({
  sessionId: z.string().min(1),
  event: uiEventSchema,
});

export const agentMessagePayloadSchema = agentMessageSchema;

export const sayPayloadSchema = z.object({
  sessionId: z.string().min(1),
  text: z.string().min(1),
});

// ── Hub → Bridge ────────────────────────────────────────────────────────────

export const deliverPayloadSchema = z.object({
  sessionId: z.string().min(1),
  message: deliverMessageSchema,
  mode: deliveryModeSchema,
});

export const answerPayloadSchema = z.object({
  questionRef: z.string().min(1),
  answer: z.string().min(1),
  author: z.string().min(1),
});

export const approveDecisionSchema = z.enum(['approve', 'deny']);

export const approvePayloadSchema = z.object({
  requestRef: z.string().min(1),
  decision: approveDecisionSchema,
  author: z.string().min(1),
});

/**
 * `stop`/`resume`: scope не угадывается (spec 9.2). Для `project`/`session`
 * цель передаётся явно, для `global` — нет.
 */
const scopePayloadSchema = stopRequestSchema;

export const stopPayloadSchema = scopePayloadSchema;
export const resumePayloadSchema = scopePayloadSchema;

// ── Сообщения ───────────────────────────────────────────────────────────────

export const helloMessageSchema = envelopeSchema('hello', helloPayloadSchema);
export const sessionsMessageSchema = envelopeSchema('sessions', sessionsPayloadSchema);
export const eventMessageSchema = envelopeSchema('event', eventPayloadSchema);
export const agentMessageMessageSchema = envelopeSchema('agentMessage', agentMessagePayloadSchema);
export const sayMessageSchema = envelopeSchema('say', sayPayloadSchema);
/** Итог остановки по сессиям устройства (spec 9.2 п.4): Bridge → Hub. */
export const stopReportMessageSchema = envelopeSchema('stopReport', stopReportSchema);

export const deliverMessageEnvelopeSchema = envelopeSchema('deliver', deliverPayloadSchema);
export const answerMessageSchema = envelopeSchema('answer', answerPayloadSchema);
export const approveMessageSchema = envelopeSchema('approve', approvePayloadSchema);
export const stopMessageSchema = envelopeSchema('stop', stopPayloadSchema);
export const resumeMessageSchema = envelopeSchema('resume', resumePayloadSchema);

export const bridgeToHubMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  sessionsMessageSchema,
  eventMessageSchema,
  agentMessageMessageSchema,
  sayMessageSchema,
  stopReportMessageSchema,
]);

export const hubToBridgeMessageSchema = z.discriminatedUnion('type', [
  deliverMessageEnvelopeSchema,
  answerMessageSchema,
  approveMessageSchema,
  stopMessageSchema,
  resumeMessageSchema,
]);

export const protocolMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  sessionsMessageSchema,
  eventMessageSchema,
  agentMessageMessageSchema,
  sayMessageSchema,
  stopReportMessageSchema,
  deliverMessageEnvelopeSchema,
  answerMessageSchema,
  approveMessageSchema,
  stopMessageSchema,
  resumeMessageSchema,
]);

export type HelloPayload = z.infer<typeof helloPayloadSchema>;
export type SessionsPayload = z.infer<typeof sessionsPayloadSchema>;
export type EventPayload = z.infer<typeof eventPayloadSchema>;
export type AgentMessagePayload = z.infer<typeof agentMessagePayloadSchema>;
export type SayPayload = z.infer<typeof sayPayloadSchema>;
export type DeliverPayload = z.infer<typeof deliverPayloadSchema>;
export type AnswerPayload = z.infer<typeof answerPayloadSchema>;
export type ApprovePayload = z.infer<typeof approvePayloadSchema>;
export type ScopePayload = z.infer<typeof scopePayloadSchema>;

/**
 * `z.infer` discriminated union в zod 4 схлопывает `payload` в общий union,
 * поэтому типы собраны из отдельных конвертов: так работает сужение по `type`.
 */
export type BridgeToHubMessage =
  | z.infer<typeof helloMessageSchema>
  | z.infer<typeof sessionsMessageSchema>
  | z.infer<typeof eventMessageSchema>
  | z.infer<typeof agentMessageMessageSchema>
  | z.infer<typeof sayMessageSchema>
  | z.infer<typeof stopReportMessageSchema>;

export type HubToBridgeMessage =
  | z.infer<typeof deliverMessageEnvelopeSchema>
  | z.infer<typeof answerMessageSchema>
  | z.infer<typeof approveMessageSchema>
  | z.infer<typeof stopMessageSchema>
  | z.infer<typeof resumeMessageSchema>;

export type ProtocolMessage = BridgeToHubMessage | HubToBridgeMessage;
