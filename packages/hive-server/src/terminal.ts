import { execFileSync } from 'node:child_process';
import { coded, type Coded } from './i18n/codes.js';

/**
 * Терминал агента: прочитать экран и нажать клавишу. Где агент живёт — tmux (места OpenRig,
 * отделы dis-hive) или плитка herdr; иначе экрана нет и показываем транскрипт.
 */

export type TerminalRef = { kind: 'tmux'; target: string } | { kind: 'herdr'; pane: string };

/** Терминал текущего процесса по окружению (плагин внутри сессии). */
export function ownTerminal(env: NodeJS.ProcessEnv = process.env): TerminalRef | undefined {
  if (env['TMUX'] && env['TMUX_PANE']) return { kind: 'tmux', target: env['TMUX_PANE'] };
  if (env['HERDR_PANE_ID']) return { kind: 'herdr', pane: env['HERDR_PANE_ID'] };
  return undefined;
}

function run(bin: string, args: string[]): string {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Убрать ANSI и хвостовые пустые строки. */
export function cleanScreen(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd()
  );
}

export function readScreen(ref: TerminalRef, lines = 40): string {
  const raw =
    ref.kind === 'tmux'
      ? run('tmux', ['capture-pane', '-p', '-J', '-t', ref.target, '-S', `-${lines}`])
      : run('herdr', ['pane', 'read', ref.pane, '--lines', String(lines)]);
  return cleanScreen(raw).split('\n').slice(-lines).join('\n');
}

/** Клавиша: Enter, Esc, стрелки или цифра варианта в диалоге. */
export type Key = 'enter' | 'escape' | 'up' | 'down' | `${number}`;

const TMUX_KEYS: Record<string, string> = {
  enter: 'Enter',
  escape: 'Escape',
  up: 'Up',
  down: 'Down',
};
const HERDR_KEYS: Record<string, string> = {
  enter: 'enter',
  escape: 'esc',
  up: 'up',
  down: 'down',
};

export function pressKey(ref: TerminalRef, key: Key): void {
  const tmuxKey = TMUX_KEYS[key] ?? key;
  const herdrKey = HERDR_KEYS[key] ?? key;
  if (!/^(Enter|Escape|Up|Down|\d)$/.test(tmuxKey) || !/^(enter|esc|up|down|\d)$/.test(herdrKey))
    throw new Error(`key ${key} is not supported`);
  if (ref.kind === 'tmux') run('tmux', ['send-keys', '-t', ref.target, tmuxKey]);
  else run('herdr', ['pane', 'send-keys', ref.pane, herdrKey]);
}

/**
 * Ответ на вариант диалога: `3` — цифрой; `p2` — меню без номеров (стрелкой-курсором):
 * наверх до упора, вниз на нужную строку, Enter.
 */
export function chooseOption(ref: TerminalRef, key: string): void {
  if (/^\d$/.test(key)) {
    pressKey(ref, key as `${number}`);
    return;
  }
  const m = /^p(\d)$/.exec(key);
  if (!m?.[1]) throw new Error(`option ${key} not recognized`);
  for (let i = 0; i < 8; i += 1) pressKey(ref, 'up');
  for (let i = 0; i < Number(m[1]); i += 1) pressKey(ref, 'down');
  pressKey(ref, 'enter');
}

/** Набрать строку и отправить (будильник Codex: «пришло сообщение»). Только tmux. */
export function typeLine(ref: TerminalRef, text: string): void {
  if (ref.kind !== 'tmux') throw new Error('typing text works only in tmux');
  run('tmux', ['send-keys', '-t', ref.target, '-l', text]);
  run('tmux', ['send-keys', '-t', ref.target, 'Enter']);
}

/** Вопрос в терминале: текст и варианты «1. Yes / 2. No». */
export interface ScreenDialog {
  /** Причина «ждёт»: английская фраза (запасная), для людей — `reasonCode`. */
  reason: string;
  /** Фиксированная причина кодом: Hub скажет её на языке сервера. У вопросов из самого терминала кода нет. */
  reasonCode?: Coded;
  question: string;
  options: Array<{ key: string; label: string }>;
}

