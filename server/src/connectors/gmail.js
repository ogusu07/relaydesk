import { decryptSecret, encryptSecret } from '../auth.js';
import { ingestMessage } from '../dedup.js';
import { evaluateImportanceRules } from '../rules.js';
import { dispatchNotificationOnce } from '../push.js';
import { safeLog } from '../db.js';

const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export function buildGmailAuthUrl(connectorId) {
  const clientId = process.env.GMAIL_CLIENT_ID || '';
  const redirectUri = process.env.GMAIL_REDIRECT_URI || 'http://localhost:8787/api/connectors/gmail/oauth/callback';
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_READONLY_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state: connectorId,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGmailCode(db, { connectorId, code }) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GMAIL_CLIENT_ID || '',
      client_secret: process.env.GMAIL_CLIENT_SECRET || '',
      redirect_uri: process.env.GMAIL_REDIRECT_URI || '',
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`gmail_oauth_exchange_${res.status}`);
  const tokens = await res.json();
  const encrypted = encryptSecret(JSON.stringify(tokens));
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE connectors
    SET encrypted_credentials = ?, status = 'running', status_reason = '', updated_at = ?
    WHERE id = ?
  `).run(encrypted, now, connectorId);
  return true;
}

/**
 * 仕様 2.1:
 * Gmailは読み取り用OAuthで許可された受信メールを取得。
 * historyIdカーソルで差分同期し、PC停止中もサーバーから同期を継続する。
 */
export async function syncGmailConnector(db, orchestrator, connectorId, simulatedIncomingEmails = null) {
  const conn = db.prepare('SELECT * FROM connectors WHERE id = ?').get(connectorId);
  if (!conn || !conn.enabled) return { synced: 0 };

  if (conn.status === 'reconnect_required') {
    return { synced: 0, error: 'reconnect_required', reason: conn.status_reason };
  }

  const now = new Date().toISOString();
  let emails = [];

  if (Array.isArray(simulatedIncomingEmails)) {
    emails = simulatedIncomingEmails;
  } else if (conn.encrypted_credentials) {
    try {
      const creds = JSON.parse(decryptSecret(conn.encrypted_credentials));
      const accessToken = creds.access_token;
      const listUrl = conn.cursor
        ? `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(conn.cursor)}&historyTypes=messageAdded`
        : `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10&q=in:inbox`;

      const res = await fetch(listUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (res.status === 401 || res.status === 403) {
        db.prepare(`
          UPDATE connectors
          SET status = 'reconnect_required', status_reason = 'Gmailのアクセス権限が失効しました。再接続してください。', updated_at = ?
          WHERE id = ?
        `).run(now, connectorId);
        safeLog('gmail_auth_revoked', { connectorId, errorCode: `http_${res.status}` });
        return { synced: 0, error: 'reconnect_required' };
      }
      if (!res.ok) throw new Error(`gmail_api_${res.status}`);

      const data = await res.json();
      const messageIds = conn.cursor
        ? (data.history || []).flatMap((h) => (h.messagesAdded || []).map((m) => m.message.id))
        : (data.messages || []).map((m) => m.id);

      for (const mid of messageIds.slice(0, 15)) {
        const detailRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${mid}?format=full`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!detailRes.ok) continue;
        const msg = await detailRes.json();
        const headers = msg.payload?.headers || [];
        const getH = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || '';
        emails.push({
          externalMessageId: msg.id,
          senderName: getH('from') || 'Gmail送信者',
          conversationName: getH('subject') || '(件名なし)',
          body: msg.snippet || '',
          sourceLink: `https://mail.google.com/mail/u/0/#inbox/${msg.threadId || msg.id}`,
          occurredAt: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : now,
          historyId: msg.historyId,
        });
      }
    } catch (err) {
      safeLog('gmail_sync_error', { connectorId, errorCode: err.message });
      return { synced: 0, error: err.message };
    }
  }

  let synced = 0;
  let latestCursor = conn.cursor;
  for (const mail of emails) {
    const rule = evaluateImportanceRules(db, conn.user_id, {
      senderName: mail.senderName,
      conversationName: mail.conversationName,
      body: mail.body,
    });
    const res = ingestMessage(db, {
      userId: conn.user_id,
      connectorId: conn.id,
      externalMessageId: mail.externalMessageId,
      senderName: mail.senderName,
      conversationName: mail.conversationName,
      body: mail.body,
      captureScope: 'full_body',
      sourceLink: mail.sourceLink || `https://mail.google.com/mail/u/0/#inbox/${mail.externalMessageId}`,
      sourceLinkHint: 'Gmailのスレッドをブラウザで開きます',
      occurredAt: mail.occurredAt || now,
      ruleImportant: rule.isImportant,
      ruleReason: rule.reason,
    });

    if (res.action === 'inserted') {
      synced += 1;
      if (rule.isImportant) {
        await dispatchNotificationOnce(db, {
          userId: conn.user_id,
          eventId: `important:${res.messageId}`,
          kind: 'important',
          targetMessageId: res.messageId,
        });
      }
      if (conn.ai_enabled && orchestrator) {
        await orchestrator.runForMessage({ userId: conn.user_id, messageId: res.messageId, manualTrigger: false });
      }
    }
    if (mail.historyId) latestCursor = String(mail.historyId);
  }

  db.prepare(`
    UPDATE connectors
    SET last_sync_at = ?, cursor = COALESCE(?, cursor), status = 'running', status_reason = '', updated_at = ?
    WHERE id = ?
  `).run(now, latestCursor, now, connectorId);

  safeLog('gmail_sync_completed', { connectorId, count: synced });
  return { synced };
}
