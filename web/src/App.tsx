import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import { HashRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { getPlatformBridge } from './bridge';
import { AppShell, SessionLayout } from './components/AppShell';
import { ApprovalsPlaceholderPage } from './features/approvals/ApprovalsPlaceholderPage';
import { ChatPlaceholderPage } from './features/chat/ChatPlaceholderPage';
import { HostDetailPage } from './features/hosts/HostDetailPage';
import { HostsSettingsPage } from './features/hosts/HostsSettingsPage';
import { OnboardingPage } from './features/onboarding/OnboardingPage';
import { PairHostPage } from './features/pairing/PairHostPage';
import {
  consumePendingDeepLinkRoute,
  enqueuePendingDeepLinkRoute,
  enqueuePendingPairingDeepLink,
  hasPendingDeepLinkRoute,
  hasPendingPairingDeepLink,
  isHostScopedDeepLinkRoute,
  resolveIncomingDeepLink,
  type DeepLinkRouteTarget,
} from './features/pairing/pendingDeepLink';
import { syncPushTokenToLocalRelay } from './features/push/pushTokenSync';
import { SessionsPlaceholderPage } from './features/sessions/SessionsPlaceholderPage';
import {
  applyThemeToDocument,
  useEventsStore,
  useHostsStore,
  useSettingsStore,
} from './stores';

const TerminalFeatureEntry = lazy(() => import('./features/terminal').then(m => ({ default: m.TerminalFeatureEntry })));
const FilesFeatureEntry = lazy(() => import('./features/files').then(m => ({ default: m.FilesFeatureEntry })));
const PrsReviewsFeatureEntry = lazy(() => import('./features/prs').then(m => ({ default: m.PrsReviewsFeatureEntry })));
const ArtifactsFeatureEntry = lazy(() => import('./features/artifacts').then(m => ({ default: m.ArtifactsFeatureEntry })));
const SettingsFeatureEntry = lazy(() => import('./features/settings').then(m => ({ default: m.SettingsFeatureEntry })));
const UsageNotificationsEntry = lazy(() => import('./features/usage').then(m => ({ default: m.UsageNotificationsEntry })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
});

interface DeepLinkNotice {
  message: string;
  actionPath?: string;
  actionLabel?: string;
  pendingRoute?: string;
  selectableHosts?: Array<{ id: string; name: string }>;
}

function RuntimeBootstrap({
  onDeepLinkResolvingChange,
}: {
  onDeepLinkResolvingChange: (resolving: boolean) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const hydrate = useHostsStore((s) => s.hydrate);
  const hydrated = useHostsStore((s) => s.hydrated);
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const hosts = useHostsStore((s) => s.hosts);
  const tokensByHostId = useHostsStore((s) => s.tokensByHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const probeHost = useHostsStore((s) => s.probeHost);

  const theme = useSettingsStore((s) => s.theme);
  const syncSystemTheme = useSettingsStore((s) => s.syncSystemTheme);

  const connectHostStream = useEventsStore((s) => s.connectHostStream);
  const disconnectStream = useEventsStore((s) => s.disconnectStream);
  const lastActiveHostIdRef = useRef<string | null>(null);
  const deepLinkNavSeqRef = useRef(0);
  const [deepLinkNotice, setDeepLinkNotice] = useState<DeepLinkNotice | null>(null);

  /**
   * P1-02: route navigation guard for incoming deep links / push notification clicks.
   * When a source `hostId` hint is present:
   * - Reject conflicting `hostId` hints explicitly without opening any host's route.
   * - Match ONLY locally paired hosts; if missing/unpaired, block navigation to the
   *   currently active host and display an explicit warning banner.
   * - If the target paired host differs from `activeHostId` (or is not yet identity-verified),
   *   switch via `selectActiveHost(hostId)` and await `probeHost(hostId)` identity verification
   *   before navigating to `/sessions/:id`, `/approvals`, `/notifications`, `/prs/:num`, etc.
   */
  const navigateDeepLinkTarget = useCallback(
    (target: DeepLinkRouteTarget, fromColdStart: boolean) => {
      const seq = ++deepLinkNavSeqRef.current;

      if (target.hostIdConflict) {
        onDeepLinkResolvingChange(false);
        setDeepLinkNotice({
          message: '收到的通知或深链携带了相互冲突的来源主机标识，已阻止自动跳转，避免打开错误主机。',
          actionPath: '/hosts',
          actionLabel: '查看主机',
        });
        if (fromColdStart) {
          navigate('/hosts', { replace: true });
        }
        return;
      }

      if (!target.hostId) {
        const currentStore = useHostsStore.getState();
        // P1-02: when multiple hosts are paired and an incoming notification or host-scoped
        // deep link omits source hostId, NEVER open it directly on the currently active host.
        // Block navigation and prompt the user to choose the intended paired host.
        // Single-host manual deep links remain unobstructed.
        if (currentStore.hosts.length > 1 && isHostScopedDeepLinkRoute(target.route)) {
          onDeepLinkResolvingChange(false);
          setDeepLinkNotice({
            message: `收到的通知或深链缺少来源主机标识，当前已配对 ${currentStore.hosts.length} 台主机，已阻止直接打开当前活跃主机。请选择要打开「${target.route}」的目标主机：`,
            pendingRoute: target.route,
            selectableHosts: currentStore.hosts.map((h) => ({ id: h.id, name: h.name })),
            actionPath: '/hosts',
            actionLabel: '管理主机',
          });
          if (fromColdStart) {
            navigate('/hosts', { replace: true });
          }
          return;
        }
        onDeepLinkResolvingChange(false);
        setDeepLinkNotice(null);
        navigate(target.route, { replace: true });
        return;
      }

      const store = useHostsStore.getState();
      const matchedHost = store.hosts.find((h) => h.id === target.hostId);
      if (!matchedHost) {
        onDeepLinkResolvingChange(false);
        setDeepLinkNotice({
          message: `通知指定的来源主机（${target.hostId}）未在本地配对或已移除，已阻止跳转到当前活跃主机，避免误操作其他主机的会话或审批。`,
          actionPath: '/hosts',
          actionLabel: '管理主机',
        });
        if (fromColdStart) {
          navigate('/hosts', { replace: true });
        }
        return;
      }

      const wasActive = store.activeHostId === matchedHost.id;
      const currentConn = store.connectionStates[matchedHost.id];
      const alreadyVerified =
        wasActive && currentConn?.status === 'connected' && Boolean(currentConn.activeBaseUrl);

      if (alreadyVerified) {
        setDeepLinkNotice(null);
        navigate(target.route, { replace: true });
        if (target.route === '/' || !fromColdStart) {
          onDeepLinkResolvingChange(false);
        }
        return;
      }

      onDeepLinkResolvingChange(true);
      setDeepLinkNotice(null);
      if (!wasActive) {
        store.selectActiveHost(matchedHost.id);
      }

      const resolveProbeOutcome = (result: { status: string; activeBaseUrl: string | null; lastError: string | null }) => {
        if (seq !== deepLinkNavSeqRef.current) return;
        const latest = useHostsStore.getState();
        if (latest.activeHostId !== matchedHost.id) {
          onDeepLinkResolvingChange(false);
          return;
        }
        if (result.status === 'connected' && result.activeBaseUrl) {
          setDeepLinkNotice(null);
          navigate(target.route, { replace: true });
          // Keep deepLinkResolving=true while leaving '/' so DefaultRedirect cannot
          // flash <Navigate to="/sessions" /> before HashRouter commits target.route.
          if (target.route === '/' || !fromColdStart) {
            onDeepLinkResolvingChange(false);
          }
          return;
        }
        onDeepLinkResolvingChange(false);
        setDeepLinkNotice({
          message: `已切换至来源主机「${matchedHost.name}」，但主机身份校验未通过或当前离线（${result.lastError || result.status}），已阻止进入目标页面。`,
          actionPath: `/hosts/${encodeURIComponent(matchedHost.id)}`,
          actionLabel: '查看主机状态',
        });
        if (fromColdStart) {
          navigate(`/hosts/${encodeURIComponent(matchedHost.id)}`, { replace: true });
        }
      };

      void useHostsStore
        .getState()
        .probeHost(matchedHost.id)
        .then((result) => {
          if (seq !== deepLinkNavSeqRef.current) return;
          // If a concurrent foreground/network probe superseded this probe while in flight,
          // wait for the newer probe on the same host to settle instead of misreporting 'probing' as offline.
          if (result.status === 'probing') {
            return new Promise<typeof result>((resolve) => {
              let settled = false;
              let timer: ReturnType<typeof setTimeout> | null = null;
              let unsubscribe: (() => void) | null = null;
              const finish = (finalState: typeof result) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                unsubscribe?.();
                resolve(finalState);
              };
              const checkNow = () => {
                const live = useHostsStore.getState();
                if (seq !== deepLinkNavSeqRef.current || live.activeHostId !== matchedHost.id) {
                  finish(result);
                  return;
                }
                const liveConn = live.connectionStates[matchedHost.id];
                if (!liveConn || liveConn.status !== 'probing') {
                  finish(liveConn ?? result);
                }
              };
              unsubscribe = useHostsStore.subscribe(checkNow);
              timer = setTimeout(() => {
                const liveConn = useHostsStore.getState().connectionStates[matchedHost.id];
                finish(liveConn ?? result);
              }, 8000);
              checkNow();
            }).then(resolveProbeOutcome);
          }
          resolveProbeOutcome(result);
        })
        .catch((err) => {
          if (seq !== deepLinkNavSeqRef.current) return;
          onDeepLinkResolvingChange(false);
          setDeepLinkNotice({
            message: `校验来源主机「${matchedHost.name}」身份失败（${err instanceof Error ? err.message : String(err)}），已阻止自动跳转。`,
            actionPath: `/hosts/${encodeURIComponent(matchedHost.id)}`,
            actionLabel: '查看主机状态',
          });
          if (fromColdStart) {
            navigate(`/hosts/${encodeURIComponent(matchedHost.id)}`, { replace: true });
          }
        });
    },
    [navigate, onDeepLinkResolvingChange],
  );

  useEffect(() => {
    if (location.pathname !== '/') {
      onDeepLinkResolvingChange(false);
    }
  }, [location.pathname, onDeepLinkResolvingChange]);

  useEffect(() => {
    return () => {
      deepLinkNavSeqRef.current += 1;
    };
  }, []);

  // 1. Hydrate stored hosts & secure tokens once on startup
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // 2. Apply & observe system color-scheme changes
  useEffect(() => {
    applyThemeToDocument(theme);
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme, syncSystemTheme]);

  // 3. Bind PlatformBridge system listeners (insets, network switch, foreground resume, deep links)
  useEffect(() => {
    const bridge = getPlatformBridge();
    const triggerActiveHostReprobe = () => {
      const store = useHostsStore.getState();
      const currentId = store.activeHostId;
      if (!currentId) return;
      const conn = store.connectionStates[currentId];
      if (
        conn?.status === 'locked_out' &&
        conn.lockoutUntil !== null &&
        Date.now() < conn.lockoutUntil
      ) {
        return;
      }
      // Always allow re-probing when offline, idle, connected, or switching networks.
      void store.probeHost(currentId);
    };

    const offInsets = bridge.system.onInsetsChange(() => {});
    const offNet = bridge.system.onNetworkChange((state) => {
      if (state.connected) {
        triggerActiveHostReprobe();
      }
    });
    const offLife = bridge.system.onAppLifecycle((state) => {
      if (state === 'foreground') {
        triggerActiveHostReprobe();
      }
    });
    const offDeepLink = bridge.system.onDeepLink((rawUrl) => {
      if (!rawUrl || !rawUrl.trim()) return;
      const resolved = resolveIncomingDeepLink(rawUrl);
      if (!resolved) return;

      if (resolved.kind === 'pair') {
        deepLinkNavSeqRef.current += 1;
        onDeepLinkResolvingChange(false);
        setDeepLinkNotice(null);
        enqueuePendingPairingDeepLink(resolved.rawUrl);
        navigate('/pair', { replace: true });
        return;
      }

      const routeTarget: DeepLinkRouteTarget = {
        route: resolved.route,
        ...(resolved.hostId ? { hostId: resolved.hostId } : {}),
        ...(resolved.hostIdConflict ? { hostIdConflict: true } : {}),
        ...(resolved.source ? { source: resolved.source } : {}),
      };

      // Cold-start guard: queue non-pairing deep links (with hostId hints) until
      // hostsStore hydration finishes so DefaultRedirect does not overwrite the clicked route.
      if (!useHostsStore.getState().hydrated) {
        enqueuePendingDeepLinkRoute(routeTarget);
        return;
      }
      navigateDeepLinkTarget(routeTarget, false);
    });
    return () => {
      offInsets();
      offNet();
      offLife();
      offDeepLink();
    };
  }, [navigate, navigateDeepLinkTarget, onDeepLinkResolvingChange]);

  // 3b. Flush any cold-start deep-link route queued before hydration completed
  useEffect(() => {
    if (!hydrated) return;
    const queuedTarget = consumePendingDeepLinkRoute();
    if (queuedTarget) {
      navigateDeepLinkTarget(queuedTarget, true);
    }
  }, [hydrated, navigateDeepLinkTarget]);

  // 4. Probe active host on initial hydration or host switch (including recovering an offline host)
  useEffect(() => {
    if (!hydrated || !activeHostId) return;
    const hostSwitched = lastActiveHostIdRef.current !== activeHostId;
    lastActiveHostIdRef.current = activeHostId;
    // Read live store state (not render closure) so a cold-start deep-link probe started in
    // Effect 3b during the same commit is never superseded by a duplicate idle probe.
    const conn = useHostsStore.getState().connectionStates[activeHostId];
    if (!conn || conn.status === 'idle' || (hostSwitched && conn.status === 'offline')) {
      void probeHost(activeHostId);
    }
  }, [hydrated, activeHostId, connectionStates, probeHost]);

  // 5. Maintain live SSE / Quick Tunnel polling stream for the active connected host
  useEffect(() => {
    if (!hydrated || !activeHostId) {
      disconnectStream();
      return;
    }
    const token = tokensByHostId[activeHostId];
    const conn = connectionStates[activeHostId];
    if (!token || !conn?.activeBaseUrl || conn.status !== 'connected') {
      disconnectStream();
      return;
    }
    connectHostStream({
      hostId: activeHostId,
      baseUrl: conn.activeBaseUrl,
      token,
    });
  }, [
    hydrated,
    activeHostId,
    hosts,
    tokensByHostId,
    connectionStates,
    connectHostStream,
    disconnectStream,
  ]);

  // 6. Silently sync Huawei Push Token to local LAN Push Relay Sidecar on HarmonyOS connect
  useEffect(() => {
    if (!hydrated || !activeHostId) return;
    const host = hosts.find((h) => h.id === activeHostId);
    const token = tokensByHostId[activeHostId];
    const conn = connectionStates[activeHostId];
    if (!host || !token || conn?.status !== 'connected') return;
    const bridge = getPlatformBridge();
    if (bridge.platform !== 'harmony' || !bridge.push) return;
    void syncPushTokenToLocalRelay(host, token, bridge, {
      activeBaseUrl: conn.activeBaseUrl,
    });
  }, [hydrated, activeHostId, hosts, tokensByHostId, connectionStates]);

  if (!deepLinkNotice) {
    return null;
  }

  return (
    <div
      role="alert"
      data-testid="deeplink-host-guard-banner"
      className="fixed inset-x-3 top-14 z-50 mx-auto flex max-w-lg flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs shadow-lg"
      style={{
        backgroundColor: 'var(--surface)',
        borderColor: 'var(--warning)',
        color: 'var(--warning)',
      }}
    >
      <span className="min-w-0 flex-1 leading-relaxed">{deepLinkNotice.message}</span>
      <div className="flex flex-wrap shrink-0 items-center gap-1.5">
        {deepLinkNotice.pendingRoute &&
          deepLinkNotice.selectableHosts?.map((host) => (
            <button
              key={host.id}
              type="button"
              data-testid={`deeplink-select-host-${host.id}`}
              onClick={() => {
                const targetRoute = deepLinkNotice.pendingRoute!;
                setDeepLinkNotice(null);
                navigateDeepLinkTarget({ route: targetRoute, hostId: host.id }, false);
              }}
              className="ao-btn-primary px-2 py-1 text-[11px]"
            >
              {host.name}
            </button>
          ))}
        {deepLinkNotice.actionPath && deepLinkNotice.actionLabel && (
          <button
            type="button"
            onClick={() => {
              const dest = deepLinkNotice.actionPath!;
              setDeepLinkNotice(null);
              navigate(dest);
            }}
            className="ao-btn-secondary px-2 py-1 text-[11px]"
          >
            {deepLinkNotice.actionLabel}
          </button>
        )}
        <button
          type="button"
          onClick={() => setDeepLinkNotice(null)}
          className="ao-btn-secondary px-2 py-1 text-[11px]"
        >
          知道了
        </button>
      </div>
    </div>
  );
}

function DefaultRedirect({ deepLinkResolving }: { deepLinkResolving: boolean }) {
  const hydrated = useHostsStore((s) => s.hydrated);
  const hosts = useHostsStore((s) => s.hosts);
  const onboardingCompleted = useSettingsStore((s) => s.onboardingCompleted);

  if (hasPendingPairingDeepLink()) {
    return <Navigate to="/pair" replace />;
  }

  if (!hydrated || hasPendingDeepLinkRoute() || deepLinkResolving) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center text-sm"
        style={{ backgroundColor: 'var(--bg)', color: 'var(--muted)' }}
      >
        {deepLinkResolving ? '正在校验来源主机身份...' : '正在初始化 AO Harmony...'}
      </div>
    );
  }

  if (hosts.length === 0 && !onboardingCompleted) {
    return <Navigate to="/onboarding" replace />;
  }

  if (hosts.length === 0) {
    return <Navigate to="/hosts" replace />;
  }

  return <Navigate to="/sessions" replace />;
}

