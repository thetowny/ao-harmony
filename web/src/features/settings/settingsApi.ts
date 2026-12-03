import type { AOHttpClient, AgentModelInfo } from '../../api';
import { AOApiError, isRouteNotFoundError } from '../../api';

export interface AgentAccountLimitWindow {
  id: string;
  label: string;
  usedPercent: number;
  durationMinutes?: number;
  resetsAt?: string | null;
}

export interface AgentAccountView {
  id: string;
  provider: 'claude' | 'codex' | string;
  device: boolean;
  kind: 'subscription' | 'setup_token' | 'api_key' | 'metered' | string;
  default: boolean;
  signedIn: boolean;
  loggedIn: boolean;
  name?: string;
  email?: string;
  orgName?: string;
  plan?: string;
  keyHint?: string;
  color?: string;
  problem?: string;
  problemKind?: string;
  limits?: {
    fetchedAt?: string;
    windows: AgentAccountLimitWindow[];
    resetCredits?: number | null;
  };
}

export interface AgentAccountsResult {
  supported: boolean;
  accounts: AgentAccountView[];
  warning?: string;
}

export interface SessionAgentAccounts {
  claude?: string;
  codex?: string;
  [provider: string]: string | undefined;
}

export interface AgentReadinessItem {
  id: string;
  label: string;
  effectiveReadiness: 'ready' | 'not_ready' | 'unknown' | string;
  usageCount: number;
  lastUsedAt?: string | null;
  canStopTurn?: boolean;
  installed?: boolean;
  authorized?: boolean;
  authStatus?: 'authorized' | 'unauthorized' | 'unknown' | string;
}

export interface DaemonSettingsResponse {
  defaultSessionMode: 'chat' | 'tui' | string;
  chatHarnesses: string[];
  client: string;
  localEnabled: boolean;
  chatHibernationEnabled: boolean;
  versionRefresh: boolean;
  computerUse: boolean;
  accountHandoff: boolean;
  commitAttribution: boolean;
  skillSharing: boolean;
  sessionRetentionDays: number;
  trackerIntakeEnabled: boolean;
}

export interface ChatPermissionModeOption {
  value: string;
  label: string;
  description: string;
}

export interface ProviderSwitchPayload {
  targetHarness: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  fastMode?: boolean;
  force?: boolean;
}

export interface ProviderSwitchResult {
  status: string;
  settingsUpdated?: boolean;
  stoppedTurn?: boolean;
  warnings?: string[];
}

export type FontSizeScale = 'sm' | 'md' | 'lg';
export type QuickTunnelPollOption = 1000 | 2000 | 3000 | 5000;

export interface LocalAppPreferences {
  quickTunnelPollMs: QuickTunnelPollOption;
  fontSize: FontSizeScale;
  autoRefreshModels: boolean;
}

const APP_PREFS_STORAGE_KEY = 'ao.harmony.app-prefs.v1';

export const DEFAULT_APP_PREFERENCES: LocalAppPreferences = {
  quickTunnelPollMs: 2000,
  fontSize: 'md',
  autoRefreshModels: true,
};

export const PERMISSION_MODE_CATALOG: ChatPermissionModeOption[] = [
  {
    value: 'default',
    label: '默认询问 (default)',
    description: '高风险工具与写入操作需手动确认审批',
  },
  {
    value: 'accept-edits',
    label: '自动接受编辑 (accept-edits)',
    description: '文件编辑自动放行，命令行执行仍需审批',
  },
  {
    value: 'auto',
    label: '智能自动 (auto)',
    description: '按守护进程策略自动放行常规开发动作',
  },
  {
    value: 'bypass-permissions',
    label: '跳过权限检查 (bypass-permissions)',
    description: '全自动执行所有工具调用，请仅在可信沙箱开启',
  },
];

export const DEFAULT_EFFORT_OPTIONS = ['low', 'medium', 'high', 'max'] as const;

