import React, { useState } from 'react';
import { Lock, Sparkles } from 'lucide-react';
import { client, getServerConfig, saveServerConfig } from '../api/client';

interface Props {
  onAuthenticated: () => Promise<void>;
}

export const LoginScreen: React.FC<Props> = ({ onAuthenticated }) => {
  const existing = getServerConfig();
  const [token, setToken] = useState(existing.apiToken || '');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setLoading(true);
    setError('');
    try {
      const cfg = { serverUrl: existing.serverUrl || '', apiToken: token.trim() };
      const check = await client.testServerConnection(cfg);
      if (!check.ok) {
        setError(check.error || 'ログインに失敗しました');
        return;
      }
      saveServerConfig(cfg);
      await onAuthenticated();
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={handleSubmit}>
        <div className="row-gap" style={{ justifyContent: 'center' }}>
          <div className="brand-icon">
            <Sparkles size={20} />
          </div>
          <h1 style={{ margin: 0, fontSize: 20 }}>RelayDesk ログイン</h1>
        </div>
        <p id="login-desc" className="small muted" style={{ textAlign: 'center', margin: 0 }}>
          個人用クラウド受信箱へ接続します。一度ログインすると端末に保存されます。
        </p>

        <div className="login-field">
          <label htmlFor="relaydesk-token" className="small muted">
            API トークン
          </label>
          <input
            id="relaydesk-token"
            type="password"
            className="input"
            placeholder="rdk_..."
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-describedby="login-desc"
            aria-invalid={Boolean(error)}
            autoFocus
            required
          />
        </div>

        {error && (
          <div className="warn-banner small" role="alert" aria-live="polite">
            {error}
          </div>
        )}

        <button type="submit" className="btn btn-primary" disabled={loading}>
          <Lock size={15} /> {loading ? '認証中…' : 'ログインして受信箱を開く'}
        </button>

        <div className="info-banner small" style={{ lineHeight: 1.6 }}>
          別端末を追加する場合は、ログイン済み端末の「連携設定」から<strong>スマホ用ワンタップリンク</strong>を開くと入力不要で接続できます。
        </div>

        <details className="small muted">
          <summary style={{ cursor: 'pointer' }}>管理者向け：トークンの確認・再発行方法</summary>
          <p className="tiny" style={{ marginTop: 6, lineHeight: 1.6 }}>
            ローカルの <code>server/.env</code>（<code>DEMO_API_TOKEN</code>）、または Cloudflare Workers の Secrets（
            <code>wrangler secret put DEMO_API_TOKEN</code>）で設定した値を使用します。
          </p>
        </details>
      </form>
    </div>
  );
};
