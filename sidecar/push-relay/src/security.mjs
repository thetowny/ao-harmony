/**
 * Security guardrails and strict log redaction for AO HarmonyOS Push Relay Sidecar.
 *
 * Hard red-lines:
 * 1. Never touch the unauthenticated Orchestrator primary desktop listener on port 3001
 *    across every loopback/wildcard IPv4, IPv6, IPv4-mapped/compatible IPv6, localhost,
 *    AND fail-closed reject ALL non-IP `:3001` domain names (eliminating DNS TOCTOU/rebinding).
 * 2. Require HTTPS for public IPs and non-localhost domains; allow plaintext HTTP only for
 *    trusted LAN private IPs (RFC1918 / Tailscale 100.64.0.0/10 / link-local / IPv6 ULA)
 *    and non-3001 loopback addresses.
 * 3. Only allow Huawei Push Kit v3 requests to `https://push-api.cloud.huawei.com/` (strict HTTPS).
 * 4. Strictly redact `aod_*` tokens, Service Account private keys, raw JWTs, full Push Tokens,
 *    and any registered secret URLs (full URL replacement -> `[REDACTED_WEBHOOK_URL]`).
 */

import crypto from 'node:crypto';
import net from 'node:net';

export const BLOCKED_DESKTOP_PORT = 3001;
export const HUAWEI_PUSH_HOST = 'push-api.cloud.huawei.com';
export const HUAWEI_PUSH_ORIGIN = `https://${HUAWEI_PUSH_HOST}`;
export const REDACTED_WEBHOOK_URL_PLACEHOLDER = '[REDACTED_WEBHOOK_URL]';
export const MAX_HOST_ID_LENGTH = 128;

const MAX_RESIDUAL_DECODE_PASSES = 6;
const FORBIDDEN_RESIDUAL_ESCAPE_RE = /%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i;
const PERCENT_ESCAPE_RE = /%[0-9a-f]{2}/i;

export class SecurityError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Normalizes a hostname: trims, lowercases, strips IPv6 brackets and trailing dots.
 * @param {string} hostname
 * @returns {string}
 */
