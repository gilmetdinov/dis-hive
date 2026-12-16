import { randomUUID } from 'node:crypto';
import { teamOf, type Goal } from './goals.js';
import type { CloseReason, CloseReport, KeptWorktree, ManagedSessionInfo } from './wire.js';

/**
 * Отделы — временные пачки сессий под грант задачи: отработали или провалились — закрылись.
 * Закрывает Hub (не лид): решает здесь, исполняет сервис запуска на машине владельца отдела.
 * Закрытие записывается в Store и доводится после переподключения сервиса и рестарта Hub.
 *
 * Причины: владелец завершил задачу, лид закрыл, человек нажал «Закрыть отдел», грант исчерпан
 * и не продлён за 30 минут, все сессии отдела лежат дольше 15 минут, сессия отдела без открытой
 * задачи или гранта (сверка). Лид, ручные агенты и места OpenRig отделами не считаются никогда.
 */

/** Живым сотрудникам — время закоммитить и отчитаться. */
export const GRACE_MS = 2 * 60_000;
/** Исчерпанный грант ждёт продления. */
export const GRANT_OVER_MS = 30 * 60_000;
/** Все сессии отдела лежат. */
export const DEAD_MS = 15 * 60_000;
/** Сессия без задачи или гранта: столько с первого наблюдения (и не моложе этого сама). */
export const ORPHAN_MS = 10 * 60_000;
/** После рестарта Hub и (пере)подключения сервиса запуска картине ещё не верим. */
export const SETTLE_MS = 2 * 60_000;
/** Период сверки. */
export const SWEEP_MS = 3 * 60_000;
/** Наблюдения дальше друг от друга — цепочка прервалась (Hub лежал, связи не было): отсчёт заново. */
export const STALE_MS = 2 * SWEEP_MS + 60_000;
/** Повтор закрытия, которое сервис запуска не исполнил. */
export const RETRY_MS = 60_000;
/** Сколько помнить исполненные закрытия (повторный запрос того же — без нового круга). */
export const KEEP_DONE_MS = 24 * 60 * 60_000;

export interface DeptClosure {
  id: string;
  project: string;
  ownerId: string;
  dept: string;
  /** Кого закрыть; при `whole` сервис добавит все сессии с меткой этого отдела. */
  members: string[];
  whole: boolean;
  reason: CloseReason;
  /** Кто закрыл (человек или лид). */
  by?: string;
  requestedAt: number;
  /** До этого момента живые сотрудники сохраняют работу. */
  graceUntil: number;
  attempts: number;
  nextTryAt?: number;
  doneAt?: number;
}

/** Повторяющееся наблюдение: с какого момента, когда последний раз, сколько раз подряд. */
export interface Sighting {
  since: number;
  last: number;
  seen: number;
}

/** Что сверка помнит об отделе владельца между проходами (Store, переживает рестарт). */
export interface DeptWatch {
  dead?: Sighting;
  orphans?: Record<string, Sighting>;
}

export interface SessionView {
  name: string;
  dept?: string;
  lead?: boolean;
  running: boolean;
  /** Когда заведена (мс). */
  startedAt?: number;
}

export interface HostView {
  ownerId: string;
  /** Когда подключился (мс). */
  since: number;
  sessions: SessionView[];
}

/** Приказ закрыть, который вынесла сверка. */
export interface CloseOrder {
  ownerId: string;
  dept: string;
  members: string[];
  whole: boolean;
  reason: CloseReason;
}

/** Сессия сервиса запуска глазами сверки. */
export function sessionView(s: ManagedSessionInfo): SessionView {
  const started = s.startedAt ? Date.parse(s.startedAt) : Number.NaN;
  return {
    name: s.name,
    ...(s.dept ? { dept: s.dept } : {}),
    ...(s.lead ? { lead: true } : {}),
    running: s.running,
    ...(Number.isFinite(started) ? { startedAt: started } : {}),
  };
}

/** Ключ отдела владельца в проекте. */
export const deptKey = (ownerId: string, dept: string): string => `${ownerId}/${dept}`;

/** Сессия отдела: у неё метка отдела, и это не лид. Ручные агенты метки не имеют. */
export function isDeptSession(session: SessionView, lead?: string): boolean {
  return Boolean(session.dept) && !session.lead && session.name !== lead;
}

