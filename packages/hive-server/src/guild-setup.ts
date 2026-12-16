/** Сервер Discord: готовность бота, каналы и роли проектов, миграция раскладки, смена языка, создание и удаление проектов. */
import { ChannelType, type Guild, type TextChannel } from 'discord.js';
import { commandDefinitions } from './commands.js';
import {
  LEGACY_CHANNEL_NAMES,
  applyGuildPlan,
  fetchGuild,
  guildTemplate,
  liveChannelNames,
  obsoleteProjectRoleSuffixes,
  obsoleteServerRoles,
  expectedMatrix,
  planGuild,
  verifyMatrix,
  type ChannelKey,
  type ChannelNames,
} from 'discord';
import { inAllLanguages, knownChannelNames, messages, type Language } from './i18n/index.js';
import type { RenameTarget } from './rename.js';
import { attachLimitsChannel, limitsChannel, resetLimits } from './limits-panel.js';
import { ensureOffice, scheduleOffice } from './office-board.js';
import { send } from './delivery.js';
import { audit } from './discord-io.js';
import { recheckVoice } from './voice-session.js';
import { KINDS, type Project } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** Контексты, у которых уже заведена уборка ролей. */
const sweeping = new WeakSet<HubCtx>();

export async function onReady(ctx: HubCtx): Promise<void> {
  const guild = await ctx.client.guilds.fetch(ctx.options.guildId);
  ctx.guild = guild;
  await migrateLayout(ctx).catch((error) => ctx.log('migrate_error', { error: String(error) }));
  await tidyRoles(ctx, false).catch((error) => ctx.log('roles_error', { error: String(error) }));
  // Роли отделов — когда агенты успели переподключиться, затем раз в час. Запуск может идти
  // повторно (временный сбой Discord при готовности) — таймеры заводим один раз.
  if (!sweeping.has(ctx)) {
    sweeping.add(ctx);
    const sweep = () =>
      void tidyRoles(ctx, true).catch((error) => ctx.log('roles_error', { error: String(error) }));
    setTimeout(sweep, 10 * 60_000).unref();
    setInterval(sweep, 60 * 60_000).unref();
  }
  for (const project of [...ctx.projects.values()]) {
    await loadChannels(ctx, project);
    if (!project.channels.work) {
      ctx.log('project_missing', {
        project: project.id,
        hint: `no "${ctx.t.channels.work}" channel in category ${project.id}: /setup project:${project.id}`,
      });
      ctx.projects.delete(project.id);
    }
  }
  // Права каналов — по шаблону (идемпотентно: меняется только то, что разошлось). Имена берём
  // те, что на сервере сейчас: смена языка могла остановиться на полпути, дублей быть не должно.
  if (ctx.client.user && ctx.projects.size > 0) {
    const existing = serverChannels(await guild.channels.fetch());
    await applyGuildPlan(ctx.client.rest, {
      guildId: guild.id,
      botUserId: ctx.client.user.id,
      plan: planGuild(
        guildTemplate(ctx.t.channels),
        [...ctx.projects.values()].map((project) => ({
          id: project.id,
          names: liveNames(project),
        })),
        existing,
      ),
    })
      .then((result) => {
        if (result.actions.length > 0) ctx.log('layout_applied', { actions: result.actions });
      })
      .catch((error) => ctx.log('layout_error', { error: String(error) }));
  }
  await syncHiveMembers(ctx).catch((error) => ctx.log('members_error', { error: String(error) }));
  const found = serverChannels(await guild.channels.fetch());
  ctx.journal = found.journalChannel;
  if (found.limitsChannel) {
    await attachLimitsChannel(ctx, found.limitsChannel);
  }
  for (const project of ctx.projects.values()) {
    await loadChannels(ctx, project);
    await ensureOffice(ctx, project).catch((error) =>
      ctx.log('office_error', { project: project.id, error: String(error) }),
    );
    scheduleOffice(ctx, project, 0);
  }
  await guild.commands.set(commandDefinitions(ctx.t));
  // Язык сменили, а переименование каналов не дошло до конца (лимит Discord, перезапуск): продолжаем.
  await ctx.renamer.sync().catch((error) => ctx.log('rename_error', { error: String(error) }));
  ctx.log('ready', {
    bot: ctx.client.user?.tag,
    guild: guild.name,
    projects: [...ctx.projects.keys()],
    language: ctx.lang,
  });
}

