import React, { useCallback, useEffect, useState } from 'react';
import { FolderKanban, Inbox, LogOut, MessageSquareText, Settings, Sparkles } from 'lucide-react';
import { client, getServerConfig, saveServerConfig, UnauthorizedError } from './api/client';
import type {
  Connector,
  ConsultThread,
  ImportanceRule,
  InboxTab,
  MessageItem,
  Project,
  UserMessageStatus,
  UserProfile,
} from './types';
import { InboxView } from './components/InboxView';
import { ProjectsView } from './components/ProjectsView';
import { ConsultView } from './components/ConsultView';
import { SettingsView } from './components/SettingsView';
import { LoginScreen } from './components/LoginScreen';

type NavView = 'inbox' | 'projects' | 'consult' | 'settings';

export const App: React.FC = () => {
  const [nav, setNav] = useState<NavView>('inbox');
  const [mode, setMode] = useState<'live' | 'demo' | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [vapidPublicKey, setVapidPublicKey] = useState('');
  const [liveProviders, setLiveProviders] = useState<Record<string, boolean>>({});
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [totalMessageCount, setTotalMessageCount] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [rules, setRules] = useState<ImportanceRule[]>([]);
  const [threads, setThreads] = useState<ConsultThread[]>([]);
  const [activeThread, setActiveThread] = useState<ConsultThread | null>(null);

  const [tab, setTab] = useState<InboxTab>('all');
  const [connectorFilter, setConnectorFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<MessageItem | null>(null);
  const [runningAiId, setRunningAiId] = useState<string | null>(null);
  const [consultBusy, setConsultBusy] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadedCountRef = React.useRef(50);
  const selectedIdRef = React.useRef<string | null>(null);
  const activeThreadIdRef = React.useRef<string | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    activeThreadIdRef.current = activeThread?.id ?? null;
  }, [activeThread?.id]);

  // 絞り込み・タブ変更時は先頭50件へリセット
  useEffect(() => {
    loadedCountRef.current = 50;
  }, [tab, connectorFilter, searchQuery]);

  const refreshAll = useCallback(async () => {
    try {
      setLoadError('');
      const m = await client.getMode();
      setMode(m);
      const fetchLimit = Math.min(200, Math.max(50, loadedCountRef.current));
      const [meRes, connRes, msgRes, projRes, ruleRes, threadRes] = await Promise.all([
        client.getMe(),
        client.getConnectors(),
        client.getMessages({ tab, connectorId: connectorFilter || undefined, q: searchQuery || undefined, limit: fetchLimit, offset: 0 }),
        client.getProjects(false),
        client.getRules(),
        client.getThreads(),
      ]);
      setNeedsLogin(false);
      setUser(meRes.user);
      setVapidPublicKey(meRes.vapidPublicKey || '');
      setLiveProviders(meRes.liveProviders || {});
      setConnectors(connRes.connectors);
      setMessages(msgRes.messages);
      setTotalMessageCount(msgRes.total_count ?? msgRes.messages.length);
      setProjects(projRes.projects);
      setRules(ruleRes.rules);
      setThreads(threadRes.threads);

      const curSelectedId = selectedIdRef.current;
      if (curSelectedId) {
        try {
          const d = await client.getMessage(curSelectedId);
          setSelectedDetail(d.message);
        } catch {
          setSelectedDetail(null);
        }
      }
      const curThreadId = activeThreadIdRef.current;
      if (curThreadId) {
        try {
          const td = await client.getThread(curThreadId);
          setActiveThread(td.thread);
        } catch {
          // ignore
        }
      } else if (threadRes.threads.length > 0) {
        const td = await client.getThread(threadRes.threads[0].id);
        setActiveThread(td.thread);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setNeedsLogin(true);
      } else {
        setLoadError(`読み込みエラー: ${(err as Error).message}`);
      }
    } finally {
      setAuthChecking(false);
    }
  }, [tab, connectorFilter, searchQuery]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    // 初期ロード時にデスクトップ幅なら先頭連絡を選択
    if (window.innerWidth >= 960 && !selectedId && messages.length > 0) {
      handleSelectMessage(messages[0]);
    }
  }, [messages.length]);

  const handleLoadMoreMessages = async () => {
    setLoadingMore(true);
    try {
      const res = await client.getMessages({
        tab,
        connectorId: connectorFilter || undefined,
        q: searchQuery || undefined,
        limit: 50,
        offset: messages.length,
      });
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const merged = [...prev, ...res.messages.filter((m) => !seen.has(m.id))];
        loadedCountRef.current = Math.max(loadedCountRef.current, merged.length);
        return merged;
      });
      setTotalMessageCount(res.total_count ?? messages.length + res.messages.length);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleSelectMessage = async (m: MessageItem | null) => {
    if (!m) {
      setSelectedId(null);
      setSelectedDetail(null);
      return;
    }
    setSelectedId(m.id);
    const res = await client.getMessage(m.id);
    setSelectedDetail(res.message);
  };

  const handleUpdateState = async (
    id: string,
    patch: { status?: UserMessageStatus; snooze_until?: string | null; manual_important?: number | null }
  ) => {
    await client.updateMessageState(id, patch);
    await refreshAll();
  };

  const handleRunAi = async (id: string) => {
    setRunningAiId(id);
    try {
      await client.runMessageAi(id);
      await refreshAll();
    } finally {
      setRunningAiId(null);
    }
  };

  const handleSelectThread = async (id: string) => {
    const res = await client.getThread(id);
    setActiveThread(res.thread);
  };

  const handleCreateThread = async (payload: {
    title?: string;
    project_id?: string | null;
    referenced_message_ids: string[];
    initial_message: string;
  }) => {
    setConsultBusy(true);
    try {
      const res = await client.createThread(payload);
      await refreshAll();
      if (res.thread?.id) {
        const td = await client.getThread(res.thread.id);
        setActiveThread(td.thread);
      }
    } finally {
      setConsultBusy(false);
    }
  };

  const handleSendTurn = async (threadId: string, content: string) => {
    setConsultBusy(true);
    try {
      await client.addTurn(threadId, content);
      const td = await client.getThread(threadId);
      setActiveThread(td.thread);
      await refreshAll();
    } finally {
      setConsultBusy(false);
    }
  };

  const importantCount = messages.filter((m) => m.effective_important && m.user_status !== 'done').length;

  const handleLogout = () => {
    const cfg = getServerConfig();
    saveServerConfig({ serverUrl: cfg.serverUrl, apiToken: '' });
    setNeedsLogin(true);
  };

  if (authChecking) {
    return (
      <div className="login-screen">
        <div className="login-card" style={{ alignItems: 'center', textAlign: 'center', padding: '28px 24px' }}>
          <div className="brand-icon">
            <Sparkles size={20} />
          </div>
          <div className="small muted">認証状態を確認しています…</div>
        </div>
      </div>
    );
  }

  if (needsLogin) {
    return <LoginScreen onAuthenticated={refreshAll} />;
  }

  return (
    <div className="app-shell">
      <aside className="side-nav" aria-label="メインナビゲーション">
        <div className="brand-slim" title={mode === 'demo' ? 'RelayDesk (デモモード)' : 'RelayDesk (Cloudflare 本番接続中)'}>
          <div className="brand-icon">
            <Sparkles size={19} strokeWidth={1.7} />
          </div>
          <span className={`status-dot ${mode === 'demo' ? 'demo' : ''}`} />
        </div>

        <nav className="nav-links">
          <button
            className={`nav-btn ${nav === 'inbox' ? 'active' : ''}`}
            onClick={() => setNav('inbox')}
            title="受信箱"
            aria-label="受信箱"
          >
            <Inbox size={20} strokeWidth={1.6} />
            {importantCount > 0 && <span className="nav-badge-dot">{importantCount}</span>}
          </button>
          <button
            className={`nav-btn ${nav === 'projects' ? 'active' : ''}`}
            onClick={() => setNav('projects')}
            title="プロジェクト"
            aria-label="プロジェクト"
          >
            <FolderKanban size={20} strokeWidth={1.6} />
            {projects.length > 0 && (
              <span className="nav-badge-dot" style={{ background: '#60A5FA', color: '#080A12' }}>
                {projects.length}
              </span>
            )}
          </button>
          <button
            className={`nav-btn ${nav === 'consult' ? 'active' : ''}`}
            onClick={() => setNav('consult')}
            title="AIに相談"
            aria-label="AIに相談"
          >
            <MessageSquareText size={20} strokeWidth={1.6} />
          </button>
          <button
            className={`nav-btn ${nav === 'settings' ? 'active' : ''}`}
            onClick={() => setNav('settings')}
            title="連携設定"
            aria-label="連携設定"
          >
            <Settings size={20} strokeWidth={1.6} />
          </button>
        </nav>

        <div className="side-footer">
          {mode === 'live' && (
            <button
              className="nav-btn"
              onClick={handleLogout}
              title="ログアウト"
              aria-label="ログアウト"
            >
              <LogOut size={18} strokeWidth={1.6} />
            </button>
          )}
        </div>
      </aside>

      <main className="main-content">
        <header className="mobile-header">
          <div className="row-gap">
            <Sparkles size={17} className="accent-icon" />
            <strong>RelayDesk</strong>
          </div>
          <span className="badge badge-neutral">{mode === 'live' ? 'Live' : 'Demo'}</span>
        </header>
        {loadError && <div className="status-alert-bar small">{loadError}</div>}

        {nav === 'inbox' && (
          <InboxView
            messages={messages}
            totalCount={totalMessageCount}
            loadingMore={loadingMore}
            onLoadMore={handleLoadMoreMessages}
            connectors={connectors}
            projects={projects}
            tab={tab}
            onTabChange={setTab}
            connectorFilter={connectorFilter}
            onConnectorFilterChange={setConnectorFilter}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            selectedMessage={selectedDetail}
            onSelectMessage={handleSelectMessage}
            onUpdateState={handleUpdateState}
            onAssignProject={async (mid, pid) => {
              await client.assignMessageProject(mid, pid);
              await refreshAll();
            }}
            onQuickCreateProject={async (name) => {
              const { project } = await client.createProject({ name });
              await refreshAll();
              return project.id;
            }}
            onCreateTaskFromMessage={async (mid, payload) => {
              await client.createTaskFromMessage(mid, payload);
              await refreshAll();
            }}
            onRunAi={handleRunAi}
            runningAiId={runningAiId}
          />
        )}

        {nav === 'projects' && (
          <ProjectsView
            projects={projects}
            onRefreshProjects={refreshAll}
            onOpenMessageInInbox={async (m) => {
              setNav('inbox');
              await handleSelectMessage(m);
            }}
          />
        )}

        {nav === 'consult' && (
          <ConsultView
            threads={threads}
            activeThread={activeThread}
            allMessages={messages}
            projects={projects}
            onSelectThread={handleSelectThread}
            onCreateThread={handleCreateThread}
            onSendTurn={handleSendTurn}
            busy={consultBusy}
          />
        )}

        {nav === 'settings' && (
          <SettingsView
            user={user}
            connectors={connectors}
            rules={rules}
            mode={mode || 'live'}
            vapidPublicKey={vapidPublicKey}
            liveProviders={liveProviders}
            onUpdateConnector={async (id, patch) => {
              await client.updateConnector(id, patch);
              await refreshAll();
            }}
            onDeleteConnectorData={async (id) => {
              await client.deleteConnectorData(id);
              await refreshAll();
            }}
            onTogglePcSleep={async (stopPc) => {
              await client.simulatePcSleepToggle(stopPc);
              await refreshAll();
            }}
            onAddRule={async (r) => {
              await client.addRule(r);
              await refreshAll();
            }}
            onDeleteRule={async (id) => {
              await client.deleteRule(id);
              await refreshAll();
            }}
            onUpdateUser={async (patch) => {
              await client.updateMe(patch);
              await refreshAll();
            }}
            onResetDemo={() => {
              client.resetDemo();
              setSelectedId(null);
              setSelectedDetail(null);
              setActiveThread(null);
              refreshAll();
            }}
            onServerConfigChanged={async () => {
              setSelectedId(null);
              setSelectedDetail(null);
              setActiveThread(null);
              await refreshAll();
            }}
          />
        )}
      </main>

      <nav className="mobile-bottom-nav">
        <button className={nav === 'inbox' ? 'active' : ''} onClick={() => setNav('inbox')}>
          <Inbox size={20} />
          <span>受信箱</span>
        </button>
        <button className={nav === 'projects' ? 'active' : ''} onClick={() => setNav('projects')}>
          <FolderKanban size={20} />
          <span>プロジェクト</span>
        </button>
        <button className={nav === 'consult' ? 'active' : ''} onClick={() => setNav('consult')}>
          <MessageSquareText size={20} />
          <span>AIに相談</span>
        </button>
        <button className={nav === 'settings' ? 'active' : ''} onClick={() => setNav('settings')}>
          <Settings size={20} />
          <span>設定</span>
        </button>
      </nav>
    </div>
  );
};
