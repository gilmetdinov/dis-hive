import { afterEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../src/i18n';
import { Store } from '../src/store';
import { FakeMessage, customIds } from './support/fake-discord';
import {
  OPERATOR,
  OWNER,
  PROJECT,
  STRANGER,
  startHarness,
  type Harness,
  type Peer,
} from './support/hub-harness';

/**
 * Смоук-тесты Hub: поддельный Discord, настоящий локальный сокет, данные во временном каталоге.
 * Проверяют наблюдаемое поведение целиком, поэтому не зависят от того, как Hub разложен по файлам.
 */

const ru = messages('ru');
const en = messages('en');

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

const claude = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  harness: 'claude',
  ...extra,
});

async function agent(
  name: string,
  token = h.tokens.owner,
  extra: Record<string, unknown> = {},
): Promise<Peer> {
  const peer = await h.connect(token, [claude(name, extra)]);
  await peer.takeType('welcome');
  return peer;
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 15 });

/** Первая кнопка карточки с таким префиксом id. */
function buttonOf(channel: { sent: FakeMessage[] }, prefix: string): [FakeMessage, string] {
  for (const message of [...channel.sent].reverse()) {
    const id = customIds(message).find((x) => x.startsWith(prefix));
    if (id) return [message, id];
  }
  throw new Error(`no "${prefix}" button`);
}

const hostInfo = {
  platform: 'darwin',
  canLaunch: true,
  harnesses: ['claude'],
  features: ['close_dept'],
};

describe('вход', () => {
  it('токен принимается, плохой — отказ и закрытие сокета', async () => {
    h = await startHarness();
    const good = await h.connect(h.tokens.owner, [claude('lead')]);
    const welcome = await good.takeType('welcome');
    expect(welcome).toMatchObject({ project: PROJECT, agents: ['lead'], lang: 'ru' });
    expect(welcome.user).toEqual({ id: OWNER, name: 'owner' });

    const bad = await h.connect('dh_this-token-does-not-exist', [claude('intruder')]);
    const error = await bad.takeType('error');
    expect(error).toMatchObject({ message: 'token rejected', fatal: true });
    await waitFor(() => expect(bad.closed?.code).toBe(4003));
    expect(h.events.some((e) => e.event === 'hello_rejected')).toBe(true);
  });

  it('то же имя от другой сессии того же человека получает суффикс, чужое имя — отказ', async () => {
    h = await startHarness();
    await agent('lead');
    const second = await h.connect(h.tokens.owner, [claude('lead')]);
    expect(await second.takeType('welcome')).toMatchObject({ agents: ['lead-2'] });
    const other = await h.connect(h.tokens.operator, [claude('lead-2')]);
    await other.takeType('error', (m) => String(m.message).includes('is taken by an agent of'));
  });

  it('Discord не отвечает про роли — вход не ждёт, повторный вход получает те же имена', async () => {
    h = await startHarness();
    h.client.rest.get = () => new Promise<never>(() => undefined);
    const seats = [claude('build', { role: 'dev' }), claude('review', { role: 'dev' })];
    const first = await h.connect(h.tokens.owner, seats);
    expect(await first.takeType('welcome')).toMatchObject({ agents: ['build', 'review'] });
    first.close();
    await waitFor(() =>
      expect(h.events.filter((e) => e.event === 'agent_offline')).toHaveLength(2),
    );
    const second = await h.connect(h.tokens.owner, seats);
    expect(await second.takeType('welcome')).toMatchObject({ agents: ['build', 'review'] });
  });
});

