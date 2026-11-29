import crypto from 'node:crypto';

/**
 * 仕様 2.2:
 * - サービスのメッセージIDが取れるときは、ユーザー・連携先アカウント・メッセージIDの組で重複を除く。
 * - OS通知は端末・発行アプリ・通知ID・発行時刻・内容指紋のうち取得できる安定情報で再送を除く。
 * - 断定できない別経路の通知は同一メッセージへ強制統合しない。
 */
export function buildDedupKey({
  userId,
  connectorId,
  externalMessageId,
  deviceId,
  appId,
  notificationId,
  occurredAt,
  senderName,
  conversationName,
  body,
}) {
  if (externalMessageId) {
    return `api:${userId}:${connectorId}:${externalMessageId}`;
  }
  const tsSec = Math.floor(new Date(occurredAt).getTime() / 1000);
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${senderName || ''}\0${conversationName || ''}\0${body || ''}`)
    .digest('hex')
    .slice(0, 16);

  return `os:${userId}:${connectorId}:${deviceId || 'win'}:${appId || 'unknown'}:${notificationId || 'none'}:${tsSec}:${fingerprint}`;
}

export function buildNotificationUpdateKey({ userId, connectorId, deviceId, appId, notificationId }) {
  if (!notificationId) return null;
  return `upd:${userId}:${connectorId}:${deviceId || 'win'}:${appId || 'unknown'}:${notificationId}`;
}

/**
 * 連絡を取り込み、重複排除・通知更新・状態非巻き戻しを保証する。
 */
export function ingestMessage(db, payload) {
  const now = new Date().toISOString();
  const dedupKey = buildDedupKey(payload);

  const existing = db.prepare('SELECT id, content_version FROM messages WHERE dedup_key = ?').get(dedupKey);
  if (existing) {
    return { action: 'duplicate', messageId: existing.id, contentVersion: existing.content_version };
  }

  // 同じ通知IDの明確な更新として扱える場合のみ更新（対応状況は巻き戻さない）
  const updateKey = payload.isNotificationUpdate
    ? buildNotificationUpdateKey(payload)
    : null;

  if (updateKey) {
    const updatable = db
      .prepare('SELECT id, content_version FROM messages WHERE notification_update_key = ?')
      .get(updateKey);
    if (updatable) {
      const nextVersion = updatable.content_version + 1;
      db.prepare(`
        UPDATE messages
        SET body = ?, sender_name = ?, conversation_name = ?, content_version = ?, ingested_at = ?
        WHERE id = ?
      `).run(payload.body, payload.senderName, payload.conversationName, nextVersion, now, updatable.id);
      return { action: 'updated', messageId: updatable.id, contentVersion: nextVersion };
    }
  }

  const messageId = payload.id || `msg-${crypto.randomUUID().slice(0, 12)}`;
  db.prepare(`
    INSERT INTO messages (
      id, user_id, connector_id, external_message_id, dedup_key, notification_update_key,
      sender_name, conversation_name, body, capture_scope, source_link, source_link_hint,
      occurred_at, ingested_at, content_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    messageId,
    payload.userId,
    payload.connectorId,
    payload.externalMessageId || null,
    dedupKey,
    updateKey,
    payload.senderName,
    payload.conversationName,
    payload.body,
    payload.captureScope || 'notification_preview',
    payload.sourceLink || null,
    payload.sourceLinkHint || '',
    payload.occurredAt || now,
    now
  );

  db.prepare(`
    INSERT INTO message_states (
      message_id, user_id, status, snooze_until, manual_important,
      rule_important, rule_reason, ai_important, ai_important_reason, version, updated_at
    ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 0, '', 1, ?)
  `).run(
    messageId,
    payload.userId,
    payload.initialStatus || 'inbox',
    payload.ruleImportant ? 1 : 0,
    payload.ruleReason || '',
    now
  );

  return { action: 'inserted', messageId, contentVersion: 1 };
}
