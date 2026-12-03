/**
 * Huawei Push Kit v3 sender with native Node.js crypto PS256 (RSA-PSS + SHA-256) JWT signing.
 *
 * Protocol reference:
 * - Endpoint: POST https://push-api.cloud.huawei.com/v3/{projectId}/messages:send
 * - Headers:
 *     Authorization: Bearer <PS256 JWT>
 *     Content-Type: application/json
 *     push-type: 0
 * - JWT Header:  { alg: "PS256", typ: "JWT", kid: "<key_id>" }
 * - JWT Payload: { iss: "<sub_account>", aud: "https://oauth-login.cloud.huawei.com/oauth2/v3/token", iat, exp: iat + 3600 }
 * - JWT Cache:   50 minutes default reuse (expires before 60 min exp)
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {
  HUAWEI_PUSH_ORIGIN,
  SecurityError,
  assertHuaweiPushUrl,
  assertValidHostId,
  createLinkedTimeoutSignal,
  hasControlChars,
  hashPushToken,
  maskPushToken,
  redactText,
} from './security.mjs';

export const HUAWEI_OAUTH_AUDIENCE = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
export const DEFAULT_JWT_TTL_SECONDS = 3600;
export const DEFAULT_JWT_CACHE_TTL_MS = 50 * 60 * 1000; // 50 minutes
export const DEFAULT_PUSH_CATEGORY = 'MARKETING';
export const DEFAULT_PUSH_TTL_SECONDS = 86400;
export const MAX_PUSH_TTL_SECONDS = 1296000; // 15 days
export const MAX_TEST_MESSAGE_TOKENS = 10;
export const PS256_SALT_LENGTH = 32;

const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 450;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_HUAWEI_RETRY_AFTER_MS = 3_600_000;

const JWT_EXPIRED_CODES = new Set(['80200005', '80200003']);

/**
 * @param {Buffer | string} input
 * @returns {string}
 */
export function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * @param {string} encoded
 * @returns {Buffer}
 */
