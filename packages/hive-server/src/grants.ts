/** Department grants: the lead's request, the owner's decision, launching the members. */
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from 'discord.js';
import { roundPct } from './i18n/index.js';
import { MAX_TEAM, effortSchema, type ClientMessage, type LaunchRequest } from './wire.js';
import {
  approveGrant,
  freePct,
  grantSpent,
  teamBrief,
  teamNames,
  teamOf,
  type DeptGrant,
  goalSpent,
  type Goal,
} from './goals.js';
import { deptKey } from './departments.js';
import { goalOf, hostFor, leadOf, presentIn } from './roster.js';
import { audit } from './discord-io.js';
import { scheduleOffice } from './office-board.js';
import { notice } from './delivery.js';
import { controlConn } from './agent-control.js';
import { type AgentEntry, type Project, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export async function requestGrant(
  ctx: HubCtx,
  project: Project,
  agent: AgentEntry,
  msg: Extract<ClientMessage, { t: 'grant' }>,
): Promise<string | undefined> {
  const leadName = ctx.store.lead(project.id);
  if (agent.name !== leadName)
    return `grants for departments are requested by the project lead (${leadName ?? 'not set'}): tell it whom to start and why`;
  const goal = goalOf(ctx, project.id, agent.ownerId);
  if (!goal)
    return 'there is no approved task with a budget: call propose_goal first (task, plan, budget from your talk with the owner) — departments do not start without it';
  if (goal.status === 'paused')
    return 'the task budget is used up — waiting for the owner to decide';
  const free = freePct(goal);
  if (msg.pct > free)
    return `the task budget has ${roundPct(free)}% free but you ask for ${msg.pct}%: ask for less or ask the owner to add budget`;
  const existing = goal.grants.find(
    (g) => g.agent === msg.name && (g.status === 'active' || g.status === 'pending'),
  );
  if (existing?.status === 'pending')
    return `the request for ${msg.name} is already waiting for approval`;
  if (existing?.requestPct) return `the extension for ${msg.name} is already waiting for approval`;
  if (msg.name === leadName) return 'the lead needs no grant: it spends from the task budget';
  const namesake = project.agents.get(msg.name);
  if (namesake && namesake.ownerId !== agent.ownerId)
    return `the agent ${msg.name} belongs to ${namesake.ownerName}, only its owner can grant it: pick another name`;
  // The department exists (left from a past task): it gets the grant, in the same conversation.
  const present = presentIn(ctx, project, msg.name, agent.ownerId);
  // Closed members don't count (their spend stays in the grant); service offline: trust the grant.
  const current =
    existing && !hostFor(project, agent.ownerId)
      ? teamOf(existing)
      : present.filter((name) => !existing || teamOf(existing).includes(name));
  const size = msg.sessions ?? msg.parts?.length ?? current.length;
  if (size === 0)
    return `how many members does department ${msg.name} have? Repeat the request with the sessions parameter (number of sessions, 1-${MAX_TEAM}) as in the approved plan; parts is an array of strings, who starts with what (optional). The parameters are new: if you do not see them in the spawn_department description, pass them anyway`;
  if (size < current.length)
    return `department ${msg.name} already has ${memberCount(current.length)}: close the extras first (retire_department with the member's name)`;
  const held = new Set([
    ...project.agents.keys(),
    ...[...(project.hosts?.values() ?? [])].flatMap((h) => h.sessions.map((x) => x.name)),
    ...ctx.store
      .goals(project.id)
      .flatMap((g) =>
        g.grants
          .filter((x) => x.status === 'active' || x.status === 'pending')
          .flatMap((x) => [x.agent, ...teamOf(x), ...(x.requestMembers ?? [])]),
      ),
  ]);
  const team = teamNames(msg.name, size, current, (name) => held.has(name));
  const joining = team.filter((name) => !current.includes(name));
  // In a top-up the lead describes parts for new members only: put them in the newcomers' places.
  const parts =
    msg.parts && existing && msg.parts.length <= joining.length
      ? [...teamOf(existing).map(() => ''), ...msg.parts]
      : msg.parts;
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) return 'the project has no channel';
  const key = randomUUID().slice(0, 8);
  let what: string;
  if (existing) {
    existing.key = key;
    existing.requestPct = msg.pct;
    existing.reason = msg.reason;
    if (joining.length > 0) {
      existing.requestMembers = joining;
      if (msg.brief) existing.brief = msg.brief;
    }
    if (parts) existing.parts = parts;
    what = ctx.t.grant.extension(
      msg.pct,
      msg.name,
      existing.pct,
      roundPct(grantSpent(goal, existing)),
      joining.length
        ? ctx.t.grant.extensionJoining(ctx.t.office.people(joining.length), team.length)
        : '',
    );
  } else {
    const model = msg.model ?? 'sonnet';
    goal.grants.push({
      key,
      agent: msg.name,
      members: team,
      hired: joining,
      pct: msg.pct,
      model,
      ...(msg.role ? { role: msg.role } : {}),
      ...(msg.effort ? { effort: msg.effort } : {}),
      ...(msg.brief ? { brief: msg.brief } : {}),
      ...(parts ? { parts } : {}),
      reason: msg.reason,
      requestedBy: agent.name,
      status: 'pending',
    });
    const crew = ctx.t.office.people(team.length);
    what =
      joining.length === 0
        ? ctx.t.grant.existing(msg.pct, msg.name, crew)
        : ctx.t.grant.fresh(msg.name, crew, model, msg.effort ?? '', msg.pct);
  }
  ctx.store.putGoal(goal);
  const split = existing
    ? ''
    : (parts ?? []).map((part, i) => `\n· ${team[i] ?? ''}: ${part.slice(0, 120)}`).join('');
  const brief =
    !existing && msg.brief
      ? ctx.t.grant.briefLabel(msg.brief.slice(0, split ? 350 : 700), split)
      : '';
  await channel.send({
    content: ctx.t.grant
      .card(
        agent.name,
        what,
        goal.title,
        goal.ownerId,
        msg.reason,
        brief,
        roundPct(free),
        goal.budgetPct,
        roundPct(goalSpent(goal)),
      )
      .slice(0, 1990),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`gr:${key}:ok`)
          .setLabel(ctx.t.grant.approve)
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`gr:${key}:no`)
          .setLabel(ctx.t.grant.deny)
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    allowedMentions: { users: [goal.ownerId] },
  });
  void audit(ctx, ctx.t.grant.audit.requested(agent.name, what.replace(/\*/g, ''), project.id));
  scheduleOffice(ctx, project);
  return undefined;
}

