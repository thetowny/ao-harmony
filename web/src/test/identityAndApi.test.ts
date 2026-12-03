import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AOApiClient,
  AOApiError,
  AOHttpClient,
  BAD_PASSWORD_FRIENDLY_MESSAGE,
  clearAllLockouts,
  fetchIdentity,
  HostIdMismatchError,
  IncompatibleContractError,
  LockedOutError,
  SUPPORTED_API_VERSION,
} from '../api';
import type { BridgeHttpRequest, BridgeHttpResponse, PlatformBridge } from '../bridge';

function createMockBridge(
  handler: (req: BridgeHttpRequest) => Promise<BridgeHttpResponse> | BridgeHttpResponse,
): PlatformBridge {
  return {
    platform: 'web',
    capabilities: {
      nativeTransport: false,
      qrScanner: false,
      speechRecognition: false,
      haptics: false,
      hardwareSecureStore: false,
      localNotifications: false,
    },
    secureStorage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request: vi.fn(async (req) => handler(req)),
      openEventStream: vi.fn(async () => ({ close() {} })),
      openWebSocket: vi.fn(async () => ({ close() {}, sendText() {} })),
    },
    scanner: { scanQR: vi.fn(async () => ({ ok: false as const, reason: 'unsupported' as const })) },
    picker: {
      pickImages: vi.fn(async () => []),
      pickDocuments: vi.fn(async () => []),
      saveOrShareFile: vi.fn(async () => {}),
    },
    haptics: { impact: vi.fn(), notification: vi.fn() },
    voice: { start: vi.fn(async () => ({ close() {} })) },
    clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => {}) },
    openExternalUrl: vi.fn(async () => {}),
    system: {
      onBackPress: vi.fn(() => () => {}),
      onInsetsChange: vi.fn(() => () => {}),
      setSystemBars: vi.fn(),
      onNetworkChange: vi.fn(() => () => {}),
      onAppLifecycle: vi.fn(() => () => {}),
      onDeepLink: vi.fn(() => () => {}),
    },
  };
}

