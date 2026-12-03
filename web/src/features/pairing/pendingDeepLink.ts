/**
 * P1-23, M4-A, P1-02 & P2-03: unified deep-link parser and one-time runtime handoff queues for:
 * - Pairing deep links (`ao://pair#...`, `aomobile://pair#...`, `https://.../pair#...`)
 * - Full in-app route deep links (`ao://sessions/<id>`, `ao://approvals`,
 *   `ao://notifications`, `ao://prs/<num>`, and Push Kit `clickAction.data.route`
 *   paths such as `/sessions/<id>` or `/approvals`), preserving optional source
 *   host selection hints (`?hostId=...`) and strictly decoding/validating every
 *   dynamic path segment once before re-encoding.
 *
 * Bridges cold-start delivery (before `hostsStore.hydrate()` or `PairHostPage` mounts)
 * and warm-start delivery without leaking stale deep links across revisits.
 */

export type DeepLinkSource = 'notification' | 'deeplink';

export interface DeepLinkRouteTarget {
  route: string;
  hostId?: string;
  hostIdConflict?: boolean;
  source?: DeepLinkSource;
}

export type ResolvedDeepLink =
  | { kind: 'pair'; rawUrl: string; route: '/pair' }
  | {
      kind: 'route';
      rawUrl: string;
      route: string;
      hostId?: string;
      hostIdConflict?: boolean;
      source?: DeepLinkSource;
    };

const MAX_DEEP_LINK_LENGTH = 4096;
const MAX_SEGMENT_LENGTH = 128;
const MAX_HOST_ID_LENGTH = 128;
const MAX_RESIDUAL_DECODE_PASSES = 6;
const FORBIDDEN_RESIDUAL_ESCAPE_RE = /%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i;
const PERCENT_ESCAPE_RE = /%[0-9a-f]{2}/i;

const HOST_AGNOSTIC_ROUTE_HEADS = new Set(['hosts', 'connect', 'settings', 'pair', 'onboarding']);

const SESSION_SUBROUTES = new Set([
  'terminal',
  'files',
  'diff',
  'reviews',
  'artifacts',
  'settings',
]);

const SINGLE_SEGMENT_ROUTES = new Set([
  'sessions',
  'projects',
  'spawn',
  'chat',
  'approvals',
  'terminal',
  'prs',
  'reviews',
  'artifacts',
  'usage',
  'notifications',
  'settings',
  'hosts',
  'connect',
]);

type DeepLinkListener = (url: string) => void;

let pendingDeepLink: string | null = null;
let pendingRoute: DeepLinkRouteTarget | null = null;
const listeners = new Set<DeepLinkListener>();

function isWellFormedUnicode(value: string): boolean {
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenDecodedContent(value: string): boolean {
  if (!value) return true;
  if (!isWellFormedUnicode(value) || hasControlChars(value)) return true;
  if (value === '.' || value === '..') return true;
  if (value.includes('/') || value.includes('\\')) return true;
  return false;
}

function hasForbiddenResidualEncoding(decoded: string): boolean {
  let probe = decoded;
  for (let pass = 0; pass < MAX_RESIDUAL_DECODE_PASSES; pass += 1) {
    if (FORBIDDEN_RESIDUAL_ESCAPE_RE.test(probe)) {
      return true;
    }
    if (!PERCENT_ESCAPE_RE.test(probe)) {
      return false;
    }
    let nextProbe: string;
    try {
      nextProbe = decodeURIComponent(probe);
    } catch {
      return true;
    }
    if (nextProbe === probe) {
      return false;
    }
    if (hasForbiddenDecodedContent(nextProbe)) {
      return true;
    }
    probe = nextProbe;
  }
  return FORBIDDEN_RESIDUAL_ESCAPE_RE.test(probe) || PERCENT_ESCAPE_RE.test(probe);
}

/**
 * P2-03: validates a dynamic route parameter (e.g. from `useParams()`) so
 * React Router's `decodePath` + `%2F -> /` decoding can never deliver a
 * forbidden separator, dot segment, control char, or overlong identifier.
 */
export function isSafeDynamicRouteParam(value: string | undefined, maxLen = MAX_SEGMENT_LENGTH): boolean {
  if (!value || value.length > maxLen) return false;
  if (hasForbiddenDecodedContent(value)) return false;
  if (hasForbiddenResidualEncoding(value)) return false;
  return true;
}

/**
 * P1-02: returns true when a normalized route targets host-scoped resources
 * (sessions, approvals, notifications, PRs, projects, terminal, etc.) where
 * opening the wrong paired host could expose or mutate another host's data.
 */
export function isHostScopedDeepLinkRoute(route: string): boolean {
  const { path } = splitPathAndQuery(route.trim());
  const trimmed = path.replace(/^\/+/, '');
  if (!trimmed) return false;
  const head = trimmed.split('/', 1)[0].toLowerCase();
  return !HOST_AGNOSTIC_ROUTE_HEADS.has(head);
}

/**
 * P2-03: strictly decode each dynamic path segment ONCE and validate well-formed
 * Unicode, length, control characters, dot segments (`.` / `..`), path
 * separators (`/` / `\`), AND reject any residual percent-encoded separators,
 * dots, or control chars (e.g. `%2F`/`%5C`/`%2E` or multi-encoded `%252F`)
 * before callers re-encode with `encodeURIComponent` for React Router.
 */
function decodeAndValidateSegment(rawSeg: string, maxLen = MAX_SEGMENT_LENGTH): string | null {
  if (!rawSeg || rawSeg === '.' || rawSeg === '..') return null;
  if (!isWellFormedUnicode(rawSeg)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSeg);
  } catch {
    return null;
  }

  if (!decoded || decoded.length > maxLen) return null;
  if (hasForbiddenDecodedContent(decoded)) return null;
  if (hasForbiddenResidualEncoding(decoded)) return null;

  return decoded;
}

