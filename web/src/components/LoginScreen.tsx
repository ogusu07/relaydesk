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
          <h2 style={{ margin: 0 }}>RelayDesk ログイン</h2>
        </div>
        <p className="small muted" style={{ textAlign: 'center', margin: 0 }}>
          個人用クラウド受信箱（Cloudflare Workers + D1）へ接続するため、APIトークンを入力してください。一度ログインすると端末に保存されます。
        </p>

        <div className="login-field">
          <label className="small muted">API トークン</label>
          <input
            type="password"
            className="input"
            placeholder="rdk_..."
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoFocus
            required
          />
        </div>

        {error && <div className="warn-banner small">{error}</div>}

        <button type="submit" className="btn btn-primary" disabled={loading}>
          <Lock size={15} /> {loading ? '認証中…' : 'ログインして受信箱を開く'}
        </button>
      </form>
    </div>
  );
};
