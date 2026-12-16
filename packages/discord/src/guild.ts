import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { BOT, CHANNEL_KEYS, EVERYONE, type ChannelKey, type ChannelNames } from './template.js';
import type { ChannelPlan, ExistingGuild, OverwritePlan } from './plan.js';

/**
 * Состояние сервера в форме REST API Discord и чистые функции над ним (spec 8.5):
 * сырое состояние → `ExistingGuild` для `diffPlan`, план → overwrites API,
 * эффективные права участника в канале. Сеть — в `apply.ts`, здесь её нет.
 */

export interface RawRole {
  id: string;
  name: string;
  /** Битовое поле прав строкой, как его отдаёт API. */
  permissions: string;
  position: number;
  managed?: boolean;
  mentionable?: boolean;
  tags?: { bot_id?: string };
}

/** 0 — роль, 1 — участник. */
export interface RawOverwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

export interface RawChannel {
  id: string;
  name: string;
  /** 0 — текст, 2 — голос, 4 — категория; остальные нам не нужны. */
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

/** Имя subject'а overwrite в терминах плана: `@everyone`, `@bot`, имя роли или `member:<id>`. */
function subjectName(overwrite: RawOverwrite, guild: RawGuild, rolesById: Map<string, RawRole>) {
  if (overwrite.type === 0 && overwrite.id === guild.guildId) return EVERYONE;
  if (overwrite.type === 1 && overwrite.id === guild.botUserId) return BOT;
  if (overwrite.type === 0) return rolesById.get(overwrite.id)?.name ?? `role:${overwrite.id}`;
  return `member:${overwrite.id}`;
}

/**
 * Сырой сервер → `ExistingGuild`. `@everyone` и управляемые роли (боты,
 * интеграции) в список ролей не попадают: план ими не управляет.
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

/** Каналы продукта, как они называются на сервере сейчас: каналы проекта и общие. */
export interface LiveChannelNames {
  project: Partial<ChannelNames>;
  server: Partial<ChannelNames>;
}

/**
 * Имена каналов продукта на сервере сейчас, если канал назван любым из известных имён (`known`:
 * имена на всех языках). Язык сервера могли сменить, а переименование ещё не дошло (лимит
 * Discord, перезапуск): план с этими именами обновит каналы на месте, а не заведёт дубли.
 * Каналы проекта ищутся в его категории, общие — вне категорий.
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

/** Overwrites плана → формат API. Неизвестная роль — ошибка: план применяется после ролей. */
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
 * Эффективные права участника в канале по алгоритму Discord: права `@everyone` и
 * ролей на сервере → overwrite `@everyone` → сумма overwrites ролей (deny, потом
 * allow) → overwrite участника. `Administrator` даёт всё. Владелец сервера здесь
 * не учитывается — проверяем обычных участников.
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

  // Без ViewChannel в канале нет ничего.
  if ((perms & PermissionFlagsBits.ViewChannel) === 0n) return 0n;
  return perms;
}
