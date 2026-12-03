import { SecurityBlockedError } from './errors';

export const BLOCKED_DESKTOP_PORT = 3001;

export type ConnectionSecurityLevel = 'https-tls' | 'lan-http' | 'blocked';

export interface SafeBaseUrlInfo {
  origin: string;
  baseUrl: string;
  protocol: 'http:' | 'https:' | 'ws:' | 'wss:';
  hostname: string;
  port: number;
  basePath: string;
  secure: boolean;
  securityLevel: 'https-tls' | 'lan-http';
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

/**
 * Parses an IPv4 address using the WHATWG URL rules (1-4 dot-separated parts,
 * where the last part absorbs the remaining bytes). This also catches shorthand
 * forms such as `127.1` and decimal `2130706433` that some URL parsers leave
 * untouched in non-browser runtimes.
 */
export function parseIpv4Octets(host: string): number[] | null {
  const parts = normalizeHostname(host).split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  const nums: number[] = [];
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

/**
 * Parses an IPv6 literal into eight 16-bit groups, including embedded IPv4
 * tails such as `::ffff:127.0.0.1` and zone identifiers.
 */
export function parseIpv6Hextets(host: string): number[] | null {
  let text = normalizeHostname(host);
  if (!text.includes(':')) return null;
  const zoneIndex = text.indexOf('%');
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);

  // Fold an embedded dotted IPv4 tail into two hexadecimal groups.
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

  const groups: string[] = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return hextets;
}

function isIpv4LoopbackOrAny(octets: number[]): boolean {
  if (octets[0] === 127) return true;
  return octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0;
}

function isIpv6LoopbackOrAny(hextets: number[]): boolean {
  if (hextets.every((value) => value === 0)) return true;
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return true;

  const toIpv4 = (): number[] => [
    hextets[6] >> 8,
    hextets[6] & 0xff,
    hextets[7] >> 8,
    hextets[7] & 0xff,
  ];

  // IPv4-mapped: ::ffff:a.b.c.d
  if (hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  // IPv4-compatible (deprecated but still routable on some stacks): ::a.b.c.d
  if (hextets.slice(0, 6).every((value) => value === 0)) {
    return isIpv4LoopbackOrAny(toIpv4());
  }
  return false;
}

/**
 * Strict canonical IPv4 dotted-quad parser (no trailing dot, no shorthand, no
 * leading zeros). Used for allowlist checks (`isIpLiteral`,
 * `isTrustedPlaintextHostname`) so non-IP domain names like `10.0.0.1..` that
 * WHATWG URL preserves as domains are never misclassified as IP literals.
 */
function parseStrictCanonicalIpv4(host: string): number[] | null {
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes('[') || trimmed.includes(']')) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/**
 * Strict IPv6 literal parser (strips brackets only; never strips trailing dots).
 */
function parseStrictIpv6Hextets(host: string): number[] | null {
  let text = host.trim().toLowerCase();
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

  const groups: string[] = [...left];
  while (groups.length + right.length < 8) groups.push('0');
  groups.push(...right);
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return hextets;
}

/** True when the host is a strict literal IPv4 or IPv6 address (not a domain name). */
export function isIpLiteral(hostname: string): boolean {
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  if (parseStrictCanonicalIpv4(trimmed)) return true;
  return parseStrictIpv6Hextets(trimmed) !== null;
}

/**
 * Returns true if the hostname points to loopback or local wildcard bindings.
 *
 * Covers dotted IPv4, shorthand/decimal IPv4, `localhost` (including trailing
 * dots), `*.localhost`, every IPv6 loopback spelling, and all IPv4-mapped/
 * compatible IPv6 forms such as `::ffff:7f00:1`, `::ffff:127.0.0.1`,
 * `0:0:0:0:0:ffff:7f00:1`, and the mapped wildcard `::ffff:0.0.0.0`.
 */
export function isLoopbackOrAnyHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const v4 = parseIpv4Octets(host);
  if (v4) return isIpv4LoopbackOrAny(v4);

  const v6 = parseIpv6Hextets(host);
  if (v6) return isIpv6LoopbackOrAny(v6);

  return false;
}

export function isBlockedPrimaryListener(hostname: string, port: number): boolean {
  return port === BLOCKED_DESKTOP_PORT && isLoopbackOrAnyHostname(hostname);
}

function isTrustedPlaintextIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  // Loopback 127.0.0.0/8 (port 3001 is blocked earlier by isBlockedPrimaryListener)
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

function isTrustedPlaintextIpv6(hextets: number[]): boolean {
  // Unspecified :: is never a valid trusted plaintext destination
  if (hextets.every((value) => value === 0)) return false;
  // Loopback ::1 (port 3001 is blocked earlier)
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return true;
  // Unique Local Addresses fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  // IPv4-mapped IPv6 ::ffff:a.b.c.d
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
 * P1-06: plaintext HTTP/WS endpoints carrying pairing codes or device Bearer tokens
 * are restricted to trusted local/private addresses:
 * - RFC1918 LAN private IPv4 (10/8, 172.16/12, 192.168/16)
 * - Tailscale / CGNAT IPv4 (100.64.0.0/10)
 * - Link-local IPv4 (169.254.0.0/16) and IPv6 (fe80::/10)
 * - IPv6 ULA (fc00::/7)
 * - Loopback (localhost, *.localhost, 127.0.0.0/8, ::1) on non-3001 ports
 * Public IPs and arbitrary hostnames/domains require HTTPS/WSS.
 */
export function isTrustedPlaintextHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw) return false;

