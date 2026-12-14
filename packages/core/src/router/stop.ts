/**
 * Scope аварийной остановки (spec 9.2): scope не угадывается. Фраза без явной
 * области ничего не останавливает, а требует выбора области.
 */

export type StopTarget = 'global' | `project:${string}`;

export type StopInput =
  | { kind: 'button'; scope: 'global' | 'project'; channelProjectId?: string }
  | { kind: 'text'; text: string; channelProjectId?: string };

export type StopResolution =
  { kind: 'stop'; scope: StopTarget } | { kind: 'ambiguous' } | { kind: 'none' };

// `\b` в JS дружит только с латиницей, поэтому границы слов заданы через `\p{L}`.
const STOP_WORD = /(?:^|[^\p{L}])(стоп\p{L}*|останови(те)?|stop|halt)(?=$|[^\p{L}])/iu;

const GLOBAL_PATTERNS: RegExp[] = [
  /стоп\p{L}*\s+(всё|все|всем)/iu,
  /останови(те)?\s+(всё|все|всем)/iu,
  /\bstop\s+all\b/i,
  /глобальн\p{L}*\s+стоп/iu,
];

const PROJECT_WORD = /проект\p{L}*/iu;

/**
 * Разбирает команду остановки. В канале проекта короткое «стоп» относится
 * к этому проекту; «стоп всё» — явное глобальное действие; вне проектного
 * канала без явной области — `ambiguous`.
 */
export function resolveStopScope(input: StopInput): StopResolution {
  if (input.kind === 'button') {
    if (input.scope === 'global') return { kind: 'stop', scope: 'global' };
    if (input.channelProjectId === undefined) return { kind: 'ambiguous' };
    return { kind: 'stop', scope: `project:${input.channelProjectId}` };
  }

  const text = input.text;
  if (!STOP_WORD.test(text)) return { kind: 'none' };

  const wantsGlobal = GLOBAL_PATTERNS.some((pattern) => pattern.test(text));
  const mentionsProject = PROJECT_WORD.test(text);

  if (wantsGlobal && mentionsProject) return { kind: 'ambiguous' };
  if (wantsGlobal) return { kind: 'stop', scope: 'global' };
  if (input.channelProjectId !== undefined) {
    return { kind: 'stop', scope: `project:${input.channelProjectId}` };
  }
  return { kind: 'ambiguous' };
}