export function base64UrlDecode(encoded) {
  const normalized = String(encoded).replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parses and validates a Huawei API Console Service Account JSON payload.
 * Required fields: `project_id`, `key_id`, `private_key`, `sub_account`.
 * Per P2-10: production audience is strictly fixed to `HUAWEI_OAUTH_AUDIENCE`;
 * any non-official `token_uri` override in the JSON is rejected.
 *
 * @param {string | Record<string, unknown>} input
 * @returns {{
 *   projectId: string,
 *   keyId: string,
 *   privateKeyPem: string,
 *   privateKeyObject: crypto.KeyObject,
 *   subAccount: string,
 *   audience: string,
 * }}
 */
export function parseServiceAccount(input) {
  let obj;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `华为服务账号 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (isPlainObject(input)) {
    obj = input;
  } else {
    throw new Error('华为服务账号配置必须是 JSON 对象或 JSON 字符串');
  }

  const requiredFields = ['project_id', 'key_id', 'private_key', 'sub_account'];
  const missing = requiredFields.filter(
    (field) => typeof obj[field] !== 'string' || obj[field].trim().length === 0,
  );
  if (missing.length > 0) {
    throw new Error(`华为服务账号 JSON 缺少必需字段: ${missing.join(', ')}`);
  }

  const projectId = obj.project_id.trim();
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(projectId)) {
    throw new Error(`华为服务账号 project_id 格式非法: "${projectId}"`);
  }

  const keyId = obj.key_id.trim();
  const subAccount = obj.sub_account.trim();
  const privateKeyPem = obj.private_key.replace(/\\n/g, '\n').trim();

  // P2-10: reject non-official token_uri override; Huawei Push Kit v3 mandates fixed official aud.
  if (obj.token_uri !== undefined && obj.token_uri !== null) {
    if (typeof obj.token_uri !== 'string') {
      throw new SecurityError(
        'INVALID_HUAWEI_TOKEN_URI',
        '华为服务账号 token_uri 必须是字符串且等于官方受众地址',
      );
    }
    const trimmedUri = obj.token_uri.trim();
    if (trimmedUri && trimmedUri !== HUAWEI_OAUTH_AUDIENCE) {
      throw new SecurityError(
        'INVALID_HUAWEI_TOKEN_URI',
        `安全拦截：华为服务账号 token_uri 必须为官方固定值 ${HUAWEI_OAUTH_AUDIENCE}，拒绝非官方覆盖`,
      );
    }
  }

  let privateKeyObject;
  try {
    privateKeyObject = crypto.createPrivateKey({ key: privateKeyPem, format: 'pem' });
  } catch {
    throw new Error('华为服务账号 private_key 不是有效的 PEM 私钥（已脱敏，未打印私钥内容）');
  }

  const keyType = privateKeyObject.asymmetricKeyType;
  if (keyType !== 'rsa' && keyType !== 'rsa-pss') {
    throw new Error(`华为 Push Kit v3 PS256 要求 RSA 私钥，收到类型: ${keyType || 'unknown'}`);
  }

  return {
    projectId,
    keyId,
    privateKeyPem,
    privateKeyObject,
    subAccount,
    audience: HUAWEI_OAUTH_AUDIENCE,
  };
}

/**
 * Loads and validates a Huawei Service Account JSON file from disk.
 * @param {string} filePath
 */
export async function loadServiceAccountFile(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  return parseServiceAccount(content);
}

/**
 * Signs a Huawei Push Kit v3 Bearer JWT using native Node.js crypto PS256
 * (RSA-PSS + SHA-256 with saltLength = 32).
 *
 * P2-10: production signing strictly fixes `aud = HUAWEI_OAUTH_AUDIENCE` and
 * `ttlSeconds = 3600` (1 hour), rejecting non-official overrides.
 *
 * @param {{ keyId: string, subAccount: string, privateKeyObject: crypto.KeyObject, audience?: string }} serviceAccount
 * @param {{ nowMs?: number, ttlSeconds?: number, audience?: string }} [options]
 * @returns {{ token: string, header: { alg: 'PS256', typ: 'JWT', kid: string }, payload: { iss: string, aud: string, iat: number, exp: number }, iat: number, exp: number }}
 */
export function signHuaweiPushJwt(serviceAccount, options = {}) {
  if (
    options.audience !== undefined &&
    String(options.audience).trim() !== HUAWEI_OAUTH_AUDIENCE
  ) {
    throw new SecurityError(
      'INVALID_HUAWEI_AUDIENCE',
      `华为 Push Kit v3 JWT aud 必须固定为官方值 ${HUAWEI_OAUTH_AUDIENCE}`,
    );
  }
  if (
    serviceAccount?.audience !== undefined &&
    String(serviceAccount.audience).trim() !== HUAWEI_OAUTH_AUDIENCE
  ) {
    throw new SecurityError(
      'INVALID_HUAWEI_AUDIENCE',
      `服务账号 audience 必须固定为官方值 ${HUAWEI_OAUTH_AUDIENCE}`,
    );
  }
  if (
    options.ttlSeconds !== undefined &&
    options.ttlSeconds !== DEFAULT_JWT_TTL_SECONDS
  ) {
    throw new SecurityError(
      'INVALID_JWT_TTL',
      `华为 Push Kit v3 JWT 有效期必须固定为 ${DEFAULT_JWT_TTL_SECONDS} 秒（1 小时）`,
    );
  }

  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + DEFAULT_JWT_TTL_SECONDS;
  const header = {
    alg: 'PS256',
    typ: 'JWT',
    kid: serviceAccount.keyId,
  };
  const payload = {
    iss: serviceAccount.subAccount,
    aud: HUAWEI_OAUTH_AUDIENCE,
    iat,
    exp,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: serviceAccount.privateKeyObject,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: PS256_SALT_LENGTH,
  });

  const token = `${signingInput}.${base64UrlEncode(signature)}`;
  return { token, header, payload, iat, exp };
}

/**
 * Verifies a Huawei Push Kit JWT strictly requiring `alg === 'PS256'` (rejects RS256, HS256, none, etc.).
 * P2-10: validates decoded header & payload are non-null plain objects with finite numeric timestamps,
 * returning structured failure objects rather than throwing on malformed payloads.
 *
 * @param {string} jwt
 * @param {crypto.KeyLike} publicKey
 * @param {{ nowMs?: number, expectedAudience?: string, expectedIssuer?: string, expectedKid?: string, clockSkewSeconds?: number }} [options]
 * @returns {{ valid: true, header: Record<string, unknown>, payload: Record<string, unknown> } | { valid: false, code: string, reason: string }}
 */
export function verifyHuaweiPushJwt(jwt, publicKey, options = {}) {
  if (typeof jwt !== 'string' || !jwt.trim()) {
    return { valid: false, code: 'MALFORMED_JWT', reason: 'JWT 为空或不是字符串' };
  }
  const parts = jwt.trim().split('.');
  if (parts.length !== 3) {
    return { valid: false, code: 'MALFORMED_JWT', reason: 'JWT 必须包含 3 段 Base64URL 内容' };
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  } catch {
    return { valid: false, code: 'MALFORMED_JWT', reason: 'JWT Header 或 Payload JSON 解码失败' };
  }

  if (!isPlainObject(header)) {
    return { valid: false, code: 'MALFORMED_JWT_HEADER', reason: 'JWT Header 必须是非空 JSON 对象' };
  }

  if (header.alg !== 'PS256') {
    return {
      valid: false,
      code: 'UNSUPPORTED_JWT_ALG',
      reason: `仅允许 PS256 算法，拒绝 alg=${String(header.alg ?? 'missing')}`,
    };
  }

  if (header.typ !== 'JWT') {
    return {
      valid: false,
      code: 'INVALID_JWT_TYP',
      reason: `JWT typ 必须为 JWT，收到 ${String(header.typ ?? 'missing')}`,
    };
  }

  if (!isPlainObject(payload)) {
    return {
      valid: false,
      code: 'MALFORMED_JWT_PAYLOAD',
      reason: 'JWT Payload 必须是非空 JSON 对象',
    };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigBuf;
  try {
    sigBuf = base64UrlDecode(parts[2]);
  } catch {
    return { valid: false, code: 'INVALID_SIGNATURE', reason: 'JWT 签名段 Base64URL 无效' };
  }

  let sigOk = false;
  try {
    sigOk = crypto.verify(
      'sha256',
      Buffer.from(signingInput, 'utf8'),
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: PS256_SALT_LENGTH,
      },
      sigBuf,
    );
  } catch {
    sigOk = false;
  }

  if (!sigOk) {
    return { valid: false, code: 'INVALID_SIGNATURE', reason: 'PS256 签名验签未通过' };
  }

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return { valid: false, code: 'INVALID_JWT_CLAIMS', reason: 'JWT exp 必须是有限数值' };
  }
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
    return { valid: false, code: 'INVALID_JWT_CLAIMS', reason: 'JWT iat 必须是有限数值' };
  }
  if (payload.exp <= payload.iat) {
    return { valid: false, code: 'INVALID_JWT_CLAIMS', reason: 'JWT exp 必须大于 iat' };
  }
  if (typeof payload.aud !== 'string' || !payload.aud.trim()) {
    return { valid: false, code: 'INVALID_JWT_CLAIMS', reason: 'JWT aud 必须是非空字符串' };
  }
  if (typeof payload.iss !== 'string' || !payload.iss.trim()) {
    return { valid: false, code: 'INVALID_JWT_CLAIMS', reason: 'JWT iss 必须是非空字符串' };
  }

  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const skew =
    typeof options.clockSkewSeconds === 'number' && Number.isFinite(options.clockSkewSeconds)
      ? options.clockSkewSeconds
      : 5;

  if (nowSec >= payload.exp + skew) {
    return { valid: false, code: 'JWT_EXPIRED', reason: 'JWT 已过期' };
  }
  if (payload.iat - skew > nowSec) {
    return { valid: false, code: 'JWT_NOT_YET_VALID', reason: 'JWT 签发时间晚于当前时间' };
  }
  if (options.expectedAudience && payload.aud !== options.expectedAudience) {
    return { valid: false, code: 'INVALID_AUDIENCE', reason: `JWT aud 不匹配: ${payload.aud}` };
  }
  if (options.expectedIssuer && payload.iss !== options.expectedIssuer) {
    return { valid: false, code: 'INVALID_ISSUER', reason: `JWT iss 不匹配: ${payload.iss}` };
  }
  if (options.expectedKid && header.kid !== options.expectedKid) {
    return { valid: false, code: 'INVALID_KID', reason: `JWT kid 不匹配: ${header.kid}` };
  }

  return { valid: true, header, payload };
}

/**
 * Truncates text safely to fit Huawei Push Kit notification payload limits and strips secrets.
 * @param {string} value
 * @param {number} maxLen
 * @returns {string}
 */
function sanitizeNotificationText(value, maxLen) {
  const cleaned = redactText(String(value ?? ''))
    .replace(/\r\n/g, '\n')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Validates and extracts a safe PR number and normalized PR URL from an external PR link.
 * Rejects non-HTTP(S), embedded credentials, control characters, and malformed PR numbers.
 *
 * @param {string | undefined} prUrl
 * @returns {{ prNumber: string, safePrUrl: string } | null}
 */
function parseSafePrTarget(prUrl) {
  if (typeof prUrl !== 'string') return null;
  const trimmed = prUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  const match = parsed.pathname.match(/\/(?:pull|pulls|merge_requests)\/(\d{1,16})(?:\/|$)/i);
  if (!match) return null;
  const prNumber = match[1];
  const numeric = Number(prNumber);
  if (!Number.isSafeInteger(numeric) || numeric < 1) return null;

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    prNumber,
    safePrUrl: `${parsed.origin}${cleanPath}`,
  };
}

/**
 * Checks whether a session ID is safe to embed in a single route segment.
 * @param {string | undefined} sessionId
 * @returns {string | null}
 */
function normalizeSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SESSION_ID_LENGTH ||
    hasControlChars(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Strictly validates `hostId` for inclusion in clickAction URI and data payload (P1-02).
 * NEVER silently coerces invalid, whitespace-only, or overlong host IDs to empty string:
 * rejects immediately with `SecurityError('INVALID_HOST_ID')`.
 *
 * @param {unknown} hostId
 * @param {{ requireHostId?: boolean, context?: string }} [options]
 * @returns {string}
 */
function resolveValidatedHostId(hostId, options = {}) {
  if (hostId === undefined || hostId === null || hostId === '') {
    if (options.requireHostId) {
      throw new SecurityError(
        'MISSING_HOST_ID',
        `${options.context || 'clickAction.hostId'} 不能为空`,
        { context: options.context || 'clickAction.hostId' },
      );
    }
    return '';
  }
  return assertValidHostId(hostId, options.context || 'clickAction.hostId');
}

/**
 * Validates any `hostId` query parameter already embedded in an explicit `uri` / `route`
 * and fails closed on empty, invalid, or conflicting values (P1-02).
 *
 * @param {string} target
 * @param {string} expectedHostId
 */
function assertEmbeddedHostIdConsistent(target, expectedHostId) {
  const qIdx = target.indexOf('?');
  if (qIdx < 0) return;
  const params = new URLSearchParams(target.slice(qIdx + 1));
  for (const [key, rawVal] of params.entries()) {
    if (key.toLowerCase() !== 'hostid') continue;
    const validEmbedded = assertValidHostId(rawVal, 'clickAction.uri.hostId');
    if (expectedHostId && validEmbedded !== expectedHostId) {
      throw new SecurityError(
        'HOST_ID_CONFLICT',
        `通知路由内嵌 hostId（${validEmbedded}）与当前主机 hostId（${expectedHostId}）冲突`,
        { embeddedHostId: validEmbedded, expectedHostId },
      );
    }
  }
}

/**
 * Appends query parameters to a route or `ao://` URI without duplicating existing keys.
 *
 * @param {string} base
 * @param {Array<[string, string]>} pairs
 * @returns {string}
 */
function appendSafeQueryParams(base, pairs) {
  const validPairs = pairs.filter(([, value]) => Boolean(value));
  if (validPairs.length === 0) return base;

  const qIdx = base.indexOf('?');
  const pathPart = qIdx >= 0 ? base.slice(0, qIdx) : base;
  const existingQuery = qIdx >= 0 ? base.slice(qIdx + 1) : '';
  const existingParams = new URLSearchParams(existingQuery);
  const existingLowerKeys = new Set();
  for (const key of existingParams.keys()) {
    existingLowerKeys.add(key.toLowerCase());
  }

  const encodedParts = [];
  if (existingQuery) {
    encodedParts.push(existingQuery);
  }
  for (const [key, value] of validPairs) {
    if (existingLowerKeys.has(key.toLowerCase())) continue;
    existingLowerKeys.add(key.toLowerCase());
    encodedParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }

  return encodedParts.length > 0 ? `${pathPart}?${encodedParts.join('&')}` : pathPart;
}

/**
 * Builds the `clickAction` payload matching M4-A / M4-R1 `EntryAbility.ets`,
 * `pendingDeepLink.ts`, `App.tsx`, and `PrsReviewsFeatureEntry.tsx`:
 * - Preserves `target.kind` (`pr` vs `session`).
 * - PR notifications build `ao://prs/<num>?hostId=...&sessionId=...&prUrl=...` from validated `prUrl` + source session.
 * - Session / approval / notification routes attach `?hostId=<encodedHostId>` directly on `clickAction.uri`
 *   and `data.route` while also keeping `data.hostId` so multi-host clicks never land on the wrong host.
 *
 * @param {{
 *   id?: string,
 *   notificationId?: string,
 *   type?: string,
 *   targetKind?: string,
 *   target?: { kind?: string, sessionId?: string, prUrl?: string } | null,
 *   sessionId?: string,
 *   prUrl?: string,
 *   hostId?: string,
 *   uri?: string,
 *   route?: string,
 * }} notification
 * @param {string} [hostId]
 * @param {{ requireHostId?: boolean }} [options]
 */
export function buildClickAction(notification, hostId = '', options = {}) {
  const targetObj = isPlainObject(notification?.target) ? notification.target : null;
  const rawKind =
    (typeof notification?.targetKind === 'string' && notification.targetKind.trim().toLowerCase()) ||
    (targetObj && typeof targetObj.kind === 'string' && targetObj.kind.trim().toLowerCase()) ||
    '';
  const targetKind = rawKind === 'pr' || rawKind === 'session' ? rawKind : '';

  const safeSessionId = normalizeSafeSessionId(
    notification?.sessionId || (targetObj && typeof targetObj.sessionId === 'string' ? targetObj.sessionId : ''),
  );
  const rawPrUrl =
    (typeof notification?.prUrl === 'string' && notification.prUrl.trim()) ||
    (targetObj && typeof targetObj.prUrl === 'string' && targetObj.prUrl.trim()) ||
    '';
  const parsedPr = parseSafePrTarget(rawPrUrl);
  // P1-02: strictly validate hostId (never silently coerce invalid/overlong hostId to empty string!)
  const rawHostIdInput =
    hostId !== undefined && hostId !== null && hostId !== ''
      ? hostId
      : notification?.hostId !== undefined && notification?.hostId !== null && notification?.hostId !== ''
        ? notification.hostId
        : hostId;
  const safeHostId = resolveValidatedHostId(rawHostIdInput, {
    requireHostId: Boolean(options.requireHostId),
    context: 'clickAction.hostId',
  });
  const notifType = typeof notification?.type === 'string' ? notification.type.trim() : '';
  const notificationId = String(notification?.notificationId ?? notification?.id ?? '').trim();

  let uri;
  let route;

  if (
    typeof notification?.uri === 'string' &&
    /^ao:\/\/[A-Za-z0-9._~/?=&%-]+$/i.test(notification.uri.trim()) &&
    !notification.uri.includes('..')
  ) {
    assertEmbeddedHostIdConsistent(notification.uri.trim(), safeHostId);
    uri = appendSafeQueryParams(notification.uri.trim(), [['hostId', safeHostId]]);
    const withoutScheme = uri.replace(/^ao:\/\//i, '');
    route = `/${withoutScheme.replace(/^\/+/, '')}`;
  } else if (
    typeof notification?.route === 'string' &&
    /^\/[A-Za-z0-9._~/?=&%-]+$/.test(notification.route.trim()) &&
    !notification.route.includes('..') &&
    !notification.route.startsWith('//')
  ) {
    assertEmbeddedHostIdConsistent(notification.route.trim(), safeHostId);
    route = appendSafeQueryParams(notification.route.trim(), [['hostId', safeHostId]]);
    uri = `ao://${route.slice(1)}`;
  } else if (targetKind === 'pr' && parsedPr) {
    // P2-12: honor server-specified PR target using validated prUrl + source sessionId for disambiguation.
    route = appendSafeQueryParams(`/prs/${parsedPr.prNumber}`, [
      ['hostId', safeHostId],
      ['sessionId', safeSessionId || ''],
      ['prUrl', parsedPr.safePrUrl],
    ]);
    uri = `ao://${route.slice(1)}`;
  } else if (safeSessionId) {
    const encoded = encodeURIComponent(safeSessionId);
    route = appendSafeQueryParams(`/sessions/${encoded}`, [['hostId', safeHostId]]);
    uri = `ao://${route.slice(1)}`;
  } else if (notifType === 'needs_input' || notifType === 'approval') {
    route = appendSafeQueryParams('/approvals', [['hostId', safeHostId]]);
    uri = `ao://${route.slice(1)}`;
  } else if (parsedPr) {
    route = appendSafeQueryParams(`/prs/${parsedPr.prNumber}`, [
      ['hostId', safeHostId],
      ['prUrl', parsedPr.safePrUrl],
    ]);
    uri = `ao://${route.slice(1)}`;
  } else {
    route = appendSafeQueryParams('/notifications', [['hostId', safeHostId]]);
    uri = `ao://${route.slice(1)}`;
  }

  return {
    actionType: 1,
    uri,
    data: {
      route,
      sessionId: safeSessionId || '',
      notificationId,
      type: notifType,
      hostId: safeHostId,
    },
  };
}

/**
 * Builds the Huawei Push Kit v3 REST request body.
 *
 * @param {{
 *   id?: string,
 *   notificationId?: string,
 *   type?: string,
 *   targetKind?: string,
 *   target?: { kind?: string, sessionId?: string, prUrl?: string } | null,
 *   title: string,
 *   body: string,
 *   sessionId?: string,
 *   prUrl?: string,
 *   uri?: string,
 *   route?: string,
 * }} notification
 * @param {{
 *   tokens: string[],
 *   category?: string,
 *   testMessage?: boolean,
 *   ttl?: number,
 *   hostId?: string,
 * }} options
 */
export function buildHuaweiPushPayload(notification, options) {
  const categoryRaw =
    typeof options.category === 'string' && options.category.trim()
      ? options.category.trim().toUpperCase()
      : DEFAULT_PUSH_CATEGORY;
  if (!/^[A-Z0-9_]{2,40}$/.test(categoryRaw)) {
    throw new Error(`非法的 Huawei Push category: "${categoryRaw}"`);
  }

  const testMessage = options.testMessage !== undefined ? Boolean(options.testMessage) : true;
  const rawTtl = options.ttl !== undefined ? Number(options.ttl) : DEFAULT_PUSH_TTL_SECONDS;
  const ttl = Number.isFinite(rawTtl)
    ? Math.min(Math.max(1, Math.trunc(rawTtl)), MAX_PUSH_TTL_SECONDS)
    : DEFAULT_PUSH_TTL_SECONDS;

  const dedupedTokens = Array.from(
    new Set(
      (Array.isArray(options.tokens) ? options.tokens : [])
        .map((t) => String(t ?? '').trim())
        .filter(Boolean),
    ),
  );

  if (dedupedTokens.length === 0) {
    throw new Error('Huawei Push Kit 目标 pushTokens 不能为空');
  }

  const title = sanitizeNotificationText(notification.title || 'AO 通知', MAX_TITLE_CHARS);
  const body = sanitizeNotificationText(
    notification.body || '点击打开 AO 鸿蒙客户端查看详情',
    MAX_BODY_CHARS,
  );
  const clickAction = buildClickAction(notification, options.hostId);

  return {
    payload: {
      notification: {
        category: categoryRaw,
        title,
        body,
        clickAction,
      },
    },
    target: {
      token: dedupedTokens,
    },
    pushOptions: {
      testMessage,
      ttl,
    },
  };
}

/**
 * Official Huawei Push Kit v3 scenariozed API response code diagnostics (P2-09 & P2-11).
 */
const HUAWEI_CODE_DIAGNOSTICS = {
  '80000000': {
    ok: true,
    deliveryState: 'success',
    delivered: true,
    status: 'success',
    diagnosis: '推送投递成功（华为 Push Kit 已接收消息）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80100000': {
    // P2-11: partial success is NOT full success — never whitewash to 80000000/ok=true.
    ok: false,
    deliveryState: 'partial_success',
    delivered: true,
    status: 'partial_success',
    diagnosis: '部分目标 Token 投递成功，部分 Token 非法或已过期，请核对失败数与脱敏设备标识',
    invalidToken: true,
    quotaExceeded: false,
    retryable: false,
  },
  '80100001': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_parameter',
    diagnosis: '请求参数不合法，请检查 category、clickAction 与 payload 字段格式',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80100002': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_token_count',
    diagnosis: '目标 Token 数量为空或超过单次上限（testMessage=true 单次最多 10 个）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80100003': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_message_structure',
    diagnosis: '消息体 JSON 结构不符合 Huawei Push Kit v3 规范',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80100004': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_ttl',
    diagnosis: 'pushOptions.ttl 参数无效（合法范围为 1 ~ 1296000 秒）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80100013': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_push_type',
    diagnosis: 'push-type 请求头值非法或与通知消息体不匹配（普通通知应为 0）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80200001': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'auth_failed',
    diagnosis:
      'JWT 鉴权失败，请确认使用 PS256（非 RS256）且服务账号 key_id/sub_account/private_key 与 AGC 项目一致',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80200005': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'jwt_expired',
    diagnosis: 'Bearer JWT 已过期（80200005），已自动清空本地缓存并重签重试（请检查本机系统时钟同步）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: true,
  },
  '80200003': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'jwt_expired',
    diagnosis: 'OAuth/JWT 令牌已过期（80200003 兼容），已自动清空本地缓存并重签重试（请检查系统时钟）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: true,
  },
  '80300002': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'permission_denied',
    diagnosis: '当前项目未开通 Push Kit 权限或服务账号缺少推送权限，请在 AGC 项目设置核验',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80300007': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'invalid_push_token',
    diagnosis: '手机 Push Token 无效或已失效，请在手机端 AO 设置页重新获取 Push Token 并更新配置文件',
    invalidToken: true,
    quotaExceeded: false,
    retryable: false,
  },
  '80300008': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'payload_too_large',
    diagnosis: '推送消息体超过华为 Push Kit 4KB 大小上限',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80300010': {
    // P2-09: official v3 80300010 is token count exceeded per request (NOT daily quota).
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'token_count_exceeded',
    diagnosis: '单次请求目标 Push Token 数量超过华为 Push Kit 上限（80300010），请减少单批 Token 数',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '80300029': {
    // P2-09: official Huawei Push Kit v3 80300029 = test message requests too frequent (rate limited, retryable with backoff).
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'test_rate_limited',
    diagnosis:
      '测试消息（pushOptions.testMessage=true）请求过于频繁触发流控（80300029），保留任务并按流控退避稍后重试',
    invalidToken: false,
    quotaExceeded: false,
    rateLimited: true,
    retryable: true,
  },
  '80300030': {
    // P2-09: official v3 80300030 is test message per-request token count exceeded (max 10).
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'test_token_count_exceeded',
    diagnosis:
      '测试消息（pushOptions.testMessage=true）单次目标 Token 数量超限（80300030，单次最多 10 个）',
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
  },
  '256': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'test_quota_exceeded',
    diagnosis:
      '测试消息（pushOptions.testMessage=true）当日 1000 条/项目配额已超限（256），请次日重试或申请正式自分类权益',
    invalidToken: false,
    quotaExceeded: true,
    retryable: false,
  },
  '80300015': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'test_quota_exceeded',
    diagnosis: '测试消息配额超限（80300015），请次日重试或减少高频通知',
    invalidToken: false,
    quotaExceeded: true,
    retryable: false,
  },
  '81000001': {
    ok: false,
    deliveryState: 'failed',
    delivered: false,
    status: 'server_error',
    diagnosis: '华为 Push 服务端内部错误，可稍后重试',
    invalidToken: false,
    quotaExceeded: false,
    retryable: true,
  },
};

