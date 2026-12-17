import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { paths, ensureHome } from "./paths.js";

export type DB = DatabaseSync;

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  project_path TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  position REAL NOT NULL,
  mode TEXT NOT NULL DEFAULT 'managed',          -- managed | manual | same-session
  scope TEXT NOT NULL DEFAULT 'normal',          -- normal | read-only | docs-only
  verify_policy TEXT NOT NULL DEFAULT 'default', -- default | on | off
  source TEXT NOT NULL DEFAULT 'cli',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  attempt INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 2,
  next_retry_at INTEGER,
  approved INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  activity TEXT,
  summary TEXT,
  report_json TEXT,
  verification_json TEXT,
  changed_files_json TEXT,
  error TEXT,
  error_kind TEXT,
  blocked_reason TEXT,
  wait_kind TEXT,                               -- manual | question | permission | review
  resume_prompt TEXT,
  usage_json TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, status);

CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  original_path TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  status TEXT NOT NULL
);

-- Interactive Claude Code sessions observed through hooks (CLI, VS Code, Cursor).
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  cwd TEXT,
  project_path TEXT,
  client TEXT,
  managed_task_id INTEGER,
  state TEXT NOT NULL,          -- active | busy | waiting | idle | error | interrupted | ended
  last_event TEXT,
  last_event_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  handoff_task_id INTEGER,
  detail TEXT
);
`;

const REMOTE_SCHEMA = `
CREATE TABLE IF NOT EXISTS remote_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  session_id TEXT,
  task_id INTEGER,
  project_path TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  answer TEXT,
  tg_message_ids TEXT,
  closed_noted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_requests_status ON remote_requests(status);
`;

export function openDb(file = paths.db): DB {
  ensureHome();
  const fresh = !existsSync(file);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA busy_timeout=8000;");
  db.exec("PRAGMA foreign_keys=ON;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec(SCHEMA);
  db.exec(REMOTE_SCHEMA);
  const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined;
  if (!row) db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?)").run(String(SCHEMA_VERSION));
  if (fresh) for (const f of [file, file + "-wal", file + "-shm"]) { try { chmodSync(f, 0o600); } catch { /* may not exist yet */ } }
  return db;
}

/** Run fn inside BEGIN IMMEDIATE, retrying on SQLITE_BUSY. Writers are serialized by SQLite's lock. */
export function tx<T>(db: DB, fn: () => T): T {
  for (let i = 0; ; i++) {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (i < 20 && /busy|locked/i.test(String((e as Error).message))) { sleepSync(50 * (i + 1)); continue; }
      throw e;
    }
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw e;
    }
  }
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function now(): number { return Date.now(); }

export function kvGet(db: DB, key: string): string | undefined {
  const r = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  return r?.value;
}
export function kvSet(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}
