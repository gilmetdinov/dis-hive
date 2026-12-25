/**
 * Cards awaiting a human decision (question, permission, review, task proposal) that are already
 * closed or have lost their recipient: what to tell whoever pressed and how to mark the card.
 */
import {
  MessageFlags,
  type ButtonInteraction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { ClosedCard, HubCtx } from './hub-ctx.js';
import { CARD_TTL_DAYS, closedOf, rememberClosed } from './volatile.js';

/** Why the card is closed, in human words. If Hub does not remember it, it is stale. */
export function closedText(ctx: HubCtx, closed: ClosedCard | undefined): string {
  if (!closed) return ctx.t.restore.expired(CARD_TTL_DAYS);
  switch (closed.why) {
    case 'answered':
      return ctx.t.restore.answeredBy(closed.by ?? '');
    case 'superseded':
      return ctx.t.restore.askedAgain(closed.link ?? '');
    case 'owner':
      return ctx.t.restore.ownerChanged(closed.agent);
    case 'gone':
      return ctx.t.restore.sessionGone(closed.agent);
  }
}

/** A closed card was pressed: explain to the presser (only them). */
export async function explainClosed(
  ctx: HubCtx,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  key: string,
): Promise<void> {
  await interaction.reply({
    content: closedText(ctx, closedOf(ctx, key)),
    flags: MessageFlags.Ephemeral,
  });
}

/** Card text without the small-print hints (`-#`): the outcome is appended to it. */
export function cardBody(content: string): string {
  return content.split('\n-# ')[0] ?? content;
}

/**
 * The card's recipient is gone (session closed or restarted, name now someone else's):
 * remember why, remove buttons and append the reason to the card: all see more than "closed".
 */
export async function closeForGone(
  ctx: HubCtx,
  interaction: MessageComponentInteraction | ModalSubmitInteraction,
  key: string,
  agent: string,
  why: 'gone' | 'owner' | 'session',
): Promise<void> {
  const closed: ClosedCard = { why: why === 'owner' ? 'owner' : 'gone', agent };
  rememberClosed(ctx, key, closed);
  const text = closedText(ctx, closed);
  if (interaction.isMessageComponent() || interaction.isFromMessage())
    await interaction.update({
      content: `${cardBody(interaction.message?.content ?? '')}\n⚪ ${text}`.slice(0, 1990),
      components: [],
      allowedMentions: { parse: [] },
    });
  else await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
}

/** Fix a card nobody pressed (asked again, session ended): the outcome replaces the buttons. */
export async function markCard(
  ctx: HubCtx,
  place: { channelId?: string; messageId?: string },
  line: string,
): Promise<void> {
  if (!place.channelId || !place.messageId) return;
  try {
    const channel = await ctx.client.channels.fetch(place.channelId);
    if (!channel?.isTextBased()) return;
    const message = await channel.messages.fetch(place.messageId);
    await message.edit({
      content: `${cardBody(message.content)}\n${line}`.slice(0, 1990),
      components: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    ctx.log('card_edit_error', { message: place.messageId, error: String(error) });
  }
}
