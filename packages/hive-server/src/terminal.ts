import { execFileSync } from 'node:child_process';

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
    throw new Error(`клавиша ${key} не поддерживается`);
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
  if (!m?.[1]) throw new Error(`вариант ${key} не распознан`);
  for (let i = 0; i < 8; i += 1) pressKey(ref, 'up');
  for (let i = 0; i < Number(m[1]); i += 1) pressKey(ref, 'down');
  pressKey(ref, 'enter');
}

/** Набрать строку и отправить (будильник Codex: «пришло сообщение»). Только tmux. */
export function typeLine(ref: TerminalRef, text: string): void {
  if (ref.kind !== 'tmux') throw new Error('ввод текста — только в tmux');
  run('tmux', ['send-keys', '-t', ref.target, '-l', text]);
  run('tmux', ['send-keys', '-t', ref.target, 'Enter']);
}

/** Вопрос в терминале: текст и варианты «1. Yes / 2. No». */
export interface ScreenDialog {
  reason: string;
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

/**
 * Диалог внизу экрана: строки вариантов и несколько строк вопроса над ними.
 * Без нумерованных вариантов — только причина (Enter/Esc).
 */
export function screenDialog(screen: string): ScreenDialog | undefined {
  const reason = screenWaits(screen);
  if (!reason) return undefined;
  const lines = screen
    .split('\n')
    .slice(-24)
    .map((line) => line.replace(BOX, ''));
  const options: ScreenDialog['options'] = [];
  let first = -1;
  lines.forEach((line, i) => {
    const m = OPTION.exec(line);
    if (!m?.[1] || !m[2] || options.some((o) => o.key === m[1])) return;
    if (first < 0) first = i;
    options.push({ key: m[1], label: m[2].trim() });
  });
  if (options.length === 0) {
    const menu = cursorMenu(screen.split('\n').slice(-24));
    if (menu) {
      const question = lines
        .slice(0, menu.first)
        .filter((l) => l.trim() !== '')
        .slice(-6)
        .join('\n')
        .slice(-1500);
      return { reason, question, options: menu.options };
    }
  }
  const above = (first >= 0 ? lines.slice(0, first) : lines).filter((l) => l.trim() !== '');
  const question = above.slice(-6).join('\n').slice(-1500);
  return { reason, question, options: options.slice(0, 6) };
}

/**
 * Экран ждёт человека: диалог разрешения/выбора Claude Code или Codex
 * («Do you want to…», «❯ 1. Yes», «Allow …?»). Проверяем низ экрана.
 */
export function screenWaits(screen: string): string | undefined {
  const tail = screen.split('\n').slice(-18).join('\n');
  const m =
    /Do you want to ([^\n?]{3,120})\?/i.exec(tail) ??
    /(Allow [^\n?]{3,120})\?/i.exec(tail) ??
    /(Would you like to [^\n?]{3,120})\?/i.exec(tail);
  if (m) return m[1]?.trim();
  if (/trust the files in this folder|I trust this folder|review what's in this folder/i.test(tail))
    return 'доверять ли папке проекта';
  if (/enter to confirm\s*·\s*esc to cancel/i.test(tail)) return 'выбор в терминале';
  if (/❯\s*1\.\s*Yes/.test(tail) || /Press Enter to continue/i.test(tail))
    return 'диалог в терминале';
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
