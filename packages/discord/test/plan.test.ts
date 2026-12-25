import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  diffPlan,
  guildTemplate,
  planGuild,
  plannedPermissions,
  requiredBotPermissions,
  type GuildPlan,
  type OverwritePlan,
} from '../src/index';

import { EN, RU } from './names';

const project = { id: 'proj-x' };
const defaultGuildTemplate = guildTemplate(RU);
const plan = planGuild(defaultGuildTemplate, project);

const channel = (value: GuildPlan, name: string) =>
  value.channels.find((candidate) => candidate.name === name);
const overwrite = (value: GuildPlan, name: string, role: string): OverwritePlan | undefined =>
  channel(value, name)?.overwrites.find((candidate) => candidate.role === role);

/**
 * A role's effective right in a channel, counting `@everyone` (simplified Discord model:
 * `@everyone` has Send/Speak/Connect/View/MentionEveryone on the server by default).
 */
function effective(value: GuildPlan, name: string, role: string, permission: string): boolean {
  const own = overwrite(value, name, role);
  if (own?.allow.includes(permission)) return true;
  if (own?.deny.includes(permission)) return false;
  return !overwrite(value, name, '@everyone')?.deny.includes(permission);
}

/** Existing server = applied plan: a rerun changes nothing. */
function asExisting(value: GuildPlan) {
  return {
    roles: value.roles.map((role) => ({ name: role.name, permissions: role.permissions })),
    channels: value.channels.map((channel) => ({
      name: channel.name,
      type: channel.type,
      parentName: channel.parentName,
      overwrites: channel.overwrites,
    })),
  };
}

describe('planGuild', () => {
  it('creates the category, project channels and shared channels', () => {
    expect(plan.channels.map((channel) => channel.name)).toEqual([
      'proj-x',
      'чат',
      'офис',
      'решения',
      'документы',
      'голос',
      'журнал',
      'лимиты',
    ]);
    expect(plan.channels[5]?.type).toBe('voice');
    expect(plan.channels[1]?.parentName).toBe('proj-x');
  });

  it('in English: the same channels with English names', () => {
    const english = planGuild(guildTemplate(EN), project);
    expect(english.channels.map((item) => item.name)).toEqual([
      'proj-x',
      'chat',
      'office',
      'decisions',
      'docs',
      'voice',
      'hive-log',
      'hive-limits',
    ]);
    expect(english.channels.map((item) => item.overwrites)).toEqual(
      plan.channels.map((item) => item.overwrites),
    );
  });

  it('language change: channels still under old names are not duplicated', () => {
    // Server in Russian, template already English, but project and shared names passed as is.
    const mid = planGuild(guildTemplate(EN), { id: 'proj-x', names: RU }, RU);
    expect(mid.channels.map((item) => item.name)).toEqual(plan.channels.map((item) => item.name));
    const diff = diffPlan(mid, asExisting(plan));
    expect(diff.channelsToCreate).toEqual([]);
    expect(diff.channelsToUpdate).toEqual([]);
  });

  it('language change halfway: some channels renamed, no duplicates', () => {
    const half = { work: 'chat', office: 'office' };
    const mid = planGuild(guildTemplate(EN), { id: 'proj-x', names: { ...RU, ...half } }, RU);
    const names = mid.channels.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('chat');
    expect(names).toContain('решения');
  });

  it('creates only live roles: server and P-reader / P-operator-text', () => {
    expect(plan.roles.map((role) => role.name)).toEqual([
      'hive-owner',
      'hive-member',
      'proj-x-reader',
      'proj-x-operator-text',
    ]);
  });

  it('matches the snapshot', () => {
    expect(plan).toMatchSnapshot();
  });

  it('@everyone does not see the project category and cannot connect to voice', () => {
    const category = plan.channels.find((channel) => channel.name === 'proj-x');
    const voice = plan.channels.find((channel) => channel.name === 'голос');
    expect(
      category?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny,
    ).toContain('ViewChannel');
    expect(voice?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny).toContain(
      'Connect',
    );
  });

  it('reader sees the decision channels but cannot write in them', () => {
    const decisions = plan.channels.find((channel) => channel.name === 'решения');
    const reader = decisions?.overwrites.find((overwrite) => overwrite.role === 'proj-x-reader');
    expect(reader?.allow).toEqual(['ViewChannel', 'ReadMessageHistory']);
    expect(reader?.deny).toEqual([]);
  });

  it('operator-text writes but gets no @everyone/@here', () => {
    expect(effective(plan, 'чат', 'proj-x-operator-text', 'SendMessages')).toBe(true);
    expect(effective(plan, 'чат', 'proj-x-operator-text', 'MentionEveryone')).toBe(false);
  });

  it("office is the bot's board: operators see it but do not write", () => {
    expect(effective(plan, 'офис', 'proj-x-operator-text', 'ViewChannel')).toBe(true);
    expect(effective(plan, 'офис', 'proj-x-operator-text', 'SendMessages')).toBe(false);
  });

  it('matrix with @everyone rights: reader watches and listens, operator writes and speaks', () => {
    for (const name of ['чат', 'решения', 'офис']) {
      expect(effective(plan, name, 'proj-x-reader', 'ViewChannel')).toBe(true);
      expect(effective(plan, name, 'proj-x-reader', 'SendMessages')).toBe(false);
    }
    expect(effective(plan, 'голос', 'proj-x-reader', 'Connect')).toBe(true);
    expect(effective(plan, 'голос', 'proj-x-reader', 'Speak')).toBe(false);
    expect(effective(plan, 'голос', 'proj-x-operator-text', 'Speak')).toBe(true);
    expect(effective(plan, 'голос', 'кто-то', 'Speak')).toBe(false);
  });

  it('the bot keeps access to all closed channels it creates', () => {
    for (const item of plan.channels) {
      if (!overwrite(plan, item.name, '@everyone')?.deny.includes('ViewChannel')) continue;
      expect(overwrite(plan, item.name, '@bot')?.allow).toContain('ViewChannel');
    }
  });

  it('the bot can set every permission of a channel and category children (50013)', () => {
    for (const item of plan.channels) {
      const children = plan.channels.filter((candidate) => candidate.parentName === item.name);
      const needed = [item, ...children].flatMap((candidate) =>
        candidate.overwrites.flatMap((entry) => [...entry.allow, ...entry.deny]),
      );
      const botAllow = overwrite(plan, item.name, '@bot')?.allow ?? [];
      for (const name of needed) expect(botAllow, `${item.name}: ${name}`).toContain(name);
    }
  });

  it('journal does not depend on projects: server roles only', () => {
    for (const name of ['журнал', 'лимиты']) {
      const roles = channel(plan, name)?.overwrites.map((item) => item.role) ?? [];
      expect(roles.every((role) => role.startsWith('@') || role.startsWith('hive-'))).toBe(true);
    }
    expect(channel(plan, 'журнал')?.overwrites.map((item) => item.role)).toEqual([
      '@bot',
      '@everyone',
      'hive-owner',
    ]);
    expect(
      channel(plan, 'лимиты')
        ?.overwrites.map((item) => item.role)
        .sort(),
    ).toEqual(['@bot', '@everyone', 'hive-member', 'hive-owner']);
  });
});

