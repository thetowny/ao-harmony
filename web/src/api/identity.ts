import type { PlatformBridge } from '../bridge';
import { AOApiError, IncompatibleContractError } from './errors';
import { AOHttpClient } from './httpClient';
import type { HostIdentity } from './types';

export const SUPPORTED_API_VERSION = 1;

export interface FetchIdentityOptions {
  timeoutMs?: number;
  bridge?: PlatformBridge;
}

/**
 * Unauthenticated identity & contract-version gate (GET /api/v1/identity).
 * Enforces non-empty hostId and apiVersion === 1.
 */
export async function fetchIdentity(
  baseUrl: string,
  options: FetchIdentityOptions = {},
): Promise<HostIdentity> {
  const client = new AOHttpClient({
    baseUrl,
    bridge: options.bridge,
    defaultTimeoutMs: options.timeoutMs ?? 5000,
  });

  const payload = await client.request<Record<string, unknown>>({
    method: 'GET',
    path: '/api/v1/identity',
    unauthenticated: true,
    timeoutMs: options.timeoutMs ?? 5000,
  });

  if (!payload || typeof payload !== 'object') {
    throw new AOApiError('目标地址未返回有效的 AO 主机身份信息。', {
      status: 502,
      code: 'INVALID_IDENTITY',
    });
  }

  const hostId = typeof payload.hostId === 'string' ? payload.hostId.trim() : '';
  const apiVersion =
    typeof payload.apiVersion === 'number' && Number.isInteger(payload.apiVersion)
      ? payload.apiVersion
      : null;

  if (!hostId) {
    throw new AOApiError('目标地址缺少有效的 hostId，可能不是受支持的 AO 移动监听端口。', {
      status: 502,
      code: 'INVALID_IDENTITY',
    });
  }

  if (apiVersion !== SUPPORTED_API_VERSION) {
    throw new IncompatibleContractError(SUPPORTED_API_VERSION, apiVersion, hostId);
  }

  return { hostId, apiVersion };
}
