import React from 'react';
import { AlertTriangle, ArrowLeft, Clock, RefreshCw, Search, Sparkles, Star } from 'lucide-react';
import type { Connector, InboxTab, MessageCounts, MessageItem, Project, UserMessageStatus } from '../types';
import { formatLocalTime, MessageDetail } from './MessageDetail';

interface Props {
  messages: MessageItem[];
  totalCount?: number;
  messageCounts: MessageCounts;
  listLoading?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  connectors: Connector[];
  projects: Project[];
  tab: InboxTab;
  onTabChange: (t: InboxTab) => void;
  connectorFilter: string;
  onConnectorFilterChange: (id: string) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  selectedId: string | null;
  selectedMessage: MessageItem | null;
  detailLoading?: boolean;
  detailError?: string | null;
  onRetryDetail?: () => void;
  onSelectMessage: (m: MessageItem | null) => void;
  onUpdateState: (
    id: string,
    patch: { status?: UserMessageStatus; snooze_until?: string | null; manual_important?: number | null }
  ) => void;
  onAssignProject: (messageId: string, projectId: string | null) => Promise<void>;
  onQuickCreateProject: (name: string) => Promise<string | null>;
  onCreateTaskFromMessage: (
    messageId: string,
    payload: {
      title: string;
      detail: string;
      project_id: string | null;
      assignee_type: 'human' | 'ai';
      assignee_label: string;
      due_at: number | null;
    }
  ) => Promise<void>;
  onRunAi: (id: string) => Promise<void>;
  runningAiId: string | null;
}

const TABS: Array<{ id: InboxTab; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'important', label: '重要' },
  { id: 'action_required', label: '要対応' },
  { id: 'snoozed', label: 'あとで' },
  { id: 'done', label: '完了' },
];

const STATUS_LABELS: Record<UserMessageStatus, string> = {
  inbox: '未整理',
  action_required: '要対応',
  snoozed: 'あとで',
  done: '完了',
};

const PROVIDER_SHORT: Record<string, string> = {
  line: 'LINE',
  gmail: 'Gmail',
  slack: 'Slack',
  discord: 'Discord',
  other: '他',
};

