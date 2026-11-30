import React, { useState } from 'react';
import { Bot, CheckSquare, Plus, Send, Sparkles } from 'lucide-react';
import type { ConsultThread, MessageItem, Project } from '../types';
import { formatLocalTime } from './MessageDetail';

interface Props {
  threads: ConsultThread[];
  activeThread: ConsultThread | null;
  allMessages: MessageItem[];
  projects: Project[];
  onSelectThread: (id: string) => void;
  onCreateThread: (payload: {
    title?: string;
    project_id?: string | null;
    referenced_message_ids: string[];
    initial_message: string;
  }) => Promise<void>;
  onSendTurn: (threadId: string, content: string) => Promise<void>;
  busy: boolean;
}

export const ConsultView: React.FC<Props> = ({
  threads,
  activeThread,
  allMessages,
  projects,
  onSelectThread,
  onCreateThread,
  onSendTurn,
  busy,
}) => {
  const [creating, setCreating] = useState(false);
  const [newPrompt, setNewPrompt] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [selectedRefIds, setSelectedRefIds] = useState<string[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sendError, setSendError] = useState('');

  const aiAllowedMessages = allMessages.filter((m) => m.ai_enabled === 1);

  const toggleRef = (id: string) => {
    setSelectedRefIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPrompt.trim()) return;
    setSendError('');
    try {
      await onCreateThread({
        project_id: selectedProjectId || null,
        referenced_message_ids: selectedRefIds,
        initial_message: newPrompt.trim(),
      });
      setNewPrompt('');
      setSelectedProjectId('');
      setSelectedRefIds([]);
      setCreating(false);
    } catch (err) {
      setSendError(`送信に失敗しました: ${(err as Error).message}`);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeThread || !replyText.trim()) return;
    setSendError('');
    const text = replyText.trim();
    try {
      await onSendTurn(activeThread.id, text);
      setReplyText('');
    } catch (err) {
      setSendError(`送信に失敗しました（入力は保持されています）: ${(err as Error).message}`);
    }
  };

  return (
    <div className="consult-layout">
      <div className="consult-sidebar">
        <div className="consult-sidebar-header">
          <h3>AIに相談</h3>
          <button className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
            <Plus size={14} /> 新規スレッド
          </button>
        </div>
        <p className="muted tiny" style={{ padding: '0 14px 10px' }}>
          モデル選択は不要。サーバーが自動で複数モデルに割り当て・引き継ぎます。端末を変えても同じスレッドから続行できます。
        </p>

        <div className="thread-list">
          {threads.map((t) => (
            <button
              key={t.id}
              className={`thread-item ${!creating && activeThread?.id === t.id ? 'active' : ''}`}
              onClick={() => {
                setCreating(false);
                onSelectThread(t.id);
              }}
            >
              <div className="thread-title">{t.title}</div>
              <div className="row-between tiny muted">
                <span>決定事項 {t.decisions.length}件</span>
                <span>{formatLocalTime(t.updated_at)}</span>
              </div>
            </button>
          ))}
        </div>
      </div>

      <div className="consult-main">
        {creating || !activeThread ? (
          <form className="card new-thread-form" onSubmit={handleCreate}>
            <div className="row-gap">
              <Sparkles size={18} className="accent-icon" />
              <h3>新しい作業スレッドを開始</h3>
            </div>
            <p className="small muted">
              例：「この文章からイベント準備の担当と期限を整理して」のように依頼できます。必要に応じて受信箱から参照する連絡を選べます（AI送信許可済みの連絡のみ選択可）。
            </p>

            <div className="login-field">
              <label className="section-label">紐づけるプロジェクト（任意）</label>
              <select
                className="select"
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
              >
                <option value="">指定なし（未分類）</option>
                {projects
                  .filter((p) => p.status === 'active')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </div>

            <textarea
              className="textarea"
              rows={4}
              placeholder="依頼内容を入力してください（例：金曜までに会場候補を3つ出してほしい。担当と期限を整理して）…"
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
              required
            />

            <div>
              <div className="section-label">参照する連絡（任意）</div>
              <div className="ref-picker">
                {aiAllowedMessages.map((m) => (
                  <label key={m.id} className="ref-option">
                    <input
                      type="checkbox"
                      checked={selectedRefIds.includes(m.id)}
                      onChange={() => toggleRef(m.id)}
                    />
                    <span className="small">
                      <strong>{m.conversation_name}</strong> ({m.sender_name})
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {sendError && (
              <div className="warn-banner small" role="alert">
                {sendError}
              </div>
            )}

            <div className="row-gap">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                <Send size={14} /> {busy ? '複数AIで処理中…' : '依頼を送信'}
              </button>
              {activeThread && (
                <button type="button" className="btn btn-secondary" onClick={() => setCreating(false)}>
                  キャンセル
                </button>
              )}
            </div>
          </form>
        ) : (
          <div className="thread-chat">
            <div className="thread-chat-header">
              <div>
                <h3>{activeThread.title}</h3>
                <span className="tiny muted">
                  参照連絡: {activeThread.referenced_message_ids.length}件 · モデル選択はサーバーが自動担当
                </span>
              </div>
            </div>

            {activeThread.decisions.length > 0 && (
              <div className="decisions-bar">
                <div className="row-gap tiny">
                  <CheckSquare size={14} />
                  <strong>このスレッドで引き継がれている決定事項・条件:</strong>
                </div>
                <div className="decision-chips">
                  {activeThread.decisions.map((d, i) => (
                    <span key={i} className="badge badge-neutral">
                      {d}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="turns-scroll">
              {(activeThread.turns || []).map((turn) => (
                <div key={turn.id} className={`turn-bubble turn-${turn.role}`}>
                  <div className="turn-meta tiny muted">
                    {turn.role === 'user' ? 'あなた' : '複数AI 統合結果'} · {formatLocalTime(turn.created_at)}
                  </div>
                  <div className="turn-text">{turn.content}</div>

                  {turn.ai_job?.summary?.organize && (
                    <div className="turn-structured">
                      {turn.ai_job.summary.organize.next_actions.length > 0 && (
                        <div>
                          <div className="section-label">次の行動</div>
                          <ul className="clean-list small">
                            {turn.ai_job.summary.organize.next_actions.map((a, i) => (
                              <li key={i}>{a}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {turn.ai_job.steps && turn.ai_job.steps.length > 0 && (
                        <div className="turn-models tiny muted">
                          <Bot size={12} />
                          <span>
                            自動連携:{' '}
                            {turn.ai_job.steps.map((s) => `${s.role}(${s.provider}/${s.model})`).join(' → ')}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {sendError && (
              <div className="warn-banner small" role="alert">
                {sendError}
              </div>
            )}

            <form className="turn-input-bar" onSubmit={handleSend}>
              <input
                type="text"
                className="input"
                placeholder="追加指示を入力（既決条件は自動で引き継がれます）…"
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                disabled={busy}
              />
              <button type="submit" className="btn btn-primary" disabled={busy || !replyText.trim()}>
                <Send size={15} /> {busy ? '処理中' : '送信'}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
