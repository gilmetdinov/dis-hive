/** Office board: agent roster, buttons and redraws paced to Discord edit limits. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  MessageFlags,
  type ButtonInteraction,
  type Message,
} from 'discord.js';
import { inAllLanguages } from './i18n/index.js';
import {
  STATE_ICON,
  detailsText,
  effectiveState,
  renderOffice,
  stateText,
  type OfficeAgent,
} from './office.js';
import { goalLines, grantText } from './goals.js';
import { updateBoard } from './board.js';
import { officeDue } from './pacing.js';
import { deptOf, hostWith, rigOf } from './roster.js';
import { type Project, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** "Details" on the office board: each agent's state in a separate message. */
export async function onOfficeDetails(
  ctx: HubCtx,
  interaction: ButtonInteraction,
  project: Project,
): Promise<void> {
  await interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setTitle(ctx.t.office.detailsTitle(project.id))
        .setDescription(detailsText(officeAgents(ctx, project), Date.now(), ctx.t)),
    ],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/** Office board by title: in any server language (before a switch it used the old one). */
function isOfficeBoard(title: string | null | undefined): boolean {
  return (
    !!title &&
    (title.startsWith('🏢') ||
      inAllLanguages((m) => m.office.titlePrefix).some((x) => title.startsWith(x)))
  );
}

/** Office is a template channel (read and press only); here we just find the board message. */
export async function ensureOffice(ctx: HubCtx, project: Project): Promise<void> {
  const channel = project.office;
  if (!channel) return;
  const recent = await channel.messages.fetch({ limit: 100 });
  const board = [...recent.values()].find(
    (m) => m.author.id === ctx.client.user?.id && isOfficeBoard(m.embeds[0]?.title),
  );
  if (board) project.officeMessage = board;
  else delete project.officeMessage;
  // Remove the bot's old service messages (except the board) so the office has one board.
  for (const message of recent.values())
    if (message.author.id === ctx.client.user?.id && message.id !== board?.id && !message.webhookId)
      await message.delete().catch(() => undefined);
}

/**
 * Redraw the office board. Without `delay`, an ordinary change: edit at most once per 15 s and
 * draw the freshest state when due, so the last change is not lost. With `delay` (ms, 0 is
 * immediate), urgent: "waiting", "crashed", agent appeared or vanished, button pressed.
 */
export function scheduleOffice(ctx: HubCtx, project: Project, delay?: number): void {
  const now = Date.now();
  if (delay !== undefined) project.officeUrgent = true;
  const due = officeDue({
    now,
    ...(project.officeEditedAt !== undefined ? { editedAt: project.officeEditedAt } : {}),
    ...(project.officeDueAt !== undefined ? { pending: project.officeDueAt } : {}),
    ...(delay !== undefined ? { delay } : {}),
  });
  if (project.officeTimer && due >= (project.officeDueAt ?? Infinity)) return;
  clearTimeout(project.officeTimer);
  project.officeDueAt = due;
  project.officeTimer = setTimeout(
    () => {
      delete project.officeTimer;
      delete project.officeDueAt;
      const urgent = project.officeUrgent === true;
      delete project.officeUrgent;
      if (project.officeBusy) {
        project.officeAgain = urgent ? 'urgent' : (project.officeAgain ?? 'calm');
        return;
      }
      project.officeBusy = true;
      void renderOfficeBoard(ctx, project)
        .then((edited) => {
          if (edited) project.officeEditedAt = Date.now();
        })
        .catch((error) => {
          ctx.log('office_error', { project: project.id, error: String(error) });
          scheduleOffice(ctx, project, 15_000);
        })
        .finally(() => {
          project.officeBusy = false;
          const again = project.officeAgain;
          delete project.officeAgain;
          if (again) scheduleOffice(ctx, project, again === 'urgent' ? 0 : undefined);
        });
    },
    Math.max(0, due - now),
  );
}