/**
 * Parses `Retry-After` header (seconds or HTTP-date) for Huawei HTTP 429 / 80300029 backoff.
 * @param {string | null | undefined} headerValue
 * @param {number} nowMs
 * @returns {number | null}
 */
function parseHuaweiRetryAfterMs(headerValue, nowMs) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return null;
    return Math.min(Math.ceil(secs * 1000), MAX_HUAWEI_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.min(Math.max(0, dateMs - nowMs), MAX_HUAWEI_RETRY_AFTER_MS);
}

/**
 * Parses Huawei `80100000` partial-success detail JSON from `payload.msg` without leaking raw tokens (N07).
 * Supports BOTH:
 * - flat arrays (`illegal_tokens: [...]`, `illegalTokens: [...]`)
 * - official v3 reason-grouped objects (`illegalTokens: { invalid: [...], expired: [...] }`, `illegal_tokens: { ... }`)
 *
 * @param {unknown} rawMsg
 * @param {number} tokenCount
 */
export function parsePartialSuccessDetails(rawMsg, tokenCount) {
  let detailObj = null;
  if (typeof rawMsg === 'string' && rawMsg.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (isPlainObject(parsed)) detailObj = parsed;
    } catch {
      detailObj = null;
    }
  } else if (isPlainObject(rawMsg)) {
    detailObj = rawMsg;
  }

  /** @type {Set<string>} */
  const uniqueRawTokens = new Set();
  /** @type {Record<string, string[]>} */
  const failedMaskedTokensByReason = {};

  const collectSource = (source) => {
    if (!source) return;
    if (Array.isArray(source)) {
      for (const item of source) {
        if (typeof item === 'string' && item.trim()) {
          uniqueRawTokens.add(item.trim());
        }
      }
      return;
    }
    if (isPlainObject(source)) {
      for (const [reasonKey, bucket] of Object.entries(source)) {
        const cleanReason = String(reasonKey || '').trim() || 'unknown';
        const items = Array.isArray(bucket)
          ? bucket
          : typeof bucket === 'string'
            ? [bucket]
            : [];
        const maskedForReason = [];
        for (const item of items) {
          if (typeof item === 'string' && item.trim()) {
            const trimmedToken = item.trim();
            uniqueRawTokens.add(trimmedToken);
            const masked = maskPushToken(trimmedToken);
            if (!maskedForReason.includes(masked)) {
              maskedForReason.push(masked);
            }
          }
        }
        if (maskedForReason.length > 0) {
          failedMaskedTokensByReason[cleanReason] = failedMaskedTokensByReason[cleanReason]
            ? Array.from(new Set([...failedMaskedTokensByReason[cleanReason], ...maskedForReason]))
            : maskedForReason;
        }
      }
    }
  };

  collectSource(detailObj?.illegal_tokens);
  collectSource(detailObj?.illegalTokens);

  const failedMaskedTokens = Array.from(uniqueRawTokens).map(maskPushToken);

  const parsedSuccess =
    typeof detailObj?.success === 'number' && Number.isFinite(detailObj.success) && detailObj.success >= 0
      ? Math.trunc(detailObj.success)
      : null;
  const parsedFailure =
    typeof detailObj?.failure === 'number' && Number.isFinite(detailObj.failure) && detailObj.failure >= 0
      ? Math.trunc(detailObj.failure)
      : null;

  let failedCount;
  if (parsedFailure !== null) {
    failedCount = parsedFailure;
  } else if (failedMaskedTokens.length > 0) {
    failedCount = failedMaskedTokens.length;
  } else {
    failedCount = tokenCount > 0 ? 1 : 0;
  }

  let succeededCount;
  if (parsedSuccess !== null) {
    succeededCount = parsedSuccess;
  } else {
    succeededCount = Math.max(0, tokenCount - failedCount);
  }

  return { succeededCount, failedCount, failedMaskedTokens, failedMaskedTokensByReason };
}

