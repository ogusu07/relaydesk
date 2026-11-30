import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  FolderKanban,
  ShieldAlert,
  Sparkles,
  Star,
} from 'lucide-react';
import type { MessageItem, Project, UserMessageStatus } from '../types';
import { SnoozeModal } from './SnoozeModal';
import { CreateTaskModal } from './CreateTaskModal';

interface Props {
  message: MessageItem;
  projects: Project[];
  onBack?: () => void;
  onUpdateState: (patch: { status?: UserMessageStatus; snooze_until?: string | null; manual_important?: number | null }) => void;
  onAssignProject: (projectId: string | null) => Promise<void>;
  onQuickCreateProject: (name: string) => Promise<string | null>;
  onCreateTaskFromMessage: (payload: {
    title: string;
    detail: string;
    project_id: string | null;
    assignee_type: 'human' | 'ai';
    assignee_label: string;
    due_at: number | null;
  }) => Promise<void>;
  onRunAi: () => Promise<void>;
  runningAi: boolean;
}

const PROVIDER_LABELS: Record<string, string> = {
  line: 'LINE',
  gmail: 'Gmail',
  slack: 'Slack',
  discord: 'Discord',
  other: 'その他',
};

const ROLE_LABELS: Record<string, string> = {
  triage: '仕分け',
  organize: '整理・下書き',
  verify: '確認（別モデル照合）',
};

export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso));
}