  const v4 = parseStrictCanonicalIpv4(raw);
  if (v4) return isTrustedPlaintextIpv4(v4);

  const v6 = parseStrictIpv6Hextets(raw);
  if (v6) return isTrustedPlaintextIpv6(v6);

  // Allow at most a single trailing root dot on `localhost` / `*.localhost`.
  const dnsHost = raw.endsWith('.') && !raw.endsWith('..') ? raw.slice(0, -1) : raw;
  if (dnsHost === 'localhost' || dnsHost.endsWith('.localhost')) return true;

  return false;
}

/**
 * Validates and normalizes an AO target URL.
 * Hard security red-line:
 * 1. Throws SecurityBlockedError for 127.0.0.1:3001, localhost:3001, [::1]:3001,
 *    127.x.x.x:3001, 0.0.0.0:3001, [::]:3001, and every IPv4-mapped IPv6 alias.
 * 2. P1-06: requires HTTPS/WSS for public IPs and non-localhost domains so pairing
 *    secrets and device Bearer tokens are never sent in plaintext over public networks.
 */
export function assertSafeBaseUrl(
  rawUrl: string,
  options?: { allowWs?: boolean; allowPublicHttp?: boolean },
): SafeBaseUrlInfo {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的服务端地址："${rawUrl}"（示例：http://192.168.1.10:3011 或 https://ao.example.com）`);
  }

  const allowed = options?.allowWs
    ? ['http:', 'https:', 'ws:', 'wss:']
    : ['http:', 'https:'];

  if (!allowed.includes(parsed.protocol)) {
    throw new Error(`不支持的协议 "${parsed.protocol}"，仅允许 ${allowed.join(' / ')}`);
  }

  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效端口号：${parsed.port}`);
  }

  if (isBlockedPrimaryListener(parsed.hostname, port)) {
    throw new SecurityBlockedError(
      `安全红线拦截：禁止访问无鉴权桌面主监听 ${parsed.hostname}:${port}。请使用带鉴权的移动监听（如局域网 http://<LAN-IP>:3011 或自定义 HTTPS 外网域名）。`,
      `${parsed.hostname}:${port}`,
    );
  }

  if (!secure && !options?.allowPublicHttp && !isTrustedPlaintextHostname(parsed.hostname)) {
    throw new SecurityBlockedError(
      `安全策略拦截：公网 IP 或域名（${parsed.hostname}）默认必须使用 HTTPS/WSS，禁止通过明文 HTTP/WS 传输配对码或设备令牌。请改用 https://，或使用受信任的局域网私有 IP / Tailscale (100.64.0.0/10) / 本机非 3001 地址。`,
      `${parsed.hostname}:${port}`,
      'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
    );
  }

  const basePath = parsed.pathname.replace(/\/+$/, '');
  return {
    origin: parsed.origin,
    baseUrl: `${parsed.origin}${basePath}`,
    protocol: parsed.protocol as SafeBaseUrlInfo['protocol'],
    hostname: parsed.hostname,
    port,
    basePath,
    secure,
    securityLevel: secure ? 'https-tls' : 'lan-http',
  };
}

