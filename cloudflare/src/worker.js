import { executeAiPipeline, getJobWithSteps } from './ai.js';
import { buildVapidAuthHeader } from './vapid.js';
import {
  buildGmailAuthUrl,
  handleGmailOAuthCallback,
  handleLineWebhook,
  handleSlackWebhook,
  syncGmailInWorker,
} from './connectors.js';

const OWNER_ID = 'user-owner';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function resolveImportance(s) {
  if (s.manual_important === 1) return { important: true, source: 'manual', reason: '手動で重要に設定' };
  if (s.manual_important === 0) return { important: false, source: 'manual_off', reason: '手動で重要を解除' };
  if (s.rule_important === 1) return { important: true, source: 'rule', reason: s.rule_reason || '重要ルールに一致' };
  if (s.ai_important === 1) return { important: true, source: 'ai', reason: s.ai_important_reason || 'AIが重要と提案' };
  return { important: false, source: 'none', reason: '' };
}

async function evaluateRules(env, msg) {
  const { results: rules } = await env.DB.prepare('SELECT * FROM importance_rules WHERE user_id = ? AND enabled = 1')
    .bind(OWNER_ID)
    .all();
  const reasons = [];
  const sender = (msg.senderName || '').toLowerCase();
  const conv = (msg.conversationName || '').toLowerCase();
  const body = (msg.body || '').toLowerCase();
  for (const r of rules) {
    const p = (r.pattern || '').toLowerCase().trim();
    if (!p) continue;
    if (r.rule_type === 'sender' && sender.includes(p)) reasons.push(`重要送信者: ${r.label}`);
    else if (r.rule_type === 'group' && conv.includes(p)) reasons.push(`重要会話: ${r.label}`);
    else if (r.rule_type === 'mention' && (body.includes(p) || conv.includes(p))) reasons.push(`キーワード一致: ${r.label}`);
  }
  return { isImportant: reasons.length > 0, reason: reasons.join(' / ') };
}

async function ensureSeeded(env) {
  const existing = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(OWNER_ID).first();
  if (existing) return;

  const now = new Date();
  const isoAgo = (m) => new Date(now.getTime() - m * 60_000).toISOString();

  // A10: 初回シードでも第三者AI転送の同意は既定0（明示的な操作でON）
  await env.DB.prepare(
    `INSERT INTO users (id, display_name, timezone, ai_third_party_consent, job_budget_usd, monthly_budget_usd, monthly_spend_usd, created_at)
     VALUES (?, '本人（個人用）', 'Asia/Tokyo', 0, 0.05, 10.0, 0.0, ?)`
  )
    .bind(OWNER_ID, now.toISOString())
    .run();

  const conns = [
    ['conn-line-bot', 'line', 'LINE公式アカウント (Bot/転送窓口)', 'official_api', '招待したグループや本人転送のメッセージをWebhookで24時間全文取得（PC不要・無料）。', 1],
    ['conn-line-win', 'line', '個人LINE (Windows常駐)', 'windows_os_notification', 'PC版LINEのWindows通知プレビューを取得。本文表示ONのトークが対象。PC停止中の履歴回収は不可。', 1],
    ['conn-gmail-main', 'gmail', 'Gmail (メインアカウント)', 'gmail_api', 'Gmail読み取り専用OAuth（gmail.readonly）で差分同期。PC停止中もCloudflareから継続同期。', 1],
    ['conn-slack-win', 'slack', 'Slack (Windows通知 / Events API)', 'windows_os_notification', 'Windows通知プレビュー、またはSlack Events API Webhookで取り込み。', 0],
    ['conn-discord-win', 'discord', 'Discord (Windows通知)', 'windows_os_notification', 'Windowsに届くDiscordのOS通知プレビューのみ取り込み。', 0],
  ];

  for (const [id, prov, label, method, scope, aiOn] of conns) {
    await env.DB.prepare(
      `INSERT INTO connectors (id, user_id, provider, account_label, ingest_method, scope_description, status, status_reason, last_sync_at, last_heartbeat_at, ai_enabled, allowed_ai_providers, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', '', ?, ?, ?, '["cloudflare","openai","gemini"]', 1, ?, ?)`
    )
      .bind(id, OWNER_ID, prov, label, method, scope, isoAgo(2), method === 'windows_os_notification' ? isoAgo(1) : null, aiOn, now.toISOString(), now.toISOString())
      .run();
  }

  const rules = [
    ['rule-1', 'sender', '田中', '田中部長'],
    ['rule-2', 'group', 'イベント実行委員会', 'イベント実行委員会'],
    ['rule-3', 'mention', '請求', '請求・支払い関連'],
  ];
  for (const [id, type, pat, lbl] of rules) {
    await env.DB.prepare(
      `INSERT INTO importance_rules (id, user_id, rule_type, pattern, label, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)`
    )
      .bind(id, OWNER_ID, type, pat, lbl, now.toISOString())
      .run();
  }
}

async function runAiForMessage(env, messageId, manualTrigger) {
  const msg = await env.DB.prepare(
    `SELECT m.*, c.ai_enabled, c.allowed_ai_providers, s.manual_important, s.rule_important
     FROM messages m JOIN connectors c ON c.id = m.connector_id JOIN message_states s ON s.message_id = m.id
     WHERE m.id = ? AND m.user_id = ?`
  )
    .bind(messageId, OWNER_ID)
    .first();
  if (!msg) return { error: 'not_found' };
  if (!msg.ai_enabled) return { skipped: true, reason: 'ai_disabled_for_connector' };

  const idempotencyKey = manualTrigger
    ? `msg:${messageId}:v${msg.content_version}:manual:${crypto.randomUUID().slice(0, 8)}`
    : `msg:${messageId}:v${msg.content_version}:auto`;

  if (!manualTrigger) {
    const exist = await env.DB.prepare('SELECT id FROM ai_jobs WHERE idempotency_key = ?').bind(idempotencyKey).first();
    if (exist) return getJobWithSteps(env, exist.id);
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(OWNER_ID).first();
  const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, project_id, created_at, updated_at)
     VALUES (?, ?, 'message', ?, ?, ?, 'running', '', ?, ?, ?)`
  )
    .bind(jobId, OWNER_ID, messageId, msg.content_version, idempotencyKey, msg.project_id || null, now, now)
    .run();

  // R04: 連絡元に明示許可されたAI事業者リストのみを渡す（cloudflareを無条件追加しない）
  const allowedProviders = safeJsonParse(msg.allowed_ai_providers, []);

  const job = await executeAiPipeline(env, {
    jobId,
    user,
    allowedProviders,
    ctx: {
      isConsult: false,
      senderName: msg.sender_name,
      conversationName: msg.conversation_name,
      text: msg.body,
      isImportantMarked: msg.manual_important === 1 || msg.rule_important === 1,
      decisions: [],
    },
    inputRef: `message:${messageId}:v${msg.content_version}`,
    forceOrganize: manualTrigger,
  });

  if (job?.summary?.triage) {
    await env.DB.prepare('UPDATE message_states SET ai_important = ?, ai_important_reason = ?, updated_at = ? WHERE message_id = ?')
      .bind(job.summary.triage.important_candidate ? 1 : 0, job.summary.triage.importance_reason || '', new Date().toISOString(), messageId)
      .run();
  }
  return job;
}

// A01/A02: 通知イベントの永続化（重複抑止付き）と、VAPID署名付き再試行ワーカーを分離
async function enqueuePushEvent(env, { eventId, kind, targetMessageId }) {
  const { results: subs } = await env.DB.prepare('SELECT id, endpoint FROM push_subscriptions WHERE user_id = ?')
    .bind(OWNER_ID)
    .all();
  const now = new Date().toISOString();
  let queued = 0;

  for (const sub of subs) {
    const eventKey = `${eventId}::${sub.endpoint}`;
    const scheduleId = `notif-${crypto.randomUUID().slice(0, 12)}`;
    // B01: 同時閲覧・Cron競合でも UNIQUE 制約例外を起こさない冪等 INSERT OR IGNORE
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO notification_schedules (id, user_id, event_key, subscription_endpoint, kind, target_message_id, scheduled_at, status, retry_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`
    )
      .bind(scheduleId, OWNER_ID, eventKey, sub.endpoint, kind, targetMessageId || null, now)
      .run();
    if (Number(res?.meta?.changes || 0) > 0) queued += 1;
  }
  return queued;
}

