/**
 * 公式API連携モジュール (Cloudflare Workers ネイティブ Web Crypto / Fetch)
 * 1. LINE Messaging API Webhook (HMAC-SHA256署名検証 + グループ名/発言者名取得)
 * 2. Gmail OAuth2 + リフレッシュトークン自動更新 + historyId差分同期
 * 3. Slack Events API Webhook (url_verification + HMAC-SHA256署名検証)
 */

const OWNER_ID = 'user-owner';

async function hmacSha256(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ============================================================
// 1. LINE Messaging API Webhook
// ============================================================
export async function verifyLineSignature(env, rawBody, signatureHeader) {
  if (!env.LINE_CHANNEL_SECRET) return false;
  if (!signatureHeader) return false;
  const sig = await hmacSha256(env.LINE_CHANNEL_SECRET, rawBody);
  return bytesToBase64(sig) === signatureHeader;
}

async function fetchLineProfile(env, source) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) {
    return {
      senderName: source.userId ? `LINEユーザー (${source.userId.slice(-6)})` : 'LINE送信者',
      conversationName: source.type === 'group' ? 'LINEグループ' : 'LINE公式アカウント (転送/DM)',
    };
  }
  const headers = { Authorization: `Bearer ${token}` };
  let senderName = 'LINE送信者';
  let conversationName = 'LINE公式アカウント (転送/DM)';

  try {
    if (source.type === 'group' && source.groupId) {
      const gRes = await fetch(`https://api.line.me/v2/bot/group/${source.groupId}/summary`, { headers });
      if (gRes.ok) {
        const g = await gRes.json();
        if (g.groupName) conversationName = g.groupName;
      }
      if (source.userId) {
        const mRes = await fetch(`https://api.line.me/v2/bot/group/${source.groupId}/member/${source.userId}`, { headers });
        if (mRes.ok) {
          const m = await mRes.json();
          if (m.displayName) senderName = m.displayName;
        }
      }
    } else if (source.type === 'room' && source.roomId) {
      conversationName = `LINE複数人トーク (${source.roomId.slice(-6)})`;
      if (source.userId) {
        const mRes = await fetch(`https://api.line.me/v2/bot/room/${source.roomId}/member/${source.userId}`, { headers });
        if (mRes.ok) {
          const m = await mRes.json();
          if (m.displayName) senderName = m.displayName;
        }
      }
    } else if (source.userId) {
      const uRes = await fetch(`https://api.line.me/v2/bot/profile/${source.userId}`, { headers });
      if (uRes.ok) {
        const u = await uRes.json();
        if (u.displayName) {
          senderName = u.displayName;
          conversationName = `${u.displayName} (LINE公式経由)`;
        }
      }
    }
  } catch {
    // プロフィール取得失敗時もメッセージ本体は取り込む
  }
  return { senderName, conversationName };
}

