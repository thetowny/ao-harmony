import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearAllLockouts, type PairedHost } from '../api';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type PlatformBridge,
  type PushStatusResult,
  type PushTokenResult,
} from '../bridge';
import {
  DEFAULT_PUSH_RELAY_PORT,
  PUSH_TOKEN_SYNC_STORAGE_KEY,
  buildLocalRelayRegisterUrl,
  extractStrictLanHost,
  normalizeStrictPrivateLanIp,
  resetPushTokenSyncStateForTesting,
  syncPushTokenToLocalRelay,
} from '../features/push/pushTokenSync';
import { AppSettingsPage } from '../features/settings/AppSettingsPage';
import { useEventsStore, useHostsStore } from '../stores';

const SAMPLE_PUSH_TOKEN =
  'DEMO_TOK_SampleHarmonyPushToken0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789END001';
const SAMPLE_DEVICE_TOKEN = 'aod_harmony_device_token_123456';

function createLanHost(overrides: Partial<PairedHost> = {}): PairedHost {
  return {
    id: 'h_00000000-0000-0000-0000-000000000001',
    name: 'Dev PC',
    platform: 'win32',
    endpoints: [
      { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
      { kind: 'tunnel', host: 'h-demo.useao.dev', port: 443, secure: true },
    ],
    pinnedEndpointKey: null,
    lastConnectedAt: Date.now(),
    createdAt: Date.now(),
    ...overrides,
  };
}

function createMockBridge(options: {
  platform?: 'harmony' | 'web';
  pushStatus?: PushStatusResult;
  pushToken?: PushTokenResult;
  requestImpl?: (req: BridgeHttpRequest) => Promise<BridgeHttpResponse>;
} = {}) {
  const requests: BridgeHttpRequest[] = [];
  const getStatus = vi.fn(async (): Promise<PushStatusResult> => (
    options.pushStatus ?? {
      supported: true,
      configured: true,
      notificationEnabled: true,
      bundleName: 'com.ao.harmony',
      token: null,
      tokenPreview: null,
      needsVerification: false,
      errorCode: null,
      message: null,
      updatedAt: null,
    }
  ));
  const getToken = vi.fn(async (): Promise<PushTokenResult> => (
    options.pushToken ?? {
      ok: true,
      supported: true,
      configured: true,
      notificationEnabled: true,
      token: SAMPLE_PUSH_TOKEN,
      tokenPreview: 'DEMO_TOK...END001',
      needsVerification: false,
      errorCode: null,
      message: '已成功获取 Huawei Push Token，可复制填入 PC Sidecar。',
      updatedAt: 1700000000000,
    }
  ));
  const request = vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
    requests.push(req);
    if (options.requestImpl) {
      return options.requestImpl(req);
    }
    return {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify({
        ok: true,
        registered: true,
        added: true,
        totalTokens: 1,
        tokenPreview: '[REDACTED(len=112)]',
      }),
    };
  });

  const bridge: PlatformBridge = {
    platform: options.platform ?? 'harmony',
    capabilities: {
      nativeTransport: (options.platform ?? 'harmony') === 'harmony',
      qrScanner: true,
      speechRecognition: true,
      haptics: true,
      hardwareSecureStore: true,
      localNotifications: true,
    },
    secureStorage: {
      get: vi.fn(async () => SAMPLE_DEVICE_TOKEN),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request,
      openEventStream: vi.fn(async () => ({ close() {} })),
      openWebSocket: vi.fn(async () => ({ close() {}, sendText() {} })),
    },
    scanner: { scanQR: vi.fn(async () => ({ ok: false as const, reason: 'cancelled' as const })) },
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
    push: {
      getStatus,
      requestPermission: vi.fn(async () => ({
        granted: true,
        notificationEnabled: true,
        errorCode: null,
        message: '系统通知权限已开启。',
      })),
      getToken,
    },
  };

  return { bridge, requests, getStatus, getToken, request };
}

