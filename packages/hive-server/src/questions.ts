/**
 * Agent questions (`ask_user`) and permission requests: cards in "decisions", the human's button
 * answer and its delivery to the agent — also after a Hub restart and an agent reconnect.
 *
 * Answers and verdicts go by mail (`dispatch`): if the agent is offline they wait in its mailbox
 * (on disk) and go out on connect; a client with acknowledgements gets them with an id and drops
 * repeats. After a drop the plugin resends unanswered permission requests — the same request is
 * recognised by `requestId` and creates no new card. The same thing asked again closes the old card
 * with a link to the new one; if the asking session is gone, the card closes with an explanation.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from 'discord.js';
import type { ClientMessage } from './wire.js';
import { checkRef, owns } from './roster.js';
import { ack, dispatch, send } from './delivery.js';
import { audit } from './discord-io.js';
import { cardBody, closeForGone, explainClosed, markCard } from './card-closing.js';
import {
  askOf,
  forgetAsk,
  forgetPermission,
  openAsks,
  openPermissions,
  permissionOf,
  rememberAsk,
  rememberClosed,
  rememberPermission,
} from './volatile.js';
import type { Connection, Project } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

const fingerprint = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);

export async function onAsk(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'ask' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) throw new Error(ctx.t.common.noProjectChannel);
  const question = fingerprint(msg.question, ...msg.options);
  const key = randomUUID().slice(0, 8);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    msg.options.map((option, index) =>
      new ButtonBuilder()
        .setCustomId(`ask:${key}:${index}`)
        .setLabel(option.slice(0, 80))
        .setStyle(index === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ),
  );
  const sent = await channel.send({
    content: ctx.t.ask.head(agent.name, agent.ownerId, msg.question),
    components: [row],
    allowedMentions: { users: [agent.ownerId] },
  });
  // The same question from the same agent is still open: answer on the new card.
  const earlier = openAsks(ctx).filter(
    ([, ref]) =>
      ref.project === project.id &&
      ref.agent === agent.name &&
      ref.owner === agent.ownerId &&
      ref.question === question,
  );
  rememberAsk(ctx, key, {
    project: project.id,
    agent: agent.name,
    owner: agent.ownerId,
    options: msg.options,
    askId: msg.askId,
    question,
    channelId: channel.id,
    messageId: sent.id,
    ...(agent.session ? { session: agent.session } : {}),
  });
  for (const [oldKey, ref] of earlier) {
    forgetAsk(ctx, oldKey);
    rememberClosed(ctx, oldKey, { why: 'superseded', agent: agent.name, link: sent.url });
    void markCard(ctx, ref, ctx.t.restore.askedAgainLine(sent.url));
  }
  ack(conn, msg, { of: 'ask', ok: true });
}

export async function onPermission(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'permission' }>,
): Promise<void> {
  const project = conn.project;
  const agent = owns(conn, msg.agent);
  const mine = (ref: { project: string; agent: string; owner?: string }) =>
    ref.project === project.id && ref.agent === agent.name && ref.owner === agent.ownerId;
  // The plugin resent an unanswered request after reconnecting: the card already exists.
  if (openPermissions(ctx).some(([, ref]) => mine(ref) && ref.requestId === msg.requestId)) {
    ack(conn, msg, { of: 'permission', ok: true });
    return;
  }
  // The human decided while the agent was offline: the verdict waits in the mailbox — send it
  // again.
  const decided = agent.outbox.find((m) => m.t === 'verdict' && m.requestId === msg.requestId);
  if (decided) {
    send(conn, decided.msg);
    ack(conn, msg, { of: 'permission', ok: true });
    return;
  }
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) throw new Error(ctx.t.common.noProjectChannel);
  const key = randomUUID().slice(0, 8);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`perm:${key}:allow`)
      .setLabel(ctx.t.permission.allow)
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`perm:${key}:deny`)
      .setLabel(ctx.t.permission.deny)
      .setStyle(ButtonStyle.Secondary),
  );
  const preview = msg.preview
    ? `\n\`\`\`\n${msg.preview.replace(/```/g, "'''").slice(0, 1200)}\n\`\`\``
    : '';
  const sent = await channel.send({
    content:
      `${ctx.t.permission.head(agent.name, agent.ownerId, msg.description || msg.tool, preview)}\n-# ${ctx.t.permission.hint}`.slice(
        0,
        1990,
      ),
    components: [row],
    allowedMentions: { users: [agent.ownerId] },
  });
  const print = fingerprint(msg.tool, msg.description, msg.preview);
  // Same request with another id (the session asked again): the old card gives way to the new one.
  const earlier = openPermissions(ctx).filter(([, ref]) => mine(ref) && ref.fingerprint === print);
  rememberPermission(ctx, key, {
    project: project.id,
    agent: agent.name,
    owner: agent.ownerId,
    requestId: msg.requestId,
    tool: msg.tool,
    fingerprint: print,
    channelId: channel.id,
    messageId: sent.id,
    ...(agent.session ? { session: agent.session } : {}),
  });
  for (const [oldKey, ref] of earlier) {
    forgetPermission(ctx, oldKey);
    rememberClosed(ctx, oldKey, { why: 'superseded', agent: agent.name, link: sent.url });
    void markCard(ctx, ref, ctx.t.restore.askedAgainLine(sent.url));
  }
  ack(conn, msg, { of: 'permission', ok: true });
}

/** Only the agent's owner answers: they alone control their session (and its subscription). */
async function notOwner(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  owner: string | undefined,
  ownerName: string,
): Promise<boolean> {
  if (!owner || interaction.user.id === owner) return false;
  await interaction.reply({
    content: ctx.t.common.ownerAnswers(ownerName),
    flags: MessageFlags.Ephemeral,
  });
  return true;
}

