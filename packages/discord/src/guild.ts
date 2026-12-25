import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { BOT, CHANNEL_KEYS, EVERYONE, type ChannelKey, type ChannelNames } from './template.js';
import type { ChannelPlan, ExistingGuild, OverwritePlan } from './plan.js';

/**
 * Server state in Discord REST API form and pure functions over it:
 * raw state → `ExistingGuild` for `diffPlan`, plan → API overwrites,
 * a member's effective permissions in a channel. Networking is in `apply.ts`, not here.
 */

export interface RawRole {
  id: string;
  name: string;
  /** Permission bit field as a string, as the API returns it. */
  permissions: string;
  position: number;
  managed?: boolean;
  mentionable?: boolean;
  tags?: { bot_id?: string };
}

/** 0: role, 1: member. */
export interface RawOverwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

export interface RawChannel {
  id: string;
  name: string;
  /** 0: text, 2: voice, 4: category; we need no others. */
  type: number;
  parent_id?: string | null;
  position?: number;
  permission_overwrites?: RawOverwrite[];
}

export interface RawGuild {
  guildId: string;
  botUserId: string;
  roles: RawRole[];
  channels: RawChannel[];
}

const CHANNEL_TYPES: Record<number, ChannelPlan['type']> = { 0: 'text', 2: 'voice', 4: 'category' };
const API_CHANNEL_TYPES: Record<ChannelPlan['type'], number> = { text: 0, voice: 2, category: 4 };

export function apiChannelType(type: ChannelPlan['type']): number {
  return API_CHANNEL_TYPES[type];
}

export function permissionNames(bits: bigint): string[] {
  return new PermissionsBitField(bits).toArray().sort();
}

export function permissionBits(names: string[]): bigint {
  return names.reduce((acc, name) => {
    const bit = PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
    if (bit === undefined) throw new Error(`unknown Discord permission: ${name}`);
    return acc | bit;
  }, 0n);
}

/** Overwrite subject name in plan terms: `@everyone`, `@bot`, role name or `member:<id>`. */
function subjectName(overwrite: RawOverwrite, guild: RawGuild, rolesById: Map<string, RawRole>) {
  if (overwrite.type === 0 && overwrite.id === guild.guildId) return EVERYONE;
  if (overwrite.type === 1 && overwrite.id === guild.botUserId) return BOT;
  if (overwrite.type === 0) return rolesById.get(overwrite.id)?.name ?? `role:${overwrite.id}`;
  return `member:${overwrite.id}`;
}

/**
 * Raw server → `ExistingGuild`. `@everyone` and managed roles (bots, integrations) are not in
 * the role list: the plan does not manage them.
 */
export function toExistingGuild(guild: RawGuild): ExistingGuild {
  const rolesById = new Map(guild.roles.map((role) => [role.id, role]));
  const channelsById = new Map(guild.channels.map((channel) => [channel.id, channel]));

  return {
    roles: guild.roles
      .filter((role) => role.id !== guild.guildId && !role.managed)
      .map((role) => ({ name: role.name, permissions: permissionNames(BigInt(role.permissions)) })),
    channels: guild.channels
      .filter((channel) => CHANNEL_TYPES[channel.type] !== undefined)
      .map((channel) => {
        const parent = channel.parent_id ? channelsById.get(channel.parent_id) : undefined;
        const overwrites: OverwritePlan[] = (channel.permission_overwrites ?? []).map((item) => ({
          role: subjectName(item, guild, rolesById),
          allow: permissionNames(BigInt(item.allow)),
          deny: permissionNames(BigInt(item.deny)),
        }));
        const existing: ExistingGuild['channels'][number] = {
          name: channel.name,
          type: CHANNEL_TYPES[channel.type] ?? 'text',
          overwrites,
        };
        if (parent) existing.parentName = parent.name;
        return existing;
      }),
  };
}

/** Product channels as named on the server now: project channels and shared ones. */
export interface LiveChannelNames {
  project: Partial<ChannelNames>;
  server: Partial<ChannelNames>;
}

