/** Human messages in project channels: routing to agents, and threads. */
import { ChannelType, type Message } from 'discord.js';
import { route, isMeeting } from './routing.js';
import type { DeliveredMessage } from './wire.js';
import { teamOf } from './goals.js';
import { isOperator, locateMessage } from './access.js';
import { MEETING_HINT, agentOf, meetingRoute, teams } from './roster.js';
import {
  messageAgentOf,
  rememberMessageThread,
  rememberThreadAgent,
  threadAgentOf,
} from './volatile.js';
import { deliver } from './delivery.js';
import { live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export async function onMessage(ctx: HubCtx, message: Message): Promise<void> {
  if (message.author.bot || message.webhookId || message.guildId !== ctx.options.guildId) return;
  const located = locateMessage(ctx, message);
  if (!located) return;
  const { project, kind } = located;

  const member =
    message.member ?? (await ctx.guild?.members.fetch(message.author.id).catch(() => null)) ?? null;
  const replyToAgent = message.reference?.messageId
    ? agentOf(messageAgentOf(ctx, message.reference.messageId), project)
    : undefined;
  const inThread = message.channel.isThread();
  const threadAgent = inThread
    ? agentOf(threadAgentOf(ctx, message.channel.id), project)
    : undefined;
  const threadTeam =
    inThread && !threadAgent
      ? ctx.store
          .goals(project.id)
          .flatMap((g) => g.grants)
          .find((g) => g.threadId === message.channel.id)
      : undefined;
  const lead = ctx.store.lead(project.id);
  const meeting = isMeeting(message.content);
  const mentionsPeople = [...message.mentions.users.keys()].some(
    (id) => id !== ctx.client.user?.id,
  );
  const defaultAgent =
    lead && kind === 'work' && !inThread && !mentionsPeople && project.agents.has(lead)
      ? lead
      : undefined;
  const result = meeting
    ? meetingRoute(project, message.author.id)
    : route(
        {
          text: message.content,
          authorId: message.author.id,
          authorIsOperator: await isOperator(ctx, member, project.id),
          mentionedRoles: [...message.mentions.roles.values()].map((role) => role.name),
          botMentioned: ctx.client.user ? message.mentions.users.has(ctx.client.user.id) : false,
          ...(replyToAgent ? { replyToAgent } : {}),
          ...(threadAgent ? { threadAgent } : {}),
          ...(threadTeam ? { threadTeam: teamOf(threadTeam) } : {}),
          ...(defaultAgent ? { defaultAgent } : {}),
        },
        [...project.agents.values()],
        project.id,
        teams(ctx, project),
      );

  if (result.targets.length === 0 && result.denied.length === 0 && result.unknown.length === 0)
    return;
  ctx.log('route', {
    project: project.id,
    msg: message.id,
    targets: result.targets,
    denied: result.denied.map((d) => d.agent),
    unknown: result.unknown,
  });

  let threadId = inThread ? message.channel.id : undefined;
  if (result.targets.length > 0 && !threadId && message.channel.type === ChannelType.GuildText) {
    const thread = await message.startThread({
      name: `${meeting ? ctx.t.route.meeting : result.targets.join(', ')} · ${
        message.cleanContent
          .replace(/@\S+\s*/g, '')
          .trim()
          .slice(0, 40) || ctx.t.route.taskFallback
      }`.slice(0, 90),
    });
    threadId = thread.id;
    const only =
      result.targets.length === 1 ? project.agents.get(result.targets[0] ?? '') : undefined;
    if (only)
      rememberThreadAgent(ctx, thread.id, {
        project: project.id,
        agent: only.name,
        owner: only.ownerId,
      });
  }

  const offline: string[] = [];
  for (const name of result.targets) {
    const agent = project.agents.get(name);
    if (!agent) continue;
    const attachments = [...message.attachments.values()].map((a) => ({
      name: a.name,
      url: a.url,
      size: a.size,
      ...(a.contentType ? { contentType: a.contentType } : {}),
    }));
    const msg: DeliveredMessage = {
      id: message.id,
      kind: 'human',
      author: member?.displayName ?? message.author.username,
      authorId: message.author.id,
      text: meeting ? `${message.content}\n\n${MEETING_HINT}` : message.content,
      channel: `${project.id} · ${kind}`,
      ...(threadId ? { threadId } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    if (threadId) {
      rememberMessageThread(ctx, message.id, threadId);
      agent.pending = { threadId, at: Date.now(), voice: false };
    }
    if (!deliver(agent, msg)) offline.push(name);
  }

  const notes: string[] = [];
  for (const denied of result.denied)
    notes.push(
      ctx.t.route.deniedLine(
        denied.agent,
        denied.reason === 'operator'
          ? ctx.t.route.denied.operator
          : ctx.t.route.denied.owner(denied.owner),
      ),
    );
  if (result.unknown.length > 0) {
    const online = [...project.agents.values()].filter(live).map((a) => a.name);
    notes.push(
      ctx.t.route.unknown(result.unknown.join(', '), online.join(', ') || ctx.t.common.nobody),
    );
  }
  if (offline.length > 0)
    notes.push(
      ctx.t.route.offline(
        offline.join(', '),
        project.office ? `<#${project.office.id}>` : ctx.t.route.officeFallback,
      ),
    );
  if (notes.length > 0) {
    const where = threadId ? await ctx.client.channels.fetch(threadId).catch(() => null) : null;
    const content = notes.join('\n');
    if (where?.isThread()) await where.send({ content, allowedMentions: { parse: [] } });
    else await message.reply({ content, allowedMentions: { parse: [] } });
  }
}