/** Имя канала проекта (или сервера) — на любом языке сервера или прежнее (`<id>-work`, `audit`). */
function isChannelName(name: string, key: ChannelKey, projectId = ''): boolean {
  return (
    inAllLanguages((m) => m.channels[key]).includes(name) ||
    name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', projectId)
  );
}

/** Общие каналы сервера (журнал, лимиты), как они называются сейчас, — и сами каналы. */
function serverChannels(all: Awaited<ReturnType<Guild['channels']['fetch']>>): Partial<
  Record<'journal' | 'limits', string>
> & {
  journalChannel?: TextChannel;
  limitsChannel?: TextChannel;
} {
  const text = (key: 'journal' | 'limits') =>
    all.find(
      (c) => c?.type === ChannelType.GuildText && !c.parentId && isChannelName(c.name, key),
    ) as TextChannel | undefined;
  const journal = text('journal');
  const limits = text('limits');
  return {
    ...(journal ? { journal: journal.name, journalChannel: journal } : {}),
    ...(limits ? { limits: limits.name, limitsChannel: limits } : {}),
  };
}

/** Имена каналов проекта на сервере сейчас: после смены языка часть ещё на прежнем языке. */
export function liveNames(project: Project): Partial<ChannelNames> {
  const live: Array<[ChannelKey, { name: string } | undefined]> = [
    ['work', project.channels.work],
    ['office', project.office],
    ['decisions', project.channels.decisions],
    ['docs', project.channels.docs],
    ['voice', project.voiceChannel],
  ];
  return Object.fromEntries(
    live.flatMap(([key, channel]) => (channel ? [[key, channel.name]] : [])),
  );
}

/**
 * Каналы проекта — в категории с его id: «чат», «офис», «решения», «голос» (или chat, office …
 * на английском). Узнаём имена обоих языков и прежние (`<id>-work` …): язык могли сменить на
 * полпути, а переезд — не пройти (нет прав).
 */
