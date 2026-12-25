import { PermissionFlagsBits } from 'discord.js';
import { BOT, EVERYONE, channelKey, type ChannelNames } from './template.js';
import { effectivePermissions, type RawGuild } from './guild.js';

/**
 * Permission matrix expectations for one project: who can do what in which channel.
 * A template-independent record of the requirements: the applied server is checked against it.
 */
export interface MatrixExpectation {
  channel: string;
  /** Server/project role, `@everyone` (member without roles) or `@bot`. */
  subject: string;
  permission: keyof typeof PermissionFlagsBits;
  expected: boolean;
}

export function expectedMatrix(projectId: string, names: ChannelNames): MatrixExpectation[] {
  const p = (suffix: string) => `${projectId}-${suffix}`;
  const c = (name: string) => `${projectId}/${name}`;
  const out: MatrixExpectation[] = [];
  const add = (
    channel: string,
    subject: string,
    permission: MatrixExpectation['permission'],
    expected: boolean,
  ) => out.push({ channel, subject, permission, expected });

  const work = c(names.work);
  const decisions = c(names.decisions);
  const docs = c(names.docs);
  const office = c(names.office);
  const voice = c(names.voice);
  const journal = names.journal;
  const textChannels = [work, decisions, docs, office];
  const readers = [p('reader')];
  const everyChannel = [...textChannels, voice, journal];

  for (const channel of everyChannel) {
    add(channel, EVERYONE, 'ViewChannel', false);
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
    add(channel, BOT, 'SendMessages', true);
    add(channel, BOT, 'SendMessagesInThreads', true);
  }
  for (const channel of [work, decisions, docs]) {
    add(channel, p('operator-text'), 'SendMessages', true);
    add(channel, p('operator-text'), 'SendMessagesInThreads', true);
  }
  add(office, p('operator-text'), 'ViewChannel', true);
  add(office, p('operator-text'), 'SendMessages', false);

  add(voice, p('reader'), 'Connect', true);
  add(voice, p('reader'), 'Speak', false);
  add(voice, p('operator-text'), 'Connect', true);
  add(voice, p('operator-text'), 'Speak', true);
  add(voice, BOT, 'Connect', true);
  add(voice, BOT, 'Speak', true);

  add(journal, 'hive-owner', 'ViewChannel', true);
  add(journal, 'hive-owner', 'SendMessages', false);
  add(journal, p('reader'), 'ViewChannel', false);
  add(journal, p('operator-text'), 'ViewChannel', false);

  const limits = names.limits;
  add(limits, EVERYONE, 'ViewChannel', false);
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
  /** The channel or role is missing on the server. */
  missing?: 'channel' | 'role';
}

/**
 * Computes effective permissions on the real server and compares them with expectations.
 * `@everyone` is a member without roles; a role is a member with exactly that role;
 * `@bot` is the bot member with its managed role and member overwrite.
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
