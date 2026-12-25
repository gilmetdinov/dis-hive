import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  apiChannelType,
  diffPlan,
  effectivePermissions,
  expectedMatrix,
  guildTemplate,
  liveChannelNames,
  planGuild,
  toApiOverwrites,
  toExistingGuild,
  verifyMatrix,
  type ChannelNames,
  type RawChannel,
  type RawGuild,
  type RawRole,
} from '../src/index';

import { EN, RU } from './names';

const GUILD = 'g-1';
const BOT_USER = 'bot-user';
/** Default `@everyone` permissions, taken from a real test server. */
const DEFAULT_EVERYONE = '2248473465835073';

/** A server with the plan "applied": the same as applyGuildPlan would do. */
function simulatedGuild(projects: string[], names: ChannelNames = RU): RawGuild {
  const plan = planGuild(
    guildTemplate(names),
    projects.map((id) => ({ id })),
  );
  const roles: RawRole[] = [
    { id: GUILD, name: '@everyone', permissions: DEFAULT_EVERYONE, position: 0 },
    {
      id: 'role-bot',
      name: 'dis-hive-dev',
      permissions: '310046354448',
      position: 99,
      managed: true,
      tags: { bot_id: BOT_USER },
    },
    ...plan.roles.map((role, index) => ({
      id: `role-${role.name}`,
      name: role.name,
      permissions: '0',
      position: index + 1,
    })),
  ];
  const base = { guildId: GUILD, botUserId: BOT_USER, roles };
  const channels: RawChannel[] = plan.channels.map((channel) => ({
    id: `ch-${channel.name}`,
    name: channel.name,
    type: apiChannelType(channel.type),
    parent_id: channel.parentName ? `ch-${channel.parentName}` : null,
    permission_overwrites: toApiOverwrites(channel.overwrites, base),
  }));
  return { ...base, channels };
}

describe('server ↔ plan', () => {
  it('an applied plan reads back without differences: a rerun does nothing', () => {
    const guild = simulatedGuild(['demo']);
    const diff = diffPlan(planGuild(guildTemplate(RU), { id: 'demo' }), toExistingGuild(guild));
    expect(diff.rolesToCreate).toEqual([]);
    expect(diff.rolesToUpdate).toEqual([]);
    expect(diff.channelsToCreate).toEqual([]);
    expect(diff.channelsToUpdate).toEqual([]);
  });

  it("the bot's managed role and @everyone are not in the plan roles", () => {
    const existing = toExistingGuild(simulatedGuild(['demo']));
    expect(existing.roles.map((role) => role.name)).not.toContain('dis-hive-dev');
    expect(existing.roles.map((role) => role.name)).not.toContain('@everyone');
  });

  it('an unknown role in overwrites is an error, not a silent skip', () => {
    expect(() =>
      toApiOverwrites([{ role: 'nope', allow: [], deny: [] }], {
        guildId: GUILD,
        botUserId: BOT_USER,
        roles: [],
      }),
    ).toThrow(/nope/);
  });
});

describe('permission matrix on a server with default @everyone permissions', () => {
  it('all expectations hold for one and two projects', () => {
    for (const projects of [['demo'], ['demo', 'other']]) {
      const guild = simulatedGuild(projects);
      const failed = projects.flatMap((id) =>
        verifyMatrix(guild, expectedMatrix(id, RU)).filter((result) => !result.ok),
      );
      expect(failed).toEqual([]);
    }
  });

  it('without overwrites a member would get @everyone rights: the check catches the hole', () => {
    const guild = simulatedGuild(['demo']);
    const work = guild.channels.find((channel) => channel.name === 'чат');
    if (work) work.permission_overwrites = [];
    const failed = verifyMatrix(guild, expectedMatrix('demo', RU)).filter((result) => !result.ok);
    expect(failed.some((item) => item.subject === '@everyone' && item.channel === 'demo/чат')).toBe(
      true,
    );
  });

  it('the matrix is the same on an English server', () => {
    const guild = simulatedGuild(['demo', 'other'], EN);
    const failed = ['demo', 'other'].flatMap((id) =>
      verifyMatrix(guild, expectedMatrix(id, EN)).filter((result) => !result.ok),
    );
    expect(failed).toEqual([]);
    // Channels are English: no Russian names.
    expect(guild.channels.map((channel) => channel.name).join(' ')).not.toMatch(/[А-Яа-я]/);
  });

  it('Administrator grants everything regardless of overwrites', () => {
    const guild = simulatedGuild(['demo']);
    const admin: RawRole = {
      id: 'role-admin',
      name: 'admin',
      permissions: PermissionFlagsBits.Administrator.toString(),
      position: 50,
    };
    guild.roles.push(admin);
    const audit = guild.channels.find((channel) => channel.name === 'журнал');
    expect(audit).toBeDefined();
    if (!audit) return;
    expect(effectivePermissions(guild, audit, { roleIds: [admin.id] })).toBe(~0n);
  });
});

describe('liveChannelNames: a language change not finished', () => {
  const known = Object.fromEntries(
    (Object.keys(RU) as Array<keyof ChannelNames>).map((key) => [key, [RU[key], EN[key]]]),
  ) as Record<keyof ChannelNames, string[]>;
  const channel = (id: string, name: string, type: number, parent?: string): RawChannel => ({
    id,
    name,
    type,
    ...(parent ? { parent_id: parent } : {}),
  });
  const guild = {
    channels: [
      channel('cat', 'demo', 4),
      channel('w', 'чат', 0, 'cat'),
      channel('o', 'office', 0, 'cat'),
      channel('v', 'голос', 2, 'cat'),
      channel('j', 'журнал', 0),
      // Foreign channels with the same names: another category and a voice "chat" are not ours.
      channel('other', 'other', 4),
      channel('x', 'decisions', 0, 'other'),
      channel('y', 'chat', 2, 'cat'),
    ],
  };

  it('finds project channels in its category and shared ones outside, in any language', () => {
    expect(liveChannelNames(guild, 'demo', known)).toEqual({
      project: { work: 'чат', office: 'office', voice: 'голос' },
      server: { journal: 'журнал' },
    });
  });

  it('a plan with these names makes no duplicates next to old-language channels', () => {
    const live = liveChannelNames(guild, 'demo', known);
    const plan = planGuild(guildTemplate(EN), { id: 'demo', names: live.project }, live.server);
    const names = plan.channels.map((c) => c.name);
    expect(names).toContain('чат');
    expect(names).toContain('журнал');
    expect(names).not.toContain('chat');
    expect(names).not.toContain('hive-log');
    // What the server lacks altogether is created in the new language.
    expect(names).toContain('decisions');
    expect(names).toContain('hive-limits');
  });

  it('no project yet: finds nothing', () => {
    expect(liveChannelNames(guild, 'fresh', known).project).toEqual({});
  });
});
