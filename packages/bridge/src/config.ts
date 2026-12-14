import { readFileSync } from 'node:fs';
import { parseYamlConfig, type ConfigIssue, type ConfigResult } from 'core';
import { z } from 'zod';

const connectorToggleSchema = z.strictObject({
  enabled: z.boolean(),
});

/**
 * Коннектор OpenRig (spec 6.10): только режим отладки владельца, риг задаётся
 * явно. Продукт не поднимает и не пересобирает риги.
 */
export const openrigConnectorSchema = z
  .strictObject({
    enabled: z.boolean(),
    rig: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.enabled && value.rig === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['rig'],
        message: 'rig обязателен, когда коннектор openrig включён',
      });
    }
  });

export const bridgeConnectorsSchema = z.strictObject({
  claude: connectorToggleSchema.default({ enabled: true }),
  codex: connectorToggleSchema.default({ enabled: false }),
  openrig: openrigConnectorSchema.optional(),
});

/**
 * Привязка «сессия → проект/роль» (spec 6.4, 6.9). Для Claude/Codex сессия
 * находится по рабочему каталогу, для OpenRig — по имени места; ровно одно из двух.
 */
export const bridgeBindingSchema = z
  .strictObject({
    projectId: z.string().min(1),
    role: z.string().min(1),
    cwd: z.string().min(1).optional(),
    seat: z.string().min(1).optional(),
  })
  .superRefine((binding, ctx) => {
    if ((binding.cwd === undefined) === (binding.seat === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'нужен ровно один из cwd или seat',
      });
    }
  });

/** Локальная политика устройства (spec 6.9, 9.1): по умолчанию другим людям ничего. */
export const bridgePolicySchema = z.strictObject({
  /** Каталоги, содержимое которых вообще может попасть в Discord. */
  allowedDirectories: z.array(z.string().min(1)).default([]),
  /** Discord user id людей, которым разрешено ставить задачи сессиям устройства. */
  othersCanTask: z.array(z.string().min(1)).default([]),
});

export const bridgeDeliverySchema = z.strictObject({
  defaultMode: z.enum(['live', 'resume', 'queue']),
  /** TTL очереди на устройстве, если Hub недоступен (spec 6). */
  queueTtlMinutes: z.number().int().positive().default(1440),
});

export const bridgeAuthSchema = z.strictObject({
  /** Имя переменной окружения с токеном привязки; сам токен в конфиг не пишется. */
  tokenEnv: z.string().min(1).default('DISHIVE_BRIDGE_TOKEN'),
});

const isPathInside = (path: string, directory: string): boolean =>
  path === directory || path.startsWith(directory.endsWith('/') ? directory : `${directory}/`);

/**
 * `bridge.yaml` (spec 6.9, 6.10, 6.11): адрес Hub, включённые коннекторы,
 * привязки сессий, режим доставки по умолчанию и локальная политика.
 */
export const bridgeConfigSchema = z
  .strictObject({
    bridgeId: z.string().min(1),
    device: z.string().min(1),
    hubUrl: z.url().refine((value) => value.startsWith('ws://') || value.startsWith('wss://'), {
      message: 'нужен адрес ws:// или wss://',
    }),
    auth: bridgeAuthSchema.default({ tokenEnv: 'DISHIVE_BRIDGE_TOKEN' }),
    connectors: bridgeConnectorsSchema,
    delivery: bridgeDeliverySchema,
    bindings: z.array(bridgeBindingSchema).default([]),
    policy: bridgePolicySchema.default({ allowedDirectories: [], othersCanTask: [] }),
  })
  .superRefine((config, ctx) => {
    const openrigEnabled = config.connectors.openrig?.enabled === true;
    const seen = new Set<string>();

    for (const [index, binding] of config.bindings.entries()) {
      if (binding.cwd !== undefined) {
        if (config.policy.allowedDirectories.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['bindings', index, 'cwd'],
            message: 'привязка по каталогу требует policy.allowedDirectories',
          });
        } else if (
          !config.policy.allowedDirectories.some((dir) => isPathInside(binding.cwd!, dir))
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['bindings', index, 'cwd'],
            message: `каталог не входит в policy.allowedDirectories: ${binding.cwd}`,
          });
        }
      }

      if (binding.seat !== undefined && !openrigEnabled) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', index, 'seat'],
          message: 'привязка по месту OpenRig требует включённого коннектора openrig',
        });
      }

      const key = `${binding.projectId}\u0000${binding.role}\u0000${binding.cwd ?? binding.seat ?? ''}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', index],
          message: 'привязка повторяется',
        });
      }
      seen.add(key);
    }
  });

export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;
export type BridgeBinding = z.infer<typeof bridgeBindingSchema>;
export type BridgePolicy = z.infer<typeof bridgePolicySchema>;

export function parseBridgeConfig(text: string): ConfigResult<BridgeConfig> {
  return parseYamlConfig(text, bridgeConfigSchema);
}

export function loadBridgeConfig(file: string): ConfigResult<BridgeConfig> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const issues: ConfigIssue[] = [{ path: '(file)', message: (error as Error).message }];
    return { ok: false, issues };
  }
  return parseBridgeConfig(text);
}
