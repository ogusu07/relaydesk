-- Migration 003: OAuth state nonce, one-time pairing codes, Gmail durable queue, monthly reset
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

ALTER TABLE users ADD COLUMN monthly_spend_month TEXT NOT NULL DEFAULT '';
ALTER TABLE connectors ADD COLUMN sync_in_progress_until INTEGER NOT NULL DEFAULT 0;
