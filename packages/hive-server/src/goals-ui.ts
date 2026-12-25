/** Budgeted tasks in Discord: cards, buttons, forms, lead proposals and budget events. */
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  type ButtonInteraction,
  type GuildMember,
  type ModalSubmitInteraction,
} from 'discord.js';
import { roundPct } from './i18n/index.js';
import type { ClientMessage, ManagedSessionInfo } from './wire.js';
import {
  checkGoal,
  goalLines,
  teamOf,
  migrateGoal,
  newGoal,
  observeCost,
  raiseBudget,
  type Goal,
  type GoalEvent,
} from './goals.js';
import { GRANT_OVER_MS } from './departments.js';
import { scheduleOffice } from './office-board.js';
import { agentFor, checkRef, goalOf, hostFor, leadOf } from './roster.js';
import { closeForGone, explainClosed } from './card-closing.js';
import { notice } from './delivery.js';
import { stopAgent } from './agent-control.js';
import { audit } from './discord-io.js';
import { isOperator } from './access.js';
import { forgetProposal, proposalOf, rememberClosed, rememberProposal } from './volatile.js';
import { type AgentEntry, type Project, live } from './hub-types.js';
import type { GoalProposal, HubCtx } from './hub-ctx.js';

/** New spending by the owner's agents in a project: check against their task budgets. */
export async function observeGoals(
  ctx: HubCtx,
  userId: string,
  projectId: string,
  sessions: ManagedSessionInfo[],
  usdPerPct?: number,
): Promise<void> {
  const goals = ctx.store.goals(projectId).filter((g) => g.ownerId === userId);
  for (const goal of goals) {
    const before = JSON.stringify(goal);
    migrateGoal(goal);
    if (usdPerPct) goal.usdPerPct = usdPerPct;
    for (const s of sessions)
      if (s.costUsd !== undefined && s.harness === 'claude')
        observeCost(goal, s.name, s.costUsd, s.usdPerPct);
    const events = checkGoal(goal);
    if (JSON.stringify(goal) !== before) ctx.store.putGoal(goal);
    if (events.length > 0)
      await goalEvents(ctx, goal, events).catch((error) =>
        ctx.log('goal_error', { error: String(error) }),
      );
    const project = ctx.projects.get(goal.project);
    if (project) scheduleOffice(ctx, project);
  }
}

function goalButtons(ctx: HubCtx, goal: Goal) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`goal:${goal.id}:add10`)
      .setLabel(ctx.t.goal.add10)
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`goal:${goal.id}:add20`)
      .setLabel(ctx.t.goal.add20)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`goal:${goal.id}:done`)
      .setLabel(ctx.t.goal.finish)
      .setStyle(ButtonStyle.Danger),
  );
}

function teamIn(goal: Goal, dept: string): string[] {
  const grant = goal.grants.find((g) => g.agent === dept && g.status === 'active');
  return grant ? teamOf(grant) : [dept];
}

async function goalEvents(ctx: HubCtx, goal: Goal, events: GoalEvent[]): Promise<void> {
  const project = ctx.projects.get(goal.project);
  if (!project) return;
  const channel = project.channels.decisions ?? project.channels.work;
  const lead = leadOf(ctx, project, goal.ownerId);
  for (const event of events) {
    if (event.kind === 'goal_warn') {
      await channel?.send({
        content: ctx.t.goal.warn(goal.title, roundPct(event.spent), goal.budgetPct, goal.ownerId),
        allowedMentions: { users: [goal.ownerId] },
      });
      notice(
        lead,
        `⚠️ Budget of the task "${goal.title}": ${roundPct(event.spent)}% of ${goal.budgetPct}% spent. Finish the main things, do not start new ones.`,
        goal.ownerId,
      );
    } else if (event.kind === 'goal_over') {
      for (const agent of project.agents.values())
        if (agent.ownerId === goal.ownerId && live(agent))
          stopAgent(agent, 'task budget', 'session');
      await channel?.send({
        content: ctx.t.goal.over(goal.title, goal.budgetPct, roundPct(event.spent), goal.ownerId),
        components: [goalButtons(ctx, goal)],
        allowedMentions: { users: [goal.ownerId] },
      });
      void audit(ctx, ctx.t.goal.audit.over(goal.title, project.id));
    } else if (event.kind === 'grant_warn') {
      const text = `⚠️ Department ${event.agent}: ~${roundPct(event.spent)}% of the ${event.pct}% grant spent.`;
      notice(lead, text, goal.ownerId);
      for (const name of teamIn(goal, event.agent))
        notice(
          project.agents.get(name),
          `${text} Finish the main things and report.`,
          goal.ownerId,
        );
    } else {
      for (const name of teamIn(goal, event.agent)) {
        const member = project.agents.get(name);
        if (member && live(member)) stopAgent(member, 'grant used up', 'session');
      }
      notice(
        lead,
        `⏸ Department ${event.agent} used up its grant (~${roundPct(event.spent)}% of ${event.pct}%) and is stopped. If more is needed: spawn_department with the same name and budget_pct as the extension; the owner approves. Without an extension within ${GRANT_OVER_MS / 60_000} minutes dis-hive closes the department.`,
        goal.ownerId,
      );
      await channel?.send({
        content: ctx.t.goal.grantOver(event.agent, event.pct, GRANT_OVER_MS / 60_000),
        allowedMentions: { parse: [] },
      });
    }
  }
}

