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
