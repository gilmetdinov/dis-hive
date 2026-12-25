import { screenCompacting } from 'hive-server/terminal';
import type { Seat } from './seats.js';

export type SeatState = 'free' | 'busy' | 'compacting' | 'prompt' | 'dead';

export interface Readiness {
  state: SeatState;
  /** Whether it is safe to type into the seat's pane now. */
  ready: boolean;
  /** Why not (for the log/notification). */
  reason?: string;
}

/** Compaction spinner line in the bottom screen lines (as in `rig-seat-state`). */
export const screenShowsCompacting = screenCompacting;

/**
 * Seat state, a port of `rig-seat-state` logic: dead → compacting → prompt → busy/free.
 * No sending in dead, compacting and prompt; busy is fine (rig send adds an advisory itself).
 */
export function decideReadiness(seat: Seat | undefined, compacting: boolean): Readiness {
  if (!seat || seat.lifecycleState !== 'running') {
    return { state: 'dead', ready: false, reason: 'seat is not running' };
  }
  if (compacting) return { state: 'compacting', ready: false, reason: 'compaction in progress' };
  if (seat.needsAttention)
    return { state: 'prompt', ready: false, reason: 'seat is waiting for an answer' };
  const busy = ['running', 'working', 'busy'].includes(seat.activity);
  return { state: busy ? 'busy' : 'free', ready: true };
}
