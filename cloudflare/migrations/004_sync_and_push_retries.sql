-- Migration 004: Durable Gmail pagination/cursor boundary & Push retry counter
ALTER TABLE connectors ADD COLUMN sync_page_token TEXT;
ALTER TABLE connectors ADD COLUMN sync_candidate_cursor TEXT;
ALTER TABLE notification_schedules ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
