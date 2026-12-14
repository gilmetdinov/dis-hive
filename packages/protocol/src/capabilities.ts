import { z } from 'zod';

/**
 * Уровни возможностей коннектора (spec 6.2, 6.3).
 * - `enforced` — гарантия обеспечивается механизмом коннектора;
 * - `best_effort` — работает, но без гарантии;
 * - `display_only` — Hub может показать, но не повлиять;
 * - `none` — функции нет, интерфейс её скрывает с пояснением.
 */
export const capabilityLevelSchema = z.enum(['enforced', 'best_effort', 'display_only', 'none']);

export type CapabilityLevel = z.infer<typeof capabilityLevelSchema>;

/**
 * Возможности по точкам интеграции I1–I7, I11/I16 (spec 6.3).
 * Все поля обязательны: коннектор обязан честно ответить по каждой точке,
 * а `none` — такой же ответ, как `enforced`. Выдумывать гарантии запрещено.
 */
export const capabilitiesSchema = z.object({
  /** I1: сообщение в открытую сессию (live). */
  deliverLive: capabilityLevelSchema,
  /** I1r: продолжение закрытой сессии по id (resume). */
  resumeClosed: capabilityLevelSchema,
  /** I2: перечисление локальных сессий. */
  discoverSessions: capabilityLevelSchema,
  /** I3: события хода/уведомления. */
  events: capabilityLevelSchema,
  /** I4: вопрос пользователю через Discord. */
  askUser: capabilityLevelSchema,
  /** I5: подтверждение опасного действия из Discord. */
  approveTool: capabilityLevelSchema,
  /** I6: остановка исполнения. */
  stop: capabilityLevelSchema,
  /** I7: данные о расходе/лимитах. */
  usage: capabilityLevelSchema,
  /** I11/I16: перехват порождения исполнителей (Spawn Gate). */
  spawnGate: capabilityLevelSchema,
});

export type Capabilities = z.infer<typeof capabilitiesSchema>;

/**
 * Имена capability приложения (spec 9.1, 10.1). Это не уровни коннектора,
 * а права человека на проект; источник истины — список разрешений, не роль Discord.
 */
export const capabilityNameSchema = z.enum([
  'read',
  'voice_listen',
  'voice_speak',
  'command_text',
  'command_voice',
  'answer_questions',
  'approve_medium',
  'approve_high',
  'staffing_approve',
  'grant_go',
  'emergency_stop',
  'resume',
  'view_usage',
]);

export type CapabilityName = z.infer<typeof capabilityNameSchema>;
