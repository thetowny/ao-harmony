/**
 * Lightweight zero-dependency LAN Push Token sync HTTP server for AO Push Relay Sidecar.
 *
 * Exposes:
 * - GET  /api/v1/push-relay/health   -> { ok: true, hostId }
 * - POST /api/v1/push-relay/register -> verifies LAN IP, rate limit, bounded JSON body,
 *                                       exact hostId, strict pushToken format, and device
 *                                       Authorization Bearer against local Orchestrator
 *                                       (never :3001), then persists & hot-updates tokens.
 */

import http from 'node:http';
import net from 'node:net';
import {
  BLOCKED_DESKTOP_PORT,
  SecurityError,
  assertSafeOrchestratorUrl,
  assertValidHostId,
  createLinkedTimeoutSignal,
  createSafeLogger,
  maskSecret,
  parseStrictCanonicalIpv4,
  parseStrictCanonicalIpv6,
  redactText,
} from './security.mjs';

export const DEFAULT_TOKEN_SYNC_HOST = '0.0.0.0';
export const DEFAULT_TOKEN_SYNC_PORT = 3019;
export const MAX_SYNC_BODY_BYTES = 4096;
export const MAX_SYNC_PUSH_TOKENS = 20;
export const DEFAULT_SYNC_RATE_LIMIT_MAX = 15;
export const DEFAULT_SYNC_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_AUTH_VERIFY_TIMEOUT_MS = 3000;

export const TOKEN_SYNC_HEALTH_PATH = '/api/v1/push-relay/health';
export const TOKEN_SYNC_REGISTER_PATH = '/api/v1/push-relay/register';

const MAX_RATE_LIMIT_BUCKETS = 1024;
const PUSH_TOKEN_ASCII_RE = /^[\x21-\x7E]{20,512}$/;
const BEARER_HEADER_RE = /^Bearer\s+([\x21-\x7E]{8,512})$/i;

/**
 * Validates the token sync listen port.
 * Hard red-line: port 3001 is strictly forbidden.
 * Port 0 is permitted for ephemeral OS-assigned ports in tests.
 *
 * @param {unknown} port
 * @returns {number}
 */
export function assertSafeTokenSyncPort(port) {
  const num = typeof port === 'string' && port.trim() !== '' ? Number(port) : port;
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 0 || num > 65535) {
    throw new SecurityError(
      'INVALID_TOKEN_SYNC_PORT',
      `无效的 Token 同步服务端口: ${String(port)}（要求 0 或 1..65535 整数）`,
      { port },
    );
  }
  if (num === BLOCKED_DESKTOP_PORT) {
    throw new SecurityError(
      'SECURITY_BLOCKED_PRIMARY_LISTENER',
      `安全红线拦截：Token 同步服务严禁监听 ${BLOCKED_DESKTOP_PORT} 端口，请使用默认端口 ${DEFAULT_TOKEN_SYNC_PORT} 或其他非 ${BLOCKED_DESKTOP_PORT} 端口`,
      { port: num },
    );
  }
  return num;
}

/**
 * @param {number[]} octets
 * @returns {boolean}
 */
function isAllowedLanIpv4Octets(octets) {
  const [a, b] = octets;
  // Loopback 127.0.0.0/8 (127.0.0.1 etc.)
  if (a === 127) return true;
  // RFC1918 private LAN: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Link-local 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  // CGNAT / Tailscale private mesh 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Strips IPv6 brackets and zone identifier (e.g. `fe80::1%eth0` -> `fe80::1`).
 * @param {string} rawIp
 * @returns {string}
 */
function stripIpDecoration(rawIp) {
  let text = String(rawIp ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1);
  }
  const zoneIdx = text.indexOf('%');
  if (zoneIdx >= 0) {
    text = text.slice(0, zoneIdx);
  }
  return text;
}

/**
 * Normalizes a socket remoteAddress into a canonical IP string (collapsing `::ffff:a.b.c.d`
 * to `a.b.c.d`) for consistent rate limiting and safe logging.
 *
 * @param {unknown} rawIp
 * @returns {string}
 */
