import type { PlatformBridge } from '../bridge';
import { IncompatibleContractError, SecurityBlockedError } from './errors';
import { fetchIdentity } from './identity';
import { assertSafeBaseUrl, isQuickTunnelHostname } from './security';
import type { EndpointKind, HostEndpoint, HostIdentity } from './types';

export const ENDPOINT_PRIORITY: Record<EndpointKind, number> = {
  lan: 0,
  tailscale: 1,
  custom: 2,
  tunnel: 3,
  relay: 4,
};

export function endpointToBaseUrl(ep: HostEndpoint): string {
  const protocol = ep.secure ? 'https:' : 'http:';
  const defaultPort = ep.secure ? 443 : 80;
  const hostPart = ep.host.includes(':') && !ep.host.startsWith('[') ? `[${ep.host}]` : ep.host;
  const portPart = ep.port && ep.port !== defaultPort ? `:${ep.port}` : '';
  const basePath = ep.basePath ? `/${ep.basePath.replace(/^\/+|\/+$/g, '')}` : '';
  const raw = `${protocol}//${hostPart}${portPart}${basePath}`;
  return assertSafeBaseUrl(raw).baseUrl;
}

export function endpointKey(ep: HostEndpoint): string {
  const basePath = ep.basePath ? `/${ep.basePath.replace(/^\/+|\/+$/g, '')}` : '';
  return `${ep.kind}|${ep.secure ? 'https' : 'http'}|${ep.host.toLowerCase()}|${ep.port}${basePath}`;
}

export function sortEndpointsByPriority(endpoints: HostEndpoint[]): HostEndpoint[] {
  return [...endpoints].sort(
    (a, b) => (ENDPOINT_PRIORITY[a.kind] ?? 99) - (ENDPOINT_PRIORITY[b.kind] ?? 99),
  );
}

export function isQuickTunnelEndpoint(ep: HostEndpoint): boolean {
  return isQuickTunnelHostname(ep.host);
}

export function parseManualUrlToEndpoint(rawUrl: string): HostEndpoint {
  const info = assertSafeBaseUrl(rawUrl);
  const kind: EndpointKind = info.secure
    ? isQuickTunnelHostname(info.hostname) || info.hostname.endsWith('.useao.dev')
      ? 'tunnel'
      : 'custom'
    : 'lan';

  return {
    kind,
    host: info.hostname.replace(/^\[|\]$/g, ''),
    port: info.port,
    secure: info.secure,
    basePath: info.basePath || undefined,
  };
}

/**
 * Default per-endpoint probe timeout (7s) to accommodate mainland China 5G
 * round-trips to overseas *.useao.dev tunnels during evening peak hours.
 */
export const DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS = 7000;

/**
 * Lossless merge of server-advertised endpoints (GET /api/v1/endpoints) with locally saved
 * endpoints: user-added `custom` endpoints are ALWAYS preserved. If `discovered` is empty,
 * existing valid endpoints are kept untouched so an empty refresh never wipes a host.
 */
export function mergeDiscoveredEndpoints(
  existing: HostEndpoint[],
  discovered: HostEndpoint[],
): HostEndpoint[] {
  if (discovered.length === 0) {
    return mergeEndpointsLosslessly(existing, []);
  }
  const customKept = existing.filter((e) => e.kind === 'custom');
  return mergeEndpointsLosslessly(discovered, customKept);
}

/**
 * Losslessly merges additional endpoints into an existing endpoint list while
 * keeping every existing endpoint kind (lan / tailscale / custom / tunnel / relay),
 * deduplicating by `endpointKey` and sorting by priority.
 */
export function mergeEndpointsLosslessly(
  existing: HostEndpoint[],
  additions: HostEndpoint[],
): HostEndpoint[] {
  const seen = new Set<string>();
  const merged: HostEndpoint[] = [];

  for (const ep of [...existing, ...additions]) {
    try {
      // Skip anything violating the security red-line
      endpointToBaseUrl(ep);
    } catch {
      continue;
    }
    const key = endpointKey(ep);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ep);
  }

  return sortEndpointsByPriority(merged);
}

export interface EndpointProbeResult {
  endpoint: HostEndpoint;
  baseUrl: string;
  identity: HostIdentity;
  latencyMs: number;
  /** True when a pinned endpoint was unreachable and probing automatically fell back to another healthy endpoint. */
  fallbackFromPinned?: boolean;
  /** The pinned endpoint key that failed prior to automatic failover. */
  pinnedEndpointKey?: string | null;
  /** Human-readable failure reason from the unreachable pinned endpoint. */
  pinnedFailureReason?: string | null;
}

