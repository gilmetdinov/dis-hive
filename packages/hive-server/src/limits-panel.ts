/** "limits" channel: panel of people's subscription limits, show/hide buttons. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type Message,
  type TextChannel,
} from 'discord.js';
import { inAllLanguages } from './i18n/index.js';
import type { ClientMessage } from './wire.js';
import { renderLimits } from './limits.js';
import { updateBoard } from './board.js';
import type { Connection } from './hub-types.js';
import type { HubCtx } from './hub-ctx.js';

export async function onLimitsButton(ctx: HubCtx, interaction: ButtonInteraction): Promise<void> {
  const show = interaction.customId === 'limits:show';
  ctx.store.setShareUsage(interaction.user.id, show);
  const has = ctx.limits.byUser.has(interaction.user.id);
  await interaction.reply({
    content: show
      ? has
        ? ctx.t.limits.nowShown
        : ctx.t.limits.nowShownWait
      : ctx.t.limits.nowHidden,
    flags: MessageFlags.Ephemeral,
  });
  scheduleLimits(ctx, 0);
  return;
}

/** Subscription limits from a connection: merged by provider. */
export function onUsage(
  ctx: HubCtx,
  conn: Connection,
  msg: Extract<ClientMessage, { t: 'usage' }>,
): void {
  // Limits come from the host service (Claude and Codex) and the Codex plugin (Windows, no
  // service): merge by provider, fresh figures win.
  const prev = ctx.limits.byUser.get(conn.invite.userId)?.accounts ?? [];
  const merged = new Map(prev.map((a) => [a.provider, a]));
  for (const account of msg.accounts) {
    const old = merged.get(account.provider);
    if (!old || Date.parse(account.at) >= Date.parse(old.at)) merged.set(account.provider, account);
  }
  ctx.limits.byUser.set(conn.invite.userId, {
    name: conn.ownerName,
    accounts: [...merged.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
  });
  scheduleLimits(ctx);
}

export function limitsChannel(ctx: HubCtx): TextChannel | undefined {
  return ctx.limits.channel;
}

/** "limits" channel found: locate the board in it and draw a fresh one. */
export async function attachLimitsChannel(ctx: HubCtx, channel: TextChannel): Promise<void> {
  ctx.limits.channel = channel;
  ctx.limits.message = await findLimitsBoard(ctx, channel);
  scheduleLimits(ctx, 0);
}

/** Language changed: redraw the whole board. */
export function resetLimits(ctx: HubCtx): void {
  delete ctx.limits.key;
  scheduleLimits(ctx, 0);
}

/** Person was revoked: remove their figures from the board. */
export function forgetUsage(ctx: HubCtx, userId: string): void {
  ctx.limits.byUser.delete(userId);
  scheduleLimits(ctx, 0);
}

function scheduleLimits(ctx: HubCtx, delay = 3_000): void {
  if (ctx.limits.timer) return;
  ctx.limits.timer = setTimeout(() => {
    delete ctx.limits.timer;
    void renderLimitsPanel(ctx).catch((error) => ctx.log('limits_error', { error: String(error) }));
  }, delay);
}

/** Whether a person shows their limits: their own choice, else only the server owner. */
function sharesUsage(ctx: HubCtx, userId: string): boolean {
  return ctx.store.shareUsage(userId) ?? userId === ctx.guild?.ownerId;
}

/** Limits board in the channel; extra copies are removed. */
async function findLimitsBoard(ctx: HubCtx, channel: TextChannel): Promise<Message | undefined> {
  const recent = await channel.messages.fetch({ limit: 100 });
  const [board, ...extra] = [...recent.values()].filter(
    (m) =>
      m.author.id === ctx.client.user?.id &&
      inAllLanguages((x) => x.limits.titlePrefix).some((prefix) => m.content.startsWith(prefix)),
  );
  for (const message of extra) await message.delete().catch(() => undefined);
  return board;
}

async function renderLimitsPanel(ctx: HubCtx): Promise<void> {
  const channel = ctx.limits.channel;
  if (!channel) return;
  const entries = [...ctx.limits.byUser.entries()];
  const shown = entries.filter(([id]) => sharesUsage(ctx, id)).map(([, p]) => p);
  const content = renderLimits(
    shown,
    entries.length - shown.length,
    Math.floor(Date.now() / 1000),
    ctx.t,
  );
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('limits:show')
        .setLabel(ctx.t.limits.show)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('limits:hide')
        .setLabel(ctx.t.limits.hide)
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
  if (content === ctx.limits.key && ctx.limits.message) return;
  const body = { content, components, allowedMentions: { parse: [] } };
  ctx.limits.message = await updateBoard<Message>({
    current: ctx.limits.message,
    edit: (message) => message.edit(body),
    find: () => findLimitsBoard(ctx, channel),
    send: () => channel.send(body),
  });
  ctx.limits.key = content;
}
