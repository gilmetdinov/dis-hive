/**
 * Очередь речи голосовой планёрки (spec 7.3, 7.5) — без аудио.
 * На вход события, на выход команды: `speak`, `cancel_speech`, `announce`,
 * `move_to_text`. Время инъектируется, поэтому сценарии детерминированные.
 */

export type FloorPriority = 'human_answer' | 'agent_to_agent' | 'report';

const PRIORITY_ORDER: Record<FloorPriority, number> = {
  human_answer: 0,
  agent_to_agent: 1,
  report: 2,
};

export interface FloorConfig {
  /** Не больше N реплик агента подряд. */
  maxConsecutiveAgentReplies: number;
  /** Не больше M реплик одного агента за раунд. */
  maxRepliesPerAgent: number;
  /** Длительность раунда T, после которой обмен уходит в текст. */
  roundDurationMs: number;
  /** Лимит произносимой реплики; полный текст — в чат. */
  maxSpeechChars: number;
  /** Тред, в который переводится обмен (spec 7.5). */
  threadRef: string;
}

export const defaultFloorConfig: FloorConfig = {
  maxConsecutiveAgentReplies: 3,
  maxRepliesPerAgent: 2,
  roundDurationMs: 120_000,
  maxSpeechChars: 240,
  threadRef: 'task-thread',
};

export type FloorEvent =
  | { type: 'human_speech_start' }
  | { type: 'human_speech_end' }
  | { type: 'agent_say'; sessionId: string; text: string; replyToHuman?: boolean }
  | { type: 'agent_to_agent_voice'; sessionId: string; text: string }
  | { type: 'report'; sessionId: string; text: string }
  | { type: 'thinking_start'; sessionId: string }
  | { type: 'thinking_end'; sessionId: string }
  /** TTS закончил произносить текущую реплику. */
  | { type: 'speech_end' }
  | { type: 'tick' };

export type FloorCommand =
  | { type: 'speak'; sessionId: string; text: string; fullTextInChat: boolean }
  | { type: 'cancel_speech'; reason: 'barge_in' | 'stop' }
  | { type: 'announce'; text: string }
  | { type: 'move_to_text'; threadRef: string };

export interface FloorPanel {
  humanSpeaking: boolean;
  /** Кто говорит прямо сейчас. */
  speaking: string | null;
  /** Кто думает над ответом (из thinking-событий). */
  thinking: string[];
  /** Очередь в порядке приоритета и готовности. */
  queued: Array<{ sessionId: string; priority: FloorPriority }>;
  roundStarted: boolean;
  roundClosed: boolean;
}

interface QueuedUtterance {
  sessionId: string;
  text: string;
  priority: FloorPriority;
}

/** Обрезка по предложению, чтобы реплика осталась осмысленной (spec 7.5). */
export function shortenForSpeech(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const window = text.slice(0, maxChars);
  const sentenceEnd = Math.max(
    window.lastIndexOf('. '),
    window.lastIndexOf('! '),
    window.lastIndexOf('? '),
    window.lastIndexOf('… '),
  );
  if (sentenceEnd > maxChars * 0.4) return window.slice(0, sentenceEnd + 1).trimEnd();

  const lastSpace = window.lastIndexOf(' ');
  const cut = lastSpace > 0 ? window.slice(0, lastSpace) : window;
  return `${cut.trimEnd()}…`;
}

export class FloorController {
  private config: FloorConfig;
  private readonly clock: () => number;

  private queue: QueuedUtterance[] = [];
  private speaking: string | null = null;
  private humanSpeaking = false;
  private thinking = new Set<string>();

  private roundStartedAt: number | null = null;
  private roundClosed = false;
  private consecutive = 0;
  private perAgent = new Map<string, number>();

  constructor(config: Partial<FloorConfig> = {}, clock: () => number = () => Date.now()) {
    this.config = { ...defaultFloorConfig, ...config };
    this.clock = clock;
  }

  updateConfig(patch: Partial<FloorConfig>): void {
    this.config = { ...this.config, ...patch };
  }

