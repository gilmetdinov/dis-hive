import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DeptClosure, DeptWatch, WorktreeCard } from './departments.js';
import type { Goal } from './goals.js';
import { LANGUAGES, isLanguage, messages, type Language } from './i18n/index.js';
import {
  LockTimeoutError,
  keepCorruptCopy,
  withFileLock,
  writeAtomic,
  type StateLog,
} from './state-file.js';

/**
 * Постоянное состояние Hub в одном JSON-файле (`hub.json`): токены приглашений (только хеши),
 * проекты, лиды, задачи и гранты, язык. Сообщения и содержимое сессий здесь не хранятся (spec 6);
 * оперативное состояние, которое должно пережить рестарт, — в отдельном файле (`volatile.ts`).
 *
 * Файл пишут два процесса: Hub и CLI (`dis-hive invite`, `connect`, `setup`). Поэтому каждое
 * изменение — чтение, правка и запись под межпроцессной блокировкой (`state-file.ts`); чтение без
 * изменения блокировку не берёт — запись атомарная, читатель видит файл целиком.
 *
 * Формат с номером версии (`v`). Файл без номера — прежний формат (до версии 2): читается как есть,
 * неизвестные поля сохраняются при записи. Повреждённый файл не перезаписывается: копия
 * откладывается рядом, ошибка — громко в журнал и исключением `StoreError` (Hub не запускается).
 */

/** Текущая версия формата `hub.json`. 1 — файлы без поля `v`. */
export const STORE_VERSION = 2;

export type MemberRole = 'owner' | 'operator' | 'reader';

export interface Invite {
  /** sha256 токена; сам токен показывается один раз при выдаче. */
  hash: string;
  userId: string;
  userName: string;
  project: string;
  role: MemberRole;
  createdAt: string;
  revokedAt?: string;
}

export interface HubState {
  /** Версия формата; нет — версия 1 (файл до появления номера). */
  v?: number;
  invites: Invite[];
  /** Слушатель по умолчанию (лид) каждого проекта: имя агента. */
  leads?: Record<string, string>;
  /** Проекты, заведённые через /hive project create (Hub обслуживает их после перезапуска тоже). */
  projects?: string[];
  /** Показывать ли лимиты подписок человека в канале «лимиты»: userId → да/нет. */
  shareUsage?: Record<string, boolean>;
  /** Задачи студии с бюджетом и гранты отделов. */
  goals?: Goal[];
  /** Язык сервера. Нет в файле — установка старая (русский) или ещё пустая (английский). */
  language?: Language;
  /** Закрытия отделов: открытые доводятся и после рестарта, исполненные помнятся сутки. */
  closures?: DeptClosure[];
  /** Сверка отделов: наблюдения по проектам (ключ — владелец/отдел). */
  deptWatch?: Record<string, Record<string, DeptWatch>>;
  /** Worktree, оставленные отделами с работой: карточки с решением человека. */
  worktreeCards?: WorktreeCard[];
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken(): string {
  return `dh_${randomBytes(24).toString('base64url')}`;
}

/** Ошибка файла состояния: повреждён, записан более новой версией или занят. Текст — для человека. */
export class StoreError extends Error {
  constructor(
    message: string,
    readonly kind: 'corrupt' | 'newer' | 'locked',
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

/** Язык файла неизвестен (он-то и повреждён): ошибку пишем на обоих языках. */
function bothLanguages(pick: (m: ReturnType<typeof messages>) => string): string {
  return LANGUAGES.map((language) => pick(messages(language))).join('\n');
}

const defaultLog: StateLog = (event, data) =>
  console.error(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

/** Почему разобранный JSON — не состояние Hub; `undefined` — годится. */
function invalidState(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'not an object';
  const state = data as Record<string, unknown>;
  if (state['v'] !== undefined && (typeof state['v'] !== 'number' || !Number.isInteger(state['v'])))
    return 'field v is not a version number';
  if (state['invites'] !== undefined && !Array.isArray(state['invites']))
    return 'field invites is not a list';
  for (const key of ['projects', 'goals', 'closures', 'worktreeCards'])
    if (state[key] !== undefined && !Array.isArray(state[key])) return `field ${key} is not a list`;
  for (const key of ['leads', 'shareUsage', 'deptWatch']) {
    const value = state[key];
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))
      return `field ${key} is not an object`;
  }
  return undefined;
}

export class Store {
  private state: HubState;
  private readonly log: StateLog;
  /** Содержимое повреждённого файла, копия которого уже отложена: второй раз не копируем. */
  private corruptSeen?: string;

  constructor(
    private readonly file: string,
    options: { log?: StateLog } = {},
  ) {
    this.log = options.log ?? defaultLog;
    this.state = this.read();
  }

