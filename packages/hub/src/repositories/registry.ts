import type { SessionInfo, SessionKind } from 'protocol';
import type { Db } from '../db.js';

/** Проекты Discord (spec 6). */
export interface ProjectRow {
  id: string;
  name: string;
  guildId: string | null;
  createdAt: string;
}

export function upsertProject(
  db: Db,
  project: { id: string; name: string; guildId?: string | null },
  now: string,
): void {
  db.prepare(
    `INSERT INTO projects (id, name, guild_id, created_at)
     VALUES (@id, @name, @guildId, @now)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, guild_id = excluded.guild_id`,
  ).run({ ...project, guildId: project.guildId ?? null, now });
}

export function getProject(db: Db, id: string): ProjectRow | undefined {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    { id: string; name: string; guild_id: string | null; created_at: string } | undefined;
  return row && { id: row.id, name: row.name, guildId: row.guild_id, createdAt: row.created_at };
}

export function listProjects(db: Db): ProjectRow[] {
  const rows = db.prepare('SELECT * FROM projects ORDER BY id').all() as Array<{
    id: string;
    name: string;
    guild_id: string | null;
    created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    guildId: row.guild_id,
    createdAt: row.created_at,
  }));
}

/** Люди: `discord_user_id` — единственный источник авторства (spec 9.1). */
export interface PersonRow {
  discordUserId: string;
  displayName: string | null;
  createdAt: string;
}

export function upsertPerson(
  db: Db,
  person: { discordUserId: string; displayName?: string | null },
  now: string,
): void {
  db.prepare(
    `INSERT INTO people (discord_user_id, display_name, created_at)
     VALUES (@discordUserId, @displayName, @now)
     ON CONFLICT (discord_user_id) DO UPDATE SET display_name = excluded.display_name`,
  ).run({ ...person, displayName: person.displayName ?? null, now });
}

export function getPerson(db: Db, discordUserId: string): PersonRow | undefined {
  const row = db.prepare('SELECT * FROM people WHERE discord_user_id = ?').get(discordUserId) as
    { discord_user_id: string; display_name: string | null; created_at: string } | undefined;
  return (
    row && {
      discordUserId: row.discord_user_id,
      displayName: row.display_name,
      createdAt: row.created_at,
    }
  );
}

/** Устройства с Bridge (spec 6, 6.1). `last_seen` — для статуса онлайн. */
export interface BridgeRow {
  id: string;
  personId: string;
  device: string;
  version: string | null;
  lastSeen: string | null;
}

export function upsertBridge(
  db: Db,
  bridge: { id: string; personId: string; device: string; version?: string | null },
): void {
  db.prepare(
    `INSERT INTO bridges (id, person_id, device, version)
     VALUES (@id, @personId, @device, @version)
     ON CONFLICT (id) DO UPDATE SET
       person_id = excluded.person_id,
       device = excluded.device,
       version = excluded.version`,
  ).run({ ...bridge, version: bridge.version ?? null });
}

export function touchBridge(db: Db, id: string, now: string): void {
  db.prepare('UPDATE bridges SET last_seen = ? WHERE id = ?').run(now, id);
}

export function getBridge(db: Db, id: string): BridgeRow | undefined {
  const row = db.prepare('SELECT * FROM bridges WHERE id = ?').get(id) as
    | {
        id: string;
        person_id: string;
        device: string;
        version: string | null;
        last_seen: string | null;
      }
    | undefined;
  return (
    row && {
      id: row.id,
      personId: row.person_id,
      device: row.device,
      version: row.version,
      lastSeen: row.last_seen,
    }
  );
}

export function listBridgesByPerson(db: Db, personId: string): BridgeRow[] {
  const rows = db
    .prepare('SELECT * FROM bridges WHERE person_id = ? ORDER BY id')
    .all(personId) as Array<{
    id: string;
    person_id: string;
    device: string;
    version: string | null;
    last_seen: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    personId: row.person_id,
    device: row.device,
    version: row.version,
    lastSeen: row.last_seen,
  }));
}

/**
 * Подключённая сессия: метаданные из `SessionInfo` (spec 6.2) + владелец,
 * Bridge и признак онлайн. Содержимого сессии здесь нет и быть не должно.
 */