export function normalizeHostname(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

/**
 * Strips IPv6 zone identifier (e.g. `%eth0` or `%25lo`).
 * @param {string} host
 * @returns {string}
 */
function stripIpv6Zone(host) {
  const pct = host.indexOf('%');
  return pct >= 0 ? host.slice(0, pct) : host;
}

/**
 * Parses a single IPv4 numeric part (decimal, 0x hex, or leading-0 octal per WHATWG URL).
 * @param {string} part
 * @returns {number | null}
 */
function parseIpv4Part(part) {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^\d+$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  return null;
}

/**
 * Parses an IPv4 address using WHATWG URL rules (1-4 parts, last part absorbs remaining bytes).
 * Handles dotted quad, shorthand (`127.1`), decimal (`2130706433`), octal (`0177.0.0.1`), and hex (`0x7f000001`).
 * @param {string} host
 * @returns {number[] | null}
 */
export function parseIpv4Octets(host) {
  const normalized = normalizeHostname(host);
  if (!normalized) return null;
  const parts = normalized.split('.');
  if (parts.length === 0 || parts.length > 4) return null;

  const nums = [];
  for (const part of parts) {
    const value = parseIpv4Part(part);
    if (value === null) return null;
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

/**
 * Parses an IPv6 literal into eight 16-bit groups, including embedded IPv4 tails
 * (e.g. `::ffff:127.0.0.1`, `::127.0.0.1`, `::ffff:7f00:1`).
 * @param {string} host
 * @returns {number[] | null}
 */
export function parseIpv6Hextets(host) {
  let text = stripIpv6Zone(normalizeHostname(host));
  if (!text.includes(':')) return null;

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
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

/**
 * Strict canonical IPv4 dotted-quad parser (no trailing dots, no shorthand, no leading zeros).
 * Used for allowlist decisions (`isIpLiteral`, `isTrustedPlaintextHostname`, `:3001` IP check)
 * so non-IP domain names such as `192.168.1.100..` or `10.0.0.1..` that WHATWG URL preserves as
 * domain names are NEVER misclassified as IP literals (P0-01, P1-06).
 *
 * @param {string} host
 * @returns {number[] | null}
 */
export function parseStrictCanonicalIpv4(host) {
  if (typeof host !== 'string') return null;
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes('[') || trimmed.includes(']')) return null;
  if (!net.isIPv4(trimmed)) return null;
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

/**
 * Strict IPv6 literal parser (strips matching brackets only; NEVER strips trailing dots).
 * @param {string} host
 * @returns {{ hextets: number[], unbracketed: string } | null}
 */
export function parseStrictCanonicalIpv6(host) {
  if (typeof host !== 'string') return null;
  let text = host.trim().toLowerCase();
  if (!text) return null;
  if (text.startsWith('[') || text.endsWith(']')) {
    if (!(text.startsWith('[') && text.endsWith(']'))) return null;
    text = text.slice(1, -1);
  }
  if (!text || !text.includes(':') || text.endsWith('.') || text.includes('%')) return null;
  if (!net.isIPv6(text)) return null;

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

  const groups = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(Number.parseInt(group, 16));
  }
  return { hextets, unbracketed: text };
}

/**
 * Returns true ONLY when `hostname` is a strict canonical IPv4 or IPv6 literal
 * (matching what `URL.hostname` / Node `net.isIP` treats as an IP without DNS lookup).
 * Non-canonical numeric hostnames with trailing dots (e.g. `192.168.1.100..`, `10.0.0.1.`)
 * return `false` (P0-01).
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isIpLiteral(hostname) {
  if (typeof hostname !== 'string') return false;
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  if (parseStrictCanonicalIpv4(trimmed) !== null) return true;
  return parseStrictCanonicalIpv6(trimmed) !== null;
}

/**
 * @param {number[]} octets
 * @returns {boolean}
 */
function isIpv4LoopbackOrAny(octets) {
  if (octets[0] === 127) return true;
  return octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0;
}

/**
 * @param {number[]} hextets
 * @returns {boolean}
 */
function isIpv6LoopbackOrAny(hextets) {
  // :: (unspecified / wildcard)
  if (hextets.every((v) => v === 0)) return true;
  // ::1 (loopback)
  if (hextets.slice(0, 7).every((v) => v === 0) && hextets[7] === 1) return true;

  const toIpv4 = () => [
    hextets[6] >> 8,
    hextets[6] & 0xff,
    hextets[7] >> 8,
    hextets[7] & 0xff,
  ];

  // IPv4-mapped IPv6 (::ffff:a.b.c.d)
  if (hextets.slice(0, 5).every((v) => v === 0) && hextets[5] === 0xffff) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  // IPv4-compatible IPv6 (::a.b.c.d)
  if (hextets.slice(0, 6).every((v) => v === 0)) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  // IPv4-translated IPv6 (::ffff:0:a.b.c.d)
  if (
    hextets.slice(0, 4).every((v) => v === 0) &&
    hextets[4] === 0xffff &&
    hextets[5] === 0
  ) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  return false;
}

/**
 * Checks whether a hostname refers to any loopback or wildcard local interface:
 * `localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, `::`,
 * `::ffff:127.x.x.x`, `::127.x.x.x`, `::ffff:0.0.0.0`, `::0.0.0.0`.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackOrAnyHost(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const v4 = parseIpv4Octets(host);
  if (v4 !== null) return isIpv4LoopbackOrAny(v4);

  const v6 = parseIpv6Hextets(host);
  if (v6 !== null) return isIpv6LoopbackOrAny(v6);

  return false;
}

/**
 * @param {number[]} octets
 * @returns {boolean}
 */
function isTrustedPlaintextIpv4(octets) {
  const [a, b] = octets;
  // Loopback 127.0.0.0/8 (port 3001 is blocked earlier)
  if (a === 127) return true;
  // RFC1918 private LAN ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Tailscale / CGNAT shared address space: 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Link-local: 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * @param {number[]} hextets
 * @returns {boolean}
 */
function isTrustedPlaintextIpv6(hextets) {
  // Unspecified :: is never a valid trusted plaintext destination
  if (hextets.every((v) => v === 0)) return false;
  // Loopback ::1 (port 3001 is blocked earlier)
  if (hextets.slice(0, 7).every((v) => v === 0) && hextets[7] === 1) return true;
  // Unique Local Addresses fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  // IPv4-mapped IPv6 ::ffff:a.b.c.d
  if (hextets.slice(0, 5).every((v) => v === 0) && hextets[5] === 0xffff) {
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
 * P1-06: plaintext HTTP endpoints carrying pairing codes or device Bearer tokens
 * are restricted to trusted local/private addresses:
 * - RFC1918 LAN private IPv4 (10/8, 172.16/12, 192.168/16)
 * - Tailscale / CGNAT IPv4 (100.64.0.0/10)
 * - Link-local IPv4 (169.254.0.0/16) and IPv6 (fe80::/10)
 * - IPv6 ULA (fc00::/7)
 * - Loopback (localhost, *.localhost, 127.0.0.0/8, ::1) on non-3001 ports
 * Public IPs and arbitrary hostnames/domains require HTTPS.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isTrustedPlaintextHostname(hostname) {
  const raw = String(hostname ?? '').trim().toLowerCase();
  if (!raw) return false;

  // Allowlist checks MUST use strict canonical IP literals (never strip trailing dots!)
  const v4 = parseStrictCanonicalIpv4(raw);
  if (v4 !== null) return isTrustedPlaintextIpv4(v4);

  const v6 = parseStrictCanonicalIpv6(raw);
  if (v6 !== null) return isTrustedPlaintextIpv6(v6.hextets);

  // Allow at most a single trailing root dot on `localhost` / `*.localhost` (reject `localhost..`).
  const dnsHost = raw.endsWith('.') && !raw.endsWith('..') ? raw.slice(0, -1) : raw;
  if (dnsHost === 'localhost' || dnsHost.endsWith('.localhost')) return true;

  return false;
}

/**
 * Extracts a safe origin string (`https://host[:port]`) without path, query, or fragment.
 * Returns `''` if the input is not a valid URL.
 * @param {string} rawUrl
 * @returns {string}
 */
export function extractSafeUrlOrigin(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/**
 * Validates that an Orchestrator target URL is well-formed HTTP(S), NEVER touches
 * the unauthenticated desktop primary listener on port 3001 (fail-closed for ALL
 * loopback/wildcard/mapped IPv6 AND ALL domain names on `:3001`, eliminating DNS
 * rebinding / TOCTOU gaps), and enforces HTTPS for public IPs and non-localhost domains.
 *
 * @param {string} rawUrl
 * @returns {{ url: URL, origin: string, baseUrl: string, hostname: string, port: number, isSecure: boolean }}
 */
export function assertSafeOrchestratorUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new SecurityError('INVALID_ORCHESTRATOR_URL', 'Orchestrator 地址不能为空');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityError(
      'INVALID_ORCHESTRATOR_URL',
      `无效的 Orchestrator 地址: ${redactUrl(trimmed)}`,
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new SecurityError(
      'INVALID_ORCHESTRATOR_PROTOCOL',
      `Orchestrator 地址仅支持 http/https 协议，收到: ${protocol}`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SecurityError(
      'INVALID_ORCHESTRATOR_URL',
      'Orchestrator 地址不允许内嵌用户名或密码',
    );
  }

  const isSecure = protocol === 'https:';
  const effectivePort = parsed.port ? Number(parsed.port) : isSecure ? 443 : 80;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new SecurityError('INVALID_ORCHESTRATOR_URL', `无效端口号: ${parsed.port}`);
  }

  // P0-01: inspect the EXACT `parsed.hostname` that `fetch`/connector will receive
  // (NEVER strip multiple trailing dots before IP classification), and rebuild the
  // canonical origin strictly from the verified address/host.
  const rawHostname = parsed.hostname;
  const strictV4 = parseStrictCanonicalIpv4(rawHostname);
  const strictV6 = strictV4 ? null : parseStrictCanonicalIpv6(rawHostname);
  const isStrictIp = Boolean(strictV4 || strictV6);

  // P0-01: fail-closed block ALL loopback/wildcard/mapped IPv6 AND ALL non-IP targets on port 3001.
  // Never rely on a separate pre-dial DNS lookup that fetch() could re-resolve differently.
  if (effectivePort === BLOCKED_DESKTOP_PORT) {
    if (isLoopbackOrAnyHost(rawHostname)) {
      throw new SecurityError(
        'SECURITY_BLOCKED_PRIMARY_LISTENER',
        `安全红线拦截：严禁访问无鉴权桌面主监听 ${rawHostname}:${effectivePort}，请改用带鉴权的移动监听（如 http://192.168.1.100:3011）或 HTTPS 外网端点`,
        { hostname: rawHostname, port: effectivePort },
      );
    }
    if (!isStrictIp) {
      throw new SecurityError(
        'SECURITY_BLOCKED_PRIMARY_LISTENER',
        `安全红线拦截：禁止通过非规范 IP 或域名访问 :${effectivePort} 端口（${rawHostname}），以消除 DNS/hosts 切换触及桌面主监听的风险，请改用移动监听 IP:3011 或 HTTPS 域名`,
        { hostname: rawHostname, port: effectivePort },
      );
    }
  }

  // P1-06: require HTTPS for all public IPs and non-localhost domains carrying credentials.
  if (!isSecure && !isTrustedPlaintextHostname(rawHostname)) {
    throw new SecurityError(
      'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
      `安全红线拦截：公网 IP 与非本机域名默认必须使用 HTTPS（拒绝明文 HTTP 目标 ${parsed.origin}）；仅可信局域网私有 IP（RFC1918 / Tailscale 100.64.0.0/10 / 链路本地 / IPv6 ULA）或非 3001 本机回环允许明文 HTTP`,
      { hostname: rawHostname, port: effectivePort, origin: parsed.origin },
    );
  }

  // Rebuild canonical origin strictly from validated address/host so downstream fetch()
  // can never diverge from the validated target.
  const canonicalHost = strictV4
    ? strictV4.join('.')
    : strictV6
      ? `[${strictV6.unbracketed}]`
      : rawHostname.toLowerCase();
  const defaultPort = isSecure ? 443 : 80;
  const portSegment = effectivePort === defaultPort ? '' : `:${effectivePort}`;
  const canonicalOrigin = `${protocol}//${canonicalHost}${portSegment}`;
  const rebuiltUrl = new URL(`${canonicalOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`);

  if (
    effectivePort === BLOCKED_DESKTOP_PORT &&
    (!isIpLiteral(rebuiltUrl.hostname) || isLoopbackOrAnyHost(rebuiltUrl.hostname))
  ) {
    throw new SecurityError(
      'SECURITY_BLOCKED_PRIMARY_LISTENER',
      `安全红线拦截：重建后的 :${effectivePort} 目标主机仍不符合规范 IP 要求（${rebuiltUrl.hostname}）`,
      { hostname: rebuiltUrl.hostname, port: effectivePort },
    );
  }

  const normalizedPath = rebuiltUrl.pathname.replace(/\/+$/, '');
  const baseUrl = `${canonicalOrigin}${normalizedPath}`;

  return {
    url: rebuiltUrl,
    origin: canonicalOrigin,
    baseUrl,
    hostname: strictV4 ? strictV4.join('.') : strictV6 ? strictV6.unbracketed : canonicalHost,
    port: effectivePort,
    isSecure,
  };
}

/**
 * Compatibility wrapper around `assertSafeOrchestratorUrl`.
 * Per P0-01, ALL `:3001` domain names are unconditionally rejected fail-closed without
 * performing a pre-dial DNS lookup, eliminating any TOCTOU window before `fetch` dials.
 *
 * @param {string} rawUrl
 * @returns {Promise<{ url: URL, origin: string, baseUrl: string, hostname: string, port: number, isSecure: boolean }>}
 */
export async function assertSafeOrchestratorUrlResolved(rawUrl) {
  return assertSafeOrchestratorUrl(rawUrl);
}

/**
 * Strictly validates Huawei Push Kit v3 target URLs.
 * Only permits `https://push-api.cloud.huawei.com/...` on port 443 with no embedded credentials
 * and no path traversal.
 *
 * @param {string} rawUrl
 * @param {{ requireV3MessagesSend?: boolean }} [options]
 * @returns {{ url: URL, origin: string, pathname: string }}
 */
export function assertHuaweiPushUrl(rawUrl, options = {}) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new SecurityError('INVALID_HUAWEI_PUSH_URL', 'Huawei Push Kit URL 不能为空');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityError('INVALID_HUAWEI_PUSH_URL', '无效的 Huawei Push Kit URL');
  }

  if (parsed.protocol.toLowerCase() !== 'https:') {
    throw new SecurityError(
      'SECURITY_BLOCKED_HUAWEI_PUSH_URL',
      `安全红线拦截：Huawei Push Kit 仅允许 HTTPS 协议，拒绝 ${parsed.protocol}`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SecurityError(
      'SECURITY_BLOCKED_HUAWEI_PUSH_URL',
      '安全红线拦截：Huawei Push Kit URL 不允许包含凭据',
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== HUAWEI_PUSH_HOST) {
    throw new SecurityError(
      'SECURITY_BLOCKED_HUAWEI_PUSH_URL',
      `安全红线拦截：仅允许向官方域名 ${HUAWEI_PUSH_HOST} 发送 Push Kit 请求，拒绝 ${parsed.hostname}`,
      { hostname },
    );
  }

  const effectivePort = parsed.port ? Number(parsed.port) : 443;
  if (effectivePort !== 443) {
    throw new SecurityError(
      'SECURITY_BLOCKED_HUAWEI_PUSH_URL',
      `安全红线拦截：Huawei Push Kit 仅允许标准 443 端口，拒绝端口 ${effectivePort}`,
      { port: effectivePort },
    );
  }

  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new SecurityError('INVALID_HUAWEI_PUSH_URL', 'Huawei Push Kit URL 包含非法转义路径');
  }
  if (decodedPath.includes('..') || parsed.pathname.includes('..')) {
    throw new SecurityError(
      'SECURITY_BLOCKED_HUAWEI_PUSH_URL',
      '安全红线拦截：Huawei Push Kit URL 不允许路径穿越',
    );
  }

  if (options.requireV3MessagesSend) {
    if (!/^\/v3\/[A-Za-z0-9._-]+\/messages:send$/.test(parsed.pathname)) {
      throw new SecurityError(
        'INVALID_HUAWEI_PUSH_URL',
        `Huawei Push Kit v3 路径格式非法: ${parsed.pathname}`,
      );
    }
  }

  return {
    url: parsed,
    origin: HUAWEI_PUSH_ORIGIN,
    pathname: parsed.pathname,
  };
}

/**
 * Validates optional Webhook notifier URLs: enforces HTTPS and blocks loopback / `:3001`.
 * Per P1-08, exposes `origin` only (never path/query/fragment) for logging and receipts.
 *
 * @param {string} rawUrl
 * @returns {{ url: URL, origin: string, redactedUrl: string, hostname: string }}
 */
export function assertSafeWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new SecurityError('INVALID_WEBHOOK_URL', 'Webhook URL 不能为空');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SecurityError('INVALID_WEBHOOK_URL', '无效的 Webhook URL');
  }

  if (parsed.protocol.toLowerCase() !== 'https:') {
    throw new SecurityError(
      'SECURITY_BLOCKED_WEBHOOK_URL',
      `安全红线拦截：Webhook 仅允许 HTTPS 协议，拒绝 ${parsed.protocol}`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SecurityError(
      'SECURITY_BLOCKED_WEBHOOK_URL',
      '安全红线拦截：Webhook URL 不允许内嵌凭据',
    );
  }

  const hostname = normalizeHostname(parsed.hostname);
  const effectivePort = parsed.port ? Number(parsed.port) : 443;
  if (isLoopbackOrAnyHost(hostname) || effectivePort === BLOCKED_DESKTOP_PORT) {
    throw new SecurityError(
      'SECURITY_BLOCKED_WEBHOOK_URL',
      `安全红线拦截：Webhook 禁止指向回环地址或 3001 端口 (${parsed.hostname}:${effectivePort})`,
    );
  }

  return {
    url: parsed,
    origin: parsed.origin,
    // P1-08: never retain path/query/fragment for webhook logs or receipts.
    redactedUrl: parsed.origin,
    hostname,
  };
}

const SENSITIVE_QUERY_PARAM_RE =
  /^(access_token|token|key|secret|sign|signature|auth|authorization|password|passwd|code|api_key|apikey|webhook_secret|session_token)$/i;

const SENSITIVE_PATH_PREFIX_RE =
  /(\/(?:open-apis\/bot\/v2\/hook|hooks?|webhooks?)\/)(?!send(?:[/?#]|$))([^/?#]+)/gi;

/**
 * Redacts credentials, secret query parameters, and webhook hook IDs from a URL string.
 * @param {string} rawUrl
 * @returns {string}
 */
export function redactUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    const hasUserInfo = Boolean(parsed.username || parsed.password);
    parsed.username = '';
    parsed.password = '';

    const redactedPath = parsed.pathname.replace(
      SENSITIVE_PATH_PREFIX_RE,
      (_, prefix) => `${prefix}[REDACTED]`,
    );

    const searchParts = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k) || v.length >= 24) {
        searchParts.push(`${encodeURIComponent(k)}=[REDACTED]`);
      } else {
        searchParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }

    const hostPrefix = hasUserInfo ? '[REDACTED]@' : '';
    const querySuffix = searchParts.length > 0 ? `?${searchParts.join('&')}` : '';
    const hashSuffix = parsed.hash ? '#[REDACTED]' : '';
    return `${parsed.protocol}//${hostPrefix}${parsed.host}${redactedPath}${querySuffix}${hashSuffix}`;
  } catch {
    return text.replace(SENSITIVE_PATH_PREFIX_RE, '$1[REDACTED]');
  }
}

/**
 * Masks a Push Token so the full token is never logged.
 * @param {string} token
 * @returns {string}
 */
export function maskPushToken(token) {
  const text = String(token ?? '').trim();
  if (!text) return '[EMPTY]';
  if (text.length < 16) return `[REDACTED(len=${text.length})]`;
  return `${text.slice(0, 4)}***${text.slice(-4)}(len=${text.length})`;
}

/**
 * Masks an Orchestrator `aod_*` token or arbitrary secret without leaking raw content.
 * @param {string} value
 * @returns {string}
 */
export function maskSecret(value) {
  const text = String(value ?? '').trim();
  if (!text) return '[EMPTY]';
  if (text.startsWith('aod_')) return `aod_[REDACTED(len=${text.length})]`;
  return `[REDACTED(len=${text.length})]`;
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const ESCAPED_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\\n|[^\r\n"'])*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AOD_TOKEN_RE = /\baod_[A-Za-z0-9._-]{4,}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s"'<>)}\]]+/gi;
const JSON_PRIVATE_KEY_FIELD_RE = /("private_?key"\s*:\s*")([^"]+)(")/gi;
const PUSH_TOKEN_KV_RE =
  /(\b(?:pushToken|push_token|deviceToken|device_token)\s*[:=]\s*["']?)([A-Za-z0-9._:/+=-]{16,})(["']?)/gi;

/**
 * Redacts all sensitive patterns (aod_* tokens, private keys, JWTs, Bearer headers,
 * push tokens, webhook URL secret parameters, and any explicitly registered secrets) from text.
 *
 * P1-08: any registered secret URL (`https://...` / `http://...`) is replaced in full
 * with `[REDACTED_WEBHOOK_URL]`, preserving zero path, query, or fragment segments.
 *
 * @param {unknown} input
 * @param {Iterable<string>} [extraSecrets]
 * @returns {string}
 */
export function redactText(input, extraSecrets = []) {
  let text = typeof input === 'string' ? input : String(input ?? '');
  if (!text) return text;

  const secretList = [];
  for (const s of extraSecrets) {
    if (typeof s === 'string' && s.trim().length >= 6) {
      secretList.push(s.trim());
    }
  }
  secretList.sort((a, b) => b.length - a.length);
  for (const secret of secretList) {
    if (text.includes(secret)) {
      const replacement = secret.startsWith('aod_')
        ? 'aod_[REDACTED]'
        : /^https?:\/\//i.test(secret)
          ? REDACTED_WEBHOOK_URL_PLACEHOLDER
          : '[REDACTED]';
      text = text.split(secret).join(replacement);
    }
  }

  text = text.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(ESCAPED_PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(JSON_PRIVATE_KEY_FIELD_RE, '$1[REDACTED_PRIVATE_KEY]$3');
  text = text.replace(JWT_RE, '[REDACTED_JWT]');
  text = text.replace(AOD_TOKEN_RE, 'aod_[REDACTED]');
  text = text.replace(BEARER_RE, '$1[REDACTED]');
  text = text.replace(
    PUSH_TOKEN_KV_RE,
    (_, prefix, val, suffix) => `${prefix}${maskPushToken(val)}${suffix}`,
  );
  text = text.replace(URL_IN_TEXT_RE, (matchedUrl) => {
    if (
      SENSITIVE_PATH_PREFIX_RE.test(matchedUrl) ||
      /[?&](?:access_token|token|key|secret|sign|signature|auth|password|code|api_key|apikey)=/i.test(
        matchedUrl,
      ) ||
      /@/.test(matchedUrl)
    ) {
      SENSITIVE_PATH_PREFIX_RE.lastIndex = 0;
      return redactUrl(matchedUrl);
    }
    SENSITIVE_PATH_PREFIX_RE.lastIndex = 0;
    return matchedUrl;
  });

  return text;
}

const SECRET_KEY_RE =
  /^(private_?key|authorization|bearer|jwt|secret|sign_?secret|password|passwd|pairing_?code|api_?key|access_?token|device_?token)$/i;
const PUSH_TOKEN_KEY_RE = /^(push_?tokens?|retryable_?tokens?|tokens?|token)$/i;
const WEBHOOK_URL_KEY_RE = /^webhook_?url$/i;
const URL_KEY_RE = /^(url|endpoint)$/i;

/**
 * Checks whether a UTF-16 string is well-formed (contains no lone surrogate code units).
 * @param {string} value
 * @returns {boolean}
 */
export function isWellFormedUnicode(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a string contains ASCII control characters.
 * @param {string} value
 * @returns {boolean}
 */
export function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Rejects residual percent-encoded path separators, dots, or control characters (including multi-encoded forms).
 * Matches Wave 1 `web/src/features/pairing/pendingDeepLink.ts` rules.
 * @param {string} value
 * @returns {boolean}
 */
function hasForbiddenResidualEncoding(value) {
  let probe = value;
  for (let pass = 0; pass < MAX_RESIDUAL_DECODE_PASSES; pass += 1) {
    if (FORBIDDEN_RESIDUAL_ESCAPE_RE.test(probe)) {
      return true;
    }
    if (!PERCENT_ESCAPE_RE.test(probe)) {
      return false;
    }
    let nextProbe;
    try {
      nextProbe = decodeURIComponent(probe);
    } catch {
      return true;
    }
    if (nextProbe === probe) {
      return false;
    }
    if (
      !nextProbe ||
      !isWellFormedUnicode(nextProbe) ||
      hasControlChars(nextProbe) ||
      nextProbe === '.' ||
      nextProbe === '..' ||
      nextProbe.includes('/') ||
      nextProbe.includes('\\')
    ) {
      return true;
    }
    probe = nextProbe;
  }
  return FORBIDDEN_RESIDUAL_ESCAPE_RE.test(probe) || PERCENT_ESCAPE_RE.test(probe);
}

/**
 * Validates that a `hostId` is a safe, non-empty, well-formed identifier (P1-02).
 * Rejects non-strings, empty/whitespace, >128 chars, lone surrogates, control chars,
 * path separators, dot segments, and residual percent-encoded separators.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHostId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_HOST_ID_LENGTH) return false;
  if (!isWellFormedUnicode(trimmed) || hasControlChars(trimmed)) return false;
  if (/\s/.test(trimmed)) return false;
  if (trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  if (hasForbiddenResidualEncoding(trimmed)) return false;
  return true;
}

/**
 * Strictly validates and returns trimmed `hostId`, throwing `SecurityError('INVALID_HOST_ID')`
 * instead of silently coercing invalid or overlong host IDs to empty string (P1-02).
 *
 * @param {unknown} value
 * @param {string} [context]
 * @returns {string}
 */
export function assertValidHostId(value, context = 'hostId') {
  if (!isValidHostId(value)) {
    throw new SecurityError(
      'INVALID_HOST_ID',
      `${context} 非法或超长（要求 1-${MAX_HOST_ID_LENGTH} 个不含空白、控制符、路径分隔符及非法转义的合法 Unicode 字符）`,
      { context },
    );
  }
  return /** @type {string} */ (value).trim();
}

/**
 * Computes a deterministic opaque hash for a Push Token so durable retry target subsets
 * can be persisted to disk without storing raw device Push Tokens (N03).
 *
 * @param {string} token
 * @returns {string}
 */
export function hashPushToken(token) {
  return crypto
    .createHash('sha256')
    .update(String(token ?? '').trim(), 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * Creates a child AbortController linked to both an optional parent `AbortSignal`
 * (e.g. engine lifecycle stop signal) and an independent request timeout (P2-06).
 *
 * @param {number} timeoutMs
 * @param {AbortSignal | null | undefined} [parentSignal]
 * @returns {{
 *   controller: AbortController,
 *   signal: AbortSignal,
 *   cleanup: () => void,
 *   isTimedOut: () => boolean,
 *   isParentAborted: () => boolean,
 * }}
 */
export function createLinkedTimeoutSignal(timeoutMs, parentSignal = null) {
  const controller = new AbortController();
  let timedOut = false;
  let parentAborted = false;

  const onParentAbort = () => {
    parentAborted = true;
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason || new Error('Aborted by parent signal'));
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  if (typeof timeoutMs === 'number' && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
  }

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };

  return {
    controller,
    signal: controller.signal,
    cleanup,
    isTimedOut: () => timedOut,
    isParentAborted: () => parentAborted,
  };
}

/**
 * Recursively redacts structured log metadata objects without mutating the original value.
 * @param {unknown} value
 * @param {Iterable<string>} [extraSecrets]
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
export function redactObject(value, extraSecrets = [], seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, extraSecrets);
  if (typeof value !== 'object') return value;

  if (value instanceof Error) {
    return {
      name: value.name,
      code: /** @type {{ code?: unknown }} */ (value).code,
      message: redactText(value.message, extraSecrets),
    };
  }

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, extraSecrets, seen));
  }

  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = typeof v === 'string' && v.startsWith('aod_') ? 'aod_[REDACTED]' : '[REDACTED]';
      continue;
    }
    if (PUSH_TOKEN_KEY_RE.test(k)) {
      if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === 'string'
            ? item.startsWith('aod_')
              ? 'aod_[REDACTED]'
              : maskPushToken(item)
            : '[REDACTED]',
        );
      } else if (typeof v === 'string') {
        out[k] = v.startsWith('aod_') ? 'aod_[REDACTED]' : maskPushToken(v);
      } else {
        out[k] = '[REDACTED]';
      }
      continue;
    }
    if (WEBHOOK_URL_KEY_RE.test(k) && typeof v === 'string') {
      const redactedSecret = redactText(v, extraSecrets);
      if (redactedSecret === REDACTED_WEBHOOK_URL_PLACEHOLDER) {
        out[k] = REDACTED_WEBHOOK_URL_PLACEHOLDER;
      } else {
        out[k] = extractSafeUrlOrigin(v) || REDACTED_WEBHOOK_URL_PLACEHOLDER;
      }
      continue;
    }
    if (URL_KEY_RE.test(k) && typeof v === 'string') {
      const redactedSecret = redactText(v, extraSecrets);
      if (redactedSecret.includes(REDACTED_WEBHOOK_URL_PLACEHOLDER)) {
        out[k] = redactedSecret;
      } else {
        out[k] = redactUrl(v);
      }
      continue;
    }
    out[k] = redactObject(v, extraSecrets, seen);
  }
  return out;
}

