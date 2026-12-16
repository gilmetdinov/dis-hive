import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DeptClosure, DeptWatch, WorktreeCard } from './departments.js';
import type { Goal } from './goals.js';
import { isLanguage, type Language } from './i18n/index.js';

/**
 * Состояние Hub MVP в одном JSON-файле: токены приглашений (только хеши) и привязки
 * людей к проекту. Сообщения и содержимое сессий здесь не хранятся (spec 6: Hub не
 * хранит содержимое сессий).
 */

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

export class Store {
  private state: HubState;

  constructor(private readonly file: string) {
    this.state = this.read();
  }

  /** Файл может менять и CLI (dis-hive invite) при запущенном Hub — читаем перед каждым действием. */
  private read(): HubState {
    return existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, 'utf8')) as HubState)
      : { invites: [] };
  }

  private load(): void {
    this.state = this.read();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Выдать токен: прежние активные токены этого человека в проекте отзываются. */
  issue(input: Omit<Invite, 'hash' | 'createdAt' | 'revokedAt'>, now = new Date()): string {
    this.load();
    // Первое приглашение не должно превратить новую установку в «старую»: язык фиксируем до него.
    this.state.language = this.derivedLanguage();
    for (const invite of this.state.invites) {
      if (invite.userId === input.userId && invite.project === input.project && !invite.revokedAt) {
        invite.revokedAt = now.toISOString();
      }
    }
    const token = newToken();
    this.state.invites.push({ ...input, hash: hashToken(token), createdAt: now.toISOString() });
    this.save();
    return token;
  }

  resolve(token: string): Invite | undefined {
    this.load();
    const hash = hashToken(token);
    return this.state.invites.find((invite) => invite.hash === hash && !invite.revokedAt);
  }

  revoke(userId: string, project: string, now = new Date()): number {
    this.load();
    let count = 0;
    for (const invite of this.state.invites) {
      if (invite.userId === userId && invite.project === project && !invite.revokedAt) {
        invite.revokedAt = now.toISOString();
        count += 1;
      }
    }
    if (count > 0) this.save();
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
    this.load();
    const language = this.derivedLanguage(usedElsewhere);
    if (this.state.language !== language) {
      this.state.language = language;
      this.save();
    }
    return language;
  }

  setLanguage(language: Language): void {
    this.load();
    this.state.language = language;
    this.save();
  }

  addProject(project: string): void {
    this.load();
    this.state.language = this.derivedLanguage();
    const list = new Set(this.state.projects ?? []);
    list.add(project);
    this.state.projects = [...list].sort();
    this.save();
  }

  /** Убрать проект: список, слушатель и все токены проекта (отзываются). */
  removeProject(project: string, now = new Date()): void {
    this.load();
    this.state.projects = (this.state.projects ?? []).filter((p) => p !== project);
    if (this.state.leads) delete this.state.leads[project];
    for (const invite of this.state.invites) {
      if (invite.project === project && !invite.revokedAt) invite.revokedAt = now.toISOString();
    }
    this.save();
  }

  /** Делится ли человек лимитами; `undefined` — не решал (по умолчанию — только владелец сервера). */
  shareUsage(userId: string): boolean | undefined {
    this.load();
    return this.state.shareUsage?.[userId];
  }

  setShareUsage(userId: string, share: boolean): void {
    this.load();
    this.state.shareUsage = { ...this.state.shareUsage, [userId]: share };
    this.save();
  }

  lead(project: string): string | undefined {
    this.load();
    return this.state.leads?.[project];
  }

  setLead(project: string, agent: string | undefined): void {
    this.load();
    const leads = { ...this.state.leads };
    if (agent) leads[project] = agent;
    else delete leads[project];
    this.state.leads = leads;
    this.save();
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
    this.load();
    const rest = (this.state.goals ?? []).filter((g) => g.id !== goal.id);
    const done = rest.filter((g) => g.status === 'done').slice(-19);
    this.state.goals = [...rest.filter((g) => g.status !== 'done'), ...done, goal];
    this.save();
  }

  closures(): DeptClosure[] {
    this.load();
    return [...(this.state.closures ?? [])];
  }

  putClosure(closure: DeptClosure): void {
    this.load();
    this.state.closures = [
      ...(this.state.closures ?? []).filter((c) => c.id !== closure.id),
      closure,
    ];
    this.save();
  }

  /** Забыть исполненные закрытия старше `doneBefore` (мс). */
  dropClosures(doneBefore: number): void {
    this.load();
    const list = this.state.closures ?? [];
    const kept = list.filter((c) => c.doneAt === undefined || c.doneAt >= doneBefore);
    if (kept.length === list.length) return;
    this.state.closures = kept;
    this.save();
  }

  deptWatch(project: string): Record<string, DeptWatch> {
    this.load();
    return { ...this.state.deptWatch?.[project] };
  }

  setDeptWatch(project: string, watch: Record<string, DeptWatch>): void {
    this.load();
    const before = JSON.stringify(this.state.deptWatch?.[project] ?? {});
    if (before === JSON.stringify(watch)) return;
    const all = { ...this.state.deptWatch };
    if (Object.keys(watch).length > 0) all[project] = watch;
    else delete all[project];
    this.state.deptWatch = all;
    this.save();
  }

  worktreeCards(): WorktreeCard[] {
    this.load();
    return [...(this.state.worktreeCards ?? [])];
  }

  putWorktreeCard(card: WorktreeCard): void {
    this.load();
    this.state.worktreeCards = [
      ...(this.state.worktreeCards ?? []).filter((c) => c.id !== card.id),
      card,
    ].slice(-200);
    this.save();
  }

  dropWorktreeCard(id: string): void {
    this.load();
    this.state.worktreeCards = (this.state.worktreeCards ?? []).filter((c) => c.id !== id);
    this.save();
  }

  /** Перенос приглашений из файлов прежнего формата (по файлу на проект). */
  absorb(invites: Invite[]): number {
    this.load();
    const known = new Set(this.state.invites.map((invite) => invite.hash));
    const fresh = invites.filter((invite) => !known.has(invite.hash));
    if (fresh.length > 0) {
      this.state.invites.push(...fresh);
      this.save();
    }
    return fresh.length;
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
