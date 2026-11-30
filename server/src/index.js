import 'dotenv/config';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import { openDatabase, safeLog } from './db.js';
import { authMiddleware, agentAuthMiddleware } from './auth.js';
import { resolveEffectiveImportance } from './rules.js';
import { AiOrchestrator } from './ai/orchestrator.js';
import { processDueSnoozes, evaluateWindowsHeartbeats, startBackgroundScheduler } from './scheduler.js';
import { buildGmailAuthUrl, exchangeGmailCode, syncGmailConnector } from './connectors/gmail.js';
import { recordWindowsHeartbeat, ingestWindowsNotifications } from './connectors/windowsIngest.js';
import { seedInitialData } from './seed.js';

export function createApp({ dbPath } = {}) {
  const db = openDatabase(dbPath);
  const orchestrator = new AiOrchestrator(db);
  const app = express();

  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  // ユーザー・設定・予算情報
  app.get('/api/me', authMiddleware, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId);
    res.json({
      user,
      liveProviders: {
        openai: Boolean(process.env.OPENAI_API_KEY),
        gemini: Boolean(process.env.GEMINI_API_KEY),
        claude: Boolean(process.env.ANTHROPIC_API_KEY),
      },
      vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
    });
  });

  app.patch('/api/me', authMiddleware, (req, res) => {
    const { timezone, ai_third_party_consent, job_budget_usd, monthly_budget_usd, monthly_spend_usd } = req.body;
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId);
    db.prepare(`
      UPDATE users
      SET timezone = ?, ai_third_party_consent = ?, job_budget_usd = ?, monthly_budget_usd = ?, monthly_spend_usd = ?
      WHERE id = ?
    `).run(
      timezone ?? current.timezone,
      ai_third_party_consent !== undefined ? (ai_third_party_consent ? 1 : 0) : current.ai_third_party_consent,
      job_budget_usd ?? current.job_budget_usd,
      monthly_budget_usd ?? current.monthly_budget_usd,
      monthly_spend_usd ?? current.monthly_spend_usd,
      req.userId
    );
    res.json({ user: db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId) });
  });

  // 受信箱一覧
  app.get('/api/messages', authMiddleware, async (req, res) => {
    await processDueSnoozes(db);
    evaluateWindowsHeartbeats(db);

    const { tab = 'all', connectorId, q } = req.query;
    const rows = db
      .prepare(`
        SELECT m.*, c.provider, c.account_label, c.ai_enabled, c.status as connector_status,
               s.status as user_status, s.snooze_until, s.manual_important,
               s.rule_important, s.rule_reason, s.ai_important, s.ai_important_reason, s.version as state_version
        FROM messages m
        JOIN connectors c ON c.id = m.connector_id
        JOIN message_states s ON s.message_id = m.id
        WHERE m.user_id = ?
        ORDER BY m.occurred_at DESC
      `)
      .all(req.userId);

    const enriched = rows
      .map((r) => {
        const importance = resolveEffectiveImportance(r);
        const latestJob = db
          .prepare(`
            SELECT id, status, status_reason, summary_json, total_api_calls, estimated_cost_usd, actual_cost_usd, cost_mode, updated_at
            FROM ai_jobs
            WHERE target_type = 'message' AND target_id = ?
            ORDER BY created_at DESC LIMIT 1
          `)
          .get(r.id);

        return {
          ...r,
          effective_important: importance.important,
          importance_source: importance.source,
          importance_reason: importance.reason,
          latest_ai_job: latestJob
            ? { ...latestJob, summary: latestJob.summary_json ? JSON.parse(latestJob.summary_json) : null }
            : null,
        };
      })
      .filter((item) => {
        if (connectorId && item.connector_id !== connectorId) return false;
        if (tab === 'important' && !item.effective_important) return false;
        if (tab === 'action_required' && item.user_status !== 'action_required') return false;
        if (tab === 'snoozed' && item.user_status !== 'snoozed') return false;
        if (tab === 'done' && item.user_status !== 'done') return false;
        if (q) {
          const needle = String(q).toLowerCase();
          const hay = `${item.sender_name} ${item.conversation_name} ${item.body}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        // 重要連絡を上に表示（完了以外）
        const aTop = a.effective_important && a.user_status !== 'done' ? 1 : 0;
        const bTop = b.effective_important && b.user_status !== 'done' ? 1 : 0;
        if (aTop !== bTop) return bTop - aTop;
        return new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime();
      });

    res.json({ messages: enriched });
  });

  // 連絡詳細
  app.get('/api/messages/:id', authMiddleware, (req, res) => {
    const r = db
      .prepare(`
        SELECT m.*, c.provider, c.account_label, c.ai_enabled, c.allowed_ai_providers, c.status as connector_status,
               s.status as user_status, s.snooze_until, s.manual_important,
               s.rule_important, s.rule_reason, s.ai_important, s.ai_important_reason, s.version as state_version
        FROM messages m
        JOIN connectors c ON c.id = m.connector_id
        JOIN message_states s ON s.message_id = m.id
        WHERE m.id = ? AND m.user_id = ?
      `)
      .get(req.params.id, req.userId);

    if (!r) return res.status(404).json({ error: 'not_found' });

    const importance = resolveEffectiveImportance(r);
    const jobs = db
      .prepare(`
        SELECT id FROM ai_jobs WHERE target_type = 'message' AND target_id = ? ORDER BY created_at DESC LIMIT 3
      `)
      .all(r.id)
      .map((j) => orchestrator.getJobWithSteps(j.id));

    res.json({
      message: {
        ...r,
        effective_important: importance.important,
        importance_source: importance.source,
        importance_reason: importance.reason,
        ai_jobs: jobs,
      },
    });
  });

  // 対応状況・手動重要度の更新（サーバー版番号による競合制御）
  app.patch('/api/messages/:id/state', authMiddleware, (req, res) => {
    const { status, snooze_until, manual_important, expected_version } = req.body;
    const current = db
      .prepare('SELECT * FROM message_states WHERE message_id = ? AND user_id = ?')
      .get(req.params.id, req.userId);
    if (!current) return res.status(404).json({ error: 'not_found' });

    if (expected_version !== undefined && expected_version < current.version) {
      return res.status(409).json({ error: 'stale_version', current_version: current.version });
    }

    const nextStatus = status ?? current.status;
    const nextSnooze = nextStatus === 'snoozed' ? (snooze_until ?? current.snooze_until) : null;
    const nextManualImp = manual_important !== undefined ? manual_important : current.manual_important;
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE message_states
      SET status = ?, snooze_until = ?, manual_important = ?, version = ?, updated_at = ?
      WHERE message_id = ?
    `).run(nextStatus, nextSnooze, nextManualImp, nextVersion, now, req.params.id);

    res.json({
      state: db.prepare('SELECT * FROM message_states WHERE message_id = ?').get(req.params.id),
    });
  });

  // 連絡詳細から手動で「AIで整理」を起動
  app.post('/api/messages/:id/ai', authMiddleware, async (req, res) => {
    try {
      const result = await orchestrator.runForMessage({
        userId: req.userId,
        messageId: req.params.id,
        manualTrigger: true,
      });
      res.json({ result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // 連携一覧・設定更新・削除
  app.get('/api/connectors', authMiddleware, (req, res) => {
    evaluateWindowsHeartbeats(db);
    const connectors = db
      .prepare(`
        SELECT id, provider, account_label, ingest_method, scope_description, status, status_reason,
               cursor, last_sync_at, last_heartbeat_at, gap_start_at, gap_end_at,
               ai_enabled, allowed_ai_providers, enabled, updated_at
        FROM connectors WHERE user_id = ? ORDER BY created_at ASC
      `)
      .all(req.userId)
      .map((c) => ({ ...c, allowed_ai_providers: JSON.parse(c.allowed_ai_providers || '[]') }));
    res.json({ connectors });
  });

  app.patch('/api/connectors/:id', authMiddleware, (req, res) => {
    const conn = db.prepare('SELECT * FROM connectors WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
    if (!conn) return res.status(404).json({ error: 'not_found' });

    const { ai_enabled, allowed_ai_providers, enabled, status, status_reason } = req.body;
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE connectors
      SET ai_enabled = ?, allowed_ai_providers = ?, enabled = ?, status = ?, status_reason = ?, updated_at = ?
      WHERE id = ?
    `).run(
      ai_enabled !== undefined ? (ai_enabled ? 1 : 0) : conn.ai_enabled,
      allowed_ai_providers ? JSON.stringify(allowed_ai_providers) : conn.allowed_ai_providers,
      enabled !== undefined ? (enabled ? 1 : 0) : conn.enabled,
      status ?? conn.status,
      status_reason !== undefined ? status_reason : conn.status_reason,
      now,
      conn.id
    );
    const updated = db.prepare('SELECT * FROM connectors WHERE id = ?').get(conn.id);
    res.json({ connector: { ...updated, allowed_ai_providers: JSON.parse(updated.allowed_ai_providers || '[]') } });
  });

  // 仕様 3.4: 連携解除時に取り込みデータを削除する手段
  app.delete('/api/connectors/:id/data', authMiddleware, (req, res) => {
    const conn = db.prepare('SELECT * FROM connectors WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
    if (!conn) return res.status(404).json({ error: 'not_found' });

    const del = db.prepare('DELETE FROM messages WHERE connector_id = ? AND user_id = ?').run(conn.id, req.userId);
    db.prepare(`
      UPDATE connectors SET enabled = 0, ai_enabled = 0, status = 'stopped', status_reason = '連携解除済み', updated_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), conn.id);
    safeLog('connector_data_deleted', { connectorId: conn.id, count: del.changes });
    res.json({ deletedMessages: del.changes });
  });

  // Gmail OAuth & 手動同期
  app.get('/api/connectors/gmail/oauth/start', authMiddleware, (req, res) => {
    const connectorId = String(req.query.connectorId || 'conn-gmail-main');
    res.json({ authUrl: buildGmailAuthUrl(connectorId) });
  });

  app.get('/api/connectors/gmail/oauth/callback', async (req, res) => {
    try {
      await exchangeGmailCode(db, { connectorId: String(req.query.state), code: String(req.query.code) });
      res.send('Gmail連携が完了しました。このタブを閉じてアプリへ戻ってください。');
    } catch (err) {
      res.status(400).send(`Gmail連携エラー: ${err.message}`);
    }
  });

  app.post('/api/connectors/:id/sync', authMiddleware, async (req, res) => {
    const result = await syncGmailConnector(db, orchestrator, req.params.id, req.body?.emails || null);
    res.json(result);
  });

  // Windows常駐アプリ向けエンドポイント
  app.post('/api/ingest/windows/heartbeat', agentAuthMiddleware, (req, res) => {
    const result = recordWindowsHeartbeat(db, {
      userId: req.userId,
      deviceId: req.body.deviceId || 'win11-main',
      activeProviders: req.body.activeProviders,
      timestamp: req.body.timestamp,
    });
    res.json(result);
  });

  app.post('/api/ingest/windows/notifications', agentAuthMiddleware, async (req, res) => {
    const results = await ingestWindowsNotifications(db, orchestrator, {
      userId: req.userId,
      deviceId: req.body.deviceId || 'win11-main',
      events: req.body.events || [],
    });
    res.json({ results });
  });

  // 重要ルール管理
  app.get('/api/rules', authMiddleware, (req, res) => {
    const rules = db.prepare('SELECT * FROM importance_rules WHERE user_id = ? ORDER BY created_at DESC').all(req.userId);
    res.json({ rules });
  });

  app.post('/api/rules', authMiddleware, (req, res) => {
    const { rule_type, pattern, label } = req.body;
    const id = `rule-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO importance_rules (id, user_id, rule_type, pattern, label, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `).run(id, req.userId, rule_type, pattern, label || pattern, now);
    res.status(201).json({ rule: db.prepare('SELECT * FROM importance_rules WHERE id = ?').get(id) });
  });

  app.delete('/api/rules/:id', authMiddleware, (req, res) => {
    db.prepare('DELETE FROM importance_rules WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
    res.json({ ok: true });
  });

  // AIに相談スレッド
  app.get('/api/consult/threads', authMiddleware, (req, res) => {
    const threads = db
      .prepare('SELECT * FROM consult_threads WHERE user_id = ? ORDER BY updated_at DESC')
      .all(req.userId)
      .map((t) => ({
        ...t,
        referenced_message_ids: JSON.parse(t.referenced_message_ids || '[]'),
        decisions: JSON.parse(t.decisions || '[]'),
      }));
    res.json({ threads });
  });

  app.post('/api/consult/threads', authMiddleware, async (req, res) => {
    const { title, referenced_message_ids = [], initial_message } = req.body;
    const id = `thread-${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO consult_threads (id, user_id, title, referenced_message_ids, decisions, created_at, updated_at)
      VALUES (?, ?, ?, ?, '[]', ?, ?)
    `).run(id, req.userId, title || (initial_message || '新しい相談').slice(0, 28), JSON.stringify(referenced_message_ids), now, now);

    let job = null;
    if (initial_message) {
      job = await orchestrator.runForConsult({ userId: req.userId, threadId: id, userMessage: initial_message });
    }
    const thread = db.prepare('SELECT * FROM consult_threads WHERE id = ?').get(id);
    res.status(201).json({
      thread: {
        ...thread,
        referenced_message_ids: JSON.parse(thread.referenced_message_ids || '[]'),
        decisions: JSON.parse(thread.decisions || '[]'),
      },
      job,
    });
  });

  app.get('/api/consult/threads/:id', authMiddleware, (req, res) => {
    const thread = db
      .prepare('SELECT * FROM consult_threads WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.userId);
    if (!thread) return res.status(404).json({ error: 'not_found' });

    const turns = db
      .prepare('SELECT * FROM consult_turns WHERE thread_id = ? ORDER BY created_at ASC')
      .all(thread.id)
      .map((turn) => ({
        ...turn,
        ai_job: turn.ai_job_id ? orchestrator.getJobWithSteps(turn.ai_job_id) : null,
      }));

    res.json({
      thread: {
        ...thread,
        referenced_message_ids: JSON.parse(thread.referenced_message_ids || '[]'),
        decisions: JSON.parse(thread.decisions || '[]'),
        turns,
      },
    });
  });

  app.post('/api/consult/threads/:id/turns', authMiddleware, async (req, res) => {
    try {
      const job = await orchestrator.runForConsult({
        userId: req.userId,
        threadId: req.params.id,
        userMessage: req.body.content,
      });
      res.status(201).json({ job });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Web Push 購読登録
  app.post('/api/push/subscribe', authMiddleware, (req, res) => {
    const { endpoint, keys, deviceLabel } = req.body;
    const id = `sub-${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json, device_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET keys_json = excluded.keys_json, device_label = excluded.device_label
    `).run(id, req.userId, endpoint, JSON.stringify(keys || {}), deviceLabel || 'iPhone/PWA', now);
    res.json({ ok: true });
  });

  return { app, db, orchestrator };
}

// 直接起動された場合のみサーバーをリッスン (Windows/Linux両対応)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { app, db, orchestrator } = createApp();
  await seedInitialData(db, orchestrator);
  startBackgroundScheduler(db);
  const port = Number(process.env.PORT || 8787);
  app.listen(port, '0.0.0.0', () => {
    safeLog('server_started', { status: `listening_${port}` });
  });
}