  /** Файл может менять и CLI (dis-hive invite) при запущенном Hub — читаем перед каждым действием. */
  private read(): HubState {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { invites: [] };
      throw error;
    }
    let data: unknown;
    let problem: string | undefined;
    try {
      data = JSON.parse(raw);
      problem = invalidState(data);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (problem !== undefined) this.corrupt(raw, problem);
    const state = data as HubState;
    if ((state.v ?? 1) > STORE_VERSION) {
      const version = state.v ?? 1;
      this.log('state_newer', { file: this.file, version });
      throw new StoreError(
        bothLanguages((m) => m.state.newer(this.file, version)),
        'newer',
      );
    }
    state.invites ??= [];
    return state;
  }

  private corrupt(raw: string, problem: string): never {
    let copy = this.corruptSeen === raw ? 'already saved' : '';
    if (!copy) {
      copy = keepCorruptCopy(this.file);
      this.corruptSeen = raw;
    }
    const text = bothLanguages((m) => m.state.corrupt(this.file, copy, problem));
    this.log('state_corrupt', { file: this.file, copy, error: problem });
    console.error(text);
    throw new StoreError(text, 'corrupt');
  }

  private load(): void {
    this.state = this.read();
  }

  /**
   * Изменить состояние: под блокировкой перечитать файл, применить правку и записать.
   * Правка возвращает `false` — менять нечего, файл не пишется.
   */
  private update(change: () => boolean | void): void {
    try {
      withFileLock(
        this.file,
        () => {
          this.load();
          if (change() === false) return;
          this.state.v = STORE_VERSION;
          writeAtomic(this.file, `${JSON.stringify(this.state, null, 2)}\n`);
        },
        { log: this.log },
      );
    } catch (error) {
      if (error instanceof LockTimeoutError)
        throw new StoreError(
          bothLanguages((m) => m.state.locked(this.file, error.holder)),
          'locked',
        );
      throw error;
    }
  }

  /** Выдать токен: прежние активные токены этого человека в проекте отзываются. */
  issue(input: Omit<Invite, 'hash' | 'createdAt' | 'revokedAt'>, now = new Date()): string {
    const token = newToken();
    this.update(() => {
      // Первое приглашение не должно превратить новую установку в «старую»: язык фиксируем до него.
      this.state.language = this.derivedLanguage();
      for (const invite of this.state.invites) {
        if (
          invite.userId === input.userId &&
          invite.project === input.project &&
          !invite.revokedAt
        ) {
          invite.revokedAt = now.toISOString();
        }
      }
      this.state.invites.push({ ...input, hash: hashToken(token), createdAt: now.toISOString() });
    });
    return token;
  }

  resolve(token: string): Invite | undefined {
    this.load();
    const hash = hashToken(token);
    return this.state.invites.find((invite) => invite.hash === hash && !invite.revokedAt);
  }

  revoke(userId: string, project: string, now = new Date()): number {
    let count = 0;
    this.update(() => {
      count = 0;
      for (const invite of this.state.invites) {
        if (invite.userId === userId && invite.project === project && !invite.revokedAt) {
          invite.revokedAt = now.toISOString();
          count += 1;
        }
      }
      return count > 0;
    });
    return count;
  }

  projects(): string[] {
    this.load();
    return [...(this.state.projects ?? [])];
  }

  /**
   * Язык сервера. Поля в файле нет: если в нём уже есть проекты или приглашения, это установка
   * до перевода — русский; иначе установка новая — английский. Выбор запоминается (`initLanguage`), пока
   * проектов ещё нет, иначе первый же проект перевернул бы язык на русский.
   */
  language(): Language {
    this.load();
    return this.derivedLanguage();
  }

  private derivedLanguage(usedElsewhere = false): Language {
    const saved = this.state.language;
    if (isLanguage(saved)) return saved;
    // Выданные приглашения — признак установки, которой уже пользовались (проекты могли идти
    // только аргументами командной строки): она русская.
    const used =
      usedElsewhere || (this.state.projects ?? []).length > 0 || this.state.invites.length > 0;
    return used ? 'ru' : 'en';
  }

  /**
   * Записать язык в файл, если его там ещё нет. `usedElsewhere` — проекты, известные не из файла
   * (аргументы запуска Hub): такая установка тоже прежняя, русская.
   */
  initLanguage(usedElsewhere = false): Language {
    let language: Language = 'en';
    this.update(() => {
      language = this.derivedLanguage(usedElsewhere);
      if (this.state.language === language) return false;
      this.state.language = language;
    });
    return language;
  }

  setLanguage(language: Language): void {
    this.update(() => {
      this.state.language = language;
    });
  }