describe('сообщения людей и агентов', () => {
  it('сообщение человека доходит агенту, в треде; чужому без прав — отказ', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    const message = h.human(OWNER, h.channels.work, '@lead посмотри сборку');
    const got = await lead.takeType('deliver');
    expect(got).toMatchObject({ agent: 'lead', msg: { kind: 'human', author: 'Owner' } });
    const msg = got.msg as { text: string; threadId: string; id: string };
    expect(msg.text).toBe('@lead посмотри сборку');
    expect(msg.id).toBe(message.id);
    expect(h.channels.work.threadList.map((t) => t.id)).toEqual([msg.threadId]);

    h.human(STRANGER, h.channels.work, '@lead удали всё');
    await waitFor(() =>
      expect(h.texts(h.channels.work).join('\n')).toContain(ru.route.denied.operator),
    );
    expect(lead.inbox.filter((m) => m.t === 'deliver')).toHaveLength(0);
  });

  it('сообщение без адресата уходит лиду, неизвестное имя — подсказка', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    h.store.setLead(PROJECT, 'lead');
    h.human(OWNER, h.channels.work, 'кто-нибудь, привет');
    expect(await lead.takeType('deliver')).toMatchObject({ msg: { text: 'кто-нибудь, привет' } });
    h.human(OWNER, h.channels.work, '@nobody ты тут?');
    await waitFor(() => expect(h.texts(h.channels.work).join('\n')).toContain('nobody'));
  });

  it('discord_post идёт вебхуком от имени агента, reply_to — в тред сообщения', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({ t: 'post', agent: 'lead', text: 'сборка зелёная' });
    expect(await lead.takeType('ack', (m) => m.of === 'post')).toMatchObject({ ok: true });
    const posted = h.channels.work.sent.find((m) => m.webhookId);
    expect(posted?.content).toBe('сборка зелёная');
    expect(posted?.author.username).toBe('lead · Owner');

    const human = h.human(OWNER, h.channels.work, '@lead как дела?');
    const delivered = (await lead.takeType('deliver')).msg as { threadId: string };
    lead.send({ t: 'post', agent: 'lead', text: 'в порядке', replyTo: human.id });
    expect(await lead.takeType('ack', (m) => m.of === 'post')).toMatchObject({ ok: true });
    const thread = h.channels.work.threadList.find((t) => t.id === delivered.threadId);
    expect(thread?.sent.map((m) => m.content)).toContain('в порядке');

    // Слишком длинное — отказ с подсказкой про документ.
    lead.send({ t: 'post', agent: 'lead', text: 'x'.repeat(600) });
    const refused = await lead.takeType('ack', (m) => m.of === 'post');
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused.error)).toContain('publish_doc');
  });

  it('очередь офлайн-агенту выдаётся после входа', async () => {
    h = await startHarness();
    const first = await agent('lead');
    first.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    h.human(OWNER, h.channels.work, '@lead сделай отчёт');
    await waitFor(() => expect(h.texts(h.channels.work).join('\n')).toContain('lead'));
    const again = await h.connect(h.tokens.owner, [claude('lead')]);
    await again.takeType('welcome');
    expect(await again.takeType('deliver')).toMatchObject({ msg: { text: '@lead сделай отчёт' } });
  });

  it('агенты пишут друг другу: send, note, list, history, threads', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    const helper = await agent('helper');
    lead.send({ t: 'send', agent: 'lead', to: 'helper', text: 'возьми задачу' });
    expect(await lead.takeType('ack', (m) => m.of === 'send')).toMatchObject({ ok: true });
    expect(await helper.takeType('deliver')).toMatchObject({
      msg: { kind: 'agent', author: 'lead', text: 'возьми задачу', channel: 'bus' },
    });
    // Переписка видна людям в чате (копия уходит после квитанции).
    await waitFor(() =>
      expect(h.channels.work.sent.some((m) => m.content.includes('→ **helper**'))).toBe(true),
    );

    lead.send({ t: 'note', agent: 'lead', to: 'helper', text: 'к сведению' });
    expect(await lead.takeType('ack', (m) => m.of === 'note')).toMatchObject({ ok: true });
    expect(await helper.takeType('deliver')).toMatchObject({ msg: { kind: 'note' } });

    // Чужому без права `open` задачу не поставить.
    const guest = await h.connect(h.tokens.operator, [claude('guest')]);
    await guest.takeType('welcome');
    lead.send({ t: 'send', agent: 'lead', to: 'guest', text: 'работай' });
    const refused = await lead.takeType('ack', (m) => m.of === 'send');
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused.error)).toContain('only its owner gives it tasks');

    lead.send({ t: 'list', reqId: 'r1' });
    const list = await lead.takeType('list');
    expect((list.agents as Array<{ name: string }>).map((a) => a.name).sort()).toEqual([
      'guest',
      'helper',
      'lead',
    ]);

    lead.send({ t: 'history', reqId: 'r2', agent: 'lead', where: 'work', limit: 10 });
    const history = await lead.takeType('history');
    expect(history).toMatchObject({ ok: true, where: ru.channels.work });
    expect((history.messages as unknown[]).length).toBeGreaterThan(0);
    lead.send({ t: 'history', reqId: 'r3', agent: 'lead', where: 'nowhere', limit: 10 });
    expect(await lead.takeType('history', (m) => m.reqId === 'r3')).toMatchObject({ ok: false });

    h.human(OWNER, h.channels.work, '@lead тред');
    await lead.takeType('deliver');
    lead.send({ t: 'threads', reqId: 'r4', agent: 'lead' });
    const threads = await lead.takeType('threads');
    expect((threads.threads as unknown[]).length).toBe(1);
  });
});

