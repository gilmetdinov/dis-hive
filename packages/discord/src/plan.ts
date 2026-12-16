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
    /** Если состояние канала известно, сравнение идёт и по overwrites. */
    overwrites?: OverwritePlan[];
  }>;
}

export interface GuildDiff {
  rolesToCreate: RolePlan[];
  rolesToUpdate: RolePlan[];
  channelsToCreate: ChannelPlan[];
  channelsToUpdate: ChannelPlan[];
  /** Существующее, чего нет в плане: не удаляем и не переименовываем. */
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

/** Проект плана; `names` — имена его каналов, если они не по шаблону (сервер ещё на прежнем языке). */
export interface PlanProject {
  id: string;
  names?: Partial<ChannelNames>;
}

/**
 * План сервера: роли и каналы каждого проекта (`{proj}` → id) плюс общие роли и
 * каналы сервера ровно один раз. Имена каналов, которые на сервере уже называются иначе
 * (идёт смена языка), передаются в `names`, чтобы план не завёл дубли. Общие каналы не зависят от состава проектов,
 * поэтому добавление проекта не переписывает их права (spec 8.5, идемпотентность).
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
 * Discord не даёт выставлять в overwrites права, которых у бота нет в этом канале,
 * а при создании канала в категории — в самой категории. Поэтому allow у `@bot`
 * расширяется до всех прав, которые канал (для категории — и её дочерние каналы)
 * разрешает или запрещает. Найдено в спайке 2: без этого `POST /channels` → 50013.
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

/** Все overwrites шаблона, без подстановки проекта. */
function templateOverwrites(template: GuildTemplate): OverwritePlan[] {
  return [...template.projectChannels, ...template.serverChannels].flatMap((channel) =>
    Object.entries(channel.access).map(([role, access]) => overwriteFor(role, access)),
  );
}

/**
 * Минимальные права бота для применения плана (spec 8.5). Discord не даёт без
 * `ADMINISTRATOR` выставлять в overwrites права, которых нет у самого бота, поэтому
 * к базовому набору добавляется каждое право, встречающееся в allow/deny шаблона.
 * `ADMINISTRATOR` не запрашивается никогда: проверяется тестом.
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

/** Права, которые план использует в overwrites: список имён для проверок и UI. */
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
 * Сравнение желаемого с существующим (spec 8.5): дубликаты не создаются,
 * чужое не удаляется, отличия — только создание/обновление.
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
      // Состояние прав неизвестно — обновляем, чтобы не оставить канал с чужими правами.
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
