import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
    this.state = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as HubState)
      : { invites: [] };
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Выдать токен: прежние активные токены этого человека в проекте отзываются. */
  issue(input: Omit<Invite, 'hash' | 'createdAt' | 'revokedAt'>, now = new Date()): string {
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
    const hash = hashToken(token);
    return this.state.invites.find((invite) => invite.hash === hash && !invite.revokedAt);
  }

  revoke(userId: string, project: string, now = new Date()): number {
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

  members(project: string): Invite[] {
    return this.state.invites.filter((invite) => invite.project === project && !invite.revokedAt);
  }
}
