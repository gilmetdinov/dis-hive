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
 * Persistent Hub state in one JSON file (`hub.json`): invite tokens (hashes only), projects, leads,
 * goals and grants, language. Messages and session content are not stored here; operational state
 * that must survive a restart lives in a separate file (`volatile.ts`).
 *
 * Two processes write the file: the Hub and the CLI (`dis-hive invite`, `connect`, `setup`). So
 * each
 * change is read, edit and write under an inter-process lock (`state-file.ts`); a read without a
 * change takes no lock: writes are atomic, a reader sees the whole file.
 *
 * The format carries a version number (`v`). A file without one is the previous format (before
 * version 2): read as is, unknown fields are kept on write. A damaged file is never overwritten: a
 * copy is put next to it, the error goes loudly to the log and as `StoreError` (the Hub won't
 * start).
 */

/** Current `hub.json` format version. 1: files without the `v` field. */
export const STORE_VERSION = 2;

export type MemberRole = 'owner' | 'operator' | 'reader';

export interface Invite {
  /** sha256 of the token; the token itself is shown once, when issued. */
  hash: string;
  userId: string;
  userName: string;
  project: string;
  role: MemberRole;
  createdAt: string;
  revokedAt?: string;
}

export interface HubState {
  /** Format version; absent: version 1 (a file from before the number appeared). */
  v?: number;
  invites: Invite[];
  /** Default listener (lead) of each project: agent name. */
  leads?: Record<string, string>;
  /** Projects created via /hive project create (the Hub serves them after a restart too). */
  projects?: string[];
  /** Whether to show a person's subscription limits in the "limits" channel: userId → yes/no. */
  shareUsage?: Record<string, boolean>;
  /** Studio goals with budgets and department grants. */
  goals?: Goal[];
  /** Server language. Absent: the installation is old (Russian) or still empty (English). */
  language?: Language;
  /**
   * Department closings: open ones are finished after a restart, done ones are remembered for a
   * day.
   */
  closures?: DeptClosure[];
  /** Department reconciliation: observations by project (key: owner/department). */
  deptWatch?: Record<string, Record<string, DeptWatch>>;
  /** Worktrees left by departments with work in them: cards awaiting a human decision. */
  worktreeCards?: WorktreeCard[];
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken(): string {
  return `dh_${randomBytes(24).toString('base64url')}`;
}

/** State file error: damaged, written by a newer version or busy. The text is for a human. */
export class StoreError extends Error {
  constructor(
    message: string,
    readonly kind: 'corrupt' | 'newer' | 'locked',
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

/** The file's language is unknown (the file is what's damaged): write the error in both. */
function bothLanguages(pick: (m: ReturnType<typeof messages>) => string): string {
  return LANGUAGES.map((language) => pick(messages(language))).join('\n');
}

const defaultLog: StateLog = (event, data) =>
  console.error(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

/** Why the parsed JSON isn't Hub state; `undefined`: it's fine. */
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
  /** Content of a damaged file whose copy is already saved: don't copy twice. */
  private corruptSeen?: string;

  constructor(
    private readonly file: string,
    options: { log?: StateLog } = {},
  ) {
    this.log = options.log ?? defaultLog;
    this.state = this.read();
  }

  /** The CLI (dis-hive invite) may change the file while the Hub runs: read before each action. */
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
   * Change state: under the lock reread the file, apply the edit and write.
   * The edit returns `false` when there is nothing to change; the file isn't written.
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

  /** Issue a token: this person's previous active tokens in the project are revoked. */
  issue(input: Omit<Invite, 'hash' | 'createdAt' | 'revokedAt'>, now = new Date()): string {
    const token = newToken();
    this.update(() => {
      // The first invite must not turn a new installation into an "old" one: fix the language
      // before it.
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
   * Server language. No field in the file: if it already has projects or invites, this installation
   * predates translation, so Russian; otherwise it is new, English. The choice is remembered
   * (`initLanguage`) while there are no projects yet, or the first project would flip it to
   * Russian.
   */
  language(): Language {
    this.load();
    return this.derivedLanguage();
  }

  private derivedLanguage(usedElsewhere = false): Language {
    const saved = this.state.language;
    if (isLanguage(saved)) return saved;
    // Issued invites mean the installation has been used (projects may have come only from command
    // line arguments): it is Russian.
    const used =
      usedElsewhere || (this.state.projects ?? []).length > 0 || this.state.invites.length > 0;
    return used ? 'ru' : 'en';
  }

  /**
   * Write the language to the file if it isn't there yet. `usedElsewhere`: projects known not from
   * the file (Hub launch arguments); such an installation is also a previous, Russian one.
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

  /** Remove a project: the list, the listener and all project tokens (revoked). */
  removeProject(project: string, now = new Date()): void {
    this.update(() => {
      this.state.projects = (this.state.projects ?? []).filter((p) => p !== project);
      if (this.state.leads) delete this.state.leads[project];
      for (const invite of this.state.invites) {
        if (invite.project === project && !invite.revokedAt) invite.revokedAt = now.toISOString();
      }
    });
  }

  /**
   * Whether a person shares limits; `undefined`: not decided (by default, only the server owner).
   */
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

  /** Unfinished goals (active and stopped by budget); `withDone`: finished ones too. */
  goals(project?: string, withDone = false): Goal[] {
    this.load();
    return (this.state.goals ?? []).filter(
      (g) => (withDone || g.status !== 'done') && (!project || g.project === project),
    );
  }

  /** Save a whole goal (new or changed). The last 20 finished ones are kept. */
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

  /** Forget completed closings older than `doneBefore` (ms). */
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

  /** Move invites from files of the previous format (one file per project). */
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