async function loadChannels(ctx: HubCtx, project: Project): Promise<void> {
  const all = await ctx.guild?.channels.fetch();
  const category = all?.find((c) => c?.type === ChannelType.GuildCategory && c.name === project.id);
  const find = (type: ChannelType, key: ChannelKey) =>
    all?.find(
      (c) =>
        c?.type === type &&
        ((category &&
          c.parentId === category.id &&
          inAllLanguages((m) => m.channels[key]).includes(c.name)) ||
          c.name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', project.id)),
    ) ?? undefined;
  for (const kind of KINDS) {
    const channel = find(ChannelType.GuildText, kind);
    if (channel) project.channels[kind] = channel as TextChannel;
    else delete project.channels[kind];
  }
  const office = find(ChannelType.GuildText, 'office');
  if (office) project.office = office as TextChannel;
  else delete project.office;
  const voice = find(ChannelType.GuildVoice, 'voice');
  if (voice?.isVoiceBased()) project.voiceChannel = voice;
  else delete project.voiceChannel;
}

/**
 * Переезд со старой раскладки (8 каналов) на простую: `<id>-work|office|decisions|voice` →
 * «чат|офис|решения|голос» (на языке сервера) в категории проекта, `audit` → «журнал». Пустые
 * `<id>-artifacts` и панели бота `control`/`usage` удаляются; если в них писали люди или агенты — остаются.
 */
async function migrateLayout(ctx: HubCtx): Promise<void> {
  if (!ctx.guild) return;
  const all = await ctx.guild.channels.fetch();
  const onlyBot = async (channel: TextChannel) => {
    const recent = await channel.messages.fetch({ limit: 50 });
    return [...recent.values()].every((m) => m.author.id === ctx.client.user?.id && !m.webhookId);
  };
  const names = ctx.t.channels;
  for (const id of ctx.projects.keys()) {
    for (const key of ['work', 'office', 'decisions', 'voice'] as const) {
      const legacy = all.find((c) => c?.name === LEGACY_CHANNEL_NAMES[key].replace('{proj}', id));
      if (!legacy) continue;
      const from = legacy.name;
      await legacy.setName(names[key], ctx.t.reasons.layout);
      ctx.log('channel_renamed', { from, to: names[key], project: id });
    }
    const artifacts = all.find((c) => c?.name === `${id}-artifacts`);
    if (artifacts?.type === ChannelType.GuildText && (await onlyBot(artifacts as TextChannel))) {
      await artifacts.delete(ctx.t.reasons.artifacts);
      ctx.log('channel_removed', { name: artifacts.name });
    }
  }
  const audit = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'audit');
  if (audit) await audit.setName(names.journal, ctx.t.reasons.layout);
  const usage = all.find((c) => c?.type === ChannelType.GuildText && c.name === 'usage');
  if (usage) await usage.setName(names.limits, ctx.t.reasons.limits);
  for (const name of ['control']) {
    const panel = all.find((c) => c?.type === ChannelType.GuildText && c.name === name);
    if (panel && (await onlyBot(panel as TextChannel))) {
      await panel.delete(ctx.t.reasons.panel);
      ctx.log('channel_removed', { name });
    }
  }
}

/** Что нужно переименовать, чтобы имена каналов стали на языке сервера. */
export function renameTargets(ctx: HubCtx): RenameTarget[] {
  const names = ctx.t.channels;
  const out: RenameTarget[] = [];
  const consider = (key: ChannelKey, channel: RenameTarget['channel'] | undefined) => {
    if (channel && channel.name !== names[key]) out.push({ channel, target: names[key] });
  };
  for (const project of ctx.projects.values()) {
    consider('work', project.channels.work);
    consider('office', project.office);
    consider('decisions', project.channels.decisions);
    consider('docs', project.channels.docs);
    consider('voice', project.voiceChannel);
  }
  consider('journal', ctx.journal);
  consider('limits', limitsChannel(ctx));
  return out;
}

/**
 * Сменить язык сервера (не перезапуская Hub): новый язык — в хранилище, команды
 * перерегистрируются, каналы переименовываются, доски перерисовываются, агенты предупреждены.
 */
export async function changeLanguage(
  ctx: HubCtx,
  language: Language,
  by: string,
): Promise<{ renamed: number; pending: number; minutes: number }> {
  ctx.store.setLanguage(language);
  ctx.lang = language;
  ctx.t = messages(language);
  // Язык уже сменён и записан: сбой регистрации команд не должен оставить каналы и доски старыми.
  await ctx.guild?.commands
    .set(commandDefinitions(ctx.t))
    .catch((error) => ctx.log('commands_error', { error: String(error) }));
  const sync = await ctx.renamer.sync();
  for (const project of ctx.projects.values()) {
    delete project.officeKey;
    scheduleOffice(ctx, project, 0);
  }
  resetLimits(ctx);
  for (const connection of ctx.connections.values())
    send(connection, { t: 'lang', lang: language });
  void audit(
    ctx,
    [
      ctx.t.language.audit(ctx.t.commands.languageNames[language], by),
      sync.renamed > 0 ? ctx.t.language.auditRenamed(sync.renamed) : '',
    ]
      .filter(Boolean)
      .join('; '),
  );
  ctx.log('language_changed', { language, by, renamed: sync.renamed, pending: sync.pending });
  recheckVoice(ctx);
  return {
    renamed: sync.renamed,
    pending: sync.pending,
    minutes: Math.max(1, Math.ceil(sync.retryMs / 60_000)),
  };
}

