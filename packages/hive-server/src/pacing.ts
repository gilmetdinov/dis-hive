import type { AgentState } from './activity.js';

/**
 * Pacing of office board edits: Discord rate-limits message edits, and the board changes on every
 * agent status. Ordinary changes are batched into one edit at most every 15 s; urgent ones (waiting
 * for an answer, crashed, agent appeared or gone, button pressed) go out at once.
 */
export const OFFICE_CALM_MS = 15_000;

/**
 * When to redraw the board. `delay` is an urgent request (in this many ms, 0 = now); without it the
 * request is ordinary: no sooner than 15 s after the last edit. An already armed deadline
 * (`pending`)
 * only moves closer: urgent overtakes ordinary, ordinary doesn't postpone urgent. What to draw is
 * decided at render time from fresh state, so the last change is never lost.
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

/** An agent status changes the board urgently: waiting for an answer, crashed, appeared or gone. */
export function statusUrgent(
  before: AgentState | undefined,
  after: AgentState,
  wasLive: boolean,
  isLive: boolean,
): boolean {
  if (wasLive !== isLive) return true;
  return (after === 'waiting' || after === 'error') && after !== before;
}

/** Host service sessions: appeared, gone, started or stopped — urgent. */
export function sessionsUrgent(
  before: ReadonlyArray<{ name: string; running: boolean }>,
  after: ReadonlyArray<{ name: string; running: boolean }>,
): boolean {
  const was = new Map(before.map((s) => [s.name, s.running]));
  if (was.size !== after.length) return true;
  return after.some((s) => was.get(s.name) !== s.running);
}
