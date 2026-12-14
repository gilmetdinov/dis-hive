import { z } from 'zod';

/**
 * Формат события интерфейса (spec 8.3, `ui.event/v0-proposed`).
 * Это формат адаптера, а не модель задач коннектора: статусы коннектора
 * переносятся как есть, без переизобретения.
 */
export const uiEventTypeSchema = z.enum([
  'scaling_plan',
  'scaling_decision',
  'limit_exceeded',
  'handoff',
  'decision',
  'blocker',
  'question',
  'approval_request',
  'report',
  'artifact',
  'status',
]);

export const uiEventSourceSchema = z.enum(['backend', 'discord', 'voice', 'console', 'external']);

/** Дополнительные поля карточки плана масштабирования (8.3, пример `scaling_plan`). */
export const scalingEtaSchema = z.object({
  range: z.string().min(1),
  confidence: z.enum(['low', 'medium', 'high']),
});

export const scalingTokensSchema = z.object({
  /** `null` — данных для оценки нет; выдуманные числа запрещены. */
  estimate: z.number().nonnegative().nullable(),
  note: z.string().min(1).optional(),
});

export const scalingLocalLoadSchema = z.object({
  /** `null` — метрика недоступна. */
  estimate: z.number().nonnegative().nullable(),
});

export const uiEventSchema = z.object({
  schema: z.literal('ui.event/v0-proposed'),
  event_id: z.string().min(1),
  type: uiEventTypeSchema,
  project: z.string().min(1),
  /** Идентификатор задачи в терминах коннектора, если он есть. */
  ref: z.string().min(1).optional(),
  actor: z.string().min(1),
  executor_ref: z.string().min(1).optional(),
  summary: z.string().min(1),
  links: z.array(z.string().min(1)).default([]),
  options: z.array(z.string().min(1)).default([]),
  source: uiEventSourceSchema,
  ts: z.iso.datetime({ offset: true }),
  /** Ниже — только для `scaling_plan` (пример 8.3). */
  executors: z.string().min(1).optional(),
  eta: scalingEtaSchema.optional(),
  tokens: scalingTokensSchema.optional(),
  local_load: scalingLocalLoadSchema.optional(),
  limits_check: z.string().min(1).optional(),
});

export type UiEventType = z.infer<typeof uiEventTypeSchema>;
export type UiEventSource = z.infer<typeof uiEventSourceSchema>;
export type UiEvent = z.infer<typeof uiEventSchema>;