async function dispatchPendingPushNotifications(env) {
  const { results: jobs } = await env.DB.prepare(
    `SELECT id, event_key, subscription_endpoint, retry_count
     FROM notification_schedules
     WHERE user_id = ? AND status IN ('pending', 'retry') AND retry_count < 3
     ORDER BY scheduled_at ASC LIMIT 30`
  )
    .bind(OWNER_ID)
    .all();

  let sent = 0;
  for (const job of jobs) {
    const topic = job.event_key.split('::')[0].slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '_');
    const headers = {
      TTL: '86400',
      Urgency: 'high',
      Topic: topic || 'relaydesk',
    };

    try {
      if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
        const authHeader = await buildVapidAuthHeader({
          endpoint: job.subscription_endpoint,
          subject: env.VAPID_SUBJECT || 'mailto:owner@example.com',
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
        });
        if (authHeader) headers.Authorization = authHeader;
      }

      const res = await fetch(job.subscription_endpoint, { method: 'POST', headers });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(job.subscription_endpoint).run();
        await env.DB.prepare('UPDATE notification_schedules SET status = ?, error_code = ? WHERE id = ?')
          .bind('failed', `expired_${res.status}`, job.id)
          .run();
      } else if (res.ok || res.status === 201 || res.status === 202) {
        await env.DB.prepare('UPDATE notification_schedules SET status = ?, sent_at = ?, error_code = NULL WHERE id = ?')
          .bind('sent', new Date().toISOString(), job.id)
          .run();
        sent += 1;
      } else {
        const nextRetry = Number(job.retry_count || 0) + 1;
        const nextStatus = nextRetry >= 3 ? 'failed' : 'retry';
        await env.DB.prepare('UPDATE notification_schedules SET status = ?, retry_count = ?, error_code = ? WHERE id = ?')
          .bind(nextStatus, nextRetry, `http_${res.status}`, job.id)
          .run();
      }
    } catch (e) {
      const nextRetry = Number(job.retry_count || 0) + 1;
      const nextStatus = nextRetry >= 3 ? 'failed' : 'retry';
      await env.DB.prepare('UPDATE notification_schedules SET status = ?, retry_count = ?, error_code = ? WHERE id = ?')
        .bind(nextStatus, nextRetry, String(e.message || 'push_network_error').slice(0, 64), job.id)
        .run();
    }
  }
  return sent;
}

async function wakeDueSnoozes(env, dispatchNow = true) {
  const nowIso = new Date().toISOString();
  const { results: dueRows } = await env.DB.prepare(
    `SELECT message_id, snooze_until FROM message_states
     WHERE user_id = ? AND status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?`
  )
    .bind(OWNER_ID, nowIso)
    .all();

  for (const row of dueRows) {
    await env.DB.prepare(
      `UPDATE message_states SET status = 'action_required', snooze_until = NULL, version = version + 1, updated_at = ?
       WHERE message_id = ?`
    )
      .bind(nowIso, row.message_id)
      .run();

    // A02: 画面閲覧(GET /api/messages)で復帰した場合でも必ず通知イベントを永続化しておく（欠落防止）
    await enqueuePushEvent(env, {
      eventId: `snooze:${row.message_id}:${row.snooze_until}`,
      kind: 'snooze_wakeup',
      targetMessageId: row.message_id,
    });
  }

  if (dispatchNow) {
    await dispatchPendingPushNotifications(env);
  }
  return dueRows.length;
}

async function runMaintenance(env, { includeGmailSync = true } = {}) {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  // 1. 「あとで」期限到来の復帰＋Push配信 (R10)
  await wakeDueSnoozes(env, true);

  // 2. Windows常駐アプリの生存信号監視
  const { results: winConns } = await env.DB.prepare(
    `SELECT id, status, last_heartbeat_at FROM connectors WHERE ingest_method = 'windows_os_notification' AND enabled = 1 AND status != 'reconnect_required'`
  ).all();

  for (const c of winConns) {
    if (!c.last_heartbeat_at) continue;
    const elapsed = nowMs - new Date(c.last_heartbeat_at).getTime();
    let next = 'running';
    let reason = '';
    if (elapsed >= 300_000) {
      next = 'stopped';
      reason = 'Windows常駐アプリからの生存信号が途絶えています（PC停止中）。Gmailは継続同期します。';
    } else if (elapsed >= 120_000) {
      next = 'delayed';
      reason = 'Windows常駐アプリからの応答が遅延しています。';
    }
    if (next !== c.status) {
      await env.DB.prepare(
        `UPDATE connectors SET status = ?, status_reason = ?, gap_start_at = CASE WHEN ? = 'stopped' AND gap_start_at IS NULL THEN last_heartbeat_at ELSE gap_start_at END, updated_at = ? WHERE id = ?`
      )
        .bind(next, reason, next, nowIso, c.id)
        .run();
    }
  }

  // 3. 接続済みGmailの定期差分同期（Cron実行時のみ）
  if (includeGmailSync) {
    const { results: gmailConns } = await env.DB.prepare(
      `SELECT id FROM connectors WHERE provider = 'gmail' AND enabled = 1 AND encrypted_credentials IS NOT NULL`
    ).all();
    for (const gc of gmailConns) {
      await syncGmailInWorker(env, gc.id, { evaluateRules, runAiForMessage });
    }
  }
}

