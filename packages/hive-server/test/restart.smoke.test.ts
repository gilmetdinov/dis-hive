import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Events } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../src/i18n';
import { runtimeFile } from '../src/volatile';
import { Receipts } from '../src/wire';
import { FakeMessage, customIds, type FakeChannel } from './support/fake-discord';
import { OPERATOR, OWNER, PROJECT, Peer, startHarness, type Harness } from './support/hub-harness';

/**
 * Рестарт Hub незаметен: всё, что ждёт человека или агента, переживает остановку и падение.
 * Каждый сценарий — настоящий рестарт: старый Hub останавливается (или «умирает» без сброса на
 * диск), новый поднимается на том же каталоге данных и том же «Discord», агенты подключаются заново.
 */

const ru = messages('ru');

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 15 });

/** Подключить агента как плагин: с меткой сессии и (по умолчанию) с квитанциями. */
async function plugin(
  name: string,
  options: { token?: string; session?: string; receipts?: boolean } = {},
): Promise<Peer> {
  const peer = await Peer.open(h.port);
  h.peers.push(peer);
  peer.send({
    t: 'hello',
    v: 1,
    token: options.token ?? h.tokens.owner,
    agents: [{ name, harness: 'claude', ...(options.session ? { session: options.session } : {}) }],
    ...(options.receipts === false ? {} : { features: ['receipts'] }),
  });
  const welcome = await peer.takeType('welcome');
  expect(welcome.agents).toEqual([name]);
  return peer;
}

/** Плагин подтверждает всё, что пришло с id (как настоящий). */
function ack(peer: Peer, msg: Record<string, unknown>): void {
  const id = msg.t === 'deliver' ? (msg.msg as { id: string }).id : (msg.id as string | undefined);
  if (id) peer.send({ t: 'got', agent: msg.agent, ids: [id] });
}

function buttonOf(channel: FakeChannel, prefix: string): [FakeMessage, string] {
  for (const message of [...channel.sent].reverse()) {
    const id = customIds(message).find((x) => x.startsWith(prefix));
    if (id) return [message, id];
  }
  throw new Error(`no "${prefix}" button`);
}

const cardsWith = (channel: FakeChannel, prefix: string) =>
  channel.sent.filter((m) => customIds(m).some((id) => id.startsWith(prefix)));

/** Сообщение человека reply'ем на другое сообщение. */
function replyTo(userId: string, channel: FakeChannel, to: FakeMessage, content: string) {
  const message = new FakeMessage(channel, {
    content,
    author: { id: userId, bot: false, username: `name-${userId}` },
  });
  message.member = h.guild.memberList.get(userId) ?? null;
  message.reference = { messageId: to.id };
  channel.sent.push(message);
  h.client.emit(Events.MessageCreate, message);
  return message;
}

const deliverText = (m: Record<string, unknown>) => (m.msg as { text: string }).text;

/** Что сейчас записано в файле оперативного состояния. */
const saved = (): string => {
  try {
    return readFileSync(runtimeFile(h.state()), 'utf8');
  } catch {
    return '';
  }
};

