/** Slash commands: /hive, /setup, /language, /peek, /stop. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import { isLanguage } from './i18n/index.js';
import type { MemberRole } from './store.js';
import { commandProject, isAdmin, isOperator } from './access.js';
import {
  changeLanguage,
  createProject,
  liveNames,
  renameTargets,
  syncHiveMembers,
} from './guild-setup.js';
import { showPeek, stopAgent } from './agent-control.js';
import { audit } from './discord-io.js';
import { forgetUsage } from './limits-panel.js';
import { listing } from './delivery.js';
import { type Project, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

async function onProjectCommand(
  ctx: HubCtx,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const member = interaction.member as GuildMember | null;
  const sub = interaction.options.getSubcommand();
  if (sub === 'list') {
    const lines = [...ctx.projects.values()].map((project) => {
      const online = [...project.agents.values()].filter(live).length;
      const lead = ctx.store.lead(project.id);
      return ctx.t.project.listLine(
        project.id,
        project.channels.work ? `<#${project.channels.work.id}>` : '',
        online,
        project.agents.size,
        lead,
      );
    });
    await interaction.reply({
      content: lines.join('\n') || ctx.t.project.listEmpty,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (!isAdmin(ctx, member)) {
    await interaction.reply({
      content: ctx.t.project.adminOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const id = interaction.options.getString('name', true).trim().toLowerCase();
  if (!PROJECT_ID.test(id)) {
    await interaction.reply({
      content: ctx.t.project.idInvalid,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (sub === 'create') {
    await interaction.deferReply();
    await interaction.editReply({
      content: await createProject(ctx, id),
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (sub === 'delete') {
    if (!ctx.projects.has(id)) {
      await interaction.reply({
        content: ctx.t.project.noSuch(id),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Channels as named now (after a language switch some may still have the old names).
    const project = ctx.projects.get(id);
    const live = project ? Object.values(liveNames(project)) : [];
    const c = ctx.t.channels;
    const channels = live.length > 0 ? live : [c.work, c.office, c.decisions, c.docs, c.voice];
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`pdel:${id}:yes`)
        .setLabel(ctx.t.project.deleteButton(id))
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`pdel:${id}:no`)
        .setLabel(ctx.t.project.cancel)
        .setStyle(ButtonStyle.Secondary),
    );
    await interaction.reply({
      content: ctx.t.project.deleteAsk(id, channels.map((name) => `#${name}`).join(', ')),
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
  }
}

/** `/language`: change the server language (owner only). Reply: what was renamed, what waits. */
async function onLanguageCommand(
  ctx: HubCtx,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!isAdmin(ctx, interaction.member as GuildMember | null)) {
    await interaction.reply({
      content: ctx.t.language.adminOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const wanted = interaction.options.getString('language', true);
  if (!isLanguage(wanted)) return;
  if (wanted === ctx.lang && renameTargets(ctx).length === 0) {
    await interaction.reply({
      content: ctx.t.language.same(ctx.t.commands.languageNames[wanted]),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.reply({ content: ctx.t.language.working, flags: MessageFlags.Ephemeral });
  const result = await changeLanguage(ctx, wanted, interaction.user.username);
  // Reply in the newly chosen language (`this.t` is already the new one).
  await interaction.editReply({
    content: ctx.t.language.done(
      ctx.t.commands.languageNames[wanted],
      result.renamed,
      result.pending,
      result.minutes,
    ),
  });
}

export async function onCommand(
  ctx: HubCtx,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (
    interaction.commandName === 'hive' &&
    interaction.options.getSubcommandGroup(false) === 'project'
  ) {
    await onProjectCommand(ctx, interaction);
    return;
  }
  if (interaction.commandName === 'language') {
    await onLanguageCommand(ctx, interaction);
    return;
  }
  if (interaction.commandName === 'setup') {
    if (!isAdmin(ctx, interaction.member as GuildMember | null)) {
      await interaction.reply({
        content: ctx.t.project.setupAdminOnly,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const id = interaction.options.getString('project', true).trim().toLowerCase();
    if (!PROJECT_ID.test(id)) {
      await interaction.reply({
        content: ctx.t.project.setupInvalid,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: await createProject(ctx, id),
      allowedMentions: { parse: [] },
    });
    return;
  }
  const member = interaction.member as GuildMember | null;
  const project = commandProject(ctx, interaction);
  const ephemeral = async (content: string) => {
    await interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  };
  if (!project) {
    await ephemeral(ctx.t.project.wrongPlace([...ctx.projects.keys()].join(', ')));
    return;
  }
  const p = project.id;

  if (interaction.commandName === 'peek') {
    const name = interaction.options.getString('agent', true).toLowerCase();
    await showPeek(ctx, interaction, project, name);
    return;
  }

  if (interaction.commandName === 'stop') {
    if (!(await isOperator(ctx, member, p))) {
      await ephemeral(ctx.t.project.noStopRight);
      return;
    }
    const admin = isAdmin(ctx, member);
    const only = interaction.options.getString('agent');
    const targets = [...project.agents.values()].filter(
      (agent) =>
        agent.conn &&
        (!only || agent.name === only) &&
        (admin || agent.ownerId === interaction.user.id),
    );
    for (const agent of targets)
      stopAgent(agent, interaction.user.username, only ? 'session' : 'project');
    ctx.log('stop', { project: p, by: interaction.user.id, agents: targets.map((a) => a.name) });
    void audit(
      ctx,
      ctx.t.project.audit.stop(interaction.user.username, p, targets.map((a) => a.name).join(', ')),
    );
    await interaction.reply({
      content: ctx.t.project.stopSent(
        targets.map((a) => a.name).join(', ') || ctx.t.project.stopNobody,
      ),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  if (sub === 'agents') {
    await ephemeral(agentsText(ctx, project));
    return;
  }
  if (!isAdmin(ctx, member)) {
    await ephemeral(ctx.t.project.adminOnly);
    return;
  }

  if (sub === 'lead') {
    const value = interaction.options.getString('agent');
    if (!value) {
      await ephemeral(ctx.t.project.leadShow(p, ctx.store.lead(p)));
      return;
    }
    const agent = value === '-' ? undefined : value.toLowerCase();
    ctx.store.setLead(p, agent);
    ctx.log('lead', { project: p, agent });
    await interaction.reply({
      content: agent
        ? ctx.t.project.leadSet(p, agent, project.agents.has(agent))
        : ctx.t.project.leadCleared(p),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const user = interaction.options.getUser('user', true);
  const target = await ctx.guild?.members.fetch(user.id);
  if (!target) throw new Error('member not found');
  const roleNames = { operator: `${p}-operator-text`, reader: `${p}-reader` } as const;

  if (sub === 'invite') {
    const role = (interaction.options.getString('role') ?? 'operator') as Exclude<
      MemberRole,
      'owner'
    >;
    const discordRole = ctx.guild?.roles.cache.find((r) => r.name === roleNames[role]);
    if (discordRole) await target.roles.add(discordRole, ctx.t.reasons.invite);
    const member = ctx.guild?.roles.cache.find((r) => r.name === 'hive-member');
    if (member) await target.roles.add(member, ctx.t.reasons.member);
    const token = ctx.store.issue({
      userId: user.id,
      userName: target.displayName,
      project: p,
      role,
    });
    ctx.log('invite', { project: p, user: user.id, role });
    await interaction.reply({
      content: inviteText(ctx, p, target.displayName, token),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (sub === 'revoke') {
    const count = ctx.store.revoke(user.id, p);
    for (const name of Object.values(roleNames)) {
      const r = ctx.guild?.roles.cache.find((candidate) => candidate.name === name);
      if (r && target.roles.cache.has(r.id)) await target.roles.remove(r, ctx.t.reasons.revoke);
    }
    for (const agent of project.agents.values()) {
      if (agent.ownerId === user.id) agent.conn?.ws.close(4003, 'access revoked');
    }
    ctx.log('revoke', { project: p, user: user.id, tokens: count });
    await syncHiveMembers(ctx).catch((error) => ctx.log('members_error', { error: String(error) }));
    forgetUsage(ctx, user.id);
    await ephemeral(ctx.t.project.revoked(target.displayName, p, count));
  }
}

function inviteText(ctx: HubCtx, project: string, name: string, token: string): string {
  const url = ctx.options.publicUrl?.() ?? ctx.t.project.inviteUrlPlaceholder;
  return ctx.t.project.inviteText(project, name, url, token);
}

function agentsText(ctx: HubCtx, project: Project): string {
  const list = listing(project);
  const lead = ctx.store.lead(project.id);
  if (list.length === 0) return ctx.t.project.agentsEmpty(lead);
  return [
    ...list.map(
      (a) =>
        `${a.online ? '🟢' : '⚪'} **${a.name}**${a.name === lead ? ' 👂' : ''} · ${a.owner} · ${a.harness}${a.role ? ` · ${project.id}-dept-${a.role}` : ''}`,
    ),
    lead ? ctx.t.project.agentsLead : ctx.t.project.agentsNoLead,
  ].join('\n');
}

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,30}$/;
