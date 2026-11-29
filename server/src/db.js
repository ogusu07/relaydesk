import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(dbPath = process.env.DB_PATH || './data/relaydesk.sqlite') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
      ai_third_party_consent INTEGER NOT NULL DEFAULT 0,
      job_budget_usd REAL NOT NULL DEFAULT 0.05,
      monthly_budget_usd REAL NOT NULL DEFAULT 10.0,
      monthly_spend_usd REAL NOT NULL DEFAULT 0.0,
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
      allowed_ai_providers TEXT NOT NULL DEFAULT '["openai","gemini"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      connector_id TEXT NOT NULL,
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
      content_version INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (connector_id) REFERENCES connectors(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_user_occurred ON messages(user_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_connector ON messages(connector_id);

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
      updated_at TEXT NOT NULL,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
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
      created_at TEXT NOT NULL,
      FOREIGN KEY (thread_id) REFERENCES consult_threads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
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

    CREATE INDEX IF NOT EXISTS idx_ai_jobs_target ON ai_jobs(target_type, target_id, created_at DESC);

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
      created_at TEXT NOT NULL,
      FOREIGN KEY (job_id) REFERENCES ai_jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      keys_json TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT 'Web/PWA',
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
      error_code TEXT
    );
  `);
}

export function safeLog(event, meta = {}) {
  // 仕様 3.4: 通常ログは連携ID、時刻、件数、エラー分類に限定し、本文・鍵を含めない
  const allowed = {};
  for (const key of ['connectorId', 'count', 'errorCode', 'status', 'jobId', 'role', 'provider', 'targetType']) {
    if (meta[key] !== undefined) allowed[key] = meta[key];
  }
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...allowed }));
}
