import type { TranscriptPollResult, TranscriptTurn } from 'connector-openrig';
import { deliveryMarker } from './format.js';

export const REPLY_WINDOW_MS = 30 * 60_000;

export interface ReplyOut {
  /** Discord msg id, на который отвечаем. */
  replyTo: string;
  turn: TranscriptTurn;
}

interface Pending {
  msgId: string;
  deliveredAt: number;
  /** Реплика с нашим маркером уже появилась во входе места. */
  started: boolean;
}

/**
 * Решает, какие ходы места зеркалить в Discord: только те, что начались после
 * нашей доставки (в транскрипте появился ввод с `msg <id>]`) и закрылись в пределах
 * окна. Обычная работа рига по трекеру не зеркалится. Чистая логика, без I/O.
 */
export class ReplyGate {
  private pending: Pending[] = [];

  constructor(private readonly windowMs = REPLY_WINDOW_MS) {}

  /** Регистрирует доставку. */
  armed(msgId: string, now: number): void {
    this.pending.push({ msgId, deliveredAt: now, started: false });
  }

  /** Есть ли что ждать (нужен ли хвост транскрипта). */
  get active(): boolean {
    return this.pending.length > 0;
  }

  /** Обрабатывает очередной poll хвоста; возвращает ответ для Discord или null. */
  feed(result: TranscriptPollResult, now: number): ReplyOut | null {
    this.pending = this.pending.filter((p) => now - p.deliveredAt <= this.windowMs);

    for (const input of result.inputs) {
      for (const p of this.pending) {
        if (!p.started && input.includes(deliveryMarker(p.msgId))) p.started = true;
      }
    }

    const started = this.pending.filter((p) => p.started);
    if (started.length === 0 || result.turns.length === 0) return null;

    // Ход закрылся после нашего ввода: последний закрытый ход — ответ на последнюю доставку.
    const turn = result.turns[result.turns.length - 1];
    const last = started[started.length - 1];
    if (!turn || !last) return null;
    this.pending = this.pending.filter((p) => !p.started);
    return { replyTo: last.msgId, turn };
  }
}
