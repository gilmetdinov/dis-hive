import { TranscriptTail } from 'connector-openrig';
import type { AgentDecl, AgentStatus, DeliveredMessage } from 'hive-server/wire';
import { existsSync } from 'node:fs';
import { activityOf } from 'hive-server/activity';
import { cleanScreen, screenDialog, type Key } from 'hive-server/terminal';
import { coded, CodedError, said, type Coded, type Language } from 'hive-server/i18n';
import { formatDelivery, formatStop, truncateReply } from './format.js';
import { ReplyGate, REPLY_WINDOW_MS } from './gate.js';
import { assignAgentNames } from './names.js';
import { decideReadiness, screenShowsCompacting } from './readiness.js';
import type { RigPort } from './rig.js';
import type { Seat } from './seats.js';

export const RETRY_MS = 15_000;
/** Сколько держим недоставленное сообщение, прежде чем сдаться. */
export const QUEUE_TTL_MS = REPLY_WINDOW_MS;
const SEATS_CACHE_MS = 3_000;

interface QueueItem {
  kind: 'deliver' | 'stop';
  seatId: string;
  agent: string;
  text: string;
  /** Discord msg id (для deliver) — по нему ловим начало хода. */
  msgId?: string;
  enqueuedAt: number;
  nextTryAt: number;
  noticed: boolean;
}

interface SeatRuntime {
  tail: TranscriptTail;
  gate: ReplyGate;
}

export interface AdapterOptions {
  rig: RigPort;
  /** Отправка `post` в Hub. */
  post: (agent: string, text: string, replyTo?: string, notice?: Coded, tail?: Coded) => void;
  /** Язык сервера (сообщает Hub): на нём агент пишет людям. */
  language?: () => Language | undefined;
  dryRun?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** Управляемая компакция по файлам проекта (подменяется в тестах). */
  compactionActive?: (seat: Seat) => boolean;
  makeTail?: (path: string) => TranscriptTail;
}

/** Склейка: Hub-события ↔ `rig` CLI. Вся ветвящаяся логика — в чистых модулях. */
export class RigAdapter {
  private readonly rig: RigPort;
  private readonly post: AdapterOptions['post'];
  private readonly language: () => Language | undefined;
  private readonly dryRun: boolean;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly compactionActive: (seat: Seat) => boolean;
  private readonly makeTail: (path: string) => TranscriptTail;

  /** имя агента → место */
  private agentToSeat = new Map<string, string>();
  private seats = new Map<string, Seat>();
  private seatsAt = 0;
  private queue: QueueItem[] = [];
  private runtimes = new Map<string, SeatRuntime>();
  private warnedNoTranscript = new Set<string>();
  private ticking = false;

  constructor(options: AdapterOptions) {
    this.rig = options.rig;
    this.post = options.post;
    this.language = options.language ?? (() => undefined);
    this.dryRun = options.dryRun ?? false;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.compactionActive = options.compactionActive ?? (() => false);
    this.makeTail = options.makeTail ?? ((path) => new TranscriptTail(path));
  }

  /** Обнаружение мест и декларации агентов для `hello`. */
  async discover(): Promise<AgentDecl[]> {
    await this.refreshSeats(true);
    const names = assignAgentNames([...this.seats.keys()]);
    this.agentToSeat = new Map([...names].map(([seat, name]) => [name, seat]));
    const decls: AgentDecl[] = [];
    for (const [seatId, name] of names) {
      const seat = this.seats.get(seatId);
      const decl: AgentDecl = {
        name,
        harness: 'openrig',
        open: false,
        attach: false,
        persistent: true,
      };
      if (seat?.role) decl.role = seat.role;
      if (seat?.cwd) decl.cwd = seat.cwd.slice(0, 300);
      decls.push(decl);
    }
    return decls;
  }

  seatOf(agent: string): string | undefined {
    return this.agentToSeat.get(agent);
  }

  /** Риг для офиса: сколько мест запущено. */
  rigSummary(): { running: number; total: number } {
    const seats = [...this.seats.values()].filter((s) => s.nodeKind === 'agent');
    return {
      running: seats.filter((s) => s.lifecycleState === 'running').length,
      total: seats.length,
    };
  }

