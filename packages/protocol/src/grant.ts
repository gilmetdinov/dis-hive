import { z } from 'zod';

/**
 * Грант на план масштабирования (spec 6.7, `ui.grant/v0-proposed`).
 * Одобрение относится к конкретному плану: числа — плейсхолдеры,
 * обязательных значений спека не задаёт. `recursion: forbidden` — исполнители
 * внутри гранта не создают подгрупп.
 */
export const grantSchema = z.object({
  schema: z.literal('ui.grant/v0-proposed'),
  grant_id: z.string().min(1),
  /** Задача в терминах коннектора. */
  task_ref: z.string().min(1),
  entry_role: z.string().min(1),
  scope: z.array(z.string().min(1)).min(1),
  max_groups: z.number().int().positive(),
  max_executors_total: z.number().int().positive(),
  max_parallel: z.number().int().positive(),
  budget: z.object({
    /** `null` — данных для оценки нет. */
    tokens: z.number().nonnegative().nullable(),
    cost: z.number().nonnegative().nullable(),
    local: z.string().min(1).nullable(),
  }),
  recursion: z.literal('forbidden'),
  /** `task_end` — до завершения задачи, либо явный момент. */
  expires: z.union([z.literal('task_end'), z.iso.datetime({ offset: true })]),
  /** Discord user id утвердившего. */
  approved_by: z.string().min(1),
});

export type Grant = z.infer<typeof grantSchema>;
