import React, { useState } from 'react';
import { Clock, X } from 'lucide-react';

interface Props {
  onSelect: (isoUtc: string) => void;
  onClose: () => void;
}

export const SnoozeModal: React.FC<Props> = ({ onSelect, onClose }) => {
  const defaultLocal = new Date(Date.now() + 2 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const toLocalInput = (d: Date) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

  const [customValue, setCustomValue] = useState(toLocalInput(defaultLocal));

  const presets = [
    { label: '1時間後', getIso: () => new Date(Date.now() + 60 * 60_000).toISOString() },
    { label: '3時間後', getIso: () => new Date(Date.now() + 3 * 60 * 60_000).toISOString() },
    {
      label: '明日の朝 9:00',
      getIso: () => {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        d.setHours(9, 0, 0, 0);
        return d.toISOString();
      },
    },
  ];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row-gap">
            <Clock size={18} />
            <h3>「あとで」再表示日時を指定</h3>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={18} />
          </button>
        </div>
        <p className="muted small">
          指定時刻になると自動で「要対応」へ戻り、通知許可済み端末へ再通知します（内部はUTC保存、画面は端末のタイムゾーンで表示）。
        </p>

        <div className="preset-grid">
          {presets.map((p) => (
            <button key={p.label} className="btn btn-secondary" onClick={() => onSelect(p.getIso())}>
              {p.label}
            </button>
          ))}
        </div>

        <div className="custom-snooze">
          <label className="small muted">任意の日時</label>
          <input
            type="datetime-local"
            value={customValue}
            onChange={(e) => setCustomValue(e.target.value)}
            className="input"
          />
          <button
            className="btn btn-primary"
            onClick={() => {
              const dt = new Date(customValue);
              if (!Number.isNaN(dt.getTime())) onSelect(dt.toISOString());
            }}
          >
            この日時で「あとで」に設定
          </button>
        </div>
      </div>
    </div>
  );
};