  /** Статус каждого места для офиса Discord: состояние, шаг, модель, контекст. */
  async statuses(): Promise<AgentStatus[]> {
    await this.refreshSeats(false);
    const out: AgentStatus[] = [];
    for (const [agent, seatId] of this.agentToSeat) {
      const seat = this.seats.get(seatId);
      const status: AgentStatus = { agent, state: 'idle', controls: ['peek', 'keys'] };
      if (seat?.model) status.model = seat.model;
      if (seat?.contextPct !== undefined) status.contextPct = seat.contextPct;
      if (seat?.contextTokens) status.contextTokens = seat.contextTokens;
      if (!seat || seat.lifecycleState !== 'running') {
        const crashed = seat && !seat.intentionallyStopped && seat.lifecycleState !== 'recoverable';
        status.state = crashed ? 'error' : 'offline';
        if (crashed && seat?.latestError) status.reason = seat.latestError.slice(0, 300);
        status.controls = [];
        out.push(status);
        continue;
      }
      // Работает ли место — знает риг; что именно делает — транскрипт.
      const rigBusy = ['running', 'working', 'busy'].includes(seat.activity);
      status.state = rigBusy ? 'working' : 'idle';
      if (seat.transcriptPath && existsSync(seat.transcriptPath)) {
        try {
          const activity = activityOf(seat.transcriptPath);
          if (seat.activity === 'unknown' && activity.state === 'working') status.state = 'working';
          if (activity.activity && status.state === 'working')
            status.activity = activity.activity.slice(0, 200);
          if (activity.act && status.state === 'working') status.act = activity.act;
          if (activity.subagents) status.subagents = activity.subagents;
          if (activity.outputTokens) status.outputTokens = activity.outputTokens;
          if (activity.lastAt) status.lastAt = activity.lastAt;
          if (!status.model && activity.model) status.model = activity.model;
        } catch {
          // транскрипт не прочитался — по активности рига
        }
      }
      if (seat.needsAttention) {
        status.state = 'waiting';
        try {
          const dialog = screenDialog(cleanScreen(await this.rig.capture(seat.id)));
          status.reason = (dialog?.reason ?? said('rig.waiting', {}).text).slice(0, 300);
          status.reasonCode = dialog ? dialog.reasonCode : coded('rig.waiting', {});
          if (dialog) status.dialog = { question: dialog.question, options: dialog.options };
        } catch {
          status.reason = said('rig.waiting', {}).text;
          status.reasonCode = coded('rig.waiting', {});
        }
      } else if (await this.isCompacting(seat)) status.state = 'compacting';
      out.push(status);
    }
    return out;
  }

  async screen(agent: string): Promise<string> {
    const seatId = this.agentToSeat.get(agent);
    if (!seatId) throw new CodedError('rig.noSeat', { agent });
    return cleanScreen(await this.rig.screen(seatId, 45));
  }

  /** Вариант диалога: цифрой или стрелками по меню без номеров (`p2`). */
  async choose(agent: string, key: string): Promise<void> {
    if (/^\d$/.test(key)) return this.key(agent, key as `${number}`);
    const n = Number(/^p(\d)$/.exec(key)?.[1] ?? NaN);
    if (!Number.isFinite(n)) throw new CodedError('rig.needOption', {});
    for (let i = 0; i < 8; i += 1) await this.key(agent, 'up');
    for (let i = 0; i < n; i += 1) await this.key(agent, 'down');
    await this.key(agent, 'enter');
  }

  async key(agent: string, key: Key): Promise<void> {
    const seatId = this.agentToSeat.get(agent);
    if (!seatId) throw new CodedError('rig.noSeat', { agent });
    await this.rig.key(seatId, key);
  }

  onDeliver(agent: string, msg: DeliveredMessage): void {
    const seatId = this.agentToSeat.get(agent);
    if (!seatId) return this.log(`deliver for an unknown agent ${agent}`);
    this.enqueue({
      kind: 'deliver',
      seatId,
      agent,
      text: formatDelivery(msg.author, msg.id, msg.text, this.language()),
      msgId: msg.id,
    });
  }

  onStop(agent: string, by: string): void {
    const seatId = this.agentToSeat.get(agent);
    if (!seatId) return this.log(`stop for an unknown agent ${agent}`);
    // Ещё не доставленные задачи этому месту теряют смысл: стоп их отменяет.
    this.queue = this.queue.filter((q) => !(q.seatId === seatId && q.kind === 'deliver'));
    this.enqueue({ kind: 'stop', seatId, agent, text: formatStop(by) });
  }

  private enqueue(item: Pick<QueueItem, 'kind' | 'seatId' | 'agent' | 'text' | 'msgId'>): void {
    const t = this.now();
    this.queue.push({ ...item, enqueuedAt: t, nextTryAt: t, noticed: false });
  }

  get queued(): number {
    return this.queue.length;
  }

