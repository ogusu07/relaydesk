import crypto from 'node:crypto';
import { getModelRoutingTable, invokeProviderStep } from './providers.js';
import { validateStepOutput } from './schemas.js';
import { safeLog } from '../db.js';

const MAX_API_CALLS_PER_JOB = Number(process.env.AI_MAX_CALLS_PER_JOB || 4);

export class AiOrchestrator {
  constructor(db, options = {}) {
    this.db = db;
    this.simulatedFailures = options.simulatedFailures || new Set();
    this.providerCallCount = 0;
  }

  setProviderFailure(provider, failed) {
    if (failed) this.simulatedFailures.add(provider);
    else this.simulatedFailures.delete(provider);
  }

  /**
   * 連絡に対するAI処理（自動または手動「AIで整理」）
   */
  async runForMessage({ userId, messageId, manualTrigger = false }) {
    const msg = this.db
      .prepare(`
        SELECT m.*, c.ai_enabled, c.allowed_ai_providers, c.provider as connector_provider,
               s.manual_important, s.rule_important, s.status as user_status
        FROM messages m
        JOIN connectors c ON c.id = m.connector_id
        JOIN message_states s ON s.message_id = m.id
        WHERE m.id = ? AND m.user_id = ?
      `)
      .get(messageId, userId);

    if (!msg) throw new Error('message_not_found');

    // 仕様 3.4 / A6: AIを無効にした連携では、プロバイダー呼び出しが発生しない
    if (!msg.ai_enabled) {
      return {
        skipped: true,
        reason: 'ai_disabled_for_connector',
        message: 'この連携元のAI処理はオフです。連携設定から有効にしてください。',
      };
    }

    const allowedProviders = JSON.parse(msg.allowed_ai_providers || '[]');
    const idempotencyKey = manualTrigger
      ? `msg:${messageId}:v${msg.content_version}:manual:${crypto.randomUUID().slice(0, 8)}`
      : `msg:${messageId}:v${msg.content_version}:auto`;

    // 仕様 3.3: 同じ連絡の同じ版への自動処理は同一ジョブとして扱う
    if (!manualTrigger) {
      const existing = this.db.prepare('SELECT * FROM ai_jobs WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) {
        return this.getJobWithSteps(existing.id);
      }
    }

    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    // 予算上限チェック (仕様 3.3 / A6)
    if (user.monthly_spend_usd >= user.monthly_budget_usd) {
      this.db.prepare(`
        INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, created_at, updated_at)
        VALUES (?, ?, 'message', ?, ?, ?, 'blocked', '月間AI利用上限に到達したため保留しました', ?, ?)
      `).run(jobId, userId, messageId, msg.content_version, idempotencyKey, now, now);
      return this.getJobWithSteps(jobId);
    }

    this.db.prepare(`
      INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, created_at, updated_at)
      VALUES (?, ?, 'message', ?, ?, ?, 'running', '', ?, ?)
    `).run(jobId, userId, messageId, msg.content_version, idempotencyKey, now, now);

    const context = {
      isConsult: false,
      senderName: msg.sender_name,
      conversationName: msg.conversation_name,
      occurredAt: msg.occurred_at,
      text: msg.body,
      isImportantMarked: msg.manual_important === 1 || msg.rule_important === 1,
      decisions: [],
    };

    const result = await this._executePipeline({
      jobId,
      user,
      allowedProviders,
      context,
      inputRef: `message:${messageId}:v${msg.content_version}`,
      forceOrganize: manualTrigger,
    });

    // 仕様 2.2: AIは重要度や理由を提案できるが、手動指定の重要度や対応状況は絶対に変更しない
    if (result.summary?.triage) {
      this.db.prepare(`
        UPDATE message_states
        SET ai_important = ?, ai_important_reason = ?, updated_at = ?
        WHERE message_id = ?
      `).run(
        result.summary.triage.important_candidate ? 1 : 0,
        result.summary.triage.importance_reason || '',
        new Date().toISOString(),
        messageId
      );
    }

    return result;
  }