describe('переписка агентов: квитанции и список', () => {
  it('квитанция несёт id запроса, сбой запроса приходит ошибкой с этим id', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    const helper = await agent('helper');
    lead.send({ t: 'send', ackId: 'a1', agent: 'lead', to: 'helper', text: 'раз' });
    lead.send({ t: 'send', ackId: 'a2', agent: 'lead', to: 'nobody', text: 'два' });
    const missing = await lead.takeType('ack', (m) => m.id === 'a2');
    expect(missing).toMatchObject({ ok: false });
    expect(String(missing.error)).toContain('list_agents');
    expect(await lead.takeType('ack', (m) => m.id === 'a1')).toMatchObject({ ok: true });
    expect(await helper.takeType('deliver')).toMatchObject({
      msg: { author: 'lead', text: 'раз' },
    });
    // Запрос от чужого имени: Hub отвечает ошибкой с id сразу, клиент не ждёт таймаута.
    lead.send({ t: 'post', ackId: 'a3', agent: 'helper', text: 'x' });
    const foreign = await lead.takeType('error', (m) => m.ackId === 'a3');
    expect(String(foreign.message)).toContain('not declared');
    // Битое сообщение — тоже с id.
    lead.send({ t: 'send', ackId: 'a4', agent: 'lead', to: 'helper' });
    const broken = await lead.takeType('error', (m) => m.ackId === 'a4');
    expect(String(broken.message)).toContain('text');
    // Старый клиент без ackId: квитанция без id, как раньше.
    lead.send({ t: 'send', agent: 'lead', to: 'helper', text: 'три' });
    const old = await lead.takeType('ack', (m) => m.of === 'send');
    expect(old).toEqual({ t: 'ack', of: 'send', ok: true });
  });

  it('письмо говорит, кто автор; список — отдел, лид и кто чем занят', async () => {
    h = await startHarness();
    h.store.setLead(PROJECT, 'lead');
    const lead = await agent('lead');
    const dev = await agent('dev');
    lead.send({ t: 'send', ackId: 'b1', agent: 'lead', to: 'dev', text: 'задача' });
    expect(await dev.takeType('deliver')).toMatchObject({
      msg: { kind: 'agent', author: 'lead', authorRole: 'lead' },
    });
    dev.send({
      t: 'status',
      agents: [{ agent: 'dev', state: 'working', activity: 'editing hud.ts', controls: [] }],
    });
    let agents: Array<Record<string, unknown>> = [];
    await waitFor(async () => {
      lead.send({ t: 'list', reqId: `r${Date.now()}` });
      agents = (await lead.takeType('list')).agents as Array<Record<string, unknown>>;
      expect(agents.find((a) => a.name === 'dev')).toMatchObject({
        online: true,
        state: 'working',
        activity: 'editing hud.ts',
      });
    });
    expect(agents.find((a) => a.name === 'lead')).toMatchObject({ lead: true });
  });
});