export async function handleLineWebhook(env, rawBody, signatureHeader, { evaluateRules, runAiForMessage }) {
  // LINE Developers の「検証」ボタン（空events）でも署名検証を通過すれば 200 を返す
  const valid = await verifyLineSignature(env, rawBody, signatureHeader);
  if (!valid) {
    return { status: 401, body: { error: 'invalid_line_signature' } };
  }

  const payload = JSON.parse(rawBody || '{}');
  const events = payload.events || [];
  const now = new Date().toISOString();
  const conn = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind('conn-line-bot').first();
  if (!conn || !conn.enabled) {
    return { status: 200, body: { ok: true, skipped: 'connector_disabled' } };
  }

  let inserted = 0;
  for (const ev of events) {
    if (ev.type !== 'message') continue;
    const msg = ev.message || {};
    const text =
      msg.type === 'text'
        ? msg.text
        : msg.type === 'image'
          ? '（画像を送信しました）'
          : msg.type === 'file'
            ? `（ファイル: ${msg.fileName || '添付'}）`
            : msg.type === 'sticker'
              ? '（スタンプを送信しました）'
              : `（${msg.type || 'メッセージ'}）`;

    const dedupKey = `api:${OWNER_ID}:conn-line-bot:${msg.id || ev.webhookEventId}`;
    const dup = await env.DB.prepare('SELECT id FROM messages WHERE dedup_key = ?').bind(dedupKey).first();
    if (dup) continue;

    const { senderName, conversationName } = await fetchLineProfile(env, ev.source || {});
    const occurredAt = ev.timestamp ? new Date(ev.timestamp).toISOString() : now;
    const msgId = `msg-${crypto.randomUUID().slice(0, 12)}`;
    const rule = await evaluateRules(env, { senderName, conversationName, body: text });

    await env.DB.prepare(
      `INSERT INTO messages (id, user_id, connector_id, external_message_id, dedup_key, sender_name, conversation_name, body, capture_scope, source_link_hint, occurred_at, ingested_at, content_version)
       VALUES (?, ?, 'conn-line-bot', ?, ?, ?, ?, ?, 'full_body', 'LINEアプリを開いて対象グループ／トークから返信してください', ?, ?, 1)`
    )
      .bind(msgId, OWNER_ID, msg.id || null, dedupKey, senderName, conversationName, text, occurredAt, now)
      .run();

    await env.DB.prepare(
      `INSERT INTO message_states (message_id, user_id, status, rule_important, rule_reason, version, updated_at)
       VALUES (?, ?, 'inbox', ?, ?, 1, ?)`
    )
      .bind(msgId, OWNER_ID, rule.isImportant ? 1 : 0, rule.reason, now)
      .run();

    inserted += 1;
    if (conn.ai_enabled) {
      await runAiForMessage(env, msgId, false);
    }
  }

  await env.DB.prepare(`UPDATE connectors SET last_sync_at = ?, status = 'running', status_reason = '', updated_at = ? WHERE id = 'conn-line-bot'`)
    .bind(now, now)
    .run();

  return { status: 200, body: { ok: true, inserted } };
}

