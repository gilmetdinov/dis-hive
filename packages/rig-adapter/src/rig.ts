import type { Key } from 'hive-server/terminal';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseSeats, type Seat } from './seats.js';

const execFileAsync = promisify(execFile);

/** Port to the `rig` CLI: replaced in tests and dry-run. */
export interface RigPort {
  listSeats(): Promise<Seat[]>;
  /** The seat's pane screen (read-only), for compaction detection. */
  capture(seatId: string): Promise<string>;
  /** Deliver text into a seat. */
  send(seatId: string, text: string): Promise<void>;
  /** The seat screen for Discord (👀). */
  screen(seatId: string, lines: number): Promise<string>;
  /** A key into the seat terminal (⏎/⎋ from Discord, on the owner's button). */
  key(seatId: string, key: Key): Promise<void>;
  /** Rig up/down/restart on the owner's button; command output. */
  lifecycle(action: 'up' | 'down' | 'restart'): Promise<string>;
}

/** The real `rig`: execFile with an argument array only, no shell. */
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
    // OpenRig seats are tmux sessions with the canonical name (`orch-lead@tl`).
    const tmuxKey =
      { enter: 'Enter', escape: 'Escape', up: 'Up', down: 'Down' }[key as string] ?? key;
    if (!/^(Enter|Escape|Up|Down|\d)$/.test(tmuxKey))
      throw new Error(`key ${key} is not supported`);
    await execFileAsync('tmux', ['send-keys', '-t', seatId, tmuxKey], { timeout: 10_000 });
  }

  /** Via `rig-hub` if present (brings up and opens a view in herdr), otherwise `rig`. */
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
      // rig-hub down/restart asks "[y/N]": the button in Discord already confirmed it.
      child.stdin?.end('y\n');
    });
  }

  async send(seatId: string, text: string): Promise<void> {
    // A non-zero exit (incl. the interactive prompt guard) → execFile throws.
    await execFileAsync(this.bin, ['send', seatId, text], { timeout: 30_000 });
  }
}
