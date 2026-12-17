CREATE TABLE IF NOT EXISTS schema_info (
  version INTEGER NOT NULL
);

INSERT INTO schema_info (version)
SELECT 1
WHERE NOT EXISTS (SELECT 1 FROM schema_info);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  read_when TEXT NOT NULL,
  covers_files TEXT NOT NULL CHECK (json_valid(covers_files)),
  updated_at TEXT NOT NULL,
  content TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,
  note TEXT NOT NULL,
  agent TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS journal_task_created_at
ON journal (task, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
  kind UNINDEXED,
  reference UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'async', 'deferred', 'blocked', 'completed', 'failed', 'cancelled', 'needs_reassignment', 'paused', 'closed', 'orphaned')),
  parent_id TEXT REFERENCES tasks(id),
  depth INTEGER NOT NULL DEFAULT 1,
  session_id TEXT,
  result TEXT,
  error TEXT,
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  task_file TEXT NOT NULL,
  log_path TEXT NOT NULL,
  worker_pid INTEGER,
  agent_pid INTEGER,
  caller_agent TEXT,
  source_root TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  base_commit TEXT,
  result_commit TEXT,
  changed_files_json TEXT CHECK (changed_files_json IS NULL OR json_valid(changed_files_json)),
  scope_json TEXT CHECK (scope_json IS NULL OR json_valid(scope_json)),
  scope_violations_json TEXT CHECK (scope_violations_json IS NULL OR json_valid(scope_violations_json)),
  budget_tokens INTEGER,
  reassignments INTEGER NOT NULL DEFAULT 0,
  handoff_reason TEXT,
  allowance_override_json TEXT CHECK (allowance_override_json IS NULL OR json_valid(allowance_override_json)),
  dismissed_at TEXT,
  conversation_closed_at TEXT,
  model_tier TEXT CHECK (model_tier IS NULL OR model_tier IN ('fast', 'balanced', 'strong')),
  model_tier_reason TEXT,
  model_override TEXT,
  observed_model TEXT,
  effort TEXT,
  created_by TEXT,
  updated_by TEXT,
  project_name TEXT,
  title TEXT,
  permission TEXT,
  launch_token TEXT,
  mirror_path TEXT,
  no_card INTEGER NOT NULL DEFAULT 0,
  rework_of TEXT,
  anchor_json TEXT CHECK (anchor_json IS NULL OR json_valid(anchor_json)),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tasks_parent_created_at
ON tasks (parent_id, created_at);

CREATE INDEX IF NOT EXISTS tasks_status_updated_at
ON tasks (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS staged_commands (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  request_id TEXT,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  env_json TEXT NOT NULL CHECK (json_valid(env_json)),
  purpose TEXT NOT NULL,
  prerequisites_json TEXT NOT NULL CHECK (json_valid(prerequisites_json)),
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'submitted', 'running', 'completed', 'failed', 'cancelled')),
  ref_id TEXT,
  result_summary TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS staged_commands_task_created_at
ON staged_commands (task_id, created_at, id);

CREATE UNIQUE INDEX IF NOT EXISTS staged_commands_task_request_id
ON staged_commands (task_id, request_id) WHERE request_id IS NOT NULL;

-- One row per agent run of a task: the first run, each reply, and each reassignment.
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  model_tier TEXT,
  effective_prompt TEXT,
  execution_kind TEXT,
  session_id TEXT,
  last_activity_at TEXT,
  agent_reply TEXT,
  transfer_reason TEXT,
  resumed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS task_runs_task_id
ON task_runs (task_id, id);

CREATE TABLE IF NOT EXISTS task_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS task_messages_task_id_id
ON task_messages (task_id, id);

CREATE TABLE IF NOT EXISTS task_reviews (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  delivery_round INTEGER NOT NULL CHECK (delivery_round >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending','passed','failed')),
  reviewer TEXT,
  PRIMARY KEY (task_id, delivery_round)
);

CREATE TABLE IF NOT EXISTS task_lineage (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  agent TEXT NOT NULL,
  PRIMARY KEY (task_id, position)
);

CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  card_ref TEXT,
  source_root TEXT,
  execution_run_id INTEGER,
  path_pattern TEXT NOT NULL,
  intent TEXT NOT NULL,
  created_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS claims_owner_expires_at
ON claims (owner_key, expires_at);

CREATE INDEX IF NOT EXISTS claims_expires_at
ON claims (expires_at);

CREATE TABLE IF NOT EXISTS claim_history (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  card_ref TEXT,
  source_root TEXT,
  path_pattern TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS claim_history_ended_at ON claim_history (ended_at);

-- Keep evidence of ownership even after release, expiry cleanup, or renewal
-- replaces a claim. Older clients deleting claims use the same trigger.
CREATE TRIGGER IF NOT EXISTS record_claim_end
AFTER DELETE ON claims
BEGIN
  INSERT INTO claim_history (id, task_id, card_ref, source_root, path_pattern, created_at, ended_at)
  VALUES (
    OLD.id, OLD.task_id, OLD.card_ref, OLD.source_root,
    OLD.path_pattern, OLD.created_at, MIN(OLD.expires_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
END;

CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_agent TEXT,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS notices_pending
ON notices (delivered_at, recipient_agent, task_id, created_at);

CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_auth_codes_expires_at
ON oauth_auth_codes (expires_at);

CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  refresh_token_hash TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_access_tokens_refresh_idx
ON oauth_access_tokens (refresh_token_hash);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_web_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  request_id TEXT,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'review', 'handoff')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS task_web_notes_task_request_idx
ON task_web_notes (task_id, request_id) WHERE request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS task_web_notes_task_created_at
ON task_web_notes (task_id, created_at, id);
