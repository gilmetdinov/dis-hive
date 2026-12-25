/** Who may do what: project operator, server owner, which project and channel we are in. */
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  GuildMember,
  Message,
} from 'discord.js';
import { type ChannelKind, KINDS, type Project } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export async function isOperator(
  ctx: HubCtx,
  member: GuildMember | null,
  project: string,
): Promise<boolean> {
  if (!member || !ctx.guild) return false;
  if (member.id === ctx.guild.ownerId) return true;
  const names = OPERATOR_ROLES(project);
  return member.roles.cache.some((role) => names.includes(role.name));
}

export function isAdmin(ctx: HubCtx, member: GuildMember | null): boolean {
  if (!member || !ctx.guild) return false;
  return (
    member.id === ctx.guild.ownerId || member.roles.cache.some((role) => role.name === 'hive-owner')
  );
}

/** Project and channel kind by channel or thread id (a thread goes by its parent). */
export function locate(
  ctx: HubCtx,
  channelId: string | null,
  parentId?: string | null,
): { project: Project; kind: ChannelKind } | undefined {
  const id = parentId ?? channelId;
  for (const project of ctx.projects.values()) {
    for (const kind of KINDS) if (project.channels[kind]?.id === id) return { project, kind };
  }
  return undefined;
}

export function locateMessage(ctx: HubCtx, message: Message) {
  const channel = message.channel;
  return channel.isThread() ? locate(ctx, channel.id, channel.parentId) : locate(ctx, channel.id);
}

export function commandProject(
  ctx: HubCtx,
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Project | undefined {
  const channel = interaction.channel;
  if (!channel) return undefined;
  const located = channel.isThread()
    ? locate(ctx, channel.id, channel.parentId)?.project
    : locate(ctx, channel.id)?.project;
  return located ?? [...ctx.projects.values()].find((p) => p.office?.id === channel.id);
}

const OPERATOR_ROLES = (project: string) => ['hive-owner', `${project}-operator-text`];
