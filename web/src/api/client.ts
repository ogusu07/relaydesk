import { demoStore } from '../data/demoStore';
import type {
  Connector,
  ConsultThread,
  ImportanceRule,
  MessageItem,
  UserMessageStatus,
  UserProfile,
} from '../types';

let mode: 'unknown' | 'live' | 'demo' = 'unknown';

async function detectMode(): Promise<'live' | 'demo'> {
  if (mode !== 'unknown') return mode;
  // GitHub Pages 等の静的ホスティングでは最初からデモモード
  if (window.location.hostname.endsWith('github.io')) {
    mode = 'demo';
    return mode;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    const res = await fetch('/api/health', { signal: ctrl.signal });
    clearTimeout(timer);
    mode = res.ok ? 'live' : 'demo';
  } catch {
    mode = 'demo';
  }
  return mode;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const client = {
  async getMode(): Promise<'live' | 'demo'> {
    return detectMode();
  },

  async getMe(): Promise<{ user: UserProfile; liveProviders: Record<string, boolean>; vapidPublicKey: string }> {
    if ((await detectMode()) === 'demo') return demoStore.getMe();
    return apiFetch('/api/me');
  },

  async updateMe(patch: Partial<UserProfile>) {
    if ((await detectMode()) === 'demo') return demoStore.updateMe(patch);
    return apiFetch<{ user: UserProfile }>('/api/me', { method: 'PATCH', body: JSON.stringify(patch) });
  },

  async getMessages(params: { tab?: string; connectorId?: string; q?: string }): Promise<{ messages: MessageItem[] }> {
    if ((await detectMode()) === 'demo') return demoStore.getMessages(params);
    const sp = new URLSearchParams();
    if (params.tab) sp.set('tab', params.tab);
    if (params.connectorId) sp.set('connectorId', params.connectorId);
    if (params.q) sp.set('q', params.q);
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

  async createThread(payload: { title?: string; referenced_message_ids: string[]; initial_message: string }): Promise<{ thread: ConsultThread; job: unknown }> {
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

  resetDemo() {
    demoStore.reset();
  },
};
