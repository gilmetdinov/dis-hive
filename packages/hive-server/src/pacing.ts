import type { AgentState } from './activity.js';

/**
 * Темп правок доски офиса: Discord ограничивает правки сообщения, а доска меняется от каждого
 * статуса агента. Обычные изменения собираем в одну правку не чаще раза в 15 с; срочные (ждёт
 * ответа, упал, агент появился или пропал, нажата кнопка) — сразу.
 */
export const OFFICE_CALM_MS = 15_000;

/**
 * Когда перерисовать доску. `delay` — срочный запрос (через столько мс, 0 — сразу); без него
 * запрос обычный: не раньше чем через 15 с после прошлой правки. Уже взведённый срок (`pending`)
 * только приближается: срочное обгоняет обычное, обычное срочное не откладывает. Что рисовать,
 * решается в момент отрисовки по свежему состоянию, поэтому последнее изменение не теряется.
 */
export function officeDue(input: {
  now: number;
  editedAt?: number;
  pending?: number;
  delay?: number;
}): number {
  const { now, editedAt, pending, delay } = input;
  const wanted =
    delay !== undefined ? now + delay : Math.max(now, (editedAt ?? -Infinity) + OFFICE_CALM_MS);
  return pending === undefined ? wanted : Math.min(pending, wanted);
}

/** Статус агента меняет доску срочно: ждёт ответа, упал, появился или пропал. */
export function statusUrgent(
  before: AgentState | undefined,
  after: AgentState,
  wasLive: boolean,
  isLive: boolean,
): boolean {
  if (wasLive !== isLive) return true;
  return (after === 'waiting' || after === 'error') && after !== before;
}

/** Сессии сервиса запуска: появилась, пропала, включилась или остановилась — срочно. */
export function sessionsUrgent(
  before: ReadonlyArray<{ name: string; running: boolean }>,
  after: ReadonlyArray<{ name: string; running: boolean }>,
): boolean {
  const was = new Map(before.map((s) => [s.name, s.running]));
  if (was.size !== after.length) return true;
  return after.some((s) => was.get(s.name) !== s.running);
}