// ============================================================
// 2. Gmail OAuth2 & historyId 差分同期
// ============================================================
export function buildGmailAuthUrl(env, origin, connectorId = 'conn-gmail-main') {
  const redirectUri = env.GMAIL_REDIRECT_URI || `${origin}/api/connectors/gmail/oauth/callback`;
  const params = new URLSearchParams({
    client_id: env.GMAIL_CLIENT_ID || '',
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    access_type: 'offline',
    prompt: 'consent',
    state: connectorId,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function handleGmailOAuthCallback(env, origin, code, connectorId) {
  const redirectUri = env.GMAIL_REDIRECT_URI || `${origin}/api/connectors/gmail/oauth/callback`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GMAIL_CLIENT_ID || '',
      client_secret: env.GMAIL_CLIENT_SECRET || '',
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`gmail_oauth_http_${res.status}`);
  const tokens = await res.json();
  tokens.obtained_at = Date.now();

  // メールアドレスを取得してラベル更新
  let accountLabel = null;
  try {
    const prof = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (prof.ok) {
      const p = await prof.json();
      if (p.emailAddress) accountLabel = p.emailAddress;
    }
  } catch {
    // ignore
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE connectors
     SET encrypted_credentials = ?, account_label = COALESCE(?, account_label),
         status = 'running', status_reason = '', updated_at = ?
     WHERE id = ?`
  )
    .bind(JSON.stringify(tokens), accountLabel, now, connectorId || 'conn-gmail-main')
    .run();

  return { ok: true, email: accountLabel };
}

async function getValidGmailAccessToken(env, conn) {
  if (!conn.encrypted_credentials) return null;
  const creds = JSON.parse(conn.encrypted_credentials);
  const expiresAt = (creds.obtained_at || 0) + ((creds.expires_in || 3600) - 120) * 1000;
  if (Date.now() < expiresAt && creds.access_token) {
    return creds.access_token;
  }
  if (!creds.refresh_token || !env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
    return creds.access_token || null;
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) return null;
  const refreshed = await res.json();
  const merged = { ...creds, ...refreshed, obtained_at: Date.now() };
  await env.DB.prepare('UPDATE connectors SET encrypted_credentials = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(merged), new Date().toISOString(), conn.id)
    .run();
  return merged.access_token;
}

function decodeBase64Url(str) {
  if (!str) return '';
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function extractPlainTextFromPayload(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  for (const part of payload.parts || []) {
    const found = extractPlainTextFromPayload(part);
    if (found) return found;
  }
  return '';
}

export async function syncGmailInWorker(env, connectorId, { evaluateRules, runAiForMessage }) {
  const conn = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind(connectorId).first();
  if (!conn || !conn.enabled || !conn.encrypted_credentials) {
    return { synced: 0, skipped: 'not_connected' };
  }

  const accessToken = await getValidGmailAccessToken(env, conn);
  const now = new Date().toISOString();
  if (!accessToken) {
    await env.DB.prepare(`UPDATE connectors SET status = 'reconnect_required', status_reason = 'Gmailのアクセス権限が失効しました。再接続してください。', updated_at = ? WHERE id = ?`)
      .bind(now, connectorId)
      .run();
    return { synced: 0, error: 'reconnect_required' };
  }

  const listUrl = conn.cursor
    ? `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(conn.cursor)}&historyTypes=messageAdded`
    : `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10&q=in:inbox`;

  const res = await fetch(listUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (res.status === 401 || res.status === 403) {
    await env.DB.prepare(`UPDATE connectors SET status = 'reconnect_required', status_reason = 'Gmailのアクセス権限が失効しました。再接続してください。', updated_at = ? WHERE id = ?`)
      .bind(now, connectorId)
      .run();
    return { synced: 0, error: 'reconnect_required' };
  }
  if (res.status === 404 && conn.cursor) {
    // historyIdが古すぎる場合はカーソルリセットして次回再同期
    await env.DB.prepare('UPDATE connectors SET cursor = NULL, updated_at = ? WHERE id = ?').bind(now, connectorId).run();
    return { synced: 0, resetCursor: true };
  }
  if (!res.ok) return { synced: 0, error: `gmail_http_${res.status}` };

  const data = await res.json();
  const messageIds = conn.cursor
    ? [...new Set((data.history || []).flatMap((h) => (h.messagesAdded || []).map((m) => m.message.id)))]
    : (data.messages || []).map((m) => m.id);

  let latestCursor = data.historyId ? String(data.historyId) : conn.cursor;
  let synced = 0;

  for (const mid of messageIds.slice(0, 12)) {
    const dedupKey = `api:${OWNER_ID}:${connectorId}:${mid}`;
    const dup = await env.DB.prepare('SELECT id FROM messages WHERE dedup_key = ?').bind(dedupKey).first();
    if (dup) continue;

    const dRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${mid}?format=full`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!dRes.ok) continue;
    const m = await dRes.json();
    if (m.historyId) latestCursor = String(m.historyId);

    const headers = m.payload?.headers || [];
    const getH = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || '';
    const senderName = getH('from') || 'Gmail送信者';
    const conversationName = getH('subject') || '(件名なし)';
    const plain = extractPlainTextFromPayload(m.payload).trim();
    const body = (plain || m.snippet || '').slice(0, 4000);
    const occurredAt = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : now;
    const sourceLink = `https://mail.google.com/mail/u/0/#inbox/${m.threadId || m.id}`;

    const msgId = `msg-${crypto.randomUUID().slice(0, 12)}`;
    const rule = await evaluateRules(env, { senderName, conversationName, body });

    await env.DB.prepare(
      `INSERT INTO messages (id, user_id, connector_id, external_message_id, dedup_key, sender_name, conversation_name, body, capture_scope, source_link, source_link_hint, occurred_at, ingested_at, content_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'full_body', ?, 'Gmailのスレッドをブラウザまたはアプリで開きます', ?, ?, 1)`
    )
      .bind(msgId, OWNER_ID, connectorId, mid, dedupKey, senderName, conversationName, body, sourceLink, occurredAt, now)
      .run();

    await env.DB.prepare(
      `INSERT INTO message_states (message_id, user_id, status, rule_important, rule_reason, version, updated_at)
       VALUES (?, ?, 'inbox', ?, ?, 1, ?)`
    )
      .bind(msgId, OWNER_ID, rule.isImportant ? 1 : 0, rule.reason, now)
      .run();

    synced += 1;
    if (conn.ai_enabled) {
      await runAiForMessage(env, msgId, false);
    }
  }

  await env.DB.prepare(
    `UPDATE connectors SET last_sync_at = ?, cursor = COALESCE(?, cursor), status = 'running', status_reason = '', updated_at = ? WHERE id = ?`
  )
    .bind(now, latestCursor, now, connectorId)
    .run();

  return { synced };
}