const BOX = /^[\s│┃|╭╮╰╯─━┌┐└┘]+|[\s│┃|╭╮╰╯─━┌┐└┘]+$/g;
const OPTION = /^(?:[❯>›]\s*)?(\d)[.)]\s+(.{1,120})$/;

/**
 * Меню без номеров: строка с курсором «❯ Вариант» и соседние строки, текст которых начинается
 * в той же колонке («  Другой вариант»). Ключ варианта — `p<номер сверху>`.
 */
function cursorMenu(
  raw: string[],
): { first: number; options: ScreenDialog['options'] } | undefined {
  const cursor = raw.findIndex((l) => /[❯›]\s+\D/.test(l) && !/[❯›]\s*\d[.)]/.test(l));
  if (cursor < 0) return undefined;
  const line = raw[cursor] ?? '';
  const col =
    line.search(/[❯›]/) + (/[❯›]\s+/.exec(line.slice(line.search(/[❯›]/)))?.[0].length ?? 2);
  const isOption = (l: string | undefined) =>
    l !== undefined &&
    l.length > col &&
    /\S/.test(l[col] ?? '') &&
    /^\s*$/.test(l.slice(0, col).replace(/[❯›│┃|]/g, ' '));
  let first = cursor;
  while (first > 0 && isOption(raw[first - 1])) first -= 1;
  let last = cursor;
  while (last < raw.length - 1 && isOption(raw[last + 1])) last += 1;
  const options = raw
    .slice(first, last + 1)
    .map((l, i) => ({ key: `p${i}`, label: l.slice(col).replace(BOX, '').trim().slice(0, 80) }))
    .filter((o) => o.label)
    .slice(0, 6);
  return options.length >= 2 ? { first, options } : undefined;
}

/** Вопрос в карточке Discord: не длиннее предела обмена (`dialogSchema`). */
export const DIALOG_QUESTION_MAX = 1500;

/**
 * Сократить текст до `max` знаков, оставив начало и конец: в хвосте обычно конец команды и сам
 * вопрос. Обрезка помечена («пропущено N симв.»), режем по границам строк, где это недалеко.
 */
export function clipMiddle(
  text: string,
  max: number,
  marker: (skipped: number) => string = (n) => `… ${n} chars skipped …`,
): string {
  if (text.length <= max) return text;
  const reserve = `\n${marker(text.length)}\n`.length;
  const room = Math.max(0, max - reserve);
  const headLen = Math.floor(room * 0.4);
  const tailLen = room - headLen;
  let head = text.slice(0, headLen);
  let tail = tailLen > 0 ? text.slice(text.length - tailLen) : '';
  const cut = head.lastIndexOf('\n');
  if (cut > headLen / 2) head = head.slice(0, cut);
  const nl = tail.indexOf('\n');
  if (nl >= 0 && nl < tailLen / 2) tail = tail.slice(nl + 1);
  return `${head}\n${marker(text.length - head.length - tail.length)}\n${tail}`;
}

/** Верх диалога: угол рамки или сплошная линия на всю ширину (пунктир ╌ — внутри диалога). */
const DIALOG_TOP = /^\s*[╭┌]|^\s*[─━]{10,}\s*$/;
/** Строка только из рамок и линий. */
const RULE_ONLY = /^[\s─━╌┄┈═╭╮╰╯│┃├┤┌┐└┘]+$/;
/** Тикающее предупреждение Claude Code: «…will automatically block this request in 1:25…». */
const BLOCK_NOTICE = /will automatically (?:block|deny|reject|cancel)\b/i;
/** Codex без рамки начинает диалог вопросом «Would you like to run the following command?». */
const CODEX_ASK = /^\s*Would you like to .*\bfollowing\b/i;
/** Диалог без рамки и без вопроса-начала: сколько непустых строк над вариантами берём. */
const NO_FRAME_LINES = 14;

