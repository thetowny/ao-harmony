import { getPlatformBridge, type BridgeHttpRequest, type PlatformBridge } from '../bridge';
import {
  AOApiError,
  BAD_PASSWORD_FRIENDLY_MESSAGE,
  HostIdMismatchError,
  isBadPasswordError,
  LockedOutError,
} from './errors';
import { assertSafeBaseUrl } from './security';

export interface AOHttpClientConfig {
  baseUrl: string;
  token?: string | null;
  expectedHostId?: string | null;
  bridge?: PlatformBridge;
  defaultTimeoutMs?: number;
}

export interface AORequestOptions {
  method?: BridgeHttpRequest['method'];
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  timeoutMs?: number;
  /** True only for GET /api/v1/identity */
  unauthenticated?: boolean;
  /** Override bearer token for one call (e.g., pairing with one-time code) */
  overrideToken?: string;
  responseType?: 'json' | 'text' | 'base64' | 'void';
}

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_LOCKOUT_MS = 60_000;

/**
 * Shared lockout registry keyed by normalized origin to prevent tripping the
 * daemon's 5-failure/minute IP lockout across concurrent polling requests.
 */
const lockoutUntilByOrigin = new Map<string, number>();

export function getLockoutRemainingMs(baseUrl: string, now = Date.now()): number {
  try {
    const safe = assertSafeBaseUrl(baseUrl);
    const until = lockoutUntilByOrigin.get(safe.origin) ?? 0;
    return Math.max(0, until - now);
  } catch {
    return 0;
  }
}

export function clearLockoutForOrigin(baseUrl: string): void {
  try {
    const safe = assertSafeBaseUrl(baseUrl);
    lockoutUntilByOrigin.delete(safe.origin);
  } catch {
    // ignore
  }
}

export function clearAllLockouts(): void {
  lockoutUntilByOrigin.clear();
}

function parseRetryAfterMs(headers: Record<string, string>, details?: unknown): number {
  const retryHeader = headers['retry-after'];
  if (retryHeader) {
    const seconds = Number(retryHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 300_000);
    }
    const asDate = Date.parse(retryHeader);
    if (Number.isFinite(asDate) && asDate > Date.now()) {
      return Math.min(asDate - Date.now(), 300_000);
    }
  }
  if (details && typeof details === 'object') {
    const d = details as Record<string, unknown>;
    if (typeof d.retryAfterSeconds === 'number' && d.retryAfterSeconds > 0) {
      return Math.min(d.retryAfterSeconds * 1000, 300_000);
    }
  }
  return DEFAULT_LOCKOUT_MS;
}

export function buildApiUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined | null>,
): string {
  const safe = assertSafeBaseUrl(baseUrl);
  const trimmedPath = path.trim();
  if (
    trimmedPath.startsWith('//') ||
    trimmedPath.includes('\\') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedPath)
  ) {
    throw new Error('请求路径试图离开已配对主机的 origin，已拒绝。');
  }
  const normalizedPath = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
  const full = new URL(`${safe.baseUrl}${normalizedPath}`);
  // A path such as `//other.example/x` must never re-interpret an authority.
  if (full.origin !== safe.origin) {
    throw new Error('请求路径试图离开已配对主机的 origin，已拒绝。');
  }
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      full.searchParams.set(key, String(value));
    }
  }
  // Defense-in-depth re-validation
  assertSafeBaseUrl(full.toString());
  return full.toString();
}

export class AOHttpClient {
  readonly baseUrl: string;
  readonly origin: string;
  readonly token: string | null;
  readonly expectedHostId: string | null;
  private readonly bridge: PlatformBridge;
  private readonly defaultTimeoutMs: number;

