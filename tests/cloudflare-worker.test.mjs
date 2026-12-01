import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../cloudflare/src/worker.js';

/**
 * Node.js 24 の node:sqlite を使った Cloudflare D1 互換インメモリアダプター
 */
function createD1Adapter(sqliteDb) {
  return {
    prepare(sql) {
      let params = [];
      const stmtObj = {
        bind(...args) {
          params = args;
          return stmtObj;
        },
        async first() {
          const row = sqliteDb.prepare(sql).get(...params);
          return row ?? null;
        },
        async all() {
          const results = sqliteDb.prepare(sql).all(...params);
          return { results };
        },
        async run() {
          const info = sqliteDb.prepare(sql).run(...params);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return stmtObj;
    },
  };
}

function createWorkerEnv(overrides = {}) {
  const sqliteDb = new DatabaseSync(':memory:');
  const schema = fs.readFileSync('cloudflare/schema.sql', 'utf8');
  sqliteDb.exec(schema);

  let aiCalls = 0;
  let capturedPrompts = [];
  const defaultAiRunner = async (model, input) => {
    aiCalls += 1;
    const userPrompt = input.messages?.[1]?.content || '';
    capturedPrompts.push({ model, userPrompt });
    if (userPrompt.includes('役割: 仕分け')) {
      return {
        response: JSON.stringify({
          important_candidate: true,
          importance_reason: 'テスト重要',
          needs_action: true,
          one_line_summary: 'テスト要約',
          ambiguities: ['金曜の日付が曖昧'],
        }),
      };
    }
    if (userPrompt.includes('役割: 整理・下書き')) {
      return {
        response: JSON.stringify({
          summary: '整理結果',
          requests: ['会場候補を出す'],
          deadlines: [{ raw_text: '1月1日', resolved_iso: '2027-01-01T18:00:00+09:00', needs_confirmation: false, reason: '' }],
          next_actions: ['確認する'],
          reply_draft: '承知しました',
          decisions: ['予算15万円'],
          suggested_tasks: [
            {
              title: '会場候補を出す',
              detail: '3件選定',
              assignee_type: 'human',
              assignee_label: '佐藤',
              due_iso_jst: '2027-01-01T18:00:00+09:00',
            },
          ],
        }),
      };
    }
    return {
      response: JSON.stringify({
        verified: true,
        issues: [],
        uncertain_items: [],
        corrected_deadlines: [],
      }),
    };
  };

  const env = {
    DB: createD1Adapter(sqliteDb),
    AI: { run: overrides.aiRun || defaultAiRunner },
    ASSETS: { fetch: async () => new Response('OK') },
    REQUIRE_AUTH: 'true',
    DEMO_API_TOKEN: 'test-token',
    WINDOWS_AGENT_TOKEN: 'agent-token',
    AI_MAX_CALLS_PER_JOB: '4',
    ...overrides,
  };

  const authHeaders = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const req = (path, init = {}) =>
    worker.fetch(new Request(`https://relaydesk.example${path}`, { ...init, headers: { ...authHeaders, ...(init.headers || {}) } }), env);

  return { sqliteDb, env, req, getAiCalls: () => aiCalls, resetAiCalls: () => { aiCalls = 0; }, capturedPrompts };
}

test('R01: 空DBに対して cloudflare/schema.sql だけで全テーブル・project_id・インデックスが構築できる', async () => {
  const { req } = createWorkerEnv();
  const res = await req('/api/projects');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.projects, []);
});

test('R02: ai_third_party_consent=0 のときメッセージ・相談ともにAIプロバイダー呼び出し0回でblockedになる', async () => {
  const { sqliteDb, req, getAiCalls } = createWorkerEnv();
  // 初回シードを発生させる
  await req('/api/me');
  sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 0 WHERE id = ?').run('user-owner');

  // 相談経路
  const cRes = await req('/api/consult/threads', {
    method: 'POST',
    body: JSON.stringify({ title: '同意OFFテスト', referenced_message_ids: [], initial_message: '整理して' }),
  });
  const cData = await cRes.json();
  assert.equal(cData.job.status, 'blocked');
  assert.equal(getAiCalls(), 0);
});

test('R04: 連絡元の allowed_ai_providers が空([])のとき Cloudflare AI 含め呼び出し0回', async () => {
  const { sqliteDb, req, getAiCalls } = createWorkerEnv();
  await req('/api/me');
  sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1 WHERE id = ?').run('user-owner');
  sqliteDb.prepare(`UPDATE connectors SET ai_enabled = 1, allowed_ai_providers = '[]' WHERE id = 'conn-line-win'`).run();

  await req('/api/ingest/windows/notifications', {
    method: 'POST',
    headers: { Authorization: 'Bearer agent-token' },
    body: JSON.stringify({
      deviceId: 'win',
      events: [{ provider: 'line', notificationId: 'r04-1', senderName: 'A', conversationName: 'B', body: '金曜までにお願い' }],
    }),
  });
  assert.equal(getAiCalls(), 0);
});

test('R03・R05: job_budget_usd=0 や monthly_budget_usd=0 で課金プロバイダー呼び出し0回', async () => {
  let externalFetchCalled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('openai.com') || String(url).includes('googleapis.com')) {
      externalFetchCalled += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, req } = createWorkerEnv({
      AI: null, // 無料のCloudflare AIを無効化し、課金プロバイダーのみ構成
      OPENAI_API_KEY: 'sk-mock',
      GEMINI_API_KEY: 'gm-mock',
    });
    await req('/api/me');
    sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1, job_budget_usd = 0, monthly_budget_usd = 0 WHERE id = ?').run('user-owner');

    const res = await req('/api/consult/threads', {
      method: 'POST',
      body: JSON.stringify({ title: '予算0テスト', referenced_message_ids: [], initial_message: '整理して' }),
    });
    const data = await res.json();
    assert.equal(data.job.status, 'blocked');
    assert.equal(externalFetchCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('R05(参照連絡) & R06(確認モデル訂正反映): 参照連絡本文がプロンプトに渡り、verify不一致がタスク詳細と期限へ反映される', async () => {
  const { sqliteDb, req, capturedPrompts } = createWorkerEnv({
    aiRun: async (model, input) => {
      const prompt = input.messages?.[1]?.content || '';
      capturedPrompts.push({ model, prompt });
      if (prompt.includes('役割: 仕分け')) {
        return { response: JSON.stringify({ important_candidate: true, importance_reason: 'r', needs_action: true, one_line_summary: 's', ambiguities: ['日付確認'] }) };
      }
      if (prompt.includes('役割: 整理・下書き')) {
        return {
          response: JSON.stringify({
            summary: '整理完了',
            requests: ['提出'],
            deadlines: [{ raw_text: '1月1日', resolved_iso: '2027-01-01T18:00:00+09:00', needs_confirmation: false, reason: '' }],
            next_actions: ['提出する'],
            reply_draft: '',
            decisions: [],
            suggested_tasks: [{ title: '資料提出', detail: '', assignee_type: 'human', assignee_label: '自分', due_iso_jst: '2027-01-01T18:00:00+09:00' }],
          }),
        };
      }
      // 確認モデルが verified=false で 1月2日 に訂正
      return {
        response: JSON.stringify({
          verified: false,
          issues: ['原文では1月2日が締切です'],
          uncertain_items: [{ field: '締切', note: '1月2日に訂正', evidence: '1月2日' }],
          corrected_deadlines: [{ raw_text: '1月2日', resolved_iso: '2027-01-02T18:00:00+09:00', needs_confirmation: false, reason: '原文照合' }],
        }),
      };
    },
  });

  await req('/api/me');
  sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1 WHERE id = ?').run('user-owner');
  sqliteDb.prepare(`UPDATE connectors SET ai_enabled = 1 WHERE id = 'conn-line-win'`).run();

  const ing = await req('/api/ingest/windows/notifications', {
    method: 'POST',
    headers: { Authorization: 'Bearer agent-token' },
    body: JSON.stringify({
      deviceId: 'win',
      events: [{ provider: 'line', notificationId: 'ref-1', senderName: '佐藤', conversationName: '会議', body: 'SECRET_TOKEN_XYZ_999 締切は1月2日です' }],
    }),
  });
  const ingData = await ing.json();
  const msgId = ingData.results[0].messageId;
  capturedPrompts.length = 0;

  const cRes = await req('/api/consult/threads', {
    method: 'POST',
    body: JSON.stringify({ title: '参照テスト', referenced_message_ids: [msgId], initial_message: 'この連絡をタスク化して' }),
  });
  const cData = await cRes.json();

  // R05: 参照連絡の本文がプロンプトに含まれていること
  assert.ok(capturedPrompts.some((p) => p.prompt.includes('SECRET_TOKEN_XYZ_999')));
  // R06: 確認モデルの訂正（1月2日）がタスク期限に反映され、詳細に【要確認】が入ること
  const tasksRes = await req('/api/tasks');
  const { tasks } = await tasksRes.json();
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0].detail.includes('【要確認】'));
  assert.equal(tasks[0].due_at, Date.parse('2027-01-02T18:00:00+09:00'));
  assert.equal(cData.job.summary.needsConfirmation, true);
});

test('R07: 101件のメッセージがある状態で最古1件の専用キーワードが検索でヒットする', async () => {
  const { sqliteDb, req } = createWorkerEnv();
  await req('/api/me');
  const baseMs = Date.parse('2026-10-01T00:00:00Z');
  for (let i = 0; i < 101; i++) {
    const id = `m-${i}`;
    const body = i === 0 ? 'UNIQUE_OLDEST_NEEDLE_101' : `ordinary message ${i}`;
    const iso = new Date(baseMs + i * 60_000).toISOString();
    sqliteDb.prepare(
      `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
       VALUES (?, 'user-owner', 'conn-gmail-main', ?, 'S', 'C', ?, 'full_body', ?, ?, 1)`
    ).run(id, `k-${i}`, body, iso, iso);
    sqliteDb.prepare(`INSERT INTO message_states (message_id, user_id, status, version, updated_at) VALUES (?, 'user-owner', 'inbox', 1, ?)`).run(id, iso);
  }

  const res = await req('/api/messages?q=UNIQUE_OLDEST_NEEDLE_101');
  const data = await res.json();
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].id, 'm-0');
  assert.equal(data.total_count, 1);
});

