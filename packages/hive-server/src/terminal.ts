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

export type Key = 'enter' | 'escape';

export function pressKey(ref: TerminalRef, key: Key): void {
  if (ref.kind === 'tmux')
    run('tmux', ['send-keys', '-t', ref.target, key === 'enter' ? 'Enter' : 'Escape']);
  else run('herdr', ['pane', 'send-keys', ref.pane, key === 'enter' ? 'enter' : 'esc']);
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
  if (/❯\s*1\.\s*Yes/.test(tail) || /Press Enter to continue/i.test(tail))
    return 'диалог в терминале';
  return undefined;
}
