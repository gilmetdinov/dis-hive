import { clipMiddle } from './terminal.js';

/**
 * "Waiting for a reply" cards: text for Discord and the decision on what to do with a card on a new
 * screen snapshot. Pure functions: Hub only executes.
 */

/** How long a question may be absent before the card is closed (screen flicker doesn't count). */
export const CARD_GRACE_MS = 10_000;

/** A Discord message is limited to 2000; headroom for nested mentions and edits. */
const CARD_MAX = 1900;
const ZERO_WIDTH = '​';

/**
 * Request title and text. The request goes in a code block so Discord markup (`*`, `_`, `>`, `@`)
 * does not mangle it. Three backticks in a row inside a command would close the block: we break
 * them with an invisible space. If too long, cut the middle (start, end, question stay), noted.
 */
export function cardText(
  head: string,
  body: string,
  clipped: (skipped: number) => string,
  max = CARD_MAX,
): string {
  if (body.trim() === '') return head.slice(0, max);
  const safe = body.replace(/`{3,}/g, (run) => (run.match(/`{1,2}/g) ?? []).join(ZERO_WIDTH));
  const frame = '\n```\n'.length + '\n```'.length;
  return `${head}\n\`\`\`\n${clipMiddle(safe, Math.max(200, max - head.length - frame), clipped)}\n\`\`\``;
}

export interface CardShown {
  kind: 'waiting' | 'error';
  /** Key of the question (`dialogKey`) the card was issued for. */
  key: string;
  /** When the question vanished from the screen; empty means it is still there. */
  goneAt?: number;
  /** The human already answered by button: once the question vanishes, close the card at once. */
  done?: boolean;
}

export type CardWanted = Pick<CardShown, 'kind' | 'key'>;

/**
 * What to do with the card:
 * - `raise`: no card, but there is a question;
 * - `keep`: same question (including one back after a flicker): touch nothing;
 * - `replace`: a different question: close the old card, raise a new one;
 * - `fade`: the question vanished: wait to see whether it is a flicker;
 * - `close`: not back within the pause (or the human already answered): "resumed work";
 * - `none`: neither card nor question.
 */
export function cardStep(
  shown: CardShown | undefined,
  wanted: CardWanted | undefined,
  now: number,
  graceMs = CARD_GRACE_MS,
): 'raise' | 'keep' | 'replace' | 'fade' | 'close' | 'none' {
  if (!shown) return wanted ? 'raise' : 'none';
  if (wanted) return wanted.kind === shown.kind && wanted.key === shown.key ? 'keep' : 'replace';
  if (shown.done) return 'close';
  return shown.goneAt !== undefined && now - shown.goneAt >= graceMs ? 'close' : 'fade';
}