export function loadLocalAppPreferences(): LocalAppPreferences {
  if (typeof window === 'undefined') return DEFAULT_APP_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(APP_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<LocalAppPreferences>;
    const poll = parsed.quickTunnelPollMs;
    const validPoll: QuickTunnelPollOption =
      poll === 1000 || poll === 2000 || poll === 3000 || poll === 5000 ? poll : 2000;
    const fs = parsed.fontSize;
    const validFont: FontSizeScale = fs === 'sm' || fs === 'md' || fs === 'lg' ? fs : 'md';
    return {
      quickTunnelPollMs: validPoll,
      fontSize: validFont,
      autoRefreshModels:
        typeof parsed.autoRefreshModels === 'boolean' ? parsed.autoRefreshModels : true,
    };
  } catch {
    return DEFAULT_APP_PREFERENCES;
  }
}

export function saveLocalAppPreferences(prefs: LocalAppPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(APP_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
  applyAppPreferencesToDocument(prefs);
}

export function applyAppPreferencesToDocument(prefs: LocalAppPreferences): void {
  if (typeof document === 'undefined') return;
  const px = prefs.fontSize === 'sm' ? '13px' : prefs.fontSize === 'lg' ? '16px' : '14px';
  document.documentElement.dataset.fontSize = prefs.fontSize;
  document.documentElement.style.setProperty('--ao-font-size-base', px);
  document.documentElement.style.fontSize = px;
}

export function normalizeConversationModel(raw: Record<string, unknown>): AgentModelInfo {
  return {
    id: String(raw.id ?? ''),
    label:
      typeof raw.displayName === 'string' && raw.displayName
        ? raw.displayName
        : typeof raw.label === 'string' && raw.label
          ? raw.label
          : String(raw.id ?? ''),
    provider: typeof raw.provider === 'string' ? raw.provider : undefined,
    contextWindow: typeof raw.contextWindow === 'number' ? raw.contextWindow : undefined,
    defaultEffort: typeof raw.defaultEffort === 'string' ? raw.defaultEffort : undefined,
    efforts: Array.isArray(raw.efforts)
      ? raw.efforts.filter((e): e is string => typeof e === 'string')
      : undefined,
    isDefault: Boolean(raw.default ?? raw.isDefault),
    supportsFast: typeof raw.supportsFast === 'boolean' ? raw.supportsFast : undefined,
    unavailableReason:
      typeof raw.unavailableReason === 'string' ? raw.unavailableReason : undefined,
  };
}

export async function fetchAgentAccounts(
  http: AOHttpClient,
  refresh = false,
): Promise<AgentAccountsResult> {
  try {
    const res = await http.request<{ accounts?: AgentAccountView[] }>({
      method: 'GET',
      path: '/api/v1/agents/accounts',
      query: refresh ? { refresh: true } : undefined,
    });
    return {
      supported: true,
      accounts: Array.isArray(res?.accounts) ? res.accounts : [],
    };
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && (err.status === 501 || err.status === 403))) {
      return {
        supported: false,
        accounts: [],
        warning:
          err instanceof AOApiError && err.status === 403
            ? '当前连接被 Origin 策略拦截，请在代理或鸿蒙原生网络下查看多账号列表。'
            : '当前守护进程版本未开启多账号管理接口。',
      };
    }
    throw err;
  }
}

export async function fetchSessionAgentAccounts(
  http: AOHttpClient,
  sessionId: string,
): Promise<SessionAgentAccounts> {
  try {
    const res = await http.request<SessionAgentAccounts>({
      method: 'GET',
      path: `/api/v1/agents/accounts/sessions/${encodeURIComponent(sessionId)}`,
    });
    return res && typeof res === 'object' ? res : {};
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && (err.status === 501 || err.status === 403))) {
      return {};
    }
    throw err;
  }
}

export async function switchSessionAgentAccount(
  http: AOHttpClient,
  sessionId: string,
  accountId: string,
  stopTurn = false,
): Promise<void> {
  await http.request({
    method: 'PUT',
    path: `/api/v1/agents/accounts/sessions/${encodeURIComponent(sessionId)}`,
    body: { accountId, stopTurn },
  });
}

interface AgentCatalogEntry {
  id: string;
  label?: string;
  authStatus?: string;
  usageCount?: number;
  lastUsedAt?: string | null;
}