function checkAuth(request, env, isAgent = false) {
  if (env.REQUIRE_AUTH !== 'true') return true;
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const expected = isAgent ? env.WINDOWS_AGENT_TOKEN : env.DEMO_API_TOKEN;
  return Boolean(expected && token === expected);
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runMaintenance(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });

    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname === '/api/health') {
      return json({ ok: true, runtime: 'cloudflare-workers', time: new Date().toISOString() });
    }

    await ensureSeeded(env);

    // 公開Webhook・OAuthコールバック（それぞれの署名検証／認可コードで保護）
    if (url.pathname === '/api/webhooks/line' && request.method === 'POST') {
      const rawBody = await request.text();
      const res = await handleLineWebhook(env, rawBody, request.headers.get('X-Line-Signature'), {
        evaluateRules,
        runAiForMessage,
      });
      return json(res.body, res.status);
    }

    if (url.pathname === '/api/webhooks/slack' && request.method === 'POST') {
      const rawBody = await request.text();
      const res = await handleSlackWebhook(env, rawBody, request.headers, {
        evaluateRules,
        runAiForMessage,
      });
      return json(res.body, res.status);
    }

    if (url.pathname === '/api/connectors/gmail/oauth/callback' && request.method === 'GET') {
      try {
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state') || '';
        if (!code) return new Response('Missing code', { status: 400 });
        const cb = await handleGmailOAuthCallback(env, url.origin, code, state);
        await syncGmailInWorker(env, cb.connectorId, { evaluateRules, runAiForMessage });
        return new Response(
          '<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:32px"><h2>Gmail連携が完了しました</h2><p>このタブを閉じて RelayDesk へ戻ってください。</p></body>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      } catch (e) {
        return new Response(`Gmail OAuth Error: ${e.message}`, { status: 400 });
      }
    }

    // R11 / A11: 短期ワンタイムペアリングコードの1クエリ原子的消費（同時交換でも1件のみ成功）
    if (url.pathname === '/api/auth/exchange-pairing' && request.method === 'POST') {
      const b = await request.json();
      const code = String(b.code || '').trim();
      if (!code) return json({ error: 'missing_code' }, 400);
      const row = await env.DB.prepare('DELETE FROM pairing_codes WHERE code = ? AND expires_at >= ? RETURNING *')
        .bind(code, Date.now())
        .first();
      if (!row) {
        return json({ error: 'invalid_or_expired_code' }, 401);
      }
      return json({ token: env.DEMO_API_TOKEN || '' });
    }

    // Windows常駐アプリからのエンドポイント
    if (url.pathname.startsWith('/api/ingest/windows/')) {
      if (!checkAuth(request, env, true)) return json({ error: 'invalid_agent_token' }, 401);
      const body = await request.json();
      const now = new Date().toISOString();

      if (url.pathname === '/api/ingest/windows/heartbeat') {
        const active = body.activeProviders || ['line', 'slack', 'discord'];
        const { results: conns } = await env.DB.prepare(
          `SELECT id, provider, status, gap_start_at FROM connectors WHERE user_id = ? AND ingest_method = 'windows_os_notification' AND enabled = 1`
        )
          .bind(OWNER_ID)
          .all();
        for (const c of conns) {
          if (!active.includes(c.provider)) continue;
          const wasStopped = c.status === 'stopped' ? 1 : 0;
          await env.DB.prepare(
            `UPDATE connectors SET status = 'running', status_reason = '', last_heartbeat_at = ?, gap_end_at = CASE WHEN ? = 1 AND gap_start_at IS NOT NULL THEN ? ELSE gap_end_at END, updated_at = ? WHERE id = ?`
          )
            .bind(now, wasStopped, now, now, c.id)
            .run();
        }
        return json({ ok: true, recordedAt: now });
      }

      if (url.pathname === '/api/ingest/windows/notifications') {
        const map = { line: 'conn-line-win', slack: 'conn-slack-win', discord: 'conn-discord-win' };
        const hints = {
          line: 'LINEアプリを開いて対象トークから返信してください',
          slack: 'Slackアプリで対象チャンネル／DMを開いて返信してください',
          discord: 'Discordアプリで対象チャンネルを開いて返信してください',
        };
        const results = [];
        for (const ev of body.events || []) {
          const prov = (ev.provider || 'line').toLowerCase();
          const cid = ev.connectorId || map[prov];
          const conn = await env.DB.prepare('SELECT * FROM connectors WHERE id = ?').bind(cid).first();
          if (!conn || !conn.enabled) continue;

          const tsSec = Math.floor(new Date(ev.occurredAt || now).getTime() / 1000);
          const fp = (await sha256Hex(`${ev.senderName || ''}\0${ev.conversationName || ''}\0${ev.body || ''}`)).slice(0, 16);
          const dedupKey = `os:${OWNER_ID}:${cid}:${body.deviceId || 'win'}:${ev.appId || prov}:${ev.notificationId || 'none'}:${tsSec}:${fp}`;

          const dup = await env.DB.prepare('SELECT id FROM messages WHERE dedup_key = ?').bind(dedupKey).first();
          if (dup) {
            results.push({ action: 'duplicate', messageId: dup.id });
            continue;
          }

          const msgId = `msg-${crypto.randomUUID().slice(0, 12)}`;
          const rule = await evaluateRules(env, ev);
          await env.DB.prepare(
            `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, source_link_hint, occurred_at, ingested_at, content_version)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'notification_preview', ?, ?, ?, 1)`
          )
            .bind(msgId, OWNER_ID, cid, dedupKey, ev.senderName || '不明', ev.conversationName || prov.toUpperCase(), ev.body || '（本文非表示）', hints[prov] || '', ev.occurredAt || now, now)
            .run();

          await env.DB.prepare(
            `INSERT INTO message_states (message_id, user_id, status, rule_important, rule_reason, version, updated_at)
             VALUES (?, ?, 'inbox', ?, ?, 1, ?)`
          )
            .bind(msgId, OWNER_ID, rule.isImportant ? 1 : 0, rule.reason, now)
            .run();

          await env.DB.prepare(`UPDATE connectors SET last_sync_at = ?, last_heartbeat_at = ?, status = 'running', status_reason = '', updated_at = ? WHERE id = ?`)
            .bind(now, now, now, cid)
            .run();

          if (conn.ai_enabled) {
            await runAiForMessage(env, msgId, false);
          }
          results.push({ action: 'inserted', messageId: msgId });
        }
        return json({ results });
      }
    }

    // ユーザー向けAPI認証
    if (!checkAuth(request, env, false)) return json({ error: 'unauthorized' }, 401);

    // /api/me
    if (url.pathname === '/api/me' && request.method === 'GET') {
      const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(OWNER_ID).first();
      return json({
        user,
        liveProviders: {
          openai: Boolean(env.OPENAI_API_KEY),
          gemini: Boolean(env.GEMINI_API_KEY),
          claude: Boolean(env.ANTHROPIC_API_KEY),
          cloudflare: Boolean(env.AI),
        },
        vapidPublicKey: env.VAPID_PUBLIC_KEY || '',
      });
    }

    if (url.pathname === '/api/me' && request.method === 'PATCH') {
      const b = await request.json();
      const cur = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(OWNER_ID).first();
      await env.DB.prepare(
        `UPDATE users SET timezone = ?, ai_third_party_consent = ?, job_budget_usd = ?, monthly_budget_usd = ? WHERE id = ?`
      )
        .bind(
          b.timezone ?? cur.timezone,
          b.ai_third_party_consent !== undefined ? (b.ai_third_party_consent ? 1 : 0) : cur.ai_third_party_consent,
          b.job_budget_usd ?? cur.job_budget_usd,
          b.monthly_budget_usd ?? cur.monthly_budget_usd,
          OWNER_ID
        )
        .run();
      return json({ user: await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(OWNER_ID).first() });
    }

    // R11: 短期ワンタイムペアリングコード発行（5分間有効・1回限り）
    if (url.pathname === '/api/auth/pairing-code' && request.method === 'POST') {
      const bytes = new Uint8Array(18);
      crypto.getRandomValues(bytes);
      const code = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      const expiresAt = Date.now() + 5 * 60_000;
      await env.DB.prepare('DELETE FROM pairing_codes WHERE expires_at < ?').bind(Date.now()).run();
      await env.DB.prepare('INSERT INTO pairing_codes (code, user_id, expires_at) VALUES (?, ?, ?)')
        .bind(code, OWNER_ID, expiresAt)
        .run();
      return json({ code, expiresAt });
    }

    // /api/messages (R07: WHERE条件をLIMITより前に適用 + ページ送り / UI#6: 閲覧時にGmail同期を走らせない)
    if (url.pathname === '/api/messages' && request.method === 'GET') {
      await wakeDueSnoozes(env, false);
      const tab = url.searchParams.get('tab') || 'all';
      const connectorId = url.searchParams.get('connectorId') || '';
      const projectId = url.searchParams.get('projectId') || '';
      const q = (url.searchParams.get('q') || '').trim();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));

      const baseWhere = ['m.user_id = ?'];
      const baseBinds = [OWNER_ID];

      if (connectorId) {
        baseWhere.push('m.connector_id = ?');
        baseBinds.push(connectorId);
      }
      if (projectId) {
        baseWhere.push('m.project_id = ?');
        baseBinds.push(projectId);
      }
      if (q) {
        const like = `%${q.toLowerCase()}%`;
        baseWhere.push('(LOWER(m.sender_name) LIKE ? OR LOWER(m.conversation_name) LIKE ? OR LOWER(m.body) LIKE ?)');
        baseBinds.push(like, like, like);
      }

      const where = [...baseWhere];
      const binds = [...baseBinds];
      if (tab === 'important') {
        where.push('(s.manual_important = 1 OR (s.manual_important IS NULL AND (s.rule_important = 1 OR s.ai_important = 1))) AND s.status != \'done\'');
      } else if (tab === 'action_required') {
        where.push(`s.status = 'action_required'`);
      } else if (tab === 'snoozed') {
        where.push(`s.status = 'snoozed'`);
      } else if (tab === 'done') {
        where.push(`s.status = 'done'`);
      }

      const baseWhereSql = baseWhere.join(' AND ');
      const whereSql = where.join(' AND ');
      const [countRow, summaryRow] = await Promise.all([
        env.DB.prepare(
          `SELECT COUNT(*) as total FROM messages m JOIN message_states s ON s.message_id = m.id WHERE ${whereSql}`
        )
          .bind(...binds)
          .first(),
        env.DB.prepare(
          `SELECT
             COUNT(*) as all_count,
             SUM(CASE WHEN (s.manual_important = 1 OR (s.manual_important IS NULL AND (s.rule_important = 1 OR s.ai_important = 1))) AND s.status != 'done' THEN 1 ELSE 0 END) as important_count,
             SUM(CASE WHEN s.status = 'action_required' THEN 1 ELSE 0 END) as action_required_count,
             SUM(CASE WHEN s.status = 'snoozed' THEN 1 ELSE 0 END) as snoozed_count,
             SUM(CASE WHEN s.status = 'done' THEN 1 ELSE 0 END) as done_count
           FROM messages m JOIN message_states s ON s.message_id = m.id WHERE ${baseWhereSql}`
        )
          .bind(...baseBinds)
          .first(),
      ]);

      const { results: rows } = await env.DB.prepare(
        `SELECT m.*, c.provider, c.account_label, c.ai_enabled, c.status as connector_status,
                s.status as user_status, s.snooze_until, s.manual_important,
                s.rule_important, s.rule_reason, s.ai_important, s.ai_important_reason, s.version as state_version
         FROM messages m JOIN connectors c ON c.id = m.connector_id JOIN message_states s ON s.message_id = m.id
         WHERE ${whereSql}
         ORDER BY
           CASE WHEN (s.manual_important = 1 OR (s.manual_important IS NULL AND (s.rule_important = 1 OR s.ai_important = 1))) AND s.status != 'done' THEN 0 ELSE 1 END,
           m.occurred_at DESC
         LIMIT ? OFFSET ?`
      )
        .bind(...binds, limit, offset)
        .all();

      const list = [];
      for (const r of rows) {
        const imp = resolveImportance(r);
        const latestJob = await env.DB.prepare(
          `SELECT id, status, status_reason, summary_json, total_api_calls, estimated_cost_usd, actual_cost_usd, cost_mode, updated_at
           FROM ai_jobs WHERE target_type = 'message' AND target_id = ? ORDER BY created_at DESC LIMIT 1`
        )
          .bind(r.id)
          .first();

        list.push({
          ...r,
          effective_important: imp.important,
          importance_source: imp.source,
          importance_reason: imp.reason,
          latest_ai_job: latestJob ? { ...latestJob, summary: safeJsonParse(latestJob.summary_json, null) } : null,
        });
      }

      return json({
        messages: list,
        total_count: Number(countRow?.total || 0),
        counts: {
          all: Number(summaryRow?.all_count || 0),
          important: Number(summaryRow?.important_count || 0),
          action_required: Number(summaryRow?.action_required_count || 0),
          snoozed: Number(summaryRow?.snoozed_count || 0),
          done: Number(summaryRow?.done_count || 0),
        },
        limit,
        offset,
      });
    }

    // /api/messages/:id
    const msgDetailMatch = url.pathname.match(/^\/api\/messages\/([^/]+)$/);
    if (msgDetailMatch && request.method === 'GET') {
      const id = decodeURIComponent(msgDetailMatch[1]);
      const r = await env.DB.prepare(
        `SELECT m.*, c.provider, c.account_label, c.ai_enabled, c.status as connector_status,
                s.status as user_status, s.snooze_until, s.manual_important,
                s.rule_important, s.rule_reason, s.ai_important, s.ai_important_reason, s.version as state_version
         FROM messages m JOIN connectors c ON c.id = m.connector_id JOIN message_states s ON s.message_id = m.id
         WHERE m.id = ? AND m.user_id = ?`
      )
        .bind(id, OWNER_ID)
        .first();
      if (!r) return json({ error: 'not_found' }, 404);
      const imp = resolveImportance(r);
      const { results: jobRows } = await env.DB.prepare(
        `SELECT id FROM ai_jobs WHERE target_type = 'message' AND target_id = ? ORDER BY created_at DESC LIMIT 3`
      )
        .bind(id)
        .all();
      const jobs = [];
      for (const jr of jobRows) jobs.push(await getJobWithSteps(env, jr.id));
      return json({
        message: { ...r, effective_important: imp.important, importance_source: imp.source, importance_reason: imp.reason, ai_jobs: jobs },
      });
    }

    // /api/messages/:id/state
    const msgStateMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/state$/);
    if (msgStateMatch && request.method === 'PATCH') {
      const id = decodeURIComponent(msgStateMatch[1]);
      const b = await request.json();
      const cur = await env.DB.prepare('SELECT * FROM message_states WHERE message_id = ? AND user_id = ?').bind(id, OWNER_ID).first();
      if (!cur) return json({ error: 'not_found' }, 404);
      const nextStatus = b.status ?? cur.status;
      const nextSnooze = nextStatus === 'snoozed' ? (b.snooze_until ?? cur.snooze_until) : null;
      const nextManual = b.manual_important !== undefined ? b.manual_important : cur.manual_important;
      await env.DB.prepare(
        `UPDATE message_states SET status = ?, snooze_until = ?, manual_important = ?, version = version + 1, updated_at = ? WHERE message_id = ?`
      )
        .bind(nextStatus, nextSnooze, nextManual, new Date().toISOString(), id)
        .run();
      return json({ state: await env.DB.prepare('SELECT * FROM message_states WHERE message_id = ?').bind(id).first() });
    }

    // /api/messages/:id/ai
    const msgAiMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/ai$/);
    if (msgAiMatch && request.method === 'POST') {
      const id = decodeURIComponent(msgAiMatch[1]);
      return json({ result: await runAiForMessage(env, id, true) });
    }

    // /api/messages/:id/assign-project
    const msgAssignMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/assign-project$/);
    if (msgAssignMatch && request.method === 'POST') {
      const id = decodeURIComponent(msgAssignMatch[1]);
      const b = await request.json();
      const projectId = b.project_id || null;
      await env.DB.prepare('UPDATE messages SET project_id = ? WHERE id = ? AND user_id = ?')
        .bind(projectId, id, OWNER_ID)
        .run();
      await env.DB.prepare(`UPDATE ai_jobs SET project_id = ? WHERE target_type = 'message' AND target_id = ? AND user_id = ?`)
        .bind(projectId, id, OWNER_ID)
        .run();
      return json({ ok: true, message_id: id, project_id: projectId });
    }

    // /api/messages/:id/create-task
    const msgCreateTaskMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/create-task$/);
    if (msgCreateTaskMatch && request.method === 'POST') {
      const id = decodeURIComponent(msgCreateTaskMatch[1]);
      const msg = await env.DB.prepare('SELECT id, project_id, conversation_name FROM messages WHERE id = ? AND user_id = ?')
        .bind(id, OWNER_ID)
        .first();
      if (!msg) return json({ error: 'not_found' }, 404);
      const b = await request.json();
      const title = String(b.title || msg.conversation_name || '新規タスク').trim();
      if (!title) return json({ error: 'title_required' }, 400);
      const taskId = `task-${crypto.randomUUID().slice(0, 10)}`;
      const nowMs = Date.now();
      const projectId = b.project_id !== undefined ? (b.project_id || null) : (msg.project_id || null);
      const dueAt = b.due_at ? Number(b.due_at) : null;
      await env.DB.prepare(
        `INSERT INTO tasks (id, user_id, project_id, title, detail, assignee_type, assignee_label, due_at, status, approval_status, source_message_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'todo', 'approved', ?, 'user', ?, ?)`
      )
        .bind(
          taskId,
          OWNER_ID,
          projectId,
          title,
          String(b.detail || ''),
          b.assignee_type === 'ai' ? 'ai' : 'human',
          String(b.assignee_label || '自分'),
          dueAt,
          msg.id,
          nowMs,
          nowMs
        )
        .run();
      return json({ task: await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first() }, 201);
    }

    // ============================================================
    // Projects & Tasks API
    // ============================================================
    if (url.pathname === '/api/projects' && request.method === 'GET') {
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      const { results: projs } = await env.DB.prepare(
        includeArchived
          ? 'SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC'
          : `SELECT * FROM projects WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC`
      )
        .bind(OWNER_ID)
        .all();

      const enriched = [];
      for (const p of projs) {
        const taskStats = await env.DB.prepare(
          `SELECT
             SUM(CASE WHEN status != 'done' AND approval_status = 'approved' THEN 1 ELSE 0 END) as open_tasks,
             SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) as pending_tasks
           FROM tasks WHERE user_id = ? AND project_id = ?`
        )
          .bind(OWNER_ID, p.id)
          .first();
        const msgStats = await env.DB.prepare(
          `SELECT
             COUNT(*) as total_messages,
             SUM(CASE WHEN s.status IN ('inbox', 'action_required') THEN 1 ELSE 0 END) as unread_messages
           FROM messages m JOIN message_states s ON s.message_id = m.id
           WHERE m.user_id = ? AND m.project_id = ?`
        )
          .bind(OWNER_ID, p.id)
          .first();
        const lastJob = await env.DB.prepare(
          `SELECT updated_at FROM ai_jobs WHERE user_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 1`
        )
          .bind(OWNER_ID, p.id)
          .first();

        enriched.push({
          ...p,
          open_task_count: Number(taskStats?.open_tasks || 0),
          pending_task_count: Number(taskStats?.pending_tasks || 0),
          message_count: Number(msgStats?.total_messages || 0),
          unread_message_count: Number(msgStats?.unread_messages || 0),
          last_ai_run_at: lastJob?.updated_at || null,
        });
      }
      return json({ projects: enriched });
    }

    if (url.pathname === '/api/projects' && request.method === 'POST') {
      const b = await request.json();
      const name = String(b.name || '').trim();
      if (!name) return json({ error: 'name_required' }, 400);
      const id = `proj-${crypto.randomUUID().slice(0, 10)}`;
      const nowMs = Date.now();
      await env.DB.prepare(
        `INSERT INTO projects (id, user_id, name, description, color, icon, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      )
        .bind(id, OWNER_ID, name, String(b.description || ''), String(b.color || '#4f46e5'), String(b.icon || 'folder'), nowMs, nowMs)
        .run();
      return json({ project: await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first() }, 201);
    }

    const projAgentRunsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/agent-runs$/);
    if (projAgentRunsMatch && request.method === 'GET') {
      const id = decodeURIComponent(projAgentRunsMatch[1]);
      const { results: jobRows } = await env.DB.prepare(
        `SELECT id FROM ai_jobs WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 30`
      )
        .bind(OWNER_ID, id)
        .all();
      const runs = [];
      for (const jr of jobRows) {
        const full = await getJobWithSteps(env, jr.id);
        if (full) runs.push(full);
      }
      return json({ runs });
    }

    const projMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projMatch && request.method === 'PATCH') {
      const id = decodeURIComponent(projMatch[1]);
      const cur = await env.DB.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).first();
      if (!cur) return json({ error: 'not_found' }, 404);
      const b = await request.json();
      await env.DB.prepare(
        `UPDATE projects SET name = ?, description = ?, color = ?, icon = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?`
      )
        .bind(
          b.name !== undefined ? String(b.name).trim() || cur.name : cur.name,
          b.description !== undefined ? String(b.description) : cur.description,
          b.color ?? cur.color,
          b.icon ?? cur.icon,
          b.status === 'archived' || b.status === 'active' ? b.status : cur.status,
          Date.now(),
          id,
          OWNER_ID
        )
        .run();
      return json({ project: await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first() });
    }

    if (projMatch && request.method === 'DELETE') {
      const id = decodeURIComponent(projMatch[1]);
      await env.DB.prepare('UPDATE messages SET project_id = NULL WHERE project_id = ? AND user_id = ?').bind(id, OWNER_ID).run();
      await env.DB.prepare('UPDATE tasks SET project_id = NULL WHERE project_id = ? AND user_id = ?').bind(id, OWNER_ID).run();
      await env.DB.prepare('DELETE FROM projects WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).run();
      return json({ ok: true });
    }

    if (url.pathname === '/api/tasks' && request.method === 'GET') {
      const projectId = url.searchParams.get('project_id');
      const status = url.searchParams.get('status');
      let sql = 'SELECT * FROM tasks WHERE user_id = ?';
      const binds = [OWNER_ID];
      if (projectId === '__unassigned__') {
        sql += ' AND project_id IS NULL';
      } else if (projectId) {
        sql += ' AND project_id = ?';
        binds.push(projectId);
      }
      if (status) {
        sql += ' AND status = ?';
        binds.push(status);
      }
      sql += ` ORDER BY CASE WHEN approval_status = 'pending' THEN 0 ELSE 1 END, COALESCE(due_at, 9999999999999) ASC, created_at DESC`;
      const { results } = await env.DB.prepare(sql).bind(...binds).all();
      return json({ tasks: results });
    }

    if (url.pathname === '/api/tasks' && request.method === 'POST') {
      const b = await request.json();
      const title = String(b.title || '').trim();
      if (!title) return json({ error: 'title_required' }, 400);
      const id = `task-${crypto.randomUUID().slice(0, 10)}`;
      const nowMs = Date.now();
      await env.DB.prepare(
        `INSERT INTO tasks (id, user_id, project_id, title, detail, assignee_type, assignee_label, due_at, status, approval_status, source_message_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          OWNER_ID,
          b.project_id || null,
          title,
          String(b.detail || ''),
          b.assignee_type === 'ai' ? 'ai' : 'human',
          String(b.assignee_label || '自分'),
          b.due_at ? Number(b.due_at) : null,
          ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo',
          ['approved', 'pending', 'rejected'].includes(b.approval_status) ? b.approval_status : 'approved',
          b.source_message_id || null,
          b.created_by === 'ai' ? 'ai' : 'user',
          nowMs,
          nowMs
        )
        .run();
      return json({ task: await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first() }, 201);
    }

    const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && request.method === 'PATCH') {
      const id = decodeURIComponent(taskMatch[1]);
      const cur = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).first();
      if (!cur) return json({ error: 'not_found' }, 404);
      const b = await request.json();
      await env.DB.prepare(
        `UPDATE tasks
         SET project_id = ?, title = ?, detail = ?, assignee_type = ?, assignee_label = ?, due_at = ?, status = ?, approval_status = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`
      )
        .bind(
          b.project_id !== undefined ? (b.project_id || null) : cur.project_id,
          b.title !== undefined ? String(b.title).trim() || cur.title : cur.title,
          b.detail !== undefined ? String(b.detail) : cur.detail,
          b.assignee_type === 'ai' || b.assignee_type === 'human' ? b.assignee_type : cur.assignee_type,
          b.assignee_label !== undefined ? String(b.assignee_label) : cur.assignee_label,
          b.due_at !== undefined ? (b.due_at ? Number(b.due_at) : null) : cur.due_at,
          ['todo', 'doing', 'done'].includes(b.status) ? b.status : cur.status,
          ['approved', 'pending', 'rejected'].includes(b.approval_status) ? b.approval_status : cur.approval_status,
          Date.now(),
          id,
          OWNER_ID
        )
        .run();
      return json({ task: await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first() });
    }

    if (taskMatch && request.method === 'DELETE') {
      const id = decodeURIComponent(taskMatch[1]);
      await env.DB.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).run();
      return json({ ok: true });
    }

    // /api/connectors (UI#7: encrypted_credentials/refresh_tokenを絶対に返さない / UI#6: 閲覧時にGmail同期を走らせない)
    const CONNECTOR_SAFE_COLS = `id, user_id, provider, account_label, ingest_method, scope_description, status, status_reason, cursor, last_sync_at, last_heartbeat_at, gap_start_at, gap_end_at, ai_enabled, allowed_ai_providers, enabled, created_at, updated_at, CASE WHEN encrypted_credentials IS NOT NULL THEN 1 ELSE 0 END as has_credentials`;
    if (url.pathname === '/api/connectors' && request.method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT ${CONNECTOR_SAFE_COLS} FROM connectors WHERE user_id = ? ORDER BY created_at ASC`)
        .bind(OWNER_ID)
        .all();
      return json({ connectors: results.map((c) => ({ ...c, allowed_ai_providers: safeJsonParse(c.allowed_ai_providers, ['openai', 'gemini']) })) });
    }

    const connPatchMatch = url.pathname.match(/^\/api\/connectors\/([^/]+)$/);
    if (connPatchMatch && request.method === 'PATCH') {
      const id = decodeURIComponent(connPatchMatch[1]);
      const b = await request.json();
      const cur = await env.DB.prepare('SELECT * FROM connectors WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).first();
      if (!cur) return json({ error: 'not_found' }, 404);
      await env.DB.prepare(
        `UPDATE connectors SET ai_enabled = ?, allowed_ai_providers = ?, enabled = ?, status = ?, status_reason = ?, updated_at = ? WHERE id = ?`
      )
        .bind(
          b.ai_enabled !== undefined ? (b.ai_enabled ? 1 : 0) : cur.ai_enabled,
          b.allowed_ai_providers ? JSON.stringify(b.allowed_ai_providers) : cur.allowed_ai_providers,
          b.enabled !== undefined ? (b.enabled ? 1 : 0) : cur.enabled,
          b.status ?? cur.status,
          b.status_reason !== undefined ? b.status_reason : cur.status_reason,
          new Date().toISOString(),
          id
        )
        .run();
      const upd = await env.DB.prepare(`SELECT ${CONNECTOR_SAFE_COLS} FROM connectors WHERE id = ?`).bind(id).first();
      return json({ connector: { ...upd, allowed_ai_providers: safeJsonParse(upd.allowed_ai_providers, []) } });
    }

    const connDelMatch = url.pathname.match(/^\/api\/connectors\/([^/]+)\/data$/);
    if (connDelMatch && request.method === 'DELETE') {
      const id = decodeURIComponent(connDelMatch[1]);
      const r = await env.DB.prepare('DELETE FROM messages WHERE connector_id = ? AND user_id = ?').bind(id, OWNER_ID).run();
      await env.DB.prepare(`UPDATE connectors SET enabled = 0, ai_enabled = 0, status = 'stopped', status_reason = '連携解除済み' WHERE id = ?`).bind(id).run();
      return json({ deletedMessages: r.meta?.changes || 0 });
    }

    if (url.pathname === '/api/connectors/gmail/oauth/start' && request.method === 'GET') {
      if (!env.GMAIL_CLIENT_ID) {
        return json({ error: 'GMAIL_CLIENT_ID が未設定です（Cloudflare Secrets に設定してください）' }, 400);
      }
      const cid = url.searchParams.get('connectorId') || 'conn-gmail-main';
      return json({ authUrl: await buildGmailAuthUrl(env, url.origin, cid) });
    }

    const connSyncMatch = url.pathname.match(/^\/api\/connectors\/([^/]+)\/sync$/);
    if (connSyncMatch && request.method === 'POST') {
      const id = decodeURIComponent(connSyncMatch[1]);
      const result = await syncGmailInWorker(env, id, { evaluateRules, runAiForMessage });
      return json(result);
    }

    // /api/rules
    if (url.pathname === '/api/rules' && request.method === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM importance_rules WHERE user_id = ? ORDER BY created_at DESC').bind(OWNER_ID).all();
      return json({ rules: results });
    }
    if (url.pathname === '/api/rules' && request.method === 'POST') {
      const b = await request.json();
      const id = `rule-${crypto.randomUUID().slice(0, 8)}`;
      await env.DB.prepare('INSERT INTO importance_rules (id, user_id, rule_type, pattern, label, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
        .bind(id, OWNER_ID, b.rule_type, b.pattern, b.label || b.pattern, new Date().toISOString())
        .run();
      return json({ rule: await env.DB.prepare('SELECT * FROM importance_rules WHERE id = ?').bind(id).first() }, 201);
    }
    const ruleDelMatch = url.pathname.match(/^\/api\/rules\/([^/]+)$/);
    if (ruleDelMatch && request.method === 'DELETE') {
      await env.DB.prepare('DELETE FROM importance_rules WHERE id = ? AND user_id = ?').bind(decodeURIComponent(ruleDelMatch[1]), OWNER_ID).run();
      return json({ ok: true });
    }

    // /api/consult/threads
    if (url.pathname === '/api/consult/threads' && request.method === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM consult_threads WHERE user_id = ? ORDER BY updated_at DESC').bind(OWNER_ID).all();
      return json({
        threads: results.map((t) => ({
          ...t,
          referenced_message_ids: JSON.parse(t.referenced_message_ids || '[]'),
          decisions: JSON.parse(t.decisions || '[]'),
        })),
      });
    }

    if (url.pathname === '/api/consult/threads' && request.method === 'POST') {
      const b = await request.json();
      const id = `thread-${crypto.randomUUID().slice(0, 10)}`;
      const now = new Date().toISOString();
      const projectId = b.project_id || null;
      await env.DB.prepare(
        `INSERT INTO consult_threads (id, user_id, title, referenced_message_ids, decisions, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`
      )
        .bind(id, OWNER_ID, b.title || (b.initial_message || '新しい相談').slice(0, 28), JSON.stringify(b.referenced_message_ids || []), projectId, now, now)
        .run();
      let job = null;
      let createdTasks = [];
      if (b.initial_message) {
        const res = await runConsultTurn(env, id, b.initial_message);
        job = res.job;
        createdTasks = res.createdTasks;
      }
      const t = await env.DB.prepare('SELECT * FROM consult_threads WHERE id = ?').bind(id).first();
      return json({ thread: { ...t, referenced_message_ids: JSON.parse(t.referenced_message_ids), decisions: JSON.parse(t.decisions) }, job, createdTasks }, 201);
    }

    const threadMatch = url.pathname.match(/^\/api\/consult\/threads\/([^/]+)$/);
    if (threadMatch && request.method === 'GET') {
      const id = decodeURIComponent(threadMatch[1]);
      const t = await env.DB.prepare('SELECT * FROM consult_threads WHERE id = ? AND user_id = ?').bind(id, OWNER_ID).first();
      if (!t) return json({ error: 'not_found' }, 404);
      const { results: turnRows } = await env.DB.prepare('SELECT * FROM consult_turns WHERE thread_id = ? ORDER BY created_at ASC').bind(id).all();
      const turns = [];
      for (const tr of turnRows) {
        turns.push({ ...tr, ai_job: tr.ai_job_id ? await getJobWithSteps(env, tr.ai_job_id) : null });
      }
      return json({ thread: { ...t, referenced_message_ids: JSON.parse(t.referenced_message_ids), decisions: JSON.parse(t.decisions), turns } });
    }

    const turnMatch = url.pathname.match(/^\/api\/consult\/threads\/([^/]+)\/turns$/);
    if (turnMatch && request.method === 'POST') {
      const b = await request.json();
      const res = await runConsultTurn(env, decodeURIComponent(turnMatch[1]), b.content);
      return json(res, 201);
    }

    // /api/push/subscribe
    if (url.pathname === '/api/push/subscribe' && request.method === 'POST') {
      const b = await request.json();
      await env.DB.prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json, device_label, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET keys_json = excluded.keys_json, device_label = excluded.device_label`
      )
        .bind(`sub-${crypto.randomUUID().slice(0, 10)}`, OWNER_ID, b.endpoint, JSON.stringify(b.keys || {}), b.deviceLabel || 'iPhone PWA', new Date().toISOString())
        .run();
      return json({ ok: true });
    }

    return json({ error: 'not_found' }, 404);
  },
};