function isValidHostId(value: string): boolean {
  if (!value || value.length > MAX_HOST_ID_LENGTH) return false;
  if (hasForbiddenDecodedContent(value) || /\s/.test(value)) return false;
  if (hasForbiddenResidualEncoding(value)) return false;
  return true;
}

interface ParsedQueryInfo {
  cleanSearch: string;
  hostId?: string;
  hostIdConflict: boolean;
  source?: DeepLinkSource;
}

function parseAndSanitizeQuery(rawSearch: string): ParsedQueryInfo | null {
  if (!rawSearch) {
    return { cleanSearch: '', hostIdConflict: false };
  }
  const queryBody = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!queryBody) {
    return { cleanSearch: '', hostIdConflict: false };
  }

  const keptPairs: string[] = [];
  const hostIds: string[] = [];
  let source: DeepLinkSource | undefined;

  for (const part of queryBody.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';

    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      return null;
    }

    if (
      !key ||
      !isWellFormedUnicode(key) ||
      !isWellFormedUnicode(val) ||
      hasControlChars(key) ||
      hasControlChars(val)
    ) {
      return null;
    }

    if (key.toLowerCase() === 'hostid') {
      const trimmedHostId = val.trim();
      if (!isValidHostId(trimmedHostId)) {
        // Explicit malformed or empty hostId must fail closed rather than silently targeting another host.
        return null;
      }
      if (!hostIds.includes(trimmedHostId)) {
        hostIds.push(trimmedHostId);
      }
      continue;
    }

    if (key.toLowerCase() === 'aosource') {
      const normalizedSource = val.trim().toLowerCase();
      if (normalizedSource === 'notification') {
        source = 'notification';
      }
      continue;
    }

    keptPairs.push(
      eqIdx >= 0
        ? `${encodeURIComponent(key)}=${encodeURIComponent(val)}`
        : encodeURIComponent(key),
    );
  }

  const cleanSearch = keptPairs.length > 0 ? `?${keptPairs.join('&')}` : '';
  if (hostIds.length > 1) {
    return { cleanSearch, hostIdConflict: true, ...(source ? { source } : {}) };
  }
  return {
    cleanSearch,
    hostId: hostIds.length === 1 ? hostIds[0] : undefined,
    hostIdConflict: false,
    ...(source ? { source } : {}),
  };
}

function splitPathAndQuery(rawPath: string): { path: string; search: string } {
  const hashIdx = rawPath.indexOf('#');
  const withoutHash = hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath;
  const queryIdx = withoutHash.indexOf('?');
  if (queryIdx >= 0) {
    return {
      path: withoutHash.slice(0, queryIdx),
      search: withoutHash.slice(queryIdx),
    };
  }
  return { path: withoutHash, search: '' };
}