// ============================================================
// 3. Slack Events API Webhook
// ============================================================
export async function handleSlackWebhook(env, rawBody, headers, { evaluateRules, runAiForMessage }) {
  const payload = JSON.parse(rawBody || '{}');
  if (payload.type === 'url_verification') {
    return { status: 200, body: { challenge: payload.challenge } };
  }

  if (env.SLACK_SIGNING_SECRET) {
    const ts = headers.get('X-Slack-Request-Timestamp') || '';
    const sigHeader = headers.get('X-Slack-Signature') || '';
    const base = `v0:${ts}:${rawBody}`;
    const expected = `v0=${bytesToHex(await hmacSha256(env.SLACK_SIGNING_SECRET, base))}`;
    if (expected !== sigHeader) return { status: 401, body: { error: 'invalid_slack_signature' } };
  }

  const ev = payload.event || {};
  if ((ev.type === 'message' || ev.type === 'app_mention') && !ev.bot_id && ev.text) {
    const conn = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind('conn-slack-win').first();
    if (conn && conn.enabled) {
      const now = new Date().toISOString();
      const dedupKey = `api:${OWNER_ID}:conn-slack-win:${ev.client_msg_id || ev.ts}`;
      const dup = await env.DB.prepare('SELECT id FROM messages WHERE dedup_key = ?').bind(dedupKey).first();
      if (!dup) {
        const msgId = `msg-${crypto.randomUUID().slice(0, 12)}`;
        const senderName = ev.user ? `Slack (${ev.user})` : 'Slack';
        const conversationName = ev.channel ? `Slack #${ev.channel}` : 'Slack';
        const rule = await evaluateRules(env, { senderName, conversationName, body: ev.text });
        await env.DB.prepare(
          `INSERT INTO messages (id, user_id, connector_id, external_message_id, dedup_key, sender_name, conversation_name, body, capture_scope, source_link_hint, occurred_at, ingested_at, content_version)
           VALUES (?, ?, 'conn-slack-win', ?, ?, ?, ?, ?, 'full_body', 'Slackアプリで対象チャンネルを開いて返信してください', ?, ?, 1)`
        )
          .bind(msgId, OWNER_ID, ev.ts || null, dedupKey, senderName, conversationName, ev.text, now, now)
          .run();
        await env.DB.prepare(
          `INSERT INTO message_states (message_id, user_id, status, rule_important, rule_reason, version, updated_at)
           VALUES (?, ?, 'inbox', ?, ?, 1, ?)`
        )
          .bind(msgId, OWNER_ID, rule.isImportant ? 1 : 0, rule.reason, now)
          .run();
        if (conn.ai_enabled) await runAiForMessage(env, msgId, false);
      }
    }
  }
  return { status: 200, body: { ok: true } };
}