/** Строки диалога от его начала до первого варианта: без рамок, линий и тикающего отсчёта. */
function dialogQuestion(raw: string[], first: number): string {
  let from = -1;
  for (let i = first - 1; i >= 0; i -= 1)
    if (DIALOG_TOP.test(raw[i] ?? '')) {
      from = i + 1;
      break;
    }
  if (from < 0)
    for (let i = first - 1; i >= 0; i -= 1)
      if (CODEX_ASK.test(raw[i] ?? '')) {
        from = i;
        break;
      }
  if (from < 0) {
    from = first;
    for (let seen = 0; from > 0 && seen < NO_FRAME_LINES; from -= 1)
      if ((raw[from - 1] ?? '').trim() !== '') seen += 1;
  }
  const lines: string[] = [];
  for (const line of raw.slice(from, first)) {
    const text = /^\s*[│┃]/.test(line)
      ? line.replace(/^\s*[│┃] ?/, '').replace(/\s*[│┃]\s*$/, '')
      : line;
    if (BLOCK_NOTICE.test(text) || (text.trim() !== '' && RULE_ONLY.test(text))) continue;
    if (text.trim() === '' && (lines.length === 0 || lines[lines.length - 1] === '')) continue;
    lines.push(text.trimEnd());
  }
  while (lines[lines.length - 1] === '') lines.pop();
  const indent = Math.min(
    ...lines.filter((l) => l !== '').map((l) => /^ */.exec(l)?.[0].length ?? 0),
  );
  const cut = Number.isFinite(indent) ? indent : 0;
  return clipMiddle(lines.map((l) => l.slice(cut)).join('\n'), DIALOG_QUESTION_MAX);
}

/**
 * Диалог внизу экрана: строки вариантов и весь вопрос над ними — от верха диалога (рамка или
 * линия), а не последние строки. Без нумерованных вариантов — только причина (Enter/Esc).
 */
export function screenDialog(screen: string): ScreenDialog | undefined {
  const wait = screenWait(screen);
  if (!wait) return undefined;
  const { reason, reasonCode } = wait;
  const raw = screen.split('\n');
  const base = Math.max(0, raw.length - 24);
  const lines = raw.slice(base).map((line) => line.replace(BOX, ''));
  const options: ScreenDialog['options'] = [];
  let first = -1;
  lines.forEach((line, i) => {
    const m = OPTION.exec(line);
    if (!m?.[1] || !m[2]) return;
    // «1.» в тексте команды выше не в счёт: варианты — последний ряд, начатый с единицы.
    if (m[1] === '1' && options.length > 0) {
      options.length = 0;
      first = -1;
    }
    if (options.some((o) => o.key === m[1])) return;
    if (first < 0) first = i;
    options.push({ key: m[1], label: m[2].trim() });
  });
  if (options.length === 0) {
    const menu = cursorMenu(raw.slice(base));
    if (menu)
      return {
        reason,
        ...(reasonCode ? { reasonCode } : {}),
        question: dialogQuestion(raw, base + menu.first),
        options: menu.options,
      };
  }
  return {
    reason,
    ...(reasonCode ? { reasonCode } : {}),
    question: dialogQuestion(raw, first >= 0 ? base + first : raw.length),
    options: options.slice(0, 6),
  };
}

const TIMER =
  '(?:\\d{1,2}:\\d{2}(?::\\d{2})?|\\d+\\s*h(?:\\s*\\d+\\s*m)?(?:\\s*\\d+\\s*s)?|\\d+\\s*m(?:in)?(?:\\s*\\d+\\s*s)?|\\d+\\s*s(?:ec)?)';
const TIMER_AFTER_WORD = new RegExp(
  `\\b(in|for|after|within|remaining|left|elapsed|since)\\s+${TIMER}(?![\\p{L}\\p{N}:])`,
  'giu',
);
const TIMER_BEFORE_WORD = new RegExp(`${TIMER}\\s+(?:left|remaining|elapsed|ago)\\b`, 'giu');
const SPINNER = /^\s*[✻✽✶✳✢✦◐◓◑◒⠀-⣿]+\s*/u;

