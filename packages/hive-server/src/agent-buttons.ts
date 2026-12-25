/** Buttons and menus under the agent screen and on alert cards. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } from 'discord.js';
import type { Messages } from './i18n/index.js';
import { isDeptSession, sessionView } from './departments.js';
import { hostWith } from './roster.js';
import { type Project, live } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** Buttons under the agent screen and on the "waiting for a reply" card. Controls: owner only. */
export function agentButtons(
  ctx: HubCtx,
  project: Project,
  name: string,
  mode: 'peek' | 'alert' = 'peek',
) {
  const agent = project.agents.get(name);
  const managed = hostWith(project, name);
  const online = Boolean(agent && live(agent));
  const controls = new Set(agent?.status?.controls ?? []);
  const state = agent?.status?.state;
  const id = (action: string) => `ctl:${project.id}:${name}:${action}`;
  const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
  const dialog = online && state === 'waiting' ? agent?.status?.dialog : undefined;
  if (dialog && dialog.options.length > 0 && controls.has('keys'))
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        dialog.options.slice(0, 5).map((o, i) =>
          new ButtonBuilder()
            .setCustomId(id(`key:${o.key}`))
            .setLabel(`${o.key}. ${o.label}`.slice(0, 80))
            .setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
        ),
      ),
    );
  const buttons: ButtonBuilder[] = [];
  if (mode === 'alert')
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('peek'))
        .setLabel(ctx.t.ctl.button.show)
        .setStyle(ButtonStyle.Secondary),
    );
  else
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('peek'))
        .setLabel(ctx.t.ctl.button.refresh)
        .setStyle(ButtonStyle.Secondary),
    );
  if (online && controls.has('keys')) {
    if (state === 'waiting' && !(dialog && dialog.options.length > 0))
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('enter'))
          .setLabel(ctx.t.ctl.button.enter)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(id('escape'))
          .setLabel(ctx.t.ctl.button.escape)
          .setStyle(ButtonStyle.Secondary),
      );
    else if (state === 'working' || state === 'compacting')
      buttons.push(
        new ButtonBuilder()
          .setCustomId(id('escape'))
          .setLabel(ctx.t.ctl.button.interrupt)
          .setStyle(ButtonStyle.Secondary),
      );
  }
  if (managed && !online)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('start'))
        .setLabel(ctx.t.ctl.button.start)
        .setStyle(ButtonStyle.Primary),
    );
  if (managed || controls.has('restart') || (mode === 'alert' && state === 'error'))
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('restart'))
        .setLabel(ctx.t.ctl.button.restart)
        .setStyle(ButtonStyle.Secondary),
    );
  if (mode === 'peek' && managed && online)
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('shutdown'))
        .setLabel(ctx.t.ctl.button.shutdown)
        .setStyle(ButtonStyle.Danger),
    );
  if (mode === 'peek' && !online && (managed || (agent && agent.harness !== 'openrig')))
    buttons.push(
      new ButtonBuilder()
        .setCustomId(id('forget'))
        .setLabel(ctx.t.ctl.button.forget)
        .setStyle(ButtonStyle.Danger),
    );
  const rowsAll: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  > = [...rows, new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))];
  const session = managed?.host.sessions.find((s) => s.name === name);
  if (mode === 'peek' && session && isDeptSession(sessionView(session), ctx.store.lead(project.id)))
    rowsAll.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(id('closedept'))
          .setLabel(ctx.t.depts.button)
          .setStyle(ButtonStyle.Danger),
      ),
    );
  if (mode === 'peek' && session)
    rowsAll.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        effortMenu(
          ctx.t,
          `effort:${project.id}:${name}`,
          session.harness === 'codex',
          session.effort,
          session.running ? ctx.t.effort.restartNote : '',
        ),
      ),
    );
  return rowsAll;
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Effort menu: Codex has no max. `current` is the checked item. */
export function effortMenu(
  m: Messages,
  customId: string,
  codex: boolean,
  current?: string,
  note = '',
): StringSelectMenuBuilder {
  const levels = EFFORT_LEVELS.filter((l) => !(codex && l === 'max'));
  return new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(m.effort.placeholder(current, note))
    .addOptions(
      levels.map((l) => ({
        label: l,
        value: l,
        description: m.effort.hint[l],
        ...(l === current ? { default: true } : {}),
      })),
    );
}
