import type http from 'node:http';
import type https from 'node:https';
import type net from 'node:net';
import type tls from 'node:tls';

export const PROXY_HTTP_PREFIX: string;
export const PROXY_WS_PATH: string;
export const TARGET_BASE_HEADER: string;
export const TARGET_ORIGIN_HEADER: string;
export const BLOCKED_DESKTOP_PORT: string;
export const MAX_PROXY_REDIRECTS: number;
export const MAX_WS_HANDSHAKE_BYTES: number;
export const WS_HANDSHAKE_TIMEOUT_MS: number;

export interface DnsRecord {
  address: string;
  family: number;
}

export function parseIpv4Octets(host: string): number[] | null;
export function parseIpv6Hextets(host: string): number[] | null;
export function isIpLiteral(hostname: string): boolean;
export function isLoopbackOrAnyHost(hostname: string): boolean;
export function isTrustedPlaintextHost(hostname: string): boolean;

export function validateSafeTargetUrl(
  rawUrl: string,
  options?: { allowWs?: boolean; allowPublicHttp?: boolean },
): {
  url: URL;
  protocol: string;
  hostname: string;
  dialHostname: string;
  port: number;
  isSecure: boolean;
  basePath: string;
};

export function resolvePinnedAddress(validated: {
  hostname: string;
  dialHostname?: string;
  port: number;
}): Promise<DnsRecord | null>;

export function setDnsLookupForTesting(
  lookup: ((host: string) => Promise<DnsRecord[]>) | null,
): void;

export function sanitizeUpstreamHeaders(
  incomingHeaders: Record<string, string | string[] | undefined>,
  upstreamUrl: URL | string,
  options?: { isSse?: boolean; isWebSocket?: boolean },
): Record<string, string | string[]>;

export function resolveProxyUpstreamUrl(req: {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}): URL;

export function hardenResponseHeaders(
  upstreamHeaders: Record<string, string | string[] | undefined>,
  options: { isSse: boolean },
): Record<string, string | string[]>;

export function redactUrlForLog(rawUrl: string): string;

export function createAoHttpProxyMiddleware(options?: {
  insecure?: boolean;
  httpRequest?: typeof http.request;
  httpsRequest?: typeof https.request;
}): (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next?: () => void,
) => boolean;

export function extractWsAuthToken(
  reqUrl: URL,
  headers: http.IncomingHttpHeaders,
): { token: string | null; subprotocol: string | null };

export function attachAoWsProxy(
  httpServer: http.Server | { on: (event: string, listener: (...args: unknown[]) => void) => void },
  options?: {
    insecure?: boolean;
    netConnect?: typeof net.connect;
    tlsConnect?: typeof tls.connect;
    handshakeTimeoutMs?: number;
  },
): void;
