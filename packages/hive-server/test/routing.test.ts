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

describe('addressing', () => {
  it('@name and "name:" at the start', () => {
    expect(addressedNames('@lead сделай отчёт')).toEqual(['lead']);
    expect(addressedNames('astra, глянь')).toEqual(['astra']);
    expect(addressedNames('почта me@lead.ru')).toEqual([]);
  });

  it('a department role addresses all agents with that role', () => {
    const result = route(
      { ...base, mentionedRoles: ['demo-app-dept-backend'] },
      agents,
      'demo-app',
    );
    expect(result.targets.sort()).toEqual(['helper', 'lead']);
  });

  it('a reply to an agent beats the thread and names', () => {
    const result = route(
      { ...base, text: 'да', replyToAgent: 'lead', threadAgent: 'helper' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['lead']);
  });

  it('a foreign closed session cannot be given a task', () => {
    const result = route({ ...base, text: '@astra сделай' }, agents, 'demo-app');
    expect(result.targets).toEqual([]);
    expect(result.denied[0]?.agent).toBe('astra');
  });

  it('an open agent accepts tasks from other operators', () => {
    const result = route(
      { ...base, authorId: 'friend', text: '@helper помоги' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['helper']);
  });

  it('without the operator right everyone is refused', () => {
    const result = route({ ...base, authorIsOperator: false, text: '@lead x' }, agents, 'demo-app');
    expect(result.targets).toEqual([]);
    expect(result.denied).toHaveLength(1);
  });

  it('an unknown name and a role without agents go to unknown', () => {
    const result = route(
      { ...base, text: '@ghost x', mentionedRoles: ['demo-app-dept-devops'] },
      agents,
      'demo-app',
    );
    expect(result.unknown.sort()).toEqual(['demo-app-dept-devops', 'ghost']);
  });

  it('no addressee: to the project listener (the lead)', () => {
    const result = route(
      { ...base, text: 'заведите отдел графики', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['lead']);
  });

  it('an explicit addressee beats the listener', () => {
    const result = route(
      { ...base, text: '@helper глянь', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual(['helper']);
  });

  it("a stranger's message: the listener is closed, refused", () => {
    const result = route(
      { ...base, authorId: 'friend', text: 'сделайте', defaultAgent: 'lead' },
      agents,
      'demo-app',
    );
    expect(result.targets).toEqual([]);
    expect(result.denied[0]?.agent).toBe('lead');
  });
});

describe('agent name by voice', () => {
  const agents = ['lead', 'combat', 'design', 'design-review', 'motion', 'research'];
  it('Cyrillic and grammatical cases', () => {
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
  it('in English: lead and departments are called by their names', () => {
    expect(spokenAgent('Lead, take a look at the HUD', agents, 'lead')).toBe('lead');
    expect(spokenAgent('hey leader can you check this', agents, 'lead')).toBe('lead');
    expect(spokenAgent('Combat, what about the balance?', agents, 'lead')).toBe('combat');
    expect(spokenAgent('research, redo the summary', agents, 'lead')).toBe('research');
  });
  it('ordinary English speech: to nobody', () => {
    expect(spokenAgent('so did you watch that video at all', agents, 'lead')).toBeUndefined();
  });
  it('ordinary speech: to nobody', () => {
    expect(spokenAgent('ну ты видел этот ролик вообще', agents, 'lead')).toBeUndefined();
    expect(spokenAgent('давай потом обсудим', agents, 'lead')).toBeUndefined();
  });
});

describe('where an agent message goes', () => {
  const now = 1_000_000_000;
  const min = 60_000;
  const chat = { threadId: 'task', at: now - min, voice: false };
  const spoken = { threadId: 'voice-old', at: now - min, voice: true };
  it('voice conversation: every reply into the voice thread, also after rejoining', () => {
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
  it('the conversation went quiet: a general message goes to the common chat', () => {
    const old = { ...spoken, at: now - 11 * min };
    expect(replyPlace({ pending: old, liveVoiceThread: 'v', now }).threadId).toBeUndefined();
  });
  it('chat: the first message is a reply in the thread, the next goes to the common chat', () => {
    expect(replyPlace({ pending: chat, now })).toEqual({
      threadId: 'task',
      answer: true,
      consume: true,
    });
    expect(replyPlace({ now }).threadId).toBeUndefined();
  });
  it('a chat question during voice is not spoken; reply_to is the most precise', () => {
    expect(replyPlace({ pending: chat, liveVoiceThread: 'v', now }).threadId).toBe('task');
    expect(
      replyPlace({ replyTo: '1', replyThread: 'other', pending: spoken, liveVoiceThread: 'v', now })
        .threadId,
    ).toBe('other');
  });
});