  addProject(project: string): void {
    this.update(() => {
      this.state.language = this.derivedLanguage();
      const list = new Set(this.state.projects ?? []);
      list.add(project);
      this.state.projects = [...list].sort();
    });
  }

  /** Убрать проект: список, слушатель и все токены проекта (отзываются). */
  removeProject(project: string, now = new Date()): void {
    this.update(() => {
      this.state.projects = (this.state.projects ?? []).filter((p) => p !== project);
      if (this.state.leads) delete this.state.leads[project];
      for (const invite of this.state.invites) {
        if (invite.project === project && !invite.revokedAt) invite.revokedAt = now.toISOString();
      }
    });
  }

  /** Делится ли человек лимитами; `undefined` — не решал (по умолчанию — только владелец сервера). */
  shareUsage(userId: string): boolean | undefined {
    this.load();
    return this.state.shareUsage?.[userId];
  }

  setShareUsage(userId: string, share: boolean): void {
    this.update(() => {
      this.state.shareUsage = { ...this.state.shareUsage, [userId]: share };
    });
  }

  lead(project: string): string | undefined {
    this.load();
    return this.state.leads?.[project];
  }

  setLead(project: string, agent: string | undefined): void {
    this.update(() => {
      const leads = { ...this.state.leads };
      if (agent) leads[project] = agent;
      else delete leads[project];
      this.state.leads = leads;
    });
  }

  /** Незавершённые задачи (активные и остановленные по бюджету); `withDone` — и завершённые. */
  goals(project?: string, withDone = false): Goal[] {
    this.load();
    return (this.state.goals ?? []).filter(
      (g) => (withDone || g.status !== 'done') && (!project || g.project === project),
    );
  }

  /** Сохранить задачу целиком (новую или изменённую). Завершённые хранятся последние 20. */
  putGoal(goal: Goal): void {
    this.update(() => {
      const rest = (this.state.goals ?? []).filter((g) => g.id !== goal.id);
      const done = rest.filter((g) => g.status === 'done').slice(-19);
      this.state.goals = [...rest.filter((g) => g.status !== 'done'), ...done, goal];
    });
  }

  closures(): DeptClosure[] {
    this.load();
    return [...(this.state.closures ?? [])];
  }

  putClosure(closure: DeptClosure): void {
    this.update(() => {
      this.state.closures = [
        ...(this.state.closures ?? []).filter((c) => c.id !== closure.id),
        closure,
      ];
    });
  }

  /** Забыть исполненные закрытия старше `doneBefore` (мс). */
  dropClosures(doneBefore: number): void {
    this.update(() => {
      const list = this.state.closures ?? [];
      const kept = list.filter((c) => c.doneAt === undefined || c.doneAt >= doneBefore);
      if (kept.length === list.length) return false;
      this.state.closures = kept;
    });
  }

  deptWatch(project: string): Record<string, DeptWatch> {
    this.load();
    return { ...this.state.deptWatch?.[project] };
  }

  setDeptWatch(project: string, watch: Record<string, DeptWatch>): void {
    this.update(() => {
      const before = JSON.stringify(this.state.deptWatch?.[project] ?? {});
      if (before === JSON.stringify(watch)) return false;
      const all = { ...this.state.deptWatch };
      if (Object.keys(watch).length > 0) all[project] = watch;
      else delete all[project];
      this.state.deptWatch = all;
    });
  }

  worktreeCards(): WorktreeCard[] {
    this.load();
    return [...(this.state.worktreeCards ?? [])];
  }

  putWorktreeCard(card: WorktreeCard): void {
    this.update(() => {
      this.state.worktreeCards = [
        ...(this.state.worktreeCards ?? []).filter((c) => c.id !== card.id),
        card,
      ].slice(-200);
    });
  }

  dropWorktreeCard(id: string): void {
    this.update(() => {
      this.state.worktreeCards = (this.state.worktreeCards ?? []).filter((c) => c.id !== id);
    });
  }

  /** Перенос приглашений из файлов прежнего формата (по файлу на проект). */
  absorb(invites: Invite[]): number {
    let moved = 0;
    this.update(() => {
      const known = new Set(this.state.invites.map((invite) => invite.hash));
      const fresh = invites.filter((invite) => !known.has(invite.hash));
      moved = fresh.length;
      if (fresh.length === 0) return false;
      this.state.invites.push(...fresh);
    });
    return moved;
  }

  allInvites(): Invite[] {
    this.load();
    return this.state.invites.filter((invite) => !invite.revokedAt);
  }

  members(project: string): Invite[] {
    this.load();
    return this.state.invites.filter((invite) => invite.project === project && !invite.revokedAt);
  }
}