/** Task card buttons: add budget, finish. */
export async function onGoalButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  id: string,
  action: string,
) {
  const goal = ctx.store.goals().find((g) => g.id === id);
  const project = goal ? ctx.projects.get(goal.project) : undefined;
  if (!goal || !project) {
    await interaction.reply({ content: ctx.t.goal.closed, flags: MessageFlags.Ephemeral });
    return;
  }
  if (interaction.user.id !== goal.ownerId) {
    await interaction.reply({
      content: ctx.t.common.goalOwner(goal.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const lead = leadOf(ctx, project, goal.ownerId);
  let result: string;
  if (action === 'done') {
    const working = goal.grants.filter((g) => g.status === 'active');
    goal.status = 'done';
    for (const grant of goal.grants)
      if (grant.status === 'active' || grant.status === 'pending') grant.status = 'closed';
    ctx.store.putGoal(goal);
    const by = interaction.user.username;
    for (const grant of working)
      ctx.desk.closeDept(project, goal.ownerId, grant.agent, teamOf(grant), true, 'goal_done', by);
    notice(
      lead,
      `🏁 The owner closed the task "${goal.title}". Deliver the result as one document. dis-hive closes the task's departments itself: they have 2 minutes to commit and report to you, then you get a summary. For a new task departments start again — propose_goal first, spawn_department after approval (the names can be the same).`,
      goal.ownerId,
    );
    result = ctx.t.goal.closedBy(interaction.user.username);
  } else {
    const add = action === 'add20' ? 20 : 10;
    const wasPaused = goal.status === 'paused';
    raiseBudget(goal, add);
    ctx.store.putGoal(goal);
    notice(
      lead,
      `💳 The budget of the task "${goal.title}" was raised to ${goal.budgetPct}% of the week.${wasPaused ? ' Work is allowed again — continue where you stopped.' : ''}`,
      goal.ownerId,
    );
    result = ctx.t.goal.raised(add, goal.budgetPct, interaction.user.username);
  }
  void audit(ctx, ctx.t.goal.audit.result(goal.title, result));
  scheduleOffice(ctx, project, 0);
  if (interaction.message.flags.has(MessageFlags.Ephemeral))
    await interaction.update({
      content: `${goalLines(goal, ctx.t).join('\n')}\n\n${result}`,
      components: [],
    });
  else
    await interaction.update({
      content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
      components: [],
    });
}

/** "Task" button in the office: your task and budget; with no task, how to open one. */
export async function onGoalOffice(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
): Promise<void> {
  const goal = goalOf(ctx, project.id, interaction.user.id);
  if (goal) {
    await interaction.reply({
      content: goalLines(goal, ctx.t).join('\n').slice(0, 1990),
      components: [goalButtons(ctx, goal)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.reply({
    content: ctx.t.goal.none,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`office:goalnew:${project.id}`)
          .setLabel(ctx.t.goal.openManual)
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

export async function onGoalManual(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
): Promise<void> {
  if (!(await isOperator(ctx, interaction.member as GuildMember | null, project.id))) {
    await interaction.reply({
      content: ctx.t.goal.membersOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(`goalform:${project.id}`)
      .setTitle(ctx.t.goal.formTitle)
      .addLabelComponents(
        new LabelBuilder()
          .setLabel(ctx.t.goal.formTitleField)
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('title')
              .setStyle(TextInputStyle.Short)
              .setMaxLength(100)
              .setRequired(true),
          ),
        budgetLabel(ctx, '30'),
        new LabelBuilder()
          .setLabel(ctx.t.goal.formBrief)
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('brief')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(1500)
              .setRequired(false),
          ),
      ),
  );
}

function budgetLabel(ctx: HubCtx, value: string): LabelBuilder {
  return new LabelBuilder()
    .setLabel(ctx.t.goal.budgetLabel)
    .setDescription(ctx.t.goal.budgetHint)
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId('budget')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(5)
        .setValue(value)
        .setRequired(true),
    );
}

function parseBudget(raw: string): number | undefined {
  const budget = Number(raw.replace(',', '.').replace('%', '').trim());
  return Number.isFinite(budget) && budget >= 1 && budget <= 100
    ? Math.round(budget * 10) / 10
    : undefined;
}

/** Open a task: save, tell the lead (who manages the budget), log it. */
function createGoal(
  ctx: HubCtx,
  project: Project,
  owner: { id: string; name: string },
  fields: { title: string; brief: string; budgetPct: number },
  fromLead: boolean,
): Goal {
  const goal = newGoal({
    id: randomUUID().slice(0, 8),
    project: project.id,
    ownerId: owner.id,
    ownerName: owner.name,
    ...fields,
  });
  // Baseline is the agents' spending at open time: the past does not count toward the budget.
  const host = hostFor(project, owner.id)?.host;
  if (host?.usdPerPct) goal.usdPerPct = host.usdPerPct;
  for (const s of host?.sessions ?? [])
    if (s.costUsd !== undefined && s.harness === 'claude')
      observeCost(goal, s.name, s.costUsd, s.usdPerPct);
  ctx.store.putGoal(goal);
  notice(
    leadOf(ctx, project, goal.ownerId),
    [
      fromLead
        ? `✅ The owner approved the super-grant "${goal.title}": ${goal.budgetPct}% of the weekly Claude limit for everything (you and the departments).`
        : `🎯 The owner opened the task "${goal.title}". The budget is ${goal.budgetPct}% of the weekly Claude limit for everything (you and the departments).`,
      !fromLead && goal.brief ? `Spec: ${goal.brief}` : '',
      "dis-hive counts the spending from your agents' costs, not from the account-wide weekly percentage: do not check against it and do not set timers on it; you get a message at 80% and 100%. You manage the budget: a department only through spawn_department with budget_pct and a reason, the owner approves. Departments hand you results as documents; you check them and take them to the owner for review (request_review). Chat is short and rare; details go to publish_doc with screenshots and comparisons.",
    ]
      .filter(Boolean)
      .join('\n'),
    goal.ownerId,
  );
  void audit(ctx, ctx.t.goal.audit.opened(goal.title, goal.budgetPct, goal.ownerName, project.id));
  scheduleOffice(ctx, project, 500);
  return goal;
}

export async function onGoalForm(
  ctx: HubCtx,
  interaction: ModalSubmitInteraction,
  projectId: string,
): Promise<void> {
  const project = ctx.projects.get(projectId);
  if (!project) return;
  const budget = parseBudget(interaction.fields.getTextInputValue('budget'));
  if (budget === undefined) {
    await interaction.reply({
      content: ctx.t.goal.budgetInvalid,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (goalOf(ctx, project.id, interaction.user.id)) {
    await interaction.reply({
      content: ctx.t.goal.alreadyOpen,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const member = interaction.member as GuildMember | null;
  const goal = createGoal(
    ctx,
    project,
    { id: interaction.user.id, name: member?.displayName ?? interaction.user.username },
    {
      title: interaction.fields.getTextInputValue('title').trim(),
      brief: interaction.fields.getTextInputValue('brief').trim(),
      budgetPct: budget,
    },
    false,
  );
  await interaction.reply({
    content: ctx.t.goal.opened(goal.title, goal.budgetPct),
    flags: MessageFlags.Ephemeral,
  });
}

/** The lead assembled a task from talking with the owner: a super-grant card for approval. */
export async function proposeGoal(
  ctx: HubCtx,
  project: Project,
  agent: AgentEntry,
  msg: Extract<ClientMessage, { t: 'goal' }>,
): Promise<string | undefined> {
  const leadName = ctx.store.lead(project.id);
  if (agent.name !== leadName)
    return `the super-grant is proposed by the project lead (${leadName ?? 'not set'})`;
  const open = goalOf(ctx, project.id, agent.ownerId);
  if (open)
    return `the task "${open.title}" is already open (${open.budgetPct}%): the owner adds budget with the Task button in the office, and a new task starts after this one is finished`;
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) return 'the project has no channel';
  const key = randomUUID().slice(0, 8);
  rememberProposal(ctx, key, {
    project: project.id,
    agent: agent.name,
    owner: agent.ownerId,
    title: msg.title,
    summary: msg.summary,
    budgetPct: msg.budgetPct,
  });
  const plan = msg.plan ? ctx.t.goal.proposalPlan(msg.plan) : '';
  const links = msg.links.length > 0 ? `\n${msg.links.map((l) => `• ${l}`).join('\n')}` : '';
  await channel.send({
    content: ctx.t.goal
      .proposal(agent.name, msg.title, msg.budgetPct, agent.ownerId, msg.summary, plan, links)
      .slice(0, 1990),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`gp:${key}:ok`)
          .setLabel(ctx.t.goal.approveBudget(msg.budgetPct))
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`gp:${key}:edit`)
          .setLabel(ctx.t.goal.otherBudget)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`gp:${key}:no`)
          .setLabel(ctx.t.goal.notThat)
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    allowedMentions: { users: [agent.ownerId] },
  });
  void audit(ctx, ctx.t.goal.audit.proposed(agent.name, msg.title, msg.budgetPct));
  return undefined;
}

/** Task proposal and its lead; if missing, the presser is told why and we return `undefined`. */
async function openProposal(
  ctx: HubCtx,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  key: string,
): Promise<{ proposal: GoalProposal; agent: AgentEntry } | undefined> {
  const proposal = proposalOf(ctx, key);
  if (!proposal || !ctx.projects.has(proposal.project)) {
    await explainClosed(ctx, interaction, key);
    return undefined;
  }
  const check = checkRef(ctx, proposal);
  if ('why' in check) {
    if (proposal.owner && interaction.user.id !== proposal.owner) {
      await interaction.reply({
        content: ctx.t.common.proposalOwner(`<@${proposal.owner}>`),
        flags: MessageFlags.Ephemeral,
      });
      return undefined;
    }
    forgetProposal(ctx, key);
    await closeForGone(ctx, interaction, key, proposal.agent, check.why);
    return undefined;
  }
  if (interaction.user.id !== check.agent.ownerId) {
    await interaction.reply({
      content: ctx.t.common.proposalOwner(check.agent.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return undefined;
  }
  return { proposal, agent: check.agent };
}

export async function onGoalProposalButton(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  key: string,
  action: string,
): Promise<void> {
  const open = await openProposal(ctx, interaction, key);
  if (!open) return;
  const { proposal } = open;
  if (action === 'ok') {
    await acceptGoalProposal(ctx, interaction, key, proposal.budgetPct, '');
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(`gpform:${key}:${action === 'edit' ? 'edit' : 'no'}`)
      .setTitle(action === 'edit' ? ctx.t.goal.modalEdit : ctx.t.goal.modalNo)
      .addLabelComponents(
        ...(action === 'edit' ? [budgetLabel(ctx, String(proposal.budgetPct))] : []),
        new LabelBuilder()
          .setLabel(action === 'edit' ? ctx.t.goal.commentLead : ctx.t.goal.commentFix)
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('comment')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(1500)
              .setRequired(action !== 'edit'),
          ),
      ),
  );
}

export async function onGoalProposalForm(
  ctx: HubCtx,
  interaction: ModalSubmitInteraction,
  key: string,
  action: string,
): Promise<void> {
  const open = await openProposal(ctx, interaction, key);
  if (!open) return;
  const { proposal, agent } = open;
  const comment = interaction.fields.getTextInputValue('comment').trim();
  if (action === 'edit') {
    const budget = parseBudget(interaction.fields.getTextInputValue('budget'));
    if (budget === undefined) {
      await interaction.reply({
        content: ctx.t.goal.budgetInvalid,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await acceptGoalProposal(ctx, interaction, key, budget, comment);
    return;
  }
  forgetProposal(ctx, key);
  rememberClosed(ctx, key, { why: 'answered', agent: agent.name, by: interaction.user.username });
  notice(
    agent,
    `↩️ The owner did not approve the task "${proposal.title}": ${comment}\nFix it and propose again (propose_goal).`,
    agent.ownerId,
  );
  const result = ctx.t.goal.sentBack(interaction.user.username, comment);
  if (interaction.isFromMessage())
    await interaction.update({
      content: `${interaction.message.content}\n\n${result}`.slice(0, 1990),
      components: [],
    });
  else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
}

async function acceptGoalProposal(
  ctx: HubCtx,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  key: string,
  budgetPct: number,
  comment: string,
): Promise<void> {
  const proposal = proposalOf(ctx, key);
  const agent = agentFor(ctx, proposal);
  const project = proposal ? ctx.projects.get(proposal.project) : undefined;
  if (!proposal || !agent || !project) return;
  forgetProposal(ctx, key);
  rememberClosed(ctx, key, { why: 'answered', agent: agent.name, by: interaction.user.username });
  if (goalOf(ctx, project.id, agent.ownerId)) {
    await interaction.reply({
      content: ctx.t.goal.alreadyOpenShort,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const goal = createGoal(
    ctx,
    project,
    { id: agent.ownerId, name: agent.ownerName },
    { title: proposal.title, brief: proposal.summary, budgetPct },
    true,
  );
  if (comment) notice(agent, `The owner's comment on the task: ${comment}`, agent.ownerId);
  const result = ctx.t.goal.accepted(goal.budgetPct, interaction.user.username, comment);
  if (interaction.isButton() || interaction.isFromMessage())
    await interaction.update({
      content: `${interaction.message?.content ?? ''}\n\n${result}`.slice(0, 1990),
      components: [],
    });
  else await interaction.reply({ content: result, flags: MessageFlags.Ephemeral });
}
