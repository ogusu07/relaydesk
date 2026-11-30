-- Non-destructive migration 002: Projects & Tasks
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

CREATE INDEX IF NOT EXISTS idx_projects_user_status ON projects(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_user_project_status ON tasks(user_id, project_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_user_due ON tasks(user_id, due_at);
CREATE INDEX IF NOT EXISTS idx_messages_user_project ON messages(user_id, project_id);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_project ON ai_jobs(project_id, created_at DESC);