  handle(event: FloorEvent): FloorCommand[] {
    switch (event.type) {
      case 'human_speech_start':
        return this.onHumanSpeechStart();
      case 'human_speech_end':
        this.humanSpeaking = false;
        this.startRound();
        return this.pump();
      case 'agent_say':
        return this.enqueue(
          event.sessionId,
          event.text,
          event.replyToHuman ? 'human_answer' : 'report',
        );
      case 'agent_to_agent_voice':
        return this.enqueue(event.sessionId, event.text, 'agent_to_agent');
      case 'report':
        return this.enqueue(event.sessionId, event.text, 'report');
      case 'thinking_start':
        this.thinking.add(event.sessionId);
        return [];
      case 'thinking_end':
        this.thinking.delete(event.sessionId);
        return [];
      case 'speech_end':
        this.speaking = null;
        return this.pump();
      case 'tick':
        return this.onTick();
    }
  }

  panel(): FloorPanel {
    return {
      humanSpeaking: this.humanSpeaking,
      speaking: this.speaking,
      thinking: [...this.thinking],
      queued: this.sortedQueue().map((item) => ({
        sessionId: item.sessionId,
        priority: item.priority,
      })),
      roundStarted: this.roundStartedAt !== null,
      roundClosed: this.roundClosed,
    };
  }

  private onHumanSpeechStart(): FloorCommand[] {
    this.humanSpeaking = true;
    const commands: FloorCommand[] = [];
    if (this.speaking !== null) {
      this.speaking = null;
      commands.push({ type: 'cancel_speech', reason: 'barge_in' });
    }
    return commands;
  }

  private enqueue(sessionId: string, text: string, priority: FloorPriority): FloorCommand[] {
    if (this.roundClosed) return [];
    if (this.roundStartedAt === null) this.startRound();
    this.queue.push({ sessionId, text, priority });
    return this.pump();
  }

  private onTick(): FloorCommand[] {
    if (this.roundClosed || this.roundStartedAt === null) return [];
    if (this.clock() - this.roundStartedAt >= this.config.roundDurationMs) {
      return this.closeRound();
    }
    return [];
  }

  private startRound(): number {
    this.roundStartedAt = this.clock();
    this.consecutive = 0;
    this.perAgent.clear();
    this.roundClosed = false;
    return this.roundStartedAt;
  }

  private pump(): FloorCommand[] {
    if (this.roundClosed || this.speaking !== null || this.humanSpeaking) return [];
    const startedAt = this.roundStartedAt ?? this.startRound();
    // Время раунда — жёсткая граница, даже если очередь пуста.
    if (this.clock() - startedAt >= this.config.roundDurationMs) {
      return this.closeRound();
    }
    // Пустая очередь — раунд не закрываем: разговор может просто закончиться.
    if (this.queue.length === 0) return [];
    // Лимит N проверяем только когда агенту есть что сказать.
    if (this.consecutive >= this.config.maxConsecutiveAgentReplies) {
      return this.closeRound();
    }

    while (this.queue.length > 0) {
      const next = this.sortedQueue()[0];
      if (!next) break;
      this.queue = this.queue.filter((item) => item !== next);

      const spokenByAgent = this.perAgent.get(next.sessionId) ?? 0;
      if (spokenByAgent >= this.config.maxRepliesPerAgent) {
        // Лимит на агента: реплика не произносится, её место — в тексте.
        continue;
      }

      this.speaking = next.sessionId;
      this.consecutive += 1;
      this.perAgent.set(next.sessionId, spokenByAgent + 1);

      const shortened = shortenForSpeech(next.text, this.config.maxSpeechChars);
      return [
        {
          type: 'speak',
          sessionId: next.sessionId,
          text: shortened,
          fullTextInChat: shortened !== next.text,
        },
      ];
    }
    return [];
  }

  private closeRound(): FloorCommand[] {
    this.roundClosed = true;
    this.queue = [];
    return [
      { type: 'announce', text: 'продолжаем в тексте' },
      { type: 'move_to_text', threadRef: this.config.threadRef },
    ];
  }

  private sortedQueue(): QueuedUtterance[] {
    return [...this.queue].sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]);
  }
}
