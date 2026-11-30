import React, { useState } from 'react';
import {
  Bell,
  Cpu,
  ExternalLink,
  MonitorCheck,
  MonitorOff,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { client, getServerConfig, saveServerConfig } from '../api/client';
import type { Connector, ImportanceRule, UserProfile } from '../types';
import { formatLocalTime } from './MessageDetail';

interface Props {
  user: UserProfile | null;
  connectors: Connector[];
  rules: ImportanceRule[];
  mode: 'live' | 'demo';
  vapidPublicKey: string;
  liveProviders: Record<string, boolean>;
  onUpdateConnector: (id: string, patch: Partial<Connector>) => Promise<void>;
  onDeleteConnectorData: (id: string) => Promise<void>;
  onTogglePcSleep: (stopPc: boolean) => Promise<void>;
  onAddRule: (rule: Omit<ImportanceRule, 'id' | 'enabled'>) => Promise<void>;
  onDeleteRule: (id: string) => Promise<void>;
  onUpdateUser: (patch: Partial<UserProfile>) => Promise<void>;
  onResetDemo: () => void;
  onServerConfigChanged: () => Promise<void>;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  running: { label: '稼働中', cls: 'badge-ok' },
  delayed: { label: '遅延', cls: 'badge-warn' },
  stopped: { label: '停止', cls: 'badge-danger' },
  reconnect_required: { label: '要再接続', cls: 'badge-danger' },
};

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

export const SettingsView: React.FC<Props> = ({
  user,
  connectors,
  rules,
  mode,
  vapidPublicKey,
  liveProviders,
  onUpdateConnector,
  onDeleteConnectorData,
  onTogglePcSleep,
  onAddRule,
  onDeleteRule,
  onUpdateUser,
  onResetDemo,
  onServerConfigChanged,
}) => {
  const [ruleType, setRuleType] = useState<'sender' | 'group' | 'mention'>('sender');
  const [pattern, setPattern] = useState('');
  const [label, setLabel] = useState('');
  const [pushStatus, setPushStatus] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );
  const [pushMessage, setPushMessage] = useState('');

  const initialCfg = getServerConfig();
  const [serverUrl, setServerUrl] = useState(initialCfg.serverUrl);
  const [apiToken, setApiToken] = useState(initialCfg.apiToken);
  const [connFeedback, setConnFeedback] = useState('');

  const pcStopped = connectors.some(
    (c) => c.ingest_method === 'windows_os_notification' && c.status === 'stopped'
  );

  const handleSaveServer = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnFeedback('接続確認中…');
    const isGitHubPages = window.location.hostname.endsWith('github.io');
    if (!serverUrl.trim() && isGitHubPages) {
      saveServerConfig({ serverUrl: '', apiToken: '' });
      setConnFeedback('デモモードに戻しました');
      await onServerConfigChanged();
      return;
    }
    const res = await client.testServerConnection({ serverUrl, apiToken });
    if (!res.ok) {
      setConnFeedback(`接続失敗: ${res.error}`);
      return;
    }
    saveServerConfig({ serverUrl, apiToken });
    setConnFeedback('本番サーバーへ接続しました！');
    await onServerConfigChanged();
  };

  const handleRequestPush = async () => {
    if (typeof Notification === 'undefined') {
      setPushStatus('unsupported');
      return;
    }
    const perm = await Notification.requestPermission();
    setPushStatus(perm);
    if (perm === 'granted' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      if (mode === 'live' && vapidPublicKey && 'pushManager' in reg) {
        try {
          const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as BufferSource,
          });
          await client.registerPushSubscription(sub, navigator.userAgent.includes('iPhone') ? 'iPhone PWA' : 'Windows Browser');
          setPushMessage('サーバーへのWeb Push購読登録が完了しました');
        } catch (err) {
          setPushMessage(`Push購読登録エラー: ${(err as Error).message}`);
        }
      }
      reg.showNotification('重要な連絡があります', {
        body: 'ロック画面プライバシー保護が有効です（本文は表示されません）',
        icon: './icon.svg',
      });
    }
  };

  const handleGmailOAuth = async (connectorId: string) => {
    if (mode === 'demo') {
      window.alert('本番バックエンドに接続すると、Google OAuth2 認可画面が開きます。');
      return;
    }
    try {
      const { authUrl } = await client.startGmailOAuth(connectorId);
      window.open(authUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      window.alert(`Gmail OAuth開始エラー: ${(err as Error).message}`);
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

      {/* 本番バックエンド接続設定 */}
      <section className="card">
        <div className="card-header">
          <div className="row-gap">
            <Server size={17} className="accent-icon" />
            <h3>本番サーバー接続設定</h3>
          </div>
          <span className={`badge ${mode === 'live' ? 'badge-ok' : 'badge-neutral'}`}>
            {mode === 'live' ? 'Live サーバー接続中' : 'デモモード（ブラウザ内データ）'}
          </span>
        </div>
        <p className="small muted">
          デプロイした RelayDesk サーバーのURLとAPIトークンを設定すると、このPWAからそのまま実データ同期・実AI・Gmail連携・Web Pushを利用できます（空欄で保存するとデモモードへ戻ります）。
        </p>
        <form className="server-form" onSubmit={handleSaveServer}>
          <input
            className="input"
            placeholder="サーバーURL（同一ドメインなら空欄でOK）"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
          />
          <input
            className="input"
            type="password"
            placeholder="APIトークン (rdk_...)"
            value={apiToken}
            onChange={(e) => setApiToken(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-sm">
            接続テスト＆保存
          </button>
        </form>
        {connFeedback && <div className="small muted">{connFeedback}</div>}
        {mode === 'live' && (
          <div className="row-between" style={{ paddingTop: 6, borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
            <span className="tiny muted">
              スマホ（iPhone）へは5分間・1回限りの安全なワンタップ接続リンクを発行できます
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                try {
                  const link = await client.createPairingUrl();
                  await navigator.clipboard.writeText(link);
                  setConnFeedback('スマホ用ワンタップ接続リンク（5分間有効・1回限り）をコピーしました');
                } catch (err) {
                  setConnFeedback(`リンク発行エラー: ${(err as Error).message}`);
                }
              }}
            >
              スマホ用ワンタップリンクを発行＆コピー
            </button>
          </div>
        )}
        {mode === 'live' && (
          <div className="row-gap tiny muted" style={{ flexWrap: 'wrap' }}>
            <span>稼働中の実AI:</span>
            <span className={`badge ${liveProviders.cloudflare ? 'badge-ok' : 'badge-neutral'}`}>
              Cloudflare Workers AI {liveProviders.cloudflare ? '稼働中' : '未設定'}
            </span>
            <span className={`badge ${liveProviders.openai ? 'badge-ok' : 'badge-neutral'}`}>
              OpenAI {liveProviders.openai ? '実API' : '未設定'}
            </span>
            <span className={`badge ${liveProviders.gemini ? 'badge-ok' : 'badge-neutral'}`}>
              Gemini {liveProviders.gemini ? '実API' : '未設定'}
            </span>
          </div>
        )}
      </section>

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
                    経路:{' '}
                    {c.ingest_method === 'gmail_api'
                      ? 'Gmail OAuth API'
                      : c.ingest_method === 'official_api'
                        ? 'LINE公式 Webhook API'
                        : 'Windows OS通知リスナー'}
                  </span>
                </div>

                {c.id === 'conn-line-bot' && (
                  <div className="info-banner tiny row-between">
                    <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      Webhook: {(serverUrl || window.location.origin)}/api/webhooks/line
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => navigator.clipboard.writeText(`${serverUrl || window.location.origin}/api/webhooks/line`)}
                    >
                      コピー
                    </button>
                  </div>
                )}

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
                    {['cloudflare', 'openai', 'gemini', 'claude'].map((p) => (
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
                  <div className="row-gap">
                    {c.provider === 'gmail' && (
                      <>
                        <button className="btn btn-outline btn-sm" onClick={() => handleGmailOAuth(c.id)}>
                          <ExternalLink size={12} /> Google認可
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={async () => {
                            const r = await client.syncConnector(c.id);
                            window.alert(
                              r.error
                                ? `同期エラー: ${r.error}`
                                : r.skipped
                                  ? 'まだGoogle認可が完了していません。「Google認可」から接続してください。'
                                  : `同期完了: 新着 ${r.synced || 0} 件`
                            );
                            await onServerConfigChanged();
                          }}
                        >
                          <RefreshCw size={12} /> 今すぐ同期
                        </button>
                      </>
                    )}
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
                  </div>

                  <button
                    className="btn btn-ghost btn-sm text-err"
                    onClick={() => {
                      if (window.confirm(`${c.account_label} の連携を解除し、取り込み済み連絡を削除しますか？`)) {
                        onDeleteConnectorData(c.id);
                      }
                    }}
                  >
                    <Trash2 size={13} /> 解除＆削除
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
              通知を許可 / 購読登録
            </button>
          </div>
          {pushMessage && <div className="tiny text-ok">{pushMessage}</div>}
        </section>

        <section className="card">
          <div className="row-gap">
            <Cpu size={17} className="accent-icon" />
            <h3>AI利用上限とプライバシー</h3>
          </div>
          {user && (
            <div className="budget-grid small">
              <div className="row-between">
                <span className="muted">今月の利用額</span>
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