/**
 * Parses a Huawei Push Kit v3 HTTP response into a clear structured diagnostic object.
 *
 * @param {{ httpStatus: number, payload?: Record<string, unknown> | null, rawText?: string, tokenCount?: number, maskedTokens?: string[] }} input
 */
export function diagnoseHuaweiPushResponse({
  httpStatus,
  payload = null,
  rawText = '',
  tokenCount = 0,
  maskedTokens = [],
}) {
  const code =
    payload && (typeof payload.code === 'string' || typeof payload.code === 'number')
      ? String(payload.code).trim()
      : '';
  const rawMsgValue = payload?.msg;
  const msg =
    typeof rawMsgValue === 'string'
      ? redactText(rawMsgValue)
      : rawText
        ? redactText(rawText).slice(0, 200)
        : '';
  const requestId =
    payload && typeof payload.requestId === 'string' ? payload.requestId.trim() : '';

  if (code && HUAWEI_CODE_DIAGNOSTICS[code]) {
    const info = HUAWEI_CODE_DIAGNOSTICS[code];
    const httpOk = httpStatus >= 200 && httpStatus < 300;
    const isPartial = info.deliveryState === 'partial_success' && httpOk;
    const isFullSuccess = info.deliveryState === 'success' && httpOk;

    let succeededCount = 0;
    let failedCount = tokenCount;
    /** @type {string[]} */
    let failedMaskedTokens = [];
    /** @type {Record<string, string[]>} */
    let failedMaskedTokensByReason = {};

    if (isFullSuccess) {
      succeededCount = tokenCount;
      failedCount = 0;
      failedMaskedTokens = [];
    } else if (isPartial) {
      const partial = parsePartialSuccessDetails(rawMsgValue, tokenCount);
      succeededCount = partial.succeededCount;
      failedCount = partial.failedCount;
      failedMaskedTokens = partial.failedMaskedTokens;
      failedMaskedTokensByReason = partial.failedMaskedTokensByReason;
    } else {
      succeededCount = 0;
      failedCount = tokenCount;
      failedMaskedTokens = [...maskedTokens];
    }

    const safeMsg = isPartial
      ? `success=${succeededCount}, failure=${failedCount}${failedMaskedTokens.length ? `, illegal_tokens=${failedMaskedTokens.join(',')}` : ''}`
      : msg;

    return {
      ok: isFullSuccess,
      delivered: isFullSuccess || isPartial,
      partialDelivered: isPartial,
      deliveryState: isFullSuccess ? 'success' : isPartial ? 'partial_success' : 'failed',
      httpStatus,
      code,
      msg: safeMsg,
      requestId,
      status: isPartial ? 'partial_success' : info.status,
      diagnosis: isPartial
        ? `部分目标 Token 投递成功（成功 ${succeededCount} / 失败 ${failedCount}），请核对失效的手机 Push Token`
        : info.diagnosis,
      invalidToken: info.invalidToken,
      quotaExceeded: info.quotaExceeded,
      rateLimited: Boolean(info.rateLimited),
      retryable: info.retryable,
      succeededCount,
      failedCount,
      failedMaskedTokens,
      ...(Object.keys(failedMaskedTokensByReason).length > 0 ? { failedMaskedTokensByReason } : {}),
    };
  }

  if (httpStatus === 401) {
    return {
      ok: false,
      delivered: false,
      deliveryState: 'failed',
      httpStatus,
      code: code || 'HTTP_401',
      msg,
      requestId,
      status: 'auth_failed',
      diagnosis: 'HTTP 401 鉴权失败，请核对 PS256 JWT 签发与服务账号配置',
      invalidToken: false,
      quotaExceeded: false,
      retryable: false,
      succeededCount: 0,
      failedCount: tokenCount,
      failedMaskedTokens: [...maskedTokens],
    };
  }

  if (httpStatus === 403) {
    return {
      ok: false,
      delivered: false,
      deliveryState: 'failed',
      httpStatus,
      code: code || 'HTTP_403',
      msg,
      requestId,
      status: 'permission_denied',
      diagnosis: 'HTTP 403 拒绝访问，请确认 AGC Push Kit 权益与服务账号权限已开通',
      invalidToken: false,
      quotaExceeded: false,
      retryable: false,
      succeededCount: 0,
      failedCount: tokenCount,
      failedMaskedTokens: [...maskedTokens],
    };
  }

  if (httpStatus === 429) {
    return {
      ok: false,
      delivered: false,
      deliveryState: 'failed',
      httpStatus,
      code: code || 'HTTP_429',
      msg,
      requestId,
      status: 'rate_limited',
      diagnosis: 'HTTP 429 华为推送接口触发限流，请稍后重试',
      invalidToken: false,
      quotaExceeded: false,
      rateLimited: true,
      retryable: true,
      succeededCount: 0,
      failedCount: tokenCount,
      failedMaskedTokens: [...maskedTokens],
    };
  }

  if (httpStatus >= 500) {
    return {
      ok: false,
      delivered: false,
      deliveryState: 'failed',
      httpStatus,
      code: code || `HTTP_${httpStatus}`,
      msg,
      requestId,
      status: 'server_error',
      diagnosis: `华为推送服务暂时不可用 (HTTP ${httpStatus})，可稍后重试`,
      invalidToken: false,
      quotaExceeded: false,
      retryable: true,
      succeededCount: 0,
      failedCount: tokenCount,
      failedMaskedTokens: [...maskedTokens],
    };
  }

  return {
    ok: false,
    delivered: false,
    deliveryState: 'failed',
    httpStatus,
    code: code || `HTTP_${httpStatus}`,
    msg,
    requestId,
    status: 'unknown_error',
    diagnosis: `华为 Push Kit 返回未识别错误 (HTTP ${httpStatus}, code=${code || 'unknown'})`,
    invalidToken: false,
    quotaExceeded: false,
    retryable: false,
    succeededCount: 0,
    failedCount: tokenCount,
    failedMaskedTokens: [...maskedTokens],
  };
}

