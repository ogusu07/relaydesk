import { demoStore } from '../data/demoStore';
import type {
  AiJob,
  Connector,
  ConsultThread,
  ImportanceRule,
  MessageCounts,
  MessageItem,
  Project,
  TaskItem,
  UserMessageStatus,
  UserProfile,
} from '../types';

const CONN_CONFIG_KEY = 'relaydesk_server_config_v1';

export interface ServerConnectionConfig {
  serverUrl: string; // 空文字なら同一オリジン(/api)またはデモモード
  apiToken: string;
}

export function getServerConfig(): ServerConnectionConfig {
  try {
    const raw = localStorage.getItem(CONN_CONFIG_KEY);
    if (raw) return JSON.parse(raw) as ServerConnectionConfig;
  } catch {
    // ignore
  }
  return { serverUrl: '', apiToken: '' };
}

export function saveServerConfig(cfg: ServerConnectionConfig) {
  const normalized: ServerConnectionConfig = {
    serverUrl: cfg.serverUrl.trim().replace(/\/+$/, ''),
    apiToken: cfg.apiToken.trim(),
  };
  localStorage.setItem(CONN_CONFIG_KEY, JSON.stringify(normalized));
  mode = 'unknown';
}

/**
 * URLパラメータ (?pair=<code> または ?server=...&token=...) からワンタップ自動接続し、
 * セキュリティのためブラウザ履歴・URLバーから即座に除去する。
 */
