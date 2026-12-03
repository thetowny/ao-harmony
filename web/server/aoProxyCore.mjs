import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';

export const PROXY_HTTP_PREFIX = '/__ao_proxy__';
export const PROXY_WS_PATH = '/__ao_ws__';
export const TARGET_BASE_HEADER = 'x-ao-target-base';
export const TARGET_ORIGIN_HEADER = 'x-ao-target-origin';
export const BLOCKED_DESKTOP_PORT = '3001';
export const MAX_PROXY_REDIRECTS = 3;
const MAX_WS_HEADER_LENGTH = 8192;
/** P1-21: bound the upstream WebSocket handshake buffer and lifetime. */
export const MAX_WS_HANDSHAKE_BYTES = 32 * 1024;
export const WS_HANDSHAKE_TIMEOUT_MS = 10_000;

function normalizeHostname(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function stripBrackets(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '');
}

/**
 * Parses an IPv4 address using WHATWG URL rules (1-4 parts, last part absorbs
 * the remaining bytes). Catches short and decimal forms.
 */
export function parseIpv4Octets(host) {
  const parts = normalizeHostname(host).split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    nums.push(value);
  }
  if (parts.length === 4) {
    for (const value of nums) {
      if (value > 255) return null;
    }
    return nums;
  }
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i] > 255) return null;
  }
  const remainingBytes = 5 - nums.length;
  if (nums[nums.length - 1] > 2 ** (8 * remainingBytes) - 1) return null;
  let packed = nums[nums.length - 1];
  for (let i = 0; i < nums.length - 1; i += 1) {
    packed += nums[i] * 256 ** (3 - i);
  }
  if (packed > 0xffffffff) return null;
  return [
    Math.floor(packed / 0x1000000) % 256,
    Math.floor(packed / 0x10000) % 256,
    Math.floor(packed / 0x100) % 256,
    packed % 256,
  ];
}

