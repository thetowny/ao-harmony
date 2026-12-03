import {
  ArrowUpRight,
  Bell,
  Check,
  CheckCheck,
  CheckCircle2,
  Globe,
  HelpCircle,
  Info,
  Loader2,
  MessageSquare,
  Radio,
  RefreshCw,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { GlobalApprovalItem, NotificationItem } from '../../api';
import { getPlatformBridge } from '../../bridge';
import { useActiveApiClient, useEventsStore, useHostsStore } from '../../stores';
import { ApprovalCard } from '../chat/ApprovalCard';
import { formatRelativeTime } from '../chat/chatHelpers';
import {
  fetchAggregatedApprovals,
  type AggregatedApprovalsResult,
} from './approvalsHelpers';

type FilterTab = 'all' | 'approval' | 'user_input' | 'notifications';

export function ApprovalsCenterPage() {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);
  const subscribeEvents = useEventsStore((s) => s.subscribeEvents);
  const subscribePollTicks = useEventsStore((s) => s.subscribePollTicks);

  const [data, setData] = useState<AggregatedApprovalsResult>({
    hostId: '',
    globalSupported: false,
    globalPending: [],
    sessionActions: [],
    notificationActions: [],
    scannedSessionCount: 0,
    notifications: [],
    unreadNotifications: 0,
    unresolvedNotifications: 0,
    errors: [],
    complete: false,
  });
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyGlobalId, setBusyGlobalId] = useState<string | null>(null);
  const [busyNotifAll, setBusyNotifAll] = useState(false);
  const inFlightRef = useRef(false);
  /** Monotonic scan id: results from an older host/scan can never be applied. */
  const scanSeqRef = useRef(0);
  /** A refresh requested while a scan was running must not be swallowed. */
  const pendingRefreshRef = useRef(false);
  /** True when a manual click, poll tick, or urgent approval event requested the queued refresh. */
  const pendingImmediateRef = useRef(false);
  const sseCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadApprovals = useCallback(
    async (silent = false, immediate = true) => {
      if (!api || !activeHost) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (immediate && sseCooldownTimerRef.current) {
        clearTimeout(sseCooldownTimerRef.current);
        sseCooldownTimerRef.current = null;
      }
      // P1-08 / REG-P1-01: check inFlightRef BEFORE advancing scanSeqRef.
      // Otherwise a refresh triggered while a scan is running invalidates the
      // in-flight scan's seq, causing it to skip finally and deadlock forever.
      if (inFlightRef.current) {
        pendingRefreshRef.current = true;
        if (immediate) {
          pendingImmediateRef.current = true;
        }
        return;
      }
      const hostIdAtStart = activeHost.id;
      const seq = ++scanSeqRef.current;
      inFlightRef.current = true;
      if (!silent) setRefreshing(true);
      try {
        const result = await fetchAggregatedApprovals(api, { hostId: hostIdAtStart });
        // P1-08: drop a scan whose host/identity changed while it was running.
        if (
          seq !== scanSeqRef.current ||
          hostIdAtStart !== (useHostsStore.getState().activeHostId ?? '')
        ) {
          return;
        }
        setData(result);
        setErrorMsg(null);
      } catch (err) {
        if (seq === scanSeqRef.current && !silent) {
          setErrorMsg(err instanceof Error ? err.message : '加载待审批项失败');
        }
      } finally {
        if (seq === scanSeqRef.current) {
          inFlightRef.current = false;
          setLoading(false);
          if (!silent) setRefreshing(false);
          if (pendingRefreshRef.current) {
            const runNow = pendingImmediateRef.current;
            pendingRefreshRef.current = false;
            pendingImmediateRef.current = false;
            if (runNow) {
              void loadApprovals(true, true);
            } else if (!sseCooldownTimerRef.current) {
              sseCooldownTimerRef.current = setTimeout(() => {
                sseCooldownTimerRef.current = null;
                void loadApprovals(true, false);
              }, 2000);
            }
          }
        }
      }
    },
    [api, activeHost],
  );

  useEffect(() => {
    // Invalidate every in-flight scan of the previous host and clear the screen
    // before the first request for the new host starts (P1-08).
    scanSeqRef.current += 1;
    inFlightRef.current = false;
    pendingRefreshRef.current = false;
    pendingImmediateRef.current = false;
    if (sseCooldownTimerRef.current) {
      clearTimeout(sseCooldownTimerRef.current);
      sseCooldownTimerRef.current = null;
    }
    setData({
      hostId: activeHost?.id ?? '',
      globalSupported: false,
      globalPending: [],
      sessionActions: [],
      notificationActions: [],
      scannedSessionCount: 0,
      notifications: [],
      unreadNotifications: 0,
      unresolvedNotifications: 0,
      errors: [],
      complete: false,
    });
    setErrorMsg(null);
    setLoading(true);
    void loadApprovals(false, true);
    return () => {
      if (sseCooldownTimerRef.current) {
        clearTimeout(sseCooldownTimerRef.current);
        sseCooldownTimerRef.current = null;
      }
    };
  }, [loadApprovals, activeHost?.id]);

  useEffect(() => {
    if (!api) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let scheduledUrgent = false;
    const schedule = (urgent: boolean) => {
      const delayMs = urgent ? 300 : 1500;
      if (debounceTimer) {
        if (urgent && !scheduledUrgent) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        } else {
          return;
        }
      }
      scheduledUrgent = urgent;
      debounceTimer = setTimeout(() => {
        const isUrgent = scheduledUrgent;
        debounceTimer = null;
        scheduledUrgent = false;
        void loadApprovals(true, isUrgent);
      }, delayMs);
    };

    const unsubEvents = subscribeEvents((ev) => {
      const name = (ev.event || '').toLowerCase();
      if (!name || name === 'cursor' || name === 'ping' || name === 'heartbeat') {
        return;
      }
      const isUrgent =
        name.includes('approval') ||
        name.includes('notification') ||
        name.includes('user_input') ||
        name.includes('needs_input');
      schedule(isUrgent);
    });
    const unsubPoll = subscribePollTicks(() => {
      void loadApprovals(true, true);
    });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubEvents();
      unsubPoll();
    };
  }, [api, subscribeEvents, subscribePollTicks, loadApprovals]);

  const handleGlobalDecision = async (
    item: GlobalApprovalItem,
    decision: 'allow-once' | 'allow-site' | 'deny',
  ) => {
    if (!api || busyGlobalId || !activeHost) return;
    // P1-08: the rendered item must still belong to the host the action will
    // be sent to. A stale card from the previous host must never submit here.
    if (data.hostId !== activeHost.id) {
      setErrorMsg('主机已切换，请等待新主机的审批列表加载完成后再操作。');
      return;
    }
    const bridge = getPlatformBridge();
    bridge.haptics.impact('medium');
    setBusyGlobalId(item.id);
    setErrorMsg(null);
    try {
      const result = await api.submitGlobalApprovalDecision(item.id, decision);
      // P1-27: supported=false means the host has no decision route and the
      // decision was NOT recorded. Never report success in that case.
      if (!result.supported) {
        bridge.haptics.notification('error');
        setErrorMsg(
          '当前主机的全局审批决策接口不可用，本次决定未提交。请在该会话的其他入口处理此审批。',
        );
        return;
      }
      bridge.haptics.notification('success');
      await loadApprovals(true);
    } catch (err) {
      bridge.haptics.notification('error');
      setErrorMsg(err instanceof Error ? err.message : '提交全局审批决定失败');
    } finally {
      setBusyGlobalId(null);
    }
  };

  const handleMarkNotificationRead = async (notif: NotificationItem) => {
    if (!api) return;
    try {
      await api.markNotificationRead(notif.id, 'read');
      await loadApprovals(true);
    } catch {
      // ignore non-critical notification errors
    }
  };

  const handleMarkAllRead = async () => {
    if (!api || busyNotifAll) return;
    setBusyNotifAll(true);
    try {
      await api.markAllNotificationsRead();
      await loadApprovals(true);
    } finally {
      setBusyNotifAll(false);
    }
  };

  const approvalItems = useMemo(
    () => data.sessionActions.filter((a) => a.kind === 'approval'),
    [data.sessionActions],
  );
  const inputItems = useMemo(
    () => data.sessionActions.filter((a) => a.kind === 'user_input'),
    [data.sessionActions],
  );
  const totalPendingCount =
    data.sessionActions.length + data.globalPending.length + data.notificationActions.length;

  const visibleSessionActions = useMemo(() => {
    if (activeTab === 'approval') return approvalItems;
    if (activeTab === 'user_input') return inputItems;
    if (activeTab === 'all') return data.sessionActions;
    return [];
  }, [activeTab, approvalItems, inputItems, data.sessionActions]);

  const visibleNotificationActions = useMemo(() => {
    if (activeTab === 'all' || activeTab === 'approval') return data.notificationActions;
    return [];
  }, [activeTab, data.notificationActions]);

  const hasVisibleSessionContent =
    visibleSessionActions.length > 0 || visibleNotificationActions.length > 0;

  const hasVisibleGlobalApprovals =
    (activeTab === 'all' || activeTab === 'approval') &&
    data.globalSupported &&
    data.globalPending.length > 0;

  if (!activeHost) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
        >
          <ShieldAlert className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-bold">审批与动态中心</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            请先配对一台 AO 主机，以汇总各活跃会话的待处理审批与结构化提问。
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
            <h1 className="text-lg font-bold">审批与动态</h1>
            {totalPendingCount > 0 && (
              <span
                className="rounded-full px-2 py-0.5 text-xs font-bold"
                style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                {totalPendingCount} 待处理
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs" style={{ color: 'var(--muted)' }}>
            <Radio className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {activeHost.name} · 已扫描 {data.scannedSessionCount} 个会话
            </span>
            <span>· 待处理 {totalPendingCount}</span>
            <span>· 通知未读 {data.unreadNotifications}</span>
            <span>· {streamMode === 'polling' ? '2s 轮询' : `SSE (${streamStatus})`}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadApprovals(false)}
          disabled={refreshing}
          aria-label="刷新审批列表"
          className="ao-btn-secondary shrink-0 whitespace-nowrap px-3 py-1.5 text-xs"
        >
          <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </div>

      {/* Real-time pending vs notification history summary */}
      <div
        role="status"
        aria-live="polite"
        className="flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--warning)' }} />
        <span className="font-semibold" style={{ color: 'var(--warning)' }}>
          实时待处理 {totalPendingCount} 项
        </span>
        <span style={{ color: 'var(--muted)' }}>·</span>
        <span style={{ color: 'var(--fg-secondary)' }}>
          通知中心未读 {data.unreadNotifications} 条
        </span>
        {data.unresolvedNotifications > 0 && (
          <span style={{ color: 'var(--muted)' }}>
            · 未解决通知 {data.unresolvedNotifications}
          </span>
        )}
        <button
          type="button"
          onClick={() => setActiveTab('notifications')}
          className="ml-auto text-[11px] font-medium"
          style={{ color: 'var(--accent)' }}
        >
          查看通知动态
        </button>
      </div>

      {/* Silent degradation info note when /api/v1/approvals is 404 */}
      {!loading && !data.globalSupported && data.errors.length === 0 && !errorMsg && (
        <div
          data-testid="mobile-approvals-mode-note"
          className="flex items-start gap-2 rounded-xl border px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            borderColor: 'var(--border)',
            color: 'var(--muted)',
          }}
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>
            当前主机移动监听未开启全局浏览器审批路由，已自动切换为「会话内审批 + 结构化提问」聚合主通道。
          </span>
        </div>
      )}

      {(errorMsg || (!loading && data.errors.length > 0)) && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {errorMsg ?? data.errors.join('；')}
        </div>
      )}

      {/* Filter Tabs */}
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="审批分类筛选">
        {[
          { id: 'all' as const, label: '全部待处理', count: totalPendingCount },
          {
            id: 'approval' as const,
            label: '审批待办',
            count: approvalItems.length + data.globalPending.length + data.notificationActions.length,
          },
          { id: 'user_input' as const, label: '结构化提问', count: inputItems.length },
          { id: 'notifications' as const, label: '通知动态', count: data.unreadNotifications },
        ].map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors"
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
              <span>{tab.label}</span>
              {tab.count > 0 && (
                <span
                  className="rounded-full px-1.5 py-0.2 text-[10px] font-bold"
                  style={{
                    backgroundColor: active ? 'var(--accent)' : 'var(--surface-elevated)',
                    color: active ? 'var(--accent-fg)' : 'var(--muted)',
                  }}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Body */}
      {loading ? (
        <div
          className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在汇总各活跃会话的待审批项...</span>
        </div>
      ) : activeTab === 'notifications' ? (
        <section className="space-y-2.5" aria-label="通知动态列表">
          <div
            className="rounded-xl border px-3 py-2 text-[11px] leading-relaxed"
            style={{
              backgroundColor: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--muted)',
            }}
          >
            通知动态包含未读与已解决历史；实时待处理请查看「全部待处理 / 审批待办」。
          </div>
          {data.notifications.length > 0 && data.unreadNotifications > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handleMarkAllRead()}
                disabled={busyNotifAll}
                className="ao-btn-secondary px-3 py-1.5 text-xs"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                <span>全部标为已读</span>
              </button>
            </div>
          )}

          {data.notifications.length === 0 ? (
            <div className="ao-card flex flex-col items-center gap-2 p-8 text-center">
              <Bell className="h-6 w-6" style={{ color: 'var(--muted)' }} />
              <div className="text-sm font-semibold">暂无通知动态</div>
            </div>
          ) : (
            data.notifications.map((notif) => {
              const unread = notif.status === 'unread';
              const resolved = Boolean(notif.resolvedAt);
              return (
                <div
                  key={notif.id}
                  className="ao-card space-y-2 p-3.5"
                  style={unread ? { borderColor: 'var(--accent)' } : undefined}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {unread && (
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: 'var(--accent)' }}
                          />
                        )}
                        <span className="text-xs font-semibold">{notif.title}</span>
                        {resolved ? (
                          <span
                            className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{
                              backgroundColor: 'var(--surface-elevated)',
                              color: 'var(--muted)',
                            }}
                          >
                            已解决
                          </span>
                        ) : notif.type === 'needs_input' ? (
                          <span
                            className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{
                              backgroundColor: 'var(--warning-soft)',
                              color: 'var(--warning)',
                            }}
                          >
                            待处理
                          </span>
                        ) : (
                          <span
                            className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{
                              backgroundColor: 'var(--accent-soft)',
                              color: 'var(--accent)',
                            }}
                          >
                            未解决
                          </span>
                        )}
                      </div>
                      {notif.body && (
                        <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--fg-secondary)' }}>
                          {notif.body}
                        </p>
                      )}
                    </div>
                    {notif.createdAt && (
                      <span className="shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
                        {formatRelativeTime(notif.createdAt)}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {notif.sessionId && (
                      <button
                        type="button"
                        onClick={() =>
                          navigate(`/sessions/${encodeURIComponent(notif.sessionId!)}`)
                        }
                        className="ao-btn-secondary px-2.5 py-1 text-xs"
                      >
                        <span>进入会话</span>
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {unread && (
                      <button
                        type="button"
                        onClick={() => void handleMarkNotificationRead(notif)}
                        className="ao-btn-secondary px-2.5 py-1 text-xs"
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>标为已读</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </section>
      ) : (
        <div className="space-y-3">
          {/* Global approvals (only when host supports /api/v1/approvals) */}
          {hasVisibleGlobalApprovals && (
              <section className="space-y-2.5" aria-label="全局审批请求">
                <h2
                  className="text-xs font-semibold uppercase tracking-wide"
                  style={{ color: 'var(--muted)' }}
                >
                  桌面/站点全局审批（{data.globalPending.length}）
                </h2>
                {data.globalPending.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`global-approval-${item.id}`}
                    className="ao-card space-y-2.5 p-3.5"
                    style={{ borderColor: 'var(--warning)' }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <div
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl"
                          style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                        >
                          <Globe className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-xs font-bold">
                            {item.action || '全局操作审批'}
                          </div>
                          {item.site && (
                            <div className="truncate font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                              {item.site}
                            </div>
                          )}
                        </div>
                      </div>
                      {item.sessionId && (
                        <button
                          type="button"
                          onClick={() =>
                            navigate(`/sessions/${encodeURIComponent(item.sessionId!)}`)
                          }
                          className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border px-2 py-1 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--surface-elevated)',
                            borderColor: 'var(--border-strong)',
                            color: 'var(--accent)',
                          }}
                        >
                          <span>会话</span>
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    {item.summary && (
                      <p className="m-0 text-xs leading-relaxed" style={{ color: 'var(--fg-secondary)' }}>
                        {item.summary}
                      </p>
                    )}

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busyGlobalId !== null}
                        onClick={() => void handleGlobalDecision(item, 'allow-once')}
                        className="ao-btn-primary flex-1 px-3 py-1.5 text-xs"
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>允许本次</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyGlobalId !== null}
                        onClick={() => void handleGlobalDecision(item, 'allow-site')}
                        className="ao-btn-secondary px-3 py-1.5 text-xs"
                      >
                        <span>允许此站点</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyGlobalId !== null}
                        onClick={() => void handleGlobalDecision(item, 'deny')}
                        className="ao-btn-danger px-3 py-1.5 text-xs"
                      >
                        <X className="h-3.5 w-3.5" />
                        <span>拒绝</span>
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            )}

          {/* Session-level structured approvals + notification/session fallbacks */}
          {hasVisibleSessionContent && (
            <section className="space-y-3" aria-label="会话待处理审批与提问">
              {visibleSessionActions.length > 0 && (
                <div className="space-y-2.5">
                  <h2
                    className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide"
                    style={{ color: 'var(--muted)' }}
                  >
                    {activeTab === 'user_input' ? (
                      <HelpCircle className="h-3.5 w-3.5" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    )}
                    <span>会话内待处理项（{visibleSessionActions.length}）</span>
                  </h2>

                  {visibleSessionActions.map((entry) => (
                    <ApprovalCard
                      key={entry.key}
                      api={api}
                      sessionId={entry.session.id}
                      sessionLabel={`${entry.session.displayName || entry.session.id} · ${entry.session.projectId}`}
                      activity={entry.activity}
                      onResolved={() => void loadApprovals(true)}
                      onJumpToSession={(sid) => navigate(`/sessions/${encodeURIComponent(sid)}`)}
                    />
                  ))}
                </div>
              )}

              {visibleNotificationActions.length > 0 && (
                <div className="space-y-2.5">
                  <h2
                    className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Bell className="h-3.5 w-3.5" />
                    <span>通知 / 会话状态待处理（{visibleNotificationActions.length}）</span>
                  </h2>

                  {visibleNotificationActions.map((action) => {
                    const encodedSessionId = encodeURIComponent(action.session.id);
                    const targetPath =
                      action.mode === 'tui'
                        ? `/sessions/${encodedSessionId}/terminal`
                        : `/sessions/${encodedSessionId}`;
                    const modeLabel =
                      action.mode === 'tui' ? 'TUI' : action.mode === 'chat' ? 'Chat' : '会话';
                    const notification = action.notification;
                    return (
                      <div
                        key={action.key}
                        data-testid={`approval-fallback-${action.session.id}`}
                        className="ao-card space-y-2.5 p-3.5"
                        style={{ borderColor: 'var(--warning)' }}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px] font-bold"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  color: 'var(--accent)',
                                }}
                              >
                                {modeLabel}
                              </span>
                              {action.unread && (
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full"
                                  style={{ backgroundColor: 'var(--accent)' }}
                                />
                              )}
                              <span className="text-xs font-semibold">{action.title}</span>
                            </div>
                            <div
                              className="mt-1 truncate text-[11px]"
                              style={{ color: 'var(--muted)' }}
                            >
                              {action.session.displayName || action.session.id} ·{' '}
                              {action.session.projectId}
                            </div>
                            {action.body && (
                              <p
                                className="mt-1 text-xs leading-relaxed"
                                style={{ color: 'var(--fg-secondary)' }}
                              >
                                {action.body}
                              </p>
                            )}
                          </div>
                          {action.createdAtMs > 0 && (
                            <span
                              className="shrink-0 text-[10px]"
                              style={{ color: 'var(--muted)' }}
                            >
                              {formatRelativeTime(new Date(action.createdAtMs).toISOString())}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => navigate(targetPath)}
                            className="ao-btn-primary px-3 py-1.5 text-xs"
                          >
                            {action.mode === 'tui' ? (
                              <Terminal className="h-3.5 w-3.5" />
                            ) : (
                              <MessageSquare className="h-3.5 w-3.5" />
                            )}
                            <span>{action.mode === 'tui' ? '打开终端' : '进入会话'}</span>
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                          {notification && action.unread && (
                            <button
                              type="button"
                              onClick={() => void handleMarkNotificationRead(notification)}
                              className="ao-btn-secondary px-3 py-1.5 text-xs"
                            >
                              <Check className="h-3.5 w-3.5" />
                              <span>标记已读</span>
                            </button>
                          )}
                          {notification && !action.unread && (
                            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                              通知已读
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {!hasVisibleSessionContent && !hasVisibleGlobalApprovals && (
            data.complete ? (
              <div className="ao-card flex flex-col items-center gap-2.5 p-8 text-center">
                <div
                  className="flex h-11 w-11 items-center justify-center rounded-2xl"
                  style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                >
                  <CheckCircle2 className="h-6 w-6" />
                </div>
                <div className="text-sm font-semibold">当前没有待处理的审批或提问</div>
                <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                  当任意未终止会话发起工具权限申请、结构化提问，或通知中心存在未解决的
                  needs_input 通知时，会自动实时汇总到这里。
                </p>
              </div>
            ) : (
              <div
                className="ao-card flex flex-col items-center gap-2.5 p-8 text-center"
                data-testid="approvals-incomplete-state"
                style={{ borderColor: 'var(--warning)' }}
              >
                <div
                  className="flex h-11 w-11 items-center justify-center rounded-2xl"
                  style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                >
                  <ShieldAlert className="h-6 w-6" />
                </div>
                <div className="text-sm font-semibold">审批状态未知（扫描不完整）</div>
                <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                  部分数据源加载失败或存在未翻完的分页，不能据此判断“没有待办”。请检查网络与鉴权后重试。
                </p>
                <button
                  type="button"
                  onClick={() => void loadApprovals(false)}
                  className="ao-btn-secondary px-3 py-1.5 text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>重新扫描</span>
                </button>
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}
