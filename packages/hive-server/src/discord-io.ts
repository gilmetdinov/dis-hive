/** Discord I/O: webhooks in agents' names, history, threads, agent chatter mirror, server log. */
import {
  ChannelType,
  type AnyThreadChannel,
  type Message,
  type TextChannel,
  type Webhook,
} from 'discord.js';
import { inAllLanguages } from './i18n/index.js';
import type { HistoryMessage, ThreadListing } from './wire.js';
import { teamOf, type DeptGrant } from './goals.js';
import type { TrafficKind } from './traffic.js';
import { limitsChannel } from './limits-panel.js';
import { isThreadAgent, rememberMessageAgent } from './volatile.js';
import { echoToVoice } from './voice-session.js';
import { locate } from './access.js';
import { grantOf } from './roster.js';
import { type AgentEntry, type ChannelKind, KINDS, type Project } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** What the channel counts as in the message counter (`undefined`: webhook). */
export function trafficKind(ctx: HubCtx, channel: string | undefined): TrafficKind {
  if (!channel) return 'other';
  if (channel === limitsChannel(ctx)?.id) return 'limits';
  for (const project of ctx.projects.values()) {
    if (channel === project.office?.id) return 'board';
    if (channel === project.channels.decisions?.id) return 'cards';
  }
  return 'other';
}

export async function webhook(ctx: HubCtx, channel: TextChannel): Promise<Webhook> {
  const cached = ctx.webhooks.get(channel.id);
  if (cached) return cached;
  const existing = (await channel.fetchWebhooks()).find(
    (hook) => hook.owner?.id === ctx.client.user?.id && hook.name === 'dis-hive',
  );
  const hook = existing ?? (await channel.createWebhook({ name: 'dis-hive' }));
  ctx.webhooks.set(channel.id, hook);
  return hook;
}

export async function postAs(
  ctx: HubCtx,
  agent: AgentEntry,
  text: string,
  where: { channel: TextChannel; threadId?: string },
  files: Array<{ name: string; data: string }> = [],
): Promise<Message | undefined> {
  const hook = await webhook(ctx, where.channel);
  let last: Message | undefined;
  const chunks = text ? (text.match(/[\s\S]{1,1900}/g) ?? [text]) : [''];
  for (const [index, chunk] of chunks.entries()) {
    const attach =
      index === chunks.length - 1 && files.length > 0
        ? {
            files: files.map((f) => ({
              attachment: Buffer.from(f.data, 'base64'),
              name: f.name.replace(/[^\p{L}\p{N}._ -]/gu, '_'),
            })),
          }
        : {};
    if (!chunk && !('files' in attach)) continue;
    const sent = await hook.send({
      ...(chunk ? { content: chunk } : {}),
      ...attach,
      username: `${agent.name} · ${agent.ownerName}`.slice(0, 80),
      allowedMentions: { parse: [] },
      ...(where.threadId ? { threadId: where.threadId } : {}),
    });
    rememberMessageAgent(ctx, sent.id, {
      project: agent.project,
      agent: agent.name,
      owner: agent.ownerId,
    });
    last = sent;
  }
  echoToVoice(ctx, agent, where.threadId, text);
  return last;
}