/** The owner answered a grant request. */
export async function decideGrant(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  key: string,
  approve: boolean,
): Promise<void> {
  const goal = ctx.store.goals().find((g) => g.grants.some((x) => x.key === key));
  const grant = goal?.grants.find((x) => x.key === key);
  const project = goal ? ctx.projects.get(goal.project) : undefined;
  // Grant is closed (task finished, department closed or closing): nothing to approve.
  if (
    !goal ||
    !grant ||
    !project ||
    (grant.status !== 'pending' && grant.status !== 'active') ||
    ctx.desk.closer.closing(project.id).has(deptKey(goal.ownerId, grant.agent))
  ) {
    await interaction.reply({ content: ctx.t.grant.closed, flags: MessageFlags.Ephemeral });
    return;
  }
  if (interaction.user.id !== goal.ownerId) {
    await interaction.reply({
      content: ctx.t.common.goalOwner(goal.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const by = interaction.user.username;
  const lead = leadOf(ctx, project, goal.ownerId);
  const extension = grant.status === 'active';
  if (!approve) {
    if (extension) {
      delete grant.requestPct;
      delete grant.requestMembers;
    } else grant.status = 'denied';
    ctx.store.putGoal(goal);
    notice(
      lead,
      `❌ The owner declined ${extension ? `the extension for department ${grant.agent}` : `department ${grant.agent}`}. Make do with the current team or propose another plan.`,
      goal.ownerId,
    );
    await interaction.update({
      content: `${interaction.message.content}\n\n${ctx.t.grant.denied(by)}`.slice(0, 1990),
      components: [],
    });
    scheduleOffice(ctx, project, 0);
    return;
  }
  const added = grant.requestPct ?? 0;
  const joining = grant.requestMembers ?? [];
  approveGrant(goal, key);
  ctx.store.putGoal(goal);
  await interaction.update({
    content: `${interaction.message.content}\n\n${ctx.t.grant.approved(by)}`.slice(0, 1990),
    components: [],
  });
  const leadName = lead?.name ?? ctx.store.lead(project.id) ?? 'lead';
  if (extension) {
    const news = joining.length
      ? ` Joining the department: ${joining.join(', ')} — bring them up to speed and split the work again.`
      : '';
    for (const name of teamOf(grant))
      if (!joining.includes(name))
        notice(
          project.agents.get(name),
          `💳 Grant extended: +${added}% (${grant.pct}% of the week in total). You can continue.${news}`,
          goal.ownerId,
        );
  }
  // Start or notify: for a top-up, only the new members.
  const failed: string[] = [];
  const team = extension ? joining : teamOf(grant);
  const started = await Promise.all(
    team.map(async (name) => {
      const intro = teamBrief(grant, name, leadName, goal.title);
      const task = `${(grant.brief ?? '').slice(0, 4000)}\n\n${intro}`.trim();
      const result = await startMember(ctx, project, goal, grant, name, task, by);
      if (!result.ok) failed.push(`${name}: ${result.text}`);
      return result.ok;
    }),
  );
  const up = started.filter(Boolean).length;
  notice(
    lead,
    [
      extension
        ? `✅ Department ${grant.agent} got +${added}% (${grant.pct}% in total).`
        : `✅ The owner approved department ${grant.agent}: grant ${grant.pct}%, ${memberCount(teamOf(grant).length)} (${teamOf(grant).join(', ')}).`,
      up > 0 ? `In about half a minute they are online: ${up} of ${team.length}.` : '',
      team.length > 1 || extension
        ? `To write to the whole department: send_to_agent to="${grant.agent}".`
        : '',
      failed.length > 0 ? `⚠️ Failed to start — ${failed.join('; ')}` : '',
    ]
      .filter(Boolean)
      .join(' '),
    goal.ownerId,
  );
  void audit(
    ctx,
    ctx.t.grant.audit.approved(grant.agent, grant.pct, by, teamOf(grant).length, failed.join('; ')),
  );
  scheduleOffice(ctx, project, 1000);
}

/** Department member: a live one gets the assignment as a message, the host starts the rest. */
async function startMember(
  ctx: HubCtx,
  project: Project,
  goal: Goal,
  grant: DeptGrant,
  name: string,
  task: string,
  by: string,
): Promise<{ ok: boolean; text: string }> {
  const present = project.agents.get(name);
  const brief = `💳 The owner approved your grant. Task:\n${task}`;
  if (present && live(present)) {
    notice(present, brief, goal.ownerId);
    return { ok: true, text: 'already online' };
  }
  const host = hostFor(project, goal.ownerId);
  if (!host) return { ok: false, text: "the launch service on the owner's computer is offline" };
  const known = host.host.sessions.some((s) => s.name === name);
  const request: LaunchRequest = {
    name,
    dept: grant.agent,
    harness: 'claude',
    model: grant.model ?? 'sonnet',
    ...(grant.effort ? { effort: effortSchema.parse(grant.effort) } : {}),
    // The role covers the department: mentioning it in Discord reaches every member.
    role: grant.role ?? grant.agent.slice(0, 24),
    task,
    lead: false,
  };
  const result = await controlConn(ctx, host.conn, name, 'launch', by, {
    target: JSON.stringify(request),
    timeoutMs: 60_000,
  });
  // A stopped one resumes its old conversation: the assignment arrives as a message.
  if (result.ok && known) notice(present, brief, goal.ownerId);
  return result;
}

/** How many members, for the agent (in English). */
const memberCount = (n: number) => `${n} member${n === 1 ? '' : 's'}`;
