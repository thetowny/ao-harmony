import {
  Activity,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  RefreshCw,
  Server,
  ShieldCheck,
  Sliders,
  Smartphone,
  Sun,
  Type,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { getPlatformBridge, type PushStatusResult } from '../../bridge';
import {
  useActiveApiClient,
  useEventsStore,
  useHostsStore,
  useSettingsStore,
  type ThemeMode,
} from '../../stores';
import {
  getLastPushTokenSyncResult,
  getPersistedPushTokenSyncResult,
  subscribePushTokenSync,
  syncPushTokenToLocalRelay,
  type PushTokenSyncResult,
} from '../push/pushTokenSync';
import {
  applyAppPreferencesToDocument,
  fetchAgentAccounts,
  fetchAgentReadiness,
  fetchDaemonSettings,
  formatResetTime,
  loadLocalAppPreferences,
  patchDaemonSetting,
  refreshAgentsCatalog,
  saveLocalAppPreferences,
  type AgentAccountView,
  type AgentReadinessItem,
  type DaemonSettingsResponse,
  type FontSizeScale,
  type LocalAppPreferences,
  type QuickTunnelPollOption,
} from './settingsApi';

const CAPABILITY_MATRIX: Array<{
  key: keyof ReturnType<typeof getPlatformBridge>['capabilities'];
  label: string;
  webDesc: string;
  harmonyDesc: string;
}> = [
  {
    key: 'nativeTransport',
    label: '原生网络通道',
    webDesc: '同源开发/反代网关',
    harmonyDesc: 'ArkTS 直连 LAN/HTTPS',
  },
  {
    key: 'hardwareSecureStore',
    label: '硬件安全存储',
    webDesc: 'WebCrypto AES-GCM',
    harmonyDesc: 'AssetStore / HUKS',
  },
  {
    key: 'qrScanner',
    label: '系统相机扫码',
    webDesc: '粘贴 v2 配对码',
    harmonyDesc: 'HarmonyOS Scan Kit',
  },
  {
    key: 'speechRecognition',
    label: '语音听写输入',
    webDesc: 'Web Speech API',
    harmonyDesc: 'Core Speech Kit',
  },
  {
    key: 'haptics',
    label: '触感反馈',
    webDesc: 'navigator.vibrate',
    harmonyDesc: '@ohos.vibrator',
  },
  {
    key: 'localNotifications',
    label: '本地通知提醒',
    webDesc: 'Web Notification',
    harmonyDesc: 'Notification Kit',
  },
];

const POLL_OPTIONS: Array<{ value: QuickTunnelPollOption; label: string }> = [
  { value: 1000, label: '1 秒' },
  { value: 2000, label: '2 秒（默认）' },
  { value: 3000, label: '3 秒' },
  { value: 5000, label: '5 秒（省电）' },
];

const FONT_OPTIONS: Array<{ value: FontSizeScale; label: string; sample: string }> = [
  { value: 'sm', label: '紧凑', sample: '13px' },
  { value: 'md', label: '标准', sample: '14px' },
  { value: 'lg', label: '大号', sample: '16px' },
];

function isAgentReady(ag: AgentReadinessItem): boolean {
  return ag.effectiveReadiness === 'ready' || Boolean(ag.installed && ag.authorized);
}

function isAgentInstalledOrReady(ag: AgentReadinessItem): boolean {
  return ag.installed === true || isAgentReady(ag);
}

function getAgentSortRank(ag: AgentReadinessItem): number {
  if (isAgentReady(ag)) return 0;
  if (ag.installed === true) return 1;
  return 2;
}

function sortAgentsByReadiness(list: AgentReadinessItem[]): AgentReadinessItem[] {
  return [...list].sort((a, b) => {
    const rankDiff = getAgentSortRank(a) - getAgentSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const usageDiff = (b.usageCount ?? 0) - (a.usageCount ?? 0);
    if (usageDiff !== 0) return usageDiff;
    const labelA = (a.label || a.id).toLowerCase();
    const labelB = (b.label || b.id).toLowerCase();
    return labelA.localeCompare(labelB);
  });
}

function getAgentStatusBadge(ag: AgentReadinessItem): {
  label: string;
  style: { backgroundColor: string; color: string; border?: string };
} {
  if (isAgentReady(ag)) {
    return {
      label: '就绪',
      style: { backgroundColor: 'var(--success-soft)', color: 'var(--success)' },
    };
  }
  if (ag.installed === true) {
    if (ag.authStatus === 'unknown') {
      return {
        label: '已安装 · 独立凭据',
        style: { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' },
      };
    }
    return {
      label: '已安装 · 需授权',
      style: { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' },
    };
  }
  if (ag.installed === false) {
    return {
      label: '未安装',
      style: {
        backgroundColor: 'var(--surface)',
        color: 'var(--muted)',
        border: '1px solid var(--border)',
      },
    };
  }
  return {
    label: ag.effectiveReadiness === 'not_ready' ? '未就绪' : '待检测',
    style: { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' },
  };
}

function getAccountStatusLabel(acc: AgentAccountView): string {
  return acc.signedIn
    ? acc.default
      ? '默认 · 已登录'
      : '已登录'
    : acc.default
      ? '默认 · 未登录'
      : '未登录';
}

export function AppSettingsPage() {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const hosts = useHostsStore((s) => s.hosts);
  const tokensByHostId = useHostsStore((s) => s.tokensByHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const activeToken = activeHost ? (tokensByHostId[activeHost.id] ?? null) : null;
  const activeConn = activeHost ? connectionStates[activeHost.id] : null;

  const theme = useSettingsStore((s) => s.theme);
  const effectiveTheme = useSettingsStore((s) => s.effectiveTheme);
  const setTheme = useSettingsStore((s) => s.setTheme);

  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);

  const bridge = getPlatformBridge();

  const [prefs, setPrefs] = useState<LocalAppPreferences>(() => loadLocalAppPreferences());
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [refreshingAgents, setRefreshingAgents] = useState(false);
  const [patchingKey, setPatchingKey] = useState<string | null>(null);
  const [daemonSettings, setDaemonSettings] = useState<DaemonSettingsResponse | null>(null);
  const [daemonSupported, setDaemonSupported] = useState(true);
  const [agents, setAgents] = useState<AgentReadinessItem[]>([]);
  const [showUninstalledAgents, setShowUninstalledAgents] = useState(false);
  const [accounts, setAccounts] = useState<AgentAccountView[]>([]);
  const [showHiddenPlaceholders, setShowHiddenPlaceholders] = useState(false);
  const [accountsWarning, setAccountsWarning] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Huawei Push Kit diagnostic card state
  const [pushStatus, setPushStatus] = useState<PushStatusResult | null>(null);
  const [pushBusy, setPushBusy] = useState<'status' | 'permission' | 'token' | 'copy' | null>(null);
  const [pushNotice, setPushNotice] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);
  const [pushSyncResult, setPushSyncResult] = useState<PushTokenSyncResult | null>(() =>
    getLastPushTokenSyncResult(activeHost?.id),
  );
  const [pushSyncing, setPushSyncing] = useState(false);

  useEffect(() => {
    applyAppPreferencesToDocument(prefs);
  }, [prefs]);

  const updatePrefs = (patch: Partial<LocalAppPreferences>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    saveLocalAppPreferences(next);
    bridge.haptics.impact('light');
  };

  const loadRemoteData = useCallback(async () => {
    if (!api) {
      setDaemonSettings(null);
      setAgents([]);
      setAccounts([]);
      return;
    }
    setLoadingRemote(true);
    setErrorMsg(null);
    try {
      const [settingsRes, readinessRes, accountsRes] = await Promise.allSettled([
        fetchDaemonSettings(api.http),
        fetchAgentReadiness(api.http),
        fetchAgentAccounts(api.http),
      ]);

      if (settingsRes.status === 'fulfilled') {
        setDaemonSupported(settingsRes.value.supported);
        setDaemonSettings(settingsRes.value.settings);
      }
      if (readinessRes.status === 'fulfilled') {
        setAgents(readinessRes.value);
      }
      if (accountsRes.status === 'fulfilled') {
        setAccounts(accountsRes.value.accounts);
        setAccountsWarning(accountsRes.value.warning ?? null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取主机配置失败');
    } finally {
      setLoadingRemote(false);
    }
  }, [api]);

  useEffect(() => {
    void loadRemoteData();
  }, [loadRemoteData]);

  const triggerPushRelayForceSync = useCallback(
    async (tokenOverride?: string | null) => {
      if (bridge.platform !== 'harmony' || !bridge.push || !activeHost || !activeToken) {
        return;
      }
      setPushSyncing(true);
      try {
        const result = await syncPushTokenToLocalRelay(activeHost, activeToken, bridge, {
          force: true,
          activeBaseUrl: activeConn?.activeBaseUrl,
          pushToken: tokenOverride ?? undefined,
        });
        setPushSyncResult(result);
      } finally {
        setPushSyncing(false);
      }
    },
    [activeConn?.activeBaseUrl, activeHost, activeToken, bridge],
  );

  useEffect(() => {
    const hostId = activeHost?.id ?? null;
    setPushSyncResult(getLastPushTokenSyncResult(hostId));
    if (!hostId) return;
    return subscribePushTokenSync((syncedHostId, result) => {
      if (syncedHostId === hostId) {
        setPushSyncResult(result);
      }
    });
  }, [activeHost?.id]);

  useEffect(() => {
    if (!activeHost || !pushStatus?.token || pushStatus.needsVerification) return;
    if (getLastPushTokenSyncResult(activeHost.id)) return;
    const persisted = getPersistedPushTokenSyncResult(
      activeHost,
      pushStatus.token,
      activeConn?.activeBaseUrl,
    );
    if (persisted) {
      setPushSyncResult(persisted);
    }
  }, [activeConn?.activeBaseUrl, activeHost, pushStatus?.needsVerification, pushStatus?.token]);

  const loadPushStatus = useCallback(async () => {
    if (!bridge.push) {
      setPushStatus({
        supported: false,
        configured: false,
        notificationEnabled: false,
        token: null,
        tokenPreview: null,
        errorCode: 'PUSH_BRIDGE_UNAVAILABLE',
        message: '当前运行时未注入 Huawei Push Kit 桥接能力。',
        updatedAt: null,
      });
      return;
    }
    setPushBusy('status');
    try {
      const status = await bridge.push.getStatus();
      let effectiveStatus = status;
      let syncableToken =
        status.token && !status.needsVerification ? status.token : null;

      if (
        !syncableToken &&
        status.supported &&
        status.configured &&
        status.notificationEnabled &&
        !status.needsVerification
      ) {
        const tokenRes = await bridge.push.getToken().catch(() => null);
        if (tokenRes && tokenRes.ok && !tokenRes.needsVerification && tokenRes.token) {
          syncableToken = tokenRes.token;
          effectiveStatus = {
            ...status,
            configured: tokenRes.configured,
            notificationEnabled: tokenRes.notificationEnabled,
            token: tokenRes.token,
            tokenPreview: tokenRes.tokenPreview,
            needsVerification: false,
            errorCode: tokenRes.errorCode ?? null,
            message: tokenRes.message ?? status.message,
            updatedAt: tokenRes.updatedAt ?? status.updatedAt,
          };
        }
      }

      setPushStatus(effectiveStatus);
      if (syncableToken) {
        void triggerPushRelayForceSync(syncableToken);
      }
    } catch (err) {
      setPushStatus({
        supported: bridge.platform === 'harmony',
        configured: false,
        notificationEnabled: false,
        token: null,
        tokenPreview: null,
        errorCode: 'PUSH_STATUS_ERROR',
        message: err instanceof Error ? err.message : String(err),
        updatedAt: null,
      });
    } finally {
      setPushBusy(null);
    }
  }, [bridge, triggerPushRelayForceSync]);

  useEffect(() => {
    let active = true;
    const run = async () => {
      if (!bridge.push) {
        if (active) {
          setPushStatus({
            supported: false,
            configured: false,
            notificationEnabled: false,
            token: null,
            tokenPreview: null,
            errorCode: 'PUSH_BRIDGE_UNAVAILABLE',
            message: '当前运行时未注入 Huawei Push Kit 桥接能力。',
            updatedAt: null,
          });
        }
        return;
      }
      try {
        const status = await bridge.push.getStatus();
        if (active) setPushStatus(status);
      } catch (err) {
        if (active) {
          setPushStatus({
            supported: bridge.platform === 'harmony',
            configured: false,
            notificationEnabled: false,
            token: null,
            tokenPreview: null,
            errorCode: 'PUSH_STATUS_ERROR',
            message: err instanceof Error ? err.message : String(err),
            updatedAt: null,
          });
        }
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [bridge]);

  const handleRequestPushPermission = async () => {
    if (!bridge.push || pushBusy) return;
    setPushBusy('permission');
    setPushNotice(null);
    try {
      const perm = await bridge.push.requestPermission();
      const refreshed = await bridge.push.getStatus().catch(() => null);
      if (refreshed) {
        setPushStatus(refreshed);
      } else {
        setPushStatus((prev) =>
          prev
            ? {
                ...prev,
                notificationEnabled: perm.notificationEnabled,
                errorCode: perm.errorCode ?? prev.errorCode,
              }
            : prev,
        );
      }
      bridge.haptics.impact('light');
      setPushNotice({
        kind: perm.granted ? 'ok' : 'warn',
        text: perm.message || (perm.granted ? '系统通知权限已开启' : '系统通知权限未开启'),
      });
    } catch (err) {
      setPushNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '申请通知权限失败',
      });
    } finally {
      setPushBusy(null);
    }
  };

  const handleFetchPushToken = async () => {
    if (!bridge.push || pushBusy) return;
    setPushBusy('token');
    setPushNotice(null);
    try {
      const res = await bridge.push.getToken();
      const needsVerification = Boolean(res.needsVerification);
      setPushStatus((prev) => ({
        supported: res.supported,
        configured: res.configured,
        notificationEnabled: res.notificationEnabled,
        bundleName: prev?.bundleName,
        // P2-05: never keep an old copyable token after a failed or unverified refresh.
        token: res.ok && !needsVerification ? res.token : null,
        tokenPreview: res.ok ? res.tokenPreview : needsVerification ? (res.tokenPreview ?? prev?.tokenPreview ?? null) : null,
        needsVerification,
        errorCode: res.errorCode ?? null,
        message: res.message ?? null,
        updatedAt: res.ok ? (res.updatedAt ?? null) : needsVerification ? (res.updatedAt ?? prev?.updatedAt ?? null) : null,
      }));
      bridge.haptics.impact(res.ok ? 'light' : 'medium');
      setPushNotice({
        kind: res.ok ? 'ok' : 'warn',
        text:
          res.message ||
          (res.ok ? '已成功获取 Huawei Push Token' : '暂未获取到 Huawei Push Token'),
      });
      if (res.ok && !needsVerification && res.token) {
        void triggerPushRelayForceSync(res.token);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '获取 Push Token 失败';
      setPushStatus((prev) =>
        prev
          ? {
              ...prev,
              token: null,
              needsVerification: Boolean(prev.tokenPreview || prev.updatedAt),
              errorCode: 'PUSH_TOKEN_ERROR',
              message: prev.tokenPreview
                ? `${msg}（上次获取的 Token 待核验，暂不提供复制）`
                : msg,
            }
          : prev,
      );
      setPushNotice({
        kind: 'warn',
        text: msg,
      });
    } finally {
      setPushBusy(null);
    }
  };

  const handleCopyPushToken = async () => {
    const token = pushStatus?.token;
    if (!token || pushStatus?.needsVerification || pushBusy) return;
    setPushBusy('copy');
    try {
      await bridge.clipboard.writeText(token);
      bridge.haptics.notification('success');
      setPushNotice({
        kind: 'ok',
        text: 'Push Token 已复制到剪贴板，可粘贴到 PC Sidecar 配置文件。',
      });
    } catch (err) {
      setPushNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '复制 Push Token 失败',
      });
    } finally {
      setPushBusy(null);
    }
  };

  const handleRefreshAgents = async () => {
    if (!api || refreshingAgents) return;
    setRefreshingAgents(true);
    setErrorMsg(null);
    try {
      await refreshAgentsCatalog(api.http);
      await loadRemoteData();
      setStatusBanner('已重新扫描主机已安装的 Agent');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '刷新 Agent 目录失败');
    } finally {
      setRefreshingAgents(false);
    }
  };

  const handleToggleDaemonFlag = async (
    subPath:
      | 'account-handoff'
      | 'chat-hibernation'
      | 'version-refresh'
      | 'skill-sharing'
      | 'commit-attribution',
    body: Record<string, unknown>,
    label: string,
  ) => {
    if (!api || patchingKey) return;
    setPatchingKey(subPath);
    setErrorMsg(null);
    try {
      const updated = await patchDaemonSetting(api.http, subPath, body);
      setDaemonSettings(updated);
      bridge.haptics.impact('light');
      setStatusBanner(`已更新守护进程设置：${label}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `更新 ${label} 失败`);
    } finally {
      setPatchingKey(null);
    }
  };

  const handleChangeDefaultMode = async (mode: 'chat' | 'tui') => {
    if (!api || patchingKey) return;
    setPatchingKey('session-interface');
    setErrorMsg(null);
    try {
      const updated = await patchDaemonSetting(api.http, 'session-interface', {
        defaultSessionMode: mode,
      });
      setDaemonSettings(updated);
      bridge.haptics.impact('light');
      setStatusBanner(`默认会话模式已切换为 ${mode.toUpperCase()}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新默认会话模式失败');
    } finally {
      setPatchingKey(null);
    }
  };

  const sortedAgents = sortAgentsByReadiness(agents);
  const primaryAgents = sortedAgents.filter(isAgentInstalledOrReady);
  const otherAgents = sortedAgents.filter((ag) => !isAgentInstalledOrReady(ag));
  const hasPrimaryAgents = primaryAgents.length > 0;
  const visibleAccounts = accounts.filter((acc) => !(acc.device && !acc.signedIn));
  const hiddenPlaceholders = accounts.filter((acc) => Boolean(acc.device && !acc.signedIn));
  const hiddenPlaceholderProviders = Array.from(
    new Set(hiddenPlaceholders.map((acc) => acc.provider.toUpperCase())),
  ).join(' / ');
  const themeOptions: Array<{ value: ThemeMode; label: string; icon: typeof Monitor }> = [
    { value: 'system', label: '跟随系统', icon: Monitor },
    { value: 'light', label: '浅色', icon: Sun },
    { value: 'dark', label: '深色', icon: Moon },
  ];
  const diagnosticMessageText = (pushStatus?.message ?? '').trim();
  const pushNoticeText = (pushNotice?.text ?? '').trim();
  const showPushNotice = Boolean(
    pushNotice && pushNoticeText && pushNoticeText !== diagnosticMessageText,
  );
  const showPushSyncStatus = Boolean(
    pushSyncing ||
      (pushSyncResult &&
        (pushSyncResult.ok ||
          pushSyncResult.status === 'unreachable' ||
          pushSyncResult.status === 'unauthorized' ||
          pushSyncResult.status === 'error' ||
          (pushSyncResult.status === 'skipped' &&
            pushSyncResult.reason === 'no_private_lan_endpoint' &&
            Boolean(pushStatus?.token)))),
  );

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold">应用与主机设置</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            主题、连接偏好、本地守护进程选项与运行时能力检测
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/usage')}
          className="ao-btn-secondary px-3 py-1.5 text-xs"
        >
          <Activity className="h-3.5 w-3.5" />
          <span>用量统计</span>
        </button>
      </div>

      {statusBanner && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-medium"
          style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
        >
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span>{statusBanner}</span>
        </div>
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

      {/* 1. Theme Switcher */}
      <section className="ao-card space-y-3 p-4" aria-label="外观主题设置">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-semibold">外观主题</div>
          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
            当前生效：{effectiveTheme === 'dark' ? '深色' : '浅色'}
          </span>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {themeOptions.map(({ value, label, icon: Icon }) => {
            const active = theme === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setTheme(value)}
                aria-pressed={active}
                className="flex flex-col items-center gap-1.5 rounded-xl border py-2.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Host Connection Preferences & Typography */}
      <section className="ao-card space-y-3.5 p-4" aria-label="连接与显示偏好">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Sliders className="h-4 w-4" style={{ color: 'var(--accent)' }} />
          <span>连接与显示偏好</span>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs font-medium" style={{ color: 'var(--fg-secondary)' }}>
            通知中心 Quick Tunnel 轮询间隔
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {POLL_OPTIONS.map((opt) => {
              const active = prefs.quickTunnelPollMs === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updatePrefs({ quickTunnelPollMs: opt.value })}
                  aria-pressed={active}
                  className="rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors"
                  style={
                    active
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent)',
                          color: 'var(--accent)',
                        }
                      : {
                          backgroundColor: 'var(--surface-elevated)',
                          borderColor: 'var(--border)',
                          color: 'var(--fg-secondary)',
                        }
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--fg-secondary)' }}>
            <Type className="h-3.5 w-3.5" />
            <span>阅读与代码字体大小</span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {FONT_OPTIONS.map((opt) => {
              const active = prefs.fontSize === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updatePrefs({ fontSize: opt.value })}
                  aria-pressed={active}
                  className="flex flex-col items-center rounded-xl border py-2 text-xs font-medium transition-colors"
                  style={
                    active
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent)',
                          color: 'var(--accent)',
                        }
                      : {
                          backgroundColor: 'var(--surface-elevated)',
                          borderColor: 'var(--border)',
                          color: 'var(--fg-secondary)',
                        }
                  }
                >
                  <span>{opt.label}</span>
                  <span className="font-mono text-[10px] opacity-75">{opt.sample}</span>
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/hosts')}
          className="ao-card-elevated flex w-full items-center justify-between gap-2 p-3 text-left"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Server className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold">
                {activeHost ? `当前主机：${activeHost.name}` : '管理配对主机'}
              </div>
              <div className="truncate font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                已保存 {hosts.length} 台 · {activeConn?.activeBaseUrl || '未连接'}
              </div>
            </div>
          </div>
          <ChevronRight className="h-4 w-4 shrink-0" style={{ color: 'var(--muted)' }} />
        </button>
      </section>

      {/* 3. Local Daemon Settings (non-cloud) */}
      <section className="ao-card space-y-3 p-4" aria-label="本地守护进程设置">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Cpu className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <span>守护进程本地配置</span>
          </div>
          {loadingRemote && <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--muted)' }} />}
        </div>

        {!activeHost || !api ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            连接自托管主机后，可在此同步查看与调整本地守护进程运行开关。
          </p>
        ) : !daemonSupported || !daemonSettings ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            当前主机未返回守护进程全局配置或版本暂不支持该接口。
          </p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium">默认新建会话界面</div>
              <div className="flex gap-1.5">
                {(['chat', 'tui'] as const).map((mode) => {
                  const active = daemonSettings.defaultSessionMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={patchingKey !== null}
                      onClick={() => void handleChangeDefaultMode(mode)}
                      className="rounded-lg border px-2.5 py-1 text-xs font-semibold uppercase"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              borderColor: 'var(--accent)',
                              color: 'var(--accent)',
                            }
                          : {
                              backgroundColor: 'var(--surface-elevated)',
                              borderColor: 'var(--border)',
                              color: 'var(--fg-secondary)',
                            }
                      }
                    >
                      {mode}
                    </button>
                  );
                })}
              </div>
            </div>

            {(
              [
                {
                  subPath: 'account-handoff' as const,
                  field: 'accountHandoff' as const,
                  label: '限额自动切换账号',
                  desc: '触发速率限制时自动接管至同 Agent 其他可用账号重试',
                },
                {
                  subPath: 'chat-hibernation' as const,
                  field: 'chatHibernationEnabled' as const,
                  label: '空闲对话自动休眠',
                  desc: '释放长时间无交互会话的内存占用',
                },
                {
                  subPath: 'skill-sharing' as const,
                  field: 'skillSharing' as const,
                  label: '跨 Agent 技能共享',
                  desc: '同步 ~/.agents / ~/.claude / ~/.codex 本地技能',
                },
                {
                  subPath: 'version-refresh' as const,
                  field: 'versionRefresh' as const,
                  label: 'Harness 升级热重启',
                  desc: '空闲会话在 Agent CLI 升级后自动重载新版本',
                },
              ] as const
            ).map((item) => {
              const checked = Boolean(daemonSettings[item.field]);
              return (
                <div
                  key={item.subPath}
                  className="flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5"
                  style={{
                    backgroundColor: 'var(--surface-elevated)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold">{item.label}</div>
                    <div className="mt-0.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                      {item.desc}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    aria-label={item.label}
                    disabled={patchingKey !== null}
                    onClick={() =>
                      void handleToggleDaemonFlag(
                        item.subPath,
                        { enabled: !checked },
                        item.label,
                      )
                    }
                    className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors"
                    style={{
                      backgroundColor: checked ? 'var(--accent)' : 'var(--border-strong)',
                    }}
                  >
                    <span
                      className="inline-block h-4 w-4 rounded-full bg-white transition-transform"
                      style={{
                        transform: checked ? 'translateX(22px)' : 'translateX(4px)',
                      }}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Installed Agent Readiness */}
      <section className="ao-card space-y-3 p-4" aria-label="已安装 Agent 就绪状态">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Bot className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <span>已安装 Agent 就绪状态</span>
          </div>
          {api && (
            <button
              type="button"
              onClick={() => void handleRefreshAgents()}
              disabled={refreshingAgents}
              className="ao-btn-secondary px-2.5 py-1 text-xs"
            >
              <RefreshCw className={`h-3 w-3 ${refreshingAgents ? 'animate-spin' : ''}`} />
              <span>刷新</span>
            </button>
          )}
        </div>

        {!api ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            连接主机后显示本地已安装与已授权的 Agent 列表。
          </p>
        ) : sortedAgents.length === 0 ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            暂未检测到已安装的 Agent。
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(hasPrimaryAgents ? primaryAgents : sortedAgents).map((ag) => {
                const badge = getAgentStatusBadge(ag);
                return (
                  <div
                    key={ag.id}
                    data-testid={`agent-readiness-${ag.id}`}
                    className="ao-card-elevated flex items-center justify-between gap-2 p-3"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">{ag.label || ag.id}</div>
                      <div className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                        {ag.id} · 累计 {ag.usageCount ?? 0} 次
                      </div>
                    </div>
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                      style={badge.style}
                    >
                      {badge.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {hasPrimaryAgents && otherAgents.length > 0 && (
              <div className="space-y-2">
                <button
                  type="button"
                  aria-expanded={showUninstalledAgents}
                  onClick={() => setShowUninstalledAgents((prev) => !prev)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors"
                  style={{
                    backgroundColor: 'var(--surface-elevated)',
                    borderColor: 'var(--border)',
                    color: 'var(--muted)',
                  }}
                >
                  {showUninstalledAgents ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                      <span>收起未安装 Agent</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                      <span>查看其余 {otherAgents.length} 个未安装 Agent</span>
                    </>
                  )}
                </button>

                {showUninstalledAgents && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {otherAgents.map((ag) => {
                      const badge = getAgentStatusBadge(ag);
                      return (
                        <div
                          key={ag.id}
                          data-testid={`agent-readiness-${ag.id}`}
                          className="ao-card-elevated flex items-center justify-between gap-2 p-3 opacity-80"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold">{ag.label || ag.id}</div>
                            <div className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                              {ag.id} · 累计 {ag.usageCount ?? 0} 次
                            </div>
                          </div>
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                            style={badge.style}
                          >
                            {badge.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 5. Accounts Overview */}
      <section className="ao-card space-y-3 p-4" aria-label="多账号状态">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <KeyRound className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <span>Agent 订阅账号列表</span>
          </div>
          <p className="m-0 text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            仅展示 Orchestrator 托管的 Claude / Codex 订阅配额账号；DeepSeek (DSH) 与 Agy 凭据由各自客户端独立管理。
          </p>
        </div>

        {!api ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            连接主机后查看 Claude / Codex 多账号状态与额度窗口。
          </p>
        ) : accountsWarning ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            {accountsWarning}
          </p>
        ) : accounts.length === 0 ? (
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            当前主机尚未配置额外的多订阅账号。
          </p>
        ) : (
          <div className="space-y-2">
            {visibleAccounts.length === 0 ? (
              <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
                当前主机尚未登录托管的 Claude / Codex 订阅账号。
              </p>
            ) : (
              visibleAccounts.map((acc) => (
                <div
                  key={acc.id}
                  data-testid={`agent-account-${acc.id}`}
                  className="ao-card-elevated space-y-1.5 p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-semibold">{acc.name || acc.email || acc.id}</span>
                      <span
                        className="ml-1.5 rounded px-1.5 py-0.5 text-[10px] uppercase"
                        style={{ backgroundColor: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {acc.provider}
                      </span>
                    </div>
                    <span
                      className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                      style={
                        acc.signedIn
                          ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                          : { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
                      }
                    >
                      {getAccountStatusLabel(acc)}
                    </span>
                  </div>
                  {acc.limits?.windows?.map((w) => (
                    <div
                      key={w.id}
                      className="flex items-center justify-between text-[11px]"
                      style={{ color: 'var(--muted)' }}
                    >
                      <span>{w.label}</span>
                      <span className="font-mono">
                        已用 {Math.round(w.usedPercent)}% · {formatResetTime(w.resetsAt)}
                      </span>
                    </div>
                  ))}
                </div>
              ))
            )}

            {hiddenPlaceholders.length > 0 && (
              <div className="space-y-2 pt-0.5">
                <button
                  type="button"
                  aria-expanded={showHiddenPlaceholders}
                  onClick={() => setShowHiddenPlaceholders((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>
                    {showHiddenPlaceholders
                      ? `收起 ${hiddenPlaceholders.length} 个未登录本机占位（${hiddenPlaceholderProviders}）`
                      : `已隐藏 ${hiddenPlaceholders.length} 个未登录本机占位（${hiddenPlaceholderProviders}），点击展开查看`}
                  </span>
                  {showHiddenPlaceholders ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  )}
                </button>

                {showHiddenPlaceholders &&
                  hiddenPlaceholders.map((acc) => (
                    <div
                      key={acc.id}
                      data-testid={`agent-account-${acc.id}`}
                      className="ao-card-elevated space-y-1.5 p-3 text-xs opacity-85"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-semibold">{acc.name || acc.email || acc.id}</span>
                          <span
                            className="ml-1.5 rounded px-1.5 py-0.5 text-[10px] uppercase"
                            style={{ backgroundColor: 'var(--surface)', color: 'var(--muted)' }}
                          >
                            {acc.provider}
                          </span>
                        </div>
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                          style={
                            acc.signedIn
                              ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                              : { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
                          }
                        >
                          {getAccountStatusLabel(acc)}
                        </span>
                      </div>
                      {acc.limits?.windows?.map((w) => (
                        <div
                          key={w.id}
                          className="flex items-center justify-between text-[11px]"
                          style={{ color: 'var(--muted)' }}
                        >
                          <span>{w.label}</span>
                          <span className="font-mono">
                            已用 {Math.round(w.usedPercent)}% · {formatResetTime(w.resetsAt)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 6. Offline Push (Huawei Push Kit) Diagnostic Card */}
      <section className="ao-card space-y-3 p-4" aria-label="离线推送（Huawei Push Kit）">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Bell className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <span>离线推送（Huawei Push Kit）</span>
          </div>
          <span
            data-testid="push-kit-status-badge"
            className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
            style={
              pushStatus?.needsVerification
                ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                : pushStatus?.token
                  ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                  : pushStatus?.supported && pushStatus?.configured
                    ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                    : pushStatus?.supported
                      ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                      : { backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }
            }
          >
            {pushStatus?.needsVerification
              ? '待核验'
              : pushStatus?.token
                ? '已获取 Token'
                : pushStatus?.supported && pushStatus?.configured
                  ? 'AGC 已配置'
                  : pushStatus?.supported
                    ? '待配置 AGC'
                    : '仅鸿蒙 HAP 可用'}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>系统通知权限</div>
            <div
              data-testid="push-notification-permission"
              className="mt-0.5 font-semibold"
              style={{
                color: pushStatus?.notificationEnabled ? 'var(--success)' : 'var(--warning)',
              }}
            >
              {pushStatus?.notificationEnabled ? '已开启' : '未开启'}
            </div>
          </div>
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>Push Kit 配置</div>
            <div
              data-testid="push-kit-config-state"
              className="mt-0.5 truncate font-mono font-semibold"
              style={{
                color: pushStatus?.configured ? 'var(--success)' : 'var(--muted)',
              }}
            >
              {pushStatus?.configured
                ? '已就绪'
                : pushStatus?.supported
                  ? `未配置 (${pushStatus.bundleName || 'com.ao.harmony'})`
                  : 'Web 不可用'}
            </div>
          </div>
        </div>

        {pushStatus?.token && !pushStatus.needsVerification && (
          <div
            data-testid="push-token-box"
            className="ao-card-elevated flex items-center justify-between gap-2 p-2.5 text-xs"
          >
            <div className="min-w-0">
              <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                Huawei Push Token（脱敏摘要）
              </div>
              <div className="mt-0.5 truncate font-mono text-xs font-semibold">
                {pushStatus.tokenPreview || pushStatus.token}
              </div>
            </div>
            <button
              type="button"
              disabled={pushBusy !== null}
              onClick={() => void handleCopyPushToken()}
              className="ao-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
            >
              <Copy className="h-3.5 w-3.5" />
              <span>复制 Push Token</span>
            </button>
          </div>
        )}

        {pushStatus?.needsVerification && (
          <div
            data-testid="push-token-unverified-box"
            className="rounded-xl px-3 py-2 text-[11px] leading-relaxed"
            style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
          >
            <div className="font-semibold">
              上次获取的 Push Token 当前待核验（已暂停复制，避免写入失效旧值）
            </div>
            {pushStatus.tokenPreview && (
              <div className="mt-0.5 font-mono opacity-85">
                上次摘要：{pushStatus.tokenPreview}
                {pushStatus.updatedAt
                  ? ` · 上次获取：${new Date(pushStatus.updatedAt).toLocaleString('zh-CN')}`
                  : ''}
              </div>
            )}
          </div>
        )}

        {showPushSyncStatus && (
          <div
            data-testid="push-relay-sync-status"
            className="flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] leading-relaxed"
            style={
              pushSyncing
                ? { backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }
                : pushSyncResult?.ok
                  ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                  : { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
            }
          >
            {pushSyncing ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>正在同步 Push Token 至本机推送中继…</span>
              </>
            ) : (
              <>
                {pushSyncResult?.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Server className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{pushSyncResult?.message}</span>
              </>
            )}
          </div>
        )}

        {(pushStatus?.message || pushStatus?.errorCode) && (
          <div
            data-testid="push-kit-diagnostic-message"
            className="rounded-xl px-3 py-2 text-[11px] leading-relaxed"
            style={
              pushStatus.token
                ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                : { backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }
            }
          >
            {pushStatus.errorCode && (
              <span className="mr-1.5 font-mono font-semibold">[{pushStatus.errorCode}]</span>
            )}
            <span>{pushStatus.message}</span>
          </div>
        )}

        {showPushNotice && pushNotice && (
          <div
            role="status"
            data-testid="push-kit-action-notice"
            className="rounded-xl px-3 py-2 text-xs"
            style={
              pushNotice.kind === 'ok'
                ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                : { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
            }
          >
            {pushNotice.text}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={pushBusy !== null}
            onClick={() => void handleRequestPushPermission()}
            className="ao-btn-secondary px-3 py-1.5 text-xs"
          >
            {pushBusy === 'permission' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Bell className="h-3.5 w-3.5" />
            )}
            <span>申请通知权限</span>
          </button>
          <button
            type="button"
            disabled={pushBusy !== null}
            onClick={() => void handleFetchPushToken()}
            className="ao-btn-primary px-3 py-1.5 text-xs"
          >
            {pushBusy === 'token' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <KeyRound className="h-3.5 w-3.5" />
            )}
            <span>获取 Push Token</span>
          </button>
          <button
            type="button"
            disabled={pushBusy !== null}
            onClick={() => void loadPushStatus()}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${pushBusy === 'status' ? 'animate-spin' : ''}`} />
            <span>刷新状态</span>
          </button>
        </div>
      </section>

      {/* 7. Runtime Environment & Web vs HarmonyOS HAP Capability Matrix */}
      <section className="ao-card space-y-3 p-4" aria-label="运行环境与能力检测矩阵">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Smartphone className="h-4 w-4" style={{ color: 'var(--success)' }} />
            <span>运行环境与能力矩阵（Web vs 鸿蒙 HAP）</span>
          </div>
          <span
            data-testid="runtime-platform-badge"
            className="rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold"
            style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {bridge.platform === 'harmony' ? 'HarmonyOS HAP' : 'Web Browser'}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>当前运行时</div>
            <div className="mt-0.5 font-mono font-semibold">
              {bridge.platform === 'harmony' ? 'HarmonyOS Native' : 'Web (Proxy Mode)'}
            </div>
          </div>
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>实时事件通道</div>
            <div className="mt-0.5 font-mono font-semibold">
              {streamStatus} · {streamMode === 'polling' ? '轮询' : 'SSE'}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border)', color: 'var(--muted)' }}>
                <th className="py-1.5 pr-2 font-medium">能力项</th>
                <th className="py-1.5 pr-2 font-medium">当前状态</th>
                <th className="py-1.5 font-medium">Web / HAP 对照</th>
              </tr>
            </thead>
            <tbody>
              {CAPABILITY_MATRIX.map((row) => {
                const enabled = bridge.capabilities[row.key];
                return (
                  <tr
                    key={row.key}
                    style={{ borderBottom: '1px solid var(--border)' }}
                  >
                    <td className="py-2 pr-2 font-medium">{row.label}</td>
                    <td className="py-2 pr-2">
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={
                          enabled
                            ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
                            : { backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }
                        }
                      >
                        {enabled ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : (
                          <XCircle className="h-3 w-3" />
                        )}
                        {enabled ? '已启用' : '降级'}
                      </span>
                    </td>
                    <td className="py-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                      {bridge.platform === 'harmony' ? row.harmonyDesc : row.webDesc}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="flex items-start gap-2 pt-1 text-[11px]" style={{ color: 'var(--muted)' }}>
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--success)' }} />
          <span>
            已跳过全部 7 个 AO Cloud 商业托管云路由，仅直连本地/自托管守护进程移动监听端口，安全红线持续阻断{' '}
            <code className="font-mono">127.0.0.1:3001</code>。
          </span>
        </div>
      </section>
    </div>
  );
}
