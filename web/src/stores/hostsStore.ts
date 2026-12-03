import { create } from 'zustand';
import {
  AOApiClient,
  AOHttpClient,
  IncompatibleContractError,
  LockedOutError,
  endpointKey,
  endpointToBaseUrl,
  fetchHostEndpoints,
  fetchIdentity,
  isPinnedKeySecure,
  mergeDiscoveredEndpoints,
  mergeEndpointsLosslessly,
  normalizeDeprioritizedKey,
  pairDevice,
  parseManualUrlToEndpoint,
  parsePairingCode,
  raceHostEndpoints,
  sortEndpointsByPriority,
  type HostEndpoint,
  type PairedHost,
} from '../api';
import { getPlatformBridge } from '../bridge';

const HOSTS_META_KEY = 'ao.harmony.hosts.v1';
const TOKEN_KEY_PREFIX = 'host-token:';
/** Minimum interval between automatic background GET /api/v1/endpoints syncs per host (5 min). */
export const AUTO_ENDPOINT_SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** P1-04: default short-term deprioritization window (60s) for an endpoint whose SSE stream repeatedly failed. */
export const DEFAULT_SSE_DEPRIORITIZE_TTL_MS = 60_000;

/**
 * P0-04 / P2-02: per-host probe & config generation counters.
 * - `probeGenByHost` advances on probe, pin, endpoint edit, re-pair, or deletion.
 * - `hostConfigGenByHost` advances on any host mutation (pair, pin, add/remove endpoint, remove host).
 * - `inFlightEndpointSyncByHost` stores a unique per-request Symbol token so a stale
 *   `refreshHostEndpoints` completion or `finally` can never overwrite newer candidates
 *   or clear a newer sync's in-flight marker.
 * - `deprioritizedBaseUrlsByHost` records recently-failed SSE baseUrls with expiry timestamps
 *   so `raceHostEndpoints` prefers healthy backup endpoints while still verifying hostId/apiVersion.
 */
const probeGenByHost = new Map<string, number>();
const hostConfigGenByHost = new Map<string, number>();
const lastEndpointSyncByHost = new Map<string, number>();
const inFlightEndpointSyncByHost = new Map<string, symbol>();
const deprioritizedBaseUrlsByHost = new Map<string, Map<string, number>>();

function bumpHostProbeGen(hostId: string): number {
  const next = (probeGenByHost.get(hostId) ?? 0) + 1;
  probeGenByHost.set(hostId, next);
  return next;
}

function isCurrentHostProbeGen(hostId: string, gen: number): boolean {
  return probeGenByHost.get(hostId) === gen;
}

function bumpHostConfigGen(hostId: string): number {
  const next = (hostConfigGenByHost.get(hostId) ?? 0) + 1;
  hostConfigGenByHost.set(hostId, next);
  return next;
}

function getHostConfigGen(hostId: string): number {
  return hostConfigGenByHost.get(hostId) ?? 0;
}

function recordDeprioritizedBaseUrl(
  hostId: string,
  baseUrl: string,
  ttlMs = DEFAULT_SSE_DEPRIORITIZE_TTL_MS,
): void {
  const normalized = normalizeDeprioritizedKey(baseUrl);
  if (!normalized || ttlMs <= 0) return;
  let hostMap = deprioritizedBaseUrlsByHost.get(hostId);
  if (!hostMap) {
    hostMap = new Map<string, number>();
    deprioritizedBaseUrlsByHost.set(hostId, hostMap);
  }
  hostMap.set(normalized, Date.now() + ttlMs);
}

function getActiveDeprioritizedBaseUrls(hostId: string, now = Date.now()): string[] {
  const hostMap = deprioritizedBaseUrlsByHost.get(hostId);
  if (!hostMap || hostMap.size === 0) return [];
  const active: string[] = [];
  for (const [url, expiresAt] of hostMap.entries()) {
    if (expiresAt > now) {
      active.push(url);
    } else {
      hostMap.delete(url);
    }
  }
  if (hostMap.size === 0) {
    deprioritizedBaseUrlsByHost.delete(hostId);
  }
  return active;
}

export interface ProbeHostOptions {
  /** P1-04: temporarily deprioritize a baseUrl whose SSE stream repeatedly failed. */
  deprioritizeBaseUrl?: string;
  /** Optional TTL in ms for the temporary deprioritization (defaults to 60s). */
  deprioritizeTtlMs?: number;
}

