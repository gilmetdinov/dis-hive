import { readFileSync, statSync } from 'node:fs';

/**
 * JSONL tail of a Claude seat (`SeatTail` + `clean_tui`).
 *
 * We read only new complete transcript lines, collect the turn's text and hand it out when the
 * turn is closed: `system/turn_duration`, `system/stop_hook_summary` or an 8 s timeout after
 * `end_turn`. The file is not rewritten and the session is not touched.
 */

export interface TranscriptTurn {
  /** Final answer of the turn (texts after the last tool_use). */
  final: string;
  /** Narration before the last tool is not the answer. */
  interim: string;
  tools: number;
  /** A person interrupted the turn (Esc): whoever shows the answer adds the note for people. */
  interrupted: boolean;
}

export interface TranscriptPollResult {
  /** Messages taken into the session: the person's messages and queued_command. */
  inputs: string[];
  /** Completed turns. */
  turns: TranscriptTurn[];
}

export interface TranscriptTailOptions {
  /** 8 seconds in the original: end_turn without turn_duration. */
  endTurnTimeoutMs?: number;
  now?: () => number;
}

interface TranscriptRecord {
  type?: unknown;
  subtype?: unknown;
  isSidechain?: unknown;
  attachment?: { type?: unknown; prompt?: unknown };
  message?: { content?: unknown; stop_reason?: unknown };
}

// TUI ANSI sequences: control characters are exactly the target here.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;

const TUI_JUNK =
  /^[\s─━│╌┃┄╭╮╰╯▔▁]*$|⏵⏵|auto mode|shift\+tab|ctrl\+o|Tip:|esc to interrupt|^\s*❯\s*$|^\s*[✳✻✽✶·*]\s+[\p{L}\p{N}_]+…/u;

/** TUI output cleanup: ANSI, frames, key hints (a port of `clean_tui`). */
export function cleanTui(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.replace(ANSI, '').split(/\r?\n/)) {
    if (TUI_JUNK.test(line)) continue;
    lines.push(line.trimEnd());
  }
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim().length === 0) lines.pop();
  return lines;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part !== 'object' || part === null) return '';
      const { type, text } = part as { type?: unknown; text?: unknown };
      return type === 'text' && typeof text === 'string' ? text : '';
    })
    .filter((text) => text.length > 0)
    .join(' ');
}

function assistantBlocks(content: unknown): { texts: string[]; tools: number } {
  if (!Array.isArray(content)) return { texts: [], tools: 0 };
  const texts: string[] = [];
  let tools = 0;
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === 'text' && typeof text === 'string' && text.trim().length > 0) {
      texts.push(text.trim());
    }
    if (type === 'tool_use') tools += 1;
  }
  return { texts, tools };
}

/**
 * Tail of one transcript. The instance keeps the offset and turn buffer; the state belongs to
 * Bridge, so the class does not write to disk.
 */
export class TranscriptTail {
  private path: string;
  private offset = 0;
  private readonly endTurnTimeoutMs: number;
  private readonly clock: () => number;

  private texts: string[] = [];
  private tools = 0;
  private interrupted = false;
  private boundary = 0;
  private endTurnAt: number | null = null;

  constructor(path: string, options: TranscriptTailOptions = {}) {
    this.path = path;
    this.endTurnTimeoutMs = options.endTurnTimeoutMs ?? 8_000;
    this.clock = options.now ?? (() => Date.now());
  }

  /** Sets the offset to the end of the file: only new records are followed. */
  seekEnd(): void {
    try {
      this.offset = statSync(this.path).size;
    } catch {
      this.offset = 0;
    }
  }

  currentPath(): string {
    return this.path;
  }

  currentOffset(): number {
    return this.offset;
  }

  /** Switch to a new transcript (compaction/session restart). */
  switchPath(path: string): void {
    this.path = path;
    this.offset = 0;
  }

  poll(): TranscriptPollResult {
    const result: TranscriptPollResult = { inputs: [], turns: [] };

    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return this.flushByTimeout(result);
    }

    if (size < this.offset) this.offset = 0;
    if (size > this.offset) {
      let data: Buffer;
      try {
        const raw = readFileSync(this.path);
        data = raw.subarray(this.offset);
      } catch {
        return this.flushByTimeout(result);
      }
      // Complete lines only: a truncated tail is finished on the next poll.
      const cut = data.lastIndexOf(0x0a) + 1;
      if (cut > 0) {
        this.offset += cut;
        for (const line of data.subarray(0, cut).toString('utf8').split('\n')) {
          if (line.trim().length === 0) continue;
          let record: TranscriptRecord;
          try {
            record = JSON.parse(line) as TranscriptRecord;
          } catch {
            continue;
          }
          this.record(record, result);
        }
      }
    }

    return this.flushByTimeout(result);
  }

  private flushByTimeout(result: TranscriptPollResult): TranscriptPollResult {
    if (this.endTurnAt !== null && this.clock() - this.endTurnAt > this.endTurnTimeoutMs) {
      this.finish(result);
    }
    return result;
  }

  private record(record: TranscriptRecord, result: TranscriptPollResult): void {
    if (record.isSidechain === true) return;
    const type = record.type;

    if (type === 'user') {
      const text = contentText(record.message?.content);
      if (text.length > 0) {
        result.inputs.push(text);
        if (text.includes('[Request interrupted')) {
          this.interrupted = true;
          this.finish(result);
        }
      }
      return;
    }

    if (type === 'attachment' && record.attachment?.type === 'queued_command') {
      result.inputs.push(String(record.attachment.prompt ?? ''));
      return;
    }

    if (type === 'assistant') {
      const blocks = assistantBlocks(record.message?.content);
      for (const text of blocks.texts) this.texts.push(text);
      if (blocks.tools > 0) {
        this.tools += blocks.tools;
        this.boundary = this.texts.length;
      }
      this.endTurnAt = record.message?.stop_reason === 'end_turn' ? this.clock() : null;
      return;
    }

    if (
      type === 'system' &&
      (record.subtype === 'turn_duration' || record.subtype === 'stop_hook_summary')
    ) {
      this.finish(result);
    }
  }

  private finish(result: TranscriptPollResult): void {
    if (this.texts.length > 0 || this.tools > 0 || this.interrupted) {
      const finalPart = this.texts.slice(this.boundary);
      const final = finalPart.length > 0 ? finalPart : this.texts.slice(-1);
      const interim = this.texts.slice(0, this.texts.length - final.length);
      result.turns.push({
        final: final.join('\n\n'),
        interim: interim.join('\n\n'),
        tools: this.tools,
        interrupted: this.interrupted,
      });
    }
    this.texts = [];
    this.tools = 0;
    this.boundary = 0;
    this.interrupted = false;
    this.endTurnAt = null;
  }
}