/** Parses an IPv6 literal into eight 16-bit groups, including IPv4 tails. */
export function parseIpv6Hextets(host) {
  let text = normalizeHostname(host);
  if (!text.includes(':')) return null;
  const zoneIndex = text.indexOf('%');
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);

  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0) {
    const tail = text.slice(lastColon + 1);
    if (tail.includes('.')) {
      const v4 = parseIpv4Octets(tail);
      if (!v4) return null;
      const hi = ((v4[0] << 8) | v4[1]).toString(16);
      const lo = ((v4[2] << 8) | v4[3]).toString(16);
      text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  if (halves.length === 2 && left.length + right.length === 8) return null;

  const groups = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return hextets;
}

function parseStrictCanonicalIpv4(host) {
  const trimmed = String(host || '').trim();
  if (!trimmed || trimmed.includes('[') || trimmed.includes(']')) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseStrictIpv6Hextets(host) {
  let text = String(host || '').trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1);
  }
  if (!text.includes(':') || text.endsWith('.')) return null;
  const zoneIndex = text.indexOf('%');
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);

  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0) {
    const tail = text.slice(lastColon + 1);
    if (tail.includes('.')) {
      const v4 = parseStrictCanonicalIpv4(tail);
      if (!v4) return null;
      const hi = ((v4[0] << 8) | v4[1]).toString(16);
      const lo = ((v4[2] << 8) | v4[3]).toString(16);
      text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  if (halves.length === 2 && left.length + right.length === 8) return null;

  const groups = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return hextets;
}

export function isIpLiteral(hostname) {
  const trimmed = String(hostname || '').trim();
  if (!trimmed) return false;
  if (parseStrictCanonicalIpv4(trimmed)) return true;
  return parseStrictIpv6Hextets(trimmed) !== null;
}

function isTrustedPlaintextIpv4(octets) {
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isTrustedPlaintextIpv6(hextets) {
  if (hextets.every((value) => value === 0)) return false;
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return true;
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  if (hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff) {
    const v4 = [
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ];
    return isTrustedPlaintextIpv4(v4);
  }
  return false;
}

/**
 * P1-06: mirrors `web/src/api/security.ts` `isTrustedPlaintextHostname`:
 * allows plaintext HTTP/WS ONLY for RFC1918 LAN, Tailscale/CGNAT (100.64/10),
 * link-local (169.254/16, fe80::/10), IPv6 ULA (fc00::/7), and non-3001
 * loopback (`localhost`, `*.localhost`, `127/8`, `::1`). Public IPs and
 * arbitrary domains require HTTPS/WSS.
 */
export function isTrustedPlaintextHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  if (!raw) return false;

  const v4 = parseStrictCanonicalIpv4(raw);
  if (v4) return isTrustedPlaintextIpv4(v4);

  const v6 = parseStrictIpv6Hextets(raw);
  if (v6) return isTrustedPlaintextIpv6(v6);

  const dnsHost = raw.endsWith('.') && !raw.endsWith('..') ? raw.slice(0, -1) : raw;
  if (dnsHost === 'localhost' || dnsHost.endsWith('.localhost')) return true;

  return false;
}

function isIpv4LoopbackOrAny(octets) {
  if (octets[0] === 127) return true;
  return octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0;
}

function isIpv6LoopbackOrAny(hextets) {
  if (hextets.every((value) => value === 0)) return true;
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return true;

  const toIpv4 = () => [
    hextets[6] >> 8,
    hextets[6] & 0xff,
    hextets[7] >> 8,
    hextets[7] & 0xff,
  ];

  if (hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  if (hextets.slice(0, 6).every((value) => value === 0)) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  return false;
}

/**
 * Checks whether a hostname refers to loopback or wildcard local interfaces.
 * Handles every IPv4-mapped/compatible IPv6 spelling.
 */
export function isLoopbackOrAnyHost(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const v4 = parseIpv4Octets(host);
  if (v4) return isIpv4LoopbackOrAny(v4);

  const v6 = parseIpv6Hextets(host);
  if (v6) return isIpv6LoopbackOrAny(v6);

  return false;
}

function proxyError(statusCode, code, message) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Hard security red-line guard: forbids accessing the unauthenticated desktop
 * primary listener on port 3001 (127.0.0.1, 127.x.x.x, localhost, ::1, 0.0.0.0,
 * ::, and their IPv4-mapped IPv6 aliases).
 */
export function validateSafeTargetUrl(rawUrl, { allowWs = false, allowPublicHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw proxyError(400, 'INVALID_TARGET_URL', `Invalid target URL: "${rawUrl}"`);
  }

  const allowedProtocols = allowWs
    ? new Set(['http:', 'https:', 'ws:', 'wss:'])
    : new Set(['http:', 'https:']);

  if (!allowedProtocols.has(parsed.protocol)) {
    throw proxyError(400, 'INVALID_TARGET_PROTOCOL', `Unsupported protocol: ${parsed.protocol}`);
  }

  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const effectivePort = parsed.port || (isSecure ? '443' : '80');

  if (effectivePort === BLOCKED_DESKTOP_PORT && isLoopbackOrAnyHost(parsed.hostname)) {
    throw proxyError(
      403,
      'SECURITY_BLOCKED_PRIMARY_LISTENER',
      `Security policy blocked access to unauthenticated desktop listener ${parsed.hostname}:${effectivePort}`,
    );
  }

  // P1-06: enforce the same public plaintext HTTP/WS prohibition as web/src/api/security.ts
  // so Bearer credentials can never be proxied in plaintext to public IPs or domains.
  if (!isSecure && !allowPublicHttp && !isTrustedPlaintextHost(parsed.hostname)) {
    throw proxyError(
      403,
      'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
      `Security policy blocked plaintext ${parsed.protocol.replace(':', '').toUpperCase()} proxy request to public host ${parsed.hostname}:${effectivePort}; use HTTPS/WSS or a trusted local/private address`,
    );
  }

  return {
    url: parsed,
    protocol: parsed.protocol,
    // WHATWG URL keeps the brackets on an IPv6 literal. `hostname` is for
    // URL/Host-header composition; `dialHostname` is the bare address that
    // net.connect/tls.connect/net.isIP must receive (P1-22).
    hostname: parsed.hostname,
    dialHostname: stripBrackets(parsed.hostname),
    port: Number(effectivePort),
    isSecure,
    basePath: parsed.pathname.replace(/\/+$/, ''),
  };
}

const defaultDnsLookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true });
let dnsLookup = defaultDnsLookup;

