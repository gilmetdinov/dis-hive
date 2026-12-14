/** Форматирование сообщений в риг и обратно в Discord. Чистые функции. */

export const REPLY_MAX = 1800;
export const QUEUE_NOTICE = '⏳ место занято, доставлю позже';

/** Управляющие символы и скобки в нике не должны ломать префикс/терминал. */
function cleanInline(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f[\]]+/g, ' ').trim();
}

/** Текст сообщения: переводы строк сохраняем, прочие управляющие символы (в т.ч. ESC) вырезаем. */
function cleanBody(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export function formatDelivery(author: string, msgId: string, text: string): string {
  return `[из Discord от ${cleanInline(author) || '?'}, msg ${cleanInline(msgId)}] ${cleanBody(text)}`;
}

export function formatStop(by: string): string {
  return `🛑 СТОП из Discord от ${cleanInline(by) || '?'}: прекрати текущую работу`;
}

/** Маркер, по которому доставку находим во входящих записях транскрипта. */
export function deliveryMarker(msgId: string): string {
  return `msg ${cleanInline(msgId)}]`;
}

export function truncateReply(text: string, max = REPLY_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}