export type HostConnectionStatus =
  | 'idle'
  | 'probing'
  | 'connected'
  | 'incompatible'
  | 'auth_error'
  | 'locked_out'
  | 'offline';

export interface HostConnectionState {
  status: HostConnectionStatus;
  activeEndpoint: HostEndpoint | null;
  /** Candidate endpoint chosen for the next probe; NOT safe for authenticated calls. */
  candidateBaseUrl: string | null;
  /** Verified base URL for the current hostId; only published after an identity match. */
  activeBaseUrl: string | null;
  latencyMs: number | null;
  apiVersion: number | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  lockoutUntil: number | null;
  /** True when the pinned endpoint failed and probing automatically failed over to another healthy endpoint. */
  fallbackFromPinned?: boolean;
  /** Diagnostic message from the unreachable pinned endpoint when `fallbackFromPinned` is true. */
  pinnedFailureReason?: string | null;
}

interface PersistedHostsMeta {
  hosts: PairedHost[];
  activeHostId: string | null;
}

function loadHostsMeta(): PersistedHostsMeta {
  try {
    const raw = window.localStorage.getItem(HOSTS_META_KEY);
    if (!raw) return { hosts: [], activeHostId: null };
    const parsed = JSON.parse(raw) as Partial<PersistedHostsMeta>;
    const hosts = Array.isArray(parsed.hosts) ? parsed.hosts : [];
    const activeHostId =
      typeof parsed.activeHostId === 'string' && hosts.some((h) => h.id === parsed.activeHostId)
        ? parsed.activeHostId
        : hosts[0]?.id ?? null;
    return { hosts, activeHostId };
  } catch {
    return { hosts: [], activeHostId: null };
  }
}

