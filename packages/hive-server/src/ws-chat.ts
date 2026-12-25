/**
 * Agent messages to people and each other: chat, mail, history, documents, review, goals and grants
 * (questions and permissions are in `questions.ts`).
 */
import { randomUUID } from 'node:crypto';
import { renderCode } from './i18n/index.js';
import { replyPlace } from './routing.js';
import type { ClientMessage } from './wire.js';
import { budgetHold, owns, roleOf, teams } from './roster.js';
import { agentChanged, messageThreadOf } from './volatile.js';
import { history, mirror, mirrorMail, postAs, threadOfMessage, threads } from './discord-io.js';
import { voiceThreadOf } from './voice-session.js';
import { ack, deliver, send } from './delivery.js';
import { locate } from './access.js';
import { publishDoc, requestReview } from './docs-review.js';
import { proposeGoal } from './goals-ui.js';
import { requestGrant } from './grants.js';
import type { AgentEntry, Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** Why an agent's message is not let into chat (length, frequency), or nothing. */
function chatRefusal(agent: AgentEntry, text: string, answer = false): string | undefined {
  if (text.length > CHAT_MAX)
    return `Too long for chat: ${text.length} characters, the limit is ${CHAT_MAX}. Put full text, tables and comparisons in publish_doc (a document with screenshots); in chat write one or two lines that matter.`;
  // An answer to a human (and a live voice conversation) isn't spam: frequency isn't counted.
  if (answer) return undefined;
  const now = Date.now();
  const recent = (agent.posts ?? []).filter((at) => now - at < CHAT_RATE.windowMs);
  if (recent.length >= CHAT_RATE.count)
    return `Too often: already ${recent.length} messages in 10 minutes. Write to chat only when you took a task, have a result, a blocker or a question; collect intermediate notes and send them as one message or a document.`;
  agent.posts = [...recent, now];
  return undefined;
}

export async function onPost(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'post' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const place = msg.channel
    ? { answer: false, consume: false }
    : replyPlace({
        replyTo: msg.replyTo,
        replyThread: msg.replyTo
          ? (messageThreadOf(ctx, msg.replyTo) ?? threadOfMessage(ctx, msg.replyTo))
          : undefined,
        pending: agent.pending,
        liveVoiceThread: voiceThreadOf(ctx, project.id),
        now: Date.now(),
      });
  // Rig adapter service phrases come as codes: in the server language, `text` is the fallback.
  const said =
    (msg.notice ? renderCode(ctx.t.codes, msg.notice.code, msg.notice.params) : undefined) ??
    msg.text;
  const tail = msg.tail ? renderCode(ctx.t.codes, msg.tail.code, msg.tail.params) : undefined;
  const text = tail ? `${said}\n${tail}`.trim() : said;
  const refusal = chatRefusal(agent, text, place.answer);
  if (refusal) {
    ack(conn, msg, { of: 'post', ok: false, error: refusal });
    return;
  }
  if (place.consume) {
    delete agent.pending;
    agentChanged(ctx);
  }
  const channel =
    project.channels[msg.channel === 'decisions' ? 'decisions' : 'work'] ?? project.channels.work;
  if (!channel) throw new Error(ctx.t.common.noProjectChannel);
  const threadId = 'threadId' in place ? place.threadId : undefined;
  await postAs(ctx, agent, text, threadId ? { channel, threadId } : { channel }, msg.files);
  ack(conn, msg, { of: 'post', ok: true });
}

export async function onSend(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'send' }>,
): Promise<void> {
  const project = conn.project;
  const from = owns(conn, msg.agent);
  const team = teams(ctx, project).get(msg.to);
  const names = (team ?? [msg.to]).filter((name) => name !== from.name);
  const missing = names.filter((name) => !project.agents.has(name));
  if (missing.length > 0) {
    ack(conn, msg, { of: 'send', ok: false, error: noAgent(missing.join(', ')) });
    return;
  }
  const authorRole = roleOf(ctx, project, from.name);
  const held: string[] = [];
  const offline: string[] = [];
  let sent = 0;
  for (const name of names) {
    const to = project.agents.get(name);
    if (!to) continue;
    const refusal =
      to.ownerId !== from.ownerId && !to.open
        ? `${to.name} is an agent of ${to.ownerName}: only its owner gives it tasks. To share information, use send_note.`
        : budgetHold(ctx, project, to);
    if (refusal) {
      held.push(refusal);
      continue;
    }
    const delivered = deliver(to, {
      id: `bus-${randomUUID()}`,
      kind: 'agent',
      author: from.name,
      authorId: from.ownerId,
      ...(authorRole ? { authorRole } : {}),
      text: team ? `(to the whole department ${msg.to}) ${msg.text}` : msg.text,
      channel: 'bus',
    });
    sent += 1;
    if (!delivered) offline.push(name);
  }
  if (sent === 0) {
    ack(conn, msg, {
      of: 'send',
      ok: false,
      error: held[0] ?? `there is nobody in department ${msg.to} except you`,
    });
    return;
  }
  // The message is with the recipients: acknowledge now. The Discord copy may wait on limits for
  // tens of seconds, and the sender must not think it lost and resend it.
  ack(conn, msg, {
    of: 'send',
    ok: true,
    ...(offline.length > 0 ? { error: `offline, queued: ${offline.join(', ')}` } : {}),
  });
  void mirrorMail(ctx, project, from, names, msg.to, msg.text).catch((error: unknown) =>
    ctx.log('mirror_error', { agent: from.name, error: String(error) }),
  );
}

