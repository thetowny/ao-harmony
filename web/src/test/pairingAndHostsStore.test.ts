import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllLockouts,
  DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS,
  encodePairingCode,
  endpointKey,
  isLegacyPairingCode,
  parsePairingCode,
  raceHostEndpoints,
  SecurityBlockedError,
  type HostEndpoint,
  type PairingOffer,
} from '../api';
import {
  getPlatformBridge,
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type PlatformBridge,
} from '../bridge';
import { useHostsStore } from '../stores';

function createStatefulMockBridge(
  responder: (req: BridgeHttpRequest) => BridgeHttpResponse,
): { bridge: PlatformBridge; storageMap: Map<string, string> } {
  const storageMap = new Map<string, string>();
  const bridge: PlatformBridge = {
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
      async get(key) {
        return storageMap.get(key) ?? null;
      },
      async set(key, value) {
        storageMap.set(key, value);
      },
      async remove(key) {
        storageMap.delete(key);
      },
    },
    transport: {
      request: vi.fn(async (req) => responder(req)),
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
  return { bridge, storageMap };
}

describe('Pairing code parsing & multi-host store lifecycle', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLockouts();
    resetPlatformBridge();
    useHostsStore.getState().resetStoreForTesting();
  });

  afterEach(() => {
    delete window.__AO_HARMONY_BRIDGE__;
    resetPlatformBridge();
  });

  it('parses v2 pairing codes from deep links, universal links, and bare Base64URL', () => {
    const offer: PairingOffer = {
      v: 2,
      hostId: 'h_demo_1',
      name: 'Workstation',
      platform: 'win32',
      endpoints: [
        { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
        { kind: 'tunnel', host: 'h-demo.useao.dev', port: 443, secure: true },
      ],
      token: 'PAIR1234',
    };

    const encoded = encodePairingCode(offer);
    expect(parsePairingCode(encoded)).toEqual(offer);
    expect(parsePairingCode(`aomobile://pair#${encoded}`)).toEqual(offer);
    expect(parsePairingCode(`ao://pair#${encoded}`)).toEqual(offer);
    expect(parsePairingCode(`https://app.example.com/pair#${encoded}`)).toEqual(offer);
    expect(parsePairingCode(`ao://pair?code=${encodeURIComponent(encoded)}`)).toEqual(offer);
    expect(
      parsePairingCode(`https://app.example.com/pair?code=${encodeURIComponent(encoded)}`),
    ).toEqual(offer);
    expect(parsePairingCode(JSON.stringify(offer))).toEqual(offer);
    expect(parsePairingCode(JSON.stringify({ code: `aomobile://pair#${encoded}` }))).toEqual(
      offer,
    );
    expect(parsePairingCode('http://192.168.1.100:3011')).toBeNull();
    expect(isLegacyPairingCode(JSON.stringify({ v: 1, host: '192.168.1.100' }))).toBe(true);
  });

  it('pairs multiple hosts, stores tokens only in secureStorage, discovers endpoints, switches & deletes', async () => {
    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url.endsWith('/api/v1/identity')) {
        const hostId = req.url.includes('ao.example.com') ? 'h_https_2' : 'h_lan_1';
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId, apiVersion: 1 }),
        };
      }
      if (req.url.endsWith('/api/v1/remote-host/devices')) {
        const isSecond = req.url.includes('ao.example.com');
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            hostId: isSecond ? 'h_https_2' : 'h_lan_1',
            deviceId: isSecond ? 'dev_2' : 'dev_1',
            token: isSecond ? 'aod_token_https_2' : 'aod_token_lan_1',
            credential: 'pairing-code',
          }),
        };
      }
      if (req.url.endsWith('/api/v1/endpoints')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            endpoints: [
              { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
              { kind: 'tunnel', host: 'h-demo.useao.dev', port: 443, secure: true },
            ],
          }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    setPlatformBridge(bridge);

    // 1. Pair LAN host
    const host1 = await useHostsStore.getState().pairManualHost({
      rawUrl: 'http://192.168.1.100:3011',
      secret: 'ONETIME-CODE',
      hostName: 'Office PC',
    });

    expect(host1.id).toBe('h_lan_1');
    expect(host1.endpoints).toHaveLength(2);
    expect(storageMap.get('host-token:h_lan_1')).toBe('aod_token_lan_1');

    // Ensure raw token is NEVER persisted in localStorage host metadata
    const rawMeta = window.localStorage.getItem('ao.harmony.hosts.v1') || '';
    expect(rawMeta).not.toContain('aod_token_lan_1');
    expect(rawMeta).not.toContain('ONETIME-CODE');

    // 2. Pair second HTTPS host
    const host2 = await useHostsStore.getState().pairManualHost({
      rawUrl: 'https://ao.example.com',
      secret: 'HTTPS-CODE',
      hostName: 'Cloud Proxy',
    });
    expect(host2.id).toBe('h_https_2');
    expect(useHostsStore.getState().activeHostId).toBe('h_https_2');
    expect(useHostsStore.getState().hosts).toHaveLength(2);

    // 3. Switch active host back to host1 & add custom endpoint
    useHostsStore.getState().selectActiveHost('h_lan_1');
    expect(useHostsStore.getState().activeHostId).toBe('h_lan_1');
    await useHostsStore.getState().addCustomEndpoint('h_lan_1', 'https://lan-proxy.example.com');
    // M4-A regression: original lan & tunnel endpoints MUST remain intact immediately
    // after addCustomEndpoint, before any subsequent refreshHostEndpoints() call.
    const hostAfterCustom = useHostsStore.getState().hosts.find((h) => h.id === 'h_lan_1')!;
    expect(hostAfterCustom.endpoints.map((e) => `${e.kind}:${e.host}`)).toEqual([
      'lan:192.168.1.100',
      'custom:lan-proxy.example.com',
      'tunnel:h-demo.useao.dev',
    ]);
    const refreshed = await useHostsStore.getState().refreshHostEndpoints('h_lan_1');
    expect(refreshed.some((e) => e.host === 'lan-proxy.example.com' && e.kind === 'custom')).toBe(
      true,
    );
    expect(refreshed.some((e) => e.host === '192.168.1.100' && e.kind === 'lan')).toBe(true);
    expect(refreshed.some((e) => e.host === 'h-demo.useao.dev' && e.kind === 'tunnel')).toBe(true);

    // 4. Delete host1 and verify token is wiped from secureStorage
    await useHostsStore.getState().removeHost('h_lan_1');
    expect(storageMap.has('host-token:h_lan_1')).toBe(false);
    expect(useHostsStore.getState().hosts).toHaveLength(1);
    expect(useHostsStore.getState().activeHostId).toBe('h_https_2');
  });

  it('withholds the authenticated client until the candidate URL is identity-verified', async () => {
    let identityHostId = 'someone-else';
    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url.endsWith('/api/v1/identity')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: identityHostId, apiVersion: 1 }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });
    setPlatformBridge(bridge);
    storageMap.set('host-token:h_lan_1', 'aod_token_lan_1');

    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_lan_1',
            name: 'Office PC',
            platform: 'daemon',
            deviceId: 'dev_1',
            endpoints: [{ kind: 'lan', host: '192.168.1.100', port: 3011, secure: false }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_lan_1',
      }),
    );

    await useHostsStore.getState().hydrate();
    const hydrated = useHostsStore.getState().connectionStates.h_lan_1;
    expect(hydrated.candidateBaseUrl).toBe('http://192.168.1.100:3011');
    expect(hydrated.activeBaseUrl).toBeNull();
    expect(hydrated.status).toBe('idle');
    // The token exists, but no authenticated client may be published yet.
    expect(useHostsStore.getState().getApiClientForHost('h_lan_1')).toBeNull();

    // A wrong identity at the candidate URL must not publish the token.
    const failed = await useHostsStore.getState().probeHost('h_lan_1');
    expect(failed.status).toBe('offline');
    expect(failed.activeBaseUrl).toBeNull();
    expect(useHostsStore.getState().getApiClientForHost('h_lan_1')).toBeNull();

    // Matching identity publishes the verified binding and the client.
    identityHostId = 'h_lan_1';
    const connected = await useHostsStore.getState().probeHost('h_lan_1');
    expect(connected.status).toBe('connected');
    expect(connected.activeBaseUrl).toBe('http://192.168.1.100:3011');
    expect(useHostsStore.getState().getApiClientForHost('h_lan_1')).not.toBeNull();
  });

  it('auto-detects window.__AO_HARMONY_BRIDGE__ when present', () => {
    const { bridge } = createStatefulMockBridge(() => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      bodyText: '{}',
    }));
    const harmonyBridge: PlatformBridge = {
      ...bridge,
      platform: 'harmony',
      capabilities: { ...bridge.capabilities, nativeTransport: true, qrScanner: true },
    };
    window.__AO_HARMONY_BRIDGE__ = harmonyBridge;
    resetPlatformBridge();

    const detected = getPlatformBridge();
    expect(detected.platform).toBe('harmony');
    expect(detected.capabilities.nativeTransport).toBe(true);
  });

  it('M4-A: preserves tailscale/relay/lan/tunnel on addCustomEndpoint, deduplicates, and uses 7000ms default race timeout', async () => {
    const seenTimeouts: Array<number | undefined> = [];
    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      seenTimeouts.push(req.timeoutMs);
      if (req.url.endsWith('/api/v1/identity')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_multi', apiVersion: 1 }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });
    setPlatformBridge(bridge);
    storageMap.set('host-token:h_multi', 'aod_multi');

    const initialEndpoints: HostEndpoint[] = [
      { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
      { kind: 'tailscale', host: '100.64.0.9', port: 3011, secure: false },
      { kind: 'tunnel', host: 'h-multi.useao.dev', port: 443, secure: true },
      { kind: 'relay', host: 'relay.useao.dev', port: 443, secure: true },
    ];

    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_multi',
            name: 'Home PC',
            platform: 'daemon',
            endpoints: initialEndpoints,
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_multi',
      }),
    );

    await useHostsStore.getState().hydrate();
    await useHostsStore.getState().addCustomEndpoint('h_multi', 'https://ao.my-domain.com:8443');
    // Adding duplicate custom endpoint should not create duplicate rows
    await useHostsStore.getState().addCustomEndpoint('h_multi', 'https://ao.my-domain.com:8443');

    const updated = useHostsStore.getState().hosts.find((h) => h.id === 'h_multi')!;
    expect(updated.endpoints.map((ep) => `${ep.kind}:${ep.host}:${ep.port}`)).toEqual([
      'lan:192.168.1.100:3011',
      'tailscale:100.64.0.9:3011',
      'custom:ao.my-domain.com:8443',
      'tunnel:h-multi.useao.dev:443',
      'relay:relay.useao.dev:443',
    ]);

    expect(DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS).toBe(7000);
    await raceHostEndpoints(
      [{ kind: 'tunnel', host: 'h-multi.useao.dev', port: 443, secure: true }],
      { expectedHostId: 'h_multi', bridge },
    );
    expect(seenTimeouts[seenTimeouts.length - 1]).toBe(7000);
  });

  it('M4-A: automatically falls back to healthy tunnel when pinned LAN endpoint is unreachable on 5G', async () => {
    let lanReachable = false;
    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url.startsWith('http://192.168.1.100:3011')) {
        if (!lanReachable) {
          throw new Error('LAN unreachable on 5G');
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_home', apiVersion: 1 }),
        };
      }
      if (req.url === 'https://h-home.useao.dev/api/v1/identity') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_home', apiVersion: 1 }),
        };
      }
      if (req.url.endsWith('/api/v1/endpoints')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            endpoints: [
              { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
              { kind: 'tunnel', host: 'h-home.useao.dev', port: 443, secure: true },
            ],
          }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    setPlatformBridge(bridge);
    storageMap.set('host-token:h_home', 'aod_home_secret');

    const lanEp: HostEndpoint = { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false };
    const tunnelEp: HostEndpoint = {
      kind: 'tunnel',
      host: 'h-home.useao.dev',
      port: 443,
      secure: true,
    };
    const lanKey = endpointKey(lanEp);

    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_home',
            name: 'Home PC',
            platform: 'daemon',
            endpoints: [lanEp, tunnelEp],
            pinnedEndpointKey: lanKey,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_home',
      }),
    );

    await useHostsStore.getState().hydrate();
    const fallbackConn = await useHostsStore.getState().probeHost('h_home');
    expect(fallbackConn.status).toBe('connected');
    expect(fallbackConn.activeBaseUrl).toBe('https://h-home.useao.dev');
    expect(fallbackConn.fallbackFromPinned).toBe(true);
    expect(fallbackConn.pinnedFailureReason).toContain('LAN unreachable');
    expect(useHostsStore.getState().getApiClientForHost('h_home')).not.toBeNull();

    // Once back on home Wi-Fi, pinned LAN endpoint succeeds without fallback
    lanReachable = true;
    const directConn = await useHostsStore.getState().probeHost('h_home');
    expect(directConn.status).toBe('connected');
    expect(directConn.activeBaseUrl).toBe('http://192.168.1.100:3011');
    expect(directConn.fallbackFromPinned).toBe(false);
    expect(directConn.pinnedFailureReason).toBeNull();
  });

  it('M4-A: silently syncs /api/v1/endpoints after probeHost succeeds on legacy single-endpoint LAN host', async () => {
    let endpointsHits = 0;
    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url === 'http://192.168.1.100:3011/api/v1/identity') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_legacy', apiVersion: 1 }),
        };
      }
      if (req.url === 'http://192.168.1.100:3011/api/v1/endpoints') {
        endpointsHits += 1;
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            endpoints: [
              { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
              { kind: 'tunnel', host: 'h-legacy.useao.dev', port: 443, secure: true },
            ],
          }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    setPlatformBridge(bridge);
    storageMap.set('host-token:h_legacy', 'aod_legacy_tok');

    window.localStorage.setItem(
      'ao.harmony.hosts.v1',
      JSON.stringify({
        hosts: [
          {
            id: 'h_legacy',
            name: 'Legacy LAN Host',
            platform: 'daemon',
            endpoints: [{ kind: 'lan', host: '192.168.1.100', port: 3011, secure: false }],
            pinnedEndpointKey: null,
            lastConnectedAt: 0,
            createdAt: 0,
          },
        ],
        activeHostId: 'h_legacy',
      }),
    );

    await useHostsStore.getState().hydrate();
    const state = await useHostsStore.getState().probeHost('h_legacy');
    expect(state.status).toBe('connected');

    // Allow silent background refreshHostEndpoints microtasks to settle
    await vi.waitFor(() => {
      const host = useHostsStore.getState().hosts.find((h) => h.id === 'h_legacy');
      expect(host?.endpoints.some((e) => e.host === 'h-legacy.useao.dev' && e.kind === 'tunnel')).toBe(true);
    });
    expect(endpointsHits).toBe(1);

    // Probing again within 5 minutes when multiple endpoints exist does not spam /api/v1/endpoints
    await useHostsStore.getState().probeHost('h_legacy');
    await Promise.resolve();
    expect(endpointsHits).toBe(1);
  });

  it('P1-06: rejects public plaintext HTTP in addCustomEndpoint and forbids pinned HTTPS auto-downgrade to plaintext HTTP', async () => {
    const lanEp: HostEndpoint = { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false };
    const pinnedHttps: HostEndpoint = {
      kind: 'custom',
      host: 'primary.example.com',
      port: 443,
      secure: true,
    };
    const backupHttps: HostEndpoint = {
      kind: 'tunnel',
      host: 'h-backup.useao.dev',
      port: 443,
      secure: true,
    };
    let backupHttpsReachable = false;

    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url === 'https://primary.example.com/api/v1/identity') {
        throw new Error('primary HTTPS unreachable');
      }
      if (req.url === 'http://192.168.1.100:3011/api/v1/identity') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_tls', apiVersion: 1 }),
        };
      }
      if (req.url === 'https://h-backup.useao.dev/api/v1/identity') {
        if (!backupHttpsReachable) throw new Error('backup HTTPS offline');
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_tls', apiVersion: 1 }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    setPlatformBridge(bridge);
    storageMap.set('host-token:h_tls', 'aod_tls_tok');

    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_tls',
      hosts: [
        {
          id: 'h_tls',
          name: 'TLS Host',
          platform: 'daemon',
          endpoints: [lanEp, pinnedHttps],
          pinnedEndpointKey: endpointKey(pinnedHttps),
          lastConnectedAt: 0,
          createdAt: 0,
        },
      ],
      tokensByHostId: { h_tls: 'aod_tls_tok' },
      connectionStates: {},
    });

    // 1. addCustomEndpoint refuses public plaintext domains & public IPs without mutating endpoints
    await expect(
      useHostsStore.getState().addCustomEndpoint('h_tls', 'http://public.example.com:3011'),
    ).rejects.toThrow(SecurityBlockedError);
    await expect(
      useHostsStore.getState().addCustomEndpoint('h_tls', 'http://8.8.8.8:3011'),
    ).rejects.toThrow(SecurityBlockedError);
    expect(useHostsStore.getState().hosts[0].endpoints).toHaveLength(2);

    // 2. Pinned HTTPS unreachable with ONLY a plaintext LAN fallback -> MUST NOT downgrade to HTTP!
    const blockedProbe = await useHostsStore.getState().probeHost('h_tls');
    expect(blockedProbe.status).toBe('offline');
    expect(blockedProbe.activeBaseUrl).toBeNull();
    expect(blockedProbe.lastError).toMatch(/禁止自动降级到明文 HTTP/);
    expect(useHostsStore.getState().getApiClientForHost('h_tls')).toBeNull();

    // 3. Adding a second HTTPS backup allows safe HTTPS -> HTTPS automatic failover
    backupHttpsReachable = true;
    await useHostsStore.getState().addCustomEndpoint('h_tls', 'https://h-backup.useao.dev');
    const safeFailover = await useHostsStore.getState().probeHost('h_tls');
    expect(safeFailover.status).toBe('connected');
    expect(safeFailover.activeBaseUrl).toBe('https://h-backup.useao.dev');
    expect(safeFailover.fallbackFromPinned).toBe(true);
    expect(backupHttps.secure).toBe(true);
  });

  it('P2-02: isolates stale refreshHostEndpoints by host generation/token and preserves fallback notice when pinned endpoint disappears', async () => {
    let resolveStaleRefresh!: (resp: BridgeHttpResponse) => void;
    let endpointsCalls = 0;

    const { bridge, storageMap } = createStatefulMockBridge((req) => {
      if (req.url.endsWith('/api/v1/identity')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({ hostId: 'h_gen', apiVersion: 1 }),
        };
      }
      if (req.url.endsWith('/api/v1/remote-host/devices')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            hostId: 'h_gen',
            deviceId: 'dev_new',
            token: 'aod_new_tok',
            credential: 'pairing-code',
          }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    const origRequest = bridge.transport.request;
    bridge.transport.request = vi.fn(async (req: BridgeHttpRequest) => {
      if (req.url.endsWith('/api/v1/endpoints')) {
        endpointsCalls += 1;
        if (endpointsCalls === 1) {
          return new Promise<BridgeHttpResponse>((resolve) => {
            resolveStaleRefresh = resolve;
          });
        }
        // Second call returns a list where the pinned LAN endpoint has disappeared
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          bodyText: JSON.stringify({
            endpoints: [{ kind: 'tunnel', host: 'h-fresh.useao.dev', port: 443, secure: true }],
          }),
        };
      }
      return origRequest(req);
    });

    setPlatformBridge(bridge);
    storageMap.set('host-token:h_gen', 'aod_old_tok');

    const oldLan: HostEndpoint = { kind: 'lan', host: '192.168.1.50', port: 3011, secure: false };
    const newLan: HostEndpoint = { kind: 'lan', host: '192.168.9.99', port: 3011, secure: false };
    const tunnelEp: HostEndpoint = { kind: 'tunnel', host: 'h-fresh.useao.dev', port: 443, secure: true };

    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_gen',
      hosts: [
        {
          id: 'h_gen',
          name: 'Gen Host',
          platform: 'daemon',
          endpoints: [oldLan],
          pinnedEndpointKey: null,
          lastConnectedAt: 1,
          createdAt: 1,
        },
      ],
      tokensByHostId: { h_gen: 'aod_old_tok' },
      connectionStates: {
        h_gen: {
          status: 'connected',
          activeEndpoint: oldLan,
          candidateBaseUrl: 'http://192.168.1.50:3011',
          activeBaseUrl: 'http://192.168.1.50:3011',
          latencyMs: 10,
          apiVersion: 1,
          lastCheckedAt: 1,
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    });

    // Start refresh #1 (in flight)
    const staleRefreshPromise = useHostsStore.getState().refreshHostEndpoints('h_gen');

    // While refresh #1 is in flight, delete host and re-pair same hostId with new endpoints
    await useHostsStore.getState().removeHost('h_gen');
    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_gen',
      hosts: [
        {
          id: 'h_gen',
          name: 'Re-paired Gen Host',
          platform: 'daemon',
          endpoints: [newLan, tunnelEp],
          pinnedEndpointKey: endpointKey(newLan),
          lastConnectedAt: 2,
          createdAt: 2,
        },
      ],
      tokensByHostId: { h_gen: 'aod_new_tok' },
      connectionStates: {
        h_gen: {
          status: 'connected',
          activeEndpoint: tunnelEp,
          candidateBaseUrl: 'https://h-fresh.useao.dev',
          activeBaseUrl: 'https://h-fresh.useao.dev',
          latencyMs: 25,
          apiVersion: 1,
          lastCheckedAt: 2,
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    });

    // Resolve stale refresh #1 with old snapshot -> MUST NOT overwrite newLan/tunnelEp!
    resolveStaleRefresh({
      status: 200,
      statusText: 'OK',
      headers: {},
      bodyText: JSON.stringify({
        endpoints: [{ kind: 'lan', host: '10.0.0.1', port: 3011, secure: false }],
      }),
    });
    await staleRefreshPromise;

    const afterStale = useHostsStore.getState().hosts.find((h) => h.id === 'h_gen')!;
    expect(afterStale.endpoints.some((e) => e.host === '10.0.0.1')).toBe(false);
    expect(afterStale.endpoints.some((e) => e.host === '192.168.9.99')).toBe(true);

    // Refresh #2 drops the pinned LAN endpoint -> pinnedEndpointKey preserved + fallbackFromPinned surfaced!
    await useHostsStore.getState().refreshHostEndpoints('h_gen');
    const hostAfterDrop = useHostsStore.getState().hosts.find((h) => h.id === 'h_gen')!;
    const connAfterDrop = useHostsStore.getState().connectionStates.h_gen;
    expect(hostAfterDrop.pinnedEndpointKey).toBe(endpointKey(newLan));
    expect(connAfterDrop.fallbackFromPinned).toBe(true);
    expect(connAfterDrop.pinnedFailureReason).toMatch(/消失/);

    // Subsequent probeHost also preserves fallbackFromPinned when pinnedEndpointKey is absent from endpoints
    const probed = await useHostsStore.getState().probeHost('h_gen');
    expect(probed.status).toBe('connected');
    expect(probed.activeBaseUrl).toBe('https://h-fresh.useao.dev');
    expect(probed.fallbackFromPinned).toBe(true);
  });
});
