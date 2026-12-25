import { PermissionFlagsBits } from 'discord.js';
import {
  BOT,
  channelKey,
  type ChannelAccess,
  type ChannelNames,
  type ChannelTemplate,
  type GuildTemplate,
} from './template.js';

export interface RolePlan {
  name: string;
  permissions: string[];
}

export interface OverwritePlan {
  role: string;
  allow: string[];
  deny: string[];
}

export interface ChannelPlan {
  name: string;
  type: 'category' | 'text' | 'voice';
  parentName?: string;
  overwrites: OverwritePlan[];
}

export interface GuildPlan {
  roles: RolePlan[];
  channels: ChannelPlan[];
}

export interface ExistingGuild {
  roles: Array<{ name: string; permissions?: string[] }>;
  channels: Array<{
    name: string;
    type: string;
    parentName?: string;
    /** If the channel's state is known, overwrites are compared too. */
    overwrites?: OverwritePlan[];
  }>;
}

export interface GuildDiff {
  rolesToCreate: RolePlan[];
  rolesToUpdate: RolePlan[];
  channelsToCreate: ChannelPlan[];
  channelsToUpdate: ChannelPlan[];
  /** Existing items absent from the plan: neither deleted nor renamed. */
  untouchedRoles: string[];
  untouchedChannels: string[];
}

const ACCESS_TO_PERMISSIONS: Array<[keyof ChannelAccess, string]> = [
  ['view', 'ViewChannel'],
  ['history', 'ReadMessageHistory'],
  ['send', 'SendMessages'],
  ['connect', 'Connect'],
  ['speak', 'Speak'],
  ['mentionEveryone', 'MentionEveryone'],
  ['threads', 'SendMessagesInThreads'],
  ['threads', 'CreatePublicThreads'],
];

function overwriteFor(role: string, access: ChannelAccess): OverwritePlan {
  const allow: string[] = [];
  const deny: string[] = [];
  for (const [flag, permission] of ACCESS_TO_PERMISSIONS) {
    const value = access[flag];
    if (value === true) allow.push(permission);
    if (value === false) deny.push(permission);
  }
  return { role, allow, deny };
}

function planChannel(
  channel: ChannelTemplate,
  replace: (value: string) => string,
  names: Partial<ChannelNames> = {},
): ChannelPlan {
  const overwrites = Object.entries(channel.access)
    .map(([role, access]) => overwriteFor(replace(role), access))
    .filter((overwrite) => overwrite.allow.length > 0 || overwrite.deny.length > 0)
    .sort((a, b) => a.role.localeCompare(b.role));

  const plan: ChannelPlan = {
    name: (channel.key ? names[channel.key] : undefined) ?? replace(channel.name),
    type: channel.type,
    overwrites,
  };
  if (channel.parentName !== undefined) plan.parentName = replace(channel.parentName);
  return plan;
}

/**
 * A plan project; `names`: its channel names if not per template (server still on old language).
 */
export interface PlanProject {
  id: string;
  names?: Partial<ChannelNames>;
}

/**
 * Server plan: roles and channels of every project (`{proj}` → id) plus the shared server roles
 * and channels exactly once. Channel names that differ on the server already (a language change
 * is under way) are passed in `names` so the plan makes no duplicates. Shared channels do not
 * depend on the project set, so adding a project does not rewrite their permissions (idempotent).
 */
export function planGuild(
  template: GuildTemplate,
  projects: PlanProject | PlanProject[],
  serverNames: Partial<ChannelNames> = {},
): GuildPlan {
  const list = Array.isArray(projects) ? projects : [projects];
  const same = (value: string): string => value;

  const roles: RolePlan[] = [
    ...template.serverRoles.map((role) => ({
      name: role.name,
      permissions: [...role.permissions],
    })),
    ...list.flatMap((project) =>
      template.projectRoles.map((role) => ({
        name: role.name.replaceAll('{proj}', project.id),
        permissions: [...role.permissions],
      })),
    ),
  ];

  const channels: ChannelPlan[] = [
    ...list.flatMap((project) =>
      template.projectChannels.map((channel) =>
        planChannel(channel, (value) => value.replaceAll('{proj}', project.id), project.names),
      ),
    ),
    ...template.serverChannels.map((channel) => planChannel(channel, same, serverNames)),
  ];

  return { roles, channels: withBotAccess(channels) };
}

/**
 * Discord does not let overwrites set permissions the bot lacks in that channel, and when
 * creating a channel in a category, in the category itself. So the `@bot` allow is widened to
 * every permission the channel (for a category, also its children) allows or denies.
 * Found the hard way: without this `POST /channels` → 50013.
 */