interface AgentCatalogResponse {
  supported?: AgentCatalogEntry[];
  installed?: AgentCatalogEntry[];
  authorized?: AgentCatalogEntry[];
}

function buildCatalogLookup(catalog: AgentCatalogResponse | null | undefined) {
  const hasInstalledList = Array.isArray(catalog?.installed);
  const hasAuthorizedList = Array.isArray(catalog?.authorized);
  const installedIds = new Set((catalog?.installed ?? []).map((a) => a.id));
  const authIds = new Set((catalog?.authorized ?? []).map((a) => a.id));
  const byId = new Map<string, AgentCatalogEntry>();

  for (const item of [
    ...(catalog?.supported ?? []),
    ...(catalog?.installed ?? []),
    ...(catalog?.authorized ?? []),
  ]) {
    if (!item?.id) continue;
    const prev = byId.get(item.id);
    byId.set(item.id, {
      id: item.id,
      label: item.label || prev?.label,
      authStatus: item.authStatus ?? prev?.authStatus,
      usageCount: item.usageCount ?? prev?.usageCount,
      lastUsedAt: item.lastUsedAt ?? prev?.lastUsedAt,
    });
  }

  return { hasInstalledList, hasAuthorizedList, installedIds, authIds, byId };
}

function catalogToReadinessList(catalog: AgentCatalogResponse | null | undefined): AgentReadinessItem[] {
  const { installedIds, authIds, byId } = buildCatalogLookup(catalog);
  const out: AgentReadinessItem[] = [];
  for (const item of byId.values()) {
    const isInstalled = installedIds.has(item.id);
    const authStatus = item.authStatus ?? (authIds.has(item.id) ? 'authorized' : undefined);
    const isAuthorized = authIds.has(item.id) || authStatus === 'authorized';
    out.push({
      id: item.id,
      label: item.label || item.id,
      effectiveReadiness: isInstalled && isAuthorized ? 'ready' : isInstalled ? 'unknown' : 'not_ready',
      usageCount: item.usageCount ?? 0,
      lastUsedAt: item.lastUsedAt ?? null,
      installed: isInstalled,
      authorized: isAuthorized,
      authStatus,
    });
  }
  return out;
}

export async function fetchAgentReadiness(http: AOHttpClient): Promise<AgentReadinessItem[]> {
  const [readinessRes, catalogRes] = await Promise.allSettled([
    http.request<{ agents?: AgentReadinessItem[] }>({
      method: 'GET',
      path: '/api/v1/agents/readiness',
    }),
    http.request<AgentCatalogResponse>({
      method: 'GET',
      path: '/api/v1/agents',
    }),
  ]);

  const catalog = catalogRes.status === 'fulfilled' ? catalogRes.value : null;

  if (readinessRes.status === 'fulfilled' && Array.isArray(readinessRes.value?.agents)) {
    const readinessAgents = readinessRes.value.agents;
    if (!catalog) {
      return readinessAgents;
    }

    const { hasInstalledList, hasAuthorizedList, installedIds, authIds, byId } =
      buildCatalogLookup(catalog);
    const merged = new Map<string, AgentReadinessItem>();

    for (const ag of readinessAgents) {
      if (!ag?.id) continue;
      const cat = byId.get(ag.id);
      const installed = hasInstalledList ? installedIds.has(ag.id) : ag.installed;
      const authStatus =
        cat?.authStatus ?? ag.authStatus ?? (authIds.has(ag.id) ? 'authorized' : undefined);
      const authorized = hasAuthorizedList
        ? authIds.has(ag.id) || authStatus === 'authorized'
        : (ag.authorized ?? (authStatus === 'authorized' ? true : undefined));

      merged.set(ag.id, {
        ...ag,
        label: ag.label || cat?.label || ag.id,
        usageCount: ag.usageCount ?? cat?.usageCount ?? 0,
        lastUsedAt: ag.lastUsedAt ?? cat?.lastUsedAt ?? null,
        installed,
        authorized,
        authStatus,
      });
    }

    for (const item of byId.values()) {
      if (merged.has(item.id)) continue;
      const isInstalled = hasInstalledList ? installedIds.has(item.id) : undefined;
      const authStatus = item.authStatus ?? (authIds.has(item.id) ? 'authorized' : undefined);
      const isAuthorized = hasAuthorizedList
        ? authIds.has(item.id) || authStatus === 'authorized'
        : authStatus === 'authorized'
          ? true
          : undefined;
      merged.set(item.id, {
        id: item.id,
        label: item.label || item.id,
        effectiveReadiness:
          isInstalled && isAuthorized ? 'ready' : isInstalled ? 'unknown' : 'not_ready',
        usageCount: item.usageCount ?? 0,
        lastUsedAt: item.lastUsedAt ?? null,
        installed: isInstalled,
        authorized: isAuthorized,
        authStatus,
      });
    }

    return Array.from(merged.values());
  }

  if (readinessRes.status === 'rejected') {
    const err = readinessRes.reason;
    if (!isRouteNotFoundError(err) && !(err instanceof AOApiError && err.status === 501)) {
      throw err;
    }
  }

  if (catalogRes.status === 'fulfilled') {
    return catalogToReadinessList(catalogRes.value);
  }

  throw catalogRes.reason;
}