/**
 * Huawei Push Kit v3 client with built-in 50-minute PS256 JWT caching and strict URL guardrails.
 */
export class HuaweiPushClient {
  /**
   * @param {{
   *   serviceAccount: ReturnType<typeof parseServiceAccount> | Record<string, unknown> | string,
   *   pushTokens?: string[],
   *   category?: string,
   *   testMessage?: boolean,
   *   ttl?: number,
   *   hostId?: string,
   *   jwtCacheTtlMs?: number,
   *   jwtTtlSeconds?: number,
   *   timeoutMs?: number,
   *   endpointOrigin?: string,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   *   logger?: { info: Function, warn: Function, error: Function },
   * }} options
   */
  constructor(options) {
    if (!options || !options.serviceAccount) {
      throw new Error('HuaweiPushClient 缺少 serviceAccount 配置');
    }
    this.serviceAccount =
      options.serviceAccount &&
      typeof options.serviceAccount === 'object' &&
      'privateKeyObject' in options.serviceAccount
        ? options.serviceAccount
        : parseServiceAccount(options.serviceAccount);

    if (
      this.serviceAccount.audience !== undefined &&
      this.serviceAccount.audience !== HUAWEI_OAUTH_AUDIENCE
    ) {
      throw new SecurityError(
        'INVALID_HUAWEI_AUDIENCE',
        `HuaweiPushClient 仅允许官方 JWT audience ${HUAWEI_OAUTH_AUDIENCE}`,
      );
    }
    if (
      options.jwtTtlSeconds !== undefined &&
      options.jwtTtlSeconds !== DEFAULT_JWT_TTL_SECONDS
    ) {
      throw new SecurityError(
        'INVALID_JWT_TTL',
        `HuaweiPushClient 生产签发 JWT 有效期必须固定为 ${DEFAULT_JWT_TTL_SECONDS} 秒`,
      );
    }

    this.channelId = 'huawei_push';
    this.pushTokens = Array.isArray(options.pushTokens)
      ? options.pushTokens.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [];
    this.category = options.category || DEFAULT_PUSH_CATEGORY;
    this.testMessage = options.testMessage !== undefined ? Boolean(options.testMessage) : true;
    this.ttl = options.ttl !== undefined ? Number(options.ttl) : DEFAULT_PUSH_TTL_SECONDS;
    // P1-02: reject invalid or overlong hostId at construction instead of silently clearing.
    this.hostId = resolveValidatedHostId(options.hostId, {
      context: 'HuaweiPushClient.hostId',
    });
    this.jwtTtlSeconds = DEFAULT_JWT_TTL_SECONDS;
    const requestedCacheMs =
      typeof options.jwtCacheTtlMs === 'number' && options.jwtCacheTtlMs > 0
        ? options.jwtCacheTtlMs
        : DEFAULT_JWT_CACHE_TTL_MS;
    const maxSafeCacheMs = Math.max(1000, this.jwtTtlSeconds * 1000 - 60_000);
    this.jwtCacheTtlMs = Math.min(requestedCacheMs, maxSafeCacheMs);
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.logger = options.logger || null;

    const origin = (options.endpointOrigin || HUAWEI_PUSH_ORIGIN).replace(/\/+$/, '');
    this.endpointUrl = `${origin}/v3/${encodeURIComponent(this.serviceAccount.projectId)}/messages:send`;
    // Always enforce strict Huawei HTTPS official domain guardrail at construction time.
    assertHuaweiPushUrl(this.endpointUrl, { requireV3MessagesSend: true });

    /** @type {{ token: string, issuedAtMs: number, expiresAtMs: number } | null} */
    this._cachedJwt = null;
  }