describe('Identity contract gate & API error handling', () => {
  beforeEach(() => {
    clearAllLockouts();
  });

  it('passes identity check when hostId is non-empty and apiVersion === 1 (without auth header)', async () => {
    const requests: BridgeHttpRequest[] = [];
    const bridge = createMockBridge((req) => {
      requests.push(req);
      return {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({ hostId: 'h_test_01', apiVersion: SUPPORTED_API_VERSION }),
      };
    });

    const identity = await fetchIdentity('http://192.168.1.100:3011', { bridge });
    expect(identity).toEqual({ hostId: 'h_test_01', apiVersion: 1 });
    expect(requests[0].url).toBe('http://192.168.1.100:3011/api/v1/identity');
    expect(requests[0].headers?.Authorization).toBeUndefined();
  });

  it('rejects incompatible apiVersion with IncompatibleContractError', async () => {
    const bridge = createMockBridge(() => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      bodyText: JSON.stringify({ hostId: 'h_future', apiVersion: 2 }),
    }));

    await expect(fetchIdentity('http://192.168.1.100:3011', { bridge })).rejects.toThrow(
      IncompatibleContractError,
    );
  });

  it('tracks 429 LOCKED_OUT cooldown and short-circuits follow-up requests', async () => {
    let callCount = 0;
    const bridge = createMockBridge(() => {
      callCount += 1;
      return {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after': '45' },
        bodyText: JSON.stringify({ code: 'LOCKED_OUT', message: 'too many failed attempts' }),
      };
    });

    const http = new AOHttpClient({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_bad',
      expectedHostId: 'h_1',
      bridge,
    });

    await expect(http.request({ path: '/api/v1/sessions' })).rejects.toThrow(LockedOutError);
    expect(callCount).toBe(1);

    // Second request must fail fast without hitting network again
    await expect(http.request({ path: '/api/v1/projects' })).rejects.toThrow(LockedOutError);
    expect(callCount).toBe(1);
  });

  it('maps 421 HOST_ID_MISMATCH to HostIdMismatchError', async () => {
    const bridge = createMockBridge(() => ({
      status: 421,
      statusText: 'Misdirected Request',
      headers: {},
      bodyText: JSON.stringify({
        code: 'HOST_ID_MISMATCH',
        message: 'host id mismatch',
        details: { hostId: 'h_other' },
      }),
    }));

    const http = new AOHttpClient({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_tok',
      expectedHostId: 'h_expected',
      bridge,
    });

    await expect(http.request({ path: '/api/v1/sessions' })).rejects.toThrow(HostIdMismatchError);
  });

  it('gracefully degrades /api/v1/approvals 404 ROUTE_NOT_FOUND and resolves conversation approvals', async () => {
    const seenRequests: BridgeHttpRequest[] = [];
    const bridge = createMockBridge((req) => {
      seenRequests.push(req);
      if (req.url.endsWith('/api/v1/approvals')) {
        return {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          bodyText: JSON.stringify({
            error: 'not_found',
            code: 'ROUTE_NOT_FOUND',
            message: 'GET /api/v1/approvals has no handler',
          }),
        };
      }
      return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
    });

    const api = new AOApiClient({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_token',
      expectedHostId: 'h_1',
      bridge,
    });

    const globalResult = await api.listGlobalApprovals();
    expect(globalResult).toEqual({ supported: false, pending: [] });

    await api.resolveConversationApproval('ao-1', 'req-99', { decisionId: 'approve_once' });
    await api.resolveConversationInput('ao-1', 'inp-12', {
      action: 'accept',
      content: { answer: 'yes' },
    });

    expect(seenRequests[1].url).toBe(
      'http://192.168.1.100:3011/api/v1/sessions/ao-1/conversation/approvals/req-99/resolve',
    );
    expect(JSON.parse(seenRequests[1].body || '{}')).toEqual({ decisionId: 'approve_once' });
    expect(seenRequests[2].url).toBe(
      'http://192.168.1.100:3011/api/v1/sessions/ao-1/conversation/inputs/inp-12/resolve',
    );
    expect(JSON.parse(seenRequests[2].body || '{}')).toEqual({
      action: 'accept',
      content: { answer: 'yes' },
    });
  });

  it('maps BAD_PASSWORD and raw invalid-password messages to friendly Chinese guidance', async () => {
    const explicitBridge = createMockBridge(() => ({
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      bodyText: JSON.stringify({
        code: 'BAD_PASSWORD',
        message: 'missing or invalid connection password',
      }),
    }));
    const explicitClient = new AOHttpClient({
      baseUrl: 'http://192.168.1.100:3011',
      bridge: explicitBridge,
    });

    let explicitError: unknown;
    try {
      await explicitClient.request({ method: 'POST', path: '/api/v1/remote-host/devices' });
    } catch (err) {
      explicitError = err;
    }
    expect(explicitError).toBeInstanceOf(AOApiError);
    expect((explicitError as AOApiError).code).toBe('BAD_PASSWORD');
    expect((explicitError as AOApiError).status).toBe(401);
    expect((explicitError as AOApiError).message).toBe(BAD_PASSWORD_FRIENDLY_MESSAGE);

    const rawMessageBridge = createMockBridge(() => ({
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      bodyText: JSON.stringify({ message: 'missing or invalid connection password' }),
    }));
    const rawMessageClient = new AOHttpClient({
      baseUrl: 'http://192.168.1.100:3011',
      bridge: rawMessageBridge,
    });

    let rawMessageError: unknown;
    try {
      await rawMessageClient.request({ method: 'POST', path: '/api/v1/remote-host/devices' });
    } catch (err) {
      rawMessageError = err;
    }
    expect(rawMessageError).toBeInstanceOf(AOApiError);
    expect((rawMessageError as AOApiError).code).toBe('BAD_PASSWORD');
    expect((rawMessageError as AOApiError).message).toBe(BAD_PASSWORD_FRIENDLY_MESSAGE);
  });
});
