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
 * Эффективное право роли в канале с учётом `@everyone` (упрощённая модель Discord:
 * у `@everyone` на сервере по умолчанию есть Send/Speak/Connect/View/MentionEveryone).
 */
function effective(value: GuildPlan, name: string, role: string, permission: string): boolean {
  const own = overwrite(value, name, role);
  if (own?.allow.includes(permission)) return true;
  if (own?.deny.includes(permission)) return false;
  return !overwrite(value, name, '@everyone')?.deny.includes(permission);
}

/** Существующий сервер = применённый план: повторный запуск ничего не меняет. */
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

describe('planGuild (spec 8.1, 8.5)', () => {
  it('создаёт категорию, каналы проекта и общие каналы', () => {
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

  it('на английском: те же каналы с английскими именами', () => {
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

  it('смена языка: каналы, что ещё называются по-старому, не дублируются', () => {
    // Сервер на русском, шаблон уже английский, но имена проекта и общих каналов переданы как есть.
    const mid = planGuild(guildTemplate(EN), { id: 'proj-x', names: RU }, RU);
    expect(mid.channels.map((item) => item.name)).toEqual(plan.channels.map((item) => item.name));
    const diff = diffPlan(mid, asExisting(plan));
    expect(diff.channelsToCreate).toEqual([]);
    expect(diff.channelsToUpdate).toEqual([]);
  });

  it('смена языка на полпути: часть каналов переименована, дублей нет', () => {
    const half = { work: 'chat', office: 'office' };
    const mid = planGuild(guildTemplate(EN), { id: 'proj-x', names: { ...RU, ...half } }, RU);
    const names = mid.channels.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('chat');
    expect(names).toContain('решения');
  });

  it('создаёт только живые роли: сервер и P-reader / P-operator-text', () => {
    expect(plan.roles.map((role) => role.name)).toEqual([
      'hive-owner',
      'hive-member',
      'proj-x-reader',
      'proj-x-operator-text',
    ]);
  });

  it('совпадает со снапшотом', () => {
    expect(plan).toMatchSnapshot();
  });

  it('@everyone не видит категорию проекта и не подключается к голосу', () => {
    const category = plan.channels.find((channel) => channel.name === 'proj-x');
    const voice = plan.channels.find((channel) => channel.name === 'голос');
    expect(
      category?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny,
    ).toContain('ViewChannel');
    expect(voice?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny).toContain(
      'Connect',
    );
  });

  it('reader видит каналы решений, но не пишет в них', () => {
    const decisions = plan.channels.find((channel) => channel.name === 'решения');
    const reader = decisions?.overwrites.find((overwrite) => overwrite.role === 'proj-x-reader');
    expect(reader?.allow).toEqual(['ViewChannel', 'ReadMessageHistory']);
    expect(reader?.deny).toEqual([]);
  });

  it('operator-text пишет, но не получает @everyone/@here', () => {
    expect(effective(plan, 'чат', 'proj-x-operator-text', 'SendMessages')).toBe(true);
    expect(effective(plan, 'чат', 'proj-x-operator-text', 'MentionEveryone')).toBe(false);
  });

  it('офис — доска бота: операторы видят, но не пишут', () => {
    expect(effective(plan, 'офис', 'proj-x-operator-text', 'ViewChannel')).toBe(true);
    expect(effective(plan, 'офис', 'proj-x-operator-text', 'SendMessages')).toBe(false);
  });

  it('матрица с учётом прав @everyone: reader смотрит и слушает, operator пишет и говорит', () => {
    for (const name of ['чат', 'решения', 'офис']) {
      expect(effective(plan, name, 'proj-x-reader', 'ViewChannel')).toBe(true);
      expect(effective(plan, name, 'proj-x-reader', 'SendMessages')).toBe(false);
    }
    expect(effective(plan, 'голос', 'proj-x-reader', 'Connect')).toBe(true);
    expect(effective(plan, 'голос', 'proj-x-reader', 'Speak')).toBe(false);
    expect(effective(plan, 'голос', 'proj-x-operator-text', 'Speak')).toBe(true);
    expect(effective(plan, 'голос', 'кто-то', 'Speak')).toBe(false);
  });

  it('бот сохраняет доступ ко всем закрытым каналам, которые создаёт', () => {
    for (const item of plan.channels) {
      if (!overwrite(plan, item.name, '@everyone')?.deny.includes('ViewChannel')) continue;
      expect(overwrite(plan, item.name, '@bot')?.allow).toContain('ViewChannel');
    }
  });

  it('бот может выставить каждое право канала и дочерних каналов категории (спайк 2, 50013)', () => {
    for (const item of plan.channels) {
      const children = plan.channels.filter((candidate) => candidate.parentName === item.name);
      const needed = [item, ...children].flatMap((candidate) =>
        candidate.overwrites.flatMap((entry) => [...entry.allow, ...entry.deny]),
      );
      const botAllow = overwrite(plan, item.name, '@bot')?.allow ?? [];
      for (const name of needed) expect(botAllow, `${item.name}: ${name}`).toContain(name);
    }
  });

  it('журнал не зависит от проектов: только роли сервера', () => {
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

describe('requiredBotPermissions (spec 8.5)', () => {
  const bits = requiredBotPermissions(defaultGuildTemplate);

  it('не требует ADMINISTRATOR', () => {
    expect(bits & PermissionFlagsBits.Administrator).toBe(0n);
  });

  it('требует управления ролями, каналами и вебхуками', () => {
    expect(bits & PermissionFlagsBits.ManageRoles).not.toBe(0n);
    expect(bits & PermissionFlagsBits.ManageChannels).not.toBe(0n);
    expect(bits & PermissionFlagsBits.ManageWebhooks).not.toBe(0n);
  });

  it('требует голосовых прав только при наличии голосового канала', () => {
    expect(bits & PermissionFlagsBits.Connect).not.toBe(0n);
    const withoutVoice = requiredBotPermissions({
      ...defaultGuildTemplate,
      projectChannels: defaultGuildTemplate.projectChannels.filter((item) => item.type !== 'voice'),
    });
    expect(withoutVoice & PermissionFlagsBits.Connect).toBe(0n);
  });

  it('покрывает каждое право, которое план выставляет в overwrites', () => {
    for (const name of plannedPermissions(plan)) {
      const bit = PermissionFlagsBits[name as keyof typeof PermissionFlagsBits];
      expect(bits & bit, name).not.toBe(0n);
    }
  });

  it('использует только права из плана', () => {
    expect(plannedPermissions(plan)).toEqual(
      expect.arrayContaining(['ViewChannel', 'SendMessages', 'Connect', 'Speak']),
    );
  });
});

describe('diffPlan (spec 8.5, идемпотентность)', () => {
  it('второй проект не переписывает общие каналы и права первого (ревью P1.5)', () => {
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

  it('на применённом плане ничего не создаёт и не обновляет', () => {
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

  it('на пустом сервере создаёт всё', () => {
    const diff = diffPlan(plan, { roles: [], channels: [] });
    expect(diff.rolesToCreate).toHaveLength(plan.roles.length);
    expect(diff.channelsToCreate).toHaveLength(plan.channels.length);
  });

  it('не трогает чужие роли и каналы', () => {
    const diff = diffPlan(plan, {
      roles: [{ name: 'admin' }],
      channels: [{ name: 'general', type: 'text' }],
    });
    expect(diff.untouchedRoles).toEqual(['admin']);
    expect(diff.untouchedChannels).toEqual(['general']);
    expect(diff.rolesToCreate.map((role) => role.name)).not.toContain('admin');
  });

  it('обновляет канал, если изменились права', () => {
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

  it('не переименовывает существующее, а обновляет по имени', () => {
    const existing = asExisting(plan);
    existing.channels = existing.channels.filter((channel) => channel.name !== 'журнал');
    const diff = diffPlan(plan, existing);
    expect(diff.channelsToCreate.map((channel) => channel.name)).toEqual(['журнал']);
  });
});
