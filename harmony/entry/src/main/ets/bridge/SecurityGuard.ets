import { url } from '@kit.ArkTS';

export const BLOCKED_DESKTOP_PORT: number = 3001;
export const SECURITY_BLOCKED_ERROR_CODE: string = 'SECURITY_BLOCKED_PRIMARY_LISTENER';
export const SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP_CODE: string = 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP';
export const TRUSTED_RAWFILE_WEB_PREFIX: string = 'resource://rawfile/web/';

/**
 * Stable virtual origin used to serve the bundled web application from rawfile.
 * ArkWeb's `resource://rawfile` scheme has an opaque `null` origin and Chromium
 * blocks ES module / crossorigin stylesheet loads from it (CORS). Serving the
 * identical bytes through an intercepted https origin keeps the privileged
 * bridge bound to a single, non-network, same-origin URL.
 */
export const TRUSTED_APP_WEB_ORIGIN: string = 'https://app.ao-harmony.local';
export const TRUSTED_APP_WEB_URL: string = `${TRUSTED_APP_WEB_ORIGIN}/index.html`;

export interface SafeTargetUrlInfo {
  normalizedUrl: string;
  origin: string;
  protocol: string;
  hostname: string;
  port: number;
  pathname: string;
  secure: boolean;
}

export class BridgeSecurityError extends Error {
  readonly code: string;
  readonly status: number;
  readonly blockedTarget: string;

  constructor(message: string, blockedTarget: string, code: string = SECURITY_BLOCKED_ERROR_CODE, status: number = 403) {
    super(message);
    this.name = 'BridgeSecurityError';
    this.code = code;
    this.status = status;
    this.blockedTarget = blockedTarget;
  }
}

export class SecurityGuard {
  private static readonly HOP_BY_HOP_HEADERS: Set<string> = new Set<string>([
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
    'x-ao-target-base',
    'x-ao-target-origin'
  ]);