/** Сессию держит открытая задача владельца: активный или ждущий одобрения грант с ней. */
export function coveredByGrant(goals: Goal[], ownerId: string, name: string): boolean {
  return goals.some(
    (goal) =>
      goal.ownerId === ownerId &&
      goal.status !== 'done' &&
      goal.grants.some(
        (g) =>
          (g.status === 'active' || g.status === 'pending') &&
          (teamOf(g).includes(name) || (g.requestMembers ?? []).includes(name)),
      ),
  );
}

function sight(previous: Sighting | undefined, now: number): Sighting {
  return previous && now - previous.last <= STALE_MS
    ? { since: previous.since, last: now, seen: previous.seen + 1 }
    : { since: now, last: now, seen: 1 };
}

export interface SweepInput {
  now: number;
  /** Когда запущен Hub (мс). */
  hubSince: number;
  lead?: string;
  /** Незавершённые задачи проекта. */
  goals: Goal[];
  /** Сервисы запуска на связи. */
  hosts: HostView[];
  /** У агента работа на приёмке у человека: закрытие по таймеру ждёт. */
  reviewing: (name: string) => boolean;
  /** Отделы (ключ `deptKey`), которые уже закрываются. */
  closing: Set<string>;
  watch: Record<string, DeptWatch>;
}

/**
 * Сверка отделов проекта: что закрыть по таймерам и что запомнить до следующего прохода.
 * Решения только по подтверждённой картине: Hub и сервис запуска на связи не меньше `SETTLE_MS`,
 * сирота замечена дважды подряд с интервалом не меньше `ORPHAN_MS`, сессия не моложе его же.
 */
export function sweep(input: SweepInput): {
  orders: CloseOrder[];
  watch: Record<string, DeptWatch>;
} {
  const { now } = input;
  const orders: CloseOrder[] = [];
  const watch: Record<string, DeptWatch> = structuredClone(input.watch);
  const taken = (key: string) =>
    input.closing.has(key) || orders.some((o) => deptKey(o.ownerId, o.dept) === key);

  // Исчерпанный грант не продлили: сессии отдела не нужны, сервис запуска для решения не нужен.
  for (const goal of input.goals) {
    if (goal.status === 'done') continue;
    for (const grant of goal.grants) {
      if (grant.status !== 'active' || !grant.stopped || grant.stoppedAt === undefined) continue;
      if (now - grant.stoppedAt < GRANT_OVER_MS) continue;
      // Заявка на продление ждёт человека — он ещё не решил, закрывать рано.
      if (grant.requestPct !== undefined) continue;
      const key = deptKey(goal.ownerId, grant.agent);
      const team = teamOf(grant).filter((name) => name !== input.lead);
      if (taken(key) || team.some(input.reviewing)) continue;
      orders.push({
        ownerId: goal.ownerId,
        dept: grant.agent,
        members: team,
        whole: true,
        reason: 'grant_over',
      });
    }
  }

  if (now - input.hubSince < SETTLE_MS) return { orders, watch };
  for (const host of input.hosts) {
    // Только что подключился: состояние могло ещё не дойти — наблюдения не трогаем.
    if (now - host.since < SETTLE_MS) continue;
    const depts = new Map<string, SessionView[]>();
    for (const session of host.sessions)
      if (isDeptSession(session, input.lead) && session.dept)
        depts.set(session.dept, [...(depts.get(session.dept) ?? []), session]);
    const seen = new Set<string>();
    for (const [dept, list] of depts) {
      const key = deptKey(host.ownerId, dept);
      seen.add(key);
      const w: DeptWatch = { ...watch[key] };
      if (taken(key)) continue;
      const held = list.some((s) => input.reviewing(s.name));
      if (list.every((s) => !s.running)) w.dead = sight(w.dead, now);
      else delete w.dead;
      if (w.dead && now - w.dead.since >= DEAD_MS && !held) {
        orders.push({
          ownerId: host.ownerId,
          dept,
          members: list.map((s) => s.name),
          whole: true,
          reason: 'dead',
        });
        delete watch[key];
        continue;
      }
      const orphans: Record<string, Sighting> = {};
      for (const s of list) {
        if (coveredByGrant(input.goals, host.ownerId, s.name)) continue;
        if (s.startedAt !== undefined && now - s.startedAt < ORPHAN_MS) continue;
        orphans[s.name] = sight(w.orphans?.[s.name], now);
      }
      if (Object.keys(orphans).length > 0) w.orphans = orphans;
      else delete w.orphans;
      const due = Object.entries(orphans)
        .filter(([, x]) => x.seen >= 2 && now - x.since >= ORPHAN_MS)
        .map(([name]) => name);
      if (due.length > 0 && !held) {
        orders.push({
          ownerId: host.ownerId,
          dept,
          members: due,
          whole: due.length === list.length,
          reason: 'orphan',
        });
        delete watch[key];
        continue;
      }
      if (w.dead || w.orphans) watch[key] = w;
      else delete watch[key];
    }
    // Отделов этого владельца, которых больше нет, не помним.
    for (const key of Object.keys(watch))
      if (key.startsWith(`${host.ownerId}/`) && !seen.has(key)) delete watch[key];
  }
  return { orders, watch };
}