/**
 * Уборка ролей dis-hive: роли прежних версий, роли удалённых проектов и (`depts`) роли
 * отделов, у которых в проекте не осталось ни агента, ни сессии. Трогаем только роли без прав
 * и не принадлежащие интеграциям — такие создаёт сам dis-hive.
 */
export async function tidyRoles(ctx: HubCtx, depts: boolean): Promise<void> {
  if (!ctx.guild) return;
  const known = new Set([...ctx.store.projects(), ...ctx.projects.keys()]);
  const used = new Set<string>();
  for (const project of ctx.projects.values()) {
    for (const agent of project.agents.values())
      if (agent.role) used.add(`${project.id}-dept-${agent.role}`);
    for (const [, host] of project.hosts ?? [])
      for (const session of host.sessions)
        if (session.role) used.add(`${project.id}-dept-${session.role}`);
  }
  const suffixes = ['reader', 'operator-text', ...obsoleteProjectRoleSuffixes];
  const own = new RegExp(`^([a-z0-9][a-z0-9-]*?)-(?:${suffixes.join('|')}|dept-[a-z0-9-]+)$`);
  const roles = await ctx.guild.roles.fetch();
  const why = ctx.t.reasons;
  for (const role of roles.values()) {
    if (role.managed || role.id === ctx.guild.id || role.permissions.bitfield !== 0n) continue;
    let reason: string | undefined;
    if (obsoleteServerRoles.includes(role.name)) reason = why.roleOld;
    else {
      if (!own.test(role.name)) continue;
      // Сначала самый длинный известный проект («demo-game», а не «demo»).
      const project =
        [...known]
          .filter((p) => role.name.startsWith(`${p}-`))
          .sort((x, y) => y.length - x.length)[0] ?? own.exec(role.name)?.[1];
      if (!project) continue;
      if (!known.has(project)) reason = why.roleProjectGone;
      else if (obsoleteProjectRoleSuffixes.some((x) => role.name === `${project}-${x}`))
        reason = why.roleOld;
      else if (depts && role.name.startsWith(`${project}-dept-`) && !used.has(role.name))
        reason = why.roleDeptGone;
    }
    if (!reason) continue;
    await role.delete(why.tidy(reason)).then(
      () => ctx.log('role_removed', { name: role.name, why: reason }),
      (error) => ctx.log('roles_error', { name: role.name, error: String(error) }),
    );
  }
}

/** Роли и каналы проекта по шаблону: имена каналов на любом языке сервера и прежние (без общих для сервера). */
function projectFootprint(ctx: HubCtx, id: string): { roles: string[]; channels: string[] } {
  const sub = (name: string) => name.replaceAll('{proj}', id);
  const projectKeys = ['work', 'office', 'decisions', 'docs', 'voice'] as const;
  return {
    roles: guildTemplate(ctx.t.channels).projectRoles.map((role) => sub(role.name)),
    channels: [
      ...new Set([
        ...projectKeys.flatMap((key) => inAllLanguages((m) => m.channels[key])),
        ...projectKeys.map((key) => sub(LEGACY_CHANNEL_NAMES[key])),
        `${id}-artifacts`,
      ]),
    ],
  };
}

