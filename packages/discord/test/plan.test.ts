import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  defaultGuildTemplate,
  diffPlan,
  planGuild,
  plannedPermissions,
  requiredBotPermissions,
  type GuildPlan,
} from '../src/index';

const project = { id: 'proj-x' };
const plan = planGuild(defaultGuildTemplate, project);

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

  it('создаёт роли, включая guest и P-reader … P-approver', () => {
    expect(plan.roles.map((role) => role.name)).toEqual([
      'guest',
      'proj-x-reader',
      'proj-x-listener',
      'proj-x-speaker',
      'proj-x-operator-text',
      'proj-x-operator-voice',
      'proj-x-approver',
      'proj-x-usage',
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

  it('operator-text может писать и упоминать роли', () => {
    const work = plan.channels.find((channel) => channel.name === 'proj-x-work');
    const operator = work?.overwrites.find(
      (overwrite) => overwrite.role === 'proj-x-operator-text',
    );
    expect(operator?.allow).toContain('SendMessages');
    expect(operator?.allow).toContain('MentionEveryone');
  });

  it('#usage виден только роли view_usage', () => {
    const usage = plan.channels.find((channel) => channel.name === 'usage');
    const visible = usage?.overwrites
      .filter((overwrite) => overwrite.allow.includes('ViewChannel'))
      .map((overwrite) => overwrite.role);
    expect(visible).toEqual(['proj-x-usage']);
  });

  it('listener слушает, но не говорит', () => {
    const voice = plan.channels.find((channel) => channel.name === 'proj-x-voice');
    const listener = voice?.overwrites.find((overwrite) => overwrite.role === 'proj-x-listener');
    expect(listener?.allow).toContain('Connect');
    expect(listener?.allow).not.toContain('Speak');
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
      channels: defaultGuildTemplate.channels.filter((channel) => channel.type !== 'voice'),
    });
    expect(withoutVoice & PermissionFlagsBits.Connect).toBe(0n);
  });

  it('использует только права из плана', () => {
    expect(plannedPermissions(plan)).toEqual(
      expect.arrayContaining(['ViewChannel', 'SendMessages', 'Connect', 'Speak']),
    );
  });
});

describe('diffPlan (spec 8.5, идемпотентность)', () => {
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