export interface SessionRow {
  id: string;
  ownerId: string;
  bridgeId: string;
  harness: SessionKind;
  projectId: string;
  role: string | null;
  title: string;
  cwd: string;
  state: SessionInfo['state'];
  online: boolean;
  updatedAt: string;
}

export interface SessionInput {
  id: string;
  ownerId: string;
  bridgeId: string;
  info: SessionInfo;
  online: boolean;
}

export function upsertSession(
  db: Db,
  { id, ownerId, bridgeId, info, online }: SessionInput,
  now: string,
): void {
  db.prepare(
    `INSERT INTO sessions
       (id, owner_id, bridge_id, harness, project_id, role, title, cwd, state, online, updated_at)
     VALUES
       (@id, @ownerId, @bridgeId, @harness, @projectId, @role, @title, @cwd, @state, @online, @now)
     ON CONFLICT (id) DO UPDATE SET
       owner_id = excluded.owner_id,
       bridge_id = excluded.bridge_id,
       harness = excluded.harness,
       project_id = excluded.project_id,
       role = excluded.role,
       title = excluded.title,
       cwd = excluded.cwd,
       state = excluded.state,
       online = excluded.online,
       updated_at = excluded.updated_at`,
  ).run({
    id,
    ownerId,
    bridgeId,
    harness: info.kind,
    projectId: info.projectId,
    role: info.role ?? null,
    title: info.title,
    cwd: info.cwd,
    state: info.state,
    online: online ? 1 : 0,
    now,
  });
}

interface SessionDbRow {
  id: string;
  owner_id: string;
  bridge_id: string;
  harness: SessionKind;
  project_id: string;
  role: string | null;
  title: string;
  cwd: string;
  state: SessionInfo['state'];
  online: number;
  updated_at: string;
}

const toSession = (row: SessionDbRow): SessionRow => ({
  id: row.id,
  ownerId: row.owner_id,
  bridgeId: row.bridge_id,
  harness: row.harness,
  projectId: row.project_id,
  role: row.role,
  title: row.title,
  cwd: row.cwd,
  state: row.state,
  online: row.online === 1,
  updatedAt: row.updated_at,
});

export function getSession(db: Db, id: string): SessionRow | undefined {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionDbRow | undefined;
  return row && toSession(row);
}

export function listSessionsByProject(db: Db, projectId: string): SessionRow[] {
  const rows = db
    .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY id')
    .all(projectId) as SessionDbRow[];
  return rows.map(toSession);
}

export function listSessionsByOwner(db: Db, ownerId: string): SessionRow[] {
  const rows = db
    .prepare('SELECT * FROM sessions WHERE owner_id = ? ORDER BY id')
    .all(ownerId) as SessionDbRow[];
  return rows.map(toSession);
}

export function setSessionState(
  db: Db,
  id: string,
  state: SessionInfo['state'],
  now: string,
): void {
  db.prepare('UPDATE sessions SET state = ?, updated_at = ? WHERE id = ?').run(state, now, id);
}

export function setSessionOnline(db: Db, id: string, online: boolean, now: string): void {
  db.prepare('UPDATE sessions SET online = ?, updated_at = ? WHERE id = ?').run(
    online ? 1 : 0,
    now,
    id,
  );
}

/** Департаменты: публичное имя в Discord ↔ сессии проекта (spec 6.4). */
export interface DepartmentRow {
  id: string;
  projectId: string;
  name: string;
  discordRoleId: string | null;
}

export function upsertDepartment(
  db: Db,
  department: { id: string; projectId: string; name: string; discordRoleId?: string | null },
): void {
  db.prepare(
    `INSERT INTO departments (id, project_id, name, discord_role_id)
     VALUES (@id, @projectId, @name, @discordRoleId)
     ON CONFLICT (id) DO UPDATE SET
       project_id = excluded.project_id,
       name = excluded.name,
       discord_role_id = excluded.discord_role_id`,
  ).run({ ...department, discordRoleId: department.discordRoleId ?? null });
}

export function listDepartmentsByProject(db: Db, projectId: string): DepartmentRow[] {
  const rows = db
    .prepare('SELECT * FROM departments WHERE project_id = ? ORDER BY name')
    .all(projectId) as Array<{
    id: string;
    project_id: string;
    name: string;
    discord_role_id: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    discordRoleId: row.discord_role_id,
  }));
}