describe('рестарт Hub: каждое состояние переживает остановку', () => {
  it('письмо офлайн-агенту: в очереди до рестарта — доходит после', async () => {
    h = await startHarness();
    const first = await plugin('lead');
    first.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    h.human(OWNER, h.channels.work, '@lead сделай отчёт');
    await waitFor(() => expect(saved()).toContain('сделай отчёт'));

    await h.restart();
    const again = await plugin('lead');
    const got = await again.takeType('deliver');
    expect(deliverText(got)).toBe('@lead сделай отчёт');
  });

  it('ask_user: кнопка старой карточки после рестарта, ответ доходит при подключении', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Какой?', options: ['А', 'Б'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, first] = buttonOf(h.channels.decisions, 'ask:');

    await h.restart();
    // Агент ещё не вернулся: ответ записан и ждёт его, человеку сказано об этом.
    const click = h.button(first, OWNER, card);
    await waitFor(() => expect(click.called('update')).toBe(true));
    expect(click.said).toContain(ru.ask.answered('А', `name-${OWNER}`));
    expect(click.said).toContain(ru.restore.queued('lead'));

    await h.restart();
    const back = await plugin('lead', { session: 's1' });
    const answer = await back.takeType('answer');
    expect(answer).toMatchObject({ agent: 'lead', askId: 'a1', answer: 'А' });
    expect(String(answer.id)).toMatch(/^ask-/);
    ack(back, answer);
    await waitFor(() =>
      expect(readFileSync(runtimeFile(h.state()), 'utf8')).not.toContain('"askId":"a1"'),
    );
    // Подтверждённое второй раз не приходит.
    back.close();
    const third = await plugin('lead', { session: 's1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(third.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);
  });

  it('разрешение: плагин повторяет запрос после рестарта — карточка та же, вердикт доходит', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    const request = {
      t: 'permission',
      agent: 'lead',
      requestId: 'p1',
      tool: 'Bash',
      description: 'запустить тесты',
      preview: 'pnpm test',
    };
    lead.send(request);
    await lead.takeType('ack', (m) => m.of === 'permission');
    const [card, allow] = buttonOf(h.channels.decisions, 'perm:');

    await h.restart();
    const back = await plugin('lead', { session: 's1' });
    back.send(request);
    expect(await back.takeType('ack', (m) => m.of === 'permission')).toMatchObject({ ok: true });
    expect(cardsWith(h.channels.decisions, 'perm:')).toHaveLength(1);

    h.button(allow, OWNER, card);
    expect(await back.takeType('verdict')).toMatchObject({ requestId: 'p1', behavior: 'allow' });
  });

  it('приёмка и документы: решение по старой карточке доходит, статус документа меняется', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    lead.send({
      t: 'doc',
      reqId: 'd1',
      agent: 'lead',
      title: 'План',
      summary: 'кратко',
      markdown: '# 1',
    });
    await lead.takeType('reply');
    lead.send({ t: 'review', agent: 'lead', summary: 'Готово', links: [] });
    await lead.takeType('ack', (m) => m.of === 'review');
    const doc = h.channels.docs.sent.find((m) => m.webhookId)!;
    await waitFor(() => expect(doc.content).toContain('⏳'));
    const [card, accept] = buttonOf(h.channels.decisions, 'rev:');

    await h.restart();
    const back = await plugin('lead');
    h.button(accept, OWNER, card);
    const verdict = await back.takeType('deliver');
    expect(deliverText(verdict)).toContain('the owner accepted the work');
    await waitFor(() => expect(doc.content).toContain('✅'));
  });

  it('версии документов: новая версия после рестарта помечает старую устаревшей', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    lead.send({ t: 'doc', reqId: 'd1', agent: 'lead', title: 'План', summary: 'v1', markdown: '' });
    await lead.takeType('reply');
    const first = h.channels.docs.sent.find((m) => m.webhookId)!;

    await h.restart();
    const back = await plugin('lead');
    back.send({ t: 'doc', reqId: 'd2', agent: 'lead', title: 'План', summary: 'v2', markdown: '' });
    await back.takeType('reply');
    await waitFor(() => expect(first.content).toContain('🗄'));
  });

  it('предложение задачи: утверждение по старой карточке после рестарта', async () => {
    h = await startHarness();
    h.store.setLead(PROJECT, 'lead');
    const lead = await plugin('lead');
    lead.send({
      t: 'goal',
      agent: 'lead',
      title: 'HUD',
      summary: 'Сделать HUD',
      plan: '',
      budgetPct: 30,
      links: [],
    });
    await lead.takeType('ack', (m) => m.of === 'goal');
    const [card, approve] = buttonOf(h.channels.decisions, 'gp:');

    await h.restart();
    const back = await plugin('lead');
    h.button(approve, OWNER, card);
    const opened = await back.takeType('deliver', (m) =>
      deliverText(m).includes('approved the super-grant'),
    );
    expect(opened).toBeTruthy();
    expect(h.store.goals(PROJECT)[0]).toMatchObject({ title: 'HUD', budgetPct: 30 });
  });

  it('реплика, ждущая ответа, и связи сообщений и тредов переживают рестарт', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    const question = h.human(OWNER, h.channels.work, '@lead как сборка?');
    const firstMail = await lead.takeType('deliver');
    ack(lead, firstMail);
    const delivered = firstMail.msg as { threadId: string };
    lead.send({ t: 'post', agent: 'lead', text: 'смотрю' });
    await lead.takeType('ack', (m) => m.of === 'post');
    const thread = h.channels.work.threadList.find((t) => t.id === delivered.threadId)!;
    expect(thread.sent.map((m) => m.content)).toContain('смотрю');
    // Ещё одна реплика: агент ответит после рестарта без reply_to.
    h.human(OWNER, thread, 'а тесты?');
    ack(lead, await lead.takeType('deliver'));
    lead.send({ t: 'post', agent: 'lead', text: 'в общий чат', channel: 'work' });
    await lead.takeType('ack', (m) => m.of === 'post');
    const agentMessage = h.channels.work.sent.find((m) => m.content === 'в общий чат')!;

    await h.restart();
    const back = await plugin('lead');
    // Ожидающая реплика: ответ без reply_to уходит в её тред.
    back.send({ t: 'post', agent: 'lead', text: 'тесты зелёные' });
    await back.takeType('ack', (m) => m.of === 'post');
    expect(thread.sent.map((m) => m.content)).toContain('тесты зелёные');
    // reply_to на сообщение человека до рестарта — в его тред.
    back.send({ t: 'post', agent: 'lead', text: 'и ещё', replyTo: question.id });
    await back.takeType('ack', (m) => m.of === 'post');
    expect(thread.sent.map((m) => m.content)).toContain('и ещё');
    // Тред закреплён за агентом: сообщение в нём доходит без упоминания.
    h.human(OWNER, thread, 'спасибо');
    expect(deliverText(await back.takeType('deliver'))).toBe('спасибо');
    // Reply на сообщение агента до рестарта — ему.
    replyTo(OWNER, h.channels.work, agentMessage, 'подробнее?');
    expect(deliverText(await back.takeType('deliver'))).toBe('подробнее?');
  });

  const waiting = (question: string) => ({
    t: 'status',
    agents: [
      {
        agent: 'lead',
        state: 'waiting',
        reason: question,
        dialog: {
          question,
          options: [
            { key: '1', label: 'Yes' },
            { key: '2', label: 'No' },
          ],
        },
        controls: ['keys', 'peek'],
      },
    ],
  });

  it('карточка «ждёт ответа»: тот же вопрос после рестарта — старая карточка, и она работает', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    lead.send(waiting('Trust this folder?'));
    await waitFor(() => expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1));
    const [card, yes] = buttonOf(h.channels.decisions, 'ctl:');
    const before = h.channels.decisions.sent.length;

    await h.restart();
    const back = await plugin('lead');
    back.send(waiting('Trust this folder?'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.channels.decisions.sent).toHaveLength(before);
    const click = h.button(yes, OWNER, card);
    const control = await back.takeType('control');
    expect(control).toMatchObject({ agent: 'lead', action: 'key', target: '1' });
    back.send({ t: 'control_result', reqId: control.reqId, ok: true, text: '' });
    await waitFor(() => expect(click.called('update')).toBe(true));
    expect(click.said).toContain('~~');
  });

  it('карточка «ждёт ответа»: другой вопрос после рестарта — старая закрыта, не висит рядом с новой', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    lead.send(waiting('Run the migration?'));
    await waitFor(() => expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1));
    const [old] = buttonOf(h.channels.decisions, 'ctl:');

    await h.restart();
    const back = await plugin('lead');
    back.send(waiting('Delete the cache?'));
    await waitFor(() =>
      expect(h.channels.decisions.sent.at(-1)?.content).toContain('Delete the cache?'),
    );
    await waitFor(() => expect(old.components).toEqual([]));
    expect(old.content).toContain('~~');
    expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1);
  });

  it('вопрос сессии сервиса запуска: карточка после рестарта не задваивается', async () => {
    h = await startHarness();
    const hostInfo = { platform: 'darwin', canLaunch: true, harnesses: ['claude'] };
    const dialog = {
      question: 'Trust this folder?',
      options: [
        { key: '1', label: 'Yes' },
        { key: '2', label: 'No' },
      ],
    };
    const sessions = {
      t: 'sessions',
      sessions: [{ name: 'combat', harness: 'claude', running: true, dialog }],
    };
    const host = await h.connect(h.tokens.owner, [], hostInfo);
    await host.takeType('welcome');
    host.send(sessions);
    await waitFor(() => expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1));

    await h.restart();
    const back = await h.connect(h.tokens.owner, [], hostInfo);
    await back.takeType('welcome');
    back.send(sessions);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1);
    // Вопрос сменился — старая карточка закрыта, новая одна.
    back.send({
      t: 'sessions',
      sessions: [
        {
          name: 'combat',
          harness: 'claude',
          running: true,
          dialog: { ...dialog, question: 'Other?' },
        },
      ],
    });
    await waitFor(() => expect(h.channels.decisions.sent.at(-1)?.content).toContain('Other?'));
    expect(cardsWith(h.channels.decisions, 'ctl:')).toHaveLength(1);
  });
});

