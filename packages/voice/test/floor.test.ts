import { describe, expect, it } from 'vitest';
import {
  FloorController,
  shortenForSpeech,
  type FloorCommand,
  type FloorConfig,
} from '../src/index';

const config: Partial<FloorConfig> = {
  maxConsecutiveAgentReplies: 3,
  maxRepliesPerAgent: 2,
  roundDurationMs: 120_000,
  maxSpeechChars: 80,
  threadRef: 'thread-1',
};

function setup(overrides: Partial<FloorConfig> = {}): {
  floor: FloorController;
  advance: (ms: number) => void;
  now: () => number;
} {
  let current = 0;
  const floor = new FloorController({ ...config, ...overrides }, () => current);
  return {
    floor,
    advance: (ms) => {
      current += ms;
    },
    now: () => current,
  };
}

const kinds = (commands: FloorCommand[]): string[] => commands.map((command) => command.type);

describe('FloorController: один голос и приоритеты (spec 7.3, 7.5)', () => {
  it('одновременно говорит только один агент', () => {
    const { floor } = setup();
    floor.handle({ type: 'human_speech_end' });
    expect(kinds(floor.handle({ type: 'agent_say', sessionId: 'a', text: 'первое' }))).toEqual([
      'speak',
    ]);
    expect(kinds(floor.handle({ type: 'agent_say', sessionId: 'b', text: 'второе' }))).toEqual([]);
    expect(floor.panel().queued).toEqual([{ sessionId: 'b', priority: 'report' }]);
  });

  it('в очереди первым идёт ответ человеку, затем агент↔агент, затем отчёт', () => {
    const { floor } = setup();
    floor.handle({ type: 'human_speech_end' });
    // Голос занимает первый ответ; остальные ждут в очереди по приоритетам.
    expect(
      kinds(
        floor.handle({
          type: 'agent_say',
          sessionId: 'd',
          text: 'занял голос',
          replyToHuman: true,
        }),
      ),
    ).toEqual(['speak']);
    floor.handle({ type: 'report', sessionId: 'a', text: 'отчёт' });
    floor.handle({ type: 'agent_to_agent_voice', sessionId: 'b', text: 'между агентами' });
    floor.handle({ type: 'agent_say', sessionId: 'c', text: 'ответ человеку', replyToHuman: true });

    expect(floor.panel().queued).toEqual([
      { sessionId: 'c', priority: 'human_answer' },
      { sessionId: 'b', priority: 'agent_to_agent' },
      { sessionId: 'a', priority: 'report' },
    ]);

    floor.handle({ type: 'speech_end' });
    expect(floor.panel().speaking).toBe('c');
  });

  it('ответы говорятся в порядке готовности внутри одного приоритета', () => {
    const { floor } = setup();
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'первый' });
    floor.handle({ type: 'agent_say', sessionId: 'b', text: 'второй' });
    floor.handle({ type: 'speech_end' });
    expect(floor.panel().speaking).toBe('b');
  });

  it('barge-in человека гасит речь и не теряет очередь', () => {
    const { floor } = setup();
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'длинный ответ' });
    floor.handle({ type: 'agent_say', sessionId: 'b', text: 'в очереди' });

    expect(kinds(floor.handle({ type: 'human_speech_start' }))).toEqual(['cancel_speech']);
    expect(floor.panel()).toMatchObject({ humanSpeaking: true, speaking: null });
    expect(floor.panel().queued).toHaveLength(1);

    expect(kinds(floor.handle({ type: 'human_speech_end' }))).toEqual(['speak']);
    expect(floor.panel().speaking).toBe('b');
  });
});

describe('FloorController: лимиты раунда (spec 7.5, V3)', () => {
  it('после N реплик агента подряд переводит обмен в текст', () => {
    const { floor } = setup({ maxConsecutiveAgentReplies: 2 });
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'раз' });
    floor.handle({ type: 'agent_say', sessionId: 'b', text: 'два' });
    floor.handle({ type: 'speech_end' });
    floor.handle({ type: 'speech_end' });

    const commands = floor.handle({ type: 'agent_say', sessionId: 'c', text: 'три' });
    expect(commands).toEqual([
      { type: 'announce', text: 'продолжаем в тексте' },
      { type: 'move_to_text', threadRef: 'thread-1' },
    ]);
    expect(floor.panel().roundClosed).toBe(true);
  });

  it('после закрытия раунда агенты не говорят до новой реплики человека', () => {
    const { floor } = setup({ maxConsecutiveAgentReplies: 1 });
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'раз' });
    floor.handle({ type: 'speech_end' });
    expect(kinds(floor.handle({ type: 'agent_say', sessionId: 'b', text: 'два' }))).toEqual([
      'announce',
      'move_to_text',
    ]);
    expect(floor.handle({ type: 'report', sessionId: 'c', text: 'три' })).toEqual([]);

    floor.handle({ type: 'human_speech_start' });
    floor.handle({ type: 'human_speech_end' });
    expect(floor.panel().roundClosed).toBe(false);
  });

  it('M реплик на агента за раунд: лишняя не произносится, остальные проходят', () => {
    const { floor } = setup({ maxRepliesPerAgent: 1, maxConsecutiveAgentReplies: 10 });
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'раз' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'два' });
    floor.handle({ type: 'agent_say', sessionId: 'b', text: 'три' });

    floor.handle({ type: 'speech_end' });
    expect(floor.panel().speaking).toBe('b');
  });

  it('T раунда: по таймеру объявляет переход в текст', () => {
    const { floor, advance } = setup({ roundDurationMs: 1000 });
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'a', text: 'раз' });
    advance(1000);
    expect(floor.handle({ type: 'speech_end' })).toEqual([
      { type: 'announce', text: 'продолжаем в тексте' },
      { type: 'move_to_text', threadRef: 'thread-1' },
    ]);
  });

  it('тик до истечения раунда ничего не делает', () => {
    const { floor, advance } = setup({ roundDurationMs: 1000 });
    floor.handle({ type: 'human_speech_end' });
    advance(500);
    expect(floor.handle({ type: 'tick' })).toEqual([]);
  });
});

