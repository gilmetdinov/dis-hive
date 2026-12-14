import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  apiChannelType,
  defaultGuildTemplate,
  diffPlan,
  effectivePermissions,
  expectedMatrix,
  planGuild,
  toApiOverwrites,
  toExistingGuild,
  verifyMatrix,
  type RawChannel,
  type RawGuild,
  type RawRole,
} from '../src/index';

const GUILD = 'g-1';
const BOT_USER = 'bot-user';
/** Права `@everyone` по умолчанию — сняты с реального тестового сервера (спайк 2). */
const DEFAULT_EVERYONE = '2248473465835073';

/** Сервер, на который план «применён»: то же, что сделает applyGuildPlan. */
function simulatedGuild(projects: string[]): RawGuild {
  const plan = planGuild(
    defaultGuildTemplate,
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

describe('сервер ↔ план (spec 8.5)', () => {
  it('применённый план читается обратно без отличий — повторный запуск ничего не делает', () => {
    const guild = simulatedGuild(['demo']);
    const diff = diffPlan(planGuild(defaultGuildTemplate, { id: 'demo' }), toExistingGuild(guild));
    expect(diff.rolesToCreate).toEqual([]);
    expect(diff.rolesToUpdate).toEqual([]);
    expect(diff.channelsToCreate).toEqual([]);
    expect(diff.channelsToUpdate).toEqual([]);
  });

  it('управляемая роль бота и @everyone не попадают в роли плана', () => {
    const existing = toExistingGuild(simulatedGuild(['demo']));
    expect(existing.roles.map((role) => role.name)).not.toContain('dis-hive-dev');
    expect(existing.roles.map((role) => role.name)).not.toContain('@everyone');
  });

  it('неизвестная роль в overwrites — ошибка, а не тихий пропуск', () => {
    expect(() =>
      toApiOverwrites([{ role: 'nope', allow: [], deny: [] }], {
        guildId: GUILD,
        botUserId: BOT_USER,
        roles: [],
      }),
    ).toThrow(/nope/);
  });
});

describe('матрица 9.1 на сервере с правами @everyone по умолчанию', () => {
  it('все ожидания выполняются для одного и двух проектов', () => {
    for (const projects of [['demo'], ['demo', 'other']]) {
      const guild = simulatedGuild(projects);
      const failed = projects.flatMap((id) =>
        verifyMatrix(guild, expectedMatrix(id)).filter((result) => !result.ok),
      );
      expect(failed).toEqual([]);
    }
  });

  it('без overwrites участник получил бы права @everyone — проверка ловит дыру', () => {
    const guild = simulatedGuild(['demo']);
    const work = guild.channels.find((channel) => channel.name === 'demo-work');
    if (work) work.permission_overwrites = [];
    const failed = verifyMatrix(guild, expectedMatrix('demo')).filter((result) => !result.ok);
    expect(
      failed.some((item) => item.subject === '@everyone' && item.channel === 'demo-work'),
    ).toBe(true);
  });

  it('Administrator даёт всё независимо от overwrites', () => {
    const guild = simulatedGuild(['demo']);
    const admin: RawRole = {
      id: 'role-admin',
      name: 'admin',
      permissions: PermissionFlagsBits.Administrator.toString(),
      position: 50,
    };
    guild.roles.push(admin);
    const audit = guild.channels.find((channel) => channel.name === 'audit');
    expect(audit).toBeDefined();
    if (!audit) return;
    expect(effectivePermissions(guild, audit, { roleIds: [admin.id] })).toBe(~0n);
  });
});
