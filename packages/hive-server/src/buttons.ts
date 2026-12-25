/** Routes Discord interactions (buttons, menus, forms) to the owning modules. */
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
import { onAskButton, onPermissionButton } from './questions.js';
import { agentFor } from './roster.js';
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
    // The channel where it was pressed may be deleted with the project: report in the button reply.
    await interaction.editReply({ content: await deleteProject(ctx, key) });
    return;
  }
  const closed = async () => {
    await interaction.reply({ content: ctx.t.common.closed, flags: MessageFlags.Ephemeral });
  };
  // Only the agent's owner answers: they alone manage their session (and its subscription).
  const ownerOnly = async (agent: AgentEntry): Promise<boolean> => {
    if (interaction.user.id === agent.ownerId) return true;
    await interaction.reply({
      content: ctx.t.common.ownerAnswers(agent.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return false;
  };

  if (kind === 'ask') return onAskButton(ctx, interaction, key, value);
  if (kind === 'perm') return onPermissionButton(ctx, interaction, key, value);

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