export async function onAskButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  key: string,
  value: string,
): Promise<void> {
  const ask = askOf(ctx, key);
  if (!ask) return explainClosed(ctx, interaction, key);
  const check = checkRef(ctx, ask);
  if ('why' in check) {
    if (await notOwner(ctx, interaction, ask.owner, `<@${ask.owner}>`)) return;
    forgetAsk(ctx, key);
    return closeForGone(ctx, interaction, key, ask.agent, check.why);
  }
  const { agent } = check;
  if (await notOwner(ctx, interaction, agent.ownerId, agent.ownerName)) return;
  const answer = ask.options[Number(value)] ?? '';
  const by = interaction.user.username;
  forgetAsk(ctx, key);
  rememberClosed(ctx, key, { why: 'answered', agent: agent.name, by });
  const delivered = dispatch(agent, {
    t: 'answer',
    agent: agent.name,
    askId: ask.askId,
    answer,
    author: by,
    id: `ask-${key}`,
  });
  await interaction.update({
    content: `${interaction.message.content}\n\n${ctx.t.ask.answered(answer, by)}${
      delivered ? '' : `\n${ctx.t.restore.queued(agent.name)}`
    }`.slice(0, 1990),
    components: [],
  });
}

export async function onPermissionButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  key: string,
  value: string,
): Promise<void> {
  const request = permissionOf(ctx, key);
  if (!request) return explainClosed(ctx, interaction, key);
  const check = checkRef(ctx, request);
  if ('why' in check) {
    if (await notOwner(ctx, interaction, request.owner, `<@${request.owner}>`)) return;
    forgetPermission(ctx, key);
    return closeForGone(ctx, interaction, key, request.agent, check.why);
  }
  const { agent } = check;
  if (await notOwner(ctx, interaction, agent.ownerId, agent.ownerName)) return;
  const allow = value === 'allow';
  const by = interaction.user.username;
  forgetPermission(ctx, key);
  rememberClosed(ctx, key, { why: 'answered', agent: agent.name, by });
  const delivered = dispatch(agent, {
    t: 'verdict',
    agent: agent.name,
    requestId: request.requestId,
    behavior: allow ? 'allow' : 'deny',
    by,
    id: `perm-${key}`,
  });
  ctx.log('permission', { agent: agent.name, tool: request.tool, allow });
  void audit(ctx, ctx.t.permission.audit(allow, agent.name, request.tool, by));
  await interaction.update({
    content:
      `${cardBody(interaction.message.content)}\n${(allow ? ctx.t.permission.allowed : ctx.t.permission.denied)(by)}${
        delivered ? '' : `\n${ctx.t.restore.queued(agent.name)}`
      }`.slice(0, 1990),
    components: [],
  });
}

/**
 * The session that asked questions and permissions is gone: the agent left for good or another
 * process connected (`session` is the new one's tag; without it, close all). Its cards are closed
 * with an explanation and the buttons removed.
 */
export function closeSessionCards(
  ctx: HubCtx,
  project: Project,
  name: string,
  owner: string,
  session?: string,
): void {
  const stale = (ref: { project: string; agent: string; owner?: string; session?: string }) =>
    ref.project === project.id &&
    ref.agent === name &&
    (ref.owner === undefined || ref.owner === owner) &&
    (session === undefined || (ref.session !== undefined && ref.session !== session));
  for (const [key, ref] of openAsks(ctx))
    if (stale(ref)) {
      forgetAsk(ctx, key);
      rememberClosed(ctx, key, { why: 'gone', agent: name });
      void markCard(ctx, ref, ctx.t.restore.sessionGoneLine);
    }
  for (const [key, ref] of openPermissions(ctx))
    if (stale(ref)) {
      forgetPermission(ctx, key);
      rememberClosed(ctx, key, { why: 'gone', agent: name });
      void markCard(ctx, ref, ctx.t.restore.sessionGoneLine);
    }
}