describe('requiredBotPermissions', () => {
  const bits = requiredBotPermissions(defaultGuildTemplate);

  it('does not require ADMINISTRATOR', () => {
    expect(bits & PermissionFlagsBits.Administrator).toBe(0n);
  });

  it('requires managing roles, channels and webhooks', () => {
    expect(bits & PermissionFlagsBits.ManageRoles).not.toBe(0n);
    expect(bits & PermissionFlagsBits.ManageChannels).not.toBe(0n);
    expect(bits & PermissionFlagsBits.ManageWebhooks).not.toBe(0n);
  });

  it('requires voice permissions only if there is a voice channel', () => {
    expect(bits & PermissionFlagsBits.Connect).not.toBe(0n);
    const withoutVoice = requiredBotPermissions({
      ...defaultGuildTemplate,
      projectChannels: defaultGuildTemplate.projectChannels.filter((item) => item.type !== 'voice'),
    });
    expect(withoutVoice & PermissionFlagsBits.Connect).toBe(0n);
  });

  it('covers every permission the plan sets in overwrites', () => {
    for (const name of plannedPermissions(plan)) {
      const bit = PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
      expect(bits & bit, name).not.toBe(0n);
    }
  });

  it('uses only permissions from the plan', () => {
    expect(plannedPermissions(plan)).toEqual(
      expect.arrayContaining(['ViewChannel', 'SendMessages', 'Connect', 'Speak']),
    );
  });
});

describe('diffPlan (idempotency)', () => {
  it("a second project does not rewrite shared channels and the first's permissions", () => {
    const both = planGuild(defaultGuildTemplate, [project, { id: 'proj-y' }]);
    expect(both.channels.filter((item) => item.name === 'журнал')).toHaveLength(1);
    expect(both.channels.filter((item) => item.name === 'чат')).toHaveLength(2);
    const diff = diffPlan(both, asExisting(plan));
    expect(diff.channelsToUpdate).toEqual([]);
    expect(diff.rolesToUpdate).toEqual([]);
    expect(
      diff.channelsToCreate.every((item) => item.name === 'proj-y' || item.parentName === 'proj-y'),
    ).toBe(true);
    expect(diff.rolesToCreate.every((item) => item.name.startsWith('proj-y-'))).toBe(true);
  });

  it('creates and updates nothing on an applied plan', () => {
    const diff = diffPlan(plan, asExisting(plan));
    expect(diff).toEqual({
      rolesToCreate: [],
      rolesToUpdate: [],
      channelsToCreate: [],
      channelsToUpdate: [],
      untouchedRoles: [],
      untouchedChannels: [],
    });
  });

  it('creates everything on an empty server', () => {
    const diff = diffPlan(plan, { roles: [], channels: [] });
    expect(diff.rolesToCreate).toHaveLength(plan.roles.length);
    expect(diff.channelsToCreate).toHaveLength(plan.channels.length);
  });

  it('does not touch foreign roles and channels', () => {
    const diff = diffPlan(plan, {
      roles: [{ name: 'admin' }],
      channels: [{ name: 'general', type: 'text' }],
    });
    expect(diff.untouchedRoles).toEqual(['admin']);
    expect(diff.untouchedChannels).toEqual(['general']);
    expect(diff.rolesToCreate.map((role) => role.name)).not.toContain('admin');
  });

  it('updates a channel if permissions changed', () => {
    const existing = asExisting(plan);
    const work = existing.channels.find((channel) => channel.name === 'чат');
    if (work?.overwrites) {
      work.overwrites = work.overwrites.map((overwrite) =>
        overwrite.role === 'proj-x-reader' ? { ...overwrite, allow: [] } : overwrite,
      );
    }
    const diff = diffPlan(plan, existing);
    expect(diff.channelsToUpdate.map((channel) => channel.name)).toEqual(['чат']);
  });

  it('does not rename what exists, updates by name', () => {
    const existing = asExisting(plan);
    existing.channels = existing.channels.filter((channel) => channel.name !== 'журнал');
    const diff = diffPlan(plan, existing);
    expect(diff.channelsToCreate.map((channel) => channel.name)).toEqual(['журнал']);
  });
});
