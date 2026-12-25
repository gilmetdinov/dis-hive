/** Agent control: connection requests, control buttons, forgetting, stopping, OpenRig commands. */
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type MessageComponentInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { renderCode } from './i18n/index.js';
import type { ClientMessage, ControlAction, ManagedSessionInfo } from './wire.js';
import { STATE_ICON, effectiveState, stateText } from './office.js';
import { hostWith, offlineOf, rigOf } from './roster.js';
import { officeAgents, scheduleOffice } from './office-board.js';
import { audit } from './discord-io.js';
import { send } from './delivery.js';
import { isOperator } from './access.js';
import { agentButtons } from './agent-buttons.js';
import { markHostAlertDone } from './alerts.js';
import { closeSessionCards } from './questions.js';
import { agentChanged, openAsks, openPermissions } from './volatile.js';
import {
  type AgentEntry,
  type Connection,
  type ControlResult,
  type Project,
  live,
} from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/**
 * Temporary agents (ordinary sessions) disappear from the project 10 minutes after disconnecting:
 * enough to survive a session restart. These stay: rig seats (the rig knows its members),
 * departments from the registry, the project listener, those with undelivered messages waiting,
 * and those whose questions and permission requests are still unanswered.
 */
export function forgetLater(ctx: HubCtx, project: Project, names: string[]): void {
  setTimeout(() => {
    let changed = false;
    for (const name of names) {
      const agent = project.agents.get(name);
      if (!agent || agent.conn) continue;
      if (
        agent.harness === 'openrig' ||
        agent.persistent ||
        ctx.store.lead(project.id) === name ||
        hostWith(project, name)
      )
        continue;
      if (agent.outbox.length > 0 || hasOpenCards(ctx, project, agent)) continue;
      project.agents.delete(name);
      changed = true;
      ctx.log('agent_forgotten', { project: project.id, agent: name });
    }
    if (changed) {
      agentChanged(ctx, true);
      scheduleOffice(ctx, project, 0);
    }
  }, 10 * 60_000).unref();
}

/** The agent has unanswered questions or permissions: the answer still has to be delivered. */
function hasOpenCards(ctx: HubCtx, project: Project, agent: AgentEntry): boolean {
  const his = (ref: { project: string; agent: string; owner?: string }) =>
    ref.project === project.id && ref.agent === agent.name && ref.owner === agent.ownerId;
  return (
    openAsks(ctx).some(([, ref]) => his(ref)) || openPermissions(ctx).some(([, ref]) => his(ref))
  );
}

/** The agent is gone: removed from the office, lists and recipients; its questions are closed. */
export function forgetAgent(ctx: HubCtx, project: Project, name: string, why: string): void {
  const agent = project.agents.get(name);
  if (!agent) return;
  project.agents.delete(name);
  closeSessionCards(ctx, project, name, agent.ownerId);
  agentChanged(ctx, true);
  ctx.log('agent_forgotten', {
    project: project.id,
    agent: name,
    why,
    ...(agent.outbox.length > 0 ? { undelivered: agent.outbox.length } : {}),
  });
  scheduleOffice(ctx, project, 1000);
}

/**
 * The session vanished from the host service list: it was closed for good (lead: retire_department,
 * human: "Remove from office"). A stopped one stays in the list; we leave it alone.
 */
export function dropRetired(
  ctx: HubCtx,
  project: Project,
  conn: Connection,
  before: ManagedSessionInfo[],
): void {
  const now = new Set((project.hosts?.get(conn)?.sessions ?? []).map((s) => s.name));
  for (const name of now) {
    const back = project.agents.get(name);
    if (back) delete back.retired;
  }
  for (const { name } of before) {
    const agent = project.agents.get(name);
    if (now.has(name) || !agent || agent.ownerId !== conn.invite.userId) continue;
    if (name === ctx.store.lead(project.id)) continue;
    if (agent.conn) agent.retired = true;
    else forgetAgent(ctx, project, name, 'closed');
  }
}

