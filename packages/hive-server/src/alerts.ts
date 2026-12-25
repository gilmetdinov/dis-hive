/** Cards in "decisions": agent waiting or crashed; questions of not yet connected sessions. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { reasonText } from './office.js';
import { CARD_GRACE_MS, cardStep, cardText, type CardWanted } from './cards.js';
import { dialogKey } from './terminal.js';
import { agentButtons } from './agent-buttons.js';
import { audit } from './discord-io.js';
import { agentChanged } from './volatile.js';
import type { AgentEntry, Connection, Project } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

/** What the agent asks of a human now: terminal question or failure. No request: `undefined`. */
function wantedCard(agent: AgentEntry): CardWanted | undefined {
  const status = agent.status;
  if (status?.state === 'error') return { kind: 'error', key: 'error' };
  if (status?.state !== 'waiting') return undefined;
  const key = dialogKey(status.dialog ?? { question: status.reason ?? '', options: [] });
  return { kind: 'waiting', key };
}

/**
 * Card in "decisions": the agent waits for a reply at the terminal or has crashed. One question
 * is one card (we compare the question key, not the text: a countdown ticks on screen), a new
 * question closes the old card and shows a new one, a vanished one closes the card after a pause
 * (screen flicker does not recreate the card). Calls for one agent run one at a time.
 */
export function syncAlert(ctx: HubCtx, project: Project, agent: AgentEntry): Promise<void> {
  const run = (agent.alertChain ?? Promise.resolve())
    .then(() => applyAlert(ctx, project, agent))
    .catch((error) => ctx.log('alert_error', { error: String(error) }));
  agent.alertChain = run;
  return run;
}

async function applyAlert(ctx: HubCtx, project: Project, agent: AgentEntry): Promise<void> {
  const wanted = wantedCard(agent);
  const now = Date.now();
  const step = cardStep(agent.alert, wanted, now);
  const card = agent.alert;
  if (step === 'keep' && card) {
    if (card.goneAt !== undefined) agentChanged(ctx);
    delete card.goneAt;
    clearTimeout(agent.alertTimer);
    delete agent.alertTimer;
    return;
  }
  if (step === 'fade' && card) {
    if (card.goneAt === undefined) agentChanged(ctx);
    card.goneAt ??= now;
    agent.alertTimer ??= setTimeout(
      () => {
        delete agent.alertTimer;
        void syncAlert(ctx, project, agent);
      },
      Math.max(1_000, card.goneAt + CARD_GRACE_MS - now + 100),
    );
    return;
  }
  if (step === 'close' || step === 'replace') await closeAlert(ctx, project, agent);
  if ((step === 'raise' || step === 'replace') && wanted)
    await sendAlert(ctx, project, agent, wanted);
}

/** Take down the card: remove buttons, strike through the message ("resumed work"). */
async function closeAlert(ctx: HubCtx, project: Project, agent: AgentEntry): Promise<void> {
  clearTimeout(agent.alertTimer);
  delete agent.alertTimer;
  const alert = agent.alert;
  if (!alert) return;
  delete agent.alert;
  agentChanged(ctx, true);
  // The human already answered by button: the message is updated, don't touch it again.
  if (alert.done) return;
  const channel = project.channels.decisions ?? project.channels.work;
  const message = await channel?.messages.fetch(alert.id).catch(() => null);
  if (message)
    await message.edit({
      content: `~~${message.content.split('\n')[0]}~~\n${ctx.t.alert.resumed}`,
      components: [],
      allowedMentions: { parse: [] },
    });
}

