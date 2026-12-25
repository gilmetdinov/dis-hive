/** Formatting messages into the rig and back into Discord. Pure functions. */
import { LANGUAGE_NAME_FOR_AGENTS, type Language } from 'hive-server/i18n';

export const REPLY_MAX = 1800;

/** Control characters and brackets in a nickname must not break the prefix/terminal. */
function cleanInline(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f[\]]+/g, ' ').trim();
}

/** Message text: keep newlines, strip other control characters (incl. ESC). */
function cleanBody(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export const DELIVERY_HINT =
  '\n(Answer in plain text: the result of the turn goes to Discord by itself, discord_post is not needed. For actions in Discord there are the dis-hive tools: list_threads, read_history, archive_threads, ask_user.)';

/** Server language for the agent: it writes to people in it (Hub reports it on connect/change). */
export function languageHint(language: Language | undefined): string {
  return language
    ? ` Write to people in ${LANGUAGE_NAME_FOR_AGENTS[language]} (the server language).`
    : '';
}

export function formatDelivery(
  author: string,
  msgId: string,
  text: string,
  language?: Language,
): string {
  const hint = language
    ? DELIVERY_HINT.replace(/\)$/, `${languageHint(language)})`)
    : DELIVERY_HINT;
  return `[from Discord, from ${cleanInline(author) || '?'}, msg ${cleanInline(msgId)}] ${cleanBody(text)}${hint}`;
}

export function formatStop(by: string): string {
  return `🛑 STOP from Discord, from ${cleanInline(by) || '?'}: stop what you are doing`;
}

/** Marker by which a delivery is found in the transcript's inputs. */
export function deliveryMarker(msgId: string): string {
  return `msg ${cleanInline(msgId)}]`;
}

export function truncateReply(text: string, max = REPLY_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}