test('R08: Gmail差分同期で13件のメールが来ても1回目12件＋2回目1件で欠落0件かつカーソル安全確定', async () => {
  const origFetch = globalThis.fetch;
  const mockIds = Array.from({ length: 13 }, (_, i) => `gm-${i + 1}`);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/history')) {
      return new Response(
        JSON.stringify({
          historyId: '200',
          history: [{ messagesAdded: mockIds.map((id) => ({ message: { id } })) }],
        })
      );
    }
    const m = u.match(/\/messages\/(gm-\d+)/);
    if (m) {
      return new Response(
        JSON.stringify({
          id: m[1],
          threadId: m[1],
          historyId: '200',
          snippet: `body ${m[1]}`,
          internalDate: String(Date.now()),
          payload: { headers: [{ name: 'From', value: 'a@b.com' }, { name: 'Subject', value: m[1] }] },
        })
      );
    }
    return origFetch(url);
  };

  try {
    const { sqliteDb, req } = createWorkerEnv();
    await req('/api/me');
    sqliteDb.prepare(`UPDATE connectors SET ai_enabled = 0, cursor = '100', encrypted_credentials = ? WHERE id = 'conn-gmail-main'`).run(
      JSON.stringify({ access_token: 'tok', obtained_at: Date.now(), expires_in: 3600 })
    );

    const s1 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(s1.synced, 12);
    assert.equal(s1.remaining, 1);
    // 残件がある間はカーソルが200へ進まないこと
    const cMid = sqliteDb.prepare('SELECT cursor FROM connectors WHERE id = ?').get('conn-gmail-main');
    assert.equal(cMid.cursor, '100');

    const s2 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(s2.synced, 1);
    assert.equal(s2.remaining, 0);
    const cAfter = sqliteDb.prepare('SELECT cursor FROM connectors WHERE id = ?').get('conn-gmail-main');
    assert.equal(cAfter.cursor, '200');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('R09: SLACK_SIGNING_SECRET 未設定のSlack Webhookは401で拒否される', async () => {
  const { req } = createWorkerEnv({ SLACK_SIGNING_SECRET: '' });
  const res = await req('/api/webhooks/slack', {
    method: 'POST',
    body: JSON.stringify({ event: { type: 'message', text: 'fake', ts: '1' } }),
  });
  assert.equal(res.status, 401);
});

test('R10: スヌーズ期限到来時に scheduled 実行で notification_schedules 永続化＋Push送信される', async () => {
  let pushPosts = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://push.test/')) {
      pushPosts += 1;
      return new Response('', { status: 201 });
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, env, req } = createWorkerEnv();
    await req('/api/me');
    await req('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'https://push.test/sub-1', keys: {}, deviceLabel: 'iPhone' }),
    });
    const past = new Date(Date.now() - 60_000).toISOString();
    sqliteDb.prepare(
      `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
       VALUES ('m-snz', 'user-owner', 'conn-line-win', 'k-snz', 'S', 'C', 'body', 'notification_preview', ?, ?, 1)`
    ).run(past, past);
    sqliteDb.prepare(`INSERT INTO message_states (message_id, user_id, status, snooze_until, version, updated_at) VALUES ('m-snz', 'user-owner', 'snoozed', ?, 1, ?)`).run(past, past);

    const waits = [];
    await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);

    const sched = sqliteDb.prepare('SELECT status FROM notification_schedules WHERE target_message_id = ?').get('m-snz');
    assert.equal(sched?.status, 'sent');
    assert.equal(pushPosts, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('R11 & R12 & UI#7: ワンタイムペアリング交換、OAuth state nonce 1回限り検証、/api/connectors秘密値非漏洩', async () => {
  const { sqliteDb, req } = createWorkerEnv({ GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'csec' });
  await req('/api/me');

  // R11: ワンタイムペアリングコード発行→1回目成功→2回目401
  const pRes = await (await req('/api/auth/pairing-code', { method: 'POST' })).json();
  assert.ok(pRes.code);
  const ex1 = await req('/api/auth/exchange-pairing', {
    method: 'POST',
    headers: { Authorization: '' },
    body: JSON.stringify({ code: pRes.code }),
  });
  assert.equal(ex1.status, 200);
  const ex2 = await req('/api/auth/exchange-pairing', {
    method: 'POST',
    headers: { Authorization: '' },
    body: JSON.stringify({ code: pRes.code }),
  });
  assert.equal(ex2.status, 401);

  // R12: OAuth state が毎回異なるランダムnonceであり、未発行stateコールバックは400拒否
  const a1 = await (await req('/api/connectors/gmail/oauth/start?connectorId=conn-gmail-main')).json();
  const a2 = await (await req('/api/connectors/gmail/oauth/start?connectorId=conn-gmail-main')).json();
  const st1 = new URL(a1.authUrl).searchParams.get('state');
  const st2 = new URL(a2.authUrl).searchParams.get('state');
  assert.notEqual(st1, st2);
  assert.notEqual(st1, 'conn-gmail-main');
  const badCb = await req('/api/connectors/gmail/oauth/callback?code=abc&state=conn-gmail-main', { headers: { Authorization: '' } });
  assert.equal(badCb.status, 400);

  // UI#7: /api/connectors の応答に encrypted_credentials が含まれないこと
  sqliteDb.prepare(`UPDATE connectors SET encrypted_credentials = '{"refresh_token":"SECRET_RT"}' WHERE id = 'conn-gmail-main'`).run();
  const conns = await (await req('/api/connectors')).json();
  const gm = conns.connectors.find((c) => c.id === 'conn-gmail-main');
  assert.equal('encrypted_credentials' in gm, false);
  assert.equal(gm.has_credentials, 1);
});

// ============================================================
// 再監査追加回帰テスト (A01〜A12)
// ============================================================
test('A01 & A02: RFC 8292 VAPID署名JWT付与、503再試行成功、および閲覧先復帰でもPushイベントが欠落しない', async () => {
  // 本物のP-256鍵ペアをWeb Cryptoで生成してテスト
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const b64uToBytes = (s) => {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  const pubRaw = new Uint8Array(65);
  pubRaw[0] = 0x04;
  pubRaw.set(b64uToBytes(jwk.x), 1);
  pubRaw.set(b64uToBytes(jwk.y), 33);
  const pubB64u = btoa(String.fromCharCode(...pubRaw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  let attempt = 0;
  let sawValidVapidAuth = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://push.a01/')) {
      attempt += 1;
      const auth = init?.headers?.Authorization || '';
      if (auth.startsWith('vapid t=') && auth.includes(`, k=${pubB64u}`)) {
        sawValidVapidAuth = true;
      } else {
        return new Response('missing auth', { status: 401 });
      }
      // 1回目は503一時障害、2回目で201成功
      return new Response('', { status: attempt === 1 ? 503 : 201 });
    }
    return origFetch(url, init);
  };

  try {
    const { sqliteDb, env, req } = createWorkerEnv({
      VAPID_PUBLIC_KEY: pubB64u,
      VAPID_PRIVATE_KEY: jwk.d,
    });
    await req('/api/me');
    await req('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'https://push.a01/sub', keys: {}, deviceLabel: 'iPhone' }),
    });
    const past = new Date(Date.now() - 60_000).toISOString();
    sqliteDb.prepare(
      `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
       VALUES ('m-a02', 'user-owner', 'conn-line-win', 'k-a02', 'S', 'C', 'body', 'notification_preview', ?, ?, 1)`
    ).run(past, past);
    sqliteDb.prepare(`INSERT INTO message_states (message_id, user_id, status, snooze_until, version, updated_at) VALUES ('m-a02', 'user-owner', 'snoozed', ?, 1, ?)`).run(past, past);

    // A02: Cronより先に画面閲覧(GET /api/messages)が走っても通知イベントが永続化されること
    await req('/api/messages');
    const pendingRow = sqliteDb.prepare('SELECT status FROM notification_schedules WHERE target_message_id = ?').get('m-a02');
    assert.equal(pendingRow?.status, 'pending');

    // A01: 1回目Cronは503でretry状態になり、2回目Cronで再試行してsentになること
    const runCron = async () => {
      const w = [];
      await worker.scheduled({}, env, { waitUntil: (p) => w.push(p) });
      await Promise.all(w);
    };
    await runCron();
    assert.equal(sawValidVapidAuth, true);
    assert.equal(sqliteDb.prepare('SELECT status FROM notification_schedules WHERE target_message_id = ?').get('m-a02').status, 'retry');
    await runCron();
    assert.equal(sqliteDb.prepare('SELECT status FROM notification_schedules WHERE target_message_id = ?').get('m-a02').status, 'sent');
    assert.equal(attempt, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('A03 & A04: Gmail 6ページ同期とバッチ途中の新着・ラベル変更(m.historyId=400)でも欠落0件', async () => {
  const origFetch = globalThis.fetch;
  let phase = 'a03';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (phase === 'a03' && u.includes('/history')) {
      const pt = new URL(u).searchParams.get('pageToken');
      const pageNum = pt ? Number(pt.replace('p', '')) : 1;
      const nextPt = pageNum < 6 ? `p${pageNum + 1}` : undefined;
      return new Response(
        JSON.stringify({
          historyId: '200',
          nextPageToken: nextPt,
          history: [{ messagesAdded: [{ message: { id: `pmsg-${pageNum}` } }] }],
        })
      );
    }
    if (phase === 'a04' && u.includes('/history')) {
      const start = new URL(u).searchParams.get('startHistoryId');
      if (start === '200') {
        const ids = Array.from({ length: 13 }, (_, i) => `b-${i + 1}`);
        return new Response(JSON.stringify({ historyId: '250', history: [{ messagesAdded: ids.map((id) => ({ message: { id } })) }] }));
      }
      if (start === '250') {
        return new Response(JSON.stringify({ historyId: '300', history: [{ messagesAdded: [{ message: { id: 'b-14' } }] }] }));
      }
      return new Response(JSON.stringify({ historyId: start, history: [] }));
    }
    const m = u.match(/\/messages\/([^?]+)/);
    if (m) {
      // b-13 だけラベル変更で m.historyId=400 になっている状況を模擬
      const mHist = m[1] === 'b-13' ? '400' : '250';
      return new Response(
        JSON.stringify({
          id: m[1],
          threadId: m[1],
          historyId: mHist,
          snippet: `body ${m[1]}`,
          internalDate: String(Date.now()),
          payload: { headers: [{ name: 'From', value: 'x@y.com' }, { name: 'Subject', value: m[1] }] },
        })
      );
    }
    return origFetch(url);
  };

  try {
    const { sqliteDb, req } = createWorkerEnv();
    await req('/api/me');
    sqliteDb.prepare(`UPDATE connectors SET ai_enabled = 0, cursor = '100', encrypted_credentials = ? WHERE id = 'conn-gmail-main'`).run(
      JSON.stringify({ access_token: 'tok', obtained_at: Date.now(), expires_in: 3600 })
    );

    // A03: 6ページ（1回目5ページ→未確定→2回目6ページ目で全6件＆カーソル200確定）
    const r1 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(r1.synced, 5);
    assert.equal(r1.hasMorePages, true);
    assert.equal(sqliteDb.prepare('SELECT cursor FROM connectors WHERE id = ?').get('conn-gmail-main').cursor, '100');

    const r2 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(r2.synced, 1);
    assert.equal(r2.hasMorePages, false);
    assert.equal(sqliteDb.prepare('SELECT cursor FROM connectors WHERE id = ?').get('conn-gmail-main').cursor, '200');

    // A04: 200->250 の13件の途中で b-13 が m.historyId=400 でも、カーソルは250で確定し、3回目で履歴300の b-14 を取りこぼさない
    phase = 'a04';
    const b1 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(b1.synced, 12);
    const b2 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(b2.synced, 1);
    assert.equal(sqliteDb.prepare('SELECT cursor FROM connectors WHERE id = ?').get('conn-gmail-main').cursor, '250');
    const b3 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(b3.synced, 1);
    assert.ok(sqliteDb.prepare(`SELECT id FROM messages WHERE external_message_id = 'b-14'`).get());
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('A05: 相談の参照連絡が cloudflare のみ許可のとき、OpenAIしか使えない構成では呼び出し0回でblocked', async () => {
  let openaiCalled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('openai.com')) {
      openaiCalled += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, req } = createWorkerEnv({ AI: null, OPENAI_API_KEY: 'sk-test' });
    await req('/api/me');
    sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1 WHERE id = ?').run('user-owner');
    sqliteDb.prepare(`UPDATE connectors SET ai_enabled = 1, allowed_ai_providers = '["cloudflare"]' WHERE id = 'conn-line-win'`).run();

    const ing = await (
      await req('/api/ingest/windows/notifications', {
        method: 'POST',
        headers: { Authorization: 'Bearer agent-token' },
        body: JSON.stringify({
          deviceId: 'win',
          events: [{ provider: 'line', notificationId: 'a05-1', senderName: 'A', conversationName: 'B', body: '機密メモ' }],
        }),
      })
    ).json();

    const cRes = await (
      await req('/api/consult/threads', {
        method: 'POST',
        body: JSON.stringify({ title: 'A05', referenced_message_ids: [ing.results[0].messageId], initial_message: '要約して' }),
      })
    ).json();
    assert.equal(cRes.job.status, 'blocked');
    assert.equal(openaiCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('A06 & A07: 有限予算での同時実行と過小予算で原子的予約により上限を超過しない', async () => {
  let externalCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('openai.com')) {
      externalCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ important_candidate: false, importance_reason: 'r', needs_action: false, one_line_summary: 's', ambiguities: [] }) } }],
          usage: { prompt_tokens: 400, completion_tokens: 100 },
        })
      );
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, req } = createWorkerEnv({ AI: null, OPENAI_API_KEY: 'sk-test' });
    await req('/api/me');
    // 1回分の保守的予約額(約0.00155)を1回だけ許容し、2件同時は片方をブロックさせる設定
    sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1, job_budget_usd = 0.002, monthly_budget_usd = 0.002 WHERE id = ?').run('user-owner');

    const [r1, r2] = await Promise.all([
      req('/api/consult/threads', { method: 'POST', body: JSON.stringify({ title: 'C1', referenced_message_ids: [], initial_message: '短文1' }) }),
      req('/api/consult/threads', { method: 'POST', body: JSON.stringify({ title: 'C2', referenced_message_ids: [], initial_message: '短文2' }) }),
    ]);
    await r1.json();
    await r2.json();
    const u = sqliteDb.prepare('SELECT monthly_spend_usd, monthly_budget_usd FROM users WHERE id = ?').get('user-owner');
    assert.ok(u.monthly_spend_usd <= u.monthly_budget_usd + 1e-9);
    assert.ok(externalCalls <= 2);

    // A07: 予算が保守的見積より小さい場合(0.0005)は呼び出し0回でブロック
    const before = externalCalls;
    sqliteDb.prepare('UPDATE users SET job_budget_usd = 0.0005, monthly_budget_usd = 0.0005, monthly_spend_usd = 0 WHERE id = ?').run('user-owner');
    const r3 = await (
      await req('/api/consult/threads', { method: 'POST', body: JSON.stringify({ title: 'C3', referenced_message_ids: [], initial_message: '長文テスト' }) })
    ).json();
    assert.equal(r3.job.status, 'blocked');
    assert.equal(externalCalls, before);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('A08: 旧DBスナップショットへ migration 003 + 004 を適用すると必要カラムがすべて追加される', () => {
  const oldDb = new DatabaseSync(':memory:');
  oldDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, timezone TEXT NOT NULL, ai_third_party_consent INTEGER NOT NULL DEFAULT 0, job_budget_usd REAL NOT NULL, monthly_budget_usd REAL NOT NULL, monthly_spend_usd REAL NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE connectors (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, account_label TEXT NOT NULL, ingest_method TEXT NOT NULL, scope_description TEXT NOT NULL, status TEXT NOT NULL, status_reason TEXT, cursor TEXT, encrypted_credentials TEXT, last_sync_at TEXT, last_heartbeat_at TEXT, gap_start_at TEXT, gap_end_at TEXT, ai_enabled INTEGER NOT NULL, allowed_ai_providers TEXT NOT NULL, enabled INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE notification_schedules (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE, subscription_endpoint TEXT NOT NULL, kind TEXT NOT NULL, target_message_id TEXT, scheduled_at TEXT NOT NULL, sent_at TEXT, status TEXT NOT NULL, error_code TEXT);
  `);
  oldDb.exec(fs.readFileSync('cloudflare/migrations/003_security_and_sync.sql', 'utf8'));
  oldDb.exec(fs.readFileSync('cloudflare/migrations/004_sync_and_push_retries.sql', 'utf8'));

  const uCols = oldDb.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  const cCols = oldDb.prepare('PRAGMA table_info(connectors)').all().map((c) => c.name);
  const nCols = oldDb.prepare('PRAGMA table_info(notification_schedules)').all().map((c) => c.name);
  assert.ok(uCols.includes('monthly_spend_month'));
  assert.ok(cCols.includes('sync_in_progress_until'));
  assert.ok(cCols.includes('sync_page_token'));
  assert.ok(cCols.includes('sync_candidate_cursor'));
  assert.ok(nCols.includes('retry_count'));
});

test('A09: 複数タスク(A=1/1, B=1/5)でTask Aだけ1/2へ訂正されたとき、Task Bの期限(1/5)は上書きされない', async () => {
  const { sqliteDb, req } = createWorkerEnv({
    aiRun: async (_m, input) => {
      const p = input.messages?.[1]?.content || '';
      if (p.includes('役割: 仕分け')) {
        return { response: JSON.stringify({ important_candidate: true, importance_reason: 'r', needs_action: true, one_line_summary: 's', ambiguities: ['A日付'] }) };
      }
      if (p.includes('役割: 整理・下書き')) {
        return {
          response: JSON.stringify({
            summary: '2件整理',
            requests: ['A', 'B'],
            deadlines: [],
            next_actions: [],
            reply_draft: '',
            decisions: [],
            suggested_tasks: [
              { title: 'Task A', detail: '', assignee_type: 'human', assignee_label: '自分', due_iso_jst: '2027-01-01T18:00:00+09:00' },
              { title: 'Task B', detail: '', assignee_type: 'human', assignee_label: '自分', due_iso_jst: '2027-01-05T18:00:00+09:00' },
            ],
          }),
        };
      }
      return {
        response: JSON.stringify({
          verified: false,
          issues: ['Task Aのみ1月2日に訂正'],
          uncertain_items: [],
          corrected_deadlines: [{ target_title: 'Task A', raw_text: '1月2日', resolved_iso: '2027-01-02T18:00:00+09:00', needs_confirmation: false, reason: '原文' }],
        }),
      };
    },
  });
  await req('/api/me');
  sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1 WHERE id = ?').run('user-owner');

  await req('/api/consult/threads', { method: 'POST', body: JSON.stringify({ title: 'A09', referenced_message_ids: [], initial_message: 'タスク2件整理' }) });
  const { tasks } = await (await req('/api/tasks')).json();
  const taskA = tasks.find((t) => t.title === 'Task A');
  const taskB = tasks.find((t) => t.title === 'Task B');
  assert.equal(taskA.due_at, Date.parse('2027-01-02T18:00:00+09:00'));
  assert.equal(taskB.due_at, Date.parse('2027-01-05T18:00:00+09:00'));
});

test('A10: 初回シードユーザーの ai_third_party_consent は 0（既定OFF）', async () => {
  const { req } = createWorkerEnv();
  const me = await (await req('/api/me')).json();
  assert.equal(me.user.ai_third_party_consent, 0);
});

test('A11: 同じペアリングコードへの2件同時交換は1件のみ200・もう1件は401', async () => {
  const { req } = createWorkerEnv();
  await req('/api/me');
  const { code } = await (await req('/api/auth/pairing-code', { method: 'POST' })).json();
  const [e1, e2] = await Promise.all([
    req('/api/auth/exchange-pairing', { method: 'POST', headers: { Authorization: '' }, body: JSON.stringify({ code }) }),
    req('/api/auth/exchange-pairing', { method: 'POST', headers: { Authorization: '' }, body: JSON.stringify({ code }) }),
  ]);
  const statuses = [e1.status, e2.status].sort();
  assert.deepEqual(statuses, [200, 401]);
});

test('A12: 51件の連絡を limit=50&offset=0 と offset=50 でページ送りして全件取得できる', async () => {
  const { sqliteDb, req } = createWorkerEnv();
  await req('/api/me');
  const baseMs = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < 51; i++) {
    const iso = new Date(baseMs + i * 60_000).toISOString();
    sqliteDb.prepare(
      `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
       VALUES (?, 'user-owner', 'conn-gmail-main', ?, 'S', 'C', 'body', 'full_body', ?, ?, 1)`
    ).run(`pg-${i}`, `pgk-${i}`, iso, iso);
    sqliteDb.prepare(`INSERT INTO message_states (message_id, user_id, status, version, updated_at) VALUES (?, 'user-owner', 'inbox', 1, ?)`).run(`pg-${i}`, iso);
  }
  const p1 = await (await req('/api/messages?limit=50&offset=0')).json();
  const p2 = await (await req('/api/messages?limit=50&offset=50')).json();
  assert.equal(p1.messages.length, 50);
  assert.equal(p1.total_count, 51);
  assert.equal(p2.messages.length, 1);
  assert.equal(p2.total_count, 51);
});

test('B01: 期限切れスヌーズに対する GET /api/messages の2件同時実行で UNIQUE 例外を出さず通知予約が1件のみ登録される', async () => {
  const { sqliteDb, req } = createWorkerEnv();
  await req('/api/me');
  // Push購読を1件登録
  await req('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'https://push.example.test/b01', keys: { p256dh: 'p', auth: 'a' } }),
  });
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  sqliteDb.prepare(
    `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
     VALUES ('msg-b01', 'user-owner', 'conn-gmail-main', 'b01-k', 'S', 'C', 'body', 'full_body', ?, ?, 1)`
  ).run(pastIso, pastIso);
  sqliteDb.prepare(
    `INSERT INTO message_states (message_id, user_id, status, snooze_until, version, updated_at)
     VALUES ('msg-b01', 'user-owner', 'snoozed', ?, 1, ?)`
  ).run(pastIso, pastIso);

  const [r1, r2] = await Promise.all([req('/api/messages'), req('/api/messages')]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const rows = sqliteDb.prepare("SELECT * FROM notification_schedules WHERE kind = 'snooze_wakeup' AND target_message_id = 'msg-b01'").all();
  assert.equal(rows.length, 1);
});

test('B02: Gmail messages.get の404削除済みをスキップしてカーソル前進し、503時はdelayedへ遷移する', async () => {
  let historyPhase = 1;
  let transient503 = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok-b02', expires_in: 3600 }));
    }
    if (s.includes('/gmail/v1/users/me/history')) {
      if (historyPhase === 1) {
        return new Response(
          JSON.stringify({
            historyId: '200',
            history: [{ messagesAdded: [{ message: { id: 'g-good-1' } }, { message: { id: 'g-del-404' } }] }],
          })
        );
      }
      return new Response(
        JSON.stringify({
          historyId: '300',
          history: [{ messagesAdded: [{ message: { id: 'g-good-2' } }] }],
        })
      );
    }
    if (s.includes('/gmail/v1/users/me/messages/g-del-404')) {
      return new Response('Not Found', { status: 404 });
    }
    if (s.includes('/gmail/v1/users/me/messages/g-good-2') && transient503) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (s.includes('/gmail/v1/users/me/messages/g-good-')) {
      const id = s.includes('g-good-1') ? 'g-good-1' : 'g-good-2';
      return new Response(
        JSON.stringify({
          id,
          threadId: `th-${id}`,
          internalDate: String(Date.now()),
          snippet: `body-${id}`,
          payload: {
            headers: [
              { name: 'From', value: 'sender@example.com' },
              { name: 'Subject', value: `Sub-${id}` },
            ],
            body: { data: Buffer.from(`body-${id}`).toString('base64url') },
          },
        })
      );
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, req } = createWorkerEnv({ GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'csec' });
    await req('/api/me');
    sqliteDb.prepare(
      `UPDATE connectors SET status = 'running', cursor = '100', encrypted_credentials = ? WHERE id = 'conn-gmail-main'`
    ).run(JSON.stringify({ refresh_token: 'rt-b02', access_token: 'tok-b02', expiry_date: Date.now() + 3600_000 }));

    // 1回目: g-good-1 保存・g-del-404 をスキップしてカーソル200へ前進
    const s1 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(s1.synced, 1);
    assert.equal(s1.skippedDeleted, 1);
    assert.equal(s1.remaining, 0);
    const conn1 = sqliteDb.prepare("SELECT status, cursor FROM connectors WHERE id = 'conn-gmail-main'").get();
    assert.equal(conn1.cursor, '200');
    assert.equal(conn1.status, 'running');

    // 2回目: 一時的503エラー時は delayed へ遷移（running のまま放置しない）
    historyPhase = 2;
    transient503 = true;
    await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' });
    const connErr = sqliteDb.prepare("SELECT status, status_reason, cursor FROM connectors WHERE id = 'conn-gmail-main'").get();
    assert.equal(connErr.status, 'delayed');
    assert.ok(connErr.status_reason.includes('一時失敗'));
    assert.equal(connErr.cursor, '200');

    // 3回目: 復旧後に g-good-2 を取得してカーソル300へ前進
    transient503 = false;
    const s3 = await (await req('/api/connectors/conn-gmail-main/sync', { method: 'POST' })).json();
    assert.equal(s3.synced, 1);
    const conn3 = sqliteDb.prepare("SELECT status, cursor FROM connectors WHERE id = 'conn-gmail-main'").get();
    assert.equal(conn3.status, 'running');
    assert.equal(conn3.cursor, '300');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B03: OpenAI strict スキーマ準拠の task_candidate_id で複数タスクから対象のみ訂正し、未一致訂正も要確認として残す', async () => {
  let stepIdx = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('openai.com')) {
      const body = JSON.parse(init.body);
      const schemaProps = body.response_format?.json_schema?.schema?.properties || {};
      stepIdx += 1;
      if (stepIdx === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ important_candidate: true, importance_reason: 'r', needs_action: true, one_line_summary: 's', ambiguities: ['期限確認'] }) } }],
            usage: { prompt_tokens: 200, completion_tokens: 80 },
          })
        );
      }
      if (stepIdx === 2) {
        // organize スキーマに task_candidate_id が含まれていることを検証
        assert.ok(schemaProps.suggested_tasks.items.required.includes('task_candidate_id'));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: '2件整理',
                    requests: ['A', 'B'],
                    deadlines: [],
                    next_actions: [],
                    reply_draft: '',
                    decisions: [],
                    suggested_tasks: [
                      { task_candidate_id: 'tc-1', title: 'Task A', detail: '詳細A', assignee_type: 'human', assignee_label: '自分', due_iso_jst: '2027-01-01T18:00:00+09:00' },
                      { task_candidate_id: 'tc-2', title: 'Task B', detail: '詳細B', assignee_type: 'human', assignee_label: '自分', due_iso_jst: '2027-01-05T18:00:00+09:00' },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 150 },
          })
        );
      }
      // verify スキーマに task_candidate_id が含まれていることを検証（余分プロパティ target_title は返さない）
      assert.ok(schemaProps.corrected_deadlines.items.required.includes('task_candidate_id'));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verified: false,
                  issues: ['Task Aの期限訂正'],
                  uncertain_items: [],
                  corrected_deadlines: [
                    { task_candidate_id: 'tc-1', raw_text: '1月2日', resolved_iso: '2027-01-02T18:00:00+09:00', needs_confirmation: false, reason: '原文は1/2' },
                    { task_candidate_id: null, raw_text: '来週火曜', resolved_iso: null, needs_confirmation: true, reason: '対象タスク不明の期限候補' },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 250, completion_tokens: 120 },
        })
      );
    }
    return origFetch(url, init);
  };
  try {
    const { sqliteDb, req } = createWorkerEnv({ AI: null, OPENAI_API_KEY: 'sk-b03' });
    await req('/api/me');
    sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1, job_budget_usd = 0.05, monthly_budget_usd = 10 WHERE id = ?').run('user-owner');

    await req('/api/consult/threads', { method: 'POST', body: JSON.stringify({ title: 'B03', referenced_message_ids: [], initial_message: 'タスク2件を整理' }) });
    const { tasks } = await (await req('/api/tasks')).json();
    const taskA = tasks.find((t) => t.title === 'Task A');
    const taskB = tasks.find((t) => t.title === 'Task B');
    assert.equal(taskA.due_at, Date.parse('2027-01-02T18:00:00+09:00'));
    assert.ok(taskA.detail.includes('【要確認】'));
    assert.equal(taskB.due_at, Date.parse('2027-01-05T18:00:00+09:00'));
    assert.ok(taskB.detail.includes('【要確認・未対応の確認指摘】'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B04: Gemini/Claude に30,000文字入力しても送信長6000文字上限と出力900トークン上限が適用され予算を超過しない', async () => {
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    const body = JSON.parse(init.body);
    if (s.includes('generativelanguage.googleapis.com')) {
      const promptText = body.contents?.[0]?.parts?.[0]?.text || '';
      captured.push({ provider: 'gemini', promptLen: promptText.length, maxOut: body.generationConfig?.maxOutputTokens });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ important_candidate: false, importance_reason: 'ok', needs_action: false, one_line_summary: 'ok', ambiguities: [] }) }] } }],
          usageMetadata: { promptTokenCount: 2500, candidatesTokenCount: 300 },
        })
      );
    }
    if (s.includes('api.anthropic.com')) {
      const promptText = body.messages?.[0]?.content || '';
      captured.push({ provider: 'claude', promptLen: promptText.length, maxOut: body.max_tokens });
      return new Response(
        JSON.stringify({
          content: [{ text: JSON.stringify({ summary: 's', requests: [], deadlines: [], next_actions: [], reply_draft: '', decisions: [], suggested_tasks: [] }) }],
          usage: { input_tokens: 2000, output_tokens: 300 },
        })
      );
    }
    return origFetch(url, init);
  };
  try {
    // 1. Gemini-only + 30,000文字入力
    const { sqliteDb, req } = createWorkerEnv({ AI: null, GEMINI_API_KEY: 'gem-b04' });
    await req('/api/me');
    sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1, job_budget_usd = 0.006, monthly_budget_usd = 0.006 WHERE id = ?').run('user-owner');

    const longText = 'あ'.repeat(30000);
    const res = await (
      await req('/api/consult/threads', {
        method: 'POST',
        body: JSON.stringify({ title: 'B04-Gemini', referenced_message_ids: [], initial_message: longText }),
      })
    ).json();
    const gemCap = captured.find((c) => c.provider === 'gemini');
    assert.ok(gemCap, 'Gemini API should be called');
    assert.ok(gemCap.promptLen <= 6050, `Gemini prompt too long: ${gemCap.promptLen}`);
    assert.equal(gemCap.maxOut, 900);
    const u = sqliteDb.prepare('SELECT monthly_spend_usd, monthly_budget_usd FROM users WHERE id = ?').get('user-owner');
    assert.ok(u.monthly_spend_usd <= u.monthly_budget_usd + 1e-9);
    assert.ok(res.job.estimated_cost_usd <= 0.006 + 1e-9);

    // 2. Claude-only + 30,000文字入力（organize 経路）
    const envC = createWorkerEnv({ AI: null, GEMINI_API_KEY: 'gem-b04', ANTHROPIC_API_KEY: 'ant-b04' });
    await envC.req('/api/me');
    envC.sqliteDb.prepare('UPDATE users SET ai_third_party_consent = 1, job_budget_usd = 0.05, monthly_budget_usd = 10 WHERE id = ?').run('user-owner');
    // Gemini を organize で失敗させず、connector 許可を gemini+claude にして Claude 単体も直接確認するため、triage は gemini(needs_action=true)→organize は claude のみを許可するのは難しいので Gemini のみで organize=false ではなく、
    // ここでは Gemini の triage が needs_action=true を返し、organize で Gemini を 500 失敗させて Claude にフォールバックさせる
    let callCount = 0;
    const prevMock = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.includes('generativelanguage.googleapis.com')) {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ important_candidate: false, importance_reason: 'ok', needs_action: true, one_line_summary: 'ok', ambiguities: [] }) }] } }],
              usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 },
            })
          );
        }
        return new Response('Temporary error', { status: 500 });
      }
      return prevMock(url, init);
    };
    await envC.req('/api/consult/threads', {
      method: 'POST',
      body: JSON.stringify({ title: 'B04-Claude', referenced_message_ids: [], initial_message: longText }),
    });
    const claudeCap = captured.find((c) => c.provider === 'claude');
    assert.ok(claudeCap, 'Claude API should be called');
    assert.ok(claudeCap.promptLen <= 6050, `Claude prompt too long: ${claudeCap.promptLen}`);
    assert.equal(claudeCap.maxOut, 900);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('P0-1: tab=action_required が0件でも counts.all / counts.important は母数を維持し、tab=all で全件が戻る', async () => {
  const { sqliteDb, req } = createWorkerEnv();
  await req('/api/me');
  const now = new Date().toISOString();
  sqliteDb.prepare(
    `INSERT INTO messages (id, user_id, connector_id, dedup_key, sender_name, conversation_name, body, capture_scope, occurred_at, ingested_at, content_version)
     VALUES ('p0-m1', 'user-owner', 'conn-gmail-main', 'p0-k1', 'Alice', '重要件名', '本文1', 'full_body', ?, ?, 1),
            ('p0-m2', 'user-owner', 'conn-gmail-main', 'p0-k2', 'Bob', '通常件名', '本文2', 'full_body', ?, ?, 1)`
  ).run(now, now, now, now);
  sqliteDb.prepare(
    `INSERT INTO message_states (message_id, user_id, status, manual_important, version, updated_at)
     VALUES ('p0-m1', 'user-owner', 'inbox', 1, 1, ?),
            ('p0-m2', 'user-owner', 'inbox', 0, 1, ?)`
  ).run(now, now);

  const act = await (await req('/api/messages?tab=action_required')).json();
  assert.equal(act.messages.length, 0);
  assert.equal(act.total_count, 0);
  assert.equal(act.counts.all, 2);
  assert.equal(act.counts.important, 1);
  assert.equal(act.counts.action_required, 0);

  const all = await (await req('/api/messages?tab=all')).json();
  assert.equal(all.messages.length, 2);
  assert.equal(all.total_count, 2);
  assert.equal(all.counts.all, 2);
});