export function normalizeClientIp(rawIp) {
  const cleaned = stripIpDecoration(typeof rawIp === 'string' ? rawIp : '');
  if (!cleaned) return '';

  const v4 = parseStrictCanonicalIpv4(cleaned);
  if (v4) {
    return v4.join('.');
  }

  const v6 = parseStrictCanonicalIpv6(cleaned);
  if (v6) {
    const h = v6.hextets;
    if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
      const mapped = [h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff];
      return mapped.join('.');
    }
    return v6.unbracketed;
  }

  return '';
}

/**
 * Gate A: Allows ONLY RFC1918 / link-local / CGNAT / IPv6 ULA / fe80 / loopback
 * (127.0.0.1 / ::1, including `::ffff:` IPv4-mapped IPv6). Public IPs and invalid
 * addresses are strictly rejected.
 *
 * @param {unknown} rawIp
 * @returns {boolean}
 */
export function isAllowedLanSourceIp(rawIp) {
  const cleaned = stripIpDecoration(typeof rawIp === 'string' ? rawIp : '');
  if (!cleaned || net.isIP(cleaned) === 0) return false;

  const v4 = parseStrictCanonicalIpv4(cleaned);
  if (v4) {
    return isAllowedLanIpv4Octets(v4);
  }

  const v6 = parseStrictCanonicalIpv6(cleaned);
  if (!v6) return false;

  const h = v6.hextets;
  // Unspecified :: is never allowed
  if (h.every((v) => v === 0)) return false;
  // Loopback ::1
  if (h.slice(0, 7).every((v) => v === 0) && h[7] === 1) return true;
  // ULA fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // IPv4-mapped IPv6 ::ffff:a.b.c.d
  if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
    const mapped = [h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff];
    return isAllowedLanIpv4Octets(mapped);
  }

  return false;
}

/**
 * Gate C: Validates a Huawei Push Token as 20..512 printable non-whitespace ASCII characters.
 *
 * @param {unknown} token
 * @returns {token is string}
 */
export function isValidPushToken(token) {
  return typeof token === 'string' && PUSH_TOKEN_ASCII_RE.test(token);
}

/**
 * Extracts a strict Bearer device token from an HTTP Authorization header.
 *
 * @param {unknown} authHeader
 * @returns {string | null}
 */
export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(BEARER_HEADER_RE);
  return match ? match[1] : null;
}

/**
 * Deduplicates and merges `newToken` into `existingTokens`, dropping placeholders
 * and enforcing `maxTokens` (default 20, evicting oldest entries if full).
 *
 * @param {unknown} existingTokens
 * @param {string} newToken
 * @param {number} [maxTokens]
 * @returns {{ tokens: string[], added: boolean, changed: boolean }}
 */
export function mergePushTokens(existingTokens, newToken, maxTokens = MAX_SYNC_PUSH_TOKENS) {
  const cap = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : MAX_SYNC_PUSH_TOKENS;
  const rawList = Array.isArray(existingTokens) ? existingTokens : [];
  /** @type {string[]} */
  const cleaned = [];
  const seen = new Set();
  let cleanedDiffersFromRaw = false;

  for (const item of rawList) {
    if (typeof item !== 'string') {
      cleanedDiffersFromRaw = true;
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes('<PASTE_') || seen.has(trimmed)) {
      cleanedDiffersFromRaw = true;
      continue;
    }
    if (trimmed !== item) {
      cleanedDiffersFromRaw = true;
    }
    seen.add(trimmed);
    cleaned.push(trimmed);
  }

  const alreadyExists = seen.has(newToken);
  let nextTokens = cleaned;
  if (!alreadyExists) {
    nextTokens = [...cleaned, newToken];
  }
  if (nextTokens.length > cap) {
    nextTokens = nextTokens.slice(nextTokens.length - cap);
    cleanedDiffersFromRaw = true;
  }

  return {
    tokens: nextTokens,
    added: !alreadyExists,
    changed: !alreadyExists || cleanedDiffersFromRaw,
  };
}

/**
 * Gate D: Verifies the caller's device Bearer token against the local validated
 * Orchestrator endpoint (`GET /api/v1/notifications?limit=1`, never :3001, manual
 * redirect, 3s timeout). Approves ONLY on HTTP 200 OK.
 *
 * @param {{
 *   orchestratorBaseUrl: string,
 *   hostId: string,
 *   deviceToken: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   parentSignal?: AbortSignal | null,
 * }} options
 * @returns {Promise<{ ok: true, status: 200 } | { ok: false, status: number, code: string, message: string }>}
 */
