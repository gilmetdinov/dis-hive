/** Запуск агентов из офиса: выбор, форма, «Управление». */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  type ButtonInteraction,
  type GuildMember,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { renderCode } from './i18n/index.js';
import { effortSchema, type HostInfo, type LaunchRequest } from './wire.js';
import { isOperator } from './access.js';
import { hostFor, offlineOf, rigOf } from './roster.js';
import { controlConn } from './agent-control.js';
import { audit } from './discord-io.js';
import { scheduleOffice } from './office-board.js';
import type { Project } from './hub-types.js';
import { effortMenu } from './agent-buttons.js';
import type { HubCtx } from './hub-ctx.js';

/** Почему на компьютере человека нельзя запускать агентов — словами языка сервера. */
function hostWhy(ctx: HubCtx, info: HostInfo): string {
  const text = info.whyCode
    ? renderCode(ctx.t.codes, info.whyCode.code, info.whyCode.params)
    : undefined;
  return text ?? info.why ?? ctx.t.launch.noTmux;
}

/** «Запустить агента»: выбор, кого запускать (новый или выключенный). */
export async function onLaunchButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
): Promise<void> {
  if (!(await isOperator(ctx, interaction.member as GuildMember | null, project.id))) {
    await interaction.reply({
      content: ctx.t.launch.membersOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const host = hostFor(project, interaction.user.id);
  if (!host) {
    await interaction.reply({
      content: ctx.t.launch.noHost,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!host.host.info.canLaunch) {
    await interaction.reply({
      content: ctx.t.launch.unavailable(hostWhy(ctx, host.host.info)),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const stopped = host.host.sessions.filter((s) => !s.running).slice(0, 10);
  const options = [
    { label: 'Claude Fable', value: 'claude:fable', description: ctx.t.launch.options.fable },
    { label: 'Claude Opus', value: 'claude:opus', description: ctx.t.launch.options.opus },
    { label: 'Claude Sonnet', value: 'claude:sonnet', description: ctx.t.launch.options.sonnet },
    { label: 'Claude Haiku', value: 'claude:haiku', description: ctx.t.launch.options.haiku },
    { label: 'Codex (ChatGPT)', value: 'codex:', description: ctx.t.launch.options.codex },
    ...stopped.map((s) => ({
      label: ctx.t.launch.options.again(s.name).slice(0, 100),
      value: `again:${s.name}`,
      description: ctx.t.launch.options.againHint,
    })),
  ];
  await interaction.reply({
    content: ctx.t.launch.prompt,
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`launchpick:${project.id}`)
          .setPlaceholder(ctx.t.launch.placeholder)
          .addOptions(options),
      ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

export async function onLaunchPick(
  ctx: HubCtx,
  interaction: StringSelectMenuInteraction,
  project: Project,
): Promise<void> {
  const value = interaction.values[0] ?? '';
  const host = hostFor(project, interaction.user.id);
  if (!host) {
    await interaction.update({
      content: ctx.t.launch.hostGone,
      components: [],
    });
    return;
  }
  if (value.startsWith('again:')) {
    const name = value.slice('again:'.length);
    await interaction.update({ content: ctx.t.launch.enabling(name), components: [] });
    const result = await controlConn(ctx, host.conn, name, 'launch', interaction.user.username, {
      target: JSON.stringify({ name, harness: 'claude' }),
      timeoutMs: 60_000,
    });
    void audit(
      ctx,
      ctx.t.launch.auditEnable(
        name,
        interaction.user.username,
        result.ok ? ctx.t.ctl.audit.ok : result.text,
      ),
    );
    await interaction.editReply({
      content: result.ok ? ctx.t.launch.enabled(result.text) : ctx.t.ctl.failed(result.text),
    });
    scheduleOffice(ctx, project, 1000);
    return;
  }
  const [harness = 'claude', model = ''] = value.split(':');
  const lead = ctx.store.lead(project.id);
  const names = new Set([...project.agents.keys(), ...host.host.sessions.map((s) => s.name)]);
  let suggestion = lead ? (harness === 'codex' ? 'codex' : 'helper') : 'lead';
  for (let n = 2; names.has(suggestion); n += 1)
    suggestion = `${suggestion.replace(/-\d+$/, '')}-${n}`;
  const modal = new ModalBuilder()
    .setCustomId(`launchform:${project.id}:${harness}:${model}`)
    .setTitle(ctx.t.launch.formTitle)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(ctx.t.launch.formName)
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('name')
            .setStyle(TextInputStyle.Short)
            .setMinLength(2)
            .setMaxLength(40)
            .setValue(suggestion)
            .setRequired(true),
        ),
      new LabelBuilder().setLabel(ctx.t.launch.formCwd).setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('cwd')
          .setStyle(TextInputStyle.Short)
          .setMaxLength(500)
          .setPlaceholder('/Users/me/projects/game')
          .setValue(host.host.info.cwd ?? '')
          .setRequired(!host.host.info.cwd),
      ),
      new LabelBuilder()
        .setLabel(ctx.t.effort.formLabel)
        .setDescription(ctx.t.effort.formHint)
        .setStringSelectMenuComponent(
          effortMenu(ctx.t, 'effort', harness === 'codex').setRequired(false),
        ),
      new LabelBuilder()
        .setLabel(ctx.t.launch.formTask)
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('task')
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(2000)
            .setRequired(false),
        ),
    );
  await interaction.showModal(modal);
}

/** Форма «Запустить агента»: имя, папка, эффорт, задача → сервису запуска. */
export async function onLaunchForm(
  ctx: HubCtx,
  interaction: ModalSubmitInteraction,
  projectId: string,
  harness: string,
  model: string,
): Promise<void> {
  const project = ctx.projects.get(projectId);
  const host = project ? hostFor(project, interaction.user.id) : undefined;
  if (!project || !host) {
    await interaction.reply({
      content: ctx.t.launch.hostGone,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const name = interaction.fields.getTextInputValue('name').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(name)) {
    await interaction.reply({
      content: ctx.t.launch.nameInvalid(name),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (project.agents.get(name)?.conn) {
    await interaction.reply({
      content: ctx.t.launch.alreadyRunning(name),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const isLead = !ctx.store.lead(project.id);
  const effort = effortSchema.safeParse(interaction.fields.getStringSelectValues('effort')[0]);
  const request: LaunchRequest = {
    name,
    harness: harness === 'codex' ? 'codex' : 'claude',
    ...(model ? { model } : {}),
    ...(effort.success ? { effort: effort.data } : {}),
    lead: isLead,
    ...(interaction.fields.getTextInputValue('cwd').trim()
      ? { cwd: interaction.fields.getTextInputValue('cwd').trim() }
      : {}),
    ...(interaction.fields.getTextInputValue('task').trim()
      ? { task: interaction.fields.getTextInputValue('task').trim() }
      : {}),
  };
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await controlConn(ctx, host.conn, name, 'launch', interaction.user.username, {
    target: JSON.stringify(request),
    timeoutMs: 60_000,
  });
  if (result.ok && isLead) ctx.store.setLead(project.id, name);
  void audit(
    ctx,
    ctx.t.launch.audit(
      name,
      `${harness}${model ? ` ${model}` : ''}${effort.success ? ` ${effort.data}` : ''}`,
      interaction.user.username,
      result.ok ? ctx.t.ctl.audit.ok : result.text,
    ),
  );
  await interaction.editReply(
    result.ok
      ? ctx.t.launch.started(
          name,
          result.text,
          isLead,
          project.channels.decisions
            ? `<#${project.channels.decisions.id}>`
            : ctx.t.channels.decisions,
        )
      : ctx.t.ctl.failed(result.text),
  );
  scheduleOffice(ctx, project, 1000);
}

/** «Управление»: действия, которые что-то останавливают, — с объяснением. */
export async function onManage(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
): Promise<void> {
  const lines: string[] = [ctx.t.manage.interruptInfo];
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`office:stopall:${project.id}`)
      .setLabel(ctx.t.manage.interrupt)
      .setStyle(ButtonStyle.Secondary),
  ];
  const offline = offlineOf(ctx, project, interaction.user.id);
  if (offline.length > 0) {
    lines.push(ctx.t.manage.pruneInfo(offline.join(', ').slice(0, 600)));
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`office:prune:${project.id}`)
        .setLabel(ctx.t.manage.prune(offline.length))
        .setStyle(ButtonStyle.Danger),
    );
  }
  const rig = rigOf(project);
  if (rig) {
    const running = rig.rig.running > 0;
    if (running) {
      lines.push(ctx.t.manage.rigRestartInfo(rig.rig.name), ctx.t.manage.rigDownInfo(rig.rig.name));
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`rig:${project.id}:rig_restart`)
          .setLabel(ctx.t.manage.rigRestart(rig.rig.name))
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`rig:${project.id}:rig_down`)
          .setLabel(ctx.t.manage.rigDown(rig.rig.name))
          .setStyle(ButtonStyle.Danger),
      );
    } else {
      lines.push(ctx.t.manage.rigUpInfo(rig.rig.name));
      buttons.push(
        new ButtonBuilder()
          .setCustomId(`rig:${project.id}:rig_up`)
          .setLabel(ctx.t.office.rigStart(rig.rig.name))
          .setStyle(ButtonStyle.Primary),
      );
    }
  }
  lines.push('', ctx.t.manage.footer);
  await interaction.reply({
    content: lines.join('\n'),
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)],
    flags: MessageFlags.Ephemeral,
  });
}
