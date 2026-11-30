-- RelayDesk Cloudflare D1 Complete Schema (for fresh DB setup)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
  ai_third_party_consent INTEGER NOT NULL DEFAULT 0,
  job_budget_usd REAL NOT NULL DEFAULT 0.05,
  monthly_budget_usd REAL NOT NULL DEFAULT 10.0,
  monthly_spend_usd REAL NOT NULL DEFAULT 0.0,
  monthly_spend_month TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_label TEXT NOT NULL,
  ingest_method TEXT NOT NULL,
  scope_description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  status_reason TEXT DEFAULT '',
  cursor TEXT,
  encrypted_credentials TEXT,
  last_sync_at TEXT,
  last_heartbeat_at TEXT,
  gap_start_at TEXT,
  gap_end_at TEXT,
  ai_enabled INTEGER NOT NULL DEFAULT 0,
  allowed_ai_providers TEXT NOT NULL DEFAULT '["openai","gemini","cloudflare"]',
  enabled INTEGER NOT NULL DEFAULT 1,
  sync_in_progress_until INTEGER NOT NULL DEFAULT 0,
  sync_page_token TEXT,
  sync_candidate_cursor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#4f46e5',
  icon TEXT NOT NULL DEFAULT 'folder',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  project_id TEXT,
  external_message_id TEXT,
  dedup_key TEXT NOT NULL UNIQUE,
  notification_update_key TEXT,
  sender_name TEXT NOT NULL,
  conversation_name TEXT NOT NULL,
  body TEXT NOT NULL,
  capture_scope TEXT NOT NULL DEFAULT 'notification_preview',
  source_link TEXT,
  source_link_hint TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  content_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS message_states (
  message_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inbox',
  snooze_until TEXT,
  manual_important INTEGER,
  rule_important INTEGER NOT NULL DEFAULT 0,
  rule_reason TEXT NOT NULL DEFAULT '',
  ai_important INTEGER NOT NULL DEFAULT 0,
  ai_important_reason TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  assignee_type TEXT NOT NULL DEFAULT 'human',
  assignee_label TEXT NOT NULL DEFAULT '自分',
  due_at INTEGER,
  status TEXT NOT NULL DEFAULT 'todo',
  approval_status TEXT NOT NULL DEFAULT 'approved',
  source_message_id TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS importance_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  rule_type TEXT NOT NULL,
  pattern TEXT NOT NULL,
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consult_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  referenced_message_ids TEXT NOT NULL DEFAULT '[]',
  decisions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consult_turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ai_job_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project_id TEXT,
  task_id TEXT,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued',
  status_reason TEXT NOT NULL DEFAULT '',
  total_api_calls INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_usd REAL NOT NULL DEFAULT 0,
  cost_mode TEXT NOT NULL DEFAULT 'estimated',
  summary_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_step_results (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  input_ref TEXT NOT NULL,
  output_json TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  is_live_api INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL,
  device_label TEXT NOT NULL DEFAULT 'iPhone PWA',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_schedules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  subscription_endpoint TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_message_id TEXT,
  scheduled_at TEXT NOT NULL,
  sent_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  retry_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
);

CREATE TABLE IF NOT EXISTS oauth_states (
  nonce TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gmail_sync_queue (
  connector_id TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (connector_id, external_message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_user_occurred ON messages(user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_connector ON messages(connector_id);
CREATE INDEX IF NOT EXISTS idx_messages_user_project ON messages(user_id, project_id);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_target ON ai_jobs(target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_project ON ai_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_user_status ON projects(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_user_project_status ON tasks(user_id, project_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_user_due ON tasks(user_id, due_at);
