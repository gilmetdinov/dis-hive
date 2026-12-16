import { readFileSync, statSync } from 'node:fs';

/**
 * Порт хвоста JSONL Claude-сита из Telegram-бота владельца
 * (`a Telegram bot`: `SeatTail` + `clean_tui`, F9).
 *
 * Читаем только новые полные строки транскрипта, собираем текст хода и отдаём
 * его, когда ход закрыт: `system/turn_duration`, `system/stop_hook_summary` или
 * таймаут 8 с после `end_turn`. Файл не переписываем и сессию не трогаем.
 */

export interface TranscriptTurn {
  /** Финальный ответ хода (тексты после последнего tool_use). */
  final: string;
  /** Нарратив до последнего инструмента — не ответ. */
  interim: string;
  tools: number;
  /** Человек прервал ход (Esc): пометку для людей добавляет тот, кто показывает ответ. */
  interrupted: boolean;
}

export interface TranscriptPollResult {
  /** Сообщения, впитанные в сессию: реплики человека и queued_command. */
  inputs: string[];
  /** Завершённые ходы. */
  turns: TranscriptTurn[];
}

export interface TranscriptTailOptions {
  /** 8 секунд в оригинале: end_turn без turn_duration. */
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

// ANSI-последовательности TUI: контрольные символы здесь и есть цель.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;

const TUI_JUNK =
  /^[\s─━│╌┃┄╭╮╰╯▔▁]*$|⏵⏵|auto mode|shift\+tab|ctrl\+o|Tip:|esc to interrupt|^\s*❯\s*$|^\s*[✳✻✽✶·*]\s+[\p{L}\p{N}_]+…/u;

/** Очистка TUI-вывода: ANSI, рамки, подсказки клавиш (порт `clean_tui`). */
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
 * Хвост одного транскрипта. Экземпляр хранит смещение и буфер хода; состояние
 * принадлежит Bridge, поэтому класс не пишет на диск.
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

  /** Ставит смещение в конец файла: следим только за новыми записями. */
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

  /** Переключение на новый транскрипт (компакция/рестарт сессии). */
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
      // Только полные строки: обрезанный хвост дочитаем в следующий poll.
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