/**
 * Test seam: replace the DNS resolver used by `resolvePinnedAddress`. Passing a
 * non-function restores the real resolver.
 */
export function setDnsLookupForTesting(lookup) {
  dnsLookup = typeof lookup === 'function' ? lookup : defaultDnsLookup;
}

/**
 * Resolves a :3001 domain once and validates every candidate address. The
 * resolved IP is pinned for the actual dial so a second DNS answer cannot
 * redirect the connection to the local primary listener.
 */
export async function resolvePinnedAddress(validated) {
  if (validated.port !== Number(BLOCKED_DESKTOP_PORT)) return null;
  if (isIpLiteral(validated.hostname)) return null;

  const host = validated.dialHostname;
  let records;
  try {
    records = await dnsLookup(host);
  } catch (err) {
    throw proxyError(
      502,
      'DNS_RESOLUTION_FAILED',
      `Unable to verify the DNS addresses for ${host}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw proxyError(403, 'DNS_RESOLUTION_EMPTY', `No DNS address was returned for ${host}`);
  }
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || !record.address) {
      throw proxyError(403, 'DNS_RESOLUTION_INVALID', `Invalid DNS address returned for ${host}`);
    }
    if (isLoopbackOrAnyHost(record.address)) {
      throw proxyError(
        403,
        'SECURITY_BLOCKED_PRIMARY_LISTENER',
        `Security policy blocked ${host}:${validated.port} because it resolves to local address ${record.address}`,
      );
    }
  }
  return records[0];
}

/**
 * Strips browser CORS/Origin and Sec-Fetch-* headers before forwarding to the AO mobile listener.
 * Preserves auth/protocol headers and injects Origin: http://localhost only for endpoints that require it.
 */
export function sanitizeUpstreamHeaders(incomingHeaders, upstreamUrl, options = {}) {
  const out = {};
  const hopByHop = new Set([
    'host',
    'origin',
    'referer',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    TARGET_BASE_HEADER,
    TARGET_ORIGIN_HEADER,
  ]);

  for (const [rawKey, value] of Object.entries(incomingHeaders || {})) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (hopByHop.has(key)) continue;
    if (key.startsWith('sec-fetch-')) continue;
    if (key.startsWith('sec-ch-ua')) continue;
    // Let upstream negotiate compression cleanly for SSE
    if (key === 'accept-encoding' && options.isSse) continue;
    out[key] = value;
  }

  const pathname = upstreamUrl instanceof URL ? upstreamUrl.pathname : String(upstreamUrl || '');
  const hasAuth = Boolean(out.authorization);

  // Per docs/05 & docs/06: /api/v1/agents/accounts* and /mux require Origin: http://localhost with Bearer
  if (
    hasAuth &&
    (pathname.startsWith('/api/v1/agents/accounts') || options.isWebSocket)
  ) {
    out.origin = 'http://localhost';
  }

  if (options.isSse) {
    out['accept-encoding'] = 'identity';
  }

  return out;
}

/**
 * Resolves the upstream URL from an incoming same-origin proxy request.
 *
 * Security: the forwarded path is NEVER passed to `new URL(path, base)` because
 * a value such as `//evil.example/x` would then be re-parsed as an authority.
 * We build the target from the already-validated origin plus a single-slash
 * path, then assert that the final origin is unchanged.
 */
export function resolveProxyUpstreamUrl(req) {
  const reqUrl = new URL(req.url || '/', 'http://ao-proxy.local');
  const rawBase = req.headers[TARGET_BASE_HEADER] || req.headers[TARGET_ORIGIN_HEADER];

  if (!rawBase || typeof rawBase !== 'string') {
    throw proxyError(400, 'MISSING_TARGET_BASE', `Missing required header ${TARGET_BASE_HEADER}`);
  }

  const validated = validateSafeTargetUrl(rawBase, { allowWs: false });

  let forwardPath = reqUrl.pathname;
  if (forwardPath.startsWith(PROXY_HTTP_PREFIX)) {
    forwardPath = forwardPath.slice(PROXY_HTTP_PREFIX.length) || '/';
  }
  if (forwardPath.includes('\\')) {
    throw proxyError(400, 'INVALID_PROXY_PATH', 'Backslashes are not allowed in proxied paths');
  }
  if (forwardPath.startsWith('//')) {
    throw proxyError(400, 'INVALID_PROXY_PATH', 'Protocol-relative proxy paths are not allowed');
  }
  if (!forwardPath.startsWith('/')) {
    forwardPath = `/${forwardPath}`;
  }

  const searchParams = new URLSearchParams(reqUrl.search);
  // Query-string target selection is disabled: the target must come from the
  // application-set header, so a browser navigation cannot choose an upstream.
  searchParams.delete('__ao_target');
  const qs = searchParams.toString();

  const pathname = `${validated.basePath}${forwardPath}`;
  const origin = validated.url.origin;
  const upstreamUrl = new URL(`${origin}${pathname}${qs ? `?${qs}` : ''}`);

  if (upstreamUrl.origin !== origin) {
    throw proxyError(403, 'PROXY_ORIGIN_MISMATCH', 'Resolved proxy target escaped the paired origin');
  }

  // Defense in depth: re-validate the final resolved URL
  validateSafeTargetUrl(upstreamUrl.toString(), { allowWs: false });
  return upstreamUrl;
}

function sendJsonError(res, statusCode, code, message) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({ error: statusCode === 403 ? 'forbidden' : 'proxy_error', code, message });
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
  });
  res.end(body);
}