/**
 * Creates a safe structured logger that automatically redacts all sensitive secrets
 * from both log messages and metadata payloads.
 *
 * @param {{
 *   writer?: (line: string, level: string) => void,
 *   knownSecrets?: Iterable<string>,
 *   nowFn?: () => number,
 * }} [options]
 */
export function createSafeLogger(options = {}) {
  const secretSet = new Set();
  if (options.knownSecrets) {
    for (const s of options.knownSecrets) {
      if (typeof s === 'string' && s.trim().length >= 6) {
        secretSet.add(s.trim());
      }
    }
  }
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const writer =
    typeof options.writer === 'function'
      ? options.writer
      : (line, level) => {
          if (level === 'error') {
            console.error(line);
          } else if (level === 'warn') {
            console.warn(line);
          } else {
            console.log(line);
          }
        };

  /**
   * @param {'info'|'warn'|'error'|'debug'} level
   * @param {string} message
   * @param {Record<string, unknown>} [meta]
   */
  const emit = (level, message, meta) => {
    const ts = new Date(nowFn()).toISOString();
    const safeMsg = redactText(message, secretSet);
    let line = `[${ts}] [${level.toUpperCase()}] ${safeMsg}`;
    if (meta !== undefined) {
      const safeMeta = redactObject(meta, secretSet);
      line += ` ${redactText(JSON.stringify(safeMeta), secretSet)}`;
    }
    writer(line, level);
  };

  return {
    addSecret(secret) {
      if (typeof secret === 'string' && secret.trim().length >= 6) {
        secretSet.add(secret.trim());
      }
    },
    getSecretCount() {
      return secretSet.size;
    },
    info(message, meta) {
      emit('info', message, meta);
    },
    warn(message, meta) {
      emit('warn', message, meta);
    },
    error(message, meta) {
      emit('error', message, meta);
    },
    debug(message, meta) {
      emit('debug', message, meta);
    },
  };
}