export async function refreshAgentsCatalog(http: AOHttpClient): Promise<void> {
  await http.request({
    method: 'POST',
    path: '/api/v1/agents/refresh',
  });
}

export async function refreshAgentModels(
  http: AOHttpClient,
  agent: string,
): Promise<AgentModelInfo[]> {
  const res = await http.request<{ models?: Array<Record<string, unknown>> }>({
    method: 'POST',
    path: `/api/v1/agents/${encodeURIComponent(agent)}/models/refresh`,
    timeoutMs: 25_000,
  });
  return Array.isArray(res?.models) ? res.models.map(normalizeConversationModel) : [];
}

export async function fetchChatPermissionModes(
  http: AOHttpClient,
): Promise<Record<string, string[]>> {
  try {
    const res = await http.request<{ agents?: Array<{ agent: string; modes: string[] }> }>({
      method: 'GET',
      path: '/api/v1/agents/chat/permission-modes',
    });
    const out: Record<string, string[]> = {};
    if (Array.isArray(res?.agents)) {
      for (const entry of res.agents) {
        if (entry?.agent && Array.isArray(entry.modes)) {
          out[entry.agent] = entry.modes;
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function switchSessionProvider(
  http: AOHttpClient,
  sessionId: string,
  payload: ProviderSwitchPayload,
): Promise<ProviderSwitchResult> {
  return http.request<ProviderSwitchResult>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/provider-switch`,
    body: payload,
    timeoutMs: 30_000,
  });
}

export async function fetchDaemonSettings(
  http: AOHttpClient,
): Promise<{ supported: boolean; settings: DaemonSettingsResponse | null }> {
  try {
    const res = await http.request<DaemonSettingsResponse>({
      method: 'GET',
      path: '/api/v1/settings',
    });
    return { supported: true, settings: res ?? null };
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && err.status === 501)) {
      return { supported: false, settings: null };
    }
    throw err;
  }
}

export async function patchDaemonSetting(
  http: AOHttpClient,
  subPath:
    | 'session-interface'
    | 'account-handoff'
    | 'chat-hibernation'
    | 'version-refresh'
    | 'skill-sharing'
    | 'commit-attribution'
    | 'computer-use',
  body: Record<string, unknown>,
): Promise<DaemonSettingsResponse> {
  return http.request<DaemonSettingsResponse>({
    method: 'PATCH',
    path: `/api/v1/settings/${subPath}`,
    body,
  });
}

export function formatResetTime(iso?: string | null): string {
  if (!iso) return '未知';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMin = Math.round((ts - Date.now()) / 60_000);
  if (diffMin <= 0) return '即将重置';
  if (diffMin < 60) return `${diffMin} 分钟后重置`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return `${hours}h${mins > 0 ? `${mins}m` : ''} 后重置`;
  return `${Math.round(hours / 24)} 天后重置`;
}