function withBotAccess(channels: ChannelPlan[]): ChannelPlan[] {
  const namesIn = (channel: ChannelPlan) =>
    channel.overwrites.flatMap((overwrite) => [...overwrite.allow, ...overwrite.deny]);

  return channels.map((channel) => {
    const bot = channel.overwrites.find((overwrite) => overwrite.role === BOT);
    if (!bot) return channel;
    const children =
      channel.type === 'category'
        ? channels.filter((candidate) => candidate.parentName === channel.name)
        : [];
    const allow = [...new Set([...namesIn(channel), ...children.flatMap(namesIn)])].sort();
    return {
      ...channel,
      overwrites: channel.overwrites.map((overwrite) =>
        overwrite === bot ? { ...overwrite, allow, deny: [] } : overwrite,
      ),
    };
  });
}

/** All template overwrites, without project substitution. */
function templateOverwrites(template: GuildTemplate): OverwritePlan[] {
  return [...template.projectChannels, ...template.serverChannels].flatMap((channel) =>
    Object.entries(channel.access).map(([role, access]) => overwriteFor(role, access)),
  );
}

/**
 * Minimal bot permissions to apply the plan. Without `ADMINISTRATOR` Discord does not allow
 * setting in overwrites permissions the bot itself lacks, so every permission found in the
 * template's allow/deny is added to the base set.
 * `ADMINISTRATOR` is never requested: a test checks it.
 */
export function requiredBotPermissions(template: GuildTemplate): bigint {
  const bits = new Set<bigint>([
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.ManageMessages,
    PermissionFlagsBits.ManageWebhooks,
  ]);

  for (const overwrite of templateOverwrites(template)) {
    for (const name of [...overwrite.allow, ...overwrite.deny]) {
      const bit = PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
      if (bit === undefined) throw new Error(`unknown Discord permission: ${name}`);
      bits.add(bit);
    }
  }

  return [...bits].reduce((acc, value) => acc | value, 0n);
}

/** Permissions the plan uses in overwrites: a list of names for checks and UI. */
export function plannedPermissions(plan: GuildPlan): string[] {
  const names = new Set<string>();
  for (const channel of plan.channels) {
    for (const overwrite of channel.overwrites) {
      for (const permission of [...overwrite.allow, ...overwrite.deny]) names.add(permission);
    }
  }
  return [...names].sort();
}

function normalizeOverwrites(overwrites: OverwritePlan[]): string {
  return JSON.stringify(
    overwrites
      .map((overwrite) => ({
        role: overwrite.role,
        allow: [...overwrite.allow].sort(),
        deny: [...overwrite.deny].sort(),
      }))
      .sort((a, b) => a.role.localeCompare(b.role)),
  );
}

function sameOverwrites(a: OverwritePlan[], b: OverwritePlan[]): boolean {
  return normalizeOverwrites(a) === normalizeOverwrites(b);
}

/**
 * Compares desired with existing: no duplicates are created, foreign items are not deleted,
 * differences only mean create/update.
 */
export function diffPlan(desired: GuildPlan, existing: ExistingGuild): GuildDiff {
  const existingRoles = new Map(existing.roles.map((role) => [role.name, role]));
  const existingChannels = new Map(
    existing.channels.map((channel) => [channelKey(channel), channel]),
  );

  const rolesToCreate: RolePlan[] = [];
  const rolesToUpdate: RolePlan[] = [];
  for (const role of desired.roles) {
    const current = existingRoles.get(role.name);
    if (!current) {
      rolesToCreate.push(role);
      continue;
    }
    if (
      current.permissions === undefined ||
      [...current.permissions].sort().join('\u0000') !== [...role.permissions].sort().join('\u0000')
    ) {
      rolesToUpdate.push(role);
    }
  }

  const channelsToCreate: ChannelPlan[] = [];
  const channelsToUpdate: ChannelPlan[] = [];
  for (const channel of desired.channels) {
    const current = existingChannels.get(channelKey(channel));
    if (!current) {
      channelsToCreate.push(channel);
      continue;
    }
    if (current.type !== channel.type || current.parentName !== channel.parentName) {
      channelsToUpdate.push(channel);
      continue;
    }
    if (current.overwrites === undefined) {
      // Permission state unknown: update, so the channel is not left with foreign permissions.
      channelsToUpdate.push(channel);
      continue;
    }
    if (!sameOverwrites(channel.overwrites, current.overwrites)) channelsToUpdate.push(channel);
  }

  const desiredRoleNames = new Set(desired.roles.map((role) => role.name));
  const desiredChannelNames = new Set(desired.channels.map((channel) => channelKey(channel)));

  return {
    rolesToCreate,
    rolesToUpdate,
    channelsToCreate,
    channelsToUpdate,
    untouchedRoles: existing.roles
      .map((role) => role.name)
      .filter((name) => !desiredRoleNames.has(name)),
    untouchedChannels: existing.channels
      .map((channel) => channelKey(channel))
      .filter((name) => !desiredChannelNames.has(name)),
  };
}