describe('вопросы и разрешения', () => {
  it('ask_user: карточка с кнопками, ответ кнопкой доходит агенту; чужой не отвечает', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({
      t: 'ask',
      agent: 'lead',
      askId: 'a1',
      question: 'Какой вариант?',
      options: ['Первый', 'Второй'],
    });
    expect(await lead.takeType('ack', (m) => m.of === 'ask')).toMatchObject({ ok: true });
    const [card] = buttonOf(h.channels.decisions, 'ask:');
    const second = customIds(card)[1]!;
    expect(card.content).toContain('Какой вариант?');

    const stranger = h.button(second, OPERATOR, card);
    await waitFor(() => expect(stranger.called('reply')).toBe(true));
    expect(stranger.said).toContain(ru.common.ownerAnswers('Owner'));
    expect(lead.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);

    const owner = h.button(second, OWNER, card);
    expect(await lead.takeType('answer')).toMatchObject({
      agent: 'lead',
      askId: 'a1',
      answer: 'Второй',
    });
    await waitFor(() => expect(owner.called('update')).toBe(true));
    expect(owner.said).toContain(ru.ask.answered('Второй', `name-${OWNER}`));

    // Карточка закрыта: повторное нажатие — кто уже ответил, а не безличное «уже закрыто».
    const again = h.button(second, OWNER, card);
    await waitFor(() => expect(again.called('reply')).toBe(true));
    expect(again.said).toContain(ru.restore.answeredBy(`name-${OWNER}`));
  });

  it('запрос разрешения: карточка, «разрешить» доходит вердиктом, в журнале запись', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({
      t: 'permission',
      agent: 'lead',
      requestId: 'p1',
      tool: 'Bash',
      description: 'запустить тесты',
      preview: 'pnpm test',
    });
    expect(await lead.takeType('ack', (m) => m.of === 'permission')).toMatchObject({ ok: true });
    const [card, allow] = buttonOf(h.channels.decisions, 'perm:');
    expect(card.content).toContain('pnpm test');
    const click = h.button(allow, OWNER, card);
    expect(await lead.takeType('verdict')).toMatchObject({
      requestId: 'p1',
      behavior: 'allow',
      by: `name-${OWNER}`,
    });
    await waitFor(() => expect(click.called('update')).toBe(true));
    expect(h.events.some((e) => e.event === 'permission')).toBe(true);
    await waitFor(() => expect(h.texts(h.channels.journal).join('\n')).toContain('Bash'));
  });
});

