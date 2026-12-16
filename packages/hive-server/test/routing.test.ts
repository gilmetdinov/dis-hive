import { describe, expect, it } from 'vitest';
import {
  addressedNames,
  route,
  type IncomingContext,
  type OnlineAgent,
  spokenAgent,
  replyPlace,
} from '../src/routing';

const agents: OnlineAgent[] = [
  {
    name: 'lead',
    harness: 'openrig',
    role: 'backend',
    open: false,
    ownerId: 'owner',
    ownerName: 'Owner',
  },
  {
    name: 'astra',
    harness: 'codex',
    role: 'research',
    open: false,
    ownerId: 'friend',
    ownerName: 'Friend',
  },
  {
    name: 'helper',
    harness: 'claude',
    role: 'backend',
    open: true,
    ownerId: 'owner',
    ownerName: 'Owner',
  },
];

const base: IncomingContext = {
  text: '',
  authorId: 'owner',
  authorIsOperator: true,
  mentionedRoles: [],
  botMentioned: false,
};

describe('адресация (8.4, MVP)', () => {
  it('@имя и «имя:» в начале', () => {
    expect(addressedNames('@lead сделай отчёт')).toEqual(['lead']);
    expect(addressedNames('astra, глянь')).toEqual(['astra']);
    expect(addressedNames('почта me@lead.ru')).toEqual([]);
  });

  it('роль департамента адресует всех агентов с этим role', () => {
    const result = route(
      { ...base, mentionedRoles: ['demo-app-dept-backend'] },
      agents,
      'demo-app',
    );
    expect(result.targets.sort()).toEqual(['helper', 'lead']);
  });

  it('reply агенту важнее треда и имён', () => {
    const result = route(
      { ...base, text: 'да', replyToAgent: 'lead', threadAgent: 'helper' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['lead']);
  });

  it('чужую закрытую сессию задачей не тронуть (M10)', () => {
    const result = route({ ...base, text: '@astra сделай' }, agents, 'demo-app');
    expect(result.targets).toEqual([]);
    expect(result.denied[0]?.agent).toBe('astra');
  });

  it('открытый агент принимает задачи от других операторов', () => {
    const result = route(
      { ...base, authorId: 'friend', text: '@helper помоги' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['helper']);
  });

  it('без права оператора — отказ всем', () => {
    const result = route({ ...base, authorIsOperator: false, text: '@lead x' }, agents, 'demo-app');
    expect(result.targets).toEqual([]);
    expect(result.denied).toHaveLength(1);
  });

  it('неизвестное имя и роль без агентов — в unknown', () => {
    const result = route(
      { ...base, text: '@ghost x', mentionedRoles: ['demo-app-dept-devops'] },
      agents,
      'demo-app',
    );
    expect(result.unknown.sort()).toEqual(['demo-app-dept-devops', 'ghost']);
  });

  it('без адресата — слушателю проекта (лиду)', () => {
    const result = route(
      { ...base, text: 'заведите отдел графики', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['lead']);
  });

  it('явный адресат важнее слушателя', () => {
    const result = route(
      { ...base, text: '@helper глянь', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['helper']);
  });

  it('сообщение чужого — слушатель закрыт, отказ', () => {
    const result = route(
      { ...base, authorId: 'friend', text: 'сделайте', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual([]);
    expect(result.denied[0]?.agent).toBe('lead');
  });
});

describe('имя агента голосом', () => {
  const agents = ['lead', 'combat', 'design', 'design-review', 'motion', 'research'];
  it('кириллица и падежи', () => {
    expect(spokenAgent('Лид, посмотри худ', agents, 'lead')).toBe('lead');
    expect(spokenAgent('слушай лиду передай', agents, 'lead')).toBe('lead');
    expect(spokenAgent('Комбат, что по балансу?', agents, 'lead')).toBe('combat');
    expect(spokenAgent('дизайн, глянь эскиз', agents, 'lead')).toBe('design');
    expect(spokenAgent('Моушен, ускорь анимацию', agents, 'lead')).toBe('motion');
    expect(
      spokenAgent(
        'Нет, нет, нет, нет, нет, Лид, ты не понял. Пусть ресёрч переделает',
        agents,
        'lead',
      ),
    ).toBe('lead');
  });
  it('по-английски: лид и отделы называются как есть', () => {
    expect(spokenAgent('Lead, take a look at the HUD', agents, 'lead')).toBe('lead');
    expect(spokenAgent('hey leader can you check this', agents, 'lead')).toBe('lead');
    expect(spokenAgent('Combat, what about the balance?', agents, 'lead')).toBe('combat');
    expect(spokenAgent('research, redo the summary', agents, 'lead')).toBe('research');
  });
  it('обычная английская речь — никому', () => {
    expect(spokenAgent('so did you watch that video at all', agents, 'lead')).toBeUndefined();
  });
  it('обычная речь — никому', () => {
    expect(spokenAgent('ну ты видел этот ролик вообще', agents, 'lead')).toBeUndefined();
    expect(spokenAgent('давай потом обсудим', agents, 'lead')).toBeUndefined();
  });
});

describe('куда уходит сообщение агента', () => {
  const now = 1_000_000_000;
  const min = 60_000;
  const chat = { threadId: 'task', at: now - min, voice: false };
  const spoken = { threadId: 'voice-old', at: now - min, voice: true };
  it('голосовой разговор: каждый ответ в тред голоса, и после перезахода', () => {
    expect(replyPlace({ pending: spoken, liveVoiceThread: 'voice-new', now })).toEqual({
      threadId: 'voice-new',
      answer: true,
      consume: false,
    });
    expect(
      replyPlace({
        replyTo: 'voice-x',
        replyThread: 'voice-old',
        liveVoiceThread: 'voice-new',
        now,
      }).threadId,
    ).toBe('voice-new');
  });
  it('разговор затих — общее сообщение в общий чат', () => {
    const old = { ...spoken, at: now - 11 * min };
    expect(replyPlace({ pending: old, liveVoiceThread: 'v', now }).threadId).toBeUndefined();
  });
  it('чат: первое сообщение — ответ в тред, следующее — в общий чат', () => {
    expect(replyPlace({ pending: chat, now })).toEqual({
      threadId: 'task',
      answer: true,
      consume: true,
    });
    expect(replyPlace({ now }).threadId).toBeUndefined();
  });
  it('вопрос из чата во время голоса не озвучивается; reply_to точнее всего', () => {
    expect(replyPlace({ pending: chat, liveVoiceThread: 'v', now }).threadId).toBe('task');
    expect(
      replyPlace({ replyTo: '1', replyThread: 'other', pending: spoken, liveVoiceThread: 'v', now })
        .threadId,
    ).toBe('other');
  });
});