export async function createProject(ctx: HubCtx, id: string): Promise<string> {
  if (!ctx.guild || !ctx.client.user) throw new Error(ctx.t.language.notReady);
  // Повторный /setup или новый проект во время смены языка: каналы, уже названные на другом
  // языке, план берёт как есть (их переименует `ChannelRenamer`), а не заводит рядом дубли.
  const live = liveChannelNames(
    await fetchGuild(ctx.client.rest, ctx.guild.id, ctx.client.user.id),
    id,
    knownChannelNames(),
  );
  const result = await applyGuildPlan(ctx.client.rest, {
    guildId: ctx.guild.id,
    botUserId: ctx.client.user.id,
    plan: planGuild(guildTemplate(ctx.t.channels), { id, names: live.project }, live.server),
  });
  const failed = verifyMatrix(
    result.guild,
    expectedMatrix(id, { ...ctx.t.channels, ...live.project, ...live.server }),
  ).filter((r) => !r.ok);
  const project: Project = ctx.projects.get(id) ?? { id, channels: {}, agents: new Map() };
  ctx.projects.set(id, project);
  await loadChannels(ctx, project);
  await ensureOffice(ctx, project);
  scheduleOffice(ctx, project, 0);
  ctx.store.addProject(id);
  if (renameTargets(ctx).length > 0)
    void ctx.renamer.sync().catch((error) => ctx.log('rename_error', { error: String(error) }));
  void audit(ctx, ctx.t.project.audit.created(id));
  ctx.log('project_create', {
    project: id,
    actions: result.actions.length,
    failed: failed.length,
  });
  if (failed.length > 0) ctx.log('matrix_mismatch', { project: id, failed: failed.length });
  const names = ctx.t.channels;
  return ctx.t.project.created(
    id,
    project.office ? `<#${project.office.id}>` : names.office,
    project.channels.work ? `<#${project.channels.work.id}>` : names.work,
    project.channels.decisions ? `<#${project.channels.decisions.id}>` : names.decisions,
  );
}

export async function deleteProject(ctx: HubCtx, id: string): Promise<string> {
  if (!ctx.guild) throw new Error(ctx.t.language.notReady);
  const project = ctx.projects.get(id);
  for (const agent of project?.agents.values() ?? []) agent.conn?.ws.close(4003, 'project deleted');
  const { roles, channels } = projectFootprint(ctx, id);
  const all = await ctx.guild.channels.fetch();
  const category = all.find((c) => c?.type === ChannelType.GuildCategory && c.name === id);
  let removedChannels = 0;
  // Сначала каналы внутри категории проекта (только с именами из шаблона), затем сама категория.
  for (const channel of all.values()) {
    if (!channel || channel.id === category?.id) continue;
    if (channels.includes(channel.name) && (!category || channel.parentId === category.id)) {
      await channel.delete(ctx.t.reasons.projectDelete(id));
      removedChannels += 1;
    }
  }
  if (category) {
    await category.delete(ctx.t.reasons.projectDelete(id));
    removedChannels += 1;
  }
  let removedRoles = 0;
  const allRoles = await ctx.guild.roles.fetch();
  for (const role of allRoles.values()) {
    if (roles.includes(role.name) || role.name.startsWith(`${id}-dept-`)) {
      await role.delete(ctx.t.reasons.projectDelete(id));
      removedRoles += 1;
    }
  }
  ctx.projects.delete(id);
  ctx.store.removeProject(id);
  void audit(ctx, ctx.t.project.audit.deleted(id));
  ctx.log('project_delete', { project: id, channels: removedChannels, roles: removedRoles });
  return ctx.t.project.deleted(id, removedChannels, removedRoles);
}

/** Роль hive-member у всех с действующим приглашением (видят «лимиты»), у остальных — снять. */
export async function syncHiveMembers(ctx: HubCtx): Promise<void> {
  const guild = ctx.guild;
  if (!guild) return;
  await guild.roles.fetch();
  const role = guild.roles.cache.find((r) => r.name === 'hive-member');
  if (!role) return;
  const invited = new Set(
    ctx.store
      .allInvites()
      .filter((i) => !i.revokedAt)
      .map((i) => i.userId),
  );
  const members = await guild.members.fetch();
  for (const member of members.values()) {
    if (member.user.bot) continue;
    const has = member.roles.cache.has(role.id);
    if (invited.has(member.id) && !has) await member.roles.add(role, ctx.t.reasons.member);
    else if (!invited.has(member.id) && has)
      await member.roles.remove(role, ctx.t.reasons.memberGone);
  }
}