export async function verifyDeviceTokenWithOrchestrator(options) {
  const safeBase = assertSafeOrchestratorUrl(options.orchestratorBaseUrl);
  const verifyUrl = `${safeBase.baseUrl}/api/v1/notifications?limit=1`;
  // Defense in depth: re-validate the exact request URL before fetch.
  assertSafeOrchestratorUrl(verifyUrl);

  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_VERIFY_UNAVAILABLE',
      message: '当前运行时缺少 fetch，无法核验设备令牌',
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_AUTH_VERIFY_TIMEOUT_MS;
  const linked = createLinkedTimeoutSignal(timeoutMs, options.parentSignal || null);

  try {
    const res = await fetchImpl(verifyUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: linked.signal,
      headers: {
        Authorization: `Bearer ${options.deviceToken}`,
        Accept: 'application/json',
        'X-AO-Expected-Host-ID': options.hostId,
      },
    });

    // Drain or cancel response body to keep sockets clean
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore body cancel error
    }

    if (res.status === 200) {
      return { ok: true, status: 200 };
    }
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: 502,
        code: 'SECURITY_BLOCKED_REDIRECT',
        message: '本地 Orchestrator 鉴权核验返回重定向，已拒绝',
      };
    }
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        message: '设备令牌无效或已吊销',
      };
    }
    if (res.status === 403 || res.status === 421) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: '设备未授权或主机标识不匹配',
      };
    }
    return {
      ok: false,
      status: 503,
      code: 'AUTH_VERIFY_FAILED',
      message: `本地 Orchestrator 鉴权校验返回异常状态 (HTTP ${res.status})`,
    };
  } catch (err) {
    const timedOut = linked.isTimedOut();
    return {
      ok: false,
      status: 503,
      code: timedOut ? 'AUTH_VERIFY_TIMEOUT' : 'AUTH_VERIFY_UNAVAILABLE',
      message: timedOut
        ? `本地 Orchestrator 鉴权校验超时 (${timeoutMs}ms)`
        : `无法连接本地 Orchestrator 核验设备令牌: ${redactText(err instanceof Error ? err.message : String(err), [options.deviceToken])}`,
    };
  } finally {
    linked.cleanup();
  }
}

/**
 * Reads a bounded UTF-8 HTTP request body, rejecting payloads exceeding `maxBytes`.
 *
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, text: string } | { ok: false, status: number, code: string, message: string }>}
 */
function readBoundedRequestBody(req, maxBytes) {
  return new Promise((resolve) => {
    const rawContentLength = req.headers['content-length'];
    if (rawContentLength !== undefined) {
      const declared = Number(Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        resolve({
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: `请求体超过 ${maxBytes} 字节上限`,
        });
        return;
      }
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        req.removeAllListeners('data');
        req.resume();
        finish({
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: `请求体超过 ${maxBytes} 字节上限`,
        });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      finish({
        ok: true,
        text: Buffer.concat(chunks, totalBytes).toString('utf8'),
      });
    });

    req.on('error', () => {
      finish({
        ok: false,
        status: 400,
        code: 'BODY_READ_ERROR',
        message: '读取请求体失败',
      });
    });

    req.on('aborted', () => {
      finish({
        ok: false,
        status: 400,
        code: 'REQUEST_ABORTED',
        message: '客户端中断请求',
      });
    });
  });
}

/**
 * Writes a JSON response with safe headers.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {Record<string, unknown>} body
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(res, statusCode, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Lightweight LAN HTTP server allowing paired HarmonyOS clients on the same LAN
 * to silently sync their Huawei Push Token to the PC Sidecar without manual copy/paste.
 */