/** Итог закрытия, как его вернул сервис запуска. */
export interface CloseOutcome {
  ok: boolean;
  text: string;
  report?: CloseReport;
}

/** Где закрытия хранятся (Store Hub). */
export interface ClosureStore {
  closures(): DeptClosure[];
  putClosure(closure: DeptClosure): void;
  dropClosures(doneBefore: number): void;
}

/** Связь с Hub: кто живой, кому сказать, кто исполнит. */
export interface CloserPort {
  now(): number;
  /** Сотрудники закрытия, которые на связи: им дают время сохранить работу. */
  live(closure: DeptClosure): string[];
  /** Сказать живым: закрываемся, коммить и отчитайся. */
  warn(closure: DeptClosure, names: string[]): void;
  /** Отдать сервису запуска владельца; `undefined` — его нет на связи (закрытие подождёт). */
  execute(closure: DeptClosure): Promise<CloseOutcome> | undefined;
  /** Закрыто: грант, офис, итог в тред, карточки worktree. */
  finish(closure: DeptClosure, outcome: CloseOutcome): Promise<void>;
  /** Сервис запуска не смог закрыть: в журнал (повтор будет сам). */
  failed(closure: DeptClosure, outcome: CloseOutcome): void;
}

/**
 * Закрытия отделов: одна точка входа для всех причин. Идемпотентно: повторный запрос того же
 * отдела присоединяется к открытому закрытию. Ничего не держит в памяти, кроме того, что
 * исполняется прямо сейчас: после рестарта Hub всё продолжается из Store.
 */
export class DeptCloser {
  private readonly running = new Set<string>();

  constructor(
    private readonly store: ClosureStore,
    private readonly port: CloserPort,
  ) {}

  /** Незакрытые закрытия (проекта). */
  open(project?: string): DeptClosure[] {
    return this.store.closures().filter((c) => !c.doneAt && (!project || c.project === project));
  }

  /** Отделы проекта, которые закрываются (ключи `deptKey`). */
  closing(project: string): Set<string> {
    return new Set(this.open(project).map((c) => deptKey(c.ownerId, c.dept)));
  }

  /** Закрывается ли сессия (её отдел целиком или она сама). */
  isClosing(project: string, ownerId: string, name: string, dept?: string): boolean {
    return this.open(project).some(
      (c) =>
        c.ownerId === ownerId &&
        (c.members.includes(name) || (c.whole && dept !== undefined && c.dept === dept)),
    );
  }

  request(order: CloseOrder & { project: string; by?: string }): DeptClosure {
    const now = this.port.now();
    const existing = this.open(order.project).find(
      (c) => c.ownerId === order.ownerId && c.dept === order.dept && !this.running.has(c.id),
    );
    if (existing) {
      const fresh = order.members.filter((m) => !existing.members.includes(m));
      if ((existing.whole || !order.whole) && fresh.length === 0) return existing;
      const grown: DeptClosure = {
        ...existing,
        members: [...existing.members, ...fresh],
        whole: existing.whole || order.whole,
        ...(order.whole && !existing.whole ? { reason: order.reason } : {}),
      };
      const before = new Set(this.port.live(existing));
      const newcomers = this.port.live(grown).filter((name) => !before.has(name));
      if (newcomers.length > 0) {
        grown.graceUntil = Math.max(existing.graceUntil, now + GRACE_MS);
        this.port.warn(grown, newcomers);
      }
      this.store.putClosure(grown);
      void this.tick();
      return grown;
    }
    const closure: DeptClosure = {
      id: randomUUID().slice(0, 12),
      project: order.project,
      ownerId: order.ownerId,
      dept: order.dept,
      members: [...new Set(order.members)],
      whole: order.whole,
      reason: order.reason,
      ...(order.by ? { by: order.by } : {}),
      requestedAt: now,
      graceUntil: now,
      attempts: 0,
    };
    const live = this.port.live(closure);
    if (live.length > 0) {
      closure.graceUntil = now + GRACE_MS;
      this.port.warn(closure, live);
    }
    this.store.putClosure(closure);
    void this.tick();
    return closure;
  }