describe('студия: задача, грант, приёмка, документы', () => {
  it('заявка на задачу и грант: одобрение владельцем, сервис запуска поднимает отдел', async () => {
    h = await startHarness();
    h.store.setLead(PROJECT, 'lead');
    const lead = await agent('lead');
    const host = await h.connect(h.tokens.owner, [], hostInfo);
    await host.takeType('welcome');

    lead.send({
      t: 'goal',
      agent: 'lead',
      title: 'HUD',
      summary: 'Сделать HUD',
      plan: '',
      budgetPct: 30,
      links: [],
    });
    expect(await lead.takeType('ack', (m) => m.of === 'goal')).toMatchObject({ ok: true });
    const [proposal, approve] = buttonOf(h.channels.decisions, 'gp:');
    h.button(approve, OWNER, proposal);
    const opened = await lead.takeType('deliver', (m) =>
      String((m.msg as { text: string }).text).includes('approved the super-grant'),
    );
    expect(opened).toBeTruthy();
    expect(h.store.goals(PROJECT)).toHaveLength(1);
    expect(h.store.goals(PROJECT)[0]).toMatchObject({ title: 'HUD', budgetPct: 30 });

    lead.send({
      t: 'grant',
      agent: 'lead',
      name: 'combat',
      pct: 5,
      reason: 'боёвка',
      brief: 'Сделай боёвку',
      sessions: 1,
    });
    expect(await lead.takeType('ack', (m) => m.of === 'grant')).toMatchObject({ ok: true });
    const [card, ok] = buttonOf(h.channels.decisions, 'gr:');
    // Не владелец задачи — отказ.
    const denied = h.button(ok, OPERATOR, card);
    await waitFor(() => expect(denied.called('reply')).toBe(true));
    expect(denied.said).toContain(ru.common.goalOwner('Owner'));

    h.button(ok, OWNER, card);
    const launch = await host.takeType('control', (m) => m.action === 'launch');
    expect(JSON.parse(String(launch.target))).toMatchObject({
      name: 'combat',
      dept: 'combat',
      harness: 'claude',
      model: 'sonnet',
    });
    host.send({ t: 'control_result', reqId: launch.reqId, ok: true, text: 'started' });
    const notice = await lead.takeType('deliver', (m) =>
      String((m.msg as { text: string }).text).includes('approved department combat'),
    );
    expect((notice.msg as { text: string }).text).toContain('1 of 1');
    expect(h.store.goals(PROJECT)[0]?.grants[0]).toMatchObject({
      agent: 'combat',
      status: 'active',
      pct: 5,
    });
  });

  it('приёмка: «Принять» сразу, «Доработать» — формой с замечанием', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({ t: 'review', agent: 'lead', summary: 'Готово: уровень 1', links: [] });
    expect(await lead.takeType('ack', (m) => m.of === 'review')).toMatchObject({ ok: true });
    const [card, accept] = buttonOf(h.channels.decisions, 'rev:');
    expect(card.content).toContain('Готово: уровень 1');
    h.button(accept, OWNER, card);
    const accepted = await lead.takeType('deliver');
    expect((accepted.msg as { text: string }).text).toContain('the owner accepted the work');

    lead.send({ t: 'review', agent: 'lead', summary: 'Готово: уровень 2', links: [] });
    await lead.takeType('ack', (m) => m.of === 'review');
    const [card2] = buttonOf(h.channels.decisions, 'rev:');
    const ids = customIds(card2);
    const redo = h.button(
      ids.find((x) => x.endsWith(':redo'))!,
      OWNER,
      card2,
    );
    await waitFor(() => expect(redo.called('showModal')).toBe(true));
    const key = ids[0]!.split(':')[1]!;
    const form = h.modal(`revform:${key}:redo`, OWNER, { comment: 'поправь свет' });
    const redone = await lead.takeType('deliver');
    expect((redone.msg as { text: string }).text).toContain('rework needed');
    expect((redone.msg as { text: string }).text).toContain('поправь свет');
    await waitFor(() => expect(form.called('reply')).toBe(true));
  });

  it('publish_doc: сообщение в «документах» с файлом и тредом, ссылка в чат, статус при приёмке', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({
      t: 'doc',
      reqId: 'd1',
      agent: 'lead',
      title: 'План',
      summary: 'Коротко о плане',
      markdown: '# План\nшаг 1',
    });
    const reply = await lead.takeType('reply');
    expect(reply).toMatchObject({ reqId: 'd1', ok: true });
    const doc = h.channels.docs.sent.find((m) => m.webhookId);
    expect(doc?.content).toContain('**План**');
    expect(doc?.files).toHaveLength(1);
    expect(String(reply.text)).toBe(doc?.url);
    expect(h.channels.docs.threadList).toHaveLength(1);
    expect(h.channels.work.sent.some((m) => m.content.includes(String(reply.text)))).toBe(true);

    // Сдача на приёмку переводит документ в «на приёмке».
    lead.send({ t: 'review', agent: 'lead', summary: 'Смотрите план', links: [] });
    await lead.takeType('ack', (m) => m.of === 'review');
    await waitFor(() => expect(doc?.content).toContain('⏳'));
    const [card, accept] = buttonOf(h.channels.decisions, 'rev:');
    h.button(accept, OWNER, card);
    await waitFor(() => expect(doc?.content).toContain('✅'));
  });
});

