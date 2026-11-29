import { ingestMessage } from '../dedup.js';
import { evaluateImportanceRules } from '../rules.js';
import { dispatchNotificationOnce } from '../push.js';
import { safeLog } from '../db.js';

const APP_PROVIDER_MAP = {
  line: 'conn-line-win',
  slack: 'conn-slack-win',
  discord: 'conn-discord-win',
};

const SOURCE_HINTS = {
  line: 'PC版LINEまたはiPhoneのLINEアプリを開いて対象トークから返信してください（公式ディープリンク未提供）',
  slack: 'Slackアプリで対象チャンネル／DMを開いて返信してください',
  discord: 'Discordアプリで対象サーバー／DMを開いて返信してください',
};

/**
 * Windows常駐アプリからの生存信号（ハートビート）を処理。
 * 停止状態からの復帰時には未取得区間（gap_start_at 〜 gap_end_at）を確定して記録する。
 */
export function recordWindowsHeartbeat(db, { userId, deviceId, activeProviders = ['line', 'slack', 'discord'], timestamp }) {
  const now = timestamp || new Date().toISOString();
  const winConns = db
    .prepare(`
      SELECT id, provider, status, gap_start_at
      FROM connectors
      WHERE user_id = ? AND ingest_method = 'windows_os_notification' AND enabled = 1
    `)
    .all(userId);

  for (const conn of winConns) {
    if (!activeProviders.includes(conn.provider)) continue;
    const wasStopped = conn.status === 'stopped';
    db.prepare(`
      UPDATE connectors
      SET status = 'running',
          status_reason = '',
          last_heartbeat_at = ?,
          gap_end_at = CASE WHEN ? = 1 AND gap_start_at IS NOT NULL THEN ? ELSE gap_end_at END,
          updated_at = ?
      WHERE id = ?
    `).run(now, wasStopped ? 1 : 0, now, now, conn.id);
  }

  safeLog('windows_heartbeat', { count: winConns.length, status: 'running' });
  return { ok: true, recordedAt: now, deviceId };
}

/**
 * Windows常駐アプリ（オフライン送信待ちキュー含む）からの通知バッチ取り込み
 */
export async function ingestWindowsNotifications(db, orchestrator, { userId, deviceId, events = [] }) {
  const results = [];
  const now = new Date().toISOString();

  for (const ev of events) {
    const provider = (ev.provider || 'line').toLowerCase();
    const connectorId = ev.connectorId || APP_PROVIDER_MAP[provider];
    const conn = db
      .prepare('SELECT * FROM connectors WHERE id = ? AND user_id = ?')
      .get(connectorId, userId);

    if (!conn || !conn.enabled) {
      results.push({ status: 'skipped_disabled', provider });
      continue;
    }

    const rule = evaluateImportanceRules(db, userId, {
      senderName: ev.senderName,
      conversationName: ev.conversationName,
      body: ev.body,
    });

    const ingested = ingestMessage(db, {
      userId,
      connectorId: conn.id,
      deviceId: deviceId || ev.deviceId || 'win11-main',
      appId: ev.appId || provider,
      notificationId: ev.notificationId,
      isNotificationUpdate: Boolean(ev.isNotificationUpdate),
      senderName: ev.senderName || '不明な送信者',
      conversationName: ev.conversationName || provider.toUpperCase(),
      body: ev.body || '（通知本文非表示）',
      captureScope: 'notification_preview',
      sourceLink: ev.sourceLink || null,
      sourceLinkHint: SOURCE_HINTS[provider] || '元アプリを開いて確認してください',
      occurredAt: ev.occurredAt || now,
      ruleImportant: rule.isImportant,
      ruleReason: rule.reason,
    });

    db.prepare(`
      UPDATE connectors SET last_sync_at = ?, last_heartbeat_at = ?, status = 'running', status_reason = '', updated_at = ?
      WHERE id = ?
    `).run(now, now, now, conn.id);

    if (ingested.action === 'inserted') {
      if (rule.isImportant) {
        await dispatchNotificationOnce(db, {
          userId,
          eventId: `important:${ingested.messageId}`,
          kind: 'important',
          targetMessageId: ingested.messageId,
        });
      }
      if (conn.ai_enabled && orchestrator) {
        await orchestrator.runForMessage({
          userId,
          messageId: ingested.messageId,
          manualTrigger: false,
        });
      }
    }

    results.push({ ...ingested, connectorId: conn.id });
  }

  safeLog('windows_ingest_batch', { count: events.length });
  return results;
}
