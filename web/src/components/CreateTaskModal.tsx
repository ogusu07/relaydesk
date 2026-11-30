import React, { useState } from 'react';
import { CheckSquare, X } from 'lucide-react';
import type { Project } from '../types';

interface Props {
  initialTitle: string;
  initialDetail?: string;
  initialProjectId?: string | null;
  initialDueIso?: string | null;
  projects: Project[];
  onSubmit: (payload: {
    title: string;
    detail: string;
    project_id: string | null;
    assignee_type: 'human' | 'ai';
    assignee_label: string;
    due_at: number | null;
  }) => Promise<void>;
  onClose: () => void;
}

function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const CreateTaskModal: React.FC<Props> = ({
  initialTitle,
  initialDetail = '',
  initialProjectId = null,
  initialDueIso = null,
  projects,
  onSubmit,
  onClose,
}) => {
  const [title, setTitle] = useState(initialTitle);
  const [detail, setDetail] = useState(initialDetail);
  const [projectId, setProjectId] = useState<string>(initialProjectId || '');
  const [assigneeType, setAssigneeType] = useState<'human' | 'ai'>('human');
  const [assigneeLabel, setAssigneeLabel] = useState('自分');
  const [dueLocal, setDueLocal] = useState(isoToLocalInput(initialDueIso));
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      const dueMs = dueLocal ? new Date(dueLocal).getTime() : null;
      await onSubmit({
        title: title.trim(),
        detail: detail.trim(),
        project_id: projectId || null,
        assignee_type: assigneeType,
        assignee_label: assigneeLabel.trim() || (assigneeType === 'ai' ? 'AI' : '自分'),
        due_at: dueMs && !Number.isNaN(dueMs) ? dueMs : null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="modal-header">
          <div className="row-gap">
            <CheckSquare size={18} className="accent-icon" />
            <h3>連絡からタスクを作成</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={18} />
          </button>
        </div>

        <div className="login-field">
          <label className="small muted">タスク名 *</label>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required />
        </div>

        <div className="login-field">
          <label className="small muted">プロジェクト</label>
          <select className="select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">未分類</option>
            {projects
              .filter((p) => p.status === 'active')
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </div>

        <div className="two-col-compact">
          <div className="login-field">
            <label className="small muted">担当種別</label>
            <select
              className="select"
              value={assigneeType}
              onChange={(e) => {
                const v = e.target.value as 'human' | 'ai';
                setAssigneeType(v);
                setAssigneeLabel(v === 'ai' ? 'RelayDesk AI' : '自分');
              }}
            >
              <option value="human">人</option>
              <option value="ai">AI</option>
            </select>
          </div>
          <div className="login-field">
            <label className="small muted">担当名</label>
            <input className="input" value={assigneeLabel} onChange={(e) => setAssigneeLabel(e.target.value)} />
          </div>
        </div>

        <div className="login-field">
          <label className="small muted">期限（JST・任意）</label>
          <input type="datetime-local" className="input" value={dueLocal} onChange={(e) => setDueLocal(e.target.value)} />
        </div>

        <div className="login-field">
          <label className="small muted">詳細メモ</label>
          <textarea className="textarea" rows={2} value={detail} onChange={(e) => setDetail(e.target.value)} />
        </div>

        <div className="row-between">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            キャンセル
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving || !title.trim()}>
            {saving ? '作成中…' : 'タスクを登録'}
          </button>
        </div>
      </form>
    </div>
  );
};
