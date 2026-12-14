import { readFileSync } from 'node:fs';
import { parseYamlConfig, type ConfigIssue, type ConfigResult } from 'core';
import { z } from 'zod';

/** Транспорты шины (spec 6.11). Будущие добавляются сюда же. */
export const transportIdSchema = z.enum(['hub', 'openrig']);

export type TransportId = z.infer<typeof transportIdSchema>;

const departmentSchema = z.strictObject({
  name: z.string().min(1),
  discordRoleId: z.string().min(1).optional(),
});

/** Лимиты шины и раундов (spec 6.11, 7.6). Значения — настройки, не константы продукта. */
export const busLimitsSchema = z.strictObject({
  messagesPerMinute: z.number().int().positive(),
  chainDepth: z.number().int().positive(),
  forksPerTask: z.number().int().nonnegative(),
  /** Сколько раундов обсуждения до выноса в #decisions (spec 7.6). */
  roundsBeforeDecisions: z.number().int().positive(),
});

export const hubProjectSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  departments: z.array(departmentSchema).default([]),
  /** Упорядоченный список транспортов: первый, у которого `canReach`, побеждает. */
  transports: z.array(transportIdSchema).min(1),
  /** `inject` — в основную сессию, `fork` — консультация (spec 6.11). */
  defaultMode: z.enum(['inject', 'fork']),
});

const usageConfigSchema = z.strictObject({
  /** Часовой пояс пользователя для панели usage (spec 10.1). */
  timezone: z.string().min(1),
  /** После какого времени снимок считается устаревшим. */
  staleAfterMinutes: z.number().int().positive(),
});

function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * `hub.yaml` (spec 6.1, 6.11, 10.1): сервер, проекты, департаменты, транспорты
 * по умолчанию, лимиты шины и настройки панели usage.
 */
export const hubConfigSchema = z
  .strictObject({
    discord: z.strictObject({
      guildId: z.string().min(1),
      guildName: z.string().min(1).optional(),
    }),
    projects: z.array(hubProjectSchema).min(1),
    limits: z.strictObject({
      bus: busLimitsSchema,
      /** TTL очереди для офлайн-Bridge (spec 6). */
      queueTtlMinutes: z.number().int().positive(),
      usage: usageConfigSchema.refine((usage) => isValidTimeZone(usage.timezone), {
        path: ['timezone'],
        message: 'неизвестный часовой пояс',
      }),
    }),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    for (const [index, project] of config.projects.entries()) {
      if (seen.has(project.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['projects', index, 'id'],
          message: `id проекта повторяется: ${project.id}`,
        });
      }
      seen.add(project.id);
      const departments = new Set<string>();
      for (const [departmentIndex, department] of project.departments.entries()) {
        if (departments.has(department.name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['projects', index, 'departments', departmentIndex, 'name'],
            message: `департамент повторяется в проекте: ${department.name}`,
          });
        }
        departments.add(department.name);
      }
    }
  });

export type HubConfig = z.infer<typeof hubConfigSchema>;
export type HubProjectConfig = z.infer<typeof hubProjectSchema>;

export function parseHubConfig(text: string): ConfigResult<HubConfig> {
  return parseYamlConfig(text, hubConfigSchema);
}

export function loadHubConfig(file: string): ConfigResult<HubConfig> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const issues: ConfigIssue[] = [{ path: '(file)', message: (error as Error).message }];
    return { ok: false, issues };
  }
  return parseHubConfig(text);
}
