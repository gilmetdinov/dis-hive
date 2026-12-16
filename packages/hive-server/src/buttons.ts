/** Маршрутизация взаимодействий Discord: кнопки, меню и формы — к модулям-владельцам. */
import {
  MessageFlags,
  type ButtonInteraction,
  type GuildMember,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import {
  onAgentControl,
  onEffort,
  onPrune,
  onRigButton,
  showPeek,
  stopAgent,
  stopMine,
} from './agent-control.js';
import { onReviewButton, onReviewForm } from './docs-review.js';
import { decideGrant } from './grants.js';
import {
  onGoalButton,
  onGoalForm,
  onGoalManual,
  onGoalOffice,
  onGoalProposalButton,
  onGoalProposalForm,
} from './goals-ui.js';
import { onLimitsButton } from './limits-panel.js';
import { onLaunchButton, onLaunchForm, onLaunchPick, onManage } from './launch.js';
import { onOfficeDetails } from './office-board.js';
import { isAdmin } from './access.js';
import { deleteProject } from './guild-setup.js';
import { askOf, forgetAsk, forgetPermission, permissionOf } from './volatile.js';
import { agentFor } from './roster.js';
import { send } from './delivery.js';
import { audit } from './discord-io.js';
import type { AgentEntry } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export async function onButton(ctx: HubCtx, interaction: ButtonInteraction): Promise<void> {
  if (interaction.customId.startsWith('ctl:')) return onAgentControl(ctx, interaction);
  if (interaction.customId.startsWith('rig:')) return onRigButton(ctx, interaction);
  {
    const [kind = '', key = '', value = ''] = interaction.customId.split(':');
    if (kind === 'rev') return onReviewButton(ctx, interaction, key, value);
    if (kind === 'gr') return decideGrant(ctx, interaction, key, value === 'ok');
    if (kind === 'goal') return onGoalButton(ctx, interaction, key, value);
    if (kind === 'gp') return onGoalProposalButton(ctx, interaction, key, value);
    if (kind === 'wt') return ctx.desk.onWorktreeButton(interaction, key, value);
  }
  if (interaction.customId === 'limits:show' || interaction.customId === 'limits:hide')
    return onLimitsButton(ctx, interaction);
  if (interaction.customId.startsWith('office:')) {
    const [, what = '', projectId = ''] = interaction.customId.split(':');
    const project = ctx.projects.get(projectId);
    if (!project) return;
    if (what === 'stopall') return stopMine(ctx, interaction, projectId);
    if (what === 'launch') return onLaunchButton(ctx, interaction, project);
    if (what === 'goal') return onGoalOffice(ctx, interaction, project);
    if (what === 'goalnew') return onGoalManual(ctx, interaction, project);
    if (what === 'manage') return onManage(ctx, interaction, project);
    if (what === 'prune') return onPrune(ctx, interaction, project, false);
    if (what === 'pruneyes') return onPrune(ctx, interaction, project, true);
    if (what === 'details') return onOfficeDetails(ctx, interaction, project);
    return;
  }
  const [kind, key, value] = interaction.customId.split(':');
  if (!key || value === undefined) return;
  if (kind === 'pdel') {
    if (!isAdmin(ctx, interaction.member as GuildMember | null)) return;
    if (value !== 'yes') {
      await interaction.update({ content: ctx.t.project.deleteCancelled, components: [] });
      return;
    }
    await interaction.update({ content: ctx.t.project.deleting(key), components: [] });
    // Канал, где нажали, может быть удалён вместе с проектом — итог пишем в ответ на кнопку.
    await interaction.editReply({ content: await deleteProject(ctx, key) });
    return;
  }
  const closed = async () => {
    await interaction.reply({ content: ctx.t.common.closed, flags: MessageFlags.Ephemeral });
  };
  // Отвечает только владелец агента: чужой сессией (и её подпиской) распоряжается он сам.
  const ownerOnly = async (agent: AgentEntry): Promise<boolean> => {
    if (interaction.user.id === agent.ownerId) return true;
    await interaction.reply({
      content: ctx.t.common.ownerAnswers(agent.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return false;
  };

  if (kind === 'ask') {
    const ask = askOf(ctx, key);
    const agent = agentFor(ctx, ask);
    if (!ask || !agent) return closed();
    if (!(await ownerOnly(agent))) return;
    const answer = ask.options[Number(value)] ?? '';
    forgetAsk(ctx, key);
    send(agent.conn, {
      t: 'answer',
      agent: agent.name,
      askId: ask.askId,
      answer,
      author: interaction.user.username,
    });
    await interaction.update({
      content: `${interaction.message.content}\n\n${ctx.t.ask.answered(answer, interaction.user.username)}`,
      components: [],
    });
    return;
  }

  if (kind === 'perm') {
    const request = permissionOf(ctx, key);
    const agent = agentFor(ctx, request);
    if (!request || !agent) return closed();
    if (!(await ownerOnly(agent))) return;
    forgetPermission(ctx, key);
    const allow = value === 'allow';
    send(agent.conn, {
      t: 'verdict',
      agent: agent.name,
      requestId: request.requestId,
      behavior: allow ? 'allow' : 'deny',
      by: interaction.user.username,
    });
    ctx.log('permission', { agent: agent.name, tool: request.tool, allow });
    void audit(
      ctx,
      ctx.t.permission.audit(allow, agent.name, request.tool, interaction.user.username),
    );
    await interaction.update({
      content: `${interaction.message.content.split('\n-#')[0]}\n${(allow ? ctx.t.permission.allowed : ctx.t.permission.denied)(interaction.user.username)}`,
      components: [],
    });
    return;
  }

  if (kind === 'stop') {
    const agent = agentFor(ctx, { project: key, agent: value });
    if (!agent) return closed();
    if (!(await ownerOnly(agent))) return;
    stopAgent(agent, interaction.user.username, 'session');
    await interaction.reply({ content: ctx.t.ctl.stopSentTo(agent.name) });
  }
}

export async function onModal(ctx: HubCtx, interaction: ModalSubmitInteraction): Promise<void> {
  const [kind, projectId = '', harness = 'claude', model = ''] = interaction.customId.split(':');
  if (kind === 'goalform') return onGoalForm(ctx, interaction, projectId);
  if (kind === 'gpform') return onGoalProposalForm(ctx, interaction, projectId, harness);
  if (kind === 'revform')
    return onReviewForm(ctx, interaction, projectId, harness === 'redo' ? 'redo' : 'no');
  if (kind !== 'launchform') return;
  return onLaunchForm(ctx, interaction, projectId, harness, model);
}

export async function onSelect(
  ctx: HubCtx,
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const [kind, action, projectId = ''] = interaction.customId.split(':');
  if (kind === 'launchpick') {
    const project = ctx.projects.get(action ?? '');
    if (project) await onLaunchPick(ctx, interaction, project);
    return;
  }
  if (kind === 'effort') {
    await onEffort(ctx, interaction, action ?? '', projectId);
    return;
  }
  if (kind !== 'office' || action !== 'peek') return;
  const project = ctx.projects.get(projectId);
  if (!project) return;
  await showPeek(ctx, interaction, project, interaction.values[0] ?? '');
}