  /** Довести то, чему пора: время на сохранение вышло, сервис запуска на связи. */
  async tick(): Promise<void> {
    const now = this.port.now();
    this.store.dropClosures(now - KEEP_DONE_MS);
    const work: Array<Promise<void>> = [];
    for (const closure of this.open()) {
      if (this.running.has(closure.id)) continue;
      if (closure.graceUntil > now) continue;
      if (closure.nextTryAt !== undefined && closure.nextTryAt > now) continue;
      const pending = this.port.execute(closure);
      if (!pending) continue;
      this.running.add(closure.id);
      work.push(
        pending
          .catch((error: unknown) => ({ ok: false, text: String(error) }))
          .then((outcome) => this.settle(closure.id, outcome))
          .finally(() => this.running.delete(closure.id)),
      );
    }
    await Promise.all(work);
  }

  private async settle(id: string, outcome: CloseOutcome): Promise<void> {
    const closure = this.store.closures().find((c) => c.id === id);
    if (!closure) return;
    const now = this.port.now();
    if (outcome.ok) {
      closure.doneAt = now;
      delete closure.nextTryAt;
      this.store.putClosure(closure);
      await this.port.finish(closure, outcome);
      return;
    }
    closure.attempts += 1;
    closure.nextTryAt = now + RETRY_MS * Math.min(closure.attempts, 10);
    this.store.putClosure(closure);
    this.port.failed(closure, outcome);
  }
}

/** Карточка worktree, оставленного отделом с работой: решение за человеком. */
export interface WorktreeCard extends KeptWorktree {
  id: string;
  project: string;
  ownerId: string;
  dept: string;
  at: number;
  channelId?: string;
  messageId?: string;
}

/** Почему закрываемся — агентам (по-английски). */
export const REASON_FOR_AGENTS: Record<CloseReason, string> = {
  goal_done: 'the owner finished the task',
  lead: 'the lead closed it',
  human: 'the owner closed it from the office',
  grant_over: 'the grant ran out and was not extended within 30 minutes',
  dead: 'all its sessions were down for over 15 minutes',
  orphan: 'it has no open task or active grant',
};

/** Живому сотруднику перед закрытием: сохранить работу и отчитаться. */
export function closingNotice(closure: DeptClosure, lead: string | undefined): string {
  const what = closure.whole
    ? `department ${closure.dept} is closing`
    : `you are being closed in department ${closure.dept}`;
  const to = lead ? `the lead (send_to_agent to="${lead}")` : 'your department';
  return `⏹ dis-hive: ${what} (${REASON_FOR_AGENTS[closure.reason]}). You have 2 minutes: commit your work to your branch now and send ${to} one short message — what is done, what is not, the branch name. Do not start anything new; then the session stops.`;
}

/** Лиду после закрытия: кто остановлен, что с worktree. */
export function leadReport(closure: DeptClosure, report: CloseReport): string {
  const lines = [
    `🏁 Department ${closure.dept} is closed (${REASON_FOR_AGENTS[closure.reason]}). Stopped: ${report.stopped.join(', ') || 'nobody'}.`,
  ];
  if (report.removed.length > 0)
    lines.push(
      `Clean merged worktrees removed: ${report.removed
        .map(
          (w) =>
            `${w.path}${w.branch ? ` (branch ${w.branch} ${w.branchDeleted ? 'deleted' : 'kept'})` : ''}`,
        )
        .join(', ')}.`,
    );
  if (report.kept.length > 0)
    lines.push(
      `Left for the owner to decide (work inside): ${report.kept
        .map((w) => `${w.path}${w.branch ? ` (branch ${w.branch})` : ''}`)
        .join(', ')}.`,
    );
  if (report.skipped.length > 0)
    lines.push(`Not department sessions, left running: ${report.skipped.join(', ')}.`);
  return lines.join(' ');
}