/**
 * Вопрос без того, что тикает: отсчёт («in 1:25», «in 12s», «1m 5s left»), скобки после «…» у
 * спиннера и значок спиннера. Остальные цифры остаются: `kill 1234` и `kill 5678` — разные
 * вопросы.
 */
function stableQuestion(question: string): string {
  return question
    .split('\n')
    .map((line) =>
      line
        .replace(SPINNER, '')
        .replace(/(…|\.\.\.)\s*\([^)\n]*\)/g, '$1')
        .replace(TIMER_AFTER_WORD, '$1 ⏱')
        .replace(TIMER_BEFORE_WORD, '⏱')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * Ключ вопроса: один и тот же вопрос с теми же вариантами — один ключ, что бы ни тикало на
 * экране. По нему решаем, нужна ли новая карточка.
 */
export function dialogKey(dialog: Pick<ScreenDialog, 'question' | 'options'>): string {
  const options = dialog.options.map((o) => `${o.key}:${o.label}`).join('|');
  return `${stableQuestion(dialog.question)}\n--\n${options}`;
}

/** Идёт сжатие разговора: строка «Compacting conversation…» в нижних строках экрана. */
export function screenCompacting(screen: string): boolean {
  const tail = screen
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(-8);
  return tail.some((line) =>
    /^\s*[^\p{L}\p{N}\s]{1,2}\s+compacting|compacting conversation/iu.test(line),
  );
}

/**
 * Экран ждёт человека: диалог разрешения/выбора Claude Code или Codex
 * («Do you want to…», «❯ 1. Yes», «Allow …?»). Проверяем низ экрана.
 */
export function screenWaits(screen: string): string | undefined {
  return screenWait(screen)?.reason;
}

function screenWait(screen: string): { reason: string; reasonCode?: Coded } | undefined {
  const tail = screen.split('\n').slice(-18).join('\n');
  const m =
    /Do you want to ([^\n?]{3,120})\?/i.exec(tail) ??
    /(Allow [^\n?]{3,120})\?/i.exec(tail) ??
    /(Would you like to [^\n?]{3,120})\?/i.exec(tail);
  if (m?.[1]) return { reason: m[1].trim() };
  if (/trust the files in this folder|I trust this folder|review what's in this folder/i.test(tail))
    return { reason: 'whether to trust the project folder', reasonCode: coded('dialog.trust', {}) };
  if (/enter to confirm\s*·\s*esc to cancel/i.test(tail))
    return { reason: 'a choice in the terminal', reasonCode: coded('dialog.choice', {}) };
  if (/❯\s*1\.\s*Yes/.test(tail) || /Press Enter to continue/i.test(tail))
    return { reason: 'a dialog in the terminal', reasonCode: coded('dialog.terminal', {}) };
  return undefined;
}

/**
 * Сколько фоновых задач у агента — по подвалу экрана (ниже последней черты):
 * Claude — «· 2 shells, 1 agent · ↓ to manage», «3 background tasks»; Codex — «1 background terminal».
 * Строки выше черты (итоги ответа вроде «1 shell still running») не считаем, чтобы не задвоить.
 */
export function backgroundTasks(screen: string): number {
  const lines = screen.split('\n');
  let rule = -1;
  lines.forEach((line, i) => {
    if (/^\s*[─━]{20,}\s*$/.test(line)) rule = i;
  });
  const footer = lines.slice(rule + 1).join('\n');
  let total = 0;
  for (const m of footer.matchAll(
    /(\d+)\s+(?:background\s+(?:tasks?|terminals?|shells?|agents?)|shells?|bash(?:es)?|agents?|monitors?|tasks?\b)/gi,
  ))
    total += Number(m[1]);
  return Math.min(total, 99);
}