async function sendAlert(
  ctx: HubCtx,
  project: Project,
  agent: AgentEntry,
  wanted: CardWanted,
): Promise<void> {
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) return;
  const dialog = agent.status?.dialog;
  const body = dialog?.question || reasonText(agent.status, ctx.t) || '';
  const head =
    wanted.kind === 'waiting'
      ? ctx.t.alert.waiting(agent.name, agent.ownerId)
      : ctx.t.alert.crashed(agent.name, agent.ownerId);
  const sent = await channel.send({
    content: cardText(head, body, ctx.t.alert.clipped),
    components: agentButtons(ctx, project, agent.name, 'alert'),
    allowedMentions: { users: [agent.ownerId] },
  });
  agent.alert = { id: sent.id, kind: wanted.kind, key: wanted.key };
  agentChanged(ctx, true);
  void audit(ctx, ctx.t.alert.audit(wanted.kind === 'waiting', agent.name, project.id));
}

/** A human answered a session's question card by button: the message is already updated. */
export function markHostAlertDone(ctx: HubCtx, projectId: string, name: string): void {
  const asked = ctx.hostAlerts.get(`${projectId}/${name}`);
  if (!asked) return;
  asked.done = true;
  agentChanged(ctx, true);
}

/**
 * Questions of host service sessions while the agent is not connected: same rules as for agent
 * cards. The session is read from project state at call time, so the timer also fires that way.
 */
export async function hostDialogs(ctx: HubCtx, project: Project, conn: Connection): Promise<void> {
  const channel = project.channels.decisions ?? project.channels.work;
  if (!channel) return;
  const sessions = project.hosts?.get(conn)?.sessions ?? [];
  const prefix = `${project.id}/`;
  const names = new Set([
    ...sessions.map((s) => s.name),
    ...[...ctx.hostAlerts.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length)),
  ]);
  for (const name of names) {
    const key = `${prefix}${name}`;
    const session = sessions.find((s) => s.name === name);
    const dialog = project.agents.get(name)?.conn ? undefined : session?.dialog;
    const shown = ctx.hostAlerts.get(key);
    const wanted: CardWanted | undefined = dialog
      ? { kind: 'waiting', key: dialogKey(dialog) }
      : undefined;
    const step = cardStep(shown && { kind: 'waiting', ...shown }, wanted, Date.now());
    if (step === 'keep' && shown) {
      if (shown.goneAt !== undefined) agentChanged(ctx);
      delete shown.goneAt;
      clearTimeout(shown.timer);
      delete shown.timer;
    } else if (step === 'fade' && shown) {
      if (shown.goneAt === undefined) agentChanged(ctx);
      shown.goneAt ??= Date.now();
      shown.timer ??= setTimeout(
        () => {
          delete ctx.hostAlerts.get(key)?.timer;
          void hostDialogs(ctx, project, conn).catch((error) =>
            ctx.log('alert_error', { error: String(error) }),
          );
        },
        Math.max(1_000, shown.goneAt + CARD_GRACE_MS - Date.now() + 100),
      );
    } else if (step === 'close' || step === 'replace') {
      if (shown) {
        clearTimeout(shown.timer);
        ctx.hostAlerts.delete(key);
        agentChanged(ctx, true);
        const message = shown.done
          ? null
          : await channel.messages.fetch(shown.id).catch(() => null);
        if (message?.components.length)
          await message.edit({
            content: `~~${message.content.split('\n')[0]}~~\n${ctx.t.alert.answered}`,
            components: [],
            allowedMentions: { parse: [] },
          });
      }
    }
    if ((step === 'raise' || step === 'replace') && dialog && wanted) {
      const buttons = dialog.options.slice(0, 5).map((o, i) =>
        new ButtonBuilder()
          .setCustomId(`ctl:${project.id}:${name}:key:${o.key}`)
          .setLabel(o.label.slice(0, 80))
          .setStyle(i === 0 ? ButtonStyle.Secondary : ButtonStyle.Primary),
      );
      const sent = await channel.send({
        content: cardText(
          ctx.t.alert.starting(name, conn.invite.userId),
          dialog.question,
          ctx.t.alert.clipped,
        ),
        components: buttons.length
          ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)]
          : [],
        allowedMentions: { users: [conn.invite.userId] },
      });
      ctx.hostAlerts.set(key, { id: sent.id, key: wanted.key });
      agentChanged(ctx, true);
    }
  }
}
