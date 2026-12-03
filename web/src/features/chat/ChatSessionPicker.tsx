import {
  ArrowRight,
  Clock,
  GitBranch,
  History,
  Loader2,
  MessageSquare,
  Radio,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { SessionView } from '../../api';
import { useActiveApiClient, useEventsStore, useHostsStore } from '../../stores';
import {
  formatRelativeTime,
  getSessionStatusMeta,
  loadLastOpenedSession,
} from './chatHelpers';

export function ChatSessionPicker() {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);
  const subscribeEvents = useEventsStore((s) => s.subscribeEvents);
  const subscribePollTicks = useEventsStore((s) => s.subscribePollTicks);

  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const lastSessionId = loadLastOpenedSession(activeHost?.id ?? null);

  const fetchSessions = useCallback(
    async (silent = false) => {
      if (!api) {
        setSessions([]);
        return;
      }
      if (!silent) setLoading(true);
      setErrorMsg(null);
      try {
        const res = await api.listSessions({ limit: 30 });
        const sorted = [...res.sessions].sort((a, b) => {
          const ta = Date.parse(a.lastEventAt || a.updatedAt || a.createdAt || '') || 0;
          const tb = Date.parse(b.lastEventAt || b.updatedAt || b.createdAt || '') || 0;
          return tb - ta;
        });
        setSessions(sorted);
      } catch (err) {
        if (!silent) {
          setErrorMsg(err instanceof Error ? err.message : '加载会话列表失败');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void fetchSessions(false);
  }, [fetchSessions]);

  useEffect(() => {
    if (!api) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void fetchSessions(true);
      }, 500);
    };
    const unsubEvents = subscribeEvents((ev) => {
      const name = (ev.event || '').toLowerCase();
      if (name && name !== 'cursor' && name !== 'ping' && name !== 'heartbeat') {
        scheduleRefresh();
      }
    });
    const unsubPoll = subscribePollTicks(() => {
      void fetchSessions(true);
    });
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsubEvents();
      unsubPoll();
    };
  }, [api, subscribeEvents, subscribePollTicks, fetchSessions]);

  const lastSession = lastSessionId
    ? sessions.find((s) => s.id === lastSessionId) ?? null
    : null;

  if (!activeHost) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <MessageSquare className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-bold">尚未配对 AO 主机</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            请先配对一台局域网或 HTTPS 主机以查看并参与实时会话对话。
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary text-xs"
        >
          前往配对主机
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-lg font-bold">实时对话</h1>
          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--muted)' }}>
            <Radio className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {activeHost.name} ·{' '}
              {streamMode === 'polling' ? 'Quick Tunnel 2s 轮询' : `SSE (${streamStatus})`}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void fetchSessions(false)}
          disabled={loading}
          aria-label="刷新会话列表"
          className="ao-btn-secondary px-3 py-1.5 text-xs"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </div>

      {/* Continue last opened session */}
      {lastSessionId && (
        <button
          type="button"
          onClick={() => navigate(`/sessions/${encodeURIComponent(lastSessionId)}`)}
          className="ao-card flex w-full items-center justify-between gap-3 p-3.5 text-left transition-colors"
          style={{
            borderColor: 'var(--accent)',
            boxShadow: '0 0 0 1px var(--accent-soft)',
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <History className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                继续上次打开的会话
              </div>
              <div className="truncate text-sm font-semibold">
                {lastSession?.displayName || lastSessionId}
              </div>
            </div>
          </div>
          <ArrowRight className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
        </button>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {errorMsg}
        </div>
      )}

      {/* Recent active sessions list */}
      <section className="space-y-2.5" aria-label="最近活跃会话">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
            最近活跃会话（{sessions.length}）
          </h2>
        </div>

        {loading && sessions.length === 0 ? (
          <div className="ao-card flex items-center justify-center gap-2 p-8 text-xs" style={{ color: 'var(--muted)' }}>
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在加载会话列表...</span>
          </div>
        ) : sessions.length === 0 ? (
          <div className="ao-card space-y-2 p-6 text-center">
            <div className="text-sm font-semibold">暂无活跃会话</div>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              你可以在「项目/会话」页创建新会话，或稍后点击刷新查看最新会话。
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {sessions.map((session) => {
              const statusMeta = getSessionStatusMeta(session);
              const isTui = (session.mode || '').toLowerCase() === 'tui';
              const updatedText = formatRelativeTime(
                session.lastEventAt || session.updatedAt || session.createdAt,
              );
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => navigate(`/sessions/${encodeURIComponent(session.id)}`)}
                  className="ao-card flex w-full items-start justify-between gap-3 p-3.5 text-left transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold">
                        {session.displayName || session.id}
                      </span>
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: statusMeta.dot }}
                        />
                        {statusMeta.label}
                      </span>
                      {isTui && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-mono"
                          style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
                        >
                          <Terminal className="h-2.5 w-2.5" />
                          TUI
                        </span>
                      )}
                    </div>

                    <div
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]"
                      style={{ color: 'var(--muted)' }}
                    >
                      <span className="font-mono">{session.projectId}</span>
                      {session.branch && (
                        <span className="inline-flex items-center gap-1 font-mono">
                          <GitBranch className="h-3 w-3" />
                          {session.branch}
                        </span>
                      )}
                      {updatedText && (
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          {updatedText}
                        </span>
                      )}
                    </div>
                  </div>
                  <ArrowRight className="mt-1 h-4 w-4 shrink-0" style={{ color: 'var(--muted)' }} />
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