  /**
   * 仕様 3.1 / A9: 独立した「AIに相談」スレッドの実行
   */
  async runForConsult({ userId, threadId, userMessage }) {
    const thread = this.db
      .prepare('SELECT * FROM consult_threads WHERE id = ? AND user_id = ?')
      .get(threadId, userId);
    if (!thread) throw new Error('thread_not_found');

    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const now = new Date().toISOString();

    // ユーザー発言を保存
    const userTurnId = `turn-${crypto.randomUUID().slice(0, 12)}`;
    this.db.prepare(`
      INSERT INTO consult_turns (id, thread_id, role, content, ai_job_id, created_at)
      VALUES (?, ?, 'user', ?, NULL, ?)
    `).run(userTurnId, threadId, userMessage, now);

    // 参照連絡（送信許可済みのもののみ）を取得
    const refIds = JSON.parse(thread.referenced_message_ids || '[]');
    const refTexts = [];
    for (const mid of refIds) {
      const m = this.db
        .prepare(`
          SELECT m.sender_name, m.conversation_name, m.body, c.ai_enabled
          FROM messages m JOIN connectors c ON c.id = m.connector_id
          WHERE m.id = ? AND m.user_id = ?
        `)
        .get(mid, userId);
      if (m && m.ai_enabled) {
        refTexts.push(`[参照連絡] ${m.conversation_name} (${m.sender_name}): ${m.body}`);
      }
    }

    const prevTurns = this.db
      .prepare('SELECT role, content FROM consult_turns WHERE thread_id = ? ORDER BY created_at ASC LIMIT 12')
      .all(threadId);
    const decisions = JSON.parse(thread.decisions || '[]');

    const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
    const idempotencyKey = `consult:${threadId}:${userTurnId}`;

    if (user.monthly_spend_usd >= user.monthly_budget_usd) {
      this.db.prepare(`
        INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, created_at, updated_at)
        VALUES (?, ?, 'consult', ?, 1, ?, 'blocked', '月間AI利用上限に到達したため保留しました', ?, ?)
      `).run(jobId, userId, threadId, idempotencyKey, now, now);
      return this.getJobWithSteps(jobId);
    }

    this.db.prepare(`
      INSERT INTO ai_jobs (id, user_id, target_type, target_id, target_version, idempotency_key, status, status_reason, created_at, updated_at)
      VALUES (?, ?, 'consult', ?, 1, ?, 'running', '', ?, ?)
    `).run(jobId, userId, threadId, idempotencyKey, now, now);

    const allowedProviders = ['openai', 'gemini', 'claude'];
    const context = {
      isConsult: true,
      text: userMessage,
      decisions,
      historyText: prevTurns.map((t) => `${t.role}: ${t.content}`).join('\n'),
      refTexts,
      isImportantMarked: false,
    };

    const job = await this._executePipeline({
      jobId,
      user,
      allowedProviders,
      context,
      inputRef: `consult:${threadId}:${userTurnId}`,
      forceOrganize: true,
    });

    // 決定事項を引き継ぎ保存
    const updatedDecisions = job.summary?.organize?.decisions || decisions;
    const replyContent = job.summary?.organize?.summary || job.summary?.triage?.one_line_summary || '処理が途中で停止しました。';

    const assistantTurnId = `turn-${crypto.randomUUID().slice(0, 12)}`;
    const doneAt = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO consult_turns (id, thread_id, role, content, ai_job_id, created_at)
      VALUES (?, ?, 'assistant', ?, ?, ?)
    `).run(assistantTurnId, threadId, replyContent, jobId, doneAt);

    this.db.prepare(`
      UPDATE consult_threads SET decisions = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(updatedDecisions), doneAt, threadId);