/**
 * Current server names of product channels, if a channel is named with any known name (`known`:
 * names in all languages). The server language may have changed before the rename landed (Discord
 * limit, restart): a plan with these names updates channels in place instead of duplicating them.
 * Project channels are looked up in the project category, shared ones outside categories.
 */
export function liveChannelNames(
  guild: Pick<RawGuild, 'channels'>,
  projectId: string,
  known: Record<ChannelKey, readonly string[]>,
): LiveChannelNames {
  const category = guild.channels.find((c) => c.type === 4 && c.name === projectId);
  const out: LiveChannelNames = { project: {}, server: {} };
  for (const key of CHANNEL_KEYS) {
    const shared = key === 'journal' || key === 'limits';
    const found = guild.channels.find(
      (c) =>
        c.type === (key === 'voice' ? 2 : 0) &&
        known[key].includes(c.name) &&
        (shared ? !c.parent_id : category !== undefined && c.parent_id === category.id),
    );
    if (found) (shared ? out.server : out.project)[key] = found.name;
  }
  return out;
}

/** Plan overwrites → API format. Unknown role is an error: the plan is applied after roles. */
export function toApiOverwrites(
  overwrites: OverwritePlan[],
  guild: Pick<RawGuild, 'guildId' | 'botUserId' | 'roles'>,
): RawOverwrite[] {
  const roleIds = new Map(guild.roles.map((role) => [role.name, role.id]));
  return overwrites.map((overwrite) => {
    let id: string | undefined;
    let type: 0 | 1 = 0;
    if (overwrite.role === EVERYONE) id = guild.guildId;
    else if (overwrite.role === BOT) {
      id = guild.botUserId;
      type = 1;
    } else id = roleIds.get(overwrite.role);
    if (id === undefined) throw new Error(`plan role not found on the server: ${overwrite.role}`);
    return {
      id,
      type,
      allow: permissionBits(overwrite.allow).toString(),
      deny: permissionBits(overwrite.deny).toString(),
    };
  });
}

/**
 * A member's effective permissions in a channel, by Discord's algorithm: server permissions of
 * `@everyone` and roles → `@everyone` overwrite → sum of role overwrites (deny, then allow) →
 * member overwrite. `Administrator` grants everything. The server owner is not considered here:
 * we check ordinary members.
 */
export function effectivePermissions(
  guild: RawGuild,
  channel: RawChannel,
  member: { roleIds: string[]; userId?: string },
): bigint {
  const everyone = guild.roles.find((role) => role.id === guild.guildId);
  let base = BigInt(everyone?.permissions ?? '0');
  for (const role of guild.roles) {
    if (member.roleIds.includes(role.id)) base |= BigInt(role.permissions);
  }
  if ((base & PermissionFlagsBits.Administrator) !== 0n) return ~0n;

  const overwrites = channel.permission_overwrites ?? [];
  let perms = base;

  const everyoneOverwrite = overwrites.find((item) => item.type === 0 && item.id === guild.guildId);
  if (everyoneOverwrite) {
    perms &= ~BigInt(everyoneOverwrite.deny);
    perms |= BigInt(everyoneOverwrite.allow);
  }

  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const item of overwrites) {
    if (item.type === 0 && member.roleIds.includes(item.id)) {
      roleAllow |= BigInt(item.allow);
      roleDeny |= BigInt(item.deny);
    }
  }
  perms &= ~roleDeny;
  perms |= roleAllow;

  const memberOverwrite = overwrites.find(
    (item) => item.type === 1 && member.userId !== undefined && item.id === member.userId,
  );
  if (memberOverwrite) {
    perms &= ~BigInt(memberOverwrite.deny);
    perms |= BigInt(memberOverwrite.allow);
  }

  // Without ViewChannel there is nothing in the channel.
  if ((perms & PermissionFlagsBits.ViewChannel) === 0n) return 0n;
  return perms;
}
