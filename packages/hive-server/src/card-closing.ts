/**
 * Карточки с решением человека (вопрос, разрешение, приёмка, предложение задачи), которые уже
 * закрыты или потеряли адресата: что сказать нажавшему и как пометить саму карточку.
 */
import {
  MessageFlags,
  type ButtonInteraction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { ClosedCard, HubCtx } from './hub-ctx.js';
import { CARD_TTL_DAYS, closedOf, rememberClosed } from './volatile.js';

/** Почему карточка закрыта — словами для человека. Hub её не помнит — значит, она устарела. */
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

/** Нажали закрытую карточку: объяснить нажавшему (только ему). */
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

/** Текст карточки без подсказок мелким шрифтом (`-#`) — к нему дописываем итог. */
export function cardBody(content: string): string {
  return content.split('\n-# ')[0] ?? content;
}

/**
 * Адресата карточки больше нет (сессия закрыта или перезапущена, имя у другого человека):
 * запомнить причину, убрать кнопки и дописать её в карточку — видно всем, а не «уже закрыто».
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

/** Поправить карточку, на которой не нажимали (спросили заново, сессия завершилась): итог вместо кнопок. */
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
