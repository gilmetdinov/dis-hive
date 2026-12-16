import { clipMiddle } from './terminal.js';

/**
 * Карточки «ждёт ответа»: текст для Discord и решение, что делать с карточкой при новом
 * снимке экрана. Чистые функции — Hub только исполняет.
 */

/** Сколько вопрос может отсутствовать, прежде чем карточку закроют (мигание экрана не в счёт). */
export const CARD_GRACE_MS = 10_000;

/** Предел сообщения в Discord — 2000; запас под вложенные упоминания и правку. */
const CARD_MAX = 1900;
const ZERO_WIDTH = '​';

/**
 * Заголовок и текст запроса. Запрос — в блоке кода: разметка Discord (`*`, `_`, `>`, `@`) его не
 * портит. Три обратные кавычки подряд внутри команды закрыли бы блок — разбиваем их невидимым
 * пробелом. Не влезает — режем середину (начало, конец и вопрос остаются) с пометкой.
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
  /** Ключ вопроса (`dialogKey`), на который выпущена карточка. */
  key: string;
  /** Когда вопрос пропал с экрана; пусто — вопрос на месте. */
  goneAt?: number;
  /** Человек уже ответил кнопкой: вопрос пропал — карточку закрываем сразу, без паузы. */
  done?: boolean;
}

export type CardWanted = Pick<CardShown, 'kind' | 'key'>;

/**
 * Что делать с карточкой:
 * - `raise` — карточки нет, а вопрос есть;
 * - `keep` — тот же вопрос (в том числе вернулся после мигания): ничего не трогаем;
 * - `replace` — вопрос другой: старую закрыть, новую поднять;
 * - `fade` — вопрос пропал: подождать, не мигание ли это;
 * - `close` — вопрос не возвращался дольше паузы (или человек уже ответил): «продолжил работу»;
 * - `none` — ни карточки, ни вопроса.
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