describe('тревоги и офис', () => {
  it('status waiting поднимает карточку с вариантами, кнопка уходит агенту ключом', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({
      t: 'status',
      agents: [
        {
          agent: 'lead',
          state: 'waiting',
          reason: 'Trust this folder?',
          dialog: {
            question: 'Trust this folder?',
            options: [
              { key: '1', label: 'Yes' },
              { key: '2', label: 'No' },
            ],
          },
          controls: ['keys', 'peek'],
        },
      ],
    });
    await waitFor(() => expect(buttonOf(h.channels.decisions, 'ctl:').length).toBeTruthy());
    const [card, yes] = buttonOf(h.channels.decisions, 'ctl:');
    expect(card.content).toContain('Trust this folder?');
    expect(customIds(card)).toContain(`ctl:${PROJECT}:lead:key:2`);
    expect(yes).toBe(`ctl:${PROJECT}:lead:key:1`);

    const click = h.button(yes, OWNER, card);
    const control = await lead.takeType('control');
    expect(control).toMatchObject({ agent: 'lead', action: 'key', target: '1' });
    lead.send({ t: 'control_result', reqId: control.reqId, ok: true, text: '' });
    await waitFor(() => expect(click.called('update')).toBe(true));
    expect(click.said).toContain('~~');
  });

  it('доска офиса: агент и его состояние, кнопки управления', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    lead.send({
      t: 'status',
      agents: [{ agent: 'lead', state: 'working', activity: 'пишет код' }],
    });
    await waitFor(() => {
      const board = h.channels.office.sent.at(-1);
      expect(JSON.stringify(board?.embeds)).toContain('lead');
      expect(board?.embeds[0]?.title).toContain(ru.office.titlePrefix);
    });
    const board = h.channels.office.sent.at(-1)!;
    expect(customIds(board)).toEqual(
      expect.arrayContaining([`office:launch:${PROJECT}`, `office:goal:${PROJECT}`]),
    );
    // Одна доска: новые состояния правят то же сообщение, а не плодят новые.
    expect(h.channels.office.sent).toHaveLength(1);
  });

  it('лимиты: данные сервиса запуска попадают на доску «лимиты»', async () => {
    h = await startHarness();
    const host = await h.connect(h.tokens.owner, [], hostInfo);
    await host.takeType('welcome');
    host.send({
      t: 'usage',
      accounts: [
        {
          provider: 'claude',
          windows: [{ kind: 'week', usedPct: 42 }],
          at: new Date().toISOString(),
        },
      ],
    });
    await vi.waitFor(
      () => {
        const board = h.channels.limits.sent.at(-1);
        expect(board?.content).toContain('Owner');
        expect(board?.content).toContain('42');
      },
      { timeout: 8000, interval: 50 },
    );
    expect(customIds(h.channels.limits.sent.at(-1)!)).toEqual(['limits:show', 'limits:hide']);
    const hide = h.button('limits:hide', OWNER, h.channels.limits.sent.at(-1)!);
    await waitFor(() => expect(hide.called('reply')).toBe(true));
    expect(hide.said).toContain(ru.limits.nowHidden);
  }, 15_000);
});

