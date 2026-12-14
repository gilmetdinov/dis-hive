import { PermissionFlagsBits } from 'discord.js';
import { BOT, CHANNEL_NAMES, EVERYONE, channelKey } from './template.js';
import { effectivePermissions, type RawGuild } from './guild.js';

/**
 * Ожидания матрицы 9.1/10.1 для одного проекта: кто что может в каком канале.
 * Это независимая от шаблона запись требований — ею проверяется применённый сервер.
 */
export interface MatrixExpectation {
  channel: string;
  /** Роль сервера/проекта, `@everyone` (участник без ролей) или `@bot`. */
  subject: string;
  permission: keyof typeof PermissionFlagsBits;
  expected: boolean;
}

export function expectedMatrix(projectId: string): MatrixExpectation[] {
  const p = (suffix: string) => `${projectId}-${suffix}`;
  const c = (name: string) => `${projectId}/${name}`;
  const out: MatrixExpectation[] = [];
  const add = (
    channel: string,
    subject: string,
    permission: MatrixExpectation['permission'],
    expected: boolean,
  ) => out.push({ channel, subject, permission, expected });

  const work = c(CHANNEL_NAMES.work);
  const decisions = c(CHANNEL_NAMES.decisions);
  const office = c(CHANNEL_NAMES.office);
  const voice = c(CHANNEL_NAMES.voice);
  const journal = CHANNEL_NAMES.journal;
  const textChannels = [work, decisions, office];
  const readers = [p('reader'), p('listener'), p('speaker'), p('approver')];
  const everyChannel = [...textChannels, voice, journal];

  for (const channel of everyChannel) {
    add(channel, EVERYONE, 'ViewChannel', false);
    add(channel, 'guest', 'ViewChannel', false);
    add(channel, BOT, 'ViewChannel', true);
  }

  for (const channel of textChannels) {
    for (const role of readers) {
      add(channel, role, 'ViewChannel', true);
      add(channel, role, 'ReadMessageHistory', true);
      add(channel, role, 'SendMessages', false);
      add(channel, role, 'SendMessagesInThreads', false);
      add(channel, role, 'MentionEveryone', false);
    }
    add(channel, p('operator-text'), 'MentionEveryone', false);
    add(channel, p('operator-voice'), 'ViewChannel', false);
    add(channel, BOT, 'SendMessages', true);
    add(channel, BOT, 'SendMessagesInThreads', true);
  }
  for (const channel of [work, decisions]) {
    add(channel, p('operator-text'), 'SendMessages', true);
    add(channel, p('operator-text'), 'SendMessagesInThreads', true);
  }
  add(office, p('operator-text'), 'ViewChannel', true);
  add(office, p('operator-text'), 'SendMessages', false);

  add(voice, p('listener'), 'Connect', true);
  add(voice, p('listener'), 'Speak', false);
  add(voice, p('speaker'), 'Connect', true);
  add(voice, p('speaker'), 'Speak', true);
  add(voice, p('operator-voice'), 'Speak', true);
  for (const role of [p('reader'), p('operator-text'), p('approver')]) {
    add(voice, role, 'Connect', false);
  }
  add(voice, BOT, 'Connect', true);
  add(voice, BOT, 'Speak', true);

  add(journal, 'hive-owner', 'ViewChannel', true);
  add(journal, 'hive-owner', 'SendMessages', false);
  add(journal, p('approver'), 'ViewChannel', false);
  add(journal, p('operator-text'), 'ViewChannel', false);

  const limits = CHANNEL_NAMES.limits;
  add(limits, EVERYONE, 'ViewChannel', false);
  add(limits, 'guest', 'ViewChannel', false);
  add(limits, 'hive-owner', 'ViewChannel', true);
  add(limits, 'hive-member', 'ViewChannel', true);
  add(limits, 'hive-member', 'SendMessages', false);
  add(limits, BOT, 'ViewChannel', true);
  add(limits, BOT, 'SendMessages', true);

  return out;
}

export interface MatrixResult extends MatrixExpectation {
  actual: boolean;
  ok: boolean;
  /** Канала или роли нет на сервере. */
  missing?: 'channel' | 'role';
}

/**
 * Считает эффективные права на реальном сервере и сверяет с ожиданиями.
 * `@everyone` — участник без ролей; роль — участник ровно с этой ролью;
 * `@bot` — участник-бот со своей управляемой ролью и member-overwrite.
 */
export function verifyMatrix(guild: RawGuild, expectations: MatrixExpectation[]): MatrixResult[] {
  const roleByName = new Map(guild.roles.map((role) => [role.name, role]));
  const botRole = guild.roles.find((role) => role.tags?.bot_id === guild.botUserId);

  return expectations.map((item) => {
    const byId = new Map(guild.channels.map((candidate) => [candidate.id, candidate]));
    const channel = guild.channels.find((candidate) => {
      const parent = candidate.parent_id ? byId.get(candidate.parent_id) : undefined;
      return channelKey({ name: candidate.name, parentName: parent?.name }) === item.channel;
    });
    if (!channel) return { ...item, actual: false, ok: false, missing: 'channel' as const };

    let member: { roleIds: string[]; userId?: string };
    if (item.subject === EVERYONE) member = { roleIds: [] };
    else if (item.subject === BOT) {
      member = { roleIds: botRole ? [botRole.id] : [], userId: guild.botUserId };
    } else {
      const role = roleByName.get(item.subject);
      if (!role) return { ...item, actual: false, ok: false, missing: 'role' as const };
      member = { roleIds: [role.id] };
    }

    const perms = effectivePermissions(guild, channel, member);
    const actual = (perms & PermissionFlagsBits[item.permission]) !== 0n;
    return { ...item, actual, ok: actual === item.expected };
  });
}