export async function applyPairingFromUrl(): Promise<boolean> {
  try {
    const url = new URL(window.location.href);
    const pairCode = url.searchParams.get('pair');
    const server = url.searchParams.get('server');
    const token = url.searchParams.get('token');

    if (pairCode) {
      const base = (server || '').trim().replace(/\/+$/, '');
      url.searchParams.delete('pair');
      url.searchParams.delete('server');
      window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
      const res = await fetch(`${base}/api/auth/exchange-pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode }),
      });
      if (res.ok) {
        const data = (await res.json()) as { token: string };
        saveServerConfig({ serverUrl: base, apiToken: data.token });
        return true;
      }
      return false;
    }

    if (server || token) {
      saveServerConfig({ serverUrl: server || '', apiToken: token || '' });
      url.searchParams.delete('server');
      url.searchParams.delete('token');
      window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function buildPairingUrl(code?: string): string {
  const cfg = getServerConfig();
  const base = `${window.location.origin}${window.location.pathname}`;
  const sp = new URLSearchParams();
  if (cfg.serverUrl) sp.set('server', cfg.serverUrl);
  if (code) {
    sp.set('pair', code);
    return `${base}?${sp.toString()}`;
  }
  if (cfg.apiToken) sp.set('token', cfg.apiToken);
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

let mode: 'unknown' | 'live' | 'demo' = 'unknown';

function buildApiUrl(path: string): string {
  const cfg = getServerConfig();
  if (cfg.serverUrl) return `${cfg.serverUrl}${path}`;
  return path;
}

async function detectMode(): Promise<'live' | 'demo'> {
  if (mode !== 'unknown') return mode;
  const cfg = getServerConfig();

  // UI#2: GitHub Pages 静的ホスティングでサーバー未設定のときのみデモモード。
  // 本番ドメイン（workers.dev / localhost等）では通信障害時に勝手にデモへ切り替えない。
  if (!cfg.serverUrl && window.location.hostname.endsWith('github.io')) {
    mode = 'demo';
    return mode;
  }
  mode = 'live';
  return mode;
}

export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized');
    this.name = 'UnauthorizedError';
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const cfg = getServerConfig();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (cfg.apiToken) {
    headers.Authorization = `Bearer ${cfg.apiToken}`;
  }
  const res = await fetch(buildApiUrl(path), { ...init, headers });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const client = {
  async getMode(): Promise<'live' | 'demo'> {
    return detectMode();
  },

  async testServerConnection(cfg: ServerConnectionConfig): Promise<{ ok: boolean; error?: string }> {
    const base = cfg.serverUrl.trim().replace(/\/+$/, '');
    const prefix = base || '';
    try {
      const res = await fetch(`${prefix}/api/health`);
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const headers: Record<string, string> = {};
      if (cfg.apiToken.trim()) headers.Authorization = `Bearer ${cfg.apiToken.trim()}`;
      const meRes = await fetch(`${prefix}/api/me`, { headers });
      if (meRes.status === 401) return { ok: false, error: '認証トークンが一致しません (401)' };
      if (!meRes.ok) return { ok: false, error: `APIエラー (${meRes.status})` };
      return { ok: true };
    } catch {
      return { ok: false, error: 'サーバーに接続できませんでした（URL・HTTPS・CORS設定を確認してください）' };
    }
  },

  async getMe(): Promise<{ user: UserProfile; liveProviders: Record<string, boolean>; vapidPublicKey: string }> {
    if ((await detectMode()) === 'demo') return demoStore.getMe();
    return apiFetch('/api/me');
  },

  async updateMe(patch: Partial<UserProfile>) {
    if ((await detectMode()) === 'demo') return demoStore.updateMe(patch);
    return apiFetch<{ user: UserProfile }>('/api/me', { method: 'PATCH', body: JSON.stringify(patch) });
  },

  async getMessages(params: {
    tab?: string;
    connectorId?: string;
    projectId?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ messages: MessageItem[]; total_count?: number; counts?: MessageCounts; limit?: number; offset?: number }> {
    if ((await detectMode()) === 'demo') {
      const res = demoStore.getMessages(params);
      const baseAll = demoStore.getMessages({ connectorId: params.connectorId, q: params.q }).messages;
      return {
        messages: res.messages,
        total_count: res.messages.length,
        counts: {
          all: baseAll.length,
          important: baseAll.filter((m) => m.effective_important && m.user_status !== 'done').length,
          action_required: baseAll.filter((m) => m.user_status === 'action_required').length,
          snoozed: baseAll.filter((m) => m.user_status === 'snoozed').length,
          done: baseAll.filter((m) => m.user_status === 'done').length,
        },
      };
    }
    const sp = new URLSearchParams();
    if (params.tab) sp.set('tab', params.tab);
    if (params.connectorId) sp.set('connectorId', params.connectorId);
    if (params.projectId) sp.set('projectId', params.projectId);
    if (params.q) sp.set('q', params.q);
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    if (params.offset !== undefined) sp.set('offset', String(params.offset));
    return apiFetch(`/api/messages?${sp.toString()}`);
  },

  async getMessage(id: string): Promise<{ message: MessageItem }> {
    if ((await detectMode()) === 'demo') return demoStore.getMessage(id);
    return apiFetch(`/api/messages/${encodeURIComponent(id)}`);
  },

  async updateMessageState(
    id: string,
    patch: { status?: UserMessageStatus; snooze_until?: string | null; manual_important?: number | null; expected_version?: number }
  ) {
    if ((await detectMode()) === 'demo') return demoStore.updateMessageState(id, patch);
    return apiFetch(`/api/messages/${encodeURIComponent(id)}/state`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async runMessageAi(id: string) {
    if ((await detectMode()) === 'demo') return demoStore.runMessageAi(id);
    return apiFetch(`/api/messages/${encodeURIComponent(id)}/ai`, { method: 'POST' });
  },

  async getConnectors(): Promise<{ connectors: Connector[] }> {
    if ((await detectMode()) === 'demo') return demoStore.getConnectors();
    return apiFetch('/api/connectors');
  },

  async updateConnector(id: string, patch: Partial<Connector>) {
    if ((await detectMode()) === 'demo') return demoStore.updateConnector(id, patch);
    return apiFetch(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async deleteConnectorData(id: string) {
    if ((await detectMode()) === 'demo') return demoStore.deleteConnectorData(id);
    return apiFetch(`/api/connectors/${encodeURIComponent(id)}/data`, { method: 'DELETE' });
  },

  async startGmailOAuth(connectorId: string): Promise<{ authUrl: string }> {
    return apiFetch(`/api/connectors/gmail/oauth/start?connectorId=${encodeURIComponent(connectorId)}`);
  },

  async syncConnector(connectorId: string): Promise<{ synced?: number; error?: string; skipped?: string }> {
    if ((await detectMode()) === 'demo') return { synced: 0 };
    return apiFetch(`/api/connectors/${encodeURIComponent(connectorId)}/sync`, { method: 'POST' });
  },

  async registerPushSubscription(sub: PushSubscription, deviceLabel: string) {
    if ((await detectMode()) === 'demo') return { ok: true };
    const json = sub.toJSON();
    return apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: json.endpoint,
        keys: json.keys,
        deviceLabel,
      }),
    });
  },

  async simulatePcSleepToggle(stopPc: boolean) {
    if ((await detectMode()) === 'demo') return demoStore.simulatePcSleepToggle(stopPc);
    if (stopPc) {
      for (const cid of ['conn-line-win', 'conn-slack-win', 'conn-discord-win']) {
        await apiFetch(`/api/connectors/${cid}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'stopped',
            status_reason: 'Windows常駐アプリからの生存信号が途絶えています（PC停止中）。Gmail同期は継続中です。',
          }),
        });
      }
    } else {
      await apiFetch('/api/ingest/windows/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ deviceId: 'win11-main', activeProviders: ['line', 'slack', 'discord'] }),
      });
    }
    return this.getConnectors();
  },

  async getRules(): Promise<{ rules: ImportanceRule[] }> {
    if ((await detectMode()) === 'demo') return demoStore.getRules();
    return apiFetch('/api/rules');
  },

  async addRule(rule: Omit<ImportanceRule, 'id' | 'enabled'>) {
    if ((await detectMode()) === 'demo') return demoStore.addRule(rule);
    return apiFetch('/api/rules', { method: 'POST', body: JSON.stringify(rule) });
  },

  async deleteRule(id: string) {
    if ((await detectMode()) === 'demo') return demoStore.deleteRule(id);
    return apiFetch(`/api/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async getThreads(): Promise<{ threads: ConsultThread[] }> {
    if ((await detectMode()) === 'demo') return demoStore.getThreads();
    return apiFetch('/api/consult/threads');
  },

  async getThread(id: string): Promise<{ thread: ConsultThread }> {
    if ((await detectMode()) === 'demo') return demoStore.getThread(id);
    return apiFetch(`/api/consult/threads/${encodeURIComponent(id)}`);
  },

  async createThread(payload: { title?: string; project_id?: string | null; referenced_message_ids: string[]; initial_message: string }): Promise<{ thread: ConsultThread; job: unknown; createdTasks?: unknown[] }> {
    if ((await detectMode()) === 'demo') return demoStore.createThread(payload);
    return apiFetch('/api/consult/threads', { method: 'POST', body: JSON.stringify(payload) });
  },

  async addTurn(threadId: string, content: string) {
    if ((await detectMode()) === 'demo') return demoStore.addTurn(threadId, content);
    return apiFetch(`/api/consult/threads/${encodeURIComponent(threadId)}/turns`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  },

  // Projects & Tasks
  async getProjects(includeArchived = false): Promise<{ projects: Project[] }> {
    if ((await detectMode()) === 'demo') return { projects: [] };
    return apiFetch(`/api/projects?includeArchived=${includeArchived ? 'true' : 'false'}`);
  },

  async createProject(payload: { name: string; description?: string; color?: string }): Promise<{ project: Project }> {
    return apiFetch('/api/projects', { method: 'POST', body: JSON.stringify(payload) });
  },

  async updateProject(id: string, patch: Partial<Project>): Promise<{ project: Project }> {
    return apiFetch(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  },

  async deleteProject(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async getProjectAgentRuns(id: string): Promise<{ runs: AiJob[] }> {
    if ((await detectMode()) === 'demo') return { runs: [] };
    return apiFetch(`/api/projects/${encodeURIComponent(id)}/agent-runs`);
  },

  async getTasks(params?: { project_id?: string; status?: string }): Promise<{ tasks: TaskItem[] }> {
    if ((await detectMode()) === 'demo') return { tasks: [] };
    const sp = new URLSearchParams();
    if (params?.project_id) sp.set('project_id', params.project_id);
    if (params?.status) sp.set('status', params.status);
    const qs = sp.toString();
    return apiFetch(`/api/tasks${qs ? `?${qs}` : ''}`);
  },

  async createTask(payload: {
    project_id?: string | null;
    title: string;
    detail?: string;
    assignee_type?: 'human' | 'ai';
    assignee_label?: string;
    due_at?: number | null;
  }): Promise<{ task: TaskItem }> {
    return apiFetch('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
  },

  async updateTask(id: string, patch: Partial<TaskItem>): Promise<{ task: TaskItem }> {
    return apiFetch(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  },

  async deleteTask(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async assignMessageProject(messageId: string, projectId: string | null): Promise<{ ok: boolean }> {
    return apiFetch(`/api/messages/${encodeURIComponent(messageId)}/assign-project`, {
      method: 'POST',
      body: JSON.stringify({ project_id: projectId }),
    });
  },

  async createTaskFromMessage(
    messageId: string,
    payload: {
      project_id?: string | null;
      title: string;
      detail?: string;
      assignee_type?: 'human' | 'ai';
      assignee_label?: string;
      due_at?: number | null;
    }
  ): Promise<{ task: TaskItem }> {
    return apiFetch(`/api/messages/${encodeURIComponent(messageId)}/create-task`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async createPairingUrl(): Promise<string> {
    if ((await detectMode()) === 'live') {
      const res = await apiFetch<{ code: string }>('/api/auth/pairing-code', { method: 'POST' });
      return buildPairingUrl(res.code);
    }
    return buildPairingUrl();
  },

  resetDemo() {
    demoStore.reset();
  },
};
