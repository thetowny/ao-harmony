import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearAllLockouts, endpointKey, type HostEndpoint } from '../api';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type HarmonyNetworkType,
  type PlatformBridge,
} from '../bridge';
import { HostDetailPage } from '../features/hosts/HostDetailPage';
import {
  resetPendingPairingDeepLink,
  resolveIncomingDeepLink,
} from '../features/pairing/pendingDeepLink';
import { useEventsStore, useHostsStore } from '../stores';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface ControlledSystemBridge {
  bridge: PlatformBridge;
  emitDeepLink: (url: string) => void;
  emitNetwork: (state: { connected: boolean; type: HarmonyNetworkType }) => void;
  emitLifecycle: (state: 'foreground' | 'background') => void;
}

function createControlledBridge(options: {
  storageGet?: (key: string) => Promise<string | null>;
  httpHandler?: (url: string) => { status: number; body: unknown } | never;
  bufferedDeepLink?: string;
}): ControlledSystemBridge {
  let deepLinkHandler: ((url: string) => void) | null = null;
  let networkHandler: ((state: { connected: boolean; type: HarmonyNetworkType }) => void) | null =
    null;
  let lifecycleHandler: ((state: 'foreground' | 'background') => void) | null = null;
  let pendingColdLink = options.bufferedDeepLink ?? null;

  const bridge: PlatformBridge = {
    platform: 'harmony',
    capabilities: {
      nativeTransport: true,
      qrScanner: true,
      speechRecognition: true,
      haptics: true,
      hardwareSecureStore: true,
      localNotifications: true,
    },
    secureStorage: {
      get: options.storageGet ?? (async () => 'aod_token_1'),
      set: async () => {},
      remove: async () => {},
    },
    transport: {
      request: vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
        if (options.httpHandler) {
          const out = options.httpHandler(req.url);
          return {
            status: out.status,
            statusText: out.status === 200 ? 'OK' : 'Error',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify(out.body),
          };
        }
        return {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          bodyText: '{}',
        };
      }),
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
      onNetworkChange: vi.fn((fn) => {
        networkHandler = fn;
        return () => {
          if (networkHandler === fn) networkHandler = null;
        };
      }),
      onAppLifecycle: vi.fn((fn) => {
        lifecycleHandler = fn;
        return () => {
          if (lifecycleHandler === fn) lifecycleHandler = null;
        };
      }),
      onDeepLink: vi.fn((fn) => {
        deepLinkHandler = fn;
        if (pendingColdLink) {
          const toDeliver = pendingColdLink;
          pendingColdLink = null;
          fn(toDeliver);
        }
        return () => {
          if (deepLinkHandler === fn) deepLinkHandler = null;
        };
      }),
    },
    push: {
      getStatus: vi.fn(async () => ({
        supported: true,
        configured: false,
        notificationEnabled: false,
        bundleName: 'com.ao.harmony',
        token: null,
        tokenPreview: null,
        errorCode: 'AGC_NOT_CONFIGURED',
        message: '未配置 AGC',
        updatedAt: null,
      })),
      requestPermission: vi.fn(async () => ({
        granted: true,
        notificationEnabled: true,
        errorCode: null,
        message: '已开启',
      })),
      getToken: vi.fn(async () => ({
        ok: false,
        supported: true,
        configured: false,
        notificationEnabled: false,
        token: null,
        tokenPreview: null,
        errorCode: '1000900010',
        message: '应用身份未通过 AGC 校验',
        updatedAt: null,
      })),
    },
  };

  return {
    bridge,
    emitDeepLink(url: string) {
      deepLinkHandler?.(url);
    },
    emitNetwork(state) {
      networkHandler?.(state);
    },
    emitLifecycle(state) {
      lifecycleHandler?.(state);
    },
  };
}

