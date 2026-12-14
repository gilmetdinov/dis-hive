import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  defaultGuildTemplate,
  diffPlan,
  planGuild,
  plannedPermissions,
  requiredBotPermissions,
  type GuildPlan,
  type OverwritePlan,
} from '../src/index';

const project = { id: 'proj-x' };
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
      'proj-x-work',
      'proj-x-decisions',
      'proj-x-artifacts',
      'proj-x-voice',
      'control',
      'audit',
      'usage',
    ]);
    expect(plan.channels[4]?.type).toBe('voice');
    expect(plan.channels[1]?.parentName).toBe('proj-x');
  });

  it('создаёт роли сервера и P-reader … P-approver', () => {
    expect(plan.roles.map((role) => role.name)).toEqual([
      'guest',
      'hive-owner',
      'hive-control',
      'hive-usage',
      'proj-x-reader',
      'proj-x-listener',
      'proj-x-speaker',
      'proj-x-operator-text',
      'proj-x-operator-voice',
      'proj-x-approver',
    ]);
  });

  it('совпадает со снапшотом', () => {
    expect(plan).toMatchSnapshot();
  });

  it('@everyone не видит категорию проекта и не подключается к голосу', () => {
    const category = plan.channels.find((channel) => channel.name === 'proj-x');
    const voice = plan.channels.find((channel) => channel.name === 'proj-x-voice');
    expect(
      category?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny,
    ).toContain('ViewChannel');
    expect(voice?.overwrites.find((overwrite) => overwrite.role === '@everyone')?.deny).toContain(
      'Connect',
    );
  });

  it('reader видит каналы решений, но не пишет в них', () => {
    const decisions = plan.channels.find((channel) => channel.name === 'proj-x-decisions');
    const reader = decisions?.overwrites.find((overwrite) => overwrite.role === 'proj-x-reader');
    expect(reader?.allow).toEqual(['ViewChannel', 'ReadMessageHistory']);
    expect(reader?.deny).toEqual([]);
  });

  it('operator-text пишет, но не получает @everyone/@here', () => {
    expect(effective(plan, 'proj-x-work', 'proj-x-operator-text', 'SendMessages')).toBe(true);
    expect(effective(plan, 'proj-x-work', 'proj-x-operator-text', 'MentionEveryone')).toBe(false);
  });

  it('#usage виден только hive-usage (и боту), писать никто не может', () => {
    const visible = channel(plan, 'usage')
      ?.overwrites.filter((item) => item.allow.includes('ViewChannel'))
      .map((item) => item.role);
    expect(visible).toEqual(['@bot', 'hive-usage']);
    expect(effective(plan, 'usage', 'hive-usage', 'SendMessages')).toBe(false);
  });

  it('матрица 9.1 с учётом прав @everyone: reader не пишет, listener не говорит (ревью P1.5)', () => {
    for (const name of ['proj-x-work', 'proj-x-decisions', 'proj-x-artifacts']) {
      for (const role of [
        'proj-x-reader',
        'proj-x-listener',
        'proj-x-speaker',
        'proj-x-approver',
      ]) {
        expect(effective(plan, name, role, 'ViewChannel')).toBe(true);
        expect(effective(plan, name, role, 'SendMessages')).toBe(false);
      }
    }
    expect(effective(plan, 'proj-x-voice', 'proj-x-listener', 'Connect')).toBe(true);
    expect(effective(plan, 'proj-x-voice', 'proj-x-listener', 'Speak')).toBe(false);
    expect(effective(plan, 'proj-x-voice', 'proj-x-speaker', 'Speak')).toBe(true);
    expect(effective(plan, 'proj-x-voice', 'proj-x-reader', 'Connect')).toBe(false);
    expect(effective(plan, 'proj-x-voice', 'guest', 'Speak')).toBe(false);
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

  it('#audit и #control не зависят от проектов: только роли сервера', () => {
    for (const name of ['control', 'audit', 'usage']) {
      const roles = channel(plan, name)?.overwrites.map((item) => item.role) ?? [];
      expect(roles.every((role) => role.startsWith('@') || role.startsWith('hive-'))).toBe(true);
    }
    expect(channel(plan, 'audit')?.overwrites.map((item) => item.role)).toEqual([
      '@bot',
      '@everyone',
      'hive-owner',
    ]);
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
    expect(both.channels.filter((item) => item.name === 'control')).toHaveLength(1);
    const diff = diffPlan(both, asExisting(plan));
    expect(diff.channelsToUpdate).toEqual([]);
    expect(diff.rolesToUpdate).toEqual([]);
    expect(diff.channelsToCreate.every((item) => item.name.startsWith('proj-y'))).toBe(true);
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
    const work = existing.channels.find((channel) => channel.name === 'proj-x-work');
    if (work?.overwrites) {
      work.overwrites = work.overwrites.map((overwrite) =>
        overwrite.role === 'proj-x-reader' ? { ...overwrite, allow: [] } : overwrite,
      );
    }
    const diff = diffPlan(plan, existing);
    expect(diff.channelsToUpdate.map((channel) => channel.name)).toEqual(['proj-x-work']);
  });

  it('не переименовывает существующее, а обновляет по имени', () => {
    const existing = asExisting(plan);
    existing.channels = existing.channels.filter((channel) => channel.name !== 'audit');
    const diff = diffPlan(plan, existing);
    expect(diff.channelsToCreate.map((channel) => channel.name)).toEqual(['audit']);
  });
});