export interface RaceEndpointsOptions {
  expectedHostId?: string;
  pinnedEndpointKey?: string | null;
  /** When false, disables automatic failover to other endpoints if the pinned endpoint fails. Defaults to true. */
  allowPinnedFallback?: boolean;
  /** P1-04: single baseUrl whose SSE stream just failed; tried only after healthy preferred candidates fail. */
  deprioritizeBaseUrl?: string | null;
  /** P1-04: list of recently-failed SSE baseUrls to rank after preferred healthy candidates. */
  deprioritizedBaseUrls?: string[];
  timeoutMs?: number;
  graceWindowMs?: number;
  bridge?: PlatformBridge;
}

/**
 * P1-04: normalize deprioritization and stream keys by lowercasing ONLY scheme and host
 * (via `origin`), preserving case-sensitive `basePath` segments and stripping trailing slashes.
 */
export function normalizeDeprioritizedKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const info = assertSafeBaseUrl(trimmed);
    return `${info.origin.toLowerCase()}${info.basePath}`;
  } catch {
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin && parsed.origin !== 'null') {
        return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
      }
      return trimmed.replace(/\/+$/, '');
    } catch {
      return trimmed.replace(/\/+$/, '');
    }
  }
}

function normalizeDeprioritizedSet(options: RaceEndpointsOptions): Set<string> {
  const out = new Set<string>();
  const add = (raw?: string | null) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    out.add(normalizeDeprioritizedKey(trimmed));
  };
  add(options.deprioritizeBaseUrl);
  if (options.deprioritizedBaseUrls) {
    for (const url of options.deprioritizedBaseUrls) {
      add(url);
    }
  }
  return out;
}

function isEndpointDeprioritized(ep: HostEndpoint, deprioritized: Set<string>): boolean {
  if (deprioritized.size === 0) return false;
  try {
    return deprioritized.has(normalizeDeprioritizedKey(endpointToBaseUrl(ep)));
  } catch {
    return false;
  }
}

export function isPinnedKeySecure(epKey: string | null | undefined): boolean {
  if (!epKey) return false;
  const parts = epKey.split('|');
  return parts.length >= 2 && parts[1].toLowerCase() === 'https';
}

/**
 * P1-06: never allow automatic fallback from a pinned HTTPS endpoint to downgrade
 * onto a plaintext HTTP endpoint (whether public or LAN).
 */
function filterFallbackCandidatesForPinned(
  pinnedSecure: boolean,
  candidates: HostEndpoint[],
): { allowed: HostEndpoint[]; blockedPlaintextDowngrade: boolean } {
  if (!pinnedSecure) {
    return { allowed: candidates, blockedPlaintextDowngrade: false };
  }
  const secureOnly = candidates.filter((ep) => ep.secure);
  return {
    allowed: secureOnly,
    blockedPlaintextDowngrade: secureOnly.length < candidates.length,
  };
}

async function raceWithDeprioritization(
  endpoints: HostEndpoint[],
  deprioritized: Set<string>,
  options: {
    expectedHostId?: string;
    timeoutMs: number;
    graceWindowMs: number;
    bridge?: PlatformBridge;
  },
): Promise<EndpointProbeResult> {
  if (deprioritized.size === 0) {
    return raceCandidateEndpoints(endpoints, options);
  }
  const preferred: HostEndpoint[] = [];
  const demoted: HostEndpoint[] = [];
  for (const ep of endpoints) {
    if (isEndpointDeprioritized(ep, deprioritized)) {
      demoted.push(ep);
    } else {
      preferred.push(ep);
    }
  }
  if (preferred.length === 0 || demoted.length === 0) {
    return raceCandidateEndpoints(endpoints, options);
  }
  try {
    return await raceCandidateEndpoints(preferred, options);
  } catch (preferredErr) {
    try {
      return await raceCandidateEndpoints(demoted, options);
    } catch (demotedErr) {
      if (
        preferredErr instanceof IncompatibleContractError ||
        preferredErr instanceof SecurityBlockedError
      ) {
        throw preferredErr;
      }
      throw demotedErr ?? preferredErr;
    }
  }
}

