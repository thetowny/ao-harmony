import {
  AlertCircle,
  ArrowUpRight,
  BarChart3,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  CheckCircle2,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquareWarning,
  Radio,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  SseChunkParser,
  buildApiUrl,
  computeReconnectDelayMs,
  shouldUseQuickTunnelPolling,
  type NotificationItem,
} from '../../api';
import { getPlatformBridge, type BridgeHandle } from '../../bridge';
import { useActiveApiClient, useEventsStore, useHostsStore } from '../../stores';
import { loadLocalAppPreferences } from '../settings/settingsApi';
import { formatRelativeTime } from '../chat/chatHelpers';

type NotificationFilterTab = 'all' | 'unread';
type StreamConnectionMode = 'sse' | 'polling' | 'reconnecting' | 'idle';

function getNotificationMeta(type: string) {
  switch (type) {
    case 'needs_input':
      return {
        label: '需要输入/审批',
        icon: ShieldAlert,
        bg: 'var(--warning-soft)',
        color: 'var(--warning)',
      };
    case 'ready_to_merge':
      return {
        label: 'PR 可合并',
        icon: GitPullRequest,
        bg: 'var(--success-soft)',
        color: 'var(--success)',
      };
    case 'pr_merged':
      return {
        label: 'PR 已合并',
        icon: GitMerge,
        bg: 'var(--success-soft)',
        color: 'var(--success)',
      };
    case 'pr_closed_unmerged':
      return {
        label: 'PR 已关闭',
        icon: GitPullRequest,
        bg: 'var(--danger-soft)',
        color: 'var(--danger)',
      };
    case 'review_changes_requested':
      return {
        label: '审查需修改',
        icon: MessageSquareWarning,
        bg: 'var(--warning-soft)',
        color: 'var(--warning)',
      };
    case 'review_completed':
      return {
        label: '审查完成',
        icon: CheckCircle2,
        bg: 'var(--accent-soft)',
        color: 'var(--accent)',
      };
    default:
      return {
        label: type || '系统通知',
        icon: Bell,
        bg: 'var(--accent-soft)',
        color: 'var(--accent)',
      };
  }
}