  /**
   * P1-09: a HuaweiPushClient with zero configured Push Tokens is NOT an active delivery
   * channel and MUST NOT be dispatched by PushRelayEngine to permanently delete deliveries
   * with `NO_PUSH_TOKENS`.
   */
  isActive() {
    return this.pushTokens.length > 0;
  }

  /**
   * Hot-updates the in-memory target Push Token list without restarting the Sidecar.
   * Deduplicates, trims, and strips empty or placeholder entries.
   *
   * @param {string[]} tokens
   * @returns {string[]}
   */
  setPushTokens(tokens) {
    const next = Array.from(
      new Set(
        (Array.isArray(tokens) ? tokens : [])
          .map((t) => String(t ?? '').trim())
          .filter((t) => Boolean(t) && !t.includes('<PASTE_')),
      ),
    );
    this.pushTokens = next;
    return [...this.pushTokens];
  }

  /**
   * Clears the cached PS256 JWT (e.g. after 80200005 / 80200003 token expired).
   */
  invalidateJwtCache() {
    this._cachedJwt = null;
  }

  /**
   * Returns a cached PS256 Bearer JWT (50-minute default reuse) or signs a fresh one.
   * @param {{ forceRefresh?: boolean }} [options]
   * @returns {{ token: string, cached: boolean, issuedAtMs: number, expiresAtMs: number }}
   */
  getAuthJwt(options = {}) {
    const nowMs = this.nowFn();
    if (!options.forceRefresh && this._cachedJwt && nowMs < this._cachedJwt.expiresAtMs) {
      return {
        token: this._cachedJwt.token,
        cached: true,
        issuedAtMs: this._cachedJwt.issuedAtMs,
        expiresAtMs: this._cachedJwt.expiresAtMs,
      };
    }

    const signed = signHuaweiPushJwt(this.serviceAccount, {
      nowMs,
      ttlSeconds: DEFAULT_JWT_TTL_SECONDS,
    });
    this._cachedJwt = {
      token: signed.token,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + this.jwtCacheTtlMs,
    };
    return {
      token: signed.token,
      cached: false,
      issuedAtMs: this._cachedJwt.issuedAtMs,
      expiresAtMs: this._cachedJwt.expiresAtMs,
    };
  }

  /**
   * Sends a notification via Huawei Push Kit v3 (`push-type: 0`).
   * Automatically chunks tokens when `testMessage === true` (>10 tokens) and preserves
   * three-state (`success` / `partial_success` / `failed`) aggregation across batches (P2-11).
   *
   * @param {{
   *   id?: string,
   *   notificationId?: string,
   *   type?: string,
   *   targetKind?: string,
   *   target?: { kind?: string, sessionId?: string, prUrl?: string } | null,
   *   title: string,
   *   body: string,
   *   sessionId?: string,
   *   prUrl?: string,
   *   uri?: string,
   *   route?: string,
   * }} notification
   * @param {{
   *   tokens?: string[],
   *   targetTokenHashes?: string[],
   *   category?: string,
   *   testMessage?: boolean,
   *   ttl?: number,
   *   hostId?: string,
   *   signal?: AbortSignal | null,
   * }} [overrides]
   */
  async sendNotification(notification, overrides = {}) {
    // Re-assert official HTTPS URL right before dispatch as defense-in-depth.
    assertHuaweiPushUrl(this.endpointUrl, { requireV3MessagesSend: true });

    // P1-02: validate hostId BEFORE chunking or network calls (never silently clear invalid/overlong hostId).
    const effectiveHostId = resolveValidatedHostId(
      overrides.hostId !== undefined ? overrides.hostId : this.hostId,
      { context: 'HuaweiPushClient.sendNotification.hostId' },
    );

    const baseTokens = Array.from(
      new Set(
        (overrides.tokens ?? this.pushTokens)
          .map((t) => String(t ?? '').trim())
          .filter(Boolean),
      ),
    );
    if (baseTokens.length === 0) {
      return {
        ok: false,
        delivered: false,
        partialDelivered: false,
        deliveryState: 'failed',
        channel: 'huawei_push',
        status: 'no_tokens',
        code: 'NO_PUSH_TOKENS',
        diagnosis: '未配置任何华为手机 Push Token，跳过推送',
        invalidToken: false,
        quotaExceeded: false,
        rateLimited: false,
        retryable: false,
        retryableTokenHashes: [],
        retryableCount: 0,
        retryableMaskedTokens: [],
        tokenCount: 0,
        succeededCount: 0,
        failedCount: 0,
        failedMaskedTokens: [],
      };
    }

    // N03: when retrying a previously partially-failed multi-batch push, send ONLY to the
    // still-retryable subset identified by `targetTokenHashes` (never re-push succeeded devices!).
    let tokens = baseTokens;
    if (Array.isArray(overrides.targetTokenHashes) && overrides.targetTokenHashes.length > 0) {
      const targetSet = new Set(
        overrides.targetTokenHashes
          .filter((h) => typeof h === 'string' && h.trim())
          .map((h) => h.trim()),
      );
      tokens = baseTokens.filter((t) => targetSet.has(hashPushToken(t)));
      if (tokens.length === 0) {
        return {
          ok: true,
          delivered: true,
          partialDelivered: false,
          deliveryState: 'success',
          channel: 'huawei_push',
          httpStatus: 200,
          code: 'RETRY_TARGETS_REMOVED',
          status: 'retry_targets_removed',
          diagnosis: '先前待重试的设备 Push Token 已不在当前配置中，跳过重试',
          invalidToken: false,
          quotaExceeded: false,
          rateLimited: false,
          retryable: false,
          retryableTokenHashes: [],
          retryableCount: 0,
          retryableMaskedTokens: [],
          tokenCount: 0,
          succeededCount: 0,
          failedCount: 0,
          failedMaskedTokens: [],
        };
      }
    }

    const testMessage =
      overrides.testMessage !== undefined ? Boolean(overrides.testMessage) : this.testMessage;
    const chunkSize = testMessage ? MAX_TEST_MESSAGE_TOKENS : 500;
    const chunks = [];
    for (let i = 0; i < tokens.length; i += chunkSize) {
      chunks.push(tokens.slice(i, i + chunkSize));
    }

    const parentSignal = overrides.signal || null;
    /** @type {Array<{ result: any, chunkTokens: string[] }>} */
    const batchRecords = [];

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx];
      // P2-06: check lifecycle AbortSignal BEFORE every single batch so stop() cancels remaining chunks immediately!
      if (parentSignal?.aborted) {
        for (let remIdx = idx; remIdx < chunks.length; remIdx += 1) {
          const remChunk = chunks[remIdx];
          const remMasked = remChunk.map(maskPushToken);
          const remHashes = remChunk.map(hashPushToken);
          batchRecords.push({
            chunkTokens: remChunk,
            result: {
              ok: false,
              delivered: false,
              partialDelivered: false,
              deliveryState: 'failed',
              channel: 'huawei_push',
              httpStatus: 0,
              code: 'ABORTED',
              status: 'aborted',
              diagnosis: '推送中继正在停止，已中止后续批次发送并保留待重试目标',
              invalidToken: false,
              quotaExceeded: false,
              rateLimited: false,
              retryable: true,
              aborted: true,
              retryableTokenHashes: remHashes,
              retryableCount: remHashes.length,
              retryableMaskedTokens: remMasked,
              tokenCount: remChunk.length,
              succeededCount: 0,
              failedCount: remChunk.length,
              maskedTokens: remMasked,
              failedMaskedTokens: remMasked,
            },
          });
        }
        break;
      }