/** Remove a stopped one: the host service entry (if any) and the one in the office. */
async function removeAgent(
  ctx: HubCtx,
  project: Project,
  name: string,
  by: string,
): Promise<{ ok: boolean; text: string }> {
  const managed = hostWith(project, name);
  if (managed) {
    const result = await controlConn(ctx, managed.conn, name, 'forget', by, {
      target: name,
      timeoutMs: 60_000,
    });
    if (!result.ok) return result;
    managed.host.sessions = managed.host.sessions.filter((s) => s.name !== name);
  }
  const agent = project.agents.get(name);
  if (agent?.conn) agent.retired = true;
  else forgetAgent(ctx, project, name, `removed by ${by}`);
  return { ok: true, text: ctx.t.prune.removed(name) };
}

/** "Remove stopped agents": first the list, then act on confirmation. */
export async function onPrune(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
  confirmed: boolean,
): Promise<void> {
  const names = offlineOf(ctx, project, interaction.user.id);
  if (names.length === 0) {
    await interaction.reply({
      content: ctx.t.prune.none,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!confirmed) {
    await interaction.reply({
      content: ctx.t.prune.ask(names.join(', ')).slice(0, 1990),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`office:pruneyes:${project.id}`)
            .setLabel(ctx.t.prune.yes)
            .setStyle(ButtonStyle.Danger),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferUpdate();
  const by = interaction.user.username;
  const failed: string[] = [];
  for (const name of names) {
    const result = await removeAgent(ctx, project, name, by);
    if (!result.ok) failed.push(`${name}: ${result.text}`);
  }
  void audit(ctx, ctx.t.prune.audit(by, names.join(', ')));
  await interaction.editReply({
    content: [
      ctx.t.prune.done(names.length - failed.length),
      failed.length > 0 ? ctx.t.prune.failed(failed.join('; ')) : '',
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 1990),
    components: [],
  });
}

export function stopAgent(agent: AgentEntry, by: string, scope: 'project' | 'session'): void {
  send(agent.conn, { t: 'stop', agent: agent.name, scope, by });
}

/** Request to a connection (agent, rig adapter, host service) and waiting for the reply. */
export function controlConn(
  ctx: HubCtx,
  conn: Connection | undefined,
  agent: string,
  action: ControlAction,
  by: string,
  options: { target?: string; timeoutMs?: number } = {},
): Promise<ControlResult> {
  if (!conn || conn.ws.readyState !== 1)
    return Promise.resolve({ ok: false, text: ctx.t.ctl.notConnected });
  const reqId = randomUUID().slice(0, 12);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ctx.controls.delete(reqId);
      resolve({ ok: false, text: ctx.t.ctl.timeout });
    }, options.timeoutMs ?? 20_000);
    ctx.controls.set(reqId, {
      conn,
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
    });
    send(conn, {
      t: 'control',
      reqId,
      agent,
      action,
      by,
      ...(options.target ? { target: options.target } : {}),
    });
  });
}

function control(
  ctx: HubCtx,
  agent: AgentEntry,
  action: ControlAction,
  by: string,
  options: { target?: string; timeoutMs?: number } = {},
): Promise<ControlResult> {
  return controlConn(ctx, agent.conn, agent.name, action, by, options);
}

