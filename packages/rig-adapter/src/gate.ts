import type { TranscriptPollResult, TranscriptTurn } from 'connector-openrig';
import { deliveryMarker } from './format.js';

export const REPLY_WINDOW_MS = 30 * 60_000;

export interface ReplyOut {
  /** Discord msg id we are replying to. */
  replyTo: string;
  turn: TranscriptTurn;
}

interface Pending {
  msgId: string;
  deliveredAt: number;
  /** A turn input with our marker has already appeared in the seat. */
  started: boolean;
}

/**
 * Decides which seat turns to mirror into Discord: only those started after our delivery
 * (an input with `msg <id>]` appeared in the transcript) and closed within the window.
 * The rig's ordinary tracker work is not mirrored. Pure logic, no I/O.
 */
export class ReplyGate {
  private pending: Pending[] = [];

  constructor(private readonly windowMs = REPLY_WINDOW_MS) {}

  /** Registers a delivery. */
  armed(msgId: string, now: number): void {
    this.pending.push({ msgId, deliveredAt: now, started: false });
  }

  /** Whether there is anything to wait for (is the transcript tail needed). */
  get active(): boolean {
    return this.pending.length > 0;
  }

  /** Handles the next tail poll; returns the reply for Discord or null. */
  feed(result: TranscriptPollResult, now: number): ReplyOut | null {
    this.pending = this.pending.filter((p) => now - p.deliveredAt <= this.windowMs);

    for (const input of result.inputs) {
      for (const p of this.pending) {
        if (!p.started && input.includes(deliveryMarker(p.msgId))) p.started = true;
      }
    }

    const started = this.pending.filter((p) => p.started);
    if (started.length === 0 || result.turns.length === 0) return null;

    // A turn closed after our input: the last closed turn answers the last delivery.
    const turn = result.turns[result.turns.length - 1];
    const last = started[started.length - 1];
    if (!turn || !last) return null;
    this.pending = this.pending.filter((p) => !p.started);
    return { replyTo: last.msgId, turn };
  }
}