/** Project channel or thread by `work|decisions|artifacts`, id or Discord link. */
async function resolveWhere(
  ctx: HubCtx,
  project: Project,
  where: string,
): Promise<TextChannel | AnyThreadChannel | undefined> {
  // The agent names a channel in English (`work`) or as the server calls it, in any language.
  const alias: Record<string, ChannelKind> = { work: 'work', artifacts: 'work' };
  for (const kind of KINDS)
    for (const name of [kind, ...inAllLanguages((m) => m.channels[kind])]) alias[name] = kind;
  const kind = alias[where.replace(`${project.id}-`, '').replace(/^#/, '')];
  const named = kind ? project.channels[kind] : undefined;
  if (named) return named;
  const link = LINK.exec(where);
  const ids = link ? [link[2], link[1]] : [where.replace(/\D/g, '')];
  for (const id of ids) {
    if (!id) continue;
    const channel = await ctx.client.channels.fetch(id).catch(() => null);
    if (!channel) continue;
    const located = channel.isThread()
      ? locate(ctx, channel.id, channel.parentId)
      : locate(ctx, channel.id);
    if (located?.project.id !== project.id) continue;
    if (channel.isThread() || channel.type === ChannelType.GuildText)
      return channel as TextChannel | AnyThreadChannel;
  }
  return undefined;
}

export async function history(ctx: HubCtx, project: Project, where: string, limit: number) {
  const channel = await resolveWhere(ctx, project, where);
  if (!channel) return undefined;
  const fetched = await channel.messages.fetch({ limit });
  const messages: HistoryMessage[] = [...fetched.values()]
    .reverse()
    .filter((m) => m.content || m.embeds.length > 0)
    .map((m) => ({
      id: m.id,
      at: m.createdAt.toISOString(),
      author: m.webhookId ? m.author.username : (m.member?.displayName ?? m.author.username),
      kind: m.webhookId ? 'agent' : m.author.bot ? 'bot' : 'human',
      text: (m.content || m.embeds.map((e) => e.description ?? '').join('\n')).slice(0, 1500),
    }));
  return { name: channel.name, messages };
}

export async function threads(project: Project): Promise<ThreadListing[]> {
  const list: ThreadListing[] = [];
  for (const kind of KINDS) {
    const channel = project.channels[kind];
    if (!channel) continue;
    const active = await channel.threads.fetchActive().catch(() => null);
    const archived = await channel.threads.fetchArchived({ limit: 20 }).catch(() => null);
    for (const thread of [
      ...(active?.threads.values() ?? []),
      ...(archived?.threads.values() ?? []),
    ]) {
      if (thread.parentId !== channel.id) continue;
      const last = thread.lastMessageId
        ? new Date(Number((BigInt(thread.lastMessageId) >> 22n) + 1420070400000n)).toISOString()
        : undefined;
      list.push({
        id: thread.id,
        name: thread.name,
        ...(last ? { lastActive: last } : {}),
        parent: channel.name,
        messages: thread.messageCount ?? 0,
        archived: thread.archived ?? false,
      });
    }
  }
  return list.slice(0, 50);
}

export async function audit(ctx: HubCtx, text: string): Promise<void> {
  await ctx.journal
    ?.send({ content: `${text}`.slice(0, 1900), allowedMentions: { parse: [] } })
    .catch(() => undefined);
}

/**
 * Agent chatter is visible to people: between departments in the chat, within a department in its
 * thread, so members' working talk doesn't clutter the chat.
 */
export async function mirrorMail(
  ctx: HubCtx,
  project: Project,
  from: AgentEntry,
  names: string[],
  to: string,
  text: string,
): Promise<void> {
  const line = `→ **${to}**: ${text}`;
  const own = grantOf(ctx, project, from.name);
  const work = project.channels.work;
  const team = own ? teamOf(own.grant) : [];
  if (!own || !work || team.length < 2 || !names.every((name) => team.includes(name)))
    return mirror(ctx, from, line);
  const key = `${own.goal.id}/${own.grant.agent}`;
  let threadId = own.grant.threadId;
  try {
    if (!threadId) {
      threadId = await (ctx.deptThreads[key] ??= openDeptThread(ctx, work, own.grant).finally(
        () => {
          delete ctx.deptThreads[key];
        },
      ));
      saveDeptThread(ctx, own.goal.id, own.grant.agent, threadId);
    }
    await postAs(ctx, from, line.slice(0, 1900), { channel: work, threadId });
  } catch (error) {
    ctx.log('dept_thread_error', { dept: own.grant.agent, error: String(error) });
    // Thread was deleted: the next conversation opens a new one; delivery is unaffected.
    if ([10003, 10008].includes(Number((error as { code?: unknown }).code)))
      saveDeptThread(ctx, own.goal.id, own.grant.agent, undefined);
  }
}

async function openDeptThread(ctx: HubCtx, work: TextChannel, grant: DeptGrant): Promise<string> {
  const head = await work.send({
    content: ctx.t.docs.teamThreadHead(grant.agent, ctx.t.office.people(teamOf(grant).length)),
    allowedMentions: { parse: [] },
  });
  const thread = await head.startThread({
    name: ctx.t.docs.teamThreadName(grant.agent).slice(0, 90),
  });
  return thread.id;
}

/** While we awaited Discord, task spending may have been updated: write into the fresh copy. */
function saveDeptThread(
  ctx: HubCtx,
  goalId: string,
  dept: string,
  threadId: string | undefined,
): void {
  const goal = ctx.store.goals().find((g) => g.id === goalId);
  const grant = goal?.grants.find((g) => g.agent === dept && g.status === 'active');
  if (!goal || !grant) return;
  if (threadId) grant.threadId = threadId;
  else delete grant.threadId;
  ctx.store.putGoal(goal);
}

/** An agent-to-agent message is visible to people: in the sender's last thread or in the project chat. */
export async function mirror(ctx: HubCtx, from: AgentEntry, text: string): Promise<void> {
  const work = ctx.projects.get(from.project)?.channels.work;
  if (!work) return;
  // People get the gist, not a wall of text: the recipient gets the full text.
  const short = text.length > 240 ? `${text.slice(0, 240).trimEnd()}…` : text;
  await postAs(ctx, from, short, { channel: work });
}

/** A thread started from a message has the same id as that message. */
export function threadOfMessage(ctx: HubCtx, messageId: string): string | undefined {
  return isThreadAgent(ctx, messageId) ? messageId : undefined;
}

const LINK = /discord\.com\/channels\/\d+\/(\d+)(?:\/(\d+))?/;
