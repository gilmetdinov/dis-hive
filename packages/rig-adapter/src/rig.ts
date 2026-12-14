import type { Key } from 'hive-server/terminal';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseSeats, type Seat } from './seats.js';

const execFileAsync = promisify(execFile);

/** Порт к `rig` CLI: в тестах и dry-run подменяется. */
export interface RigPort {
  listSeats(): Promise<Seat[]>;
  /** Экран панели места (read-only) — для детекта компакции. */
  capture(seatId: string): Promise<string>;
  /** Доставка текста в место. */
  send(seatId: string, text: string): Promise<void>;
  /** Экран места для Discord (👀). */
  screen(seatId: string, lines: number): Promise<string>;
  /** Клавиша в терминал места (⏎/⎋ из Discord, по кнопке владельца). */
  key(seatId: string, key: Key): Promise<void>;
  /** up/down/restart рига по кнопке владельца; вывод команды. */
  lifecycle(action: 'up' | 'down' | 'restart'): Promise<string>;
}

/** Реальный `rig`: только execFile с массивом аргументов, без shell. */
export class RigCli implements RigPort {
  constructor(
    private readonly rigName: string,
    private readonly bin = 'rig',
  ) {}

  async listSeats(): Promise<Seat[]> {
    const { stdout } = await execFileAsync(
      this.bin,
      ['ps', '--nodes', '--rig', this.rigName, '--json', '--full'],
      { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return parseSeats(JSON.parse(stdout) as unknown);
  }

  async capture(seatId: string): Promise<string> {
    const { stdout } = await execFileAsync(this.bin, ['capture', seatId, '--lines', '15'], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  }

  async screen(seatId: string, lines: number): Promise<string> {
    const { stdout } = await execFileAsync(
      this.bin,
      ['capture', seatId, '--lines', String(lines)],
      {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    return stdout;
  }

  async key(seatId: string, key: Key): Promise<void> {
    // Места OpenRig — tmux-сессии с каноническим именем (`orch-lead@tl`).
    const tmuxKey =
      { enter: 'Enter', escape: 'Escape', up: 'Up', down: 'Down' }[key as string] ?? key;
    if (!/^(Enter|Escape|Up|Down|\d)$/.test(tmuxKey))
      throw new Error(`клавиша ${key} не поддерживается`);
    await execFileAsync('tmux', ['send-keys', '-t', seatId, tmuxKey], { timeout: 10_000 });
  }

  /** Через `rig-hub` владельца, если он есть (поднимет и откроет вью в herdr), иначе `rig`. */
  lifecycle(action: 'up' | 'down' | 'restart'): Promise<string> {
    const hub = join(homedir(), '.local', 'bin', 'rig-hub');
    const [bin, args] = existsSync(hub)
      ? [hub, [action, this.rigName]]
      : action === 'up'
        ? [this.bin, ['up', this.rigName, '--existing', '--yes']]
        : action === 'down'
          ? [this.bin, ['down', this.rigName]]
          : [this.bin, ['down', this.rigName]];
    return new Promise((resolve, reject) => {
      const child = execFile(
        bin,
        args,
        { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const out = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim();
          if (error) reject(new Error(`${error.message}\n${out}`.slice(-4000)));
          else resolve(out);
        },
      );
      // rig-hub down/restart спрашивает «[y/N]» — подтверждение уже дано кнопкой в Discord.
      child.stdin?.end('y\n');
    });
  }

  async send(seatId: string, text: string): Promise<void> {
    // Ненулевой код (в т.ч. guard интерактивного промпта) → execFile бросает ошибку.
    await execFileAsync(this.bin, ['send', seatId, text], { timeout: 30_000 });
  }
}
