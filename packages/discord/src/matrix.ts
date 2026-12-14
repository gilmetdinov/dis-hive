import { PermissionFlagsBits } from 'discord.js';
import { BOT, EVERYONE } from './template.js';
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
  const out: MatrixExpectation[] = [];
  const add = (
    channel: string,
    subject: string,
    permission: MatrixExpectation['permission'],
    expected: boolean,
  ) => out.push({ channel, subject, permission, expected });

  const textChannels = [p('work'), p('decisions'), p('artifacts')];
  const readers = [p('reader'), p('listener'), p('speaker'), p('approver')];
  const everyChannel = [...textChannels, p('voice'), 'control', 'audit', 'usage'];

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
    add(channel, p('operator-text'), 'SendMessages', true);
    add(channel, p('operator-text'), 'SendMessagesInThreads', true);
    add(channel, p('operator-text'), 'MentionEveryone', false);
    add(channel, p('operator-voice'), 'ViewChannel', false);
    add(channel, BOT, 'SendMessages', true);
    add(channel, BOT, 'SendMessagesInThreads', true);
  }

  const voice = p('voice');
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

  add('control', 'hive-owner', 'ViewChannel', true);
  add('control', 'hive-control', 'ViewChannel', true);
  add('control', 'hive-control', 'SendMessages', false);
  add('control', p('approver'), 'ViewChannel', false);
  add('audit', 'hive-owner', 'ViewChannel', true);
  add('audit', 'hive-control', 'ViewChannel', false);
  add('audit', p('approver'), 'ViewChannel', false);
  add('usage', 'hive-usage', 'ViewChannel', true);
  add('usage', 'hive-usage', 'SendMessages', false);
  add('usage', 'hive-owner', 'ViewChannel', false);
  add('usage', p('operator-text'), 'ViewChannel', false);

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
    const channel = guild.channels.find((candidate) => candidate.name === item.channel);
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
