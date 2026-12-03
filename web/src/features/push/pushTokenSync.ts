import {
  BLOCKED_DESKTOP_PORT,
  assertDnsIndependentTarget,
  type PairedHost,
} from '../../api';
import type { PlatformBridge } from '../../bridge';

export const DEFAULT_PUSH_RELAY_PORT = 3019;
export const PUSH_TOKEN_SYNC_TIMEOUT_MS = 3500;
export const PUSH_TOKEN_SYNC_STORAGE_KEY = 'ao.harmony.push-relay.sync.v1';

const MAX_PERSISTED_SYNC_RECORDS = 50;
const PUSH_TOKEN_ASCII_RE = /^[\x21-\x7E]{20,512}$/;

export type PushTokenSyncStatus =
  | 'synced'
  | 'already_synced'
  | 'skipped'
  | 'unreachable'
  | 'unauthorized'
  | 'error';

export interface PushTokenSyncResult {
  status: PushTokenSyncStatus;
  ok: boolean;
  target?: string;
  added?: boolean;
  totalTokens?: number;
  reason?: string;
  message: string;
  syncedAt?: number;
}

export interface SyncPushTokenOptions {
  force?: boolean;
  relayPort?: number;
  activeBaseUrl?: string | null;
  /** Optional already-verified Push Token to avoid a redundant native getToken() call. */
  pushToken?: string | null;
  timeoutMs?: number;
}

interface PersistedSyncRecord {
  syncedAt: number;
  target: string;
}

type SyncListener = (hostId: string, result: PushTokenSyncResult) => void;

const memorySyncedRecords = new Map<string, PersistedSyncRecord>();
const lastSyncResultByHostId = new Map<string, PushTokenSyncResult>();
const inFlightSyncByKey = new Map<string, Promise<PushTokenSyncResult>>();
const syncListeners = new Set<SyncListener>();

function notifyListeners(hostId: string, result: PushTokenSyncResult): void {
  lastSyncResultByHostId.set(hostId, result);
  for (const listener of syncListeners) {
    try {
      listener(hostId, result);
    } catch {
      // Ignore UI subscriber errors so background sync stays silent
    }
  }
}

export function getLastPushTokenSyncResult(hostId: string | null | undefined): PushTokenSyncResult | null {
  if (!hostId) return null;
  return lastSyncResultByHostId.get(hostId) ?? null;
}

export function subscribePushTokenSync(listener: SyncListener): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

export function resetPushTokenSyncStateForTesting(): void {
  memorySyncedRecords.clear();
  lastSyncResultByHostId.clear();
  inFlightSyncByKey.clear();
  syncListeners.clear();
}

/**
 * Deterministic 64-bit FNV-1a hex digest for localStorage dedup keys.
 * Ensures raw Push Tokens are never written to localStorage.
 */
export function hashTokenForSyncDedup(token: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function parseStrictCanonicalIpv4(host: string): number[] | null {
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes('[') || trimmed.includes(']')) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) return null;
    octets.push(val);
  }
  return octets;
}

function isPrivateLanIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets;
  // Reject loopback (127.0.0.0/8) and unspecified (0.0.0.0) on client: phone loopback is not PC
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function parseStrictCanonicalIpv6(host: string): { hextets: number[]; canonical: string } | null {
  let text = host.trim().toLowerCase();
  if (!text) return null;
  if (text.startsWith('[') || text.endsWith(']')) {
    if (!(text.startsWith('[') && text.endsWith(']'))) return null;
    text = text.slice(1, -1);
  }
  if (!text.includes(':') || text.endsWith('.') || text.includes('%')) return null;

  let expanded = text;
  const lastColon = expanded.lastIndexOf(':');
  if (lastColon >= 0) {
    const tail = expanded.slice(lastColon + 1);
    if (tail.includes('.')) {
      const v4 = parseStrictCanonicalIpv4(tail);
      if (!v4) return null;
      const hi = ((v4[0] << 8) | v4[1]).toString(16);
      const lo = ((v4[2] << 8) | v4[3]).toString(16);
      expanded = `${expanded.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  const halves = expanded.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  if (halves.length === 2 && left.length + right.length === 8) return null;

  const groups: string[] = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return { hextets, canonical: text };
}

/**
 * Returns a canonical private LAN IP literal ONLY for strict RFC1918 / link-local /
 * IPv6 ULA / fe80 private LAN addresses. Rejects ALL public IPs, domain names,
 * loopback addresses, and malformed IP spellings so device Bearer tokens are NEVER
 * sent over plaintext HTTP to non-LAN targets.
 */
export function normalizeStrictPrivateLanIp(rawHost: string | null | undefined): string | null {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed) return null;

  const v4 = parseStrictCanonicalIpv4(trimmed);
  if (v4) {
    return isPrivateLanIpv4Octets(v4) ? v4.join('.') : null;
  }

  const v6 = parseStrictCanonicalIpv6(trimmed);
  if (!v6) return null;

  const h = v6.hextets;
  if (h.every((v) => v === 0)) return null; // ::
  if (h.slice(0, 7).every((v) => v === 0) && h[7] === 1) return null; // ::1

  // IPv4-mapped IPv6 ::ffff:a.b.c.d -> collapse to canonical private IPv4 if LAN
  if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
    const mapped = [h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff];
    return isPrivateLanIpv4Octets(mapped) ? mapped.join('.') : null;
  }

  // IPv6 ULA fc00::/7 or link-local fe80::/10
  if ((h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80) {
    return v6.canonical;
  }

  return null;
}

/**
 * Extracts a strict private LAN IP host from the active connected baseUrl or `host.endpoints`
 * (preferring the active LAN endpoint, then `kind === 'lan'` endpoints, then any endpoint
 * whose host is a strict private LAN IP).
 */
export function extractStrictLanHost(
  host: PairedHost,
  activeBaseUrl?: string | null,
): string | null {
  if (activeBaseUrl && activeBaseUrl.trim()) {
    try {
      const parsed = new URL(activeBaseUrl.trim());
      const activeLan = normalizeStrictPrivateLanIp(parsed.hostname);
      if (activeLan) return activeLan;
    } catch {
      // Ignore malformed activeBaseUrl and fall back to host.endpoints
    }
  }

  const endpoints = Array.isArray(host.endpoints) ? host.endpoints : [];
  for (const ep of endpoints) {
    if (ep.kind !== 'lan') continue;
    const lanIp = normalizeStrictPrivateLanIp(ep.host);
    if (lanIp) return lanIp;
  }
  for (const ep of endpoints) {
    const lanIp = normalizeStrictPrivateLanIp(ep.host);
    if (lanIp) return lanIp;
  }
  return null;
}

function formatHostPort(lanHost: string, port: number): string {
  return lanHost.includes(':') ? `[${lanHost}]:${port}` : `${lanHost}:${port}`;
}

/**
 * Builds and validates `http://<lanHost>:<port>/api/v1/push-relay/register`.
 * Hard-blocks port 3001 and any non-private-LAN host.
 */
export function buildLocalRelayRegisterUrl(
  lanHost: string,
  port = DEFAULT_PUSH_RELAY_PORT,
): { url: string; target: string } {
  const safeIp = normalizeStrictPrivateLanIp(lanHost);
  if (!safeIp) {
    throw new Error('仅允许向严格局域网私网 IP 发送 Push Token 同步请求');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === BLOCKED_DESKTOP_PORT) {
    throw new Error(`非法的推送中继同步端口: ${String(port)}（严禁使用 ${BLOCKED_DESKTOP_PORT}）`);
  }
  const target = formatHostPort(safeIp, port);
  const url = `http://${target}/api/v1/push-relay/register`;
  // Defense in depth against :3001 and public plaintext HTTP red-lines
  assertDnsIndependentTarget(url);
  return { url, target };
}

function loadPersistedSyncMap(): Record<string, PersistedSyncRecord> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(PUSH_TOKEN_SYNC_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, PersistedSyncRecord>;
  } catch {
    return {};
  }
}

function savePersistedSyncRecord(key: string, record: PersistedSyncRecord): void {
  memorySyncedRecords.set(key, record);
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const map = loadPersistedSyncMap();
    map[key] = record;
    const entries = Object.entries(map);
    if (entries.length > MAX_PERSISTED_SYNC_RECORDS) {
      entries.sort((a, b) => (a[1]?.syncedAt ?? 0) - (b[1]?.syncedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(-MAX_PERSISTED_SYNC_RECORDS));
      window.localStorage.setItem(PUSH_TOKEN_SYNC_STORAGE_KEY, JSON.stringify(trimmed));
    } else {
      window.localStorage.setItem(PUSH_TOKEN_SYNC_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function findSyncedRecord(key: string): PersistedSyncRecord | null {
  const mem = memorySyncedRecords.get(key);
  if (mem) return mem;
  const map = loadPersistedSyncMap();
  const persisted = map[key];
  if (persisted && typeof persisted.syncedAt === 'number' && typeof persisted.target === 'string') {
    memorySyncedRecords.set(key, persisted);
    return persisted;
  }
  return null;
}

/**
 * Checks whether `(host, pushToken)` already has a persisted successful LAN relay sync record.
 */
export function getPersistedPushTokenSyncResult(
  host: PairedHost | null | undefined,
  pushToken: string | null | undefined,
  activeBaseUrl?: string | null,
  relayPort = DEFAULT_PUSH_RELAY_PORT,
): PushTokenSyncResult | null {
  if (!host?.id || !pushToken || !PUSH_TOKEN_ASCII_RE.test(pushToken.trim())) return null;
  const lanHost = extractStrictLanHost(host, activeBaseUrl);
  if (!lanHost) return null;
  let target: string;
  try {
    target = buildLocalRelayRegisterUrl(lanHost, relayPort).target;
  } catch {
    return null;
  }
  const dedupKey = `${host.id}::${target}::${hashTokenForSyncDedup(pushToken.trim())}`;
  const found = findSyncedRecord(dedupKey);
  if (!found) return null;
  return {
    status: 'already_synced',
    ok: true,
    target: found.target,
    syncedAt: found.syncedAt,
    message: `已自动同步至本机推送中继 (${found.target})`,
  };
}

/**
 * Silently syncs the device's Huawei Push Token to the PC Sidecar LAN sync endpoint
 * (`http://<lanHost>:3019/api/v1/push-relay/register`) using the paired device Bearer token.
 *
 * Security & UX guarantees:
 * - Runs ONLY in HarmonyOS Native environment (`bridge.platform === 'harmony' && bridge.push`).
 * - Extracts ONLY strict private LAN IPs (never sends Bearer over plaintext HTTP to public IPs/domains).
 * - Hard-blocks port 3001.
 * - Deduplicates by `hostId + target + tokenHash` across memory and localStorage unless `force: true`.
 * - Silent error handling (3.5s timeout, never throws or interrupts user flow).
 */
export async function syncPushTokenToLocalRelay(
  host: PairedHost | null | undefined,
  deviceToken: string | null | undefined,
  bridge: PlatformBridge,
  options: SyncPushTokenOptions = {},
): Promise<PushTokenSyncResult> {
  if (!bridge || bridge.platform !== 'harmony' || !bridge.push) {
    return {
      status: 'skipped',
      ok: false,
      reason: 'not_harmony_native',
      message: '当前非鸿蒙原生运行时，跳过局域网自动同步',
    };
  }

  const trimmedDeviceToken = typeof deviceToken === 'string' ? deviceToken.trim() : '';
  if (!host?.id || !trimmedDeviceToken) {
    return {
      status: 'skipped',
      ok: false,
      reason: 'missing_host_or_credentials',
      message: '缺少已配对主机或设备令牌，跳过局域网自动同步',
    };
  }

  const lanHost = extractStrictLanHost(host, options.activeBaseUrl);
  if (!lanHost) {
    const res: PushTokenSyncResult = {
      status: 'skipped',
      ok: false,
      reason: 'no_private_lan_endpoint',
      message: '未检测到局域网推送中继，保留手动复制',
    };
    if (options.force) {
      notifyListeners(host.id, res);
    }
    return res;
  }

  const relayPort = options.relayPort ?? DEFAULT_PUSH_RELAY_PORT;
  let registerUrl: string;
  let target: string;
  try {
    const built = buildLocalRelayRegisterUrl(lanHost, relayPort);
    registerUrl = built.url;
    target = built.target;
  } catch (err) {
    return {
      status: 'skipped',
      ok: false,
      reason: 'unsafe_relay_target',
      message: err instanceof Error ? err.message : '推送中继地址未通过安全校验',
    };
  }

  let pushToken = typeof options.pushToken === 'string' ? options.pushToken.trim() : '';
  if (!pushToken) {
    try {
      const pushStatus = await bridge.push.getStatus();
      if (!pushStatus.supported || !pushStatus.configured || !pushStatus.notificationEnabled) {
        return {
          status: 'skipped',
          ok: false,
          target,
          reason: 'push_not_ready',
          message: '系统通知权限或 Push Kit 尚未就绪，跳过自动同步',
        };
      }
      const tokenRes = await bridge.push.getToken();
      if (!tokenRes.ok || tokenRes.needsVerification || !tokenRes.token) {
        return {
          status: 'skipped',
          ok: false,
          target,
          reason: 'push_token_unavailable',
          message: '暂未获取到有效 Push Token，跳过自动同步',
        };
      }
      pushToken = tokenRes.token.trim();
    } catch {
      return {
        status: 'skipped',
        ok: false,
        target,
        reason: 'push_bridge_error',
        message: '读取设备 Push Token 失败，跳过自动同步',
      };
    }
  }

  if (!PUSH_TOKEN_ASCII_RE.test(pushToken)) {
    return {
      status: 'skipped',
      ok: false,
      target,
      reason: 'invalid_push_token',
      message: 'Push Token 格式无效，跳过自动同步',
    };
  }

  const tokenHash = hashTokenForSyncDedup(pushToken);
  const dedupKey = `${host.id}::${target}::${tokenHash}`;

  if (!options.force) {
    const existing = findSyncedRecord(dedupKey);
    if (existing) {
      const already: PushTokenSyncResult = {
        status: 'already_synced',
        ok: true,
        target: existing.target,
        syncedAt: existing.syncedAt,
        message: `已自动同步至本机推送中继 (${existing.target})`,
      };
      notifyListeners(host.id, already);
      return already;
    }

    const inFlight = inFlightSyncByKey.get(dedupKey);
    if (inFlight) {
      return inFlight;
    }
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : PUSH_TOKEN_SYNC_TIMEOUT_MS;

  let task!: Promise<PushTokenSyncResult>;
  task = (async (): Promise<PushTokenSyncResult> => {
    try {
      const response = await bridge.transport.request({
        url: registerUrl,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${trimmedDeviceToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          hostId: host.id,
          pushToken,
        }),
        timeoutMs,
      });

      let parsed: Record<string, unknown> | null = null;
      if (response.bodyText) {
        try {
          const obj = JSON.parse(response.bodyText) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
      }

      if (response.status === 200 && parsed?.ok === true && parsed?.registered === true) {
        const syncedAt = Date.now();
        savePersistedSyncRecord(dedupKey, { syncedAt, target });
        const okResult: PushTokenSyncResult = {
          status: 'synced',
          ok: true,
          target,
          added: Boolean(parsed.added),
          totalTokens: typeof parsed.totalTokens === 'number' ? parsed.totalTokens : undefined,
          syncedAt,
          message: `已自动同步至本机推送中继 (${target})`,
        };
        notifyListeners(host.id, okResult);
        return okResult;
      }

      if (response.status === 401 || response.status === 403) {
        const authFail: PushTokenSyncResult = {
          status: 'unauthorized',
          ok: false,
          target,
          reason:
            typeof parsed?.error === 'string' && parsed.error
              ? parsed.error
              : `HTTP_${response.status}`,
          message: '局域网推送中继鉴权未通过，保留手动复制',
        };
        notifyListeners(host.id, authFail);
        return authFail;
      }

      const unreachable: PushTokenSyncResult = {
        status: 'unreachable',
        ok: false,
        target,
        reason:
          typeof parsed?.error === 'string' && parsed.error
            ? parsed.error
            : `HTTP_${response.status}`,
        message: '未检测到局域网推送中继，保留手动复制',
      };
      notifyListeners(host.id, unreachable);
      return unreachable;
    } catch (err) {
      const unreachable: PushTokenSyncResult = {
        status: 'unreachable',
        ok: false,
        target,
        reason: err instanceof Error ? err.message : 'NETWORK_ERROR',
        message: '未检测到局域网推送中继，保留手动复制',
      };
      notifyListeners(host.id, unreachable);
      return unreachable;
    } finally {
      if (inFlightSyncByKey.get(dedupKey) === task) {
        inFlightSyncByKey.delete(dedupKey);
      }
    }
  })();

  if (!options.force) {
    inFlightSyncByKey.set(dedupKey, task);
  }

  return task;
}
