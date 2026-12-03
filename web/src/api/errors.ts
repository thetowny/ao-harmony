export type AOErrorCode =
  | 'SECURITY_BLOCKED_PRIMARY_LISTENER'
  | 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP'
  | 'INCOMPATIBLE_CONTRACT'
  | 'HOST_ID_MISMATCH'
  | 'LOCKED_OUT'
  | 'DEVICE_REVOKED'
  | 'DEVICE_CREDENTIAL_REQUIRED'
  | 'BAD_PASSWORD'
  | 'ORIGIN_FORBIDDEN'
  | 'ROUTE_NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'UNKNOWN_ERROR'
  | (string & {});

export const BAD_PASSWORD_FRIENDLY_MESSAGE =
  '配对码已过期或无效，请在桌面端 Connect Mobile 刷新二维码后重试。';

export function isBadPasswordError(
  code: string | undefined,
  message: string | undefined,
): boolean {
  return code === 'BAD_PASSWORD' || /missing or invalid connection password/i.test(message ?? '');
}

export interface AOApiErrorOptions {
  status?: number;
  code?: AOErrorCode;
  details?: unknown;
  requestId?: string;
  retryAfterMs?: number;
}

export class AOApiError extends Error {
  readonly status: number;
  readonly code: AOErrorCode;
  readonly details?: unknown;
  readonly requestId?: string;
  readonly retryAfterMs?: number;

  constructor(message: string, options: AOApiErrorOptions = {}) {
    super(message);
    this.name = 'AOApiError';
    this.status = options.status ?? 0;
    this.code = options.code ?? 'UNKNOWN_ERROR';
    this.details = options.details;
    this.requestId = options.requestId;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class SecurityBlockedError extends AOApiError {
  readonly blockedTarget: string;

  constructor(
    message: string,
    blockedTarget: string,
    code: AOErrorCode = 'SECURITY_BLOCKED_PRIMARY_LISTENER',
  ) {
    super(message, { status: 403, code });
    this.name = 'SecurityBlockedError';
    this.blockedTarget = blockedTarget;
  }
}

export class IncompatibleContractError extends AOApiError {
  readonly receivedVersion: number | null;
  readonly expectedVersion: number;

  constructor(expectedVersion: number, receivedVersion: number | null, hostId?: string) {
    const versionText = receivedVersion === null ? '未知' : `v${receivedVersion}`;
    super(
      `主机契约版本不兼容：客户端仅支持 apiVersion=${expectedVersion}，目标主机${hostId ? ` (${hostId})` : ''} 返回 ${versionText}。请升级客户端或检查主机版本。`,
      {
        status: 409,
        code: 'INCOMPATIBLE_CONTRACT',
        details: { expectedVersion, receivedVersion, hostId },
      },
    );
    this.name = 'IncompatibleContractError';
    this.receivedVersion = receivedVersion;
    this.expectedVersion = expectedVersion;
  }
}

export class HostIdMismatchError extends AOApiError {
  readonly expectedHostId: string;
  readonly actualHostId?: string;

  constructor(expectedHostId: string, actualHostId?: string, message?: string) {
    super(
      message ||
        `主机身份不匹配（421 HOST_ID_MISMATCH）：期望 ${expectedHostId}${actualHostId ? `，实际 ${actualHostId}` : ''}。局域网 IP 可能已变更，请重新探测端点。`,
      { status: 421, code: 'HOST_ID_MISMATCH', details: { expectedHostId, actualHostId } },
    );
    this.name = 'HostIdMismatchError';
    this.expectedHostId = expectedHostId;
    this.actualHostId = actualHostId;
  }
}

export class LockedOutError extends AOApiError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message?: string) {
    const secs = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(
      message || `鉴权失败次数过多，主机已触发防爆破锁定（429），请在 ${secs} 秒后重试。`,
      { status: 429, code: 'LOCKED_OUT', retryAfterMs },
    );
    this.name = 'LockedOutError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAuthFailureError(err: unknown): err is AOApiError {
  return (
    err instanceof AOApiError &&
    (err.status === 401 ||
      err.code === 'DEVICE_REVOKED' ||
      err.code === 'DEVICE_CREDENTIAL_REQUIRED' ||
      err.code === 'BAD_PASSWORD')
  );
}

export function isRouteNotFoundError(err: unknown): boolean {
  return err instanceof AOApiError && (err.status === 404 || err.code === 'ROUTE_NOT_FOUND');
}