  static normalizeHostname(hostname: string): string {
    let h: string = hostname.trim().toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) {
      h = h.substring(1, h.length - 1);
    }
    while (h.endsWith('.')) {
      h = h.substring(0, h.length - 1);
    }
    return h;
  }

  /**
   * Parses an IPv4 address using WHATWG URL rules (1-4 parts, last part absorbs
   * the remaining bytes). Also catches `127.1` / decimal `2130706433`.
   */
  static parseIpv4Octets(hostname: string): number[] | null {
    const parts: string[] = SecurityGuard.normalizeHostname(hostname).split('.');
    if (parts.length === 0 || parts.length > 4) {
      return null;
    }
    const nums: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part: string = parts[i];
      if (part.length === 0 || !/^\d+$/.test(part)) {
        return null;
      }
      const value: number = Number(part);
      if (!Number.isFinite(value) || value < 0) {
        return null;
      }
      nums.push(value);
    }
    if (parts.length === 4) {
      for (let i = 0; i < nums.length; i++) {
        if (nums[i] > 255) {
          return null;
        }
      }
      return nums;
    }
    for (let i = 0; i < nums.length - 1; i++) {
      if (nums[i] > 255) {
        return null;
      }
    }
    const remainingBytes: number = 5 - nums.length;
    if (nums[nums.length - 1] > Math.pow(2, 8 * remainingBytes) - 1) {
      return null;
    }
    let packed: number = nums[nums.length - 1];
    for (let i = 0; i < nums.length - 1; i++) {
      packed += nums[i] * Math.pow(256, 3 - i);
    }
    if (packed > 0xffffffff) {
      return null;
    }
    return [
      Math.floor(packed / 0x1000000) % 256,
      Math.floor(packed / 0x10000) % 256,
      Math.floor(packed / 0x100) % 256,
      packed % 256
    ];
  }

  /** Parses an IPv6 literal into eight 16-bit groups, including IPv4 tails. */
  static parseIpv6Hextets(hostname: string): number[] | null {
    let text: string = SecurityGuard.normalizeHostname(hostname);
    if (text.indexOf(':') < 0) {
      return null;
    }
    const zoneIndex: number = text.indexOf('%');
    if (zoneIndex >= 0) {
      text = text.substring(0, zoneIndex);
    }

    const lastColon: number = text.lastIndexOf(':');
    if (lastColon >= 0) {
      const tail: string = text.substring(lastColon + 1);
      if (tail.indexOf('.') >= 0) {
        const v4: number[] | null = SecurityGuard.parseIpv4Octets(tail);
        if (v4 === null) {
          return null;
        }
        const hi: number = (v4[0] * 256 + v4[1]);
        const lo: number = (v4[2] * 256 + v4[3]);
        text = `${text.substring(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
      }
    }

    const halves: string[] = text.split('::');
    if (halves.length > 2) {
      return null;
    }
    const left: string[] = halves[0].length > 0 ? halves[0].split(':') : [];
    const right: string[] = halves.length === 2 && halves[1].length > 0 ? halves[1].split(':') : [];
    if (halves.length === 1 && left.length !== 8) {
      return null;
    }
    if (left.length + right.length > 8) {
      return null;
    }
    if (halves.length === 2 && left.length + right.length === 8) {
      return null;
    }

    const groups: string[] = [];
    for (let i = 0; i < left.length; i++) {
      groups.push(left[i]);
    }
    while (groups.length + right.length < 8) {
      groups.push('0');
    }
    for (let i = 0; i < right.length; i++) {
      groups.push(right[i]);
    }
    if (groups.length !== 8) {
      return null;
    }

    const hextets: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      if (!/^[0-9a-f]{1,4}$/.test(groups[i])) {
        return null;
      }
      hextets.push(parseInt(groups[i], 16));
    }
    return hextets;
  }

  /**
   * Strict canonical IPv4 dotted-quad parser (no trailing dot, no shorthand, no
   * leading zeros). Used for allowlist checks (`isIpLiteral`,
   * `isTrustedPlaintextHostname`) so non-IP domain names like `10.0.0.1..` that
   * URL parsers preserve as domains are never misclassified as IP literals.
   */
  static parseStrictCanonicalIpv4(hostname: string): number[] | null {
    const trimmed: string = hostname.trim();
    if (trimmed.length === 0 || trimmed.includes('[') || trimmed.includes(']')) {
      return null;
    }
    const parts: string[] = trimmed.split('.');
    if (parts.length !== 4) {
      return null;
    }
    const octets: number[] = [];
    for (let i = 0; i < 4; i++) {
      const part: string = parts[i];
      if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
        return null;
      }
      const value: number = Number(part);
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        return null;
      }
      octets.push(value);
    }
    return octets;
  }

  /** Strict IPv6 literal parser (strips brackets only; never strips trailing dots). */
  static parseStrictIpv6Hextets(hostname: string): number[] | null {
    let text: string = hostname.trim().toLowerCase();
    if (text.startsWith('[') && text.endsWith(']')) {
      text = text.substring(1, text.length - 1);
    }
    if (text.indexOf(':') < 0 || text.endsWith('.')) {
      return null;
    }
    const zoneIndex: number = text.indexOf('%');
    if (zoneIndex >= 0) {
      text = text.substring(0, zoneIndex);
    }

    const lastColon: number = text.lastIndexOf(':');
    if (lastColon >= 0) {
      const tail: string = text.substring(lastColon + 1);
      if (tail.indexOf('.') >= 0) {
        const v4: number[] | null = SecurityGuard.parseStrictCanonicalIpv4(tail);
        if (v4 === null) {
          return null;
        }
        const hi: number = (v4[0] * 256 + v4[1]);
        const lo: number = (v4[2] * 256 + v4[3]);
        text = `${text.substring(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
      }
    }

    const halves: string[] = text.split('::');
    if (halves.length > 2) {
      return null;
    }
    const left: string[] = halves[0].length > 0 ? halves[0].split(':') : [];
    const right: string[] = halves.length === 2 && halves[1].length > 0 ? halves[1].split(':') : [];
    if (halves.length === 1 && left.length !== 8) {
      return null;
    }
    if (left.length + right.length > 8) {
      return null;
    }
    if (halves.length === 2 && left.length + right.length === 8) {
      return null;
    }

    const groups: string[] = [];
    for (let i = 0; i < left.length; i++) {
      groups.push(left[i]);
    }
    while (groups.length + right.length < 8) {
      groups.push('0');
    }
    for (let i = 0; i < right.length; i++) {
      groups.push(right[i]);
    }
    if (groups.length !== 8) {
      return null;
    }

    const hextets: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      if (!/^[0-9a-f]{1,4}$/.test(groups[i])) {
        return null;
      }
      hextets.push(parseInt(groups[i], 16));
    }
    return hextets;
  }

  static isIpLiteral(hostname: string): boolean {
    const trimmed: string = hostname.trim();
    if (trimmed.length === 0) {
      return false;
    }
    if (SecurityGuard.parseStrictCanonicalIpv4(trimmed) !== null) {
      return true;
    }
    return SecurityGuard.parseStrictIpv6Hextets(trimmed) !== null;
  }

  private static isTrustedPlaintextIpv4(octets: number[]): boolean {
    const a: number = octets[0];
    const b: number = octets[1];
    if (a === 127) {
      return true;
    }
    if (a === 10) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    return false;
  }

  private static isTrustedPlaintextIpv6(hextets: number[]): boolean {
    let allZero: boolean = true;
    for (let i = 0; i < hextets.length; i++) {
      if (hextets[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      return false;
    }
    let firstSevenZero: boolean = true;
    for (let i = 0; i < 7; i++) {
      if (hextets[i] !== 0) {
        firstSevenZero = false;
        break;
      }
    }
    if (firstSevenZero && hextets[7] === 1) {
      return true;
    }
    if ((hextets[0] & 0xfe00) === 0xfc00) {
      return true;
    }
    if ((hextets[0] & 0xffc0) === 0xfe80) {
      return true;
    }
    let firstFiveZero: boolean = true;
    for (let i = 0; i < 5; i++) {
      if (hextets[i] !== 0) {
        firstFiveZero = false;
        break;
      }
    }
    if (firstFiveZero && hextets[5] === 0xffff) {
      const v4: number[] = [
        Math.floor(hextets[6] / 256),
        hextets[6] % 256,
        Math.floor(hextets[7] / 256),
        hextets[7] % 256
      ];
      return SecurityGuard.isTrustedPlaintextIpv4(v4);
    }
    return false;
  }

  /**
   * P1-06: mirrors `web/src/api/security.ts` `isTrustedPlaintextHostname`:
   * plaintext HTTP/WS carrying pairing codes or device Bearer tokens is
   * restricted to RFC1918 LAN, Tailscale/CGNAT (100.64.0.0/10), link-local
   * (169.254/16, fe80::/10), IPv6 ULA (fc00::/7), and non-3001 loopback.
   */
  static isTrustedPlaintextHostname(hostname: string): boolean {
    const raw: string = hostname.trim().toLowerCase();
    if (raw.length === 0) {
      return false;
    }
    const v4: number[] | null = SecurityGuard.parseStrictCanonicalIpv4(raw);
    if (v4 !== null) {
      return SecurityGuard.isTrustedPlaintextIpv4(v4);
    }
    const v6: number[] | null = SecurityGuard.parseStrictIpv6Hextets(raw);
    if (v6 !== null) {
      return SecurityGuard.isTrustedPlaintextIpv6(v6);
    }
    const dnsHost: string = raw.endsWith('.') && !raw.endsWith('..')
      ? raw.substring(0, raw.length - 1)
      : raw;
    if (dnsHost === 'localhost' || dnsHost.endsWith('.localhost')) {
      return true;
    }
    return false;
  }

  private static isIpv4LoopbackOrAny(octets: number[]): boolean {
    if (octets[0] === 127) {
      return true;
    }
    return octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0;
  }

  private static isIpv6LoopbackOrAny(hextets: number[]): boolean {
    let allZero: boolean = true;
    for (let i = 0; i < hextets.length; i++) {
      if (hextets[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      return true;
    }
    let firstSevenZero: boolean = true;
    for (let i = 0; i < 7; i++) {
      if (hextets[i] !== 0) {
        firstSevenZero = false;
        break;
      }
    }
    if (firstSevenZero && hextets[7] === 1) {
      return true;
    }

    let firstFiveZero: boolean = true;
    for (let i = 0; i < 5; i++) {
      if (hextets[i] !== 0) {
        firstFiveZero = false;
        break;
      }
    }
    const v4: number[] = [
      Math.floor(hextets[6] / 256),
      hextets[6] % 256,
      Math.floor(hextets[7] / 256),
      hextets[7] % 256
    ];
    if (firstFiveZero && hextets[5] === 0xffff) {
      return SecurityGuard.isIpv4LoopbackOrAny(v4);
    }
    let firstSixZero: boolean = firstFiveZero && hextets[5] === 0;
    if (firstSixZero) {
      return SecurityGuard.isIpv4LoopbackOrAny(v4);
    }
    return false;
  }

  /**
   * Matches loopback and wildcard local hostnames identical to web/src/api/security.ts
   * and web/server/aoProxyCore.mjs: localhost, *.localhost, 127.x.x.x, ::1,
   * 0:0:0:0:0:0:0:1, 0.0.0.0, ::, and every IPv4-mapped/compatible IPv6 form
   * such as ::ffff:7f00:1, ::ffff:127.0.0.1 and ::ffff:0.0.0.0.
   */
  static isLoopbackOrAnyHostname(hostname: string): boolean {
    const h: string = SecurityGuard.normalizeHostname(hostname);
    if (h.length === 0) {
      return false;
    }
    if (h === 'localhost' || h.endsWith('.localhost')) {
      return true;
    }
    const v4: number[] | null = SecurityGuard.parseIpv4Octets(h);
    if (v4 !== null) {
      return SecurityGuard.isIpv4LoopbackOrAny(v4);
    }
    const v6: number[] | null = SecurityGuard.parseIpv6Hextets(h);
    if (v6 !== null) {
      return SecurityGuard.isIpv6LoopbackOrAny(v6);
    }
    return false;
  }

  static isBlockedPrimaryListener(hostname: string, port: number): boolean {
    return port === BLOCKED_DESKTOP_PORT && SecurityGuard.isLoopbackOrAnyHostname(hostname);
  }

  /**
   * Hard red-line URL validation for native HTTP, SSE, and WebSocket transport.
   * 1. Forbids accessing unauthenticated desktop primary listener on port 3001
   *    (and rejects unverifiable :3001 domain names fail-closed).
   * 2. P1-06: forbids plaintext HTTP/WS to public IPs or non-localhost domains
   *    so pairing secrets and device Bearer tokens are never sent in cleartext.
   */
  static assertSafeTargetUrl(
    rawUrl: string,
    allowWs: boolean,
    allowPublicHttp: boolean = false
  ): SafeTargetUrlInfo {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      throw new BridgeSecurityError('目标地址不能为空', '', 'INVALID_TARGET_URL', 400);
    }

    let parsed: url.URL;
    try {
      parsed = url.URL.parseURL(trimmed);
    } catch {
      throw new BridgeSecurityError(`无效的服务端地址："${rawUrl}"`, rawUrl, 'INVALID_TARGET_URL', 400);
    }

    const protocol: string = parsed.protocol.toLowerCase();
    const isHttp: boolean = protocol === 'http:' || protocol === 'https:';
    const isWs: boolean = protocol === 'ws:' || protocol === 'wss:';
    if (!isHttp && !(allowWs && isWs)) {
      throw new BridgeSecurityError(
        `不支持的协议 "${protocol}"`,
        rawUrl,
        'INVALID_TARGET_PROTOCOL',
        400
      );
    }

    const secure: boolean = protocol === 'https:' || protocol === 'wss:';
    const portStr: string = parsed.port;
    const port: number = portStr.length > 0 ? Number(portStr) : (secure ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BridgeSecurityError(`无效端口号：${portStr}`, rawUrl, 'INVALID_TARGET_URL', 400);
    }

    const rawHostname: string = parsed.hostname;
    const hostname: string = SecurityGuard.normalizeHostname(rawHostname);
    if (SecurityGuard.isBlockedPrimaryListener(rawHostname, port)) {
      const target: string = `${rawHostname}:${port}`;
      throw new BridgeSecurityError(
        `安全红线拦截：Harmony 原生层禁止访问无鉴权桌面主监听 ${target}，请改用带鉴权的移动监听（如局域网 :3011 或自定义 HTTPS 域名）。`,
        target,
        SECURITY_BLOCKED_ERROR_CODE,
        403
      );
    }
    if (port === BLOCKED_DESKTOP_PORT && !SecurityGuard.isIpLiteral(rawHostname)) {
      const target: string = `${rawHostname}:${port}`;
      throw new BridgeSecurityError(
        `安全红线拦截：原生传输无法验证 ${target} 的实际 DNS 解析地址，拒绝向 3001 域名发送对端凭据。`,
        target,
        SECURITY_BLOCKED_ERROR_CODE,
        403
      );
    }
    if (!secure && !allowPublicHttp && !SecurityGuard.isTrustedPlaintextHostname(rawHostname)) {
      const target: string = `${rawHostname}:${port}`;
      throw new BridgeSecurityError(
        `安全策略拦截：公网 IP 或域名（${rawHostname}）必须使用 HTTPS/WSS，原生传输禁止通过明文 HTTP/WS 发送凭据。`,
        target,
        SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP_CODE,
        403
      );
    }

    return {
      normalizedUrl: parsed.toString(),
      origin: parsed.origin,
      protocol,
      hostname,
      port,
      pathname: parsed.pathname,
      secure
    };
  }

  /**
   * Validates a redirect Location before it is exposed to the caller. Native
   * transports run with maxRedirects=0, so every hop must be checked here.
   */
  static assertSafeRedirectLocation(location: string, baseUrl: string): void {
    const trimmed: string = location.trim();
    if (trimmed.length === 0) {
      return;
    }
    let resolved: url.URL;
    let base: url.URL;
    try {
      base = url.URL.parseURL(baseUrl);
      resolved = url.URL.parseURL(trimmed, base);
    } catch {
      throw new BridgeSecurityError(
        `服务端返回了无效的重定向地址`,
        trimmed,
        'SECURITY_BLOCKED_REDIRECT',
        403
      );
    }
    if (resolved.origin !== base.origin) {
      throw new BridgeSecurityError(
        `安全红线拦截：服务端重定向到其他 origin（${resolved.origin}），已阻止凭据跨源发送。`,
        resolved.origin,
        'SECURITY_BLOCKED_REDIRECT',
        403
      );
    }
    SecurityGuard.assertSafeTargetUrl(resolved.toString(), false);
  }

  /**
   * True when a network URL is a forbidden :3001 target (loopback literal or an
   * unverifiable :3001 domain). Used by the ArkWeb request interceptor so a
   * sandboxed preview cannot make a browser-side connection that bypasses the
   * native HTTP/WS bridges.
   */
  static isBlockedNetworkUrl(rawUrl: string): boolean {
    try {
      SecurityGuard.assertSafeTargetUrl(rawUrl, false, true);
      return false;
    } catch (err) {
      return err instanceof BridgeSecurityError;
    }
  }

  /**
   * Validates external browser links opened via system.openExternalUrl.
   * External browser navigation does not carry AO Bearer credentials, so public
   * HTTP pages remain openable while :3001 loopback/unverifiable domains stay blocked.
   */
  static assertSafeExternalUrl(rawUrl: string): string {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      throw new BridgeSecurityError('外部链接不能为空', '', 'INVALID_EXTERNAL_URL', 400);
    }
    let parsed: url.URL;
    try {
      parsed = url.URL.parseURL(trimmed);
    } catch {
      throw new BridgeSecurityError(`无效的外部链接："${rawUrl}"`, rawUrl, 'INVALID_EXTERNAL_URL', 400);
    }
    const proto: string = parsed.protocol.toLowerCase();
    if (proto === 'mailto:') {
      return parsed.toString();
    }
    if (proto !== 'http:' && proto !== 'https:') {
      throw new BridgeSecurityError(
        `拒绝打开不受支持的外部协议 "${proto}"`,
        rawUrl,
        'INVALID_EXTERNAL_PROTOCOL',
        403
      );
    }
    const safe: SafeTargetUrlInfo = SecurityGuard.assertSafeTargetUrl(trimmed, false, true);
    return safe.normalizedUrl;
  }

  /**
   * Only the bundled Web application is trusted to receive window.__AO_HARMONY_BRIDGE__
   * and WebMessagePort messages. Prevents third-party preview pages from accessing native APIs.
   */
  static isTrustedLocalWebUrl(rawUrl: string): boolean {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return false;
    }
    if (trimmed.includes('..') || trimmed.includes('\\')) {
      return false;
    }
    if (trimmed.startsWith(TRUSTED_RAWFILE_WEB_PREFIX)) {
      return true;
    }
    if (trimmed === TRUSTED_APP_WEB_ORIGIN) {
      return true;
    }
    return trimmed.startsWith(`${TRUSTED_APP_WEB_ORIGIN}/`);
  }

  /**
   * Log-safe URL rendering: scheme + host + redacted path, no userinfo, query or
   * fragment. Long opaque path segments (pairing codes / signed URLs) are
   * replaced so diagnostics cannot exfiltrate credentials.
   */
  static redactUrlForLog(rawUrl: string): string {
    const raw: string = rawUrl.trim();
    if (raw.length === 0) {
      return '';
    }
    let parsed: url.URL;
    try {
      parsed = url.URL.parseURL(raw);
    } catch {
      return '[redacted-url]';
    }
    if (parsed.host.length === 0) {
      return `${parsed.protocol}[redacted]`;
    }
    const segments: string[] = parsed.pathname.split('/');
    let redactNext: boolean = false;
    const outSegments: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const segment: string = segments[i];
      if (segment.length === 0) {
        outSegments.push(segment);
        continue;
      }
      if (redactNext) {
        redactNext = false;
        outSegments.push('[redacted]');
        continue;
      }
      if (/^(pair|pairing|token|code|secret|password|key|credential)$/i.test(segment)) {
        redactNext = true;
        outSegments.push(segment);
        continue;
      }
      if (/^[A-Za-z0-9_~.+-]{40,}$/.test(segment)) {
        outSegments.push('[redacted]');
        continue;
      }
      outSegments.push(segment);
    }
    let out: string = `${parsed.protocol}//${parsed.host}${outSegments.join('/')}`;
    if (parsed.search.length > 0) {
      out += '?[redacted]';
    }
    if (parsed.hash.length > 0) {
      out += '#[redacted]';
    }
    return out;
  }

  /**
   * Sanitizes outgoing headers for native HTTP, SSE, and WebSocket requests:
   * - Strips browser CORS/Origin/Referer/Sec-Fetch-* headers
   * - Injects Origin: http://localhost ONLY for /api/v1/agents/accounts* and WebSocket when Bearer auth is present
   * - Sets Accept-Encoding: identity for SSE streams
   */
  static sanitizeHeaders(
    rawHeaders: Record<string, string> | undefined,
    target: SafeTargetUrlInfo,
    isSse: boolean,
    isWebSocket: boolean
  ): Record<string, string> {
    const sanitized: Record<string, string> = {};
    let hasAuth: boolean = false;
    let hasAccept: boolean = false;

    if (rawHeaders) {
      const keys: string[] = Object.keys(rawHeaders);
      for (let i = 0; i < keys.length; i++) {
        const key: string = keys[i];
        const value: string = rawHeaders[key];
        const lower: string = key.toLowerCase();
        if (SecurityGuard.HOP_BY_HOP_HEADERS.has(lower)) {
          continue;
        }
        if (lower.startsWith('sec-fetch-') || lower.startsWith('sec-ch-ua')) {
          continue;
        }
        if (isSse && lower === 'accept-encoding') {
          continue;
        }
        if (lower === 'authorization' && value.trim().length > 0) {
          hasAuth = true;
        }
        if (lower === 'accept') {
          hasAccept = true;
        }
        sanitized[key] = value;
      }
    }

    if (hasAuth && (target.pathname.startsWith('/api/v1/agents/accounts') || isWebSocket)) {
      sanitized['Origin'] = 'http://localhost';
    }

    if (isSse) {
      sanitized['Accept-Encoding'] = 'identity';
      sanitized['Cache-Control'] = 'no-cache';
      if (!hasAccept) {
        sanitized['Accept'] = 'text/event-stream';
      }
    }

    return sanitized;
  }
}
