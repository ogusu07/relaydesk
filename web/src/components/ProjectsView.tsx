import React, { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Bot,
  Check,
  CheckSquare,
  Clock,
  FolderKanban,
  Inbox,
  Plus,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { client } from '../api/client';
import type { AiJob, MessageItem, Project, TaskItem } from '../types';
import { formatLocalTime } from './MessageDetail';

interface Props {
  projects: Project[];
  onRefreshProjects: () => Promise<void>;
  onOpenMessageInInbox: (msg: MessageItem) => void;
}

type DetailTab = 'messages' | 'tasks' | 'ai_runs';

const COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6'];
const ROLE_LABELS: Record<string, string> = {
  triage: '仕分け',
  organize: '整理・下書き',
  verify: '確認（別モデル照合）',
};

function formatEpochJst(ms: number | null | undefined): string {
  if (!ms) return '期限なし';
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

export const ProjectsView: React.FC<Props> = ({ projects, onRefreshProjects, onOpenMessageInInbox }) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('tasks');
  const [showArchived, setShowArchived] = useState(false);
  const [archivedProjects, setArchivedProjects] = useState<Project[]>([]);

  // 新規プロジェクト作成
  const [creatingProj, setCreatingProj] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newColor, setNewColor] = useState(COLORS[0]);

  // プロジェクト詳細データ
  const [projMessages, setProjMessages] = useState<MessageItem[]>([]);
  const [projMsgTotal, setProjMsgTotal] = useState(0);
  const [projTasks, setProjTasks] = useState<TaskItem[]>([]);
  const [projRuns, setProjRuns] = useState<AiJob[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // 新規タスク作成フォーム
  const [taskTitle, setTaskTitle] = useState('');
  const [taskAssigneeType, setTaskAssigneeType] = useState<'human' | 'ai'>('human');
  const [taskAssigneeLabel, setTaskAssigneeLabel] = useState('自分');
  const [taskDueLocal, setTaskDueLocal] = useState('');

  const visibleProjects = showArchived ? archivedProjects : projects;
  const isUnassigned = selectedId === '__unassigned__';
  const selectedProject = isUnassigned
    ? null
    : visibleProjects.find((p) => p.id === selectedId) || projects.find((p) => p.id === selectedId) || null;

  useEffect(() => {
    if (showArchived) {
      client.getProjects(true).then((r) => setArchivedProjects(r.projects)).catch(() => {});
    }
  }, [showArchived, projects]);

  useEffect(() => {
    if (window.innerWidth >= 900 && !selectedId) {
      setSelectedId(projects.length > 0 ? projects[0].id : '__unassigned__');
    }
  }, [projects.length]);

  const loadDetail = useCallback(async (projId: string) => {
    setLoadingDetail(true);
    try {
      if (projId === '__unassigned__') {
        const tRes = await client.getTasks({ project_id: '__unassigned__' });
        setProjMessages([]);
        setProjTasks(tRes.tasks);
        setProjRuns([]);
        setDetailTab('tasks');
        return;
      }
      const [mRes, tRes, rRes] = await Promise.all([
        client.getMessages({ tab: 'all', projectId: projId, limit: 50, offset: 0 }),
        client.getTasks({ project_id: projId }),
        client.getProjectAgentRuns(projId),
      ]);
      setProjMessages(mRes.messages);
      setProjMsgTotal(mRes.total_count ?? mRes.messages.length);
      setProjTasks(tRes.tasks);
      setProjRuns(rRes.runs);
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const { project } = await client.createProject({
      name: newName.trim(),
      description: newDesc.trim(),
      color: newColor,
    });
    setNewName('');
    setNewDesc('');
    setCreatingProj(false);
    await onRefreshProjects();
    setSelectedId(project.id);
  };

  const handleToggleArchive = async (p: Project) => {
    const next = p.status === 'archived' ? 'active' : 'archived';
    await client.updateProject(p.id, { status: next });
    await onRefreshProjects();
    if (showArchived) {
      const r = await client.getProjects(true);
      setArchivedProjects(r.projects);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !taskTitle.trim()) return;
    const dueMs = taskDueLocal ? new Date(taskDueLocal).getTime() : null;
    await client.createTask({
      project_id: isUnassigned ? null : selectedId,
      title: taskTitle.trim(),
      assignee_type: taskAssigneeType,
      assignee_label: taskAssigneeLabel.trim() || (taskAssigneeType === 'ai' ? 'AI' : '自分'),
      due_at: dueMs && !Number.isNaN(dueMs) ? dueMs : null,
    });
    setTaskTitle('');
    setTaskDueLocal('');
    await loadDetail(selectedId);
    await onRefreshProjects();
  };

  const handleTaskUpdate = async (taskId: string, patch: Partial<TaskItem>) => {
    if (!selectedId) return;
    await client.updateTask(taskId, patch);
    await loadDetail(selectedId);
    await onRefreshProjects();
  };

  const handleTaskDelete = async (taskId: string) => {
    if (!selectedId) return;
    await client.deleteTask(taskId);
    await loadDetail(selectedId);
    await onRefreshProjects();
  };

  const pendingTasks = projTasks.filter((t) => t.approval_status === 'pending');
  const approvedTasks = projTasks.filter((t) => t.approval_status === 'approved');
  const groups: Array<{ key: 'todo' | 'doing' | 'done'; label: string }> = [
    { key: 'todo', label: '未着手 (todo)' },
    { key: 'doing', label: '進行中 (doing)' },
    { key: 'done', label: '完了 (done)' },
  ];

  return (
    <div className={`projects-layout ${selectedProject || isUnassigned ? 'has-selection' : ''}`}>
      {/* 左ペイン：プロジェクト一覧 */}
      <div className="list-pane">
        <div className="list-controls">
          <div className="row-between">
            <div className="row-gap">
              <FolderKanban size={18} className="accent-icon" />
              <h3 style={{ margin: 0 }}>プロジェクト</h3>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => setCreatingProj((v) => !v)}>
              <Plus size={14} /> 新規作成
            </button>
          </div>

          <label className="toggle-label tiny muted">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            アーカイブ済みも表示
          </label>

          {creatingProj && (
            <form className="card" style={{ padding: 12, gap: 8 }} onSubmit={handleCreateProject}>
              <input
                className="input"
                placeholder="プロジェクト名（必須）"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
                autoFocus
              />
              <input
                className="input"
                placeholder="概要（任意）"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
              />
              <div className="row-gap">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setNewColor(c)}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: '50%',
                      background: c,
                      border: newColor === c ? '2px solid #0f172a' : '2px solid transparent',
                      cursor: 'pointer',
                    }}
                    aria-label={c}
                  />
                ))}
              </div>
              <div className="row-between">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setCreatingProj(false)}>
                  キャンセル
                </button>
                <button type="submit" className="btn btn-primary btn-sm">
                  作成する
                </button>
              </div>
            </form>
          )}
        </div>

        <div className="message-list">
          {/* UI#1: プロジェクト未指定の相談・連絡から生まれたタスクを必ず開ける入口 */}
          <button
            className={`message-card ${isUnassigned ? 'selected' : ''}`}
            style={{ borderLeft: '4px solid #64748b' }}
            onClick={() => setSelectedId('__unassigned__')}
          >
            <div className="row-between">
              <strong style={{ fontSize: 14 }}>未分類タスク</strong>
              <span className="badge badge-neutral">プロジェクト未指定</span>
            </div>
            <div className="tiny muted">プロジェクトを指定せずに作成したタスクやAI提案タスクを確認できます</div>
          </button>

          {visibleProjects.length === 0 ? (
            <div className="empty-state">
              <FolderKanban size={28} className="muted" />
              <p className="small muted">まだプロジェクトがありません。「新規作成」から始めましょう。</p>
            </div>
          ) : (
            visibleProjects.map((p) => (
              <button
                key={p.id}
                className={`message-card ${selectedProject?.id === p.id ? 'selected' : ''}`}
                style={{ borderLeft: `4px solid ${p.color || '#4f46e5'}` }}
                onClick={() => setSelectedId(p.id)}
              >
                <div className="row-between">
                  <strong style={{ fontSize: 14 }}>{p.name}</strong>
                  {p.status === 'archived' && <span className="badge badge-neutral">アーカイブ</span>}
                </div>
                {p.description && <div className="tiny muted">{p.description}</div>}
                <div className="row-gap" style={{ flexWrap: 'wrap', marginTop: 4 }}>
                  <span className="badge badge-neutral">未完了タスク {p.open_task_count ?? 0}</span>
                  {(p.pending_task_count ?? 0) > 0 && (
                    <span className="badge badge-warn">AI承認待ち {p.pending_task_count}</span>
                  )}
                  <span className="badge badge-preview">未対応連絡 {p.unread_message_count ?? 0}</span>
                </div>
                <div className="tiny muted" style={{ marginTop: 2 }}>
                  直近AI作業: {p.last_ai_run_at ? formatLocalTime(p.last_ai_run_at) : 'まだなし'}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* 右ペイン：プロジェクト詳細 */}
      <div className="detail-wrapper">
        {!selectedProject && !isUnassigned ? (
          <div className="empty-detail desktop-only">
            <FolderKanban size={32} className="muted" />
            <p>プロジェクトまたは「未分類タスク」を選択してください。</p>
          </div>
        ) : (
          <div className="detail-pane">
            <div className="detail-header">
              <div className="row-between">
                <div className="row-gap">
                  <button className="btn btn-ghost btn-sm mobile-only" onClick={() => setSelectedId(null)}>
                    <ArrowLeft size={16} /> 戻る
                  </button>
                  <span
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: '50%',
                      background: selectedProject?.color || '#64748b',
                      display: 'inline-block',
                    }}
                  />
                  <h2 className="detail-title">{selectedProject ? selectedProject.name : '未分類タスク'}</h2>
                </div>
                {selectedProject && (
                  <button className="btn btn-secondary btn-sm" onClick={() => handleToggleArchive(selectedProject)}>
                    <Archive size={13} /> {selectedProject.status === 'archived' ? '復元' : 'アーカイブ'}
                  </button>
                )}
              </div>
              {selectedProject?.description && <p className="small muted" style={{ margin: 0 }}>{selectedProject.description}</p>}

              {!isUnassigned && (
                <div className="tabs-row" style={{ marginTop: 6 }}>
                  <button
                    className={`tab-btn ${detailTab === 'messages' ? 'active' : ''}`}
                    onClick={() => setDetailTab('messages')}
                  >
                    <Inbox size={13} /> 連絡 ({projMessages.length})
                  </button>
                  <button
                    className={`tab-btn ${detailTab === 'tasks' ? 'active' : ''}`}
                    onClick={() => setDetailTab('tasks')}
                  >
                    <CheckSquare size={13} /> タスク ({approvedTasks.length}
                    {pendingTasks.length > 0 ? ` + 承認待ち${pendingTasks.length}` : ''})
                  </button>
                  <button
                    className={`tab-btn ${detailTab === 'ai_runs' ? 'active' : ''}`}
                    onClick={() => setDetailTab('ai_runs')}
                  >
                    <Sparkles size={13} /> AI作業 ({projRuns.length})
                  </button>
                </div>
              )}
            </div>

            {loadingDetail && <div className="small muted">読み込み中…</div>}

            {/* タブ1：連絡 */}
            {detailTab === 'messages' && (
              <div className="ai-result-stack">
                {projMessages.length === 0 ? (
                  <div className="card">
                    <p className="small muted" style={{ margin: 0 }}>
                      このプロジェクトに振り分けられた連絡はまだありません。受信箱の連絡詳細から振り分けできます。
                    </p>
                  </div>
                ) : (
                  projMessages.map((m) => (
                    <button key={m.id} className="message-card" onClick={() => onOpenMessageInInbox(m)}>
                      <div className="card-top-row">
                        <span className={`provider-pill provider-${m.provider}`}>{m.provider.toUpperCase()}</span>
                        <span className="tiny muted">{formatLocalTime(m.occurred_at)}</span>
                      </div>
                      <div className="card-conv-name">{m.conversation_name}</div>
                      <div className="small muted">{m.sender_name}</div>
                      <div className="card-excerpt">{m.body}</div>
                    </button>
                  ))
                )}
                {selectedProject && projMsgTotal > projMessages.length && (
                  <div style={{ textAlign: 'center', paddingTop: 6 }}>
                    <span className="tiny muted" style={{ marginRight: 8 }}>
                      全 {projMsgTotal} 件中 {projMessages.length} 件を表示
                    </span>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        const res = await client.getMessages({
                          tab: 'all',
                          projectId: selectedProject.id,
                          limit: 50,
                          offset: projMessages.length,
                        });
                        setProjMessages((prev) => [...prev, ...res.messages]);
                        setProjMsgTotal(res.total_count ?? projMessages.length + res.messages.length);
                      }}
                    >
                      さらに読み込む
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* タブ2：タスク */}
            {detailTab === 'tasks' && (
              <div className="ai-result-stack">
                {/* 新規タスク作成 */}
                <form className="card" onSubmit={handleCreateTask}>
                  <div className="section-label">新しいタスクを追加</div>
                  <div className="task-add-grid">
                    <input
                      className="input"
                      placeholder="タスク名を入力…"
                      value={taskTitle}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      required
                    />
                    <select
                      className="select"
                      value={taskAssigneeType}
                      onChange={(e) => {
                        const v = e.target.value as 'human' | 'ai';
                        setTaskAssigneeType(v);
                        setTaskAssigneeLabel(v === 'ai' ? 'RelayDesk AI' : '自分');
                      }}
                    >
                      <option value="human">担当: 人</option>
                      <option value="ai">担当: AI</option>
                    </select>
                    <input
                      className="input"
                      placeholder="担当名"
                      value={taskAssigneeLabel}
                      onChange={(e) => setTaskAssigneeLabel(e.target.value)}
                    />
                    <input
                      type="datetime-local"
                      className="input"
                      value={taskDueLocal}
                      onChange={(e) => setTaskDueLocal(e.target.value)}
                      aria-label="期限"
                    />
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Plus size={14} /> 追加
                    </button>
                  </div>
                </form>

                {/* AI提案の承認待ちタスク */}
                {pendingTasks.length > 0 && (
                  <section className="card" style={{ borderColor: '#f59e0b', background: '#fffbeb' }}>
                    <div className="row-gap">
                      <Sparkles size={16} className="star-icon" />
                      <h4 style={{ margin: 0 }}>AI提案タスク（承認待ち {pendingTasks.length}件）</h4>
                    </div>
                    <p className="tiny muted" style={{ margin: 0 }}>
                      AIが自動抽出した候補です。承認すると正式なタスクへ昇格します。
                    </p>
                    <div className="ai-result-stack">
                      {pendingTasks.map((t) => (
                        <div key={t.id} className="task-row">
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="row-gap" style={{ flexWrap: 'wrap' }}>
                              <span className="badge badge-warn">AI提案・承認待ち</span>
                              <strong>{t.title}</strong>
                            </div>
                            {t.detail && <div className="tiny muted">{t.detail}</div>}
                            <div className="row-gap tiny muted" style={{ marginTop: 4, flexWrap: 'wrap' }}>
                              <span>
                                {t.assignee_type === 'ai' ? <Bot size={11} /> : <User size={11} />} {t.assignee_label}
                              </span>
                              <span>
                                <Clock size={11} /> {formatEpochJst(t.due_at)}
                              </span>
                            </div>
                          </div>
                          <div className="row-gap">
                            <button
                              className="btn btn-success btn-sm"
                              onClick={() => handleTaskUpdate(t.id, { approval_status: 'approved' })}
                            >
                              <Check size={13} /> 承認
                            </button>
                            <button
                              className="btn btn-ghost btn-sm text-err"
                              onClick={() => handleTaskUpdate(t.id, { approval_status: 'rejected' })}
                            >
                              <X size={13} /> 却下
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* todo / doing / done グループ表示 */}
                {groups.map((g) => {
                  const items = approvedTasks.filter((t) => t.status === g.key);
                  return (
                    <section key={g.key} className="card">
                      <div className="row-between">
                        <h4 style={{ margin: 0 }}>{g.label}</h4>
                        <span className="badge badge-neutral">{items.length}件</span>
                      </div>
                      {items.length === 0 ? (
                        <div className="tiny muted">該当タスクなし</div>
                      ) : (
                        <div className="ai-result-stack">
                          {items.map((t) => (
                            <div key={t.id} className="task-row">
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div className="row-gap" style={{ flexWrap: 'wrap' }}>
                                  <strong style={{ textDecoration: t.status === 'done' ? 'line-through' : 'none' }}>
                                    {t.title}
                                  </strong>
                                  {t.created_by === 'ai' && <span className="badge badge-preview">AI生成</span>}
                                  {t.source_message_id && <span className="badge badge-neutral">連絡起点</span>}
                                </div>
                                {t.detail && <div className="tiny muted">{t.detail}</div>}
                                <div className="row-gap tiny muted" style={{ marginTop: 4, flexWrap: 'wrap' }}>
                                  <span>
                                    {t.assignee_type === 'ai' ? <Bot size={11} /> : <User size={11} />} {t.assignee_label}
                                  </span>
                                  <span>
                                    <Clock size={11} /> {formatEpochJst(t.due_at)}
                                  </span>
                                </div>
                              </div>
                              <div className="row-gap">
                                <select
                                  className="select"
                                  value={t.status}
                                  onChange={(e) =>
                                    handleTaskUpdate(t.id, { status: e.target.value as 'todo' | 'doing' | 'done' })
                                  }
                                  aria-label="タスク状態"
                                >
                                  <option value="todo">todo</option>
                                  <option value="doing">doing</option>
                                  <option value="done">done</option>
                                </select>
                                <button
                                  className="icon-btn text-err"
                                  onClick={() => handleTaskDelete(t.id)}
                                  aria-label="削除"
                                >
                                  <Trash2 size={15} />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}

            {/* タブ3：AI作業履歴 */}
            {detailTab === 'ai_runs' && (
              <div className="ai-result-stack">
                {projRuns.length === 0 ? (
                  <div className="card">
                    <p className="small muted" style={{ margin: 0 }}>
                      このプロジェクトに紐づく AI 実行記録はまだありません。連絡を振り分けて「AIで整理」するか、「AIに相談」でプロジェクトを指定して依頼するとここに記録されます。
                    </p>
                  </div>
                ) : (
                  projRuns.map((run) => (
                    <section key={run.id} className="card ai-card">
                      <div className="row-between">
                        <div className="row-gap">
                          <Sparkles size={15} className="accent-icon" />
                          <strong>{run.summary?.organize?.summary || run.summary?.triage?.one_line_summary || run.id}</strong>
                        </div>
                        <span className={`badge ${run.status === 'completed' ? 'badge-ok' : 'badge-warn'}`}>
                          {run.status}
                        </span>
                      </div>
                      <div className="tiny muted">実行日時: {formatLocalTime(run.updated_at)}</div>
                      {run.steps && run.steps.length > 0 && (
                        <div className="trace-list">
                          {run.steps.map((st) => (
                            <div key={st.id} className="trace-row">
                              <span className="badge badge-neutral">{ROLE_LABELS[st.role] || st.role}</span>
                              <span className="mono small">
                                {st.provider} / {st.model}
                              </span>
                              <span className={`small ${st.status === 'completed' ? 'text-ok' : 'text-err'}`}>
                                {st.status === 'completed' ? '完了' : `失敗(${st.error_code})`}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
