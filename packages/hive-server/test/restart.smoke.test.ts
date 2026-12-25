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
 * A Hub restart goes unnoticed: everything waiting on a person or agent survives a stop or crash.
 * Each scenario is a real restart: the old Hub stops (or "dies" without flushing to disk), a new
 * one comes up on the same data directory and the same "Discord", agents reconnect.
 */

const ru = messages('ru');

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 15 });

/** Connect an agent as the plugin does: with a session label and (by default) acknowledgements */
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

/** The plugin acknowledges everything that arrived with an id (like the real one). */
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

/** A message from a person as a reply to another message. */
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

/** What is currently written in the runtime state file. */
const saved = (): string => {
  try {
    return readFileSync(runtimeFile(h.state()), 'utf8');
  } catch {
    return '';
  }
};

describe('Hub restart: every state survives a stop', () => {
  it('a message to an offline agent: queued before the restart, delivered after', async () => {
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

  it('ask_user: an old card button after a restart, the answer arrives on reconnect', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Какой?', options: ['А', 'Б'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, first] = buttonOf(h.channels.decisions, 'ask:');

    await h.restart();
    // The agent is not back yet: the answer is recorded and waits for it, the person is told so.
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
    // An acknowledged one does not arrive a second time.
    back.close();
    const third = await plugin('lead', { session: 's1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(third.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);
  });

  it('permission: the plugin repeats the request after a restart: same card, the verdict arrives', async () => {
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

  it('review and documents: a decision on an old card arrives, the document status changes', async () => {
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

  it('document versions: a new version after a restart marks the old one outdated', async () => {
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

  it('goal proposal: approval on an old card after a restart', async () => {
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

  it('a message awaiting a reply and message-thread links survive a restart', async () => {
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
    // Another message: the agent will answer after the restart without reply_to.
    h.human(OWNER, thread, 'а тесты?');
    ack(lead, await lead.takeType('deliver'));
    lead.send({ t: 'post', agent: 'lead', text: 'в общий чат', channel: 'work' });
    await lead.takeType('ack', (m) => m.of === 'post');
    const agentMessage = h.channels.work.sent.find((m) => m.content === 'в общий чат')!;

    await h.restart();
    const back = await plugin('lead');
    // A pending message: a reply without reply_to goes to its thread.
    back.send({ t: 'post', agent: 'lead', text: 'тесты зелёные' });
    await back.takeType('ack', (m) => m.of === 'post');
    expect(thread.sent.map((m) => m.content)).toContain('тесты зелёные');
    // reply_to to a person's message from before the restart goes to its thread.
    back.send({ t: 'post', agent: 'lead', text: 'и ещё', replyTo: question.id });
    await back.takeType('ack', (m) => m.of === 'post');
    expect(thread.sent.map((m) => m.content)).toContain('и ещё');
    // The thread is pinned to the agent: a message in it arrives without a mention.
    h.human(OWNER, thread, 'спасибо');
    expect(deliverText(await back.takeType('deliver'))).toBe('спасибо');
    // A reply to an agent message from before the restart goes to that agent.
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

  it('"waiting for an answer" card: same question after a restart reuses the old card, and it works', async () => {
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

  it('"waiting for an answer" card: another question after a restart closes the old one', async () => {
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

  it('a host service session question: the card is not duplicated after a restart', async () => {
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
    // The question changed: the old card is closed, one new one.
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

describe('Hub restart: crash, delivery, foreign and departed sessions', () => {
  it('crash restart without stop(): the queued message and the question are not lost', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Да?', options: ['Да', 'Нет'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, yes] = buttonOf(h.channels.decisions, 'ask:');
    lead.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    h.human(OWNER, h.channels.work, '@lead отчёт');
    // The mailbox message is already on disk (written at once, not deferred).
    await waitFor(() => expect(saved()).toContain('@lead отчёт'));

    await h.restart({ crash: true });
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('update')).toBe(true));
    await h.restart({ crash: true });
    const back = await plugin('lead', { session: 's1' });
    expect(deliverText(await back.takeType('deliver'))).toBe('@lead отчёт');
    expect(await back.takeType('answer')).toMatchObject({ askId: 'a1', answer: 'Да' });
  });

  it('a message is not duplicated on a disconnect during delivery', async () => {
    h = await startHarness();
    const lead = await plugin('lead');
    const sent = h.human(OWNER, h.channels.work, '@lead один раз');
    const first = await lead.takeType('deliver');
    // Disconnect before the ack: Hub cannot know if it arrived, so it resends with the same id.
    lead.close();
    await waitFor(() => expect(h.events.some((e) => e.event === 'agent_offline')).toBe(true));
    const again = await plugin('lead');
    const second = await again.takeType('deliver');
    expect((second.msg as { id: string }).id).toBe(sent.id);
    expect((second.msg as { id: string }).id).toBe((first.msg as { id: string }).id);
    // The client recognizes a repeat by id: the agent is shown the message once.
    const seen = new Receipts();
    expect(seen.fresh('lead', sent.id)).toBe(true);
    expect(seen.fresh('lead', sent.id)).toBe(false);
    ack(again, second);
    // An acknowledged one arrives neither after reconnecting nor after a restart.
    await waitFor(() =>
      expect(readFileSync(runtimeFile(h.state()), 'utf8')).not.toContain('один раз'),
    );
    await h.restart();
    const third = await plugin('lead');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(third.inbox.filter((m) => m.t === 'deliver')).toHaveLength(0);
  });

  it('an old client without acknowledgements: the message as before, once', async () => {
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

  it('asked again: the old card is closed with a link, pressing it explains', async () => {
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

  it('the asking session is gone (restarted): the card is closed with an explanation', async () => {
    h = await startHarness();
    const lead = await plugin('lead', { session: 's1' });
    lead.send({ t: 'ask', agent: 'lead', askId: 'a1', question: 'Да?', options: ['Да'] });
    await lead.takeType('ack', (m) => m.of === 'ask');
    const [card, yes] = buttonOf(h.channels.decisions, 'ask:');

    await h.restart();
    // Another session process connected: there is nobody for it to answer the old question for.
    const fresh = await plugin('lead', { session: 's2' });
    await waitFor(() => expect(card.components).toEqual([]));
    expect(card.content).toContain(ru.restore.sessionGoneLine);
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('reply')).toBe(true));
    expect(click.said).toContain(ru.restore.sessionGone('lead'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fresh.inbox.filter((m) => m.t === 'answer')).toHaveLength(0);
  });

  it("the name was taken by another person's agent: answers and replies do not reach it", async () => {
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
    // The owner removes the offline one from the office: the name is free, an operator takes it.
    const board = await h.channels.office.send({ content: 'board' });
    const prune = h.button(`office:pruneyes:${PROJECT}`, OWNER, board);
    await waitFor(() => expect(prune.called('editReply')).toBe(true));
    const stranger = await plugin('helper', { token: h.tokens.operator, session: 'x1' });

    // The previous helper's question is closed: the session ended.
    await waitFor(() => expect(card.components).toEqual([]));
    const click = h.button(yes, OWNER, card);
    await waitFor(() => expect(click.called('reply')).toBe(true));
    expect(click.said).toContain(ru.restore.sessionGone('helper'));
    // A reply to the previous helper's message does not go to the new, foreign agent.
    replyTo(OPERATOR, h.channels.work, helperMessage, 'это тебе?');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stranger.inbox.filter((m) => m.t === 'deliver' || m.t === 'answer')).toHaveLength(0);
  });
});

describe('runtime state file', () => {
  it('mode 0600; a corrupted one is set aside, Hub runs with an empty one', async () => {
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
    // Hub is alive and working.
    const back = await plugin('lead');
    h.human(OWNER, h.channels.work, '@lead ты тут?');
    expect(deliverText(await back.takeType('deliver'))).toBe('@lead ты тут?');
    expect(readdirSync(dirname(file)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