  /** Один шаг: очередь доставки + хвосты транскриптов. Не реентерабелен. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const needsRig =
        this.queue.length > 0 || [...this.runtimes.values()].some((r) => r.gate.active);
      if (needsRig) await this.refreshSeats(false);
      await this.processQueue();
      this.pollTails();
    } catch (error) {
      this.log(`tick: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  private async refreshSeats(force: boolean): Promise<void> {
    const t = this.now();
    if (!force && t - this.seatsAt < SEATS_CACHE_MS) return;
    const list = await this.rig.listSeats();
    this.seats = new Map(list.map((s) => [s.id, s]));
    this.seatsAt = t;
    // Транскрипт мог смениться (компакция/рестарт места).
    for (const [seatId, rt] of this.runtimes) {
      const path = this.seats.get(seatId)?.transcriptPath;
      if (path && path !== rt.tail.currentPath()) rt.tail.switchPath(path);
    }
  }

  private async processQueue(): Promise<void> {
    const blocked = new Set<string>();
    const remaining: QueueItem[] = [];
    for (const item of this.queue) {
      const t = this.now();
      if (t - item.enqueuedAt > QUEUE_TTL_MS) {
        const lost = said('rig.undelivered', {});
        this.post(item.agent, lost.text, undefined, lost.coded);
        continue;
      }
      // Порядок внутри места сохраняем: пока первое не ушло, остальные ждут.
      if (blocked.has(item.seatId) || t < item.nextTryAt) {
        blocked.add(item.seatId);
        remaining.push(item);
        continue;
      }
      const seat = this.seats.get(item.seatId);
      const compacting = await this.isCompacting(seat);
      const readiness = decideReadiness(seat, compacting);
      if (!readiness.ready) {
        this.log(`${item.seatId}: ${readiness.state} (${readiness.reason ?? ''}), retry in 15 s`);
        if (!item.noticed) {
          item.noticed = true;
          const queued = said('rig.queued', {});
          this.post(item.agent, queued.text, undefined, queued.coded);
        }
        item.nextTryAt = t + RETRY_MS;
        blocked.add(item.seatId);
        remaining.push(item);
        continue;
      }
      if (!(await this.sendOut(item, seat))) {
        item.nextTryAt = t + RETRY_MS;
        blocked.add(item.seatId);
        remaining.push(item);
      }
    }
    this.queue = remaining;
  }

  private async isCompacting(seat: Seat | undefined): Promise<boolean> {
    if (!seat || seat.lifecycleState !== 'running') return false;
    if (this.compactionActive(seat)) return true;
    try {
      return screenShowsCompacting(await this.rig.capture(seat.id));
    } catch {
      // не смогли прочитать экран — не блокируем по догадке
      return false;
    }
  }

  private async sendOut(item: QueueItem, seat: Seat | undefined): Promise<boolean> {
    const runtime =
      item.kind === 'deliver' && !this.dryRun ? this.runtimeFor(item.seatId, seat) : undefined;
    // База хвоста — до отправки, чтобы не пропустить свой ввод.
    runtime?.tail.seekEnd();
    if (this.dryRun) {
      this.log(`[dry-run] rig send ${item.seatId} ${JSON.stringify(item.text)}`);
      return true;
    }
    try {
      await this.rig.send(item.seatId, item.text);
    } catch (error) {
      this.log(
        `rig send ${item.seatId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    if (item.kind === 'deliver' && item.msgId) runtime?.gate.armed(item.msgId, this.now());
    return true;
  }

  private runtimeFor(seatId: string, seat: Seat | undefined): SeatRuntime | undefined {
    const existing = this.runtimes.get(seatId);
    if (existing) return existing;
    const path = seat?.transcriptPath;
    if (!path) {
      if (!this.warnedNoTranscript.has(seatId)) {
        this.warnedNoTranscript.add(seatId);
        this.log(
          `${seatId}: no transcript (${seat?.runtime ?? '?'}), replies are not mirrored to Discord`,
        );
      }
      return undefined;
    }
    const runtime = { tail: this.makeTail(path), gate: new ReplyGate() };
    this.runtimes.set(seatId, runtime);
    return runtime;
  }

  private pollTails(): void {
    const t = this.now();
    for (const [seatId, rt] of this.runtimes) {
      if (!rt.gate.active) continue;
      const out = rt.gate.feed(rt.tail.poll(), t);
      if (!out) continue;
      const agent = [...this.agentToSeat].find(([, id]) => id === seatId)?.[0];
      const text = truncateReply(out.turn.final || out.turn.interim);
      if (!agent) continue;
      if (text) {
        const stopped = out.turn.interrupted ? coded('rig.interrupted', {}) : undefined;
        this.post(agent, text, out.replyTo, undefined, stopped);
      } else if (out.turn.interrupted) {
        // Ход прервали до ответа: пометка — вся реплика. Кодом и текстом (старый Hub не знает `tail`,
        // а пустое сообщение Discord не примет).
        const stopped = said('rig.interrupted', {});
        this.post(agent, stopped.text, out.replyTo, stopped.coded);
      }
    }
  }
}