async function runConsultTurn(env, threadId, content) {
  const t = await env.DB.prepare('SELECT * FROM consult_threads WHERE id = ? AND user_id = ?').bind(threadId, OWNER_ID).first();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(OWNER_ID).first();
  const now = new Date().toISOString();
  const uTurnId = `turn-${crypto.randomUUID().slice(0, 10)}`;
  await env.DB.prepare('INSERT INTO consult_turns (id, thread_id, role, content, ai_job_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)')
    .bind(uTurnId, threadId, 'user', content, now)
    .run();

  // R05 / A05: 参照連絡の本文を「所有者・AI許可・事業者単位の許可」を再検査して取得し、許可事業者の共通部分へ制限
  const refIds = safeJsonParse(t.referenced_message_ids, []);
  const refTexts = [];
  let consultAllowedProviders = ['openai', 'gemini', 'claude', 'cloudflare'];
  for (const mid of refIds) {
    const m = await env.DB.prepare(
      `SELECT m.id, m.sender_name, m.conversation_name, m.body, c.ai_enabled, c.allowed_ai_providers
       FROM messages m JOIN connectors c ON c.id = m.connector_id
       WHERE m.id = ? AND m.user_id = ?`
    )
      .bind(mid, OWNER_ID)
      .first();
    if (m && m.ai_enabled === 1) {
      const connAllowed = safeJsonParse(m.allowed_ai_providers, []);
      consultAllowedProviders = consultAllowedProviders.filter((p) => connAllowed.includes(p));
      refTexts.push(`[参照連絡 id=${m.id}] ${m.conversation_name} (${m.sender_name}): ${m.body}`);
    }
  }

  // 直近の会話履歴も引き継ぐ
  const { results: prevTurns } = await env.DB.prepare(
    `SELECT role, content FROM consult_turns WHERE thread_id = ? AND id != ? ORDER BY created_at DESC LIMIT 6`
  )
    .bind(threadId, uTurnId)
    .all();
  const historyText = prevTurns
    .reverse()
    .map((pt) => `${pt.role === 'user' ? 'ユーザー' : 'AI'}: ${pt.content}`)
    .join('\n');

  const decisions = safeJsonParse(t.decisions, []);
  const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
  await env.DB.prepare(
    `INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, project_id, created_at, updated_at)
     VALUES (?, ?, 'consult', ?, 1, ?, 'running', '', ?, ?, ?)`
  )
    .bind(jobId, OWNER_ID, threadId, `consult:${threadId}:${uTurnId}`, t.project_id || null, now, now)
    .run();

  const job = await executeAiPipeline(env, {
    jobId,
    user,
    allowedProviders: consultAllowedProviders,
    ctx: { isConsult: true, text: content, refTexts, historyText, decisions, isImportantMarked: false },
    inputRef: `consult:${threadId}:${uTurnId}`,
    forceOrganize: true,
  });

  // R06 / A09: 確認モデルの結果を「一致するタスクのみ」へ適用し、無関係な別タスクの期限へ流用しない
  const createdTasks = [];
  const suggested = job?.summary?.organize?.suggested_tasks || [];
  const verify = job?.summary?.verify || null;
  const verifyFlagged = Boolean(verify && (verify.verified === false || (verify.issues && verify.issues.length > 0)));
  const correctedDeadlines = verify?.corrected_deadlines || [];
  const orgDeadlines = job?.summary?.organize?.deadlines || [];
  const nowMs = Date.now();

  const matchedCorrectionSet = new Set();
  const findMatchingCorrection = (st) => {
    for (const cd of correctedDeadlines) {
      if (cd.task_candidate_id && st.task_candidate_id && cd.task_candidate_id === st.task_candidate_id) {
        matchedCorrectionSet.add(cd);
        return cd;
      }
      if (cd.target_title && (cd.target_title === st.title || st.title.includes(cd.target_title) || cd.target_title.includes(st.title))) {
        matchedCorrectionSet.add(cd);
        return cd;
      }
      if (st.due_iso_jst && cd.original_iso && cd.original_iso === st.due_iso_jst) {
        matchedCorrectionSet.add(cd);
        return cd;
      }
    }
    if (suggested.length === 1 && correctedDeadlines.length === 1) {
      matchedCorrectionSet.add(correctedDeadlines[0]);
      return correctedDeadlines[0];
    }
    for (const cd of correctedDeadlines) {
      const matchedOrg = orgDeadlines.find((od) => od.resolved_iso === st.due_iso_jst);
      if (matchedOrg && cd.reason && cd.reason.includes(matchedOrg.raw_text)) {
        matchedCorrectionSet.add(cd);
        return cd;
      }
    }
    return null;
  };

  // 先に各タスクの対応付けを確定し、未対応の訂正候補が黙って失われないように把握する
  const taskCorrs = suggested.slice(0, 6).map((st) => ({ st, corr: findMatchingCorrection(st) }));
  const unmatchedCorrections = correctedDeadlines.filter((cd) => !matchedCorrectionSet.has(cd));
  const unmatchedNote =
    unmatchedCorrections.length > 0
      ? `【要確認・未対応の確認指摘】${unmatchedCorrections.map((u) => `${u.raw_text || u.resolved_iso} (${u.reason || '対象要確認'})`).join(' / ')}`
      : '';

  for (let i = 0; i < taskCorrs.length; i++) {
    const { st, corr } = taskCorrs[i];
    if (!st.title) continue;
    let dueAt = null;
    let detail = st.detail || '';

    if (corr) {
      const corrNote = `確認モデル訂正候補: ${corr.resolved_iso || corr.raw_text || '未確定'} (${corr.reason || '要確認'})`;
      detail = [detail, `【要確認】整理案期限: ${st.due_iso_jst || 'なし'}`, corrNote].filter(Boolean).join('\n');
      if (corr.resolved_iso && corr.needs_confirmation === false) {
        const parsedCorr = Date.parse(corr.resolved_iso);
        if (!Number.isNaN(parsedCorr)) dueAt = parsedCorr;
      } else {
        dueAt = null;
      }
    } else if (st.due_iso_jst) {
      const parsed = Date.parse(st.due_iso_jst);
      if (!Number.isNaN(parsed)) dueAt = parsed;
      if (unmatchedNote) {
        detail = [detail, unmatchedNote].filter(Boolean).join('\n');
      } else if (verifyFlagged && correctedDeadlines.length === 0) {
        detail = [detail, `【要確認】${(verify?.issues || []).join(' / ')}`].filter(Boolean).join('\n');
      }
    } else if (unmatchedNote) {
      detail = [detail, unmatchedNote].filter(Boolean).join('\n');
    }

    const taskId = `task-${crypto.randomUUID().slice(0, 10)}`;
    await env.DB.prepare(
      `INSERT INTO tasks (id, user_id, project_id, title, detail, assignee_type, assignee_label, due_at, status, approval_status, source_message_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'todo', 'pending', NULL, 'ai', ?, ?)`
    )
      .bind(
        taskId,
        OWNER_ID,
        t.project_id || null,
        st.title,
        detail,
        st.assignee_type === 'ai' ? 'ai' : 'human',
        st.assignee_label || '自分',
        dueAt,
        nowMs,
        nowMs
      )
      .run();
    createdTasks.push({ id: taskId, title: st.title, assignee_label: st.assignee_label || '自分', due_at: dueAt, needs_confirmation: verifyFlagged });
  }

  let reply =
    job?.status === 'blocked'
      ? job.status_reason || 'AI処理が保留されました。'
      : job?.summary?.organize?.summary || job?.summary?.triage?.one_line_summary || job?.status_reason || 'AI処理が完了しませんでした。';
  if (createdTasks.length > 0) {
    reply += `\n\n【承認待ちタスクを ${createdTasks.length} 件生成しました】プロジェクト（または未分類タスク）の「タスク」タブから承認または却下できます。`;
    if (verifyFlagged) {
      reply += '\n（※確認モデルにより期限・内容に要確認箇所が検出されたため、承認時に期限を確認してください）';
    }
  } else if (/タスク|担当|期限/.test(content) && job?.status === 'completed') {
    reply += '\n\n（※構造化タスクの抽出条件に一致する項目がなかったため、自動タスク化は行っていません）';
  }

  const nextDecisions = job?.summary?.organize?.decisions || decisions;
  const doneAt = new Date().toISOString();
  await env.DB.prepare('INSERT INTO consult_turns (id, thread_id, role, content, ai_job_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(`turn-${crypto.randomUUID().slice(0, 10)}`, threadId, 'assistant', reply, jobId, doneAt)
    .run();
  await env.DB.prepare('UPDATE consult_threads SET decisions = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(nextDecisions), doneAt, threadId)
    .run();
  return { job, createdTasks };
}