export function App() {
  const [deepLinkResolving, setDeepLinkResolving] = useState(false);

  return (
    <QueryClientProvider client={queryClient}>
      <HashRouter>
        <RuntimeBootstrap onDeepLinkResolvingChange={setDeepLinkResolving} />
        <Routes>
          <Route path="/" element={<DefaultRedirect deepLinkResolving={deepLinkResolving} />} />
          <Route path="/onboarding" element={<OnboardingPage />} />

          <Route element={<AppShell />}>
            {/* M1-1: Pairing & Multi-Host Management */}
            <Route path="/connect" element={<PairHostPage initialMode="manual" />} />
            <Route path="/pair" element={<PairHostPage initialMode="code" />} />
            <Route path="/hosts" element={<HostsSettingsPage />} />
            <Route path="/hosts/:hostId" element={<HostDetailPage />} />

            {/* M1-2A: Projects & Sessions slots */}
            <Route path="/sessions" element={<SessionsPlaceholderPage />} />
            <Route path="/projects" element={<SessionsPlaceholderPage />} />
            <Route path="/projects/:projectId" element={<SessionsPlaceholderPage />} />
            <Route path="/spawn" element={<SessionsPlaceholderPage />} />

            {/* M1-2B: Chat & Approvals slots */}
            <Route path="/chat" element={<ChatPlaceholderPage />} />
            <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />

            <Route path="/sessions/:sessionId" element={<SessionLayout />}>
              <Route index element={<ChatPlaceholderPage />} />
              <Route path="terminal" element={<TerminalFeatureEntry />} />
              <Route path="files" element={<FilesFeatureEntry />} />
              <Route path="diff" element={<FilesFeatureEntry />} />
              <Route path="reviews" element={<PrsReviewsFeatureEntry />} />
              <Route path="artifacts" element={<ArtifactsFeatureEntry />} />
              <Route path="settings" element={<SettingsFeatureEntry />} />
            </Route>
            <Route path="/terminal" element={<TerminalFeatureEntry />} />
            <Route path="/prs" element={<PrsReviewsFeatureEntry />} />
            <Route path="/prs/:prNumber" element={<PrsReviewsFeatureEntry />} />
            <Route path="/reviews" element={<PrsReviewsFeatureEntry />} />
            <Route path="/artifacts" element={<ArtifactsFeatureEntry />} />
            <Route path="/usage" element={<UsageNotificationsEntry />} />
            <Route path="/notifications" element={<UsageNotificationsEntry />} />
            <Route path="/settings" element={<SettingsFeatureEntry />} />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </HashRouter>
    </QueryClientProvider>
  );
}

export default App;
