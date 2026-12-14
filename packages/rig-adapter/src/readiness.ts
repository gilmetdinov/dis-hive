import type { Seat } from './seats.js';

export type SeatState = 'free' | 'busy' | 'compacting' | 'prompt' | 'dead';

export interface Readiness {
  state: SeatState;
  /** Можно ли печатать в панель места сейчас. */
  ready: boolean;
  /** Почему нельзя (для лога/уведомления). */
  reason?: string;
}

/** Строка спиннера компакции в нижних строках экрана (как в `rig-seat-state`). */
export function screenShowsCompacting(screen: string): boolean {
  const tail = screen
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(-8);
  return tail.some((line) =>
    /^\s*[^\p{L}\p{N}\s]{1,2}\s+compacting|compacting conversation/iu.test(line),
  );
}

/**
 * Состояние места, порт логики `rig-seat-state`: dead → compacting → prompt → busy/free.
 * Слать нельзя в dead, compacting и prompt; busy допустим (rig send сам добавит advisory).
 */
export function decideReadiness(seat: Seat | undefined, compacting: boolean): Readiness {
  if (!seat || seat.lifecycleState !== 'running') {
    return { state: 'dead', ready: false, reason: 'место не запущено' };
  }
  if (compacting) return { state: 'compacting', ready: false, reason: 'идёт компакция' };
  if (seat.needsAttention) return { state: 'prompt', ready: false, reason: 'место ждёт ответа' };
  const busy = ['running', 'working', 'busy'].includes(seat.activity);
  return { state: busy ? 'busy' : 'free', ready: true };
}