export const MessageDetail: React.FC<Props> = ({
  message,
  projects,
  onBack,
  onUpdateState,
  onAssignProject,
  onQuickCreateProject,
  onCreateTaskFromMessage,
  onRunAi,
  runningAi,
}) => {
  const [showSnooze, setShowSnooze] = useState(false);
  const [showTaskModal, setShowTaskModal] = useState(false);
  const [showTrace, setShowTrace] = useState(true);
  const [copied, setCopied] = useState(false);
  const [sourceHintOpen, setSourceHintOpen] = useState(false);
  const [taskCreatedNotice, setTaskCreatedNotice] = useState('');

  const latestJob = message.ai_jobs?.[0] || message.latest_ai_job || null;
  const summary = latestJob?.summary || null;

  const handleCopyDraft = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const toggleManualImportant = () => {
    const nextVal = message.effective_important ? 0 : 1;
    onUpdateState({ manual_important: nextVal });
  };

  return (
    <div className="detail-pane">
      <div className="detail-header">
        <div className="detail-header-top">
          {onBack && (
            <button className="btn btn-ghost btn-sm mobile-only" onClick={onBack}>
              <ArrowLeft size={16} /> 戻る
            </button>
          )}
          <span className={`provider-pill provider-${message.provider}`}>
            {PROVIDER_LABELS[message.provider] || message.provider}
          </span>
          <span className="muted small">{message.account_label}</span>
          {message.capture_scope === 'notification_preview' && (
            <span className="badge badge-preview">通知プレビュー</span>
          )}
          {message.capture_scope === 'truncated_body' && (
            <span className="badge badge-warn">先頭4000文字のみ</span>
          )}
        </div>

        <h2 className="detail-title">{message.conversation_name}</h2>
        <div className="detail-meta">
          <span>送信元: <strong>{message.sender_name}</strong></span>
          <span>受信: {formatLocalTime(message.occurred_at)}</span>
        </div>

        <div className="action-bar">
          <button
            className={`btn btn-sm ${message.effective_important ? 'btn-amber' : 'btn-secondary'}`}
            onClick={toggleManualImportant}
          >
            <Star size={14} fill={message.effective_important ? 'currentColor' : 'none'} />
            {message.effective_important ? '重要' : '重要にする'}
          </button>

          <button
            className={`btn btn-sm ${message.user_status === 'action_required' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => onUpdateState({ status: 'action_required', snooze_until: null })}
          >
            要対応
          </button>

          <button
            className={`btn btn-sm ${message.user_status === 'snoozed' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setShowSnooze(true)}
          >
            <Clock size={14} />
            {message.user_status === 'snoozed' && message.snooze_until
              ? `あとで (${formatLocalTime(message.snooze_until)})`
              : 'あとで'}
          </button>

          <button
            className={`btn btn-sm ${message.user_status === 'done' ? 'btn-success' : 'btn-secondary'}`}
            onClick={() => onUpdateState({ status: 'done', snooze_until: null })}
          >
            <CheckCircle2 size={14} /> 完了
          </button>

          <button className="btn btn-sm btn-secondary" onClick={() => setShowTaskModal(true)}>
            <CheckSquare size={14} /> タスク化
          </button>

          <div className="row-gap">
            <FolderKanban size={14} className="muted" />
            <select
              className="select"
              style={{ padding: '5px 8px', fontSize: 12 }}
              value={message.project_id || ''}
              aria-label="プロジェクトに振り分け"
              onChange={async (e) => {
                const val = e.target.value;
                if (val === '__new__') {
                  const name = window.prompt('新しいプロジェクト名を入力してください');
                  if (name && name.trim()) {
                    const newId = await onQuickCreateProject(name.trim());
                    if (newId) await onAssignProject(newId);
                  }
                  return;
                }
                await onAssignProject(val || null);
              }}
            >
              <option value="">プロジェクト未設定</option>
              {projects
                .filter((p) => p.status === 'active')
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              <option value="__new__">+ 新規プロジェクトを作成…</option>
            </select>
          </div>

          {message.source_link ? (
            <a
              href={message.source_link}
              target="_blank"
              rel="noreferrer"
              className="btn btn-sm btn-outline"
            >
              <ExternalLink size={14} /> 元を開く
            </a>
          ) : (
            <button
              className="btn btn-sm btn-outline"
              onClick={() => setSourceHintOpen((v) => !v)}
            >
              <ExternalLink size={14} /> 元を開く案内
            </button>
          )}
        </div>

        {sourceHintOpen && (
          <div className="info-banner small">
            {message.source_link_hint || '元アプリを開いて該当トークから返信してください（本アプリから自動返信は行いません）。'}
          </div>
        )}
        {taskCreatedNotice && <div className="info-banner small">{taskCreatedNotice}</div>}
      </div>

      <div className="detail-body">
        {message.effective_important && message.importance_reason && (
          <div className="importance-banner">
            <Star size={15} />
            <span>
              <strong>重要な理由:</strong> {message.importance_reason}
              {message.importance_source === 'manual' && '（手動指定はAIにより上書きされません）'}
            </span>
          </div>
        )}

        <section className="card">
          <div className="card-header">
            <h4>
              {message.capture_scope === 'notification_preview'
                ? '取得した通知プレビュー'
                : message.capture_scope === 'truncated_body'
                  ? '原文（先頭4000文字のみ取得）'
                  : '原文'}
            </h4>
            <span className="muted tiny">外部返信は元アプリから本人が送信します</span>
          </div>
          <pre className="message-body-text">{message.body}</pre>
        </section>

        <section className="card ai-card">
          <div className="card-header">
            <div className="row-gap">
              <Sparkles size={16} className="accent-icon" />
              <h4>複数AIの統合結果</h4>
              {latestJob?.status === 'partial' && <span className="badge badge-warn">一部のみ</span>}
              {latestJob?.status === 'blocked' && <span className="badge badge-danger">保留</span>}
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={onRunAi}
              disabled={runningAi || !message.ai_enabled}
              title={!message.ai_enabled ? '連携設定でAI処理を有効にすると利用できます' : ''}
            >
              <Sparkles size={14} />
              {runningAi ? 'AI連携中…' : 'AIで整理'}
            </button>
          </div>

          {!message.ai_enabled && (
            <p className="muted small">
              この連携元のAI処理はオフです（プロバイダー呼び出しは発生しません）。利用する場合は「連携設定」から有効にしてください。
            </p>
          )}

          {latestJob && (latestJob.status === 'blocked' || latestJob.status === 'failed' || latestJob.status === 'partial') && (
            <div className="warn-banner small">
              <AlertTriangle size={15} />
              <span>{latestJob.status_reason || summary?.partialReason}</span>
            </div>
          )}

          {summary && (
            <div className="ai-result-stack">
              <div>
                <div className="section-label">要点</div>
                <p>{summary.organize?.summary || summary.triage?.one_line_summary}</p>
              </div>

              {summary.organize && summary.organize.requests.length > 0 && (
                <div>
                  <div className="section-label">依頼事項</div>
                  <ul className="clean-list">
                    {summary.organize.requests.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                </div>
              )}

              {summary.organize && summary.organize.deadlines.length > 0 && (
                <div>
                  <div className="section-label">締切候補</div>
                  <div className="deadline-list">
                    {(summary.verify?.corrected_deadlines?.length
                      ? summary.verify.corrected_deadlines
                      : summary.organize.deadlines
                    ).map((d, i) => (
                      <div key={i} className={`deadline-item ${d.needs_confirmation ? 'needs-confirm' : ''}`}>
                        <span className="deadline-raw">{d.raw_text}</span>
                        {d.needs_confirmation && <span className="badge badge-warn">要確認</span>}
                        <span className="small muted">{d.reason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {summary.verify && summary.verify.uncertain_items.length > 0 && (
                <div className="verify-box">
                  <div className="row-gap small">
                    <ShieldAlert size={15} />
                    <strong>確認モデルによる要確認ポイント</strong>
                  </div>
                  <ul className="clean-list small">
                    {summary.verify.uncertain_items.map((u, i) => (
                      <li key={i}>
                        <strong>{u.field}:</strong> {u.note}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {summary.organize && summary.organize.next_actions.length > 0 && (
                <div>
                  <div className="section-label">次の行動</div>
                  <ul className="clean-list">
                    {summary.organize.next_actions.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </div>
              )}

              {summary.organize?.reply_draft && (
                <div>
                  <div className="card-header">
                    <div className="section-label">返信案（コピーして元アプリから送信）</div>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleCopyDraft(summary.organize!.reply_draft)}
                    >
                      <Copy size={13} /> {copied ? 'コピー済み' : 'コピー'}
                    </button>
                  </div>
                  <div className="draft-box">{summary.organize.reply_draft}</div>
                </div>
              )}

              {latestJob?.steps && latestJob.steps.length > 0 && (
                <div className="trace-section">
                  <button className="btn btn-ghost btn-sm" onClick={() => setShowTrace((v) => !v)}>
                    {showTrace ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                    モデル自動連携の実行記録（{latestJob.steps.length}工程 /{' '}
                    {latestJob.cost_mode === 'actual' ? '実測' : '見積'} ${latestJob.estimated_cost_usd.toFixed(4)}）
                  </button>
                  {showTrace && (
                    <div className="trace-list">
                      {latestJob.steps.map((st) => (
                        <div key={st.id} className="trace-row">
                          <span className="badge badge-neutral">{ROLE_LABELS[st.role] || st.role}</span>
                          <span className="mono small">
                            {st.provider} / {st.model}
                          </span>
                          <span className={`small ${st.status === 'completed' ? 'text-ok' : 'text-err'}`}>
                            {st.status === 'completed' ? '完了' : `失敗(${st.error_code})`}
                          </span>
                          <span className="muted tiny">
                            {st.input_tokens + st.output_tokens} tok ({st.is_live_api ? '実API' : 'デモ'})
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {showSnooze && (
        <SnoozeModal
          onClose={() => setShowSnooze(false)}
          onSelect={(iso) => {
            setShowSnooze(false);
            onUpdateState({ status: 'snoozed', snooze_until: iso });
          }}
        />
      )}

      {showTaskModal && (
        <CreateTaskModal
          initialTitle={summary?.organize?.requests?.[0] || message.conversation_name}
          initialDetail={summary?.organize?.summary || message.body.slice(0, 140)}
          initialProjectId={message.project_id || null}
          initialDueIso={summary?.organize?.deadlines?.[0]?.resolved_iso || null}
          projects={projects}
          onClose={() => setShowTaskModal(false)}
          onSubmit={async (payload) => {
            await onCreateTaskFromMessage(payload);
            setTaskCreatedNotice(`タスク「${payload.title}」を登録しました（プロジェクト画面のタスクタブで確認できます）`);
          }}
        />
      )}
    </div>
  );
};