      const result = await this._sendSingleChunk(notification, {
        tokens: chunk,
        category: overrides.category ?? this.category,
        testMessage,
        ttl: overrides.ttl ?? this.ttl,
        hostId: effectiveHostId,
        signal: parentSignal,
      });
      batchRecords.push({ chunkTokens: chunk, result });
    }

    const batchResults = batchRecords.map((b) => b.result);
    if (batchResults.length === 1) {
      return batchResults[0];
    }

    // P2-11 & N03: preserve three-state aggregation PLUS targeted retryable batch tracking!
    const allFullSuccess = batchResults.every((r) => r.deliveryState === 'success' && r.ok);
    const allFailed = batchResults.every((r) => r.deliveryState === 'failed' && !r.delivered);
    const anyInvalid = batchResults.some((r) => r.invalidToken);
    const anyQuota = batchResults.some((r) => r.quotaExceeded);
    const anyRateLimited = batchResults.some((r) => r.rateLimited);
    const anyAborted = batchResults.some((r) => r.aborted);
    const maxRetryAfterMs = batchResults.reduce(
      (max, r) => (typeof r.retryAfterMs === 'number' && r.retryAfterMs > max ? r.retryAfterMs : max),
      0,
    );

    /** @type {string[]} */
    const retryableTokens = [];
    for (const { chunkTokens, result } of batchRecords) {
      if (!result.ok && !result.delivered && result.retryable) {
        retryableTokens.push(...chunkTokens);
      }
    }
    const retryableTokenHashes = retryableTokens.map(hashPushToken);
    const retryableMaskedTokens = retryableTokens.map(maskPushToken);

    const succeededCount = batchResults.reduce(
      (sum, r) => sum + (typeof r.succeededCount === 'number' ? r.succeededCount : r.ok ? r.tokenCount : 0),
      0,
    );
    const failedCount = batchResults.reduce(
      (sum, r) =>
        sum + (typeof r.failedCount === 'number' ? r.failedCount : r.ok ? 0 : r.tokenCount),
      0,
    );
    const failedMaskedTokens = batchResults.flatMap((r) =>
      Array.isArray(r.failedMaskedTokens) ? r.failedMaskedTokens : [],
    );

    if (allFullSuccess) {
      return {
        ok: true,
        delivered: true,
        partialDelivered: false,
        deliveryState: 'success',
        channel: 'huawei_push',
        httpStatus: batchResults[0].httpStatus,
        code: '80000000',
        status: 'success',
        diagnosis: `分批推送全部成功（${batchResults.length} 批，共 ${tokens.length} 个 Token）`,
        invalidToken: false,
        quotaExceeded: false,
        rateLimited: false,
        retryable: false,
        retryableTokenHashes: [],
        retryableCount: 0,
        retryableMaskedTokens: [],
        tokenCount: tokens.length,
        succeededCount,
        failedCount: 0,
        failedMaskedTokens: [],
        batches: batchResults,
      };
    }

    if (allFailed) {
      const firstFail = batchResults[0];
      return {
        ok: false,
        delivered: false,
        partialDelivered: false,
        deliveryState: 'failed',
        channel: 'huawei_push',
        httpStatus: firstFail.httpStatus,
        code: firstFail.code,
        status: firstFail.status,
        diagnosis: `分批推送全部失败（${batchResults.length} 批，失败 ${failedCount}/${tokens.length}）：${firstFail.diagnosis}`,
        invalidToken: anyInvalid,
        quotaExceeded: anyQuota,
        rateLimited: anyRateLimited,
        ...(maxRetryAfterMs > 0 ? { retryAfterMs: maxRetryAfterMs } : {}),
        ...(anyAborted ? { aborted: true } : {}),
        retryable: retryableTokenHashes.length > 0,
        retryableTokenHashes,
        retryableCount: retryableTokenHashes.length,
        retryableMaskedTokens,
        tokenCount: tokens.length,
        succeededCount: 0,
        failedCount,
        failedMaskedTokens,
        batches: batchResults,
      };
    }

    // N03 CRITICAL FIX: Mixed multi-batch outcome where >=1 batch succeeded (or 80100000) AND
    // >=1 OTHER batch failed with a RETRYABLE error (timeout / 5xx / 429 / 80300029 / stop abort):
    // NEVER report `delivered: true, retryable: false`! Persist and retry ONLY `retryableTokenHashes`!
    if (retryableTokenHashes.length > 0) {
      const firstRetryableFail =
        batchResults.find((r) => !r.ok && !r.delivered && r.retryable) || batchResults[0];
      return {
        ok: false,
        delivered: false,
        partialDelivered: true,
        deliveryState: 'partial_retryable',
        channel: 'huawei_push',
        httpStatus: firstRetryableFail.httpStatus,
        code: firstRetryableFail.code,
        status: 'partial_retryable',
        diagnosis: `分批推送部分成功但存在可重试失败批次（${batchResults.length} 批：已成功 ${succeededCount} / 待重试 ${retryableTokenHashes.length} / 总失败 ${failedCount}），将仅重试失败批次目标`,
        invalidToken: anyInvalid,
        quotaExceeded: anyQuota,
        rateLimited: anyRateLimited,
        ...(maxRetryAfterMs > 0 ? { retryAfterMs: maxRetryAfterMs } : {}),
        ...(anyAborted ? { aborted: true } : {}),
        retryable: true,
        retryableTokenHashes,
        retryableCount: retryableTokenHashes.length,
        retryableMaskedTokens,
        tokenCount: tokens.length,
        succeededCount,
        failedCount,
        failedMaskedTokens,
        batches: batchResults,
      };
    }

    // Permanent partial success (e.g., 80000000 + 80100000 or 80300007): zero retryable batches remain.
    // NEVER whitewash as 80000000 / success, and do NOT re-push already-succeeded devices.
    const firstNonSuccess = batchResults.find((r) => r.deliveryState !== 'success') || batchResults[0];
    return {
      ok: false,
      delivered: true,
      partialDelivered: true,
      deliveryState: 'partial_success',
      channel: 'huawei_push',
      httpStatus: firstNonSuccess.httpStatus,
      code: '80100000',
      status: 'partial_success',
      diagnosis: `分批推送部分成功（${batchResults.length} 批：成功 ${succeededCount} / 失败 ${failedCount}，共 ${tokens.length} 个 Token）`,
      invalidToken: anyInvalid,
      quotaExceeded: anyQuota,
      rateLimited: false,
      retryable: false,
      retryableTokenHashes: [],
      retryableCount: 0,
      retryableMaskedTokens: [],
      tokenCount: tokens.length,
      succeededCount,
      failedCount,
      failedMaskedTokens,
      batches: batchResults,
    };
  }

  /**
   * @param {Parameters<HuaweiPushClient['sendNotification']>[0]} notification
   * @param {{ tokens: string[], category: string, testMessage: boolean, ttl: number, hostId: string, signal?: AbortSignal | null }} opts
   * @param {number} [jwtRetryAttempt]
   */
  async _sendSingleChunk(notification, opts, jwtRetryAttempt = 0) {
    if (typeof this.fetchImpl !== 'function') {
      throw new SecurityError('FETCH_UNAVAILABLE', '当前 Node 运行时缺少 fetch 实现');
    }

    const body = buildHuaweiPushPayload(notification, opts);
    const maskedTokens = opts.tokens.map(maskPushToken);
    const chunkTokenHashes = opts.tokens.map(hashPushToken);

    if (opts.signal?.aborted) {
      return {
        ok: false,
        delivered: false,
        partialDelivered: false,
        deliveryState: 'failed',
        channel: 'huawei_push',
        httpStatus: 0,
        code: 'ABORTED',
        status: 'aborted',
        msg: 'Aborted by engine stop signal',
        requestId: '',
        diagnosis: '推送中继正在停止，已中止 Huawei Push Kit 投递并保留待重试目标',
        invalidToken: false,
        quotaExceeded: false,
        rateLimited: false,
        retryable: true,
        aborted: true,
        retryableTokenHashes: chunkTokenHashes,
        retryableCount: chunkTokenHashes.length,
        retryableMaskedTokens: maskedTokens,
        tokenCount: opts.tokens.length,
        succeededCount: 0,
        failedCount: opts.tokens.length,
        maskedTokens,
        failedMaskedTokens: maskedTokens,
      };
    }

    const { token: jwt } = this.getAuthJwt({ forceRefresh: jwtRetryAttempt > 0 });
    const linked = createLinkedTimeoutSignal(this.timeoutMs, opts.signal);

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: linked.signal,
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
          'push-type': '0',
        },
        body: JSON.stringify(body),
      });

      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          delivered: false,
          partialDelivered: false,
          deliveryState: 'failed',
          channel: 'huawei_push',
          httpStatus: response.status,
          code: 'SECURITY_BLOCKED_REDIRECT',
          status: 'redirect_blocked',
          diagnosis: `安全红线拦截：拒绝跟随 Huawei Push API 的 ${response.status} 重定向`,
          invalidToken: false,
          quotaExceeded: false,
          rateLimited: false,
          retryable: false,
          retryableTokenHashes: [],
          retryableCount: 0,
          retryableMaskedTokens: [],
          tokenCount: opts.tokens.length,
          succeededCount: 0,
          failedCount: opts.tokens.length,
          maskedTokens,
          failedMaskedTokens: maskedTokens,
        };
      }

      const rawText = await response.text();
      let parsed = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      const diag = diagnoseHuaweiPushResponse({
        httpStatus: response.status,
        payload: parsed,
        rawText,
        tokenCount: opts.tokens.length,
        maskedTokens,
      });

      const retryAfterHeader =
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('retry-after')
          : null;
      const retryAfterMs = parseHuaweiRetryAfterMs(retryAfterHeader, this.nowFn());

      // P2-09: on official v3 JWT expired (80200005, or legacy 80200003), clear cache and retry AT MOST ONCE
      // (unless engine lifecycle stop signal was aborted!).
      if (JWT_EXPIRED_CODES.has(diag.code)) {
        this.invalidateJwtCache();
        if (jwtRetryAttempt < 1 && !opts.signal?.aborted) {
          this.logger?.warn('Huawei Push Kit JWT 过期，清空缓存并重签重试一次', {
            code: diag.code,
            requestId: diag.requestId,
          });
          linked.cleanup();
          return this._sendSingleChunk(notification, opts, jwtRetryAttempt + 1);
        }
      }

      const isBatchRetryable = !diag.ok && !diag.delivered && diag.retryable === true;
      const result = {
        ...diag,
        channel: 'huawei_push',
        tokenCount: opts.tokens.length,
        maskedTokens,
        retryableTokenHashes: isBatchRetryable ? chunkTokenHashes : [],
        retryableCount: isBatchRetryable ? chunkTokenHashes.length : 0,
        retryableMaskedTokens: isBatchRetryable ? maskedTokens : [],
        ...(retryAfterMs !== null ? { retryAfterMs } : {}),
        category: body.payload.notification.category,
        testMessage: body.pushOptions.testMessage,
        clickUri: body.payload.notification.clickAction.uri,
        ...(jwtRetryAttempt > 0 ? { retriedAfterJwtExpiry: true } : {}),
      };

      if (this.logger) {
        if (result.deliveryState === 'success') {
          this.logger.info('Huawei Push Kit v3 投递成功', {
            code: result.code,
            requestId: result.requestId,
            category: result.category,
            testMessage: result.testMessage,
            clickUri: result.clickUri,
            tokenCount: result.tokenCount,
          });
        } else if (result.deliveryState === 'partial_success') {
          this.logger.warn('Huawei Push Kit v3 部分投递成功（存在失效设备）', {
            httpStatus: result.httpStatus,
            code: result.code,
            status: result.status,
            requestId: result.requestId,
            succeededCount: result.succeededCount,
            failedCount: result.failedCount,
            failedMaskedTokens: result.failedMaskedTokens,
            ...(result.failedMaskedTokensByReason
              ? { failedMaskedTokensByReason: result.failedMaskedTokensByReason }
              : {}),
            diagnosis: result.diagnosis,
          });
        } else {
          this.logger.warn('Huawei Push Kit v3 投递失败', {
            httpStatus: result.httpStatus,
            code: result.code,
            status: result.status,
            requestId: result.requestId,
            diagnosis: result.diagnosis,
            tokenCount: result.tokenCount,
          });
        }
      }

      return result;
    } catch (err) {
      const parentAborted = linked.isParentAborted();
      const isAbort = parentAborted || linked.isTimedOut() || (err instanceof Error && err.name === 'AbortError');
      const result = {
        ok: false,
        delivered: false,
        partialDelivered: false,
        deliveryState: 'failed',
        channel: 'huawei_push',
        httpStatus: 0,
        code: parentAborted ? 'ABORTED' : isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        status: parentAborted ? 'aborted' : isAbort ? 'timeout' : 'network_error',
        msg: redactText(err instanceof Error ? err.message : String(err)),
        requestId: '',
        diagnosis: parentAborted
          ? '推送中继正在停止，已中止 Huawei Push Kit 投递并保留待重试目标'
          : isAbort
            ? `请求 Huawei Push Kit v3 超时 (${this.timeoutMs}ms)`
            : `连接 Huawei Push Kit v3 失败: ${redactText(err instanceof Error ? err.message : String(err))}`,
        invalidToken: false,
        quotaExceeded: false,
        rateLimited: false,
        retryable: true,
        ...(parentAborted ? { aborted: true } : {}),
        retryableTokenHashes: chunkTokenHashes,
        retryableCount: chunkTokenHashes.length,
        retryableMaskedTokens: maskedTokens,
        tokenCount: opts.tokens.length,
        succeededCount: 0,
        failedCount: opts.tokens.length,
        maskedTokens,
        failedMaskedTokens: maskedTokens,
      };
      if (parentAborted) {
        this.logger?.info('Huawei Push Kit v3 投递已随引擎停机中止', {
          code: result.code,
          tokenCount: result.tokenCount,
        });
      } else {
        this.logger?.error('Huawei Push Kit v3 网络异常', {
          code: result.code,
          diagnosis: result.diagnosis,
        });
      }
      return result;
    } finally {
      linked.cleanup();
    }
  }
}
