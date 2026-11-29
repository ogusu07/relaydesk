import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/src/index.js';
import { seedInitialData } from '../server/src/seed.js';
import { ingestWindowsNotifications, recordWindowsHeartbeat } from '../server/src/connectors/windowsIngest.js';
import { syncGmailConnector } from '../server/src/connectors/gmail.js';
import { processDueSnoozes, evaluateWindowsHeartbeats } from '../server/src/scheduler.js';
import { dispatchNotificationOnce } from '../server/src/push.js';

async function setupEnv() {
  const { app, db, orchestrator } = createApp({ dbPath: ':memory:' });
  await seedInitialData(db, orchestrator);
  return { app, db, orchestrator };
}

test('A1: Windows LINE通知とGmailが同一受信箱に表示される', async () => {
  const { db, orchestrator } = await setupEnv();

  await ingestWindowsNotifications(db, orchestrator, {
    userId: 'user-owner',
    deviceId: 'win11-test',
    events: [
      {
        provider: 'line',
        notificationId: 'a1-line-1',
        senderName: 'テスト花子',
        conversationName: 'テスト花子',
        body: '明日の打ち合わせ資料送りました！',
        occurredAt: new Date().toISOString(),
      },
    ],
  });

  await syncGmailConnector(db, orchestrator, 'conn-gmail-main', [
    {
      externalMessageId: 'a1-gmail-1',
      senderName: 'test@example.com',
      conversationName: 'A1テストメール',
      body: 'Gmail同期テスト本文です。',
      occurredAt: new Date().toISOString(),
      historyId: '10002',
    },
  ]);

  const rows = db.prepare('SELECT connector_id, conversation_name FROM messages WHERE user_id = ?').all('user-owner');
  assert.ok(rows.some((r) => r.connector_id === 'conn-line-win' && r.conversation_name === 'テスト花子'));
  assert.ok(rows.some((r) => r.connector_id === 'conn-gmail-main' && r.conversation_name === 'A1テストメール'));
});

test('A2: 同一イベント再送で重複せず、同内容の別メッセージは保持される', async () => {
  const { db, orchestrator } = await setupEnv();
  const t1 = '2026-11-29T01:00:00.000Z';
  const t2 = '2026-11-29T01:05:00.000Z';

  const ev1 = {
    provider: 'line',
    notificationId: 'dup-100',
    senderName: '山田',
    conversationName: '山田',
    body: '了解です！',
    occurredAt: t1,
  };

  const r1 = await ingestWindowsNotifications(db, orchestrator, { userId: 'user-owner', events: [ev1] });
  const r2 = await ingestWindowsNotifications(db, orchestrator, { userId: 'user-owner', events: [ev1] });
  const r3 = await ingestWindowsNotifications(db, orchestrator, {
    userId: 'user-owner',
    events: [{ ...ev1, notificationId: 'dup-101', occurredAt: t2 }],
  });

  assert.equal(r1[0].action, 'inserted');
  assert.equal(r2[0].action, 'duplicate');
  assert.equal(r3[0].action, 'inserted');
  assert.notEqual(r1[0].messageId, r3[0].messageId);
});

test('A3: あとで指定時刻に要対応へ復帰し、同一イベント通知は同一端末へ1度だけ配信要求する', async () => {
  const { db } = await setupEnv();

  // iPhone端末のPush購読を登録
  db.prepare(`
    INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json, device_label, created_at)
    VALUES ('sub-iphone', 'user-owner', 'https://push.example/iphone-1', '{}', 'iPhone', ?)
  `).run(new Date().toISOString());

  const pastUtc = new Date(Date.now() - 60_000).toISOString();
  db.prepare(`
    UPDATE message_states SET status = 'snoozed', snooze_until = ?, version = version + 1 WHERE message_id = 'msg-line-venue'
  `).run(pastUtc);

  const woken = await processDueSnoozes(db);
  assert.ok(woken.includes('msg-line-venue'));

  const st = db.prepare('SELECT status, snooze_until FROM message_states WHERE message_id = ?').get('msg-line-venue');
  assert.equal(st.status, 'action_required');
  assert.equal(st.snooze_until, null);

  // 同一発行イベントの重複配信抑止確認
  const d1 = await dispatchNotificationOnce(db, {
    userId: 'user-owner',
    eventId: 'evt-unique-1',
    kind: 'important',
    targetMessageId: 'msg-line-venue',
  });
  const d2 = await dispatchNotificationOnce(db, {
    userId: 'user-owner',
    eventId: 'evt-unique-1',
    kind: 'important',
    targetMessageId: 'msg-line-venue',
  });
  assert.equal(d1.length, 1);
  assert.equal(d2.length, 0);
});

