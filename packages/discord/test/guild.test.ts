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
/** Права `@everyone` по умолчанию — сняты с реального тестового сервера (спайк 2). */
const DEFAULT_EVERYONE = '2248473465835073';

/** Сервер, на который план «применён»: то же, что сделает applyGuildPlan. */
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

describe('сервер ↔ план (spec 8.5)', () => {
  it('применённый план читается обратно без отличий — повторный запуск ничего не делает', () => {
    const guild = simulatedGuild(['demo']);
    const diff = diffPlan(planGuild(guildTemplate(RU), { id: 'demo' }), toExistingGuild(guild));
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
        verifyMatrix(guild, expectedMatrix(id, RU)).filter((result) => !result.ok),
      );
      expect(failed).toEqual([]);
    }
  });

  it('без overwrites участник получил бы права @everyone — проверка ловит дыру', () => {
    const guild = simulatedGuild(['demo']);
    const work = guild.channels.find((channel) => channel.name === 'чат');
    if (work) work.permission_overwrites = [];
    const failed = verifyMatrix(guild, expectedMatrix('demo', RU)).filter((result) => !result.ok);
    expect(failed.some((item) => item.subject === '@everyone' && item.channel === 'demo/чат')).toBe(
      true,
    );
  });

  it('на английском сервере матрица та же', () => {
    const guild = simulatedGuild(['demo', 'other'], EN);
    const failed = ['demo', 'other'].flatMap((id) =>
      verifyMatrix(guild, expectedMatrix(id, EN)).filter((result) => !result.ok),
    );
    expect(failed).toEqual([]);
    // Каналы английские: русских имён нет.
    expect(guild.channels.map((channel) => channel.name).join(' ')).not.toMatch(/[А-Яа-я]/);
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
    const audit = guild.channels.find((channel) => channel.name === 'журнал');
    expect(audit).toBeDefined();
    if (!audit) return;
    expect(effectivePermissions(guild, audit, { roleIds: [admin.id] })).toBe(~0n);
  });
});

describe('liveChannelNames: смена языка не доведена до конца', () => {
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
      // Чужие каналы с такими же именами: в другой категории и голосовой «chat» — не наши.
      channel('other', 'other', 4),
      channel('x', 'decisions', 0, 'other'),
      channel('y', 'chat', 2, 'cat'),
    ],
  };

  it('находит каналы проекта в его категории и общие вне категорий — на любом языке', () => {
    expect(liveChannelNames(guild, 'demo', known)).toEqual({
      project: { work: 'чат', office: 'office', voice: 'голос' },
      server: { journal: 'журнал' },
    });
  });

  it('план с этими именами не заводит дублей рядом с каналами на прежнем языке', () => {
    const live = liveChannelNames(guild, 'demo', known);
    const plan = planGuild(guildTemplate(EN), { id: 'demo', names: live.project }, live.server);
    const names = plan.channels.map((c) => c.name);
    expect(names).toContain('чат');
    expect(names).toContain('журнал');
    expect(names).not.toContain('chat');
    expect(names).not.toContain('hive-log');
    // Чего на сервере нет совсем, заводится на новом языке.
    expect(names).toContain('decisions');
    expect(names).toContain('hive-limits');
  });

  it('проекта ещё нет — ничего не находит', () => {
    expect(liveChannelNames(guild, 'fresh', known).project).toEqual({});
  });
});
