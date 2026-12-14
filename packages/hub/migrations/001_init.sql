-- F3: хранилище Hub (spec 6, 9.1, 9.2, 9.3, 6.11).
-- Хранятся только метаданные: содержимое сессий и учётные данные в Hub не попадают.
-- Время — ISO-8601 UTC, его передаёт вызывающий код, чтобы тесты были детерминированными.

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  guild_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE people (
  discord_user_id TEXT PRIMARY KEY,
  display_name TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE bridges (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(discord_user_id) ON DELETE CASCADE,
  device TEXT NOT NULL,
  version TEXT,
  last_seen TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES people(discord_user_id),
  bridge_id TEXT NOT NULL REFERENCES bridges(id) ON DELETE CASCADE,
  harness TEXT NOT NULL CHECK (harness IN ('claude', 'codex', 'openrig')),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('live', 'closed')),
  online INTEGER NOT NULL DEFAULT 0 CHECK (online IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE INDEX sessions_project ON sessions (project_id);
CREATE INDEX sessions_owner ON sessions (owner_id);

CREATE TABLE departments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  discord_role_id TEXT,
  UNIQUE (project_id, name)
);

CREATE TABLE perms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id TEXT NOT NULL REFERENCES people(discord_user_id) ON DELETE CASCADE,
  guild_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  capability TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  expires_at TEXT,
  UNIQUE (person_id, guild_id, project_id, capability)
);

CREATE INDEX perms_lookup ON perms (person_id, project_id);

-- 9.3 п.4a: право ставить задачи чужой сессии выдаёт владелец сессии.
CREATE TABLE session_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  grantee_id TEXT NOT NULL REFERENCES people(discord_user_id) ON DELETE CASCADE,
  granted_by TEXT NOT NULL,
  expires_at TEXT,
  UNIQUE (session_id, grantee_id)
);

CREATE TABLE transport_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_role TEXT NOT NULL DEFAULT '',
  to_role TEXT NOT NULL DEFAULT '',
  transports TEXT NOT NULL,
  default_mode TEXT NOT NULL CHECK (default_mode IN ('inject', 'fork')),
  UNIQUE (project_id, from_role, to_role)
);

CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY,
  from_session TEXT NOT NULL,
  to_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('task', 'question', 'answer', 'fyi')),
  mode TEXT NOT NULL CHECK (mode IN ('inject', 'fork')),
  channel TEXT NOT NULL CHECK (channel IN ('text', 'voice')),
  transport TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'queued', 'failed', 'unobservable')),
  task_ref TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX agent_messages_pair ON agent_messages (from_session, to_ref, created_at);
CREATE INDEX agent_messages_task ON agent_messages (task_ref);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_id TEXT,
  project_id TEXT,
  channel TEXT,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('text', 'voice', 'button', 'system')),
  capability TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  reason TEXT,
  details TEXT
);

CREATE INDEX audit_ts ON audit (ts);
CREATE INDEX audit_denied ON audit (decision, ts);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_ref TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  summary TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'superseded')),
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX approvals_pending ON approvals (project_id, status);

CREATE TABLE message_map (
  discord_message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  event_id TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  created_at TEXT NOT NULL
);

CREATE TABLE stop_state (
  scope TEXT PRIMARY KEY,
  stopped_at TEXT NOT NULL,
  by_user TEXT NOT NULL,
  reason TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE pending_deliveries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live', 'resume', 'queue')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'delivered', 'expired', 'dropped')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX pending_due ON pending_deliveries (status, expires_at);