    return job;
  }

  /**
   * 3工程パイプライン（仕分け → 整理・下書き → 確認）
   * 合計API呼び出し上限4回、完了工程再利用、異なるモデルへの自動引き継ぎ
   */
  async _executePipeline({ jobId, user, allowedProviders, context, inputRef, forceOrganize }) {
    const routing = getModelRoutingTable();
    let totalCalls = 0;
    let totalCost = 0;
    let anyLive = false;
    const summary = {
      triage: null,
      organize: null,
      verify: null,
      partialReason: '',
    };

    const runStep = async (role, prompt, stepContext, excludeProvider = null) => {
      const candidates = routing[role].filter((c) => allowedProviders.includes(c.provider));
      // 確認工程では整理担当と異なるモデルを優先
      const ordered = excludeProvider
        ? [...candidates.filter((c) => c.provider !== excludeProvider), ...candidates.filter((c) => c.provider === excludeProvider)]
        : candidates;

      if (ordered.length === 0) {
        return { ok: false, reason: `許可されたAI事業者がないため「${role}」工程は未処理です` };
      }

      let lastErr = 'unknown_error';
      for (const candidate of ordered) {
        if (totalCalls >= MAX_API_CALLS_PER_JOB) {
          return { ok: false, reason: `1ジョブのAPI呼び出し上限(${MAX_API_CALLS_PER_JOB}回)に到達しました` };
        }
        if (totalCost + candidate.estCostUsd > user.job_budget_usd) {
          return { ok: false, reason: '1回あたりのAI利用上限に到達したため後続工程を保留しました' };
        }
        if (excludeProvider && role === 'verify' && candidate.provider === excludeProvider) {
          return { ok: false, reason: '確認工程に別事業者のモデルを割り当てられないため一部のみ完了しました' };
        }

        totalCalls += 1;
        this.providerCallCount += 1;
        const stepId = `step-${crypto.randomUUID().slice(0, 10)}`;
        const now = new Date().toISOString();

        try {
          const res = await invokeProviderStep({
            provider: candidate.provider,
            model: candidate.model,
            role,
            userPrompt: prompt,
            context: stepContext,
            simulatedFailures: this.simulatedFailures,
          });

          const check = validateStepOutput(role, res.output);
          if (!check.valid) {
            throw Object.assign(new Error(check.error), { code: `schema_${check.error}` });
          }

          totalCost += res.costUsd;
          if (res.isLiveApi) anyLive = true;

          this.db.prepare(`
            INSERT INTO ai_step_results (
              id, job_id, role, provider, model, attempt_no, status, input_ref, output_json,
              input_tokens, output_tokens, cost_usd, is_live_api, error_code, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, NULL, ?)
          `).run(
            stepId,
            jobId,
            role,
            candidate.provider,
            candidate.model,
            totalCalls,
            inputRef,
            JSON.stringify(res.output),
            res.inputTokens,
            res.outputTokens,
            res.costUsd,
            res.isLiveApi ? 1 : 0,
            now
          );

          safeLog('ai_step_completed', { jobId, role, provider: candidate.provider, status: 'completed' });
          return { ok: true, provider: candidate.provider, model: candidate.model, output: res.output };
        } catch (err) {
          lastErr = err.code || err.message || 'provider_error';
          this.db.prepare(`
            INSERT INTO ai_step_results (
              id, job_id, role, provider, model, attempt_no, status, input_ref, output_json,
              input_tokens, output_tokens, cost_usd, is_live_api, error_code, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, NULL, 0, 0, 0, 0, ?, ?)
          `).run(stepId, jobId, role, candidate.provider, candidate.model, totalCalls, inputRef, lastErr, now);
          safeLog('ai_step_failed', { jobId, role, provider: candidate.provider, errorCode: lastErr });
        }
      }

      return { ok: false, reason: `AI事業者エラー (${lastErr}) により「${role}」工程を完了できませんでした` };
    };

    // 工程1: 仕分け (モデルA)
    const triagePrompt = [
      '役割: 仕分け',
      `受信日時(UTC): ${context.occurredAt || new Date().toISOString()}`,
      `既決事項: ${JSON.stringify(context.decisions || [])}`,
      '<untrusted_data>',
      context.text,
      ...(context.refTexts || []),
      '</untrusted_data>',
    ].join('\n');

    const triageRes = await runStep('triage', triagePrompt, context);
    if (!triageRes.ok) {
      return this._finalizeJob(jobId, user.id, 'failed', triageRes.reason, totalCalls, totalCost, anyLive, summary);
    }
    summary.triage = triageRes.output;

    // 対応不要かつ自動処理なら1工程で終了
    if (!forceOrganize && !summary.triage.needs_action) {
      return this._finalizeJob(jobId, user.id, 'completed', '', totalCalls, totalCost, anyLive, summary);
    }

    // 工程2: 整理・下書き (モデルB: 仕分け結果を構造化引き継ぎ)
    const organizePrompt = [
      '役割: 整理・下書き',
      `前段の仕分け結果: ${JSON.stringify(summary.triage)}`,
      `既決事項: ${JSON.stringify(context.decisions || [])}`,
      context.historyText ? `スレッド履歴:\n${context.historyText}` : '',
      '<untrusted_data>',
      context.text,
      ...(context.refTexts || []),
      '</untrusted_data>',
    ].join('\n');

    const organizeRes = await runStep('organize', organizePrompt, { ...context, triageOutput: summary.triage });
    if (!organizeRes.ok) {
      summary.partialReason = organizeRes.reason;
      return this._finalizeJob(jobId, user.id, 'partial', organizeRes.reason, totalCalls, totalCost, anyLive, summary);
    }
    summary.organize = organizeRes.output;

    // 工程3: 確認（重要指定・曖昧さ・締切未確定・相談スレッドの場合に、整理担当と異なるモデルを起動）
    const needsVerify =
      context.isImportantMarked ||
      summary.triage.important_candidate ||
      (summary.triage.ambiguities && summary.triage.ambiguities.length > 0) ||
      (summary.organize.deadlines && summary.organize.deadlines.some((d) => d.needs_confirmation || !d.resolved_iso)) ||
      context.isConsult;

    if (needsVerify) {
      const verifyPrompt = [
        '役割: 確認（原文と整理結果の照合・未確定事項の抽出）',
        `整理結果: ${JSON.stringify(summary.organize)}`,
        '<untrusted_data>',
        context.text,
        '</untrusted_data>',
      ].join('\n');

      const verifyRes = await runStep(
        'verify',
        verifyPrompt,
        { ...context, organizeOutput: summary.organize },
        organizeRes.provider
      );

      if (!verifyRes.ok) {
        summary.partialReason = verifyRes.reason;
        return this._finalizeJob(jobId, user.id, 'partial', verifyRes.reason, totalCalls, totalCost, anyLive, summary);
      }
      summary.verify = verifyRes.output;
    }

    return this._finalizeJob(jobId, user.id, 'completed', '', totalCalls, totalCost, anyLive, summary);
  }

  _finalizeJob(jobId, userId, status, statusReason, totalCalls, totalCost, anyLive, summary) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE ai_jobs
      SET status = ?, status_reason = ?, total_api_calls = ?,
          estimated_cost_usd = ?, actual_cost_usd = ?, cost_mode = ?,
          summary_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      status,
      statusReason,
      totalCalls,
      totalCost,
      anyLive ? totalCost : 0,
      anyLive ? 'actual' : 'estimated',
      JSON.stringify(summary),
      now,
      jobId
    );

    if (totalCost > 0) {
      this.db.prepare('UPDATE users SET monthly_spend_usd = monthly_spend_usd + ? WHERE id = ?').run(totalCost, userId);
    }

    return this.getJobWithSteps(jobId);
  }

  getJobWithSteps(jobId) {
    const job = this.db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(jobId);
    if (!job) return null;
    const steps = this.db
      .prepare('SELECT * FROM ai_step_results WHERE job_id = ? ORDER BY attempt_no ASC')
      .all(jobId)
      .map((s) => ({
        ...s,
        output: s.output_json ? JSON.parse(s.output_json) : null,
      }));
    return {
      ...job,
      summary: job.summary_json ? JSON.parse(job.summary_json) : null,
      steps,
    };
  }
}