async function raceCandidateEndpoints(
  endpoints: HostEndpoint[],
  options: {
    expectedHostId?: string;
    timeoutMs: number;
    graceWindowMs: number;
    bridge?: PlatformBridge;
  },
): Promise<EndpointProbeResult> {
  const { timeoutMs, graceWindowMs } = options;
  const sorted = sortEndpointsByPriority(endpoints);
  let best: EndpointProbeResult | null = null;
  let incompatibleErr: IncompatibleContractError | null = null;
  let securityErr: SecurityBlockedError | null = null;
  let lastError: Error | null = null;

  return new Promise<EndpointProbeResult>((resolve, reject) => {
    let remaining = sorted.length;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: EndpointProbeResult) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      resolve(result);
    };

    const failIfDone = () => {
      if (settled || remaining > 0) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (best) {
        resolve(best);
      } else if (incompatibleErr) {
        reject(incompatibleErr);
      } else if (securityErr) {
        reject(securityErr);
      } else {
        reject(lastError ?? new Error('所有端点均无法连通，请检查网络或主机状态。'));
      }
    };

    for (const ep of sorted) {
      const startedAt = Date.now();
      let baseUrl: string;
      try {
        baseUrl = endpointToBaseUrl(ep);
      } catch (err) {
        if (err instanceof SecurityBlockedError) securityErr = err;
        else if (err instanceof Error) lastError = err;
        remaining -= 1;
        failIfDone();
        continue;
      }

      void fetchIdentity(baseUrl, { timeoutMs, bridge: options.bridge })
        .then((identity) => {
          if (settled) return;
          if (options.expectedHostId && identity.hostId !== options.expectedHostId) {
            lastError = new Error(
              `端点 ${baseUrl} 返回了不匹配的 hostId (${identity.hostId})`,
            );
            return;
          }
          const candidate: EndpointProbeResult = {
            endpoint: ep,
            baseUrl,
            identity,
            latencyMs: Date.now() - startedAt,
            fallbackFromPinned: false,
          };

          const candidatePrio = ENDPOINT_PRIORITY[ep.kind] ?? 99;
          const bestPrio = best ? (ENDPOINT_PRIORITY[best.endpoint.kind] ?? 99) : 99;

          if (!best || candidatePrio < bestPrio) {
            best = candidate;
          }

          if (ep.kind === 'lan') {
            finish(candidate);
            return;
          }

          if (!graceTimer) {
            graceTimer = setTimeout(() => {
              if (best) finish(best);
            }, graceWindowMs);
          }
        })
        .catch((err) => {
          if (err instanceof IncompatibleContractError) {
            incompatibleErr = err;
          } else if (err instanceof SecurityBlockedError) {
            securityErr = err;
          } else if (err instanceof Error) {
            lastError = err;
          }
        })
        .finally(() => {
          remaining -= 1;
          failIfDone();
        });
    }
  });
}

/**
 * Concurrently probes all host endpoints via GET /api/v1/identity.
 * Honors pinnedEndpointKey by trying the pinned endpoint first; if it is unreachable and
 * other endpoints exist, automatically fails over to the best reachable healthy endpoint
 * (marking `fallbackFromPinned: true`) so leaving LAN for 5G never deadlocks the client.
 */