  constructor(config: AOHttpClientConfig) {
    const safe = assertSafeBaseUrl(config.baseUrl);
    this.baseUrl = safe.baseUrl;
    this.origin = safe.origin;
    this.token = config.token ?? null;
    this.expectedHostId = config.expectedHostId ?? null;
    this.bridge = config.bridge ?? getPlatformBridge();
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async request<T = unknown>(opts: AORequestOptions): Promise<T> {
    const url = buildApiUrl(this.baseUrl, opts.path, opts.query);

    // Protect authenticated calls from hammering a locked-out daemon
    if (!opts.unauthenticated) {
      const remaining = getLockoutRemainingMs(this.baseUrl);
      if (remaining > 0) {
        throw new LockedOutError(remaining);
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(opts.headers || {}),
    };

    const effectiveToken = opts.overrideToken ?? this.token;
    if (!opts.unauthenticated && effectiveToken) {
      headers.Authorization = `Bearer ${effectiveToken}`;
    }

    if (!opts.unauthenticated && this.expectedHostId) {
      headers['X-AO-Expected-Host-ID'] = this.expectedHostId;
    }

    let serializedBody: string | undefined;
    if (opts.rawBody !== undefined) {
      serializedBody = opts.rawBody;
    } else if (opts.body !== undefined) {
      serializedBody = JSON.stringify(opts.body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    }

    let response;
    try {
      response = await this.bridge.transport.request({
        url,
        method: opts.method ?? 'GET',
        headers,
        body: serializedBody,
        responseType: opts.responseType === 'base64' ? 'base64' : 'text',
        timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      });
    } catch (err) {
      if (err instanceof AOApiError) throw err;
      const isAbort =
        err instanceof Error &&
        (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
      throw new AOApiError(
        isAbort
          ? '请求超时，请检查主机是否在线或网络连接是否正常。'
          : `网络请求失败：${err instanceof Error ? err.message : String(err)}`,
        { status: 0, code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR' },
      );
    }

    if (response.status >= 200 && response.status < 300) {
      if (response.status === 204 || opts.responseType === 'void') {
        return undefined as T;
      }
      if (opts.responseType === 'base64') {
        return (response.bodyBase64 ?? '') as T;
      }
      if (opts.responseType === 'text') {
        return (response.bodyText ?? '') as T;
      }
      const text = response.bodyText ?? '';
      if (!text.trim()) {
        return undefined as T;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AOApiError('服务端返回了非法的 JSON 响应。', {
          status: response.status,
          code: 'INVALID_JSON',
        });
      }
    }

    // Parse structured APIError body when available
    let parsedError: Record<string, unknown> | null = null;
    if (response.bodyText) {
      try {
        const raw = JSON.parse(response.bodyText);
        if (raw && typeof raw === 'object') {
          parsedError = raw as Record<string, unknown>;
        }
      } catch {
        // non-JSON error body
      }
    }

    const rawCode =
      (typeof parsedError?.code === 'string' && parsedError.code) ||
      (response.status === 404
        ? 'ROUTE_NOT_FOUND'
        : response.status === 429
          ? 'LOCKED_OUT'
          : response.status === 421
            ? 'HOST_ID_MISMATCH'
            : 'UNKNOWN_ERROR');

    const rawMessage =
      (typeof parsedError?.message === 'string' && parsedError.message) ||
      response.statusText ||
      `HTTP ${response.status}`;

    // Pairing secrets are short-lived and opaque. Always replace the daemon's
    // technical auth string with actionable Chinese guidance.
    const badPassword = isBadPasswordError(rawCode, rawMessage);
    const code = badPassword ? 'BAD_PASSWORD' : rawCode;
    const message = badPassword ? BAD_PASSWORD_FRIENDLY_MESSAGE : rawMessage;

    const requestId =
      typeof parsedError?.requestId === 'string' ? parsedError.requestId : undefined;

    if (response.status === 429 || code === 'LOCKED_OUT') {
      const retryAfterMs = parseRetryAfterMs(response.headers, parsedError?.details);
      lockoutUntilByOrigin.set(this.origin, Date.now() + retryAfterMs);
      throw new LockedOutError(retryAfterMs, message);
    }

    if (response.status === 421 || code === 'HOST_ID_MISMATCH') {
      const details = parsedError?.details as Record<string, unknown> | undefined;
      throw new HostIdMismatchError(
        this.expectedHostId || '',
        typeof details?.hostId === 'string' ? details.hostId : undefined,
        message,
      );
    }

    throw new AOApiError(message, {
      status: response.status,
      code,
      details: parsedError?.details,
      requestId,
    });
  }
}
