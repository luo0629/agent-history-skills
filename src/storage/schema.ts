export const CURRENT_SCHEMA_VERSION = "3";

/**
 * Schema v3: Ultra-lightweight project catalog + pure-dialog FTS5 index.
 * - No `messages` table copy (session bodies are read live from original source files).
 * - No `tool_result` storage or indexing (dialog content only).
 */
export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  canonical_root_path TEXT,
  compare_key TEXT UNIQUE,
  git_remote_urls_json TEXT NOT NULL DEFAULT '[]',
  worktree_paths_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS indexed_files (
  source_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  session_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ok',
  error_message TEXT,
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_indexed_files_agent
  ON indexed_files(agent_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT,
  cwd TEXT,
  created_at TEXT,
  updated_at TEXT,
  source_path TEXT NOT NULL,
  source_format TEXT NOT NULL,
  source_key TEXT NOT NULL,
  descriptor_extra_json TEXT NOT NULL DEFAULT '{}',
  message_count INTEGER NOT NULL DEFAULT 0,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  branch_metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_sessions_project_updated
  ON sessions(project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated
  ON sessions(agent_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_source_key
  ON sessions(source_key);

CREATE VIRTUAL TABLE IF NOT EXISTS dialog_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  agent_id UNINDEXED,
  project_id UNINDEXED,
  role UNINDEXED,
  timestamp UNINDEXED,
  snippet UNINDEXED,
  title_tokens,
  content_tokens,
  tokenize = 'unicode61'
);
`;

export const DROP_ALL_TABLES_SQL = `
DROP TABLE IF EXISTS dialog_fts;
DROP TABLE IF EXISTS messages_fts;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS indexed_files;
DROP TABLE IF EXISTS projects;
DROP TABLE IF EXISTS meta;
`;
