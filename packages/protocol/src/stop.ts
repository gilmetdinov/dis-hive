import { z } from 'zod';

/**
 * Область остановки (spec 9.2). Scope не угадывается: неоднозначная команда
 * не останавливает ничего, а показывает выбор области.
 */
export const stopScopeSchema = z.enum(['session', 'project', 'global']);

/**
 * Цель обязательна для `project`/`session` и запрещена для `global`: иначе
 * «стоп проекта» без цели превращается в стоп всего, что видит коннектор.
 */
const requireTargetForScope = (
  value: { scope: 'session' | 'project' | 'global'; target?: string | undefined },
  ctx: z.RefinementCtx,
): void => {
  if (value.scope === 'global' && value.target !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['target'], message: 'у global нет цели' });
  }
  if (value.scope !== 'global' && value.target === undefined) {
    ctx.addIssue({ code: 'custom', path: ['target'], message: `для ${value.scope} нужна цель` });
  }
};

/** Команда остановки/возобновления (spec 6.2, 9.2): область и явная цель. */
export const stopRequestSchema = z
  .object({
    scope: stopScopeSchema,
    /** id проекта для `project`, id сессии для `session`. */
    target: z.string().min(1).optional(),
  })
  .superRefine(requireTargetForScope);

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
export const stopReportSchema = z
  .object({
    scope: stopScopeSchema,
    /** Конкретная цель для `project`/`session`; для `global` не нужна. */
    target: z.string().min(1).optional(),
    requestedAt: z.iso.datetime({ offset: true }),
    completedAt: z.iso.datetime({ offset: true }).optional(),
    results: z.array(stopResultSchema),
  })
  .superRefine(requireTargetForScope);

export type StopScope = z.infer<typeof stopScopeSchema>;
export type StopRequest = z.infer<typeof stopRequestSchema>;
export type StopExecutionStatus = z.infer<typeof stopExecutionStatusSchema>;
export type StopResult = z.infer<typeof stopResultSchema>;
export type StopReport = z.infer<typeof stopReportSchema>;
