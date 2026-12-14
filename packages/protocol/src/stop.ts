import { z } from 'zod';

/**
 * Область остановки (spec 9.2). Scope не угадывается: неоднозначная команда
 * не останавливает ничего, а показывает выбор области.
 */
export const stopScopeSchema = z.enum(['session', 'project', 'global']);

/**
 * Статус исполнения после команды остановки (spec 9.2 п.4).
 * «Остановлено» показывается только при подтверждении; иначе — `unknown`/`no_answer`.
 */
export const stopExecutionStatusSchema = z.enum([
  'stopped_confirmed',
  'stopping',
  'error',
  'no_answer',
  'unknown',
]);

export const stopResultSchema = z.object({
  sessionId: z.string().min(1),
  status: stopExecutionStatusSchema,
  at: z.iso.datetime({ offset: true }),
  note: z.string().min(1).optional(),
});

/** Отчёт об остановке (spec 9.2 п.4): по строке на исполнение. */
export const stopReportSchema = z.object({
  scope: stopScopeSchema,
  /** Конкретная цель для `project`/`session`; для `global` не нужна. */
  target: z.string().min(1).optional(),
  requestedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).optional(),
  results: z.array(stopResultSchema),
});

export type StopScope = z.infer<typeof stopScopeSchema>;
export type StopExecutionStatus = z.infer<typeof stopExecutionStatusSchema>;
export type StopResult = z.infer<typeof stopResultSchema>;
export type StopReport = z.infer<typeof stopReportSchema>;
