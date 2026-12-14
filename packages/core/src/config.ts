import { parse } from 'yaml';
import type { z } from 'zod';

/** Ошибка конфига: путь до поля и человекочитаемое сообщение. */
export interface ConfigIssue {
  path: string;
  message: string;
}

export type ConfigResult<T> = { ok: true; config: T } | { ok: false; issues: ConfigIssue[] };

export function formatIssues(issues: ConfigIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n');
}

/**
 * Разбор YAML в zod-схему с ошибками по путям. Используется конфигами Hub и Bridge:
 * одна и та же механика проверки, разные схемы (spec 6.1, 6.9, 6.10, 6.11).
 */
export function parseYamlConfig<T>(text: string, schema: z.ZodType<T>): ConfigResult<T> {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    return {
      ok: false,
      issues: [{ path: '(yaml)', message: (error as Error).message }],
    };
  }

  const result = schema.safeParse(data);
  if (result.success) return { ok: true, config: result.data };

  return {
    ok: false,
    issues: result.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)',
      message: issue.message,
    })),
  };
}