/**
 * Non-throwing helper for UI badges & form validation.
 */
export function inspectConnectionSecurity(rawUrl: string): {
  valid: boolean;
  level: ConnectionSecurityLevel | 'invalid';
  reason?: string;
  normalized?: SafeBaseUrlInfo;
} {
  try {
    const info = assertSafeBaseUrl(rawUrl);
    return {
      valid: true,
      level: info.securityLevel,
      normalized: info,
    };
  } catch (err) {
    if (err instanceof SecurityBlockedError) {
      return {
        valid: false,
        level: 'blocked',
        reason: err.message,
      };
    }
    return {
      valid: false,
      level: 'invalid',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * For transports that cannot pin the actual DNS answer (browser direct mode,
 * system browser hand-off) a :3001 domain cannot be verified, so it is refused.
 */
export function assertDnsIndependentTarget(
  rawUrl: string,
  options?: { allowWs?: boolean; allowPublicHttp?: boolean },
): SafeBaseUrlInfo {
  const info = assertSafeBaseUrl(rawUrl, options);
  if (info.port === BLOCKED_DESKTOP_PORT && !isIpLiteral(info.hostname)) {
    throw new SecurityBlockedError(
      `安全红线拦截：无法验证 ${info.hostname}:${info.port} 的实际解析地址，拒绝将对端凭据发往该 3001 目标。`,
      `${info.hostname}:${info.port}`,
    );
  }
  return info;
}

/**
 * Validates an external (system-browser) link with the same :3001 red-line as
 * in-app transports. Only http(s) and mailto are allowed.
 */
export function assertSafeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('外链地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的外链地址："${rawUrl}"`);
  }
  if (parsed.protocol === 'mailto:') {
    return trimmed;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`拒绝打开不受支持的外部协议 "${parsed.protocol}"`);
  }
  // External browser links do not transmit AO Bearer credentials, so public HTTP
  // pages remain openable while :3001 loopback/unverifiable domains stay blocked.
  assertDnsIndependentTarget(trimmed, { allowPublicHttp: true });
  return parsed.toString();
}

function redactPath(pathname: string): string {
  if (!pathname || pathname === '/') return pathname || '';
  let redactNext = false;
  return pathname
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
      // Long opaque path segments are pairing codes / signed URLs.
      if (/^[A-Za-z0-9_~.+-]{40,}$/.test(segment)) return '[redacted]';
      return segment;
    })
    .join('/');
}

/**
 * Public-log-safe URL rendering: keeps scheme/host/path shape and drops
 * userinfo, query and fragment. Opaque path segments are replaced.
 */
export function redactUrlForLog(rawUrl: string): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!parsed.protocol) return '[redacted-url]';
    if (!parsed.host) {
      return `${parsed.protocol}[redacted]`;
    }
    let out = `${parsed.protocol}//${parsed.host}${redactPath(parsed.pathname)}`;
    if (parsed.search) out += '?[redacted]';
    if (parsed.hash) out += '#[redacted]';
    return out;
  } catch {
    const noFragment = raw.split('#')[0].split('?')[0];
    return noFragment.replace(/\/\/[^/@]*@/, '//[redacted]@').slice(0, 200);
  }
}

export function isQuickTunnelHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  return h === 'trycloudflare.com' || h.endsWith('.trycloudflare.com');
}
