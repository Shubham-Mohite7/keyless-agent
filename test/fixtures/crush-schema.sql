-- Crush's SQLite schema (charmbracelet/crush v1.0.0), copied from agent-session-trail's
-- test fixtures (MIT, same author) to build a synthetic crush.db at test time.
-- Hand-written schema of Crush's SQLite store at charmbracelet/crush v1.0.0
-- (4ffa23c99ecc5d125c5770605bbe2999f10dd9f0). Columns come from
-- internal/db/migrations and internal/db/models.go.
CREATE TABLE goose_db_version (
  version_id INTEGER PRIMARY KEY,
  is_applied INTEGER NOT NULL,
  tstamp TEXT
);
INSERT INTO goose_db_version (version_id, is_applied, tstamp) VALUES
  (20250424200609, 1, '2026-11-20 09:00:00'),
  (20261130000000, 1, '2026-11-20 09:00:00'),
  (20261201000000, 1, '2026-12-10 09:00:00'),
  (20261201000001, 1, '2026-12-10 09:00:00');

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT,
  title TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0.0,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  summary_message_id TEXT,
  todos TEXT,
  channel TEXT,
  summary_cut_message_id TEXT,
  prev_summary_message_id TEXT,
  prev_summary_cut_message_id TEXT
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  parts TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  provider TEXT,
  is_summary_message INTEGER NOT NULL DEFAULT 0,
  prism_model_id TEXT,
  prism_model_name TEXT,
  prism_hypercredit_savings REAL,
  prism_dollar_savings REAL,
  model_name TEXT,
  prism_model_effort_id TEXT,
  prism_model_effort_name TEXT
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE read_files (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  read_at INTEGER NOT NULL
);

CREATE TABLE disabled_skills (name TEXT PRIMARY KEY);
CREATE TABLE enabled_skills (name TEXT PRIMARY KEY);
CREATE TABLE mcp_disabled_servers (name TEXT PRIMARY KEY);
CREATE TABLE mcp_enabled_servers (name TEXT PRIMARY KEY);

CREATE TABLE compaction_ledger (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  relevance INTEGER NOT NULL DEFAULT 0 CHECK (relevance >= 0),
  sources TEXT NOT NULL DEFAULT '[]',
  retires TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
