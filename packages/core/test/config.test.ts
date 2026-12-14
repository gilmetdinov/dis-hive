import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatIssues, parseYamlConfig } from '../src/index';

const schema = z.strictObject({
  name: z.string().min(1),
  nested: z.strictObject({ count: z.number().int().positive() }),
});

describe('parseYamlConfig', () => {
  it('возвращает разобранный конфиг', () => {
    const result = parseYamlConfig('name: demo\nnested:\n  count: 3\n', schema);
    expect(result).toEqual({ ok: true, config: { name: 'demo', nested: { count: 3 } } });
  });

  it('даёт путь до поля с ошибкой', () => {
    const result = parseYamlConfig('name: demo\nnested:\n  count: 0\n', schema);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.path).toBe('nested.count');
    expect(formatIssues(result.issues)).toContain('nested.count:');
  });

  it('помечает верхний уровень как (root)', () => {
    const result = parseYamlConfig('name: demo\nnested:\n  count: 1\nextra: true\n', schema);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((issue) => issue.path)).toContain('(root)');
  });

  it('отдельно сообщает о битом YAML', () => {
    const result = parseYamlConfig('name: [', schema);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues[0]?.path).toBe('(yaml)');
      expect(result.issues[0]?.message.length).toBeGreaterThan(0);
    }
  });

  it('отклоняет пустой документ', () => {
    expect(parseYamlConfig('', schema).ok).toBe(false);
  });
});
