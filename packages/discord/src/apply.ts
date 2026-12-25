import { Routes, type REST } from 'discord.js';
import { diffPlan, type ChannelPlan, type GuildDiff, type GuildPlan } from './plan.js';
import {
  apiChannelType,
  permissionBits,
  toApiOverwrites,
  toExistingGuild,
  type RawChannel,
  type RawGuild,
  type RawRole,
} from './guild.js';

/**
 * Applies the plan to the server via REST. Idempotent: only what is missing is created, only
 * differences are updated; foreign items are not deleted.
 * Updating a channel replaces its overwrites entirely: manual permission edits on product
 * channels are overwritten (that is what "bring to the template" means).
 */

export async function fetchGuild(
  rest: REST,
  guildId: string,
  botUserId: string,
): Promise<RawGuild> {
  const [roles, channels] = await Promise.all([
    rest.get(Routes.guildRoles(guildId)) as Promise<RawRole[]>,
    rest.get(Routes.guildChannels(guildId)) as Promise<RawChannel[]>,
  ]);
  return { guildId, botUserId, roles, channels };
}

export interface ApplyResult {
  diff: GuildDiff;
  actions: string[];
  guild: RawGuild;
}

export async function applyGuildPlan(
  rest: REST,
  options: { guildId: string; botUserId: string; plan: GuildPlan; dryRun?: boolean },
): Promise<ApplyResult> {
  const { guildId, botUserId, plan } = options;
  let guild = await fetchGuild(rest, guildId, botUserId);
  const diff = diffPlan(plan, toExistingGuild(guild));
  const actions: string[] = [];

  if (options.dryRun) {
    for (const role of diff.rolesToCreate) actions.push(`create role ${role.name}`);
    for (const role of diff.rolesToUpdate) actions.push(`update role ${role.name}`);
    for (const channel of diff.channelsToCreate)
      actions.push(`create ${channel.type} ${channel.name}`);
    for (const channel of diff.channelsToUpdate)
      actions.push(`update ${channel.type} ${channel.name}`);
    return { diff, actions, guild };
  }

  for (const role of diff.rolesToCreate) {
    await rest.post(Routes.guildRoles(guildId), {
      body: { name: role.name, permissions: permissionBits(role.permissions).toString() },
      reason: 'dis-hive: server template',
    });
    actions.push(`create role ${role.name}`);
  }
  for (const role of diff.rolesToUpdate) {
    const current = guild.roles.find((candidate) => candidate.name === role.name);
    if (!current) continue;
    await rest.patch(Routes.guildRole(guildId, current.id), {
      body: { permissions: permissionBits(role.permissions).toString() },
      reason: 'dis-hive: server template',
    });
    actions.push(`update role ${role.name}`);
  }

  guild = await fetchGuild(rest, guildId, botUserId);

  const parentId = (channel: ChannelPlan): string | null => {
    if (channel.parentName === undefined) return null;
    const parent = guild.channels.find(
      (candidate) => candidate.type === 4 && candidate.name === channel.parentName,
    );
    if (!parent) throw new Error(`category not found: ${channel.parentName}`);
    return parent.id;
  };

  const create = async (channel: ChannelPlan) => {
    const created = (await rest.post(Routes.guildChannels(guildId), {
      body: {
        name: channel.name,
        type: apiChannelType(channel.type),
        parent_id: parentId(channel),
        permission_overwrites: toApiOverwrites(channel.overwrites, guild),
      },
      reason: 'dis-hive: server template',
    })) as RawChannel;
    guild.channels.push(created);
    actions.push(`create ${channel.type} ${channel.name}`);
  };

  const update = async (channel: ChannelPlan) => {
    const wantParent = channel.parentName === undefined ? null : parentId(channel);
    const current = guild.channels.find(
      (candidate) =>
        candidate.name === channel.name &&
        candidate.type === apiChannelType(channel.type) &&
        (candidate.parent_id ?? null) === wantParent,
    );
    if (!current) return;
    await rest.patch(Routes.channel(current.id), {
      body: {
        parent_id: parentId(channel),
        permission_overwrites: toApiOverwrites(channel.overwrites, guild),
      },
      reason: 'dis-hive: server template',
    });
    actions.push(`update ${channel.type} ${channel.name}`);
  };

  // Categories go first, all of them: the bot creates a child channel with the permissions it has
  // in the category, so its overwrites must be current before children are created.
  const isCategory = (channel: ChannelPlan) => channel.type === 'category';
  for (const channel of diff.channelsToCreate.filter(isCategory)) await create(channel);
  for (const channel of diff.channelsToUpdate.filter(isCategory)) await update(channel);
  for (const channel of diff.channelsToCreate.filter((c) => !isCategory(c))) await create(channel);
  for (const channel of diff.channelsToUpdate.filter((c) => !isCategory(c))) await update(channel);

  return { diff, actions, guild: await fetchGuild(rest, guildId, botUserId) };
}

/**
 * Department role: mentionable, with no server permissions.
 * `mentionable` lets operator-text call it without `MentionEveryone`.
 */
export async function ensureMentionableRole(
  rest: REST,
  guildId: string,
  name: string,
): Promise<{ id: string; created: boolean }> {
  const roles = (await rest.get(Routes.guildRoles(guildId))) as RawRole[];
  const existing = roles.find((role) => role.name === name);
  if (existing) {
    if (!existing.mentionable) {
      await rest.patch(Routes.guildRole(guildId, existing.id), { body: { mentionable: true } });
    }
    return { id: existing.id, created: false };
  }
  const created = (await rest.post(Routes.guildRoles(guildId), {
    body: { name, permissions: '0', mentionable: true },
    reason: 'dis-hive: department role',
  })) as RawRole;
  return { id: created.id, created: true };
}