describe('рестарт Hub: падение, доставка, чужие и ушедшие сессии', () => {
  it('аварийный рестарт без stop(): письмо в очереди и вопрос не теряются', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Да?', options: ['Да', 'Нет'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, yes] = buttonOf(h.channels.decisions, 'ask:');
    lead.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    h.human(OWNER, h.channels.work, '@lead отчёт');
    // Письмо в ящике уже на диске (записано сразу, а не отложенно).
    await waitFor(() => expect(saved()).toContain('@lead отчёт'));

    await h.restart({ crash: true });
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('update')).toBe(true));
    await h.restart({ crash: true });
    const back = await plugin('lead', { session: 's1' });
    expect(deliverText(await back.takeType('deliver'))).toBe('@lead отчёт');
    expect(await back.takeType('answer')).toMatchObject({ askId: 'a1', answer: 'Да' });
  });

  it('письмо не задваивается при обрыве в момент доставки', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    const sent = h.human(OWNER, h.channels.work, '@lead один раз');
    const first = await lead.takeType('deliver');
    // Обрыв до квитанции: Hub не знает, дошло ли, — пришлёт снова тем же id.
    lead.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    const again = await plugin('lead');
    const second = await again.takeType('deliver');
    expect((second.msg as { id: string }).id).toBe(sent.id);
    expect((second.msg as { id: string }).id).toBe((first.msg as { id: string }).id);
    // Клиент узнаёт повтор по id: агенту письмо показывается один раз.
    const seen = new Receipts();
    expect(seen.fresh('lead', sent.id)).toBe(true);
    expect(seen.fresh('lead', sent.id)).toBe(false);
    ack(again, second);
    // Подтверждённое не приходит ни после переподключения, ни после рестарта.
    await waitFor(() =>
      expect(readFileSync(runtimeFile(h.state()), 'utf8')).not.toContain('один раз'),
    );
    await h.restart();
    const third = await plugin('lead');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(third.inbox.filter((m) => m.t === 'deliver')).toHaveLength(0);
  });

  it('старый клиент без квитанций: письмо как раньше, один раз', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { receipts: false });
    h.human(OWNER, h.channels.work, '@lead привет');
    await lead.takeType('deliver');
    lead.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    const again = await plugin('lead', { receipts: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(again.inbox.filter((m) => m.t === 'deliver')).toHaveLength(0);
  });

  it('спросили заново: старая карточка закрыта со ссылкой, нажатие объясняет', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    const ask = { t: 'ask', agent: 'lead', question: 'Какой?', options: ['А', 'Б'] };
    lead.send({ ...ask, askId: 'a1' });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [oldCard, oldButton] = buttonOf(h.channels.decisions, 'ask:');
    lead.send({ ...ask, askId: 'a2' });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const newCard = h.channels.decisions.sent.at(-1)!;
    await waitFor(() => expect(oldCard.components).toEqual([]));
    expect(oldCard.content).toContain(ru.restore.askedAgainLine(newCard.url));

    const click = h.button(oldButton, OWNER, oldCard);
    await waitFor(() => expect(click.called('reply')).toBe(true));
    expect(click.said).toContain(ru.restore.askedAgain(newCard.url));
    expect(lead.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);
  });

  it('спросившей сессии больше нет (перезапущена): карточка закрыта с объяснением', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Да?', options: ['Да'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, yes] = buttonOf(h.channels.decisions, 'ask:');

    await h.restart();
    // Подключился другой процесс сессии: на старый вопрос ему отвечать некому.
    const fresh = await plugin('lead', { session: 's2' });
    await waitFor(() => expect(card.components).toEqual([]));
    expect(card.content).toContain(ru.restore.sessionGoneLine);
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('reply')).toBe(true));
    expect(click.said).toContain(ru.restore.sessionGone('lead'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fresh.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);
  });

  it('имя занял агент другого человека: ответы и reply ему не попадают', async () => {
    h = await startHarness();
    const helper = await plugin('helper', { session: 's1' });
    helper.send({ t: 'ask', agent: 'helper', askId: 'a1', question: 'Да?', options: ['Да'] });
    await helper.takeType('ack', (m) => m.of === 'ask');
    const [card, yes] = buttonOf(h.channels.decisions, 'ask:');
    helper.send({ t: 'post', agent: 'helper', text: 'отчёт готов', channel: 'work' });
    await helper.takeType('ack', (m) => m.of === 'post');
    const helperMessage = h.channels.work.sent.find((m) => m.content === 'отчёт готов')!;
    helper.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));

    await h.restart();
    // Владелец убирает выключенного из офиса — имя свободно, его берёт оператор.
    const board = await h.channels.office.send({ content: 'board' });
    const prune = h.button(`office:pruneyes:${PROJECT}`, OWNER, board);
    await waitFor(() => expect(prune.called('editReply')).toBe(true));
    const stranger = await plugin('helper', { token: h.tokens.operator, session: 'x1' });

    // Вопрос прежнего helper закрыт: сессия завершена.
    await waitFor(() => expect(card.components).toEqual([]));
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('reply')).toBe(true));
    expect(click.said).toContain(ru.restore.sessionGone('helper'));
    // Reply на сообщение прежнего helper не уходит новому — чужому — агенту.
    replyTo(OPERATOR, h.channels.work, helperMessage, 'это тебе?');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stranger.inbox.filter((m) => m.t === 'deliver' || m.t === 'answer')).toHaveLength(0);
  });
});

describe('файл оперативного состояния', () => {
  it('права 0600, повреждённый — откладывается в сторону, Hub работает с пустым', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    lead.close();
    await h.restart();
    const file = runtimeFile(h.state());
    expect(statSync(file).mode & 0o777).toBe(0o600);

    writeFileSync(file, '{"v":1,"agents":[');
    await h.restart({ crash: true });
    expect(h.events.some((e) => e.event === 'runtime_state_corrupt')).toBe(true);
    const copies = readdirSync(dirname(file)).filter((f) => f.includes('.runtime.json.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(`${dirname(file)}/${copies[0]}`, 'utf8')).toBe('{"v":1,"agents":[');
    // Hub жив и работает.
    const back = await plugin('lead');
    h.human(OWNER, h.channels.work, '@lead ты тут?');
    expect(deliverText(await back.takeType('deliver'))).toBe('@lead ты тут?');
    expect(readdirSync(dirname(file)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