describe('язык и отделы', () => {
  it('/language: каналы переименованы, агенты уведомлены, тексты — на новом языке', async () => {
    h = await startHarness();
    const lead = await agent('lead');
    const stranger = h.command(STRANGER, 'language', { strings: { language: 'en' } });
    await waitFor(() => expect(stranger.called('reply')).toBe(true));
    expect(stranger.said).toContain(ru.language.adminOnly);
    expect(h.store.language()).toBe('ru');

    const owner = h.command(OWNER, 'language', { strings: { language: 'en' } });
    expect(await lead.takeType('lang')).toEqual({ t: 'lang', lang: 'en' });
    await waitFor(() => expect(owner.called('editReply')).toBe(true));
    expect(h.store.language()).toBe('en');
    expect(h.channels.work.name).toBe(en.channels.work);
    expect(h.channels.office.name).toBe(en.channels.office);
    expect(h.channels.journal.name).toBe(en.channels.journal);
    expect(h.guild.commandSets.length).toBeGreaterThanOrEqual(2);
    await waitFor(() =>
      expect(h.texts(h.channels.journal).join('\n')).toContain(
        en.language.audit(en.commands.languageNames.en, `name-${OWNER}`),
      ),
    );

    // Новые сообщения Hub — по-английски.
    h.human(STRANGER, h.channels.work, '@lead hi');
    await waitFor(() =>
      expect(h.texts(h.channels.work).join('\n')).toContain(en.route.denied.operator),
    );
    // Доска офиса перерисована на новом языке.
    await waitFor(() =>
      expect(h.channels.office.sent.at(-1)?.embeds[0]?.title).toContain(en.office.titlePrefix),
    );
  });

  it('закрытие отдела: кнопка с подтверждением, сервис запуска исполняет, итог в чате', async () => {
    h = await startHarness();
    h.store.setLead(PROJECT, 'lead');
    await agent('lead');
    const host = await h.connect(h.tokens.owner, [], hostInfo);
    await host.takeType('welcome');
    host.send({
      t: 'sessions',
      sessions: [
        { name: 'combat', harness: 'claude', running: true, dept: 'combat', role: 'combat' },
      ],
    });
    await waitFor(() =>
      expect(JSON.stringify(h.channels.office.sent.at(-1)?.embeds)).toContain('combat'),
    );
    const message = await h.channels.work.send({ content: 'пульт' });

    // Чужой нажать не может.
    const stranger = h.button(`ctl:${PROJECT}:combat:closedept`, STRANGER, message);
    await waitFor(() => expect(stranger.called('reply')).toBe(true));
    expect(stranger.said).toContain(ru.ctl.ownerOnly('Owner'));

    const ask = h.button(`ctl:${PROJECT}:combat:closedept`, OWNER, message);
    await waitFor(() => expect(ask.called('reply')).toBe(true));
    expect(ask.said).toContain(ru.depts.confirm('combat', ru.office.people(1)));
    expect(host.inbox.filter((m) => m.t === 'control')).toHaveLength(0);

    const yes = h.button(`ctl:${PROJECT}:combat:closedept:yes`, OWNER, message);
    await waitFor(() => expect(yes.called('update')).toBe(true));
    const order = await host.takeType('control', (m) => m.action === 'close_dept');
    expect(JSON.parse(String(order.target))).toMatchObject({
      dept: 'combat',
      members: ['combat'],
      whole: true,
      reason: 'human',
    });
    host.send({
      t: 'control_result',
      reqId: order.reqId,
      ok: true,
      text: '',
      closed: { stopped: ['combat'], skipped: [], removed: [], kept: [], errors: [] },
    });
    await waitFor(() =>
      expect(h.events.some((e) => e.event === 'dept_closed' && e.data?.dept === 'combat')).toBe(
        true,
      ),
    );
    expect(
      h.channels.work.sent.some((m) =>
        m.content.includes(ru.depts.summary('combat', ru.depts.reason.human, 1, '')),
      ),
    ).toBe(true);
    await waitFor(() => expect(h.texts(h.channels.journal).join('\n')).toContain('combat'));
  });
});

describe('отказ людям без прав', () => {
  it('кнопки и команды: запуск, остановка, настройка — только тем, у кого есть право', async () => {
    h = await startHarness();
    await agent('lead');
    const board = await h.channels.office.send({ content: 'board' });

    const launch = h.button(`office:launch:${PROJECT}`, STRANGER, board);
    await waitFor(() => expect(launch.called('reply')).toBe(true));
    expect(launch.said).toContain(ru.launch.membersOnly);

    const stopAll = h.button(`office:stopall:${PROJECT}`, STRANGER, board);
    await waitFor(() => expect(stopAll.called('reply')).toBe(true));
    expect(stopAll.said).toContain(ru.common.operatorsOnly);

    const stop = h.command(STRANGER, 'stop');
    await waitFor(() => expect(stop.called('reply')).toBe(true));
    expect(stop.said).toContain(ru.project.noStopRight);

    const setup = h.command(STRANGER, 'setup', { strings: { project: 'other' } });
    await waitFor(() => expect(setup.called('reply')).toBe(true));
    expect(setup.said).toContain(ru.project.setupAdminOnly);

    const create = h.command(OPERATOR, 'hive', {
      group: 'project',
      sub: 'create',
      strings: { name: 'other' },
    });
    await waitFor(() => expect(create.called('reply')).toBe(true));
    expect(create.said).toContain(ru.project.adminOnly);

    const lead = h.command(OPERATOR, 'hive', { sub: 'lead', strings: { agent: 'lead' } });
    await waitFor(() => expect(lead.called('reply')).toBe(true));
    expect(lead.said).toContain(ru.project.adminOnly);
    expect(new Store(h.state()).lead(PROJECT)).toBeUndefined();

    // Владелец сервера — может.
    const ownerLead = h.command(OWNER, 'hive', { sub: 'lead', strings: { agent: 'lead' } });
    await waitFor(() => expect(ownerLead.called('reply')).toBe(true));
    expect(new Store(h.state()).lead(PROJECT)).toBe('lead');
  });
});