describe('FloorController: длинная реплика (spec 7.5)', () => {
  it('обрезает по предложению и помечает полный текст в чат', () => {
    const { floor } = setup({ maxSpeechChars: 60 });
    floor.handle({ type: 'human_speech_end' });
    const commands = floor.handle({
      type: 'agent_say',
      sessionId: 'a',
      text: 'Первое предложение закончено. Второе предложение длинное и не помещается целиком в голос.',
    });
    const speak = commands[0];
    expect(speak?.type).toBe('speak');
    if (speak?.type !== 'speak') return;
    expect(speak.text).toBe('Первое предложение закончено.');
    expect(speak.fullTextInChat).toBe(true);
  });

  it('короткая реплика произносится целиком', () => {
    const { floor } = setup();
    floor.handle({ type: 'human_speech_end' });
    const [speak] = floor.handle({ type: 'agent_say', sessionId: 'a', text: 'Коротко.' });
    expect(speak).toMatchObject({ type: 'speak', text: 'Коротко.', fullTextInChat: false });
  });

  it('shortenForSpeech режет по слову, если предложение не влезает', () => {
    expect(shortenForSpeech('ааа ббб ввв ггг ддд', 10)).toBe('ааа ббб…');
    expect(shortenForSpeech('коротко', 10)).toBe('коротко');
  });
});

describe('панель «кто думает / в очереди / говорит» (spec 7.5)', () => {
  it('показывает говорящего, очередь и думающих', () => {
    const { floor } = setup();
    floor.handle({ type: 'thinking_start', sessionId: 'a' });
    floor.handle({ type: 'thinking_end', sessionId: 'a' });
    floor.handle({ type: 'thinking_start', sessionId: 'b' });
    floor.handle({ type: 'human_speech_end' });
    floor.handle({ type: 'agent_say', sessionId: 'c', text: 'раз' });
    floor.handle({ type: 'agent_say', sessionId: 'd', text: 'два' });

    expect(floor.panel()).toEqual({
      humanSpeaking: false,
      speaking: 'c',
      thinking: ['b'],
      queued: [{ sessionId: 'd', priority: 'report' }],
      roundStarted: true,
      roundClosed: false,
    });
  });
});

describe('сценарий S13 как последовательность событий', () => {
  it('широковещание, ответы, агент↔агент и переход в текст', () => {
    const { floor, advance } = setup({
      maxConsecutiveAgentReplies: 3,
      roundDurationMs: 60_000,
      threadRef: 's13-thread',
    });

    floor.handle({ type: 'human_speech_start' });
    floor.handle({ type: 'human_speech_end' });

    floor.handle({ type: 'thinking_start', sessionId: 'fable' });
    floor.handle({ type: 'thinking_start', sessionId: 'astra' });
    expect(
      kinds(
        floor.handle({
          type: 'agent_say',
          sessionId: 'fable',
          text: 'беру API рекордов',
          replyToHuman: true,
        }),
      ),
    ).toEqual(['speak']);
    floor.handle({ type: 'thinking_end', sessionId: 'fable' });

    expect(
      kinds(
        floor.handle({
          type: 'agent_to_agent_voice',
          sessionId: 'astra',
          text: 'я экран, договорились',
        }),
      ),
    ).toEqual([]);
    expect(floor.panel().queued).toHaveLength(1);

    floor.handle({ type: 'speech_end' });
    expect(floor.panel().speaking).toBe('astra');
    floor.handle({ type: 'speech_end' });

    expect(
      kinds(floor.handle({ type: 'report', sessionId: 'fable', text: 'схема готова' })),
    ).toEqual(['speak']);

    advance(60_000);
    expect(floor.handle({ type: 'speech_end' })).toEqual([
      { type: 'announce', text: 'продолжаем в тексте' },
      { type: 'move_to_text', threadRef: 's13-thread' },
    ]);
  });
});