function splitStrictPathSegments(rawPath: string): string[] | null {
  let trimmed = rawPath;
  if (trimmed.startsWith('/')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return null;
  const rawSegments = trimmed.split('/');
  // Reject interior empty segments (e.g. `sessions//id`) rather than silently collapsing them.
  if (rawSegments.some((seg) => seg.length === 0)) return null;
  return rawSegments;
}

function normalizeRouteFromSegments(
  rawSegments: string[],
  search: string,
  source: 'scheme' | 'path',
): string | null {
  if (rawSegments.length === 0) return null;

  // Require the static head keyword to be literal ASCII (no percent-encoded obfuscation).
  const rawHead = rawSegments[0];
  if (!/^[a-zA-Z]+$/.test(rawHead)) return null;
  const head = rawHead.toLowerCase();

  if (head === 'sessions') {
    if (rawSegments.length === 1) {
      return `/sessions${search}`;
    }
    if (rawSegments.length === 2) {
      const sessionId = decodeAndValidateSegment(rawSegments[1]);
      if (!sessionId) return null;
      return `/sessions/${encodeURIComponent(sessionId)}${search}`;
    }
    if (rawSegments.length === 3) {
      const first = decodeAndValidateSegment(rawSegments[1]);
      const second = decodeAndValidateSegment(rawSegments[2]);
      if (!first || !second) return null;

      const secondLower = second.toLowerCase();
      const rawSecondIsLiteralTab =
        /^[a-zA-Z]+$/.test(rawSegments[2]) && SESSION_SUBROUTES.has(secondLower);

      if (source === 'path') {
        // Internal React Router paths `/sessions/:sessionId/:tab` are strictly session + tab.
        if (!rawSecondIsLiteralTab) return null;
        return `/sessions/${encodeURIComponent(first)}/${secondLower}${search}`;
      }

      // P2-03: on custom schemes `ao://sessions/<a>/<b>`, reject ambiguous 3-segment links
      // where `<b>` collides with a known session tab name (cannot reliably tell whether it is
      // canonical `{project-id}/{session-id}` or `{session-id}/{tab}`). Callers must use the
      // explicit 4-segment `ao://sessions/{project}/{session}/{tab}`, `ao://projects/{project}/sessions/{session}`,
      // or internal `/sessions/{session}/{tab}` form.
      if (SESSION_SUBROUTES.has(secondLower)) {
        return null;
      }

      // Unambiguous canonical Orchestrator session link `ao://sessions/{project-id}/{session-id}`
      return `/sessions/${encodeURIComponent(second)}${search}`;
    }
    if (rawSegments.length === 4 && source === 'scheme') {
      const projectId = decodeAndValidateSegment(rawSegments[1]);
      const sessionId = decodeAndValidateSegment(rawSegments[2]);
      const tab = decodeAndValidateSegment(rawSegments[3]);
      if (!projectId || !sessionId || !tab) return null;
      const tabLower = tab.toLowerCase();
      if (!/^[a-zA-Z]+$/.test(rawSegments[3]) || !SESSION_SUBROUTES.has(tabLower)) {
        return null;
      }
      return `/sessions/${encodeURIComponent(sessionId)}/${tabLower}${search}`;
    }
    return null;
  }

  if (head === 'prs') {
    if (rawSegments.length === 1) {
      return `/prs${search}`;
    }
    if (rawSegments.length === 2) {
      const prNum = decodeAndValidateSegment(rawSegments[1], 16);
      if (!prNum || !/^\d+$/.test(prNum)) return null;
      return `/prs/${prNum}${search}`;
    }
    return null;
  }

  if (head === 'projects') {
    if (rawSegments.length === 1) {
      return `/projects${search}`;
    }
    if (rawSegments.length === 2) {
      const projectId = decodeAndValidateSegment(rawSegments[1]);
      if (!projectId) return null;
      return `/projects/${encodeURIComponent(projectId)}${search}`;
    }
    // Explicit unambiguous project+session form: `ao://projects/{project-id}/sessions/{session-id}[/{tab}]`
    if (
      (rawSegments.length === 4 || rawSegments.length === 5) &&
      rawSegments[2].toLowerCase() === 'sessions' &&
      /^[a-zA-Z]+$/.test(rawSegments[2])
    ) {
      const projectId = decodeAndValidateSegment(rawSegments[1]);
      const sessionId = decodeAndValidateSegment(rawSegments[3]);
      if (!projectId || !sessionId) return null;
      if (rawSegments.length === 4) {
        return `/sessions/${encodeURIComponent(sessionId)}${search}`;
      }
      const tab = decodeAndValidateSegment(rawSegments[4]);
      if (!tab) return null;
      const tabLower = tab.toLowerCase();
      if (!/^[a-zA-Z]+$/.test(rawSegments[4]) || !SESSION_SUBROUTES.has(tabLower)) {
        return null;
      }
      return `/sessions/${encodeURIComponent(sessionId)}/${tabLower}${search}`;
    }
    return null;
  }

  if (head === 'hosts') {
    if (rawSegments.length === 1) {
      return `/hosts${search}`;
    }
    if (rawSegments.length === 2) {
      const targetHostId = decodeAndValidateSegment(rawSegments[1], MAX_HOST_ID_LENGTH);
      if (!targetHostId) return null;
      return `/hosts/${encodeURIComponent(targetHostId)}${search}`;
    }
    return null;
  }

  if (rawSegments.length === 1 && SINGLE_SEGMENT_ROUTES.has(head)) {
    return `/${head}${search}`;
  }

  return null;
}

function buildResolvedRoute(
  rawUrl: string,
  route: string,
  queryInfo: ParsedQueryInfo,
): ResolvedDeepLink {
  const result: ResolvedDeepLink = { kind: 'route', rawUrl, route };
  if (queryInfo.hostIdConflict) {
    result.hostIdConflict = true;
  } else if (queryInfo.hostId) {
    result.hostId = queryInfo.hostId;
  }
  if (queryInfo.source) {
    result.source = queryInfo.source;
  }
  return result;
}

/**
 * Parses incoming OS deep links, universal pairing links, or Push Kit click routes
 * into either a pairing handoff or a validated in-app React Router target (with
 * optional `hostId` / `hostIdConflict` metadata).
 * Returns `null` for malformed, traversal, percent-encoded dot/separator, or untrusted URLs.
 */
export function resolveIncomingDeepLink(rawInput: string): ResolvedDeepLink | null {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_LENGTH) return null;
  if (!isWellFormedUnicode(trimmed) || hasControlChars(trimmed)) return null;

  // 1. Custom app schemes: ao://... and aomobile://...
  if (/^(?:ao|aomobile):\/\//i.test(trimmed)) {
    const rest = trimmed.replace(/^(?:ao|aomobile):\/\//i, '');
    if (rest.startsWith('/')) return null;
    const { path, search } = splitPathAndQuery(rest);
    const segments = splitStrictPathSegments(path);
    if (!segments) return null;
    if (segments[0].toLowerCase() === 'pair' && /^[a-zA-Z]+$/.test(segments[0])) {
      return { kind: 'pair', rawUrl: trimmed, route: '/pair' };
    }
    const queryInfo = parseAndSanitizeQuery(search);
    if (!queryInfo) return null;
    const route = normalizeRouteFromSegments(segments, queryInfo.cleanSearch, 'scheme');
    if (!route) return null;
    return buildResolvedRoute(trimmed, route, queryInfo);
  }

  // 2. Internal app route paths from Push Kit clickAction.data.route or local notifications
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const { path, search } = splitPathAndQuery(trimmed);
    const segments = splitStrictPathSegments(path);
    if (!segments) return null;
    if (segments[0].toLowerCase() === 'pair' && /^[a-zA-Z]+$/.test(segments[0])) {
      return { kind: 'pair', rawUrl: trimmed, route: '/pair' };
    }
    const queryInfo = parseAndSanitizeQuery(search);
    if (!queryInfo) return null;
    const route = normalizeRouteFromSegments(segments, queryInfo.cleanSearch, 'path');
    if (!route) return null;
    return buildResolvedRoute(trimmed, route, queryInfo);
  }

  // 3. Universal HTTPS pairing links (e.g. https://app.example.com/pair#<base64> or ?code=...)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathLower = parsed.pathname.replace(/\/+$/, '').toLowerCase();
      if (
        pathLower === '/pair' ||
        parsed.hash.includes('pair=') ||
        parsed.searchParams.has('code')
      ) {
        return { kind: 'pair', rawUrl: trimmed, route: '/pair' };
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function enqueuePendingPairingDeepLink(rawUrl: string): void {
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  if (listeners.size > 0) {
    pendingDeepLink = null;
    for (const listener of listeners) {
      listener(trimmed);
    }
    return;
  }
  pendingDeepLink = trimmed;
}

export function hasPendingPairingDeepLink(): boolean {
  return pendingDeepLink !== null;
}

export function consumePendingPairingDeepLink(): string | null {
  const value = pendingDeepLink;
  pendingDeepLink = null;
  return value;
}

export function subscribePendingPairingDeepLink(listener: DeepLinkListener): () => void {
  listeners.add(listener);
  const buffered = consumePendingPairingDeepLink();
  if (buffered) {
    listener(buffered);
  }
  return () => {
    listeners.delete(listener);
  };
}

export function enqueuePendingDeepLinkRoute(target: string | DeepLinkRouteTarget): void {
  const normalized: DeepLinkRouteTarget =
    typeof target === 'string' ? { route: target } : target;
  const trimmed = normalized.route.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return;
  pendingRoute = {
    route: trimmed,
    ...(normalized.hostId ? { hostId: normalized.hostId } : {}),
    ...(normalized.hostIdConflict ? { hostIdConflict: true } : {}),
    ...(normalized.source ? { source: normalized.source } : {}),
  };
}

export function hasPendingDeepLinkRoute(): boolean {
  return pendingRoute !== null;
}

export function consumePendingDeepLinkRoute(): DeepLinkRouteTarget | null {
  const value = pendingRoute;
  pendingRoute = null;
  return value;
}

export function resetPendingPairingDeepLink(): void {
  pendingDeepLink = null;
  pendingRoute = null;
  listeners.clear();
}