export class TokenSyncServer {
  /**
   * @param {{
   *   host?: string,
   *   port?: number,
   *   hostId: string,
   *   orchestratorBaseUrl: string,
   *   getPushTokens: () => string[],
   *   onRegisterToken: (event: {
   *     pushToken: string,
   *     tokens: string[],
   *     added: boolean,
   *     changed: boolean,
   *     clientIp: string,
   *   }) => Promise<void> | void,
   *   maxTokens?: number,
   *   maxBodyBytes?: number,
   *   rateLimitMax?: number,
   *   rateLimitWindowMs?: number,
   *   authVerifyTimeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   *   logger?: ReturnType<typeof createSafeLogger>,
   *   resolveRemoteAddress?: (req: http.IncomingMessage) => string,
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('TokenSyncServer 缺少配置参数');
    }
    this.host =
      typeof options.host === 'string' && options.host.trim()
        ? options.host.trim()
        : DEFAULT_TOKEN_SYNC_HOST;
    this.port = assertSafeTokenSyncPort(
      options.port !== undefined ? options.port : DEFAULT_TOKEN_SYNC_PORT,
    );
    this.hostId = assertValidHostId(options.hostId, 'tokenSync.hostId');
    this.safeOrchestrator = assertSafeOrchestratorUrl(options.orchestratorBaseUrl);
    if (typeof options.getPushTokens !== 'function') {
      throw new Error('TokenSyncServer 缺少 getPushTokens 回调');
    }
    if (typeof options.onRegisterToken !== 'function') {
      throw new Error('TokenSyncServer 缺少 onRegisterToken 回调');
    }

    this.getPushTokens = options.getPushTokens;
    this.onRegisterToken = options.onRegisterToken;
    this.maxTokens =
      Number.isInteger(options.maxTokens) && options.maxTokens > 0
        ? options.maxTokens
        : MAX_SYNC_PUSH_TOKENS;
    this.maxBodyBytes =
      Number.isInteger(options.maxBodyBytes) && options.maxBodyBytes > 0
        ? options.maxBodyBytes
        : MAX_SYNC_BODY_BYTES;
    this.rateLimitMax =
      Number.isInteger(options.rateLimitMax) && options.rateLimitMax > 0
        ? options.rateLimitMax
        : DEFAULT_SYNC_RATE_LIMIT_MAX;
    this.rateLimitWindowMs =
      typeof options.rateLimitWindowMs === 'number' && options.rateLimitWindowMs > 0
        ? options.rateLimitWindowMs
        : DEFAULT_SYNC_RATE_LIMIT_WINDOW_MS;
    this.authVerifyTimeoutMs =
      typeof options.authVerifyTimeoutMs === 'number' && options.authVerifyTimeoutMs > 0
        ? options.authVerifyTimeoutMs
        : DEFAULT_AUTH_VERIFY_TIMEOUT_MS;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.logger = options.logger || createSafeLogger();
    this.resolveRemoteAddress =
      typeof options.resolveRemoteAddress === 'function'
        ? options.resolveRemoteAddress
        : (req) => String(req.socket?.remoteAddress || '');

    /** @type {Map<string, number[]>} */
    this._rateBuckets = new Map();
    /** @type {Promise<void>} */
    this._mutationChain = Promise.resolve();
    /** @type {http.Server | null} */
    this._server = null;
    /** @type {AbortController | null} */
    this._shutdownController = null;
    /** @type {number | null} */
    this.boundPort = null;
    /** @type {string | null} */
    this.boundHost = null;
  }

  /**
   * Checks and records a rate-limit hit for `clientIp`.
   * @param {string} clientIp
   * @returns {{ allowed: boolean, retryAfterSeconds: number }}
   */
  _consumeRateLimit(clientIp) {
    const now = this.nowFn();
    const cutoff = now - this.rateLimitWindowMs;

    if (!this._rateBuckets.has(clientIp) && this._rateBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      // Evict stale entries first, then oldest bucket to keep memory bounded
      for (const [ip, timestamps] of this._rateBuckets.entries()) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) {
          this._rateBuckets.delete(ip);
        } else {
          this._rateBuckets.set(ip, fresh);
        }
      }
      if (this._rateBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        const oldestKey = this._rateBuckets.keys().next().value;
        if (oldestKey !== undefined) this._rateBuckets.delete(oldestKey);
      }
    }

    const existing = this._rateBuckets.get(clientIp) || [];
    const fresh = existing.filter((ts) => ts > cutoff);
    if (fresh.length >= this.rateLimitMax) {
      this._rateBuckets.set(clientIp, fresh);
      const oldestInWindow = fresh[0];
      const remainingMs = Math.max(1000, this.rateLimitWindowMs - (now - oldestInWindow));
      return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1000) };
    }

    fresh.push(now);
    this._rateBuckets.set(clientIp, fresh);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Starts listening on the configured LAN host and port.
   * @returns {Promise<{ host: string, port: number }>}
   */
  async start() {
    if (this._server) {
      return { host: this.boundHost || this.host, port: this.boundPort ?? this.port };
    }

    // Re-assert port guardrail right before bind
    assertSafeTokenSyncPort(this.port);
    this._shutdownController = new AbortController();

    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res).catch((err) => {
        this.logger.warn('Push Token 同步服务处理请求发生未预期异常', {
          error: err,
        });
        sendJson(res, 500, {
          ok: false,
          error: 'INTERNAL_ERROR',
          message: '服务器内部错误',
        });
      });
    });

    server.headersTimeout = 5000;
    server.requestTimeout = 10_000;
    server.keepAliveTimeout = 5000;

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(undefined);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ host: this.host, port: this.port });
    });

    const addr = server.address();
    this._server = server;
    if (addr && typeof addr === 'object') {
      this.boundPort = addr.port;
      this.boundHost = addr.address;
    } else {
      this.boundPort = this.port;
      this.boundHost = this.host;
    }

    this.logger.info('Push Token 局域网同步服务已启动', {
      host: this.boundHost,
      port: this.boundPort,
      hostId: this.hostId,
      healthPath: TOKEN_SYNC_HEALTH_PATH,
      registerPath: TOKEN_SYNC_REGISTER_PATH,
    });

    return { host: this.boundHost, port: this.boundPort };
  }

  /**
   * Gracefully shuts down the HTTP server and cancels in-flight auth verifications.
   */
  async close() {
    const server = this._server;
    this._server = null;
    if (this._shutdownController && !this._shutdownController.signal.aborted) {
      this._shutdownController.abort(new Error('TokenSyncServer closing'));
    }
    this._shutdownController = null;

    if (!server) return;

    await new Promise((resolve) => {
      server.close(() => resolve(undefined));
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });

    // Wait for any in-flight config persistence mutation to finish cleanly
    await this._mutationChain.catch(() => {});

    this.logger.info('Push Token 局域网同步服务已优雅关闭', {
      host: this.boundHost || this.host,
      port: this.boundPort ?? this.port,
    });
    this.boundPort = null;
    this.boundHost = null;
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleRequest(req, res) {
    const rawRemote = this.resolveRemoteAddress(req);
    // Gate A: strictly allow only LAN / private / loopback sources (never trust X-Forwarded-For!)
    if (!isAllowedLanSourceIp(rawRemote)) {
      this.logger.warn('拒绝非局域网来源访问 Push Token 同步接口', {
        remoteAddress: String(rawRemote || 'unknown'),
      });
      sendJson(res, 403, {
        ok: false,
        error: 'FORBIDDEN_SOURCE_IP',
        message: '仅允许局域网私有地址或本机回环访问推送令牌同步接口',
      });
      return;
    }

    const clientIp = normalizeClientIp(rawRemote) || String(rawRemote || 'unknown');
    const rawUrl = String(req.url || '');
    const method = String(req.method || 'GET').toUpperCase();

    // Exact path matching (no query tricks or extra path segments)
    if (rawUrl === TOKEN_SYNC_HEALTH_PATH) {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          { ok: false, error: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 方法' },
          { Allow: 'GET' },
        );
        return;
      }
      sendJson(res, 200, { ok: true, hostId: this.hostId });
      return;
    }

    if (rawUrl !== TOKEN_SYNC_REGISTER_PATH) {
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: '未找到接口路径' });
      return;
    }

    if (method !== 'POST') {
      sendJson(
        res,
        405,
        { ok: false, error: 'METHOD_NOT_ALLOWED', message: '仅支持 POST 方法' },
        { Allow: 'POST' },
      );
      return;
    }

    // Gate B (part 1): per-IP rate limit (default 15 req / min)
    const rate = this._consumeRateLimit(clientIp);
    if (!rate.allowed) {
      this.logger.warn('Push Token 同步接口触发来源 IP 限流', {
        clientIp,
        retryAfterSeconds: rate.retryAfterSeconds,
      });
      sendJson(
        res,
        429,
        {
          ok: false,
          error: 'RATE_LIMITED',
          message: `请求过于频繁（每分钟上限 ${this.rateLimitMax} 次），请 ${rate.retryAfterSeconds} 秒后重试`,
        },
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
      return;
    }

    // Gate B (part 2): strict bounded request body <= 4096 B + JSON parse
    const bodyResult = await readBoundedRequestBody(req, this.maxBodyBytes);
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, {
        ok: false,
        error: bodyResult.code,
        message: bodyResult.message,
      });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      sendJson(res, 400, {
        ok: false,
        error: 'INVALID_JSON',
        message: '请求体必须是合法 JSON 对象',
      });
      return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, {
        ok: false,
        error: 'INVALID_JSON',
        message: '请求体必须是 JSON 对象',
      });
      return;
    }

    // Gate C: exact hostId match & strict pushToken format (20..512 printable non-whitespace ASCII)
    const reqHostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
    if (!reqHostId) {
      sendJson(res, 400, {
        ok: false,
        error: 'INVALID_HOST_ID',
        message: '请求体缺少有效的 hostId',
      });
      return;
    }
    if (reqHostId !== this.hostId) {
      this.logger.warn('拒绝 hostId 不匹配的 Push Token 同步请求', {
        clientIp,
        expectedHostId: this.hostId,
      });
      sendJson(res, 403, {
        ok: false,
        error: 'HOST_ID_MISMATCH',
        message: '请求体 hostId 与当前推送中继绑定的主机不一致',
      });
      return;
    }

    const pushToken = payload.pushToken;
    if (!isValidPushToken(pushToken)) {
      sendJson(res, 400, {
        ok: false,
        error: 'INVALID_PUSH_TOKEN',
        message: 'pushToken 格式无效（要求 20~512 位可打印无空白 ASCII 字符）',
      });
      return;
    }

    // Gate D: zero-extra-password strong authentication via local Orchestrator verification
    const deviceToken = extractBearerToken(req.headers.authorization);
    if (!deviceToken) {
      sendJson(res, 401, {
        ok: false,
        error: 'UNAUTHORIZED',
        message: '缺少有效的 Authorization: Bearer <deviceToken> 请求头',
      });
      return;
    }

    const authCheck = await verifyDeviceTokenWithOrchestrator({
      orchestratorBaseUrl: this.safeOrchestrator.baseUrl,
      hostId: this.hostId,
      deviceToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.authVerifyTimeoutMs,
      parentSignal: this._shutdownController?.signal || null,
    });

    if (!authCheck.ok) {
      this.logger.warn('Push Token 同步鉴权未通过', {
        clientIp,
        status: authCheck.status,
        code: authCheck.code,
      });
      sendJson(res, authCheck.status, {
        ok: false,
        error: authCheck.code,
        message: authCheck.message,
      });
      return;
    }

    // All 4 security gates passed -> serialize deduplication, persistence, and hot-reload
    let registerSummary;
    const runMutation = async () => {
      const currentTokens = this.getPushTokens();
      const merged = mergePushTokens(currentTokens, pushToken, this.maxTokens);
      await this.onRegisterToken({
        pushToken,
        tokens: merged.tokens,
        added: merged.added,
        changed: merged.changed,
        clientIp,
      });
      registerSummary = {
        added: merged.added,
        totalTokens: merged.tokens.length,
        tokenPreview: maskSecret(pushToken),
      };
    };

    const nextChain = this._mutationChain.then(runMutation, runMutation);
    this._mutationChain = nextChain.catch(() => {});

    try {
      await nextChain;
    } catch (err) {
      this.logger.error('Push Token 持久化或热更新失败', {
        clientIp,
        error: redactText(err instanceof Error ? err.message : String(err), [deviceToken, pushToken]),
      });
      sendJson(res, 500, {
        ok: false,
        error: 'PERSIST_FAILED',
        message: '保存或热更新 Push Token 失败，请查看 PC Sidecar 日志',
      });
      return;
    }

    this.logger.info('已完成局域网 Push Token 自动同步', {
      clientIp,
      added: registerSummary.added,
      totalTokens: registerSummary.totalTokens,
      tokenPreview: registerSummary.tokenPreview,
    });

    sendJson(res, 200, {
      ok: true,
      registered: true,
      added: registerSummary.added,
      totalTokens: registerSummary.totalTokens,
      tokenPreview: registerSummary.tokenPreview,
    });
  }
}

/**
 * Factory helper for creating a `TokenSyncServer`.
 * @param {ConstructorParameters<typeof TokenSyncServer>[0]} options
 */
export function createTokenSyncServer(options) {
  return new TokenSyncServer(options);
}
