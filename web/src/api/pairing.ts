import type { PlatformBridge } from '../bridge';
import { AOHttpClient } from './httpClient';
import { assertSafeBaseUrl } from './security';
import type {
  EndpointKind,
  HostEndpoint,
  PairDeviceRequest,
  PairDeviceResponse,
  PairingOffer,
} from './types';

const VALID_KINDS: readonly EndpointKind[] = ['lan', 'tailscale', 'tunnel', 'custom', 'relay'];

function toBase64Url(json: string): string {
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): string {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const binary = atob(b64 + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function encodePairingCode(offer: PairingOffer): string {
  return toBase64Url(JSON.stringify(offer));
}

function isValidEndpoint(value: unknown): value is HostEndpoint {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.kind === 'string' &&
    VALID_KINDS.includes(obj.kind as EndpointKind) &&
    typeof obj.host === 'string' &&
    obj.host.trim().length > 0 &&
    typeof obj.port === 'number' &&
    Number.isInteger(obj.port) &&
    obj.port >= 1 &&
    obj.port <= 65535 &&
    typeof obj.secure === 'boolean'
  );
}

/**
 * Detects legacy v1 pairing payloads (raw JSON with v === 1) so the UI can show
 * a helpful upgrade message instead of a generic invalid-code error.
 */
export function isLegacyPairingCode(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    return parsed?.v === 1 && typeof parsed?.host === 'string' && parsed.host.length > 0;
  } catch {
    return false;
  }
}

const PAIR_LINK_PREFIX = /^(?:ao:\/\/pair|aomobile:\/\/pair|https?:\/\/[^/]+\/pair)\/?(?:[#?]|$)/i;

function extractQueryCode(url: string): string | null {
  const queryIdx = url.indexOf('?');
  if (queryIdx === -1) return null;
  try {
    const query = url.slice(queryIdx + 1).split('#')[0];
    const params = new URLSearchParams(query);
    const candidate =
      params.get('code') ??
      params.get('pair') ??
      params.get('payload') ??
      params.get('c');
    return candidate && candidate.trim() ? candidate.trim() : null;
  } catch {
    return null;
  }
}

function extractEncodedFragment(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (PAIR_LINK_PREFIX.test(trimmed)) {
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx !== -1) {
      return trimmed.slice(hashIdx + 1) || extractQueryCode(trimmed);
    }
    return extractQueryCode(trimmed);
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizeOffer(parsed: unknown): PairingOffer | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 2) return null;
  if (typeof obj.token !== 'string' || !obj.token.trim()) return null;
  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0) return null;

  const validEndpoints = obj.endpoints.filter(isValidEndpoint);
  if (validEndpoints.length === 0) return null;

  return {
    v: 2,
    hostId: typeof obj.hostId === 'string' ? obj.hostId.trim() : '',
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'AO Host',
    platform: typeof obj.platform === 'string' ? obj.platform : 'unknown',
    endpoints: validEndpoints,
    token: obj.token.trim(),
  };
}

/**
 * Parses an AO v2 pairing offer from any payload we may receive from a QR scan:
 * - deep links: `ao://pair#<b64url>` / `aomobile://pair#<b64url>`
 * - query links: `ao://pair?code=<b64url>` / `https://.../pair?code=<b64url>`
 * - universal links: `https://.../pair#<b64url>`
 * - bare Base64URL strings
 * - raw JSON offers or JSON wrappers such as `{ "code": "..." }`
 */
export function parsePairingCode(input: string): PairingOffer | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const direct = normalizeOffer(obj);
      if (direct) return direct;
      for (const key of ['code', 'pairingCode', 'pairing', 'url', 'link', 'data']) {
        const nested = obj[key];
        if (typeof nested === 'string' && nested.trim()) {
          const parsedNested = parsePairingCode(nested);
          if (parsedNested) return parsedNested;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  const encoded = extractEncodedFragment(trimmed);
  if (!encoded) return null;

  let jsonStr: string;
  try {
    jsonStr = fromBase64Url(encoded);
  } catch {
    jsonStr = encoded;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  return normalizeOffer(parsed);
}

/**
 * Exchanges a one-time pairing code or pairing password for a device-specific `aod_*` token.
 * Endpoint verified in M0: POST /api/v1/remote-host/devices
 */
export async function pairDevice(
  baseUrl: string,
  secret: string,
  options: {
    deviceName?: string;
    platform?: string;
    expectedHostId?: string;
    bridge?: PlatformBridge;
  } = {},
): Promise<PairDeviceResponse> {
  assertSafeBaseUrl(baseUrl);
  const client = new AOHttpClient({
    baseUrl,
    token: secret.trim(),
    expectedHostId: options.expectedHostId,
    bridge: options.bridge,
  });

  const payload: PairDeviceRequest = {
    name: options.deviceName || 'AO Harmony Web',
    platform: options.platform || 'harmonyos',
  };

  return client.request<PairDeviceResponse>({
    method: 'POST',
    path: '/api/v1/remote-host/devices',
    body: payload,
  });
}

/**
 * Fetches reachable endpoints (lan, tailscale, tunnel, relay) advertised by the host.
 */
export async function fetchHostEndpoints(client: AOHttpClient): Promise<HostEndpoint[]> {
  const res = await client.request<{ endpoints?: HostEndpoint[] }>({
    method: 'GET',
    path: '/api/v1/endpoints',
  });
  return Array.isArray(res?.endpoints) ? res.endpoints : [];
}

/**
 * Best-effort device unpairing on the remote daemon.
 */
export async function unpairDevice(
  client: AOHttpClient,
  deviceOrInstallId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    path: `/api/v1/push/pairings/${encodeURIComponent(deviceOrInstallId)}`,
    responseType: 'void',
  });
}
