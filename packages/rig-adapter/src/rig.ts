import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseSeats, type Seat } from './seats.js';

const execFileAsync = promisify(execFile);

/** Порт к `rig` CLI: в тестах и dry-run подменяется. */
export interface RigPort {
  listSeats(): Promise<Seat[]>;
  /** Экран панели места (read-only) — для детекта компакции. */
  capture(seatId: string): Promise<string>;
  /** Единственная мутирующая операция адаптера. */
  send(seatId: string, text: string): Promise<void>;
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

  async send(seatId: string, text: string): Promise<void> {
    // Ненулевой код (в т.ч. guard интерактивного промпта) → execFile бросает ошибку.
    await execFileAsync(this.bin, ['send', seatId, text], { timeout: 30_000 });
  }
}
