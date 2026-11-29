import { dispatchNotificationOnce } from './push.js';
import { safeLog } from './db.js';

/**
 * 仕様 2.2 / A3:
 * 「あとで」にした連絡は再表示日時が来たら「要対応」へ戻し、通知予約を発行する。
 */
export async function processDueSnoozes(db, nowIso = new Date().toISOString()) {
  const dueRows = db
    .prepare(`
      SELECT message_id, user_id, snooze_until, version
      FROM message_states
      WHERE status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?
    `)
    .all(nowIso);

  const woken = [];
  for (const row of dueRows) {
    db.prepare(`
      UPDATE message_states
      SET status = 'action_required', snooze_until = NULL, version = version + 1, updated_at = ?
      WHERE message_id = ?
    `).run(nowIso, row.message_id);

    await dispatchNotificationOnce(db, {
      userId: row.user_id,
      eventId: `snooze:${row.message_id}:${row.snooze_until}`,
      kind: 'snooze_wakeup',
      targetMessageId: row.message_id,
    });
    woken.push(row.message_id);
  }
  return woken;
}

/**
 * 仕様 2.2 / A4:
 * Windows常駐アプリから生存信号（ハートビート）が一定時間届かなければ
 * 「遅延」→「停止」へ遷移させる。Gmail等のAPI連携には影響させない。
 */
export function evaluateWindowsHeartbeats(db, nowMs = Date.now(), { delayedAfterMs = 120_000, stoppedAfterMs = 300_000 } = {}) {
  const winConnectors = db
    .prepare(`
      SELECT id, status, last_heartbeat_at
      FROM connectors
      WHERE ingest_method = 'windows_os_notification' AND enabled = 1 AND status != 'reconnect_required'
    `)
    .all();

  const updated = [];
  for (const conn of winConnectors) {
    if (!conn.last_heartbeat_at) continue;
    const elapsed = nowMs - new Date(conn.last_heartbeat_at).getTime();

    let nextStatus = 'running';
    let nextReason = '';
    if (elapsed >= stoppedAfterMs) {
      nextStatus = 'stopped';
      nextReason = 'Windows常駐アプリからの生存信号が途絶えています（PC停止またはアプリ終了の可能性）。停止中の通知は回収できない場合があります。';
    } else if (elapsed >= delayedAfterMs) {
      nextStatus = 'delayed';
      nextReason = 'Windows常駐アプリからの応答が遅延しています。';
    }

    if (nextStatus !== conn.status) {
      db.prepare(`
        UPDATE connectors
        SET status = ?, status_reason = ?,
            gap_start_at = CASE WHEN ? = 'stopped' AND gap_start_at IS NULL THEN last_heartbeat_at ELSE gap_start_at END,
            updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nextReason, nextStatus, new Date(nowMs).toISOString(), conn.id);
      safeLog('connector_status_changed', { connectorId: conn.id, status: nextStatus });
      updated.push({ id: conn.id, status: nextStatus });
    }
  }
  return updated;
}

export function startBackgroundScheduler(db) {
  const timer = setInterval(async () => {
    try {
      await processDueSnoozes(db);
      evaluateWindowsHeartbeats(db);
    } catch (err) {
      safeLog('scheduler_error', { errorCode: err.message });
    }
  }, 15_000);
  timer.unref();
  return timer;
}
