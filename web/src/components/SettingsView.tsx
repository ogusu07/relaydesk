import React, { useState } from 'react';
import {
  Bell,
  Cpu,
  MonitorOff,
  MonitorCheck,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { Connector, ImportanceRule, UserProfile } from '../types';
import { formatLocalTime } from './MessageDetail';

interface Props {
  user: UserProfile | null;
  connectors: Connector[];
  rules: ImportanceRule[];
  mode: 'live' | 'demo';
  onUpdateConnector: (id: string, patch: Partial<Connector>) => Promise<void>;
  onDeleteConnectorData: (id: string) => Promise<void>;
  onTogglePcSleep: (stopPc: boolean) => Promise<void>;
  onAddRule: (rule: Omit<ImportanceRule, 'id' | 'enabled'>) => Promise<void>;
  onDeleteRule: (id: string) => Promise<void>;
  onUpdateUser: (patch: Partial<UserProfile>) => Promise<void>;
  onResetDemo: () => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  running: { label: '稼働中', cls: 'badge-ok' },
  delayed: { label: '遅延', cls: 'badge-warn' },
  stopped: { label: '停止', cls: 'badge-danger' },
  reconnect_required: { label: '要再接続', cls: 'badge-danger' },
};

export const SettingsView: React.FC<Props> = ({
  user,
  connectors,
  rules,
  mode,
  onUpdateConnector,
  onDeleteConnectorData,
  onTogglePcSleep,
  onAddRule,
  onDeleteRule,
  onUpdateUser,
  onResetDemo,
}) => {
  const [ruleType, setRuleType] = useState<'sender' | 'group' | 'mention'>('sender');
  const [pattern, setPattern] = useState('');
  const [label, setLabel] = useState('');
  const [pushStatus, setPushStatus] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );

  const pcStopped = connectors.some(
    (c) => c.ingest_method === 'windows_os_notification' && c.status === 'stopped'
  );

  const handleRequestPush = async () => {
    if (typeof Notification === 'undefined') {
      setPushStatus('unsupported');
      return;
    }
    const perm = await Notification.requestPermission();
    setPushStatus(perm);
    if (perm === 'granted' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      reg.showNotification('重要な連絡があります', {
        body: 'ロック画面プライバシー保護が有効です（本文は表示されません）',
        icon: './icon.svg',
      });
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pattern.trim()) return;
    await onAddRule({ rule_type: ruleType, pattern: pattern.trim(), label: label.trim() || pattern.trim() });
    setPattern('');
    setLabel('');
  };

  const toggleProvider = (conn: Connector, provider: string) => {
    const exists = conn.allowed_ai_providers.includes(provider);
    const next = exists
      ? conn.allowed_ai_providers.filter((p) => p !== provider)
      : [...conn.allowed_ai_providers, provider];
    onUpdateConnector(conn.id, { allowed_ai_providers: next });
  };

  return (
    <div className="settings-container">
      <div className="settings-header">
        <div>
          <h2>連携設定・通知・AI管理</h2>
          <p className="small muted">
            取得範囲、稼働状態、重要ルール、iPhone通知、連絡元ごとのAI送信許可（既定オフ）を管理します。
          </p>
        </div>
        <div className="row-gap">
          <button
            className={`btn btn-sm ${pcStopped ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => onTogglePcSleep(!pcStopped)}
          >
            {pcStopped ? <MonitorCheck size={14} /> : <MonitorOff size={14} />}
            {pcStopped ? 'PC復帰をシミュレート' : 'PC停止をシミュレート (A4)'}
          </button>
          {mode === 'demo' && (
            <button className="btn btn-secondary btn-sm" onClick={onResetDemo}>
              <RefreshCw size={14} /> デモ初期化
            </button>
          )}
        </div>
      </div>

      {/* 連携元一覧 */}
      <section className="card">
        <div className="card-header">
          <h3>連携している連絡元・アカウント</h3>
          <span className="tiny muted">AI送信は連絡元単位で明示的に許可します</span>
        </div>

        <div className="connector-grid">
          {connectors.map((c) => {
            const st = STATUS_BADGE[c.status] || STATUS_BADGE.running;
            return (
              <div key={c.id} className="connector-card">
                <div className="row-between">
                  <div className="row-gap">
                    <span className={`provider-pill provider-${c.provider}`}>{c.provider.toUpperCase()}</span>
                    <strong>{c.account_label}</strong>
                  </div>
                  <span className={`badge ${st.cls}`}>{st.label}</span>
                </div>

                <p className="small muted">{c.scope_description}</p>

                {c.status_reason && <div className="warn-banner tiny">{c.status_reason}</div>}

                <div className="tiny muted row-between">
                  <span>最終取得: {formatLocalTime(c.last_sync_at)}</span>
                  <span>
                    経路: {c.ingest_method === 'gmail_api' ? 'Gmail OAuth API' : 'Windows OS通知リスナー'}
                  </span>
                </div>

                <div className="connector-controls">
                  <label className="toggle-label small">
                    <input
                      type="checkbox"
                      checked={c.ai_enabled === 1}
                      onChange={(e) => onUpdateConnector(c.id, { ai_enabled: e.target.checked ? 1 : 0 })}
                    />
                    AI自動処理を有効化
                  </label>

                  <div className="provider-checks tiny">
                    <span className="muted">送信許可AI:</span>
                    {['openai', 'gemini', 'claude'].map((p) => (
                      <label key={p} className="chip-check">
                        <input
                          type="checkbox"
                          checked={c.allowed_ai_providers.includes(p)}
                          onChange={() => toggleProvider(c, p)}
                        />
                        {p}
                      </label>
                    ))}
                  </div>
                </div>

                <div className="row-between" style={{ marginTop: 8 }}>
                  {c.status === 'reconnect_required' ? (
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => onUpdateConnector(c.id, { status: 'running', status_reason: '' })}
                    >
                      再接続する
                    </button>
                  ) : (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        onUpdateConnector(c.id, {
                          status: 'reconnect_required',
                          status_reason: 'アクセス権限の失効をシミュレート（他の連携と既存受信箱は継続利用可）',
                        })
                      }
                    >
                      権限失効テスト
                    </button>
                  )}

                  <button
                    className="btn btn-ghost btn-sm text-err"
                    onClick={() => {
                      if (window.confirm(`${c.account_label} の連携を解除し、取り込み済み連絡を削除しますか？`)) {
                        onDeleteConnectorData(c.id);
                      }
                    }}
                  >
                    <Trash2 size={13} /> 連携解除＆データ削除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 重要ルール */}
      <section className="card">
        <div className="card-header">
          <h3>重要ルール設定（ユーザー設定優先）</h3>
          <span className="tiny muted">AIの推定より優先され、上書きされません</span>
        </div>

        <form className="rule-form" onSubmit={handleAddRule}>
          <select
            className="select"
            value={ruleType}
            onChange={(e) => setRuleType(e.target.value as 'sender' | 'group' | 'mention')}
          >
            <option value="sender">送信者</option>
            <option value="group">グループ / 会話名</option>
            <option value="mention">メンション / キーワード</option>
          </select>
          <input
            className="input"
            placeholder="一致キーワード（例: 田中, 請求）"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            required
          />
          <input
            className="input"
            placeholder="表示ラベル（任意）"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-sm">
            <Plus size={14} /> 追加
          </button>
        </form>

        <div className="rules-list">
          {rules.map((r) => (
            <div key={r.id} className="rule-row">
              <div className="row-gap">
                <span className="badge badge-neutral">
                  {r.rule_type === 'sender' ? '送信者' : r.rule_type === 'group' ? '会話' : 'キーワード'}
                </span>
                <strong>{r.label}</strong>
                <span className="muted small">({r.pattern})</span>
              </div>
              <button className="icon-btn text-err" onClick={() => onDeleteRule(r.id)} aria-label="削除">
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* iPhone Web Push & プライバシー */}
      <div className="settings-two-col">
        <section className="card">
          <div className="row-gap">
            <Bell size={17} className="accent-icon" />
            <h3>スマホ通知（iPhone PWA / Web Push）</h3>
          </div>
          <p className="small muted">
            iPhoneではSafariの共有メニューから<strong>「ホーム画面に追加」</strong>したPWAとして開くと、Web Push通知を受け取れます。ロック画面通知には本文を含めず「重要な連絡があります」と表示します。
          </p>
          <div className="row-between">
            <span className="small">現在の通知権限: <strong>{pushStatus}</strong></span>
            <button className="btn btn-primary btn-sm" onClick={handleRequestPush}>
              通知を許可 / テスト表示
            </button>
          </div>
        </section>

        <section className="card">
          <div className="row-gap">
            <Cpu size={17} className="accent-icon" />
            <h3>AI利用上限とプライバシー</h3>
          </div>
          {user && (
            <div className="budget-grid small">
              <div className="row-between">
                <span className="muted">今月の見積利用額</span>
                <strong>${user.monthly_spend_usd.toFixed(4)} / ${user.monthly_budget_usd.toFixed(2)}</strong>
              </div>
              <div className="row-between">
                <span className="muted">1ジョブ上限（最大3工程・4回呼出）</span>
                <strong>${user.job_budget_usd.toFixed(2)}</strong>
              </div>
              <label className="toggle-label" style={{ marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={user.ai_third_party_consent === 1}
                  onChange={(e) => onUpdateUser({ ai_third_party_consent: e.target.checked ? 1 : 0 })}
                />
                許可したAI事業者への必要最小限の転送に同意（API学習オプトアウト設定済み）
              </label>
              <div className="row-gap tiny muted" style={{ marginTop: 4 }}>
                <ShieldCheck size={14} />
                <span>AIには外部返信・アカウント変更・URL取得の権限を一切付与していません</span>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