describe('M4-C: pushTokenSync LAN security, deduplication, auto-sync, and duplicate notice fix', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLockouts();
    resetPushTokenSyncStateForTesting();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
    resetPlatformBridge();
    window.history.replaceState(null, '', '/#/');
  });

  afterEach(() => {
    cleanup();
    resetPushTokenSyncStateForTesting();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
    resetPlatformBridge();
  });

  it('strictly allows only private LAN IPs and blocks public IPs, domains, loopback, and port 3001', () => {
    expect(normalizeStrictPrivateLanIp('192.168.1.100')).toBe('192.168.1.100');
    expect(normalizeStrictPrivateLanIp('10.0.0.5')).toBe('10.0.0.5');
    expect(normalizeStrictPrivateLanIp('172.16.10.8')).toBe('172.16.10.8');
    expect(normalizeStrictPrivateLanIp('fd12:3456::1')).toBe('fd12:3456::1');
    expect(normalizeStrictPrivateLanIp('fe80::1')).toBe('fe80::1');

    // Public IPs, domains, loopback, malformed IPs MUST be rejected
    for (const bad of [
      '203.0.113.10',
      '8.8.8.8',
      'h-demo.useao.dev',
      'pc.local',
      'localhost',
      '127.0.0.1',
      '::1',
      '0.0.0.0',
      '192.168.1.100.',
      '192.168.1.100..',
      '2001:4860:4860::8888',
    ]) {
      expect(normalizeStrictPrivateLanIp(bad)).toBeNull();
    }

    const built = buildLocalRelayRegisterUrl('192.168.1.100', DEFAULT_PUSH_RELAY_PORT);
    expect(built).toEqual({
      url: 'http://192.168.1.100:3019/api/v1/push-relay/register',
      target: '192.168.1.100:3019',
    });

    expect(() => buildLocalRelayRegisterUrl('192.168.1.100', 3001)).toThrow(/3001/);
    expect(() => buildLocalRelayRegisterUrl('203.0.113.10', 3019)).toThrow();
    expect(() => buildLocalRelayRegisterUrl('h-demo.useao.dev', 3019)).toThrow();

    const host = createLanHost();
    expect(extractStrictLanHost(host, 'https://h-demo.useao.dev')).toBe('192.168.1.100');
    expect(
      extractStrictLanHost(
        createLanHost({
          endpoints: [{ kind: 'tunnel', host: 'h-demo.useao.dev', port: 443, secure: true }],
        }),
        'https://h-demo.useao.dev',
      ),
    ).toBeNull();
  });

  it('syncs silently on HarmonyOS LAN, skips Web and public-only hosts, deduplicates in localStorage without raw token, and supports force resync', async () => {
    const host = createLanHost();

    // 1. Web runtime is skipped with zero network calls
    const webMock = createMockBridge({ platform: 'web' });
    const webRes = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, webMock.bridge);
    expect(webRes.status).toBe('skipped');
    expect(webMock.requests).toHaveLength(0);

    // 2. Public-only host NEVER sends Bearer over plaintext HTTP
    const pubHost = createLanHost({
      endpoints: [
        { kind: 'tunnel', host: 'h-demo.useao.dev', port: 443, secure: true },
        { kind: 'custom', host: '203.0.113.10', port: 443, secure: true },
      ],
    });
    const pubMock = createMockBridge({ platform: 'harmony' });
    const pubRes = await syncPushTokenToLocalRelay(pubHost, SAMPLE_DEVICE_TOKEN, pubMock.bridge, {
      activeBaseUrl: 'https://h-demo.useao.dev',
    });
    expect(pubRes.status).toBe('skipped');
    expect(pubRes.reason).toBe('no_private_lan_endpoint');
    expect(pubMock.requests).toHaveLength(0);

    // 3. Push not ready (notificationEnabled=false) skips cleanly
    const notReadyMock = createMockBridge({
      pushStatus: {
        supported: true,
        configured: true,
        notificationEnabled: false,
        token: null,
        tokenPreview: null,
        errorCode: null,
        message: null,
      },
    });
    const notReadyRes = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, notReadyMock.bridge);
    expect(notReadyRes.status).toBe('skipped');
    expect(notReadyMock.getToken).not.toHaveBeenCalled();
    expect(notReadyMock.requests).toHaveLength(0);

    // 4. First HarmonyOS LAN sync POSTs to :3019 with Bearer & hostId & pushToken, stores hashed dedup record
    const okMock = createMockBridge({ platform: 'harmony' });
    const res1 = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, okMock.bridge, {
      activeBaseUrl: 'http://192.168.1.100:3011',
    });
    expect(res1.status).toBe('synced');
    expect(res1.ok).toBe(true);
    expect(res1.target).toBe('192.168.1.100:3019');
    expect(res1.message).toContain('已自动同步至本机推送中继 (192.168.1.100:3019)');
    expect(okMock.requests).toHaveLength(1);
    expect(okMock.requests[0].url).toBe('http://192.168.1.100:3019/api/v1/push-relay/register');
    expect(okMock.requests[0].method).toBe('POST');
    expect(okMock.requests[0].timeoutMs).toBe(3500);
    expect(okMock.requests[0].headers?.Authorization).toBe(`Bearer ${SAMPLE_DEVICE_TOKEN}`);
    expect(JSON.parse(okMock.requests[0].body!)).toEqual({
      hostId: host.id,
      pushToken: SAMPLE_PUSH_TOKEN,
    });

    // Verify localStorage stores NO raw Push Token
    const storedRaw = window.localStorage.getItem(PUSH_TOKEN_SYNC_STORAGE_KEY) ?? '';
    expect(storedRaw.length).toBeGreaterThan(0);
    expect(storedRaw).not.toContain(SAMPLE_PUSH_TOKEN);

    // 5. Second call with same hostId + token is deduplicated (zero extra HTTP)
    const res2 = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, okMock.bridge, {
      activeBaseUrl: 'http://192.168.1.100:3011',
    });
    expect(res2.status).toBe('already_synced');
    expect(res2.ok).toBe(true);
    expect(okMock.requests).toHaveLength(1);

    // 6. Force resync bypasses dedup cache
    const res3 = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, okMock.bridge, {
      force: true,
      activeBaseUrl: 'http://192.168.1.100:3011',
      pushToken: SAMPLE_PUSH_TOKEN,
    });
    expect(res3.status).toBe('synced');
    expect(okMock.requests).toHaveLength(2);

    // 7. Unreachable sidecar fails silently without throwing
    const offlineMock = createMockBridge({
      requestImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const offlineRes = await syncPushTokenToLocalRelay(host, SAMPLE_DEVICE_TOKEN, offlineMock.bridge, {
      force: true,
      pushToken: SAMPLE_PUSH_TOKEN,
    });
    expect(offlineRes.status).toBe('unreachable');
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.message).toContain('未检测到局域网推送中继，保留手动复制');
  });

  it('App.tsx automatically triggers silent LAN Push Token sync when active host connects', async () => {
    const host = createLanHost();
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({ hosts: [host], activeHostId: host.id }),
    );

    const relayPosts: BridgeHttpRequest[] = [];
    const mock = createMockBridge({
      platform: 'harmony',
      requestImpl: async (req) => {
        if (req.url === 'http://192.168.1.100:3011/api/v1/identity') {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ hostId: host.id, apiVersion: 1 }),
          };
        }
        if (req.url === 'http://192.168.1.100:3019/api/v1/push-relay/register') {
          relayPosts.push(req);
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              ok: true,
              registered: true,
              added: true,
              totalTokens: 1,
              tokenPreview: '[REDACTED(len=112)]',
            }),
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ sessions: [], projects: [], notifications: [] }),
        };
      },
    });
    setPlatformBridge(mock.bridge);

    render(<App />);
    await waitFor(() => {
      expect(relayPosts).toHaveLength(1);
    });
    expect(relayPosts[0].headers?.Authorization).toBe(`Bearer ${SAMPLE_DEVICE_TOKEN}`);
    expect(JSON.parse(relayPosts[0].body!)).toEqual({
      hostId: host.id,
      pushToken: SAMPLE_PUSH_TOKEN,
    });
  });

  it('AppSettingsPage deduplicates identical green Push Kit banners and displays auto-sync status on fetch/refresh', async () => {
    const host = createLanHost();
    let relayShouldFail = false;

    const mock = createMockBridge({
      platform: 'harmony',
      requestImpl: async (req) => {
        if (req.url === 'http://192.168.1.100:3019/api/v1/push-relay/register') {
          if (relayShouldFail) {
            throw new Error('Connection refused');
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({
              ok: true,
              registered: true,
              added: true,
              totalTokens: 1,
              tokenPreview: '[REDACTED(len=112)]',
            }),
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ defaultSessionMode: 'chat', agents: [], accounts: [] }),
        };
      },
    });
    setPlatformBridge(mock.bridge);

    useHostsStore.setState({
      hydrated: true,
      hosts: [host],
      activeHostId: host.id,
      tokensByHostId: { [host.id]: SAMPLE_DEVICE_TOKEN },
      connectionStates: {
        [host.id]: {
          status: 'connected',
          activeEndpoint: host.endpoints[0],
          candidateBaseUrl: 'http://192.168.1.100:3011',
          activeBaseUrl: 'http://192.168.1.100:3011',
          latencyMs: 12,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
        },
      },
    });

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings" element={<AppSettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    // Click "获取 Push Token" -> diagnostic message and notice share identical text -> MUST render only ONE banner!
    fireEvent.click(await screen.findByRole('button', { name: /获取 Push Token/ }));

    await waitFor(() => {
      expect(screen.getByTestId('push-token-box')).toBeVisible();
      expect(screen.getByTestId('push-relay-sync-status')).toHaveTextContent(
        '已自动同步至本机推送中继 (192.168.1.100:3019)',
      );
    });

    const diagBanner = screen.getByTestId('push-kit-diagnostic-message');
    expect(diagBanner).toHaveTextContent('已成功获取 Huawei Push Token');
    expect(screen.queryByTestId('push-kit-action-notice')).toBeNull();

    // Distinct action notice (copy token) still renders cleanly
    fireEvent.click(screen.getByRole('button', { name: /复制 Push Token/ }));
    expect(await screen.findByTestId('push-kit-action-notice')).toHaveTextContent(
      'Push Token 已复制到剪贴板',
    );

    // When sidecar becomes unreachable, clicking "刷新状态" triggers force sync and shows fallback hint
    relayShouldFail = true;
    fireEvent.click(screen.getByRole('button', { name: /刷新状态/ }));
    await waitFor(() => {
      expect(screen.getByTestId('push-relay-sync-status')).toHaveTextContent(
        '未检测到局域网推送中继，保留手动复制',
      );
    });
  });

  it('cold-start push click with matching hostId probes once without duplicate-probe probing race and navigates directly to target session', async () => {
    const host = createLanHost();
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({ hosts: [host], activeHostId: host.id }),
    );

    let identityCalls = 0;
    const mock = createMockBridge({
      platform: 'harmony',
      requestImpl: async (req) => {
        if (req.url === 'http://192.168.1.100:3011/api/v1/identity') {
          identityCalls += 1;
          // Small async delay to faithfully reproduce real LAN latency
          await new Promise((r) => setTimeout(r, 25));
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ hostId: host.id, apiVersion: 1 }),
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            session: { id: 'ao-harmony-1', projectId: 'ao-harmony', mode: 'chat' },
            messages: [],
            activities: [],
            turns: [],
            ok: true,
            registered: true,
            added: false,
            totalTokens: 1,
          }),
        };
      },
    });
    mock.bridge.system.onDeepLink = vi.fn((fn) => {
      // Simulate cold-start buffered push click Want arriving before hydration completes
      fn(`ao://sessions/ao-harmony-1?hostId=${host.id}&aoSource=notification`);
      return () => {};
    });
    setPlatformBridge(mock.bridge);

    render(<App />);
    await waitFor(() => {
      expect(window.location.hash).toBe('#/sessions/ao-harmony-1');
    });
    expect(screen.queryByTestId('deeplink-host-guard-banner')).toBeNull();
    expect(identityCalls).toBe(1);
  });
});