export const InboxView: React.FC<Props> = ({
  messages,
  totalCount,
  messageCounts,
  listLoading,
  loadingMore,
  onLoadMore,
  connectors,
  projects,
  tab,
  onTabChange,
  connectorFilter,
  onConnectorFilterChange,
  searchQuery,
  onSearchChange,
  selectedId,
  selectedMessage,
  detailLoading,
  detailError,
  onRetryDetail,
  onSelectMessage,
  onUpdateState,
  onAssignProject,
  onQuickCreateProject,
  onCreateTaskFromMessage,
  onRunAi,
  runningAiId,
}) => {
  const stoppedConns = connectors.filter((c) => c.status === 'stopped' || c.status === 'delayed' || c.status === 'reconnect_required');
  const gapConns = connectors.filter((c) => c.gap_start_at && c.gap_end_at && c.status === 'running');
  const activeTabLabel = TABS.find((t) => t.id === tab)?.label || 'すべて';
  const filteredTotal = totalCount ?? messages.length;

  return (
    <div className={`inbox-layout ${selectedId ? 'has-selection' : ''}`}>
      <div className="list-pane">
        <div className="kpi-strip">
          <div className="kpi-tile">
            <span className="kpi-value">{messageCounts.important}</span>
            <span className="kpi-label">重要</span>
          </div>
          <div className="kpi-tile">
            <span className="kpi-value">{messageCounts.action_required}</span>
            <span className="kpi-label">要対応</span>
          </div>
          <div className="kpi-tile">
            <span className="kpi-value">{messageCounts.all}</span>
            <span className="kpi-label">総連絡</span>
          </div>
        </div>
        {stoppedConns.length > 0 && (() => {
          const winStopped = stoppedConns.filter((c) => c.ingest_method === 'windows_os_notification');
          const otherStopped = stoppedConns.filter((c) => c.ingest_method !== 'windows_os_notification');
          return (
            <div className="status-alert-bar">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="tiny" style={{ lineHeight: 1.5 }}>
                {winStopped.length > 0 && (
                  <div>
                    <strong>Windows常駐停止中</strong>（{winStopped.map((c) => PROVIDER_SHORT[c.provider] || c.provider).join('・')}）
                    — PC停止またはリスナー未起動。Gmailは継続同期します。
                  </div>
                )}
                {otherStopped.map((c) => (
                  <div key={c.id}>
                    <strong>{c.account_label}</strong> ({c.status === 'delayed' ? '遅延' : c.status === 'reconnect_required' ? '要再接続' : '停止'}):{' '}
                    {c.status_reason || '取得が途切れています'}
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        {gapConns.length > 0 && (
          <div className="info-banner small">
            復帰後の未取得区間: {gapConns[0].account_label}（{formatLocalTime(gapConns[0].gap_start_at)} 〜{' '}
            {formatLocalTime(gapConns[0].gap_end_at)} の間はPC停止中のため未回収の可能性あり）
          </div>
        )}

        <div className="list-controls">
          <div className="tabs-row">
            {TABS.map((t) => (
              <button
                key={t.id}
                className={`tab-btn ${tab === t.id ? 'active' : ''}`}
                onClick={() => onTabChange(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="filter-row">
            <div className="search-box">
              <Search size={15} className="muted" />
              <input
                type="text"
                placeholder="送信者・会話・本文を検索…"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
              />
            </div>
            <select
              className="select"
              value={connectorFilter}
              onChange={(e) => onConnectorFilterChange(e.target.value)}
              aria-label="連絡元で絞り込み"
            >
              <option value="">すべての連絡元</option>
              {connectors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.account_label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="message-list">
          {tab !== 'all' && (
            <div className="tiny muted" style={{ padding: '2px 4px 6px' }}>
              全 {messageCounts.all} 件中の「{activeTabLabel}」 {filteredTotal} 件
            </div>
          )}
          {listLoading && messages.length === 0 ? (
            <div className="empty-state">
              <p className="muted">連絡を読み込み中…</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="empty-state">
              <p className="muted">該当する連絡はありません</p>
            </div>
          ) : (
            messages.map((m) => {
              const isSelected = selectedId === m.id;
              const aiSummary =
                m.latest_ai_job?.summary?.organize?.summary ||
                m.latest_ai_job?.summary?.triage?.one_line_summary ||
                '';
              const hasConfirm = Boolean(
                m.latest_ai_job?.summary?.verify?.uncertain_items?.length ||
                  m.latest_ai_job?.summary?.organize?.deadlines?.some((d) => d.needs_confirmation)
              );

              return (
                <button
                  key={m.id}
                  className={`message-card ${isSelected ? 'selected' : ''} ${m.effective_important && m.user_status !== 'done' ? 'important-card' : ''}`}
                  onClick={() => onSelectMessage(m)}
                >
                  <div className="card-top-row">
                    <div className="row-gap">
                      <span className={`provider-pill provider-${m.provider}`}>
                        {PROVIDER_SHORT[m.provider] || m.provider}
                      </span>
                      {m.effective_important && <Star size={14} className="star-icon" fill="currentColor" />}
                      {m.capture_scope === 'notification_preview' && (
                        <span className="badge badge-preview">通知プレビュー</span>
                      )}
                      {m.capture_scope === 'truncated_body' && (
                        <span className="badge badge-warn">先頭4000文字のみ</span>
                      )}
                    </div>
                    <span className="muted tiny">{formatLocalTime(m.occurred_at)}</span>
                  </div>

                  <div className="card-conv-name">{m.conversation_name}</div>
                  <div className="card-sender small muted">{m.sender_name}</div>
                  <div className="card-excerpt">{m.body}</div>

                  {aiSummary && (
                    <div className="card-ai-snippet">
                      <Sparkles size={12} />
                      <span>{aiSummary}</span>
                    </div>
                  )}

                  <div className="card-footer-row">
                    <span className={`status-chip status-${m.user_status}`}>
                      {m.user_status === 'snoozed' && <Clock size={11} />}
                      {STATUS_LABELS[m.user_status]}
                      {m.user_status === 'snoozed' && m.snooze_until ? ` (${formatLocalTime(m.snooze_until)})` : ''}
                    </span>
                    {hasConfirm && <span className="badge badge-warn">要確認</span>}
                  </div>
                </button>
              );
            })
          )}
          {totalCount !== undefined && totalCount > messages.length && onLoadMore && (
            <div style={{ padding: '8px 0', textAlign: 'center' }}>
              <div className="tiny muted" style={{ marginBottom: 6 }}>
                全 {totalCount} 件中 {messages.length} 件を表示
              </div>
              <button className="btn btn-secondary btn-sm" onClick={onLoadMore} disabled={loadingMore}>
                {loadingMore ? '読み込み中…' : 'さらに読み込む'}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="detail-wrapper">
        {selectedId && detailLoading ? (
          <div className="detail-pane">
            <div className="detail-header">
              <button className="btn btn-ghost btn-sm mobile-only" onClick={() => onSelectMessage(null)}>
                <ArrowLeft size={16} /> 戻る
              </button>
            </div>
            <div className="empty-detail">
              <Sparkles size={28} className="muted" />
              <p className="muted">メッセージ詳細を読み込み中…</p>
            </div>
          </div>
        ) : selectedId && detailError ? (
          <div className="detail-pane">
            <div className="detail-header">
              <button className="btn btn-ghost btn-sm mobile-only" onClick={() => onSelectMessage(null)}>
                <ArrowLeft size={16} /> 戻る
              </button>
            </div>
            <div className="empty-detail">
              <AlertTriangle size={28} style={{ color: 'var(--warn)' }} />
              <p>{detailError}</p>
              {onRetryDetail && (
                <button className="btn btn-primary btn-sm" onClick={onRetryDetail}>
                  <RefreshCw size={14} /> 再試行
                </button>
              )}
            </div>
          </div>
        ) : selectedMessage && selectedMessage.id === selectedId ? (
          <MessageDetail
            message={selectedMessage}
            projects={projects}
            onBack={() => onSelectMessage(null)}
            onUpdateState={(patch) => onUpdateState(selectedMessage.id, patch)}
            onAssignProject={(pid) => onAssignProject(selectedMessage.id, pid)}
            onQuickCreateProject={onQuickCreateProject}
            onCreateTaskFromMessage={(payload) => onCreateTaskFromMessage(selectedMessage.id, payload)}
            onRunAi={() => onRunAi(selectedMessage.id)}
            runningAi={runningAiId === selectedMessage.id}
          />
        ) : (
          <div className="empty-detail desktop-only">
            <Sparkles size={32} className="muted" />
            <p>メッセージが選択されていません。左の一覧から連絡を選択してください。</p>
          </div>
        )}
      </div>
    </div>
  );
};