export function NotificationsPage() {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const tokensByHostId = useHostsStore((s) => s.tokensByHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const subscribeEvents = useEventsStore((s) => s.subscribeEvents);

  const [filter, setFilter] = useState<NotificationFilterTab>('all');
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyAll, setBusyAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streamMode, setStreamMode] = useState<StreamConnectionMode>('idle');
  const latestListRequest = useRef(0);
  const activeHostIdRef = useRef(activeHostId);
  activeHostIdRef.current = activeHostId;

  const fetchList = useCallback(
    async (silent = false) => {
      const request = ++latestListRequest.current;
      if (!api) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!silent) setRefreshing(true);
      try {
        const res = await api.listNotifications({
          status: filter === 'unread' ? 'unread' : 'all',
          limit: 50,
        });
        if (request !== latestListRequest.current) return;
        setNotifications(res.notifications);
        setUnreadCount(res.unreadCount);
        setErrorMsg(null);
      } catch (err) {
        if (!silent && request === latestListRequest.current) {
          setErrorMsg(err instanceof Error ? err.message : '加载通知列表失败');
        }
      } finally {
        if (request === latestListRequest.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api, filter],
  );

  const fetchListRef = useRef(fetchList);
  fetchListRef.current = fetchList;

  useEffect(() => {
    setLoading(true);
    void fetchList(false);
    return () => { latestListRequest.current += 1; };
  }, [fetchList]);

  // Dedicated SSE stream to /api/v1/notifications/stream with exponential backoff reconnect + polling fallback
  useEffect(() => {
    if (!activeHostId || !api) {
      setStreamMode('idle');
      return;
    }
    const token = tokensByHostId[activeHostId];
    const baseUrl = connectionStates[activeHostId]?.activeBaseUrl || api.http.baseUrl;
    if (!token || !baseUrl) return;

    let disposed = false;
    let handle: BridgeHandle | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let refreshDebounce: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const triggerRefresh = () => {
      if (disposed || refreshDebounce) return;
      refreshDebounce = setTimeout(() => {
        refreshDebounce = null;
        if (!disposed) {
          void fetchListRef.current(true);
        }
      }, 150);
    };

    const startPollingFallback = () => {
      if (disposed || pollTimer) return;
      setStreamMode('polling');
      pollTimer = setInterval(() => {
        if (!disposed) {
          void fetchListRef.current(true);
        }
      }, loadLocalAppPreferences().quickTunnelPollMs);
    };

    if (shouldUseQuickTunnelPolling(baseUrl)) {
      startPollingFallback();
    } else {
      const bridge = getPlatformBridge();
      const parser = new SseChunkParser();

      const connectStream = async () => {
        if (disposed) return;
        parser.reset();
        const url = buildApiUrl(baseUrl, '/api/v1/notifications/stream');
        let disconnected = false;

        const onDisconnect = (status?: number) => {
          if (disposed || disconnected) return;
          disconnected = true;
          handle = null;
          if (status === 404 || status === 501 || status === 401 || status === 403) {
            startPollingFallback();
            return;
          }
          setStreamMode('reconnecting');
          const delay = computeReconnectDelayMs(attempt);
          attempt += 1;
          if (attempt >= 3) {
            startPollingFallback();
            return;
          }
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connectStream();
          }, delay);
        };

        try {
          const opened = await bridge.transport.openEventStream(
            {
              url,
              headers: {
                Accept: 'text/event-stream',
                Authorization: `Bearer ${token}`,
                'X-AO-Expected-Host-ID': activeHostId,
              },
            },
            {
              onOpen: () => {
                if (disposed) return;
                attempt = 0;
                setStreamMode('sse');
              },
              onChunk: (chunk) => {
                if (disposed) return;
                const frames = parser.feed(chunk);
                if (frames.length > 0) {
                  triggerRefresh();
                }
              },
              onError: (err) => {
                onDisconnect(err.status);
              },
              onClose: () => {
                onDisconnect();
              },
            },
          );
          if (disposed || disconnected) opened.close();
          else handle = opened;
        } catch {
          onDisconnect();
        }
      };

      void connectStream();
    }

    // Secondary sync from global events stream
    const unsubGlobal = subscribeEvents((ev) => {
      if (ev.event.includes('notification') || ev.event.includes('approval')) {
        triggerRefresh();
      }
    });

    return () => {
      disposed = true;
      unsubGlobal();
      if (handle) handle.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (refreshDebounce) clearTimeout(refreshDebounce);
    };
  }, [activeHostId, api, connectionStates, subscribeEvents, tokensByHostId]);

  const visibleNotifications = useMemo(() => {
    if (filter === 'unread') {
      return notifications.filter((n) => n.status === 'unread');
    }
    return notifications;
  }, [filter, notifications]);

  /**
   * P1-12: every mutation bumps the read generation before AND after the write.
   * Any list read that started before the mutation completed is invalidated so
   * stale polling/SSE responses can never restore deleted rows or regress counts.
   */
  const invalidateListReads = useCallback(() => {
    latestListRequest.current += 1;
    // REG-P2-04: an in-flight manual refresh whose request id was invalidated
    // skips its own finally block, so reset refreshing immediately here.
    setRefreshing(false);
  }, []);

  const handleMarkRead = async (notif: NotificationItem) => {
    if (!api || busyId) return;
    const hostAtStart = activeHostId;
    invalidateListReads();
    setBusyId(notif.id);
    try {
      await api.markNotificationRead(notif.id, 'read');
      if (hostAtStart !== activeHostIdRef.current) return;
      invalidateListReads();
      getPlatformBridge().haptics.impact('light');
      setNotifications((prev) =>
        prev.map((item) => (item.id === notif.id ? { ...item, status: 'read' } : item)),
      );
      setUnreadCount((c) => Math.max(0, c - (notif.status === 'unread' ? 1 : 0)));
    } catch (err) {
      if (hostAtStart === activeHostIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '标记已读失败');
      }
    } finally {
      if (hostAtStart === activeHostIdRef.current) setBusyId(null);
    }
  };

  const handleMarkAllRead = async () => {
    if (!api || busyAll) return;
    const hostAtStart = activeHostId;
    invalidateListReads();
    setBusyAll(true);
    try {
      await api.http.request({
        method: 'POST',
        path: '/api/v1/notifications/read-all',
        body: {},
        responseType: 'void',
      });
      if (hostAtStart !== activeHostIdRef.current) return;
      invalidateListReads();
      getPlatformBridge().haptics.notification('success');
      setNotifications((prev) => prev.map((item) => ({ ...item, status: 'read' })));
      setUnreadCount(0);
    } catch (err) {
      if (hostAtStart === activeHostIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '全部标为已读失败');
      }
    } finally {
      if (hostAtStart === activeHostIdRef.current) setBusyAll(false);
    }
  };

  const handleDelete = async (notif: NotificationItem) => {
    if (!api || busyId) return;
    const hostAtStart = activeHostId;
    invalidateListReads();
    setBusyId(notif.id);
    try {
      await api.deleteNotification(notif.id);
      if (hostAtStart !== activeHostIdRef.current) return;
      invalidateListReads();
      setNotifications((prev) => prev.filter((item) => item.id !== notif.id));
      if (notif.status === 'unread') {
        setUnreadCount((c) => Math.max(0, c - 1));
      }
    } catch (err) {
      if (hostAtStart === activeHostIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '删除通知失败');
      }
    } finally {
      if (hostAtStart === activeHostIdRef.current) setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    if (!api || busyAll) return;
    if (!window.confirm('确定清空当前主机的所有通知记录吗？')) return;
    const hostAtStart = activeHostId;
    invalidateListReads();
    setBusyAll(true);
    try {
      await api.clearNotifications();
      if (hostAtStart !== activeHostIdRef.current) return;
      invalidateListReads();
      setNotifications([]);
      setUnreadCount(0);
    } catch (err) {
      if (hostAtStart === activeHostIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '清空通知失败');
      }
    } finally {
      if (hostAtStart === activeHostIdRef.current) setBusyAll(false);
    }
  };

  const handleOpenTarget = async (notif: NotificationItem, destination: 'session' | 'approvals') => {
    if (notif.status === 'unread' && api) {
      void api.markNotificationRead(notif.id, 'read').catch(() => {});
    }
    if (destination === 'approvals') {
      navigate('/approvals');
      return;
    }
    if (notif.sessionId) {
      navigate(`/sessions/${encodeURIComponent(notif.sessionId)}`);
      return;
    }
    if (notif.prUrl) {
      await getPlatformBridge().openExternalUrl(notif.prUrl);
    }
  };

  if (!activeHost || !api) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <Bell className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-bold">通知中心</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            请先配对并连接一台 AO 主机，以接收实时会话提醒、PR 状态变更与审批通知。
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
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-bold">通知中心</h1>
            {unreadCount > 0 && (
              <span
                data-testid="notifications-unread-badge"
                className="rounded-full px-2 py-0.5 text-xs font-bold"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {unreadCount} 未读
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--muted)' }}>
            <Radio className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {activeHost.name} ·{' '}
              {streamMode === 'sse'
                ? '通知 SSE 实时推送'
                : streamMode === 'polling'
                  ? '轮询回退同步'
                  : streamMode === 'reconnecting'
                    ? 'SSE 重连中'
                    : '待连接'}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => navigate('/usage')}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <BarChart3 className="h-3.5 w-3.5" />
            <span>用量</span>
          </button>
          <button
            type="button"
            onClick={() => void fetchList(false)}
            disabled={refreshing}
            aria-label="刷新通知"
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Filter & Bulk Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-1.5" role="tablist" aria-label="通知状态筛选">
          {(
            [
              { id: 'all' as const, label: '全部通知' },
              { id: 'unread' as const, label: `仅看未读 (${unreadCount})` },
            ]
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className="rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busyAll || unreadCount === 0}
            onClick={() => void handleMarkAllRead()}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <CheckCheck className="h-3.5 w-3.5" />
            <span>全部已读</span>
          </button>
          {notifications.length > 0 && (
            <button
              type="button"
              disabled={busyAll}
              onClick={() => void handleClearAll()}
              aria-label="清空全部通知"
              className="ao-btn-danger px-2.5 py-1.5 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* List Body */}
      {loading ? (
        <div
          className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在加载通知中心...</span>
        </div>
      ) : visibleNotifications.length === 0 ? (
        <div className="ao-card flex flex-col items-center gap-2.5 p-8 text-center">
          <div
            className="flex h-11 w-11 items-center justify-center rounded-2xl"
            style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
          >
            <BellOff className="h-5 w-5" />
          </div>
          <div className="text-sm font-semibold">
            {filter === 'unread' ? '没有未读通知' : '暂无应用内通知'}
          </div>
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            当会话等待输入/审批、审查完成或 PR 状态更新时，通知会实时推送到这里。
          </p>
        </div>
      ) : (
        <section className="space-y-2.5" aria-label="通知列表">
          {visibleNotifications.map((notif) => {
            const unread = notif.status === 'unread';
            const resolved = Boolean(notif.resolvedAt);
            const meta = getNotificationMeta(notif.type);
            const Icon = meta.icon;
            // Resolved needs_input notifications are history: they must not
            // offer a "go to approvals" CTA that lands on an empty page.
            const isApprovalType = notif.type === 'needs_input' && !resolved;

            return (
              <article
                key={notif.id}
                data-testid={`notification-card-${notif.id}`}
                className="ao-card space-y-2.5 p-3.5"
                style={unread ? { borderColor: 'var(--accent)' } : undefined}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <div
                      className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                      style={{ backgroundColor: meta.bg, color: meta.color }}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {unread && (
                          <span
                            aria-label="未读"
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: 'var(--accent)' }}
                          />
                        )}
                        <span className="text-xs font-semibold">{notif.title}</span>
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                          style={
                            resolved
                              ? {
                                  backgroundColor: 'var(--surface-elevated)',
                                  color: 'var(--muted)',
                                }
                              : { backgroundColor: meta.bg, color: meta.color }
                          }
                        >
                          {resolved ? '已解决' : meta.label}
                        </span>
                      </div>
                      {notif.body && (
                        <p
                          className="mt-1 mb-0 text-xs leading-relaxed"
                          style={{ color: 'var(--fg-secondary)' }}
                        >
                          {notif.body}
                        </p>
                      )}
                      {resolved && (
                        <p className="mt-1 mb-0 text-[11px]" style={{ color: 'var(--muted)' }}>
                          已解决，不再计入实时待处理。
                        </p>
                      )}
                    </div>
                  </div>
                  {notif.createdAt && (
                    <span className="shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
                      {formatRelativeTime(notif.createdAt)}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {notif.sessionId && (
                    <button
                      type="button"
                      onClick={() => void handleOpenTarget(notif, 'session')}
                      className="ao-btn-primary px-2.5 py-1 text-xs"
                    >
                      <span>查看会话</span>
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {isApprovalType && (
                    <button
                      type="button"
                      onClick={() => void handleOpenTarget(notif, 'approvals')}
                      className="ao-btn-secondary px-2.5 py-1 text-xs"
                    >
                      <span>前往审批页</span>
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {unread && (
                    <button
                      type="button"
                      disabled={busyId === notif.id}
                      onClick={() => void handleMarkRead(notif)}
                      className="ao-btn-secondary px-2.5 py-1 text-xs"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>标为已读</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyId === notif.id}
                    onClick={() => void handleDelete(notif)}
                    aria-label={`删除通知：${notif.title}`}
                    className="ao-btn-secondary ml-auto px-2 py-1 text-xs"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}