export function officeAgents(ctx: HubCtx, project: Project): OfficeAgent[] {
  const lead = ctx.store.lead(project.id);
  const goals = ctx.store.goals(project.id);
  const out: OfficeAgent[] = [...project.agents.values()].map((agent) => {
    const managed = hostWith(project, agent.name);
    const session = managed?.host.sessions.find((s) => s.name === agent.name);
    const effort = session?.effort;
    const background = session?.running ? session.background : undefined;
    return {
      name: agent.name,
      owner: agent.ownerName,
      harness: agent.harness,
      ...(agent.role ? { role: agent.role } : {}),
      lead: agent.name === lead,
      online: live(agent),
      ...(agent.status ? { status: agent.status } : {}),
      ...(agent.statusAt ? { statusAt: agent.statusAt } : {}),
      ...(managed ? { managed: true } : {}),
      ...(effort ? { effort } : {}),
      ...(background ? { background } : {}),
      ...(session?.running && session.subagents ? { subagents: session.subagents } : {}),
      ...(session?.subagentsTotal ? { subagentsTotal: session.subagentsTotal } : {}),
      dept: deptOf(ctx, project, agent.name, goals) ?? agent.name,
      ...(agent.review ? { review: true } : {}),
      ...(agent.harness === 'openrig' ? { rigSeat: true } : {}),
    };
  });
  for (const [conn, host] of project.hosts ?? [])
    for (const session of host.sessions)
      if (!project.agents.has(session.name) && !out.some((a) => a.name === session.name))
        out.push({
          name: session.name,
          owner: conn.ownerName,
          harness: session.harness,
          ...(session.role ? { role: session.role } : {}),
          lead: session.name === lead,
          online: false,
          dept: deptOf(ctx, project, session.name, goals) ?? session.name,
          managed: true,
          ...(session.model ? { model: session.model } : {}),
          ...(session.effort ? { effort: session.effort } : {}),
        });
  return out;
}

function officeComponents(ctx: HubCtx, project: Project) {
  const rows: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> =
    [];
  const agents = officeAgents(ctx, project)
    .filter((a) => a.name !== 'setup-check')
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
    .slice(0, 25);
  const now = Date.now();
  if (agents.length > 0)
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`office:peek:${project.id}`)
          .setPlaceholder(ctx.t.office.peekPlaceholder)
          .addOptions(
            agents.map((a) => ({
              label: a.name.slice(0, 100),
              value: a.name,
              description: stateText(a, now, ctx.t).slice(0, 100),
              emoji: STATE_ICON[effectiveState(a)],
            })),
          ),
      ),
    );
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`office:launch:${project.id}`)
      .setLabel(ctx.t.office.launch)
      .setStyle(ButtonStyle.Primary),
  ];
  const rig = rigOf(project);
  if (rig && rig.rig.running === 0)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`rig:${project.id}:rig_up`)
        .setLabel(ctx.t.office.rigStart(rig.rig.name))
        .setStyle(ButtonStyle.Secondary),
    );
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`office:goal:${project.id}`)
      .setLabel(ctx.t.office.goal)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`office:details:${project.id}`)
      .setLabel(ctx.t.office.details)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`office:manage:${project.id}`)
      .setLabel(ctx.t.office.manage)
      .setStyle(ButtonStyle.Secondary),
  );
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
  return rows;
}

/** Draw the board; `true`: an edit or new message went to Discord. */
async function renderOfficeBoard(ctx: HubCtx, project: Project): Promise<boolean> {
  const office = project.office;
  if (!office) return false;
  const rig = rigOf(project);
  const board = renderOffice(
    project.id,
    officeAgents(ctx, project),
    rig ? [rig.rig] : [],
    Date.now(),
    ctx.store.goals(project.id).map((goal) => goalLines(goal, ctx.t, true)),
    new Map(
      ctx.store
        .goals(project.id)
        .flatMap((goal) =>
          goal.grants
            .filter((g) => g.status === 'active')
            .map((g): [string, string] => [g.agent, grantText(goal, g, ctx.t)]),
        ),
    ),
    ctx.t,
  );
  const components = officeComponents(ctx, project);
  const key = JSON.stringify([board, components.map((c) => c.toJSON())]);
  if (key === project.officeKey && project.officeMessage) return false;
  const embed = new EmbedBuilder()
    .setTitle(board.title)
    .setDescription(board.description)
    .setColor(board.color)
    .setFooter({ text: ctx.t.office.footer });
  project.officeMessage = await updateBoard<Message>({
    current: project.officeMessage,
    edit: (message) => message.edit({ embeds: [embed], components }),
    find: async () => {
      await ensureOffice(ctx, project);
      return project.officeMessage;
    },
    send: () => office.send({ embeds: [embed], components }),
  });
  project.officeKey = key;
  return true;
}