export async function showPeek(
  ctx: HubCtx,
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  project: Project,
  name: string,
  update = false,
): Promise<void> {
  const member = interaction.member as GuildMember | null;
  const agent = project.agents.get(name);
  const managed = hostWith(project, name);
  if (!agent && !managed) {
    await interaction.reply({
      content: ctx.t.peek.notIn(name, project.id),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!(await isOperator(ctx, member, project.id))) {
    await interaction.reply({
      content: ctx.t.peek.membersOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (update && interaction.isMessageComponent()) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const ownerId = agent?.ownerId ?? managed?.conn.invite.userId;
  const office = officeAgents(ctx, project).find((a) => a.name === name);
  const head = office
    ? `${STATE_ICON[effectiveState(office)]} **${name}** — ${stateText(office, Date.now(), ctx.t)}`
    : `**${name}**`;
  let body: string;
  if (agent?.conn) {
    const result = await control(ctx, agent, 'peek', interaction.user.username);
    const screen = result.text.replace(/```/g, "'''").slice(-1700) || ctx.t.peek.empty;
    body = `${result.note ? `-# ${result.note}\n` : ''}\`\`\`\n${screen}\n\`\`\`\n${ctx.t.peek.caption}`;
  } else body = managed ? ctx.t.peek.off : ctx.t.peek.manual;
  await interaction.editReply({
    content: `${head}\n${body}`.slice(0, 1990),
    components: interaction.user.id === ownerId ? agentButtons(ctx, project, name) : [],
    allowedMentions: { parse: [] },
  });
}

/** Buttons `ctl:<project>:<agent>:<action>[:<argument>]`: under the screen and on cards. */
export async function onAgentControl(ctx: HubCtx, interaction: ButtonInteraction): Promise<void> {
  const [, projectId = '', name = '', action = '', arg = ''] = interaction.customId.split(':');
  const project = ctx.projects.get(projectId);
  const agent = project?.agents.get(name);
  const managed = project ? hostWith(project, name) : undefined;
  if (!project || (!agent && !managed)) {
    await interaction.reply({ content: ctx.t.ctl.gone, flags: MessageFlags.Ephemeral });
    return;
  }
  if (action === 'peek') {
    await showPeek(
      ctx,
      interaction,
      project,
      name,
      interaction.message.flags.has(MessageFlags.Ephemeral),
    );
    return;
  }
  const ownerId = agent?.ownerId ?? managed?.conn.invite.userId;
  if (interaction.user.id !== ownerId) {
    await interaction.reply({
      content: ctx.t.ctl.ownerOnly(agent?.ownerName ?? managed?.conn.ownerName ?? ''),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const by = interaction.user.username;
  if (action === 'closedept')
    return ctx.desk.onCloseDeptButton(interaction, project, name, arg === 'yes');
  const confirm =
    action === 'restart' || action === 'shutdown' || action === 'forget'
      ? ctx.t.ctl.confirm[action]
      : undefined;
  if (confirm && arg !== 'yes') {
    await interaction.reply({
      content: confirm.ask(name),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`ctl:${projectId}:${name}:${action}:yes`)
            .setLabel(confirm.yes)
            .setStyle(action === 'restart' ? ButtonStyle.Primary : ButtonStyle.Danger),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const fromAlert = !interaction.message.flags.has(MessageFlags.Ephemeral);
  const done = async (text: string) => {
    if (fromAlert && agent?.alert?.id === interaction.message.id) {
      agent.alert.done = true;
      agentChanged(ctx, true);
      await interaction.update({
        content: `~~${interaction.message.content.split('\n')[0]}~~\n${text}`.slice(0, 1990),
        components: [],
        allowedMentions: { parse: [] },
      });
    } else if (interaction.deferred || interaction.replied) await interaction.editReply(text);
    else await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
  };
  if (action === 'stop' && agent) {
    stopAgent(agent, by, 'session');
    void audit(ctx, ctx.t.ctl.audit.interrupt(name, by));
    await done(ctx.t.ctl.stopAsked(name));
    return;
  }
  if (action === 'key' && !agent?.conn && managed) {
    const result = await controlConn(ctx, managed.conn, name, 'key', by, { target: arg });
    const label =
      managed.host.sessions.find((s) => s.name === name)?.dialog?.options.find((o) => o.key === arg)
        ?.label ?? arg;
    void audit(ctx, ctx.t.ctl.audit.answerLaunch(name, label, by));
    if (!result.ok) {
      await interaction.reply({
        content: ctx.t.ctl.failed(result.text),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    markHostAlertDone(ctx, project.id, name);
    await interaction.update({
      content:
        `~~${interaction.message.content.split('\n')[0]}~~\n${ctx.t.ctl.done(label, by)}`.slice(
          0,
          1990,
        ),
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }
  if ((action === 'enter' || action === 'escape' || action === 'key') && agent) {
    const result = await control(ctx, agent, action, by, action === 'key' ? { target: arg } : {});
    const label =
      action === 'key'
        ? (agent.status?.dialog?.options.find((o) => o.key === arg)?.label ?? arg)
        : action === 'enter'
          ? ctx.t.ctl.confirmed
          : ctx.t.ctl.cancelled;
    void audit(ctx, ctx.t.ctl.audit.answerTerminal(name, label, by));
    await done(result.ok ? ctx.t.ctl.done(label, by) : ctx.t.ctl.failed(result.text));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (action === 'forget') {
    const result = await removeAgent(ctx, project, name, by);
    void audit(ctx, ctx.t.ctl.audit.forget(name, by, result.ok ? ctx.t.ctl.audit.ok : result.text));
    await interaction.editReply(result.ok ? `${result.text}.` : ctx.t.ctl.failed(result.text));
    return;
  }
  if (managed && ['start', 'restart', 'shutdown'].includes(action)) {
    const result =
      action === 'start'
        ? await controlConn(ctx, managed.conn, name, 'launch', by, {
            target: JSON.stringify({ name, harness: 'claude' }),
            timeoutMs: 60_000,
          })
        : await controlConn(ctx, managed.conn, name, action as ControlAction, by, {
            target: name,
            timeoutMs: 60_000,
          });
    void audit(
      ctx,
      ctx.t.ctl.audit.action(action, name, by, result.ok ? ctx.t.ctl.audit.ok : result.text),
    );
    await interaction.editReply(result.ok ? `${result.text}.` : ctx.t.ctl.failed(result.text));
    scheduleOffice(ctx, project, 1000);
    return;
  }
  if (action === 'restart' && agent) {
    // No host service: a live department restarts itself, the owner's session revives a dead one.
    const helper = agent.conn
      ? agent
      : [...project.agents.values()].find(
          (a) => a.conn && a.ownerId === agent.ownerId && a.status?.controls.includes('restart'),
        );
    if (!helper) {
      await interaction.editReply(ctx.t.ctl.noRestartHere);
      return;
    }
    const result = await control(ctx, helper, 'restart', by, { target: name, timeoutMs: 90_000 });
    void audit(
      ctx,
      ctx.t.ctl.audit.restart(name, by, result.ok ? ctx.t.ctl.audit.ok : result.text),
    );
    await interaction.editReply(
      result.ok ? `${result.text || ctx.t.ctl.restartingDefault}.` : ctx.t.ctl.failed(result.text),
    );
    return;
  }
  await interaction.editReply(ctx.t.ctl.unavailable);
}

/** OpenRig team buttons: `rig:<project>:rig_up|rig_down|rig_restart[:yes]`. */
export async function onRigButton(ctx: HubCtx, interaction: ButtonInteraction): Promise<void> {
  const [, projectId = '', action = '', confirmed] = interaction.customId.split(':');
  const project = ctx.projects.get(projectId);
  const rig = project ? rigOf(project) : undefined;
  if (!project || !rig) {
    await interaction.reply({
      content: ctx.t.rig.noLink,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (interaction.user.id !== rig.conn.invite.userId) {
    await interaction.reply({
      content: ctx.t.rig.ownerOnly(rig.conn.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (action !== 'rig_up' && confirmed !== 'yes') {
    const busy = [...project.agents.values()].filter(
      (a) => a.conn === rig.conn && a.status?.state === 'working',
    );
    await interaction.reply({
      content: ctx.t.rig.ask(
        action === 'rig_down',
        rig.rig.name,
        busy.map((a) => a.name).join(', '),
      ),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`rig:${projectId}:${action}:yes`)
            .setLabel(ctx.t.rig.yes(action === 'rig_down'))
            .setStyle(ButtonStyle.Danger),
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const first = [...rig.conn.agents]
    .map((n) => project.agents.get(n))
    .find((a) => a?.conn === rig.conn);
  if (!first) {
    await interaction.reply({ content: ctx.t.rig.noSeats, flags: MessageFlags.Ephemeral });
    return;
  }
  if (action !== 'rig_up' && action !== 'rig_down' && action !== 'rig_restart') return;
  await interaction.reply({
    content: ctx.t.rig.doing(action, rig.rig.name),
    flags: MessageFlags.Ephemeral,
  });
  const result = await control(ctx, first, action as ControlAction, interaction.user.username, {
    timeoutMs: 10 * 60_000,
  });
  void audit(ctx, ctx.t.rig.audit(rig.rig.name, action, interaction.user.username, result.ok));
  const out = result.text.replace(/```/g, "'''").slice(-1200);
  await interaction.editReply({
    content: (result.ok ? ctx.t.rig.done(action, rig.rig.name) : ctx.t.rig.failed(out)).slice(
      0,
      1990,
    ),
  });
  scheduleOffice(ctx, project, 0);
}

/** Effort picker under the agent screen: `effort:<project>:<agent>`. */
export async function onEffort(
  ctx: HubCtx,
  interaction: StringSelectMenuInteraction,
  projectId: string,
  name: string,
): Promise<void> {
  const project = ctx.projects.get(projectId);
  const managed = project ? hostWith(project, name) : undefined;
  if (!project || !managed) {
    await interaction.reply({ content: ctx.t.ctl.gone, flags: MessageFlags.Ephemeral });
    return;
  }
  if (interaction.user.id !== managed.conn.invite.userId) {
    await interaction.reply({
      content: ctx.t.ctl.ownerOnly(managed.conn.ownerName),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const level = interaction.values[0] ?? '';
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await controlConn(ctx, managed.conn, name, 'effort', interaction.user.username, {
    target: level,
  });
  void audit(
    ctx,
    ctx.t.ctl.audit.effort(
      name,
      level,
      interaction.user.username,
      result.ok ? ctx.t.ctl.audit.ok : result.text,
    ),
  );
  await interaction.editReply(
    result.ok ? `${name}: ${result.text}.` : ctx.t.ctl.failed(result.text),
  );
  scheduleOffice(ctx, project, 2000);
}

export async function stopMine(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  projectId: string,
): Promise<void> {
  const project = ctx.projects.get(projectId);
  const member = interaction.member as GuildMember | null;
  if (!project || !(await isOperator(ctx, member, projectId))) {
    await interaction.reply({
      content: ctx.t.common.operatorsOnly,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const targets = [...project.agents.values()].filter(
    (a) => live(a) && a.ownerId === interaction.user.id,
  );
  for (const agent of targets) stopAgent(agent, interaction.user.username, 'project');
  void audit(
    ctx,
    ctx.t.manage.audit(interaction.user.username, projectId, targets.map((a) => a.name).join(', ')),
  );
  await interaction.reply({
    content: targets.length
      ? ctx.t.manage.interrupted(targets.map((a) => a.name).join(', '))
      : ctx.t.manage.noneOnline,
    flags: MessageFlags.Ephemeral,
  });
}

export function onControlResult(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'control_result' }>,
): void {
  const pending = ctx.controls.get(msg.reqId);
  if (!pending || pending.conn !== conn) return;
  ctx.controls.delete(msg.reqId);
  const say = (coded: { code: string; params: Record<string, string | number> } | undefined) =>
    coded ? renderCode(ctx.t.codes, coded.code, coded.params) : undefined;
  const note = say(msg.note);
  pending.resolve({
    ok: msg.ok,
    text: say(msg.result) ?? msg.text,
    ...(note ? { note } : {}),
    ...(msg.closed ? { closed: msg.closed } : {}),
  });
}