export async function onNote(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'note' }>,
): Promise<void> {
  const project = conn.project;
  const from = owns(conn, msg.agent);
  const to = project.agents.get(msg.to);
  if (!to) {
    ack(conn, msg, { of: 'note', ok: false, error: noAgent(msg.to) });
    return;
  }
  const delivered = deliver(to, {
    id: `note-${randomUUID()}`,
    kind: 'note',
    author: `${from.name} · ${from.ownerName}`,
    authorId: from.ownerId,
    text: msg.text,
    channel: 'note',
  });
  ack(conn, msg, {
    of: 'note',
    ok: true,
    ...(delivered ? {} : { error: 'the addressee is offline, queued' }),
  });
  await mirror(ctx, from, ctx.t.docs.mirrorNote(to.name, msg.text)).catch((error: unknown) =>
    ctx.log('mirror_error', { agent: from.name, error: String(error) }),
  );
}

/** No such agent: the text itself says what to do next. */
function noAgent(name: string): string {
  return `there is no agent ${name}: call list_agents for the exact names (a department name reaches all its members)`;
}

export async function onHistory(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'history' }>,
): Promise<void> {
  const project = conn.project;
  owns(conn, msg.agent);
  const result = await history(ctx, project, msg.where, msg.limit);
  send(
    conn,
    result
      ? {
          t: 'history',
          reqId: msg.reqId,
          ok: true,
          where: result.name,
          messages: result.messages,
        }
      : {
          t: 'history',
          reqId: msg.reqId,
          ok: false,
          error: `could not find "${msg.where}" in project ${project.id} (work|decisions|docs, a thread id or a link)`,
          messages: [],
        },
  );
}

export async function onArchive(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'archive' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  if (conn.invite.role === 'reader') throw new Error('a reader cannot archive threads');
  const archived: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const id of msg.threadIds) {
    try {
      const thread = await ctx.client.channels.fetch(id);
      if (!thread?.isThread() || locate(ctx, thread.id, thread.parentId)?.project.id !== project.id)
        throw new Error('not a thread of this project');
      if (voiceThreadOf(ctx) === id) throw new Error('a voice conversation is in progress');
      await thread.setArchived(true, ctx.t.reasons.archive(agent.name, msg.reason ?? ''));
      archived.push(id);
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  ctx.log('archive', {
    project: project.id,
    agent: agent.name,
    archived: archived.length,
    failed: failed.length,
  });
  send(conn, { t: 'archived', reqId: msg.reqId, archived, failed });
}

export async function onThreads(
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'threads' }>,
): Promise<void> {
  const project = conn.project;
  owns(conn, msg.agent);
  send(conn, { t: 'threads', reqId: msg.reqId, threads: await threads(project) });
}

export async function onDoc(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'doc' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const result = await publishDoc(ctx, project, agent, msg).catch((error: unknown) => ({
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
  }));
  send(conn, { t: 'reply', reqId: msg.reqId, ...result });
}

export async function onReview(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'review' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  await requestReview(ctx, project, agent, msg);
  ack(conn, msg, { of: 'review', ok: true });
}

export async function onGoal(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'goal' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const error = await proposeGoal(ctx, project, agent, msg);
  ack(conn, msg, error ? { of: 'goal', ok: false, error } : { of: 'goal', ok: true });
}

export async function onGrant(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'grant' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const error = await requestGrant(ctx, project, agent, msg);
  ack(conn, msg, error ? { of: 'grant', ok: false, error } : { of: 'grant', ok: true });
}

/** Agent message to chat: not longer, not more often (the rest goes as a document). */
const CHAT_MAX = 500;

const CHAT_RATE = { count: 4, windowMs: 10 * 60_000 };