describe('M4-A: full-route deep-link dispatch, HostDetailPage pin fallback, and offline auto re-probe', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLockouts();
    resetPendingPairingDeepLink();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
    resetPlatformBridge();
    window.history.replaceState(null, '', '/#/');
  });

  afterEach(() => {
    cleanup();
    resetPendingPairingDeepLink();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
    resetPlatformBridge();
  });

  it('resolves all supported ao://, aomobile://, and internal Push Kit routes and rejects unsafe targets', () => {
    expect(resolveIncomingDeepLink('ao://pair#eyJ2IjoyfQ')).toEqual({
      kind: 'pair',
      rawUrl: 'ao://pair#eyJ2IjoyfQ',
      route: '/pair',
    });
    expect(resolveIncomingDeepLink('aomobile://pair?code=abc')).toEqual({
      kind: 'pair',
      rawUrl: 'aomobile://pair?code=abc',
      route: '/pair',
    });
    expect(resolveIncomingDeepLink('ao://sessions/ao-harmony-26')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/ao-harmony-26',
      route: '/sessions/ao-harmony-26',
    });
    expect(resolveIncomingDeepLink('ao://sessions/ao-harmony-26?tab=approvals')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/ao-harmony-26?tab=approvals',
      route: '/sessions/ao-harmony-26?tab=approvals',
    });
    expect(resolveIncomingDeepLink('ao://sessions/ao-harmony/ao-harmony-26')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/ao-harmony/ao-harmony-26',
      route: '/sessions/ao-harmony-26',
    });
    expect(resolveIncomingDeepLink('/sessions/ao-harmony-26')).toEqual({
      kind: 'route',
      rawUrl: '/sessions/ao-harmony-26',
      route: '/sessions/ao-harmony-26',
    });
    expect(resolveIncomingDeepLink('ao://approvals')).toEqual({
      kind: 'route',
      rawUrl: 'ao://approvals',
      route: '/approvals',
    });
    expect(resolveIncomingDeepLink('/approvals')).toEqual({
      kind: 'route',
      rawUrl: '/approvals',
      route: '/approvals',
    });
    expect(resolveIncomingDeepLink('ao://notifications')).toEqual({
      kind: 'route',
      rawUrl: 'ao://notifications',
      route: '/notifications',
    });
    expect(resolveIncomingDeepLink('ao://prs/42')).toEqual({
      kind: 'route',
      rawUrl: 'ao://prs/42',
      route: '/prs/42',
    });

    // Reject path traversal, protocol-relative, and untrusted external URLs
    expect(resolveIncomingDeepLink('ao://sessions/../settings')).toBeNull();
    expect(resolveIncomingDeepLink('//evil.example/sessions/1')).toBeNull();
    expect(resolveIncomingDeepLink('javascript:alert(1)')).toBeNull();
    expect(resolveIncomingDeepLink('http://127.0.0.1:3001/sessions/1')).toBeNull();
    expect(resolveIncomingDeepLink('https://evil.example/sessions/1')).toBeNull();
  });

  it('P1-02 & P2-03: extracts hostId/conflicts, rejects percent-encoded dot/separator/malformed segments, and disambiguates project/session vs session/tab routes', () => {
    // 1. P1-02 hostId extraction (stripped from clean router route, preserved in metadata)
    expect(
      resolveIncomingDeepLink('ao://sessions/ao-harmony-26?hostId=host-a&tab=approvals'),
    ).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/ao-harmony-26?hostId=host-a&tab=approvals',
      route: '/sessions/ao-harmony-26?tab=approvals',
      hostId: 'host-a',
    });
    expect(resolveIncomingDeepLink('ao://approvals?hostId=host-a')).toEqual({
      kind: 'route',
      rawUrl: 'ao://approvals?hostId=host-a',
      route: '/approvals',
      hostId: 'host-a',
    });
    // Conflicting duplicate hostId hints are flagged instead of picking one silently
    expect(
      resolveIncomingDeepLink('ao://approvals?hostId=host-a&hostId=host-b'),
    ).toEqual({
      kind: 'route',
      rawUrl: 'ao://approvals?hostId=host-a&hostId=host-b',
      route: '/approvals',
      hostIdConflict: true,
    });
    // Empty/malformed explicit hostId fails closed
    expect(resolveIncomingDeepLink('ao://approvals?hostId=')).toBeNull();
    expect(resolveIncomingDeepLink('ao://approvals?hostId=bad%2fhost')).toBeNull();

    // 2. P2-03 percent-encoded dot segments, separators, control chars, invalid UTF-8/surrogates, overlong
    expect(resolveIncomingDeepLink('ao://sessions/%2e%2e')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/%2E')).toBeNull();
    expect(resolveIncomingDeepLink('/sessions/%2e%2e/settings')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/foo%2fbar')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/foo%5cbar')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/foo%00bar')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/foo%0dbar')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/%E0%A4%A')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/valid?tab=%E0%A4')).toBeNull();
    expect(resolveIncomingDeepLink(`ao://sessions/\uD800bad`)).toBeNull();
    expect(resolveIncomingDeepLink(`ao://sessions/${'a'.repeat(129)}`)).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions//ao-harmony-26')).toBeNull();

    // Valid percent-decoded segment is re-encoded canonically
    expect(resolveIncomingDeepLink('ao://sessions/team%20alpha')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/team%20alpha',
      route: '/sessions/team%20alpha',
    });

    // 3. P2-03 disambiguation between canonical project/session vs session/tab
    // Ambiguous 3-segment ao://sessions/<a>/<b> where <b> collides with a tab name -> REJECTED
    expect(resolveIncomingDeepLink('ao://sessions/my-project/terminal')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/my-project/files')).toBeNull();
    expect(resolveIncomingDeepLink('ao://sessions/my-project/settings')).toBeNull();
    // Unambiguous internal path `/sessions/:sessionId/:tab` -> ACCEPTED
    expect(resolveIncomingDeepLink('/sessions/ao-harmony-26/terminal')).toEqual({
      kind: 'route',
      rawUrl: '/sessions/ao-harmony-26/terminal',
      route: '/sessions/ao-harmony-26/terminal',
    });
    // Internal path with non-tab 3rd segment -> REJECTED
    expect(resolveIncomingDeepLink('/sessions/ao-harmony/ao-harmony-26')).toBeNull();
    // Explicit 4-segment canonical + tab -> ACCEPTED
    expect(resolveIncomingDeepLink('ao://sessions/ao-harmony/ao-harmony-26/terminal')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/ao-harmony/ao-harmony-26/terminal',
      route: '/sessions/ao-harmony-26/terminal',
    });
    // Explicit project+session form even when sessionId happens to be named "terminal" -> ACCEPTED
    expect(resolveIncomingDeepLink('ao://projects/ao-harmony/sessions/terminal')).toEqual({
      kind: 'route',
      rawUrl: 'ao://projects/ao-harmony/sessions/terminal',
      route: '/sessions/terminal',
    });
  });

  it('P1-02: switches to matching paired host A and verifies identity before navigating when host B is active, and blocks unpaired/mismatched hosts', async () => {
    const hostAIdentityGate = deferred<{ status: number; body: unknown }>();
    let hostAIdentityHits = 0;

    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'host-a',
            name: 'Host Alpha',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'alpha.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
          {
            id: 'host-b',
            name: 'Host Beta',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'beta.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'host-b',
      }),
    );

    const ctrl = createControlledBridge({
      storageGet: async (key) => (key.includes('host-a') ? 'aod_tok_a' : 'aod_tok_b'),
    });
    ctrl.bridge.transport.request = vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
      if (req.url === 'https://beta.useao.dev/api/v1/identity') {
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ hostId: 'host-b', apiVersion: 1 }),
        };
      }
      if (req.url === 'https://alpha.useao.dev/api/v1/identity') {
        hostAIdentityHits += 1;
        const out = await hostAIdentityGate.promise;
        return {
          status: out.status,
          statusText: out.status === 200 ? 'OK' : 'Error',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify(out.body),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });
    setPlatformBridge(ctrl.bridge);

    window.history.replaceState(null, '', '/#/sessions/beta-session-1');
    render(<App />);
    await waitFor(() => {
      expect(useHostsStore.getState().hydrated).toBe(true);
      expect(useHostsStore.getState().connectionStates['host-b']?.status).toBe('connected');
    });

    // 1. Notification targeting an UNPAIRED host -> MUST stay on host-b's current page and show alert (never open /approvals on host-b!)
    act(() => ctrl.emitDeepLink('ao://approvals?hostId=host-unpaired'));
    expect(useHostsStore.getState().activeHostId).toBe('host-b');
    expect(window.location.hash).toBe('#/sessions/beta-session-1');
    const unpairedAlert = await screen.findByTestId('deeplink-host-guard-banner');
    expect(unpairedAlert).toHaveTextContent('host-unpaired');
    expect(unpairedAlert).toHaveTextContent('未在本地配对');

    // 2. Conflicting hostIds -> MUST block navigation and show conflict alert
    act(() => ctrl.emitDeepLink('ao://sessions/shared-id?hostId=host-a&hostId=host-b'));
    expect(useHostsStore.getState().activeHostId).toBe('host-b');
    expect(window.location.hash).toBe('#/sessions/beta-session-1');
    expect(screen.getByTestId('deeplink-host-guard-banner')).toHaveTextContent('冲突');

    // 3. Notification targeting paired Host A -> switches activeHostId to host-a, WAITS for identity check, then navigates
    act(() => ctrl.emitDeepLink('ao://sessions/alpha-session-9?hostId=host-a'));
    expect(useHostsStore.getState().activeHostId).toBe('host-a');
    await waitFor(() => expect(hostAIdentityHits).toBe(1));
    // Must NOT have navigated into alpha-session-9 before host-a identity resolves!
    expect(window.location.hash).toBe('#/sessions/beta-session-1');

    // Now resolve Host A identity verification -> navigates to alpha-session-9 under host-a
    await act(async () => {
      hostAIdentityGate.resolve({ status: 200, body: { hostId: 'host-a', apiVersion: 1 } });
    });
    await waitFor(() => {
      expect(window.location.hash).toBe('#/sessions/alpha-session-9');
      expect(useHostsStore.getState().activeHostId).toBe('host-a');
      expect(useHostsStore.getState().connectionStates['host-a']?.status).toBe('connected');
    });
  });

  it('P1-02: cold-start deep link with hostId switches from stored active host B to host A before navigating', async () => {
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'host-a',
            name: 'Host Alpha',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'alpha.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
          {
            id: 'host-b',
            name: 'Host Beta',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'beta.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'host-b',
      }),
    );

    const ctrl = createControlledBridge({
      bufferedDeepLink: 'ao://approvals?hostId=host-a',
      httpHandler: (url) => {
        if (url === 'https://alpha.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'host-a', apiVersion: 1 } };
        }
        if (url === 'https://beta.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'host-b', apiVersion: 1 } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(ctrl.bridge);

    render(<App />);
    await waitFor(() => {
      expect(useHostsStore.getState().activeHostId).toBe('host-a');
      expect(window.location.hash).toBe('#/approvals');
    });
  });

  it('queues cold-start ao://sessions/:id before hydration completes and navigates directly after hydrate', async () => {
    const tokenGate = deferred<string | null>();
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_cold',
            name: 'Home PC',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'h-cold.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_cold',
      }),
    );

    const ctrl = createControlledBridge({
      storageGet: () => tokenGate.promise,
      bufferedDeepLink: 'ao://sessions/ao-harmony-26',
      httpHandler: (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return { status: 200, body: { hostId: 'h_cold', apiVersion: 1 } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(ctrl.bridge);

    render(<App />);
    // Still hydrating -> should NOT have jumped to /sessions yet
    expect(useHostsStore.getState().hydrated).toBe(false);

    // Complete hydration
    await act(async () => {
      tokenGate.resolve('aod_cold_token');
    });

    await waitFor(() => {
      expect(window.location.hash).toBe('#/sessions/ao-harmony-26');
    });
  });

  it('dispatches warm-start deep links for ao://approvals, ao://notifications, ao://prs/:num, ao://sessions/:id, and ao://pair', async () => {
    const ctrl = createControlledBridge({});
    setPlatformBridge(ctrl.bridge);

    window.history.replaceState(null, '', '/#/sessions');
    render(<App />);
    await waitFor(() => expect(useHostsStore.getState().hydrated).toBe(true));

    act(() => ctrl.emitDeepLink('ao://approvals'));
    await waitFor(() => expect(window.location.hash).toBe('#/approvals'));

    act(() => ctrl.emitDeepLink('ao://notifications'));
    await waitFor(() => expect(window.location.hash).toBe('#/notifications'));

    act(() => ctrl.emitDeepLink('ao://prs/108'));
    await waitFor(() => expect(window.location.hash).toBe('#/prs/108'));

    act(() => ctrl.emitDeepLink('/sessions/ao-harmony-27'));
    await waitFor(() => expect(window.location.hash).toBe('#/sessions/ao-harmony-27'));

    act(() => ctrl.emitDeepLink('aomobile://pair#eyJ2IjoyfQ'));
    await waitFor(() => expect(window.location.hash).toBe('#/pair'));
  });

  it('automatically re-probes an offline host when returning to foreground or when network recovers', async () => {
    let serverReachable = false;
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_recover',
            name: 'Home PC',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'h-recover.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_recover',
      }),
    );

    const ctrl = createControlledBridge({
      httpHandler: (url) => {
        if (url.endsWith('/api/v1/identity')) {
          if (!serverReachable) {
            throw new Error('5G transient drop');
          }
          return { status: 200, body: { hostId: 'h_recover', apiVersion: 1 } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(ctrl.bridge);

    window.history.replaceState(null, '', '/#/sessions');
    render(<App />);

    await waitFor(() => {
      expect(useHostsStore.getState().connectionStates.h_recover?.status).toBe('offline');
    });

    // 1. Network comes back on cellular -> auto re-probe recovers to connected
    serverReachable = true;
    act(() => {
      ctrl.emitNetwork({ connected: true, type: 'cellular' });
    });

    await waitFor(() => {
      expect(useHostsStore.getState().connectionStates.h_recover?.status).toBe('connected');
    });

    // 2. Drop offline again, then come back to foreground -> auto re-probe recovers
    serverReachable = false;
    await act(async () => {
      await useHostsStore.getState().probeHost('h_recover');
    });
    expect(useHostsStore.getState().connectionStates.h_recover?.status).toBe('offline');

    serverReachable = true;
    act(() => {
      ctrl.emitLifecycle('foreground');
    });
    await waitFor(() => {
      expect(useHostsStore.getState().connectionStates.h_recover?.status).toBe('connected');
    });
  });

  it('shows pinned-endpoint fallback warning banner in HostDetailPage and allows one-tap unlock', async () => {
    const lanEp: HostEndpoint = { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false };
    const tunnelEp: HostEndpoint = {
      kind: 'tunnel',
      host: 'h-home.useao.dev',
      port: 443,
      secure: true,
    };
    const lanKey = endpointKey(lanEp);

    const ctrl = createControlledBridge({
      httpHandler: (url) => {
        if (url.startsWith('http://192.168.1.100:3011')) {
          throw new Error('LAN offline');
        }
        if (url === 'https://h-home.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'h_detail', apiVersion: 1 } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(ctrl.bridge);

    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_detail',
      hosts: [
        {
          id: 'h_detail',
          name: 'Home Workstation',
          platform: 'daemon',
          endpoints: [lanEp, tunnelEp],
          pinnedEndpointKey: lanKey,
          lastConnectedAt: Date.now(),
          createdAt: Date.now(),
        },
      ],
      tokensByHostId: { h_detail: 'aod_detail_tok' },
      connectionStates: {
        h_detail: {
          status: 'connected',
          activeEndpoint: tunnelEp,
          candidateBaseUrl: 'https://h-home.useao.dev',
          activeBaseUrl: 'https://h-home.useao.dev',
          latencyMs: 240,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: true,
          pinnedFailureReason: 'LAN offline',
        },
      },
    });

    render(
      <MemoryRouter initialEntries={['/hosts/h_detail']}>
        <Routes>
          <Route path="/hosts/:hostId" element={<HostDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const syncBtn = screen.getByRole('button', { name: '同步' });
    const probeBtn = screen.getByRole('button', { name: '测活' });
    expect(syncBtn.className).toContain('whitespace-nowrap');
    expect(syncBtn.className).toContain('shrink-0');
    expect(probeBtn.className).toContain('whitespace-nowrap');
    expect(probeBtn.className).toContain('shrink-0');

    const banner = screen.getByTestId('pinned-fallback-banner');
    expect(banner).toHaveTextContent('已锁定端点当前不可达，已自动故障转移至 https://h-home.useao.dev');
    expect(banner).toHaveTextContent('LAN offline');
    expect(screen.getByText('已锁定（不可达）')).toBeVisible();
    expect(screen.getByText('自动回退连接中')).toBeVisible();

    fireEvent.click(within(banner).getByRole('button', { name: '解除锁定' }));
    await waitFor(() => {
      expect(useHostsStore.getState().hosts[0].pinnedEndpointKey).toBeNull();
      expect(useHostsStore.getState().connectionStates.h_detail.fallbackFromPinned).toBe(false);
    });
  });

  it('P1-02: blocks host-less push/local notifications when multiple hosts are paired (warm & cold start) and guides user to choose target host', async () => {
    const multiHostsStorage = JSON.stringify({
      hosts: [
        {
          id: 'host-a',
          name: 'Host Alpha',
          platform: 'daemon',
          endpoints: [{ kind: 'tunnel', host: 'alpha.useao.dev', port: 443, secure: true }],
          pinnedEndpointKey: null,
          lastConnectedAt: 0,
          createdAt: 0,
        },
        {
          id: 'host-b',
          name: 'Host Beta',
          platform: 'daemon',
          endpoints: [{ kind: 'tunnel', host: 'beta.useao.dev', port: 443, secure: true }],
          pinnedEndpointKey: null,
          lastConnectedAt: 0,
          createdAt: 0,
        },
      ],
      activeHostId: 'host-b',
    });

    // 1. Warm start with 2 paired hosts (host-b active) receiving notification WITHOUT hostId
    window.localStorage.setItem('ao.harmony.hosts.v1', multiHostsStorage);
    const hostAIdentityGate = deferred<{ status: number; body: unknown }>();
    const ctrl = createControlledBridge({
      storageGet: async (key) => (key.includes('host-a') ? 'aod_tok_a' : 'aod_tok_b'),
    });
    ctrl.bridge.transport.request = vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
      if (req.url === 'https://beta.useao.dev/api/v1/identity') {
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ hostId: 'host-b', apiVersion: 1 }),
        };
      }
      if (req.url === 'https://alpha.useao.dev/api/v1/identity') {
        const out = await hostAIdentityGate.promise;
        return {
          status: out.status,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify(out.body),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });
    setPlatformBridge(ctrl.bridge);

    window.history.replaceState(null, '', '/#/sessions/beta-session-1');
    render(<App />);
    await waitFor(() => {
      expect(useHostsStore.getState().hydrated).toBe(true);
      expect(useHostsStore.getState().connectionStates['host-b']?.status).toBe('connected');
    });

    // Notification omits hostId -> MUST stay on beta-session-1 and NEVER open /approvals on host-b
    act(() => ctrl.emitDeepLink('ao://approvals?aoSource=notification'));
    expect(useHostsStore.getState().activeHostId).toBe('host-b');
    expect(window.location.hash).toBe('#/sessions/beta-session-1');

    const guardBanner = await screen.findByTestId('deeplink-host-guard-banner');
    expect(guardBanner).toHaveTextContent('缺少来源主机标识');
    expect(guardBanner).toHaveTextContent('/approvals');
    const pickAlphaBtn = within(guardBanner).getByTestId('deeplink-select-host-host-a');
    expect(within(guardBanner).getByTestId('deeplink-select-host-host-b')).toBeVisible();

    // User explicitly selects Host Alpha -> switches to host-a, awaits identity verification, THEN opens /approvals
    fireEvent.click(pickAlphaBtn);
    expect(useHostsStore.getState().activeHostId).toBe('host-a');
    expect(window.location.hash).toBe('#/sessions/beta-session-1');

    await act(async () => {
      hostAIdentityGate.resolve({ status: 200, body: { hostId: 'host-a', apiVersion: 1 } });
    });
    await waitFor(() => {
      expect(useHostsStore.getState().activeHostId).toBe('host-a');
      expect(window.location.hash).toBe('#/approvals');
    });

    // Also verify a raw host-less session route `/sessions/alpha-session-9` without aoSource is equally blocked on multi-host
    act(() => ctrl.emitDeepLink('/sessions/alpha-session-9'));
    expect(window.location.hash).toBe('#/approvals');
    expect(await screen.findByTestId('deeplink-host-guard-banner')).toHaveTextContent(
      '/sessions/alpha-session-9',
    );

    // Host-agnostic route (/settings) without hostId remains allowed
    act(() => ctrl.emitDeepLink('ao://settings'));
    await waitFor(() => expect(window.location.hash).toBe('#/settings'));

    // 2. Cold start with 2 paired hosts receiving host-less notification -> redirects to /hosts with chooser (never opens /approvals on host-b!)
    cleanup();
    resetPendingPairingDeepLink();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
    resetPlatformBridge();
    window.localStorage.setItem('ao.harmony.hosts.v1', multiHostsStorage);
    window.history.replaceState(null, '', '/#/');

    const coldCtrl = createControlledBridge({
      bufferedDeepLink: 'ao://approvals?aoSource=notification',
      httpHandler: (url) => {
        if (url === 'https://alpha.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'host-a', apiVersion: 1 } };
        }
        if (url === 'https://beta.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'host-b', apiVersion: 1 } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(coldCtrl.bridge);

    render(<App />);
    await waitFor(() => {
      expect(useHostsStore.getState().hydrated).toBe(true);
      expect(window.location.hash).toBe('#/hosts');
    });
    const coldBanner = await screen.findByTestId('deeplink-host-guard-banner');
    expect(coldBanner).toHaveTextContent('缺少来源主机标识');
    fireEvent.click(within(coldBanner).getByTestId('deeplink-select-host-host-a'));
    await waitFor(() => {
      expect(useHostsStore.getState().activeHostId).toBe('host-a');
      expect(window.location.hash).toBe('#/approvals');
    });
  });

  it('P2-03: rejects double/multi-encoded separator & dot escapes (%252F/%255C/%252E) and prevents React Router decodePath from passing slashes to ChatPage', async () => {
    const doubleEncodedVectors = [
      'ao://sessions/foo%252Fbar',
      'ao://sessions/foo%252fbar',
      'ao://sessions/foo%255Cbar',
      'ao://sessions/foo%255cbar',
      'ao://sessions/%252e%252e',
      'ao://sessions/%252E',
      'ao://sessions/.%252e',
      'ao://sessions/foo%2500bar',
      'ao://sessions/foo%250dbar',
      'ao://sessions/foo%25252Fbar',
      '/sessions/foo%252Fbar',
      '/sessions/foo%252Fbar/terminal',
      'ao://projects/proj%252Fname',
      'ao://projects/proj-1/sessions/sess%252F2',
      'ao://hosts/host%252F1',
      'ao://approvals?hostId=host%252F1',
      'ao://approvals?hostId=%252e%252e',
    ];
    for (const vector of doubleEncodedVectors) {
      expect(resolveIncomingDeepLink(vector), `Expected rejection for ${vector}`).toBeNull();
    }

    // Valid literal percent without forbidden escape still passes cleanly
    expect(resolveIncomingDeepLink('ao://sessions/build-100%25')).toEqual({
      kind: 'route',
      rawUrl: 'ao://sessions/build-100%25',
      route: '/sessions/build-100%25',
    });

    // End-to-end check with React Router 7.18.7 HashRouter: even direct hash tampering
    // `#/sessions/foo%252Fbar` (whose decodePath yields `foo/bar`) must NOT load ChatPage
    // or request `/api/v1/sessions/foo/bar`.
    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_rr',
            name: 'RR Host',
            platform: 'daemon',
            endpoints: [{ kind: 'tunnel', host: 'rr.useao.dev', port: 443, secure: true }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_rr',
      }),
    );
    const requestedUrls: string[] = [];
    const ctrl = createControlledBridge({
      httpHandler: (url) => {
        requestedUrls.push(url);
        if (url === 'https://rr.useao.dev/api/v1/identity') {
          return { status: 200, body: { hostId: 'h_rr', apiVersion: 1 } };
        }
        if (url.includes('/api/v1/sessions')) {
          return { status: 200, body: { sessions: [] } };
        }
        return { status: 404, body: {} };
      },
    });
    setPlatformBridge(ctrl.bridge);

    window.history.replaceState(null, '', '/#/sessions/foo%252Fbar');
    render(<App />);
    await waitFor(() => {
      expect(useHostsStore.getState().hydrated).toBe(true);
    });
    expect(requestedUrls.some((u) => u.includes('/sessions/foo/bar') || u.includes('foo%2Fbar'))).toBe(
      false,
    );
  });
});