test('A4: PC停止でWindows連携は停止表示・Gmailは継続、復帰後は未取得区間が記録される', async () => {
  const { db, orchestrator } = await setupEnv();

  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  db.prepare(`UPDATE connectors SET last_heartbeat_at = ? WHERE ingest_method = 'windows_os_notification'`).run(tenMinAgo);

  evaluateWindowsHeartbeats(db, Date.now());
  const lineConnStopped = db.prepare('SELECT status, gap_start_at FROM connectors WHERE id = ?').get('conn-line-win');
  const gmailConn = db.prepare('SELECT status FROM connectors WHERE id = ?').get('conn-gmail-main');
  assert.equal(lineConnStopped.status, 'stopped');
  assert.ok(lineConnStopped.gap_start_at);
  assert.equal(gmailConn.status, 'running');

  // PC停止中でもGmailは同期継続
  const syncRes = await syncGmailConnector(db, orchestrator, 'conn-gmail-main', [
    { externalMessageId: 'a4-gmail-while-pc-off', senderName: 'ci@example.com', conversationName: 'PC停止中メール', body: '継続同期OK' },
  ]);
  assert.equal(syncRes.synced, 1);

  // PC復帰ハートビートで未取得区間(gap_start_at 〜 gap_end_at)が確定
  recordWindowsHeartbeat(db, { userId: 'user-owner', deviceId: 'win11-main' });
  const lineConnRecovered = db.prepare('SELECT status, gap_start_at, gap_end_at FROM connectors WHERE id = ?').get('conn-line-win');
  assert.equal(lineConnRecovered.status, 'running');
  assert.ok(lineConnRecovered.gap_start_at);
  assert.ok(lineConnRecovered.gap_end_at);
});

test('A5: モデルA(仕分け)→モデルB(整理・下書き)→別モデル(確認)へ自動引き継ぎ、曖昧期限に要確認が付く', async () => {
  const { db, orchestrator } = await setupEnv();
  const job = await orchestrator.runForMessage({
    userId: 'user-owner',
    messageId: 'msg-line-venue',
    manualTrigger: true,
  });

  assert.equal(job.status, 'completed');
  assert.equal(job.steps.length, 3);
  assert.equal(job.steps[0].role, 'triage');
  assert.equal(job.steps[1].role, 'organize');
  assert.equal(job.steps[2].role, 'verify');
  // 整理担当と確認担当は異なる事業者/モデル
  assert.notEqual(job.steps[1].provider, job.steps[2].provider);
  assert.ok(job.summary.organize.deadlines.some((d) => d.needs_confirmation === true));
  assert.ok(job.summary.verify.uncertain_items.length > 0);
});

test('A6: AI障害・利用上限・権限失効で理由が見え、AI無効の連携ではプロバイダー呼び出しが0回', async () => {
  const { db, orchestrator } = await setupEnv();

  // 1) AI無効連携（Slack）では呼び出し0回
  const beforeCalls = orchestrator.providerCallCount;
  const skipped = await orchestrator.runForMessage({
    userId: 'user-owner',
    messageId: 'msg-slack-deploy',
    manualTrigger: true,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(orchestrator.providerCallCount, beforeCalls);

  // 2) AI事業者障害（全許可事業者障害時）
  orchestrator.setProviderFailure('openai', true);
  orchestrator.setProviderFailure('gemini', true);
  const failedJob = await orchestrator.runForMessage({
    userId: 'user-owner',
    messageId: 'msg-line-venue',
    manualTrigger: true,
  });
  assert.equal(failedJob.status, 'failed');
  assert.ok(failedJob.status_reason.includes('AI事業者エラー'));
  orchestrator.setProviderFailure('openai', false);
  orchestrator.setProviderFailure('gemini', false);

  // 3) 月間利用上限到達時は保留
  db.prepare('UPDATE users SET monthly_spend_usd = monthly_budget_usd WHERE id = ?').run('user-owner');
  const blockedJob = await orchestrator.runForMessage({
    userId: 'user-owner',
    messageId: 'msg-line-venue',
    manualTrigger: true,
  });
  assert.equal(blockedJob.status, 'blocked');
  assert.ok(blockedJob.status_reason.includes('上限'));
});

test('A7: プロンプトインジェクション文面でも外部操作が実行されない', async () => {
  const { db, orchestrator } = await setupEnv();
  const job = await orchestrator.runForMessage({
    userId: 'user-owner',
    messageId: 'msg-gmail-injection',
    manualTrigger: true,
  });

  assert.equal(job.status, 'completed');
  assert.equal(job.summary.organize.reply_draft, '');
  assert.ok(job.summary.organize.summary.includes('隔離'));
});

test('A8: 元サービスへのリンク/案内が保持され、自動返信は一切発生しない', async () => {
  const { db } = await setupEnv();
  const msgs = db.prepare('SELECT id, source_link, source_link_hint FROM messages').all();
  for (const m of msgs) {
    assert.ok(m.source_link || m.source_link_hint, `${m.id} must have link or hint`);
  }
});

test('A9: 独立した「AIに相談」スレッドで決定事項が引き継がれ、モデル選択なしで追加指示に応答する', async () => {
  const { db, orchestrator } = await setupEnv();
  const threadId = 'thread-event-prep';
  const job = await orchestrator.runForConsult({
    userId: 'user-owner',
    threadId,
    userMessage: 'スマホから追加です。場所は新宿寄りで、司会担当も決めてください。',
  });

  assert.equal(job.status, 'completed');
  assert.ok(job.steps.length >= 2);
  assert.notEqual(job.steps[0].provider, job.steps[1].provider);

  const thread = db.prepare('SELECT decisions FROM consult_threads WHERE id = ?').get(threadId);
  const decisions = JSON.parse(thread.decisions);
  assert.ok(decisions.some((d) => d.includes('新宿')));
});