export async function raceHostEndpoints(
  endpoints: HostEndpoint[],
  options: RaceEndpointsOptions = {},
): Promise<EndpointProbeResult> {
  if (endpoints.length === 0) {
    throw new Error('该主机没有配置任何可用端点。');
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS;
  const graceWindowMs = options.graceWindowMs ?? 250;
  const allowPinnedFallback = options.allowPinnedFallback ?? true;
  const deprioritized = normalizeDeprioritizedSet(options);

  // If pinned endpoint exists, try it first; automatically fail over to remaining
  // allowed endpoints when the pinned one is unreachable or its SSE stream was
  // just deprioritized, while forbidding HTTPS -> plaintext HTTP downgrades (P1-06).
  if (options.pinnedEndpointKey) {
    const pinned = endpoints.find((ep) => endpointKey(ep) === options.pinnedEndpointKey);
    if (pinned) {
      const start = Date.now();
      const pinnedTimeoutMs =
        pinned.kind === 'lan' ? Math.min(timeoutMs, 3500) : timeoutMs;
      const otherCandidates = endpoints.filter(
        (ep) => endpointKey(ep) !== options.pinnedEndpointKey,
      );
      const { allowed: fallbackCandidates, blockedPlaintextDowngrade } =
        filterFallbackCandidatesForPinned(pinned.secure, otherCandidates);

      // P1-04: if the pinned endpoint's SSE stream just failed consecutively,
      // prefer a non-deprioritized eligible backup first (still verifying hostId
      // and apiVersion, and respecting P1-06 HTTPS-only downgrade protection).
      if (allowPinnedFallback && isEndpointDeprioritized(pinned, deprioritized)) {
        const preferredBackups = fallbackCandidates.filter(
          (ep) => !isEndpointDeprioritized(ep, deprioritized),
        );
        if (preferredBackups.length > 0) {
          try {
            const backup = await raceCandidateEndpoints(preferredBackups, {
              expectedHostId: options.expectedHostId,
              timeoutMs,
              graceWindowMs,
              bridge: options.bridge,
            });
            return {
              ...backup,
              fallbackFromPinned: true,
              pinnedEndpointKey: options.pinnedEndpointKey,
              pinnedFailureReason: '已锁定端点实时事件流连续失效，已临时切换至备选健康端点。',
            };
          } catch {
            // Fall through to probing the pinned endpoint itself if backups are unreachable
          }
        }
      }

      let pinnedError: unknown = null;
      try {
        const baseUrl = endpointToBaseUrl(pinned);
        const identity = await fetchIdentity(baseUrl, {
          timeoutMs: pinnedTimeoutMs,
          bridge: options.bridge,
        });
        if (options.expectedHostId && identity.hostId !== options.expectedHostId) {
          throw new Error(
            `锁定端点返回了不同的主机 ID（期望 ${options.expectedHostId}，实际 ${identity.hostId}）。`,
          );
        }
        return {
          endpoint: pinned,
          baseUrl,
          identity,
          latencyMs: Date.now() - start,
          fallbackFromPinned: false,
          pinnedEndpointKey: options.pinnedEndpointKey,
          pinnedFailureReason: null,
        };
      } catch (err) {
        pinnedError = err;
      }

      if (!allowPinnedFallback || fallbackCandidates.length === 0) {
        if (allowPinnedFallback && blockedPlaintextDowngrade) {
          throw new SecurityBlockedError(
            '安全策略拦截：已锁定的 HTTPS 端点不可达，且禁止自动降级到明文 HTTP 备选端点。请检查 HTTPS 端点或手动解除锁定。',
            options.pinnedEndpointKey,
            'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
          );
        }
        throw pinnedError;
      }

      try {
        const fallback = await raceWithDeprioritization(fallbackCandidates, deprioritized, {
          expectedHostId: options.expectedHostId,
          timeoutMs,
          graceWindowMs,
          bridge: options.bridge,
        });
        return {
          ...fallback,
          fallbackFromPinned: true,
          pinnedEndpointKey: options.pinnedEndpointKey,
          pinnedFailureReason:
            pinnedError instanceof Error ? pinnedError.message : String(pinnedError),
        };
      } catch (fallbackErr) {
        if (
          pinnedError instanceof IncompatibleContractError ||
          pinnedError instanceof SecurityBlockedError
        ) {
          throw pinnedError;
        }
        if (
          fallbackErr instanceof IncompatibleContractError ||
          fallbackErr instanceof SecurityBlockedError
        ) {
          throw fallbackErr;
        }
        throw pinnedError ?? fallbackErr;
      }
    }

    // P2-02: pinnedEndpointKey is no longer present in the discovered candidate list.
    // Preserve explicit fallbackFromPinned state and P1-06 HTTPS-only downgrade protection.
    const pinnedWasSecure = isPinnedKeySecure(options.pinnedEndpointKey);
    const { allowed: missingPinCandidates, blockedPlaintextDowngrade } =
      filterFallbackCandidatesForPinned(pinnedWasSecure, endpoints);
    if (!allowPinnedFallback || missingPinCandidates.length === 0) {
      if (allowPinnedFallback && blockedPlaintextDowngrade) {
        throw new SecurityBlockedError(
          '安全策略拦截：已锁定的 HTTPS 端点已从发现列表中消失，且禁止自动降级到明文 HTTP 端点。',
          options.pinnedEndpointKey,
          'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
        );
      }
      throw new Error('已锁定端点已从主机端点列表中消失，且没有可用的备选端点。');
    }

    const fallback = await raceWithDeprioritization(missingPinCandidates, deprioritized, {
      expectedHostId: options.expectedHostId,
      timeoutMs,
      graceWindowMs,
      bridge: options.bridge,
    });
    return {
      ...fallback,
      fallbackFromPinned: true,
      pinnedEndpointKey: options.pinnedEndpointKey,
      pinnedFailureReason: '已锁定端点不在最新服务端端点列表中，已自动回退至其他健康端点。',
    };
  }

  return raceWithDeprioritization(endpoints, deprioritized, {
    expectedHostId: options.expectedHostId,
    timeoutMs,
    graceWindowMs,
    bridge: options.bridge,
  });
}
