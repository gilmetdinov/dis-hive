import { z } from 'zod';

/**
 * Заявка на временный штат (spec 6.8, `ui.staffing_request/v0-proposed`).
 * Структурированное представление документа заявки; одобренная версия
 * становится грантом (6.7). Это формат обмена интерфейса, не модель данных
 * оркестратора.
 */
export const staffingRequestStatusSchema = z.enum([
  'draft',
  'pending',
  'approved',
  'rejected',
  'superseded',
  'closed',
]);

export const staffingDepartmentSchema = z.object({
  id: z.string().min(1),
  focus: z.string().min(1),
  executors: z.number().int().positive(),
  specialization: z.string().min(1),
  scope: z.object({
    paths: z.array(z.string().min(1)).default([]),
    branches: z.array(z.string().min(1)).default([]),
  }),
  depends_on: z.array(z.string().min(1)).default([]),
});

export const staffingDodSchema = z.object({
  criterion: z.string().min(1),
  /** Как проверяется критерий: артефакт, тест, ссылка, ревью. */
  check: z.string().min(1),
  confirmed_by: z.enum(['entry_role', 'user']),
});

export const staffingRequestSchema = z.object({
  schema: z.literal('ui.staffing_request/v0-proposed'),
  request_id: z.string().min(1),
  version: z.number().int().positive(),
  status: staffingRequestStatusSchema,
  task_ref: z.string().min(1),
  entry_role: z.string().min(1),
  justification: z.string().min(1),
  departments: z.array(staffingDepartmentSchema).min(1),
  max_parallel: z.number().int().positive(),
  lifetime: z.object({
    /** Ориентир по сроку с неопределённостью; `null` — оценки нет. */
    target: z.string().min(1).nullable(),
    hard_limit: z.string().min(1),
    expires_on: z.array(z.enum(['task_cancelled', 'deadline', 'budget_exhausted'])).min(1),
  }),
  dod: z.array(staffingDodSchema).min(1),
  budget: z.object({
    tokens: z.number().nonnegative().nullable(),
    cost: z.number().nonnegative().nullable(),
    local: z.string().min(1).nullable(),
    /** Источник оценки или «нет данных» (spec 8.3, критерий 11). */
    source: z.string().min(1),
  }),
  recursion: z.literal('forbidden'),
  teardown: z.object({
    keep: z.array(z.string().min(1)).default([]),
    temporary_resources: z.array(z.string().min(1)).default([]),
    verify: z.boolean(),
  }),
});

export type StaffingRequestStatus = z.infer<typeof staffingRequestStatusSchema>;
export type StaffingDepartment = z.infer<typeof staffingDepartmentSchema>;
export type StaffingDod = z.infer<typeof staffingDodSchema>;
export type StaffingRequest = z.infer<typeof staffingRequestSchema>;