function saveHostsMeta(meta: PersistedHostsMeta): void {
  try {
    window.localStorage.setItem(HOSTS_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage quota errors
  }
}

export function createEmptyConnectionState(): HostConnectionState {
  return {
    status: 'idle',
    activeEndpoint: null,
    candidateBaseUrl: null,
    activeBaseUrl: null,
    latencyMs: null,
    apiVersion: null,
    lastCheckedAt: null,
    lastError: null,
    lockoutUntil: null,
    fallbackFromPinned: false,
    pinnedFailureReason: null,
  };
}

export interface PairManualInput {
  rawUrl: string;
  secret: string;
  hostName?: string;
  deviceName?: string;
}

export interface HostsStoreState {
  hosts: PairedHost[];
  activeHostId: string | null;
  tokensByHostId: Record<string, string>;
  connectionStates: Record<string, HostConnectionState>;
  hydrated: boolean;

  hydrate: () => Promise<void>;
  selectActiveHost: (hostId: string) => void;
  pairManualHost: (input: PairManualInput) => Promise<PairedHost>;
  pairWithPairingCode: (rawInput: string, deviceName?: string) => Promise<PairedHost>;
  probeHost: (hostId: string, options?: ProbeHostOptions) => Promise<HostConnectionState>;
  refreshHostEndpoints: (hostId: string) => Promise<HostEndpoint[]>;
  pinEndpoint: (hostId: string, epKey: string | null) => Promise<void>;
  addCustomEndpoint: (hostId: string, rawUrl: string) => Promise<HostEndpoint>;
  removeEndpoint: (hostId: string, epKey: string) => void;
  renameHost: (hostId: string, name: string) => void;
  removeHost: (hostId: string) => Promise<void>;
  getActiveHost: () => PairedHost | null;
  getApiClientForHost: (hostId: string) => AOApiClient | null;
  resetStoreForTesting: () => void;
}

export const useHostsStore = create<HostsStoreState>((set, get) => ({
  hosts: [],
  activeHostId: null,
  tokensByHostId: {},
  connectionStates: {},
  hydrated: false,

  async hydrate() {
    probeGenByHost.clear();
    hostConfigGenByHost.clear();
    lastEndpointSyncByHost.clear();
    inFlightEndpointSyncByHost.clear();
    deprioritizedBaseUrlsByHost.clear();
    const meta = loadHostsMeta();
    const bridge = getPlatformBridge();
    const tokensByHostId: Record<string, string> = {};
    const connectionStates: Record<string, HostConnectionState> = {};

    for (const host of meta.hosts) {
      const token = await bridge.secureStorage.get(`${TOKEN_KEY_PREFIX}${host.id}`);
      if (token) {
        tokensByHostId[host.id] = token;
      }
      const firstEp =
        (host.pinnedEndpointKey
          ? host.endpoints.find((ep) => endpointKey(ep) === host.pinnedEndpointKey)
          : null) ??
        sortEndpointsByPriority(host.endpoints)[0] ??
        null;

      let candidateBaseUrl: string | null = null;
      if (firstEp) {
        try {
          candidateBaseUrl = endpointToBaseUrl(firstEp);
        } catch {
          candidateBaseUrl = null;
        }
      }

      // Hydration only publishes a *candidate*. The authenticated client is
      // withheld until probeHost confirms the identity of this URL for this
      // hostId.
      connectionStates[host.id] = {
        ...createEmptyConnectionState(),
        activeEndpoint: firstEp,
        candidateBaseUrl,
        activeBaseUrl: null,
      };
    }

    set({
      hosts: meta.hosts,
      activeHostId: meta.activeHostId,
      tokensByHostId,
      connectionStates,
      hydrated: true,
    });
  },

  selectActiveHost(hostId) {
    const { hosts } = get();
    if (!hosts.some((h) => h.id === hostId)) return;
    saveHostsMeta({ hosts, activeHostId: hostId });
    set({ activeHostId: hostId });
  },

  async pairManualHost({ rawUrl, secret, hostName, deviceName }) {
    const bridge = getPlatformBridge();
    const initialEndpoint = parseManualUrlToEndpoint(rawUrl);
    const baseUrl = endpointToBaseUrl(initialEndpoint);

    // Step 1: Unauthenticated identity & contract-version gate (apiVersion === 1)
    const probeStart = Date.now();
    const identity = await fetchIdentity(baseUrl, { bridge });
    const latencyMs = Date.now() - probeStart;

    // Step 2: Exchange pairing code / password for device-specific aod_* token
    const paired = await pairDevice(baseUrl, secret, {
      deviceName: deviceName || 'AO Harmony Web',
      platform: bridge.platform === 'harmony' ? 'harmonyos' : 'web',
      expectedHostId: identity.hostId,
      bridge,
    });

    const hostId = paired.hostId || identity.hostId;
    await bridge.secureStorage.set(`${TOKEN_KEY_PREFIX}${hostId}`, paired.token);

    // Step 3: Best-effort discover advertised endpoints (lan / tunnel) & merge losslessly
    let endpoints: HostEndpoint[] = [initialEndpoint];
    try {
      const authedHttp = new AOHttpClient({
        baseUrl,
        token: paired.token,
        expectedHostId: hostId,
        bridge,
      });
      const discovered = await fetchHostEndpoints(authedHttp);
      if (discovered.length > 0) {
        endpoints = mergeDiscoveredEndpoints(endpoints, discovered);
        lastEndpointSyncByHost.set(hostId, Date.now());
      }
    } catch {
      // Keep the manually provided endpoint if /endpoints fails
    }

    const existing = get().hosts.find((h) => h.id === hostId);
    if (existing) {
      endpoints = mergeDiscoveredEndpoints(existing.endpoints, endpoints);
    }

    const now = Date.now();
    const hostRecord: PairedHost = {
      id: hostId,
      name: hostName?.trim() || existing?.name || initialEndpoint.host,
      platform: existing?.platform || 'daemon',
      deviceId: paired.deviceId,
      endpoints,
      pinnedEndpointKey: existing?.pinnedEndpointKey ?? null,
      lastConnectedAt: now,
      createdAt: existing?.createdAt ?? now,
    };

    const nextHosts = existing
      ? get().hosts.map((h) => (h.id === hostId ? hostRecord : h))
      : [hostRecord, ...get().hosts];

    saveHostsMeta({ hosts: nextHosts, activeHostId: hostId });
    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);
    inFlightEndpointSyncByHost.delete(hostId);
    deprioritizedBaseUrlsByHost.delete(hostId);
    set((state) => ({
      hosts: nextHosts,
      activeHostId: hostId,
      tokensByHostId: { ...state.tokensByHostId, [hostId]: paired.token },
      connectionStates: {
        ...state.connectionStates,
        [hostId]: {
          status: 'connected',
          activeEndpoint: initialEndpoint,
          candidateBaseUrl: baseUrl,
          activeBaseUrl: baseUrl,
          latencyMs,
          apiVersion: identity.apiVersion,
          lastCheckedAt: now,
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    }));

    return hostRecord;
  },

  async pairWithPairingCode(rawInput, deviceName) {
    const offer = parsePairingCode(rawInput);
    if (!offer) {
      throw new Error('无效的 v2 配对码或链接，请检查是否完整粘贴。');
    }

    const bridge = getPlatformBridge();
    const winner = await raceHostEndpoints(offer.endpoints, {
      expectedHostId: offer.hostId || undefined,
      bridge,
    });

    const paired = await pairDevice(winner.baseUrl, offer.token, {
      deviceName: deviceName || 'AO Harmony Web',
      platform: bridge.platform === 'harmony' ? 'harmonyos' : 'web',
      expectedHostId: winner.identity.hostId,
      bridge,
    });

    const hostId = paired.hostId || winner.identity.hostId;
    await bridge.secureStorage.set(`${TOKEN_KEY_PREFIX}${hostId}`, paired.token);

    let endpoints = sortEndpointsByPriority(offer.endpoints);
    try {
      const authedHttp = new AOHttpClient({
        baseUrl: winner.baseUrl,
        token: paired.token,
        expectedHostId: hostId,
        bridge,
      });
      const discovered = await fetchHostEndpoints(authedHttp);
      if (discovered.length > 0) {
        endpoints = mergeDiscoveredEndpoints(endpoints, discovered);
        lastEndpointSyncByHost.set(hostId, Date.now());
      }
    } catch {
      // keep endpoints from pairing offer
    }

    const existing = get().hosts.find((h) => h.id === hostId);
    if (existing) {
      endpoints = mergeDiscoveredEndpoints(existing.endpoints, endpoints);
    }

    const now = Date.now();
    const hostRecord: PairedHost = {
      id: hostId,
      name: offer.name || existing?.name || winner.endpoint.host,
      platform: offer.platform || existing?.platform || 'daemon',
      deviceId: paired.deviceId,
      endpoints,
      pinnedEndpointKey: existing?.pinnedEndpointKey ?? null,
      lastConnectedAt: now,
      createdAt: existing?.createdAt ?? now,
    };

    const nextHosts = existing
      ? get().hosts.map((h) => (h.id === hostId ? hostRecord : h))
      : [hostRecord, ...get().hosts];

    saveHostsMeta({ hosts: nextHosts, activeHostId: hostId });
    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);
    inFlightEndpointSyncByHost.delete(hostId);
    deprioritizedBaseUrlsByHost.delete(hostId);
    set((state) => ({
      hosts: nextHosts,
      activeHostId: hostId,
      tokensByHostId: { ...state.tokensByHostId, [hostId]: paired.token },
      connectionStates: {
        ...state.connectionStates,
        [hostId]: {
          status: 'connected',
          activeEndpoint: winner.endpoint,
          candidateBaseUrl: winner.baseUrl,
          activeBaseUrl: winner.baseUrl,
          latencyMs: winner.latencyMs,
          apiVersion: winner.identity.apiVersion,
          lastCheckedAt: now,
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    }));

    return hostRecord;
  },

  async probeHost(hostId, options) {
    const host = get().hosts.find((h) => h.id === hostId);
    if (!host) {
      throw new Error(`未找到主机 ${hostId}`);
    }

    if (options?.deprioritizeBaseUrl) {
      recordDeprioritizedBaseUrl(
        hostId,
        options.deprioritizeBaseUrl,
        options.deprioritizeTtlMs ?? DEFAULT_SSE_DEPRIORITIZE_TTL_MS,
      );
    }
    const deprioritizedBaseUrls = getActiveDeprioritizedBaseUrls(hostId);

    const gen = bumpHostProbeGen(hostId);
    const prev = get().connectionStates[hostId] ?? createEmptyConnectionState();
    // Immediately withdraw the authenticated binding: any business request
    // running concurrently with the probe must not reuse the previous host's
    // token against a URL that has not been re-verified.
    set((state) => ({
      connectionStates: {
        ...state.connectionStates,
        [hostId]: {
          ...prev,
          status: 'probing',
          activeBaseUrl: null,
          lastError: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    }));

    const bridge = getPlatformBridge();
    try {
      const winner = await raceHostEndpoints(host.endpoints, {
        expectedHostId: host.id,
        pinnedEndpointKey: host.pinnedEndpointKey,
        deprioritizedBaseUrls,
        bridge,
      });

      // P0-04: discard stale probe responses if another probe, endpoint edit,
      // pin change, or host deletion superseded this generation while in flight.
      if (!isCurrentHostProbeGen(hostId, gen) || !get().hosts.some((h) => h.id === hostId)) {
        return get().connectionStates[hostId] ?? createEmptyConnectionState();
      }

      const now = Date.now();
      const nextState: HostConnectionState = {
        status: 'connected',
        activeEndpoint: winner.endpoint,
        candidateBaseUrl: winner.baseUrl,
        activeBaseUrl: winner.baseUrl,
        latencyMs: winner.latencyMs,
        apiVersion: winner.identity.apiVersion,
        lastCheckedAt: now,
        lastError: null,
        lockoutUntil: null,
        fallbackFromPinned: Boolean(winner.fallbackFromPinned),
        pinnedFailureReason: winner.pinnedFailureReason ?? null,
      };

      const nextHosts = get().hosts.map((h) =>
        h.id === hostId ? { ...h, lastConnectedAt: now } : h,
      );
      saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });

      set((state) => ({
        hosts: nextHosts,
        connectionStates: { ...state.connectionStates, [hostId]: nextState },
      }));

      // M4-A: silently sync advertised endpoints (e.g. https://*.useao.dev) once
      // connected when >5 minutes have elapsed since the last sync or the host
      // currently has only a single saved endpoint.
      const currentHost = get().hosts.find((h) => h.id === hostId);
      const lastSyncedAt = lastEndpointSyncByHost.get(hostId) ?? 0;
      const shouldAutoSync =
        Boolean(currentHost) &&
        Boolean(get().tokensByHostId[hostId]) &&
        !inFlightEndpointSyncByHost.has(hostId) &&
        (now - lastSyncedAt >= AUTO_ENDPOINT_SYNC_INTERVAL_MS ||
          (currentHost?.endpoints.length ?? 0) <= 1);

      if (shouldAutoSync) {
        void get()
          .refreshHostEndpoints(hostId)
          .catch(() => {
            // Best-effort background sync; keep current endpoints untouched on error.
          });
      }

      return nextState;
    } catch (err) {
      if (!isCurrentHostProbeGen(hostId, gen) || !get().hosts.some((h) => h.id === hostId)) {
        return get().connectionStates[hostId] ?? createEmptyConnectionState();
      }

      let status: HostConnectionStatus = 'offline';
      let lockoutUntil: number | null = null;
      if (err instanceof IncompatibleContractError) {
        status = 'incompatible';
      } else if (err instanceof LockedOutError) {
        status = 'locked_out';
        lockoutUntil = Date.now() + err.retryAfterMs;
      }

      const nextState: HostConnectionState = {
        ...prev,
        status,
        candidateBaseUrl: prev.candidateBaseUrl ?? prev.activeBaseUrl ?? null,
        activeBaseUrl: null,
        lastCheckedAt: Date.now(),
        lastError: err instanceof Error ? err.message : String(err),
        lockoutUntil,
        fallbackFromPinned: false,
        pinnedFailureReason: null,
      };
      set((state) => ({
        connectionStates: { ...state.connectionStates, [hostId]: nextState },
      }));
      return nextState;
    }
  },

  async refreshHostEndpoints(hostId) {
    const client = get().getApiClientForHost(hostId);
    const host = get().hosts.find((h) => h.id === hostId);
    if (!client || !host) {
      throw new Error('当前主机尚未连接或缺少设备令牌，无法刷新端点。');
    }

    // P2-02: capture host generation, probe generation, and a unique per-request
    // token so stale background refreshes never overwrite newer endpoints or clear
    // a newer sync's in-flight marker.
    const expectedConfigGen = getHostConfigGen(hostId);
    const expectedProbeGen = probeGenByHost.get(hostId) ?? 0;
    const syncToken = Symbol('endpoint-sync');
    inFlightEndpointSyncByHost.set(hostId, syncToken);

    try {
      const discovered = await client.fetchEndpoints();
      const latestHost = get().hosts.find((h) => h.id === hostId);
      if (
        !latestHost ||
        getHostConfigGen(hostId) !== expectedConfigGen ||
        (probeGenByHost.get(hostId) ?? 0) !== expectedProbeGen ||
        inFlightEndpointSyncByHost.get(hostId) !== syncToken
      ) {
        return latestHost?.endpoints ?? [];
      }

      lastEndpointSyncByHost.set(hostId, Date.now());
      if (discovered.length === 0) {
        return latestHost.endpoints;
      }

      const merged = mergeDiscoveredEndpoints(latestHost.endpoints, discovered);
      const nextHosts = get().hosts.map((h) =>
        h.id === hostId ? { ...h, endpoints: merged } : h,
      );
      saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });

      // P2-02: if the host's pinnedEndpointKey disappeared from the newly discovered
      // endpoints, preserve pinnedEndpointKey and surface an explicit fallback notice
      // (and enforce P1-06 by refusing to keep a plaintext active connection for a
      // vanished HTTPS pin).
      const pinnedKey = latestHost.pinnedEndpointKey;
      const pinnedMissing =
        Boolean(pinnedKey) && !merged.some((ep) => endpointKey(ep) === pinnedKey);

      set((state) => {
        const prevConn = state.connectionStates[hostId];
        if (!pinnedMissing || !prevConn) {
          return { hosts: nextHosts };
        }
        const pinnedWasSecure = isPinnedKeySecure(pinnedKey);
        const downgradedToPlaintext =
          pinnedWasSecure && Boolean(prevConn.activeEndpoint && !prevConn.activeEndpoint.secure);
        const missingReason =
          '已锁定端点已从最新发现列表中消失，当前已回退至其他端点（可解除锁定或重新选择）。';
        return {
          hosts: nextHosts,
          connectionStates: {
            ...state.connectionStates,
            [hostId]: downgradedToPlaintext
              ? {
                  ...prevConn,
                  status: 'offline',
                  activeBaseUrl: null,
                  lastError:
                    '安全策略拦截：已锁定的 HTTPS 端点已从发现列表中消失，禁止降级到明文 HTTP 端点。',
                  fallbackFromPinned: true,
                  pinnedFailureReason: missingReason,
                }
              : {
                  ...prevConn,
                  fallbackFromPinned: true,
                  pinnedFailureReason: prevConn.pinnedFailureReason || missingReason,
                },
          },
        };
      });

      return merged;
    } finally {
      if (inFlightEndpointSyncByHost.get(hostId) === syncToken) {
        inFlightEndpointSyncByHost.delete(hostId);
      }
    }
  },

  async pinEndpoint(hostId, epKey) {
    const host = get().hosts.find((h) => h.id === hostId);
    if (!host) return;
    const pinnedEp = epKey
      ? host.endpoints.find((ep) => endpointKey(ep) === epKey) ?? null
      : null;
    let candidateBaseUrl: string | null = null;
    if (pinnedEp) {
      // P1-06: validate pinned endpoint against HTTPS / :3001 security policy before persisting.
      candidateBaseUrl = endpointToBaseUrl(pinnedEp);
    }

    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);
    inFlightEndpointSyncByHost.delete(hostId);
    deprioritizedBaseUrlsByHost.delete(hostId);
    const nextHosts = get().hosts.map((h) =>
      h.id === hostId ? { ...h, pinnedEndpointKey: epKey } : h,
    );
    saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });

    set((state) => ({
      hosts: nextHosts,
      connectionStates: pinnedEp
        ? {
            ...state.connectionStates,
            [hostId]: {
              ...(state.connectionStates[hostId] ?? createEmptyConnectionState()),
              status: 'probing',
              activeEndpoint: pinnedEp,
              candidateBaseUrl,
              // Never expose the pinned URL as authenticated until the probe
              // confirms the same hostId at that endpoint.
              activeBaseUrl: null,
              fallbackFromPinned: false,
              pinnedFailureReason: null,
            },
          }
        : state.connectionStates,
    }));

    await get().probeHost(hostId);
  },

  async addCustomEndpoint(hostId, rawUrl) {
    const host = get().hosts.find((h) => h.id === hostId);
    if (!host) throw new Error('主机不存在');
    // P1-06: parseManualUrlToEndpoint enforces assertSafeBaseUrl (HTTPS required for public IP/domains).
    const parsed = parseManualUrlToEndpoint(rawUrl);
    const customEndpoint: HostEndpoint = { ...parsed, kind: 'custom' };
    // M4-A: preserve all existing lan / tailscale / tunnel / relay / custom endpoints
    // when appending a custom endpoint (deduplicated & priority-sorted).
    const merged = mergeEndpointsLosslessly(host.endpoints, [customEndpoint]);
    bumpHostConfigGen(hostId);
    const nextHosts = get().hosts.map((h) =>
      h.id === hostId ? { ...h, endpoints: merged } : h,
    );
    saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });
    set({ hosts: nextHosts });
    return customEndpoint;
  },

  removeEndpoint(hostId, epKey) {
    const host = get().hosts.find((h) => h.id === hostId);
    if (!host || host.endpoints.length <= 1) return;
    const remaining = host.endpoints.filter((ep) => endpointKey(ep) !== epKey);
    if (remaining.length === 0) return;
    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);
    const nextPinned = host.pinnedEndpointKey === epKey ? null : host.pinnedEndpointKey;
    const nextHosts = get().hosts.map((h) =>
      h.id === hostId ? { ...h, endpoints: remaining, pinnedEndpointKey: nextPinned } : h,
    );
    saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });
    set((state) => {
      const conn = state.connectionStates[hostId];
      if (!conn || !conn.activeEndpoint || endpointKey(conn.activeEndpoint) !== epKey) {
        return { hosts: nextHosts };
      }
      return {
        hosts: nextHosts,
        connectionStates: {
          ...state.connectionStates,
          [hostId]: {
            ...conn,
            status: 'idle',
            activeEndpoint: null,
            candidateBaseUrl: null,
            activeBaseUrl: null,
            latencyMs: null,
            apiVersion: null,
          },
        },
      };
    });
  },

  renameHost(hostId, name) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const nextHosts = get().hosts.map((h) =>
      h.id === hostId ? { ...h, name: trimmed } : h,
    );
    saveHostsMeta({ hosts: nextHosts, activeHostId: get().activeHostId });
    set({ hosts: nextHosts });
  },

  async removeHost(hostId) {
    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);
    lastEndpointSyncByHost.delete(hostId);
    inFlightEndpointSyncByHost.delete(hostId);
    deprioritizedBaseUrlsByHost.delete(hostId);
    const bridge = getPlatformBridge();
    await bridge.secureStorage.remove(`${TOKEN_KEY_PREFIX}${hostId}`);
    bumpHostConfigGen(hostId);
    bumpHostProbeGen(hostId);

    const nextHosts = get().hosts.filter((h) => h.id !== hostId);
    const nextActiveHostId =
      get().activeHostId === hostId ? (nextHosts[0]?.id ?? null) : get().activeHostId;

    saveHostsMeta({ hosts: nextHosts, activeHostId: nextActiveHostId });

    set((state) => {
      const nextTokens = { ...state.tokensByHostId };
      delete nextTokens[hostId];
      const nextConn = { ...state.connectionStates };
      delete nextConn[hostId];
      return {
        hosts: nextHosts,
        activeHostId: nextActiveHostId,
        tokensByHostId: nextTokens,
        connectionStates: nextConn,
      };
    });
  },

  getActiveHost() {
    const { hosts, activeHostId } = get();
    if (!activeHostId) return null;
    return hosts.find((h) => h.id === activeHostId) ?? null;
  },

  getApiClientForHost(hostId) {
    const { hosts, tokensByHostId, connectionStates } = get();
    const host = hosts.find((h) => h.id === hostId);
    const token = tokensByHostId[hostId];
    if (!host || !token) return null;

    const conn = connectionStates[hostId];
    // `activeBaseUrl` is only published after an identity probe returned this
    // exact hostId. Never fall back to an unverified endpoint here.
    if (!conn || conn.status !== 'connected' || !conn.activeBaseUrl) return null;

    return new AOApiClient({
      baseUrl: conn.activeBaseUrl,
      token,
      expectedHostId: host.id,
      bridge: getPlatformBridge(),
    });
  },

  resetStoreForTesting() {
    probeGenByHost.clear();
    hostConfigGenByHost.clear();
    lastEndpointSyncByHost.clear();
    inFlightEndpointSyncByHost.clear();
    deprioritizedBaseUrlsByHost.clear();
    set({
      hosts: [],
      activeHostId: null,
      tokensByHostId: {},
      connectionStates: {},
      hydrated: false,
    });
  },
}));