function isNavigationRequest(req) {
  const mode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
  const dest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  return (
    mode === 'navigate' ||
    dest === 'document' ||
    dest === 'iframe' ||
    dest === 'frame' ||
    dest === 'embed' ||
    dest === 'object'
  );
}

const ACTIVE_DOCUMENT_TYPES = ['text/html', 'application/xhtml+xml', 'image/svg+xml'];

/**
 * Never let the proxy publish an active document on the application origin.
 * Returns inert, sandboxed data response headers.
 */
export function hardenResponseHeaders(upstreamHeaders, { isSse }) {
  const out = {};
  for (const [rawKey, value] of Object.entries(upstreamHeaders || {})) {
    if (value === undefined) continue;
    const lower = rawKey.toLowerCase();
    if (
      lower === 'transfer-encoding' ||
      lower === 'connection' ||
      lower === 'set-cookie' ||
      lower === 'set-cookie2' ||
      lower === 'location' ||
      lower === 'content-security-policy' ||
      lower === 'content-disposition' ||
      lower === 'cross-origin-opener-policy' ||
      lower === 'cross-origin-embedder-policy' ||
      lower === 'cross-origin-resource-policy'
    ) {
      continue;
    }
    out[lower] = value;
  }

  const contentType = String(out['content-type'] || '').toLowerCase();
  const isActiveDocument = ACTIVE_DOCUMENT_TYPES.some((type) => contentType.includes(type));
  if (isActiveDocument) {
    out['content-type'] = 'application/octet-stream';
  }

  out['x-content-type-options'] = 'nosniff';
  out['content-security-policy'] = "sandbox; default-src 'none'";
  out['content-disposition'] = 'attachment';
  out['cross-origin-resource-policy'] = 'same-origin';
  out['cache-control'] = isSse ? 'no-cache, no-transform' : 'no-store';

  if (isSse) {
    out['x-accel-buffering'] = 'no';
    delete out['content-length'];
  }
  return out;
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function writeUpstreamResponse(res, upstreamRes, { isSseRequest }) {
  const status = upstreamRes.statusCode || 502;
  const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
  const isSseResponse = contentType.includes('text/event-stream') || isSseRequest;
  const resHeaders = hardenResponseHeaders(upstreamRes.headers, { isSse: isSseResponse });

  res.writeHead(status, resHeaders);
  if (isSseResponse && typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  // P1-21: pipe() honours write() backpressure (pause/drain/resume), so a slow
  // mobile client cannot make the proxy buffer an unbounded upstream stream.
  upstreamRes.on('error', (err) => {
    if (!res.writableEnded) {
      if (!res.headersSent) {
        sendJsonError(res, 502, 'UPSTREAM_STREAM_ERROR', err.message);
      } else {
        res.destroy();
      }
    }
  });

  res.once('close', () => {
    if (!upstreamRes.destroyed) {
      upstreamRes.destroy();
    }
  });

  upstreamRes.pipe(res);
}

function openUpstream(
  req,
  res,
  validated,
  currentUrl,
  headers,
  pinned,
  insecure,
  isSseRequest,
  transports,
) {
  return new Promise((resolve, reject) => {
    const isHttps = validated.protocol === 'https:';
    const requestFn = isHttps ? transports.httpsRequest : transports.httpRequest;
    const bareHost = validated.dialHostname;
    const connectHost = pinned ? pinned.address : bareHost;
    const options = {
      protocol: validated.protocol,
      hostname: connectHost,
      port: validated.port,
      method: req.method || 'GET',
      path: `${currentUrl.pathname}${currentUrl.search}`,
      headers: { ...headers, host: currentUrl.host },
      rejectUnauthorized: !insecure,
    };
    if (isHttps && !net.isIP(bareHost)) {
      // Keep the original hostname for SNI / certificate verification even
      // when the TCP connection is pinned to a resolved address.
      options.servername = bareHost;
    }

    const upstreamReq = requestFn(options, (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      const location = upstreamRes.headers.location;
      if (isRedirectStatus(status) && typeof location === 'string' && location.length > 0) {
        upstreamRes.resume();
        resolve({ kind: 'redirect', status, location });
        return;
      }
      writeUpstreamResponse(res, upstreamRes, { isSseRequest });
      resolve({ kind: 'done', status });
    });

    upstreamReq.on('error', (err) => {
      reject(
        proxyError(
          502,
          'UPSTREAM_UNREACHABLE',
          `Upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    });

    // The request can finish reading while the client is still waiting for a response.
    res.once('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD') {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  });
}

async function forwardWithRedirects(
  req,
  res,
  currentUrl,
  headers,
  isSseRequest,
  insecure,
  hop,
  transports,
) {
  const validated = validateSafeTargetUrl(currentUrl.toString(), { allowWs: false });
  const pinned = await resolvePinnedAddress(validated);
  const result = await openUpstream(
    req,
    res,
    validated,
    currentUrl,
    headers,
    pinned,
    insecure,
    isSseRequest,
    transports,
  );

  if (result.kind !== 'redirect') return;

  // A redirection can never be forwarded verbatim: the browser would leave the
  // proxy and could reach a forbidden destination directly.
  if (hop >= MAX_PROXY_REDIRECTS) {
    throw proxyError(502, 'TOO_MANY_REDIRECTS', 'Upstream redirected too many times');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw proxyError(
      403,
      'REDIRECT_WITH_BODY_BLOCKED',
      'Upstream redirection after a request body was sent is not followed',
    );
  }

  let next;
  try {
    next = new URL(result.location, currentUrl);
  } catch {
    throw proxyError(403, 'INVALID_REDIRECT_LOCATION', 'Upstream returned an invalid Location');
  }
  if (next.origin !== currentUrl.origin) {
    throw proxyError(
      403,
      'CROSS_ORIGIN_REDIRECT_BLOCKED',
      'Cross-origin upstream redirection is not allowed because it would move credentials to another origin',
    );
  }
  validateSafeTargetUrl(next.toString(), { allowWs: false });
  return forwardWithRedirects(req, res, next, headers, isSseRequest, insecure, hop + 1, transports);
}

/**
 * Express/Connect/Node-HTTP compatible middleware handling /__ao_proxy__/* for HTTP and SSE.
 */
export function createAoHttpProxyMiddleware({
  insecure = false,
  httpRequest = http.request,
  httpsRequest = https.request,
} = {}) {
  const transports = { httpRequest, httpsRequest };
  return function aoHttpProxyMiddleware(req, res, next) {
    const rawUrl = req.url || '';
    if (!rawUrl.startsWith(PROXY_HTTP_PREFIX)) {
      if (typeof next === 'function') next();
      return false;
    }

    if (isNavigationRequest(req)) {
      sendJsonError(
        res,
        403,
        'NAVIGATION_PROXY_DISABLED',
        'The proxy only serves fetch/XHR data requests, never top-level documents',
      );
      return true;
    }

    let upstreamUrl;
    try {
      upstreamUrl = resolveProxyUpstreamUrl(req);
    } catch (err) {
      const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      const code = (err && err.code) || 'PROXY_BAD_REQUEST';
      sendJsonError(res, status, code, err instanceof Error ? err.message : String(err));
      return true;
    }

    const accept = String(req.headers.accept || '').toLowerCase();
    const isSseRequest =
      accept.includes('text/event-stream') ||
      upstreamUrl.pathname.endsWith('/events') ||
      upstreamUrl.pathname.endsWith('/stream');

    const headers = sanitizeUpstreamHeaders(req.headers, upstreamUrl, {
      isSse: isSseRequest,
      isWebSocket: false,
    });

    void forwardWithRedirects(
      req,
      res,
      upstreamUrl,
      headers,
      isSseRequest,
      insecure,
      0,
      transports,
    ).catch(
      (err) => {
        const status = err && typeof err.statusCode === 'number' ? err.statusCode : 502;
        const code = (err && err.code) || 'PROXY_UPSTREAM_ERROR';
        sendJsonError(res, status, code, err instanceof Error ? err.message : String(err));
      },
    );
    return true;
  };
}

/**
 * Extracts optional bearer token from query string or Sec-WebSocket-Protocol ("ao-bearer.<token>").
 */
export function extractWsAuthToken(reqUrl, headers) {
  const queryToken = reqUrl.searchParams.get('token');
  if (queryToken) return { token: queryToken, subprotocol: null };

  const protoHeader = headers['sec-websocket-protocol'];
  if (typeof protoHeader === 'string') {
    const parts = protoHeader.split(',').map((s) => s.trim());
    const bearerProto = parts.find((p) => p.startsWith('ao-bearer.'));
    if (bearerProto) {
      const raw = bearerProto.slice('ao-bearer.'.length);
      try {
        return { token: decodeURIComponent(raw), subprotocol: bearerProto };
      } catch {
        return { token: raw, subprotocol: bearerProto };
      }
    }
  }
  return { token: null, subprotocol: null };
}

function rejectUpgrade(socket, statusCode, statusText, bodyText) {
  if (!socket || socket.destroyed) return;
  const payload = JSON.stringify({ error: statusText.toLowerCase().replace(/\s+/g, '_'), message: bodyText });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: application/json; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      `X-Content-Type-Options: nosniff\r\n` +
      `Connection: close\r\n\r\n` +
      payload,
  );
  socket.destroy();
}

/**
 * Validates an externally-supplied value before it is concatenated into the raw
 * HTTP upgrade request. Node's own header validator rejects CR/LF, NUL and
 * other control characters.
 */
function assertWsHeaderValue(name, value, maxLength = MAX_WS_HEADER_LENGTH) {
  if (typeof value !== 'string') {
    throw proxyError(400, 'INVALID_WS_HEADER', `Invalid ${name} header value`);
  }
  if (value.length > maxLength) {
    throw proxyError(400, 'INVALID_WS_HEADER', `${name} header value is too long`);
  }
  try {
    http.validateHeaderValue(name, value);
  } catch {
    throw proxyError(400, 'INVALID_WS_HEADER', `${name} header value contains forbidden characters`);
  }
}

/**
 * Attaches a raw TCP/TLS RFC 6455 WebSocket proxy handler for /__ao_ws__?target=...
 * Strips browser Origin/Sec-Fetch headers and forwards Authorization: Bearer cleanly.
 */
export function attachAoWsProxy(
  httpServer,
  {
    insecure = false,
    netConnect = net.connect,
    tlsConnect = tls.connect,
    handshakeTimeoutMs = WS_HANDSHAKE_TIMEOUT_MS,
  } = {},
) {
  httpServer.on('upgrade', (req, clientSocket, head) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://ao-proxy.local');
    } catch {
      rejectUpgrade(clientSocket, 400, 'Bad Request', 'Invalid WebSocket request URL');
      return;
    }
    if (reqUrl.pathname !== PROXY_WS_PATH) {
      return;
    }

    const rawTarget = reqUrl.searchParams.get('target');
    if (!rawTarget) {
      rejectUpgrade(clientSocket, 400, 'Bad Request', 'Missing target query parameter');
      return;
    }

    let validated;
    let token;
    let subprotocol;
    let expectedHostId;
    let wsKey;
    let wsVersion;
    try {
      validated = validateSafeTargetUrl(rawTarget, { allowWs: true });
      const auth = extractWsAuthToken(reqUrl, req.headers);
      token = auth.token;
      subprotocol = auth.subprotocol;
      expectedHostId = reqUrl.searchParams.get('hostId');

      wsKey = req.headers['sec-websocket-key'];
      wsVersion = req.headers['sec-websocket-version'] || '13';
      if (!wsKey) {
        rejectUpgrade(clientSocket, 400, 'Bad Request', 'Missing Sec-WebSocket-Key');
        return;
      }

      assertWsHeaderValue('Sec-WebSocket-Key', wsKey, 256);
      assertWsHeaderValue('Sec-WebSocket-Version', String(wsVersion), 16);
      if (token) assertWsHeaderValue('Authorization', `Bearer ${token}`);
      if (expectedHostId) assertWsHeaderValue('X-AO-Expected-Host-ID', expectedHostId, 256);
      if (subprotocol) assertWsHeaderValue('Sec-WebSocket-Protocol', subprotocol);
    } catch (err) {
      const code = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      rejectUpgrade(
        clientSocket,
        code,
        code === 403 ? 'Forbidden' : 'Bad Request',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const start = (pinned) => {
      const dialHostname = validated.dialHostname;
      const connectOpts = {
        host: pinned ? pinned.address : dialHostname,
        port: validated.port,
      };

      let upstreamSocket;
      try {
        upstreamSocket = validated.isSecure
          ? tlsConnect({
              ...connectOpts,
              // An IP literal must never be used as an SNI name.
              servername: net.isIP(dialHostname) ? undefined : dialHostname,
              rejectUnauthorized: !insecure,
            })
          : netConnect(connectOpts);
      } catch (err) {
        rejectUpgrade(clientSocket, 502, 'Bad Gateway', 'Failed to start upstream WebSocket connection');
        return;
      }

      const upstreamHeaders = {
        Host: validated.url.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': wsVersion,
        Origin: 'http://localhost',
      };
      if (token) {
        upstreamHeaders.Authorization = `Bearer ${token}`;
      }
      if (expectedHostId) {
        upstreamHeaders['X-AO-Expected-Host-ID'] = expectedHostId;
      }

      const onConnect = () => {
        const pathWithQuery = `${validated.url.pathname || '/'}${validated.url.search || ''}`;
        if (/[\r\n]/.test(pathWithQuery)) {
          cleanup();
          rejectUpgrade(clientSocket, 400, 'Bad Request', 'Invalid WebSocket request path');
          return;
        }
        let requestText = `GET ${pathWithQuery} HTTP/1.1\r\n`;
        try {
          for (const [k, v] of Object.entries(upstreamHeaders)) {
            assertWsHeaderValue(k, String(v));
            requestText += `${k}: ${v}\r\n`;
          }
        } catch (err) {
          cleanup();
          rejectUpgrade(
            clientSocket,
            400,
            'Bad Request',
            err instanceof Error ? err.message : 'Invalid WebSocket header',
          );
          return;
        }
        requestText += '\r\n';
        upstreamSocket.write(requestText);
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }
      };

      if (validated.isSecure) {
        upstreamSocket.once('secureConnect', onConnect);
      } else {
        upstreamSocket.once('connect', onConnect);
      }

      let handshakeDone = false;
      let headerBuf = Buffer.alloc(0);
      let handshakeTimer = null;

      const cleanup = () => {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      // P1-21: a stalled upstream must not keep the handshake buffer (and the
      // client socket) alive indefinitely.
      handshakeTimer = setTimeout(() => {
        if (!handshakeDone) {
          rejectUpgrade(clientSocket, 504, 'Gateway Timeout', 'Upstream WebSocket handshake timed out');
          cleanup();
        }
      }, handshakeTimeoutMs);

      const writeWithBackpressure = (destination, source, chunk) => {
        if (destination.destroyed || !destination.writable) {
          cleanup();
          return;
        }
        if (!destination.write(chunk)) {
          source.pause();
          destination.once('drain', () => {
            if (!source.destroyed && !destination.destroyed) source.resume();
          });
        }
      };

      upstreamSocket.on('data', (chunk) => {
        if (handshakeDone) {
          writeWithBackpressure(clientSocket, upstreamSocket, chunk);
          return;
        }

        // P1-21: cap the handshake header buffer instead of concatenating an
        // unbounded upstream response.
        if (headerBuf.length + chunk.length > MAX_WS_HANDSHAKE_BYTES) {
          headerBuf = Buffer.alloc(0);
          rejectUpgrade(clientSocket, 502, 'Bad Gateway', 'Upstream WebSocket handshake header is too large');
          cleanup();
          return;
        }
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const sepIdx = headerBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;

        handshakeDone = true;
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        let headerStr = headerBuf.subarray(0, sepIdx).toString('latin1');
        const remainder = headerBuf.subarray(sepIdx + 4);
        headerBuf = Buffer.alloc(0);

        if (
          subprotocol &&
          headerStr.startsWith('HTTP/1.1 101') &&
          !/\r\nsec-websocket-protocol:/i.test(headerStr)
        ) {
          headerStr += `\r\nSec-WebSocket-Protocol: ${subprotocol}`;
        }

        if (!clientSocket.destroyed) {
          clientSocket.write(`${headerStr}\r\n\r\n`);
          if (remainder.length > 0) {
            writeWithBackpressure(clientSocket, upstreamSocket, remainder);
          }
        }
      });

      clientSocket.on('data', (chunk) => {
        writeWithBackpressure(upstreamSocket, clientSocket, chunk);
      });

      upstreamSocket.on('error', () => {
        if (!handshakeDone && !clientSocket.destroyed) {
          rejectUpgrade(clientSocket, 502, 'Bad Gateway', 'Failed to connect to upstream WebSocket');
        }
        cleanup();
      });
      upstreamSocket.on('close', cleanup);
      clientSocket.on('error', cleanup);
      clientSocket.on('close', cleanup);
    };

    if (validated.port === Number(BLOCKED_DESKTOP_PORT) && !isIpLiteral(validated.hostname)) {
      void resolvePinnedAddress(validated)
        .then((pinned) => start(pinned))
        .catch((err) => {
          const code = err && typeof err.statusCode === 'number' ? err.statusCode : 403;
          rejectUpgrade(
            clientSocket,
            code,
            code === 403 ? 'Forbidden' : 'Bad Request',
            err instanceof Error ? err.message : String(err),
          );
        });
      return;
    }

    start(null);
  });
}

/**
 * Log-safe URL rendering (scheme + host + redacted path, no query/fragment).
 */
export function redactUrlForLog(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!parsed.protocol) return '[redacted-url]';
    if (!parsed.host) return `${parsed.protocol}[redacted]`;
    let redactNext = false;
    const path = (parsed.pathname || '')
      .split('/')
      .map((segment) => {
        if (!segment) return segment;
        if (redactNext) {
          redactNext = false;
          return '[redacted]';
        }
        if (/^(pair|pairing|token|code|secret|password|key|credential)$/i.test(segment)) {
          redactNext = true;
          return segment;
        }
        if (/^[A-Za-z0-9_~.+-]{40,}$/.test(segment)) return '[redacted]';
        return segment;
      })
      .join('/');
    let out = `${parsed.protocol}//${parsed.host}${path}`;
    if (parsed.search) out += '?[redacted]';
    if (parsed.hash) out += '#[redacted]';
    return out;
  } catch {
    const noFragment = raw.split('#')[0].split('?')[0];
    return noFragment.replace(/\/\/[^/@]*@/, '//[redacted]@').slice(0, 200);
  }
}
