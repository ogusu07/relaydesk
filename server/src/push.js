import crypto from 'node:crypto';
import webpush from 'web-push';
import { safeLog } from './db.js';

let vapidConfigured = false;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:owner@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  vapidConfigured = true;
}

/**
 * 仕様 2.2 / A3:
 * - 重要通知と再通知は、同一の発行イベントにつき同一端末へ一度だけ配信要求する。
 * - ロック画面通知の既定表示は本文を含まない。「重要な連絡があります」のような表示から認証済みの詳細へ遷移する。
 */
export async function dispatchNotificationOnce(db, { userId, eventId, kind, targetMessageId }) {
  const subs = db
    .prepare('SELECT id, endpoint, keys_json FROM push_subscriptions WHERE user_id = ?')
    .all(userId);

  const now = new Date().toISOString();
  const dispatched = [];

  for (const sub of subs) {
    const eventKey = `${eventId}::${sub.endpoint}`;
    const existing = db.prepare('SELECT id FROM notification_schedules WHERE event_key = ?').get(eventKey);
    if (existing) {
      // 同一イベント・同一端末へは重複配信しない
      continue;
    }

    const scheduleId = `notif-${crypto.randomUUID().slice(0, 12)}`;
    db.prepare(`
      INSERT INTO notification_schedules (
        id, user_id, event_key, subscription_endpoint, kind, target_message_id, scheduled_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(scheduleId, userId, eventKey, sub.endpoint, kind, targetMessageId || null, now);

    // ロック画面プライバシー保護: 本文は含めない
    const payload = JSON.stringify({
      title: kind === 'snooze_wakeup' ? '再確認の連絡があります' : '重要な連絡があります',
      body: 'タップして認証済みの受信箱で詳細を確認してください',
      url: targetMessageId ? `/?message=${encodeURIComponent(targetMessageId)}` : '/',
      tag: eventId,
    });

    if (vapidConfigured && sub.endpoint.startsWith('https://')) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: JSON.parse(sub.keys_json) },
          payload
        );
        db.prepare('UPDATE notification_schedules SET status = ?, sent_at = ? WHERE id = ?').run(
          'sent',
          new Date().toISOString(),
          scheduleId
        );
      } catch (err) {
        db.prepare('UPDATE notification_schedules SET status = ?, error_code = ? WHERE id = ?').run(
          'failed',
          String(err.statusCode || 'push_failed'),
          scheduleId
        );
        safeLog('push_failed', { errorCode: String(err.statusCode || 'push_failed') });
      }
    } else {
      // ローカル開発・テスト環境では配信要求を記録して完了扱いとする
      db.prepare('UPDATE notification_schedules SET status = ?, sent_at = ? WHERE id = ?').run(
        'sent',
        new Date().toISOString(),
        scheduleId
      );
    }

    dispatched.push({ scheduleId, endpoint: sub.endpoint, kind });
  }

  return dispatched;
}
