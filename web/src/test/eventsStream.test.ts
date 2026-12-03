import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AOEventStreamClient,
  DEFAULT_SSE_CONNECT_TIMEOUT_MS,
  DEFAULT_SSE_FAILOVER_THRESHOLD,
  DEFAULT_SSE_IDLE_TIMEOUT_MS,
  DEFAULT_SSE_MAX_BUFFER_BYTES,
  DEFAULT_SSE_MAX_FRAME_BYTES,
  DEFAULT_SSE_STABLE_WINDOW_MS,
  normalizeDeprioritizedKey,
  QUICK_TUNNEL_POLL_MS,
  raceHostEndpoints,
  shouldUseQuickTunnelPolling,
  SseChunkParser,
  SseFrameOverflowError,
  type AOStreamEvent,
} from '../api';
import {
  createWebPlatformBridge,
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeStreamHandlers,
  type BridgeStreamRequest,
  type PlatformBridge,
} from '../bridge';
import { useEventsStore, useHostsStore } from '../stores';

describe('SSE event engine & Quick Tunnel polling fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parses SSE frames across arbitrary chunk boundaries', () => {
    const parser = new SseChunkParser();
    expect(parser.feed('event: cursor\nid: 12')).toEqual([]);
    expect(parser.feed('952\ndata: {}\n\n')).toEqual([
      { event: 'cursor', id: '12952', data: '{}' },
    ]);
    expect(parser.feed(': keep-alive\n\nevent: session.updated\nid: 12953\ndata: {"id":"ao-1"}\n\n')).toEqual([
      { event: 'session.updated', id: '12953', data: '{"id":"ao-1"}' },
    ]);
  });

  it('connects SSE, tracks cursor, handles server cursor reset, and reconnects with exponential backoff', async () => {
    const openedReqs: BridgeStreamRequest[] = [];
    let currentHandlers: BridgeStreamHandlers | null = null;
    const closeSpy = vi.fn();

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          openedReqs.push(req);
          currentHandlers = handlers;
          return { close: closeSpy };
        }),
      },
    } as unknown as PlatformBridge;

    const events: AOStreamEvent[] = [];
    const cursorChanges: string[] = [];
    const cursorResets: string[] = [];

    const client = new AOEventStreamClient({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_test',
      hostId: 'h_1',
      bridge,
      jitterFn: () => 0,
      onEvent: (ev) => events.push(ev),
      onCursorChange: (c) => cursorChanges.push(c),
      onCursorReset: (c) => cursorResets.push(c),
    });

    expect(client.getMode()).toBe('sse');
    client.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(openedReqs).toHaveLength(1);
    expect(openedReqs[0].url).toBe('http://192.168.1.100:3011/api/v1/events?after=latest');

    currentHandlers!.onOpen?.({ status: 200, headers: {} });
    currentHandlers!.onChunk('event: cursor\nid: 500\ndata: {}\n\n');

    expect(cursorChanges).toEqual(['500']);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('cursor');

    // Simulate disconnect -> reconnect after 1000ms (attempt 0 with jitter=0)
    currentHandlers!.onClose();
    await vi.advanceTimersByTimeAsync(999);
    expect(openedReqs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(openedReqs).toHaveLength(2);
    expect(openedReqs[1].url).toBe('http://192.168.1.100:3011/api/v1/events?after=500');
    expect(openedReqs[1].headers?.['Last-Event-ID']).toBe('500');

    // Simulate server trimmed cursor header X-AO-Event-After + valid heartbeat to confirm healthy stream
    currentHandlers!.onOpen?.({ status: 200, headers: { 'x-ao-event-after': '888' } });
    expect(cursorResets).toEqual(['888']);
    expect(client.getCursor()).toBe('888');
    currentHandlers!.onChunk(': keep-alive\n\n');

    // Simulate two consecutive failures -> backoff 1000ms then 2000ms
    currentHandlers!.onClose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(openedReqs).toHaveLength(3);

    currentHandlers!.onClose();
    await vi.advanceTimersByTimeAsync(1999);
    expect(openedReqs).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(openedReqs).toHaveLength(4);

    client.stop();
    expect(closeSpy).toHaveBeenCalled();
  });

  it('automatically enables 2-second polling fallback for *.trycloudflare.com hosts', async () => {
    expect(shouldUseQuickTunnelPolling('https://demo-abc.trycloudflare.com')).toBe(true);
    expect(shouldUseQuickTunnelPolling('https://ao.example.com')).toBe(false);

    const openSseSpy = vi.fn();
    const pollTickSpy = vi.fn();

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: openSseSpy,
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://demo-abc.trycloudflare.com',
      token: 'aod_test',
      hostId: 'h_cf',
      bridge,
      onPollTick: pollTickSpy,
    });

    expect(client.getMode()).toBe('polling');
    client.start();

    // Immediate first tick
    expect(pollTickSpy).toHaveBeenCalledTimes(1);
    expect(openSseSpy).not.toHaveBeenCalled();

    // Fires every QUICK_TUNNEL_POLL_MS (2000ms)
    await vi.advanceTimersByTimeAsync(QUICK_TUNNEL_POLL_MS);
    expect(pollTickSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(QUICK_TUNNEL_POLL_MS * 2);
    expect(pollTickSpy).toHaveBeenCalledTimes(4);

    client.stop();
    await vi.advanceTimersByTimeAsync(QUICK_TUNNEL_POLL_MS * 2);
    expect(pollTickSpy).toHaveBeenCalledTimes(4);
  });

  it('supports switching an active SSE client to polling mode dynamically', async () => {
    const closeSpy = vi.fn();
    const pollTickSpy = vi.fn();
    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async () => ({ close: closeSpy })),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://custom-proxy.example.com',
      token: 'aod_test',
      hostId: 'h_custom',
      bridge,
      onPollTick: pollTickSpy,
    });

    expect(client.getMode()).toBe('sse');
    client.start();
    await vi.advanceTimersByTimeAsync(0);

    client.switchToPolling();
    expect(client.getMode()).toBe('polling');
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(pollTickSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(QUICK_TUNNEL_POLL_MS);
    expect(pollTickSpy).toHaveBeenCalledTimes(2);
    client.stop();
  });

  it('M4-A: proactively closes and reconnects SSE after idle watchdog timeout, while keep-alive chunks reset it', async () => {
    expect(DEFAULT_SSE_IDLE_TIMEOUT_MS).toBe(120_000);
    const openedReqs: BridgeStreamRequest[] = [];
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    let currentHandlers: BridgeStreamHandlers | null = null;

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          openedReqs.push(req);
          currentHandlers = handlers;
          const closeSpy = vi.fn();
          closeSpies.push(closeSpy);
          return { close: closeSpy };
        }),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://h-demo.useao.dev',
      token: 'aod_test',
      hostId: 'h_1',
      bridge,
      jitterFn: () => 0,
      idleTimeoutMs: 120_000,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);
    currentHandlers!.onOpen?.({ status: 200, headers: {} });
    currentHandlers!.onChunk('event: cursor\nid: 900\ndata: {}\n\n');

    // Keep-alive comment at 90s resets the 120s watchdog
    await vi.advanceTimersByTimeAsync(90_000);
    currentHandlers!.onChunk(': keep-alive\n\n');
    expect(closeSpies[0]).not.toHaveBeenCalled();

    // Another 119s passes -> still open
    await vi.advanceTimersByTimeAsync(119_000);
    expect(closeSpies[0]).not.toHaveBeenCalled();
    expect(openedReqs).toHaveLength(1);

    // Final 1s hits 120s idle -> closes stalled socket and reconnects after 1s backoff
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(openedReqs).toHaveLength(2);
    expect(openedReqs[1].headers?.['Last-Event-ID']).toBe('900');

    client.stop();
  });

  it('M4-A: triggers hostsStore.probeHost endpoint failover after 2 consecutive SSE failures on the same baseUrl', async () => {
    expect(DEFAULT_SSE_FAILOVER_THRESHOLD).toBe(2);
    let currentHandlers: BridgeStreamHandlers | null = null;

    const openEventStream = vi.fn(async (_req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
      currentHandlers = handlers;
      return { close: vi.fn() };
    });

    const bridge = {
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
        request: vi.fn(async (req) => {
          if (req.url.startsWith('http://192.168.1.100:3011')) {
            throw new Error('LAN dead');
          }
          if (req.url === 'https://h-failover.useao.dev/api/v1/identity') {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({ hostId: 'h_failover', apiVersion: 1 }),
            };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
        }),
        openEventStream,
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
    } as PlatformBridge;

    setPlatformBridge(bridge);
    useHostsStore.getState().resetStoreForTesting();
    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_failover',
      hosts: [
        {
          id: 'h_failover',
          name: 'Home PC',
          platform: 'daemon',
          endpoints: [
            { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
            { kind: 'tunnel', host: 'h-failover.useao.dev', port: 443, secure: true },
          ],
          pinnedEndpointKey: null,
          lastConnectedAt: Date.now(),
          createdAt: Date.now(),
        },
      ],
      tokensByHostId: { h_failover: 'aod_tok' },
      connectionStates: {
        h_failover: {
          status: 'connected',
          activeEndpoint: { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
          candidateBaseUrl: 'http://192.168.1.100:3011',
          activeBaseUrl: 'http://192.168.1.100:3011',
          latencyMs: 12,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    });

    const probeSpy = vi.spyOn(useHostsStore.getState(), 'probeHost');

    try {
      useEventsStore.getState().connectHostStream({
        hostId: 'h_failover',
        baseUrl: 'http://192.168.1.100:3011',
        token: 'aod_tok',
      });
      await vi.advanceTimersByTimeAsync(0);

      // Failure #1 -> should NOT trigger failover yet
      currentHandlers!.onError({ message: 'socket reset' });
      expect(probeSpy).not.toHaveBeenCalled();

      // Reconnect #1 fires and fails (Failure #2) -> triggers hostsStore.probeHost('h_failover', { deprioritizeBaseUrl })
      await vi.advanceTimersByTimeAsync(1500);
      currentHandlers!.onError({ message: 'connection refused' });
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(probeSpy).toHaveBeenCalledWith('h_failover', {
        deprioritizeBaseUrl: 'http://192.168.1.100:3011',
      });

      // Advance past 250ms endpoint race grace window so tunnel wins
      await vi.advanceTimersByTimeAsync(500);
      expect(useHostsStore.getState().connectionStates.h_failover.status).toBe('connected');
      expect(useHostsStore.getState().connectionStates.h_failover.activeBaseUrl).toBe(
        'https://h-failover.useao.dev',
      );
    } finally {
      useEventsStore.getState().disconnectStream();
      probeSpy.mockRestore();
      resetPlatformBridge();
    }
  });

  it('P1-04: webBridge rejects 2xx non-text/event-stream responses (e.g. HTML error page) before onOpen', async () => {
    vi.useRealTimers();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      type: 'basic',
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
      text: async () => '<html><body>502 Bad Gateway</body></html>',
      body: null,
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const bridge = createWebPlatformBridge({ useProxy: false });
      const onOpen = vi.fn();
      const onChunk = vi.fn();
      const onError = vi.fn();
      const onClose = vi.fn();

      await bridge.transport.openEventStream(
        { url: 'https://ao.example.com/api/v1/events' },
        { onOpen, onChunk, onError, onClose },
      );

      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onOpen).not.toHaveBeenCalled();
      expect(onChunk).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 200,
          code: 'SSE_INVALID_CONTENT_TYPE',
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('P1-04: does not clear consecutiveFailures on bare onOpen and fails over even when broken SSE endpoint still serves /identity 200', async () => {
    expect(DEFAULT_SSE_STABLE_WINDOW_MS).toBe(10_000);
    let currentHandlers: BridgeStreamHandlers | null = null;

    const openEventStream = vi.fn(async (_req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
      currentHandlers = handlers;
      return { close: vi.fn() };
    });

    // BOTH LAN and Tunnel answer 200 OK on /api/v1/identity with the same hostId,
    // simulating a proxy whose REST /identity is healthy while SSE drops immediately.
    const bridge = {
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
        request: vi.fn(async (req) => {
          if (
            req.url === 'http://192.168.1.100:3011/api/v1/identity' ||
            req.url === 'https://h-backup.useao.dev/api/v1/identity'
          ) {
            return {
              status: 200,
              statusText: 'OK',
              headers: {},
              bodyText: JSON.stringify({ hostId: 'h_sse_broken', apiVersion: 1 }),
            };
          }
          return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
        }),
        openEventStream,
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
    } as PlatformBridge;

    setPlatformBridge(bridge);
    useHostsStore.getState().resetStoreForTesting();
    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_sse_broken',
      hosts: [
        {
          id: 'h_sse_broken',
          name: 'Dual Endpoint Host',
          platform: 'daemon',
          endpoints: [
            { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
            { kind: 'tunnel', host: 'h-backup.useao.dev', port: 443, secure: true },
          ],
          pinnedEndpointKey: null,
          lastConnectedAt: Date.now(),
          createdAt: Date.now(),
        },
      ],
      tokensByHostId: { h_sse_broken: 'aod_tok' },
      connectionStates: {
        h_sse_broken: {
          status: 'connected',
          activeEndpoint: { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
          candidateBaseUrl: 'http://192.168.1.100:3011',
          activeBaseUrl: 'http://192.168.1.100:3011',
          latencyMs: 5,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    });

    try {
      useEventsStore.getState().connectHostStream({
        hostId: 'h_sse_broken',
        baseUrl: 'http://192.168.1.100:3011',
        token: 'aod_tok',
      });
      await vi.advanceTimersByTimeAsync(0);

      // Attempt 1: proxy returns 200 headers (onOpen) then immediately drops with zero events
      currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
      currentHandlers!.onClose();

      // Reconnect #1 arrives -> again onOpen then immediate drop (must NOT have reset counter!)
      await vi.advanceTimersByTimeAsync(1500);
      currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
      currentHandlers!.onClose();

      // Failover probe deprioritizes LAN despite its healthy /identity and selects backup tunnel
      await vi.advanceTimersByTimeAsync(500);
      expect(useHostsStore.getState().connectionStates.h_sse_broken.status).toBe('connected');
      expect(useHostsStore.getState().connectionStates.h_sse_broken.activeBaseUrl).toBe(
        'https://h-backup.useao.dev',
      );
    } finally {
      useEventsStore.getState().disconnectStream();
      resetPlatformBridge();
    }
  });

  it('P1-04: resets consecutiveFailures after stable open window (10s) even without events', async () => {
    let currentHandlers: BridgeStreamHandlers | null = null;
    const failoverSpy = vi.fn();
    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (_req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          currentHandlers = handlers;
          return { close: vi.fn() };
        }),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://ao.example.com',
      token: 'aod_tok',
      hostId: 'h_stable',
      bridge,
      jitterFn: () => 0,
      stableWindowMs: 10_000,
      failoverThreshold: 2,
      onEndpointFailoverNeeded: failoverSpy,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);

    // First immediate drop -> consecutiveFailures = 1
    currentHandlers!.onOpen?.({ status: 200, headers: {} });
    currentHandlers!.onClose();
    expect(failoverSpy).not.toHaveBeenCalled();

    // Reconnect and stay open cleanly for 10s -> counter resets to 0
    await vi.advanceTimersByTimeAsync(1000);
    currentHandlers!.onOpen?.({ status: 200, headers: {} });
    await vi.advanceTimersByTimeAsync(10_000);

    // Subsequent single drop should now be failure #1, NOT #2
    currentHandlers!.onClose();
    expect(failoverSpy).not.toHaveBeenCalled();
    client.stop();
  });

  it('P2-01: starts handshake timeout before openEventStream headers arrive and switches to idle timer after onOpen', async () => {
    expect(DEFAULT_SSE_CONNECT_TIMEOUT_MS).toBe(15_000);
    const openedReqs: BridgeStreamRequest[] = [];
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    let currentHandlers: BridgeStreamHandlers | null = null;

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          openedReqs.push(req);
          currentHandlers = handlers;
          const closeSpy = vi.fn();
          closeSpies.push(closeSpy);
          return { close: closeSpy };
        }),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://slow-headers.example.com',
      token: 'aod_tok',
      hostId: 'h_handshake',
      bridge,
      jitterFn: () => 0,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 30_000,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getStatus()).toBe('connecting');
    expect(openedReqs).toHaveLength(1);

    // Proxy never sends response headers (onOpen never fires) -> 5s handshake watchdog fires
    await vi.advanceTimersByTimeAsync(4_999);
    expect(closeSpies[0]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe('reconnecting');

    // Reconnect #2 receives onOpen at 2s -> handshake timer disarms, 30s idle timer takes over
    await vi.advanceTimersByTimeAsync(1_000);
    expect(openedReqs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    expect(client.getStatus()).toBe('connected');

    // Past original 5s handshake mark -> still open because idle watchdog is 30s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closeSpies[1]).not.toHaveBeenCalled();
    expect(client.getStatus()).toBe('connected');

    // Crossing 30s idle triggers idle watchdog close
    await vi.advanceTimersByTimeAsync(20_000);
    expect(closeSpies[1]).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe('reconnecting');

    client.stop();
  });

  it('P1-13: enforces independent SSE frame and unparsed buffer limits, closes stream, and reconnects preserving last valid cursor', async () => {
    expect(DEFAULT_SSE_MAX_FRAME_BYTES).toBe(2 * 1024 * 1024);
    expect(DEFAULT_SSE_MAX_BUFFER_BYTES).toBe(2 * 1024 * 1024);

    // 1. Direct parser unit assertions for independent frame vs buffer caps
    const frameCapped = new SseChunkParser({ maxFrameBytes: 64, maxBufferBytes: 256 });
    expect(() => frameCapped.feed(`data: ${'A'.repeat(80)}\n\n`)).toThrow(SseFrameOverflowError);
    try {
      frameCapped.feed(`data: ${'A'.repeat(80)}\n\n`);
    } catch (err) {
      expect((err as SseFrameOverflowError).kind).toBe('frame');
    }

    const bufferCapped = new SseChunkParser({ maxFrameBytes: 256, maxBufferBytes: 64 });
    expect(() => bufferCapped.feed(`data: ${'B'.repeat(80)}`)).toThrow(SseFrameOverflowError);
    try {
      bufferCapped.feed(`data: ${'B'.repeat(80)}`);
    } catch (err) {
      expect((err as SseFrameOverflowError).kind).toBe('buffer');
    }

    // 2. End-to-end client behavior: preserves last complete cursor, closes stream, and backs off
    const openedReqs: BridgeStreamRequest[] = [];
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    let currentHandlers: BridgeStreamHandlers | null = null;
    const events: AOStreamEvent[] = [];

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          openedReqs.push(req);
          currentHandlers = handlers;
          const closeSpy = vi.fn();
          closeSpies.push(closeSpy);
          return { close: closeSpy };
        }),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://ao.example.com',
      token: 'aod_tok',
      hostId: 'h_cap',
      bridge,
      jitterFn: () => 0,
      maxFrameBytes: 128,
      maxBufferBytes: 128,
      onEvent: (ev) => events.push(ev),
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    currentHandlers!.onChunk('event: session.updated\nid: 700\ndata: {"ok":true}\n\n');
    expect(client.getCursor()).toBe('700');
    expect(events).toHaveLength(1);

    // Feed an unbounded chunk with no frame terminator exceeding 128 bytes
    currentHandlers!.onChunk(`id: 701\ndata: ${'Z'.repeat(200)}`);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe('reconnecting');
    // Cursor MUST stay at last complete valid frame (700), never advanced to 701
    expect(client.getCursor()).toBe('700');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(openedReqs).toHaveLength(2);
    expect(openedReqs[1].url).toBe('https://ao.example.com/api/v1/events?after=700');
    expect(openedReqs[1].headers?.['Last-Event-ID']).toBe('700');

    client.stop();
  });

  it('P2-07: handles CRLF split across chunk boundaries without manufacturing fake frame boundaries', () => {
    const parser = new SseChunkParser();

    // Split right between \r and \n on every field line and multi-line data + empty chunk in between
    expect(parser.feed('id: 901\r')).toEqual([]);
    expect(parser.feed('')).toEqual([]);
    expect(parser.feed('\nevent: session.updated\r')).toEqual([]);
    expect(parser.feed('\ndata: line-1\r')).toEqual([]);
    expect(parser.feed('\ndata: line-2\r\n\r')).toEqual([
      {
        id: '901',
        event: 'session.updated',
        data: 'line-1\nline-2',
      },
    ]);
    // Trailing \n of the frame-ending CRLF must be consumed cleanly with no phantom frame
    expect(parser.feed('\n')).toEqual([]);

    // Next frame immediately following parses cleanly
    expect(parser.feed('id: 902\r')).toEqual([]);
    expect(parser.feed('\ndata: next\r\n\r\n')).toEqual([
      {
        id: '902',
        event: 'message',
        data: 'next',
      },
    ]);

    // Bare \r followed by \r\n DOES end the frame
    expect(parser.feed('data: bare-cr\r')).toEqual([]);
    expect(parser.feed('\r\n')).toEqual([
      {
        id: undefined,
        event: 'message',
        data: 'bare-cr',
      },
    ]);
  });

  it('P1-04: triggers failover after 2 consecutive silent idle timeouts even when 10s header-only stable window elapses each round, and resets only on real data/heartbeat', async () => {
    let currentHandlers: BridgeStreamHandlers | null = null;
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    const failoverSpy = vi.fn();

    const bridge = {
      platform: 'web',
      transport: {
        openEventStream: vi.fn(async (_req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
          currentHandlers = handlers;
          const closeSpy = vi.fn();
          closeSpies.push(closeSpy);
          return { close: closeSpy };
        }),
      },
    } as unknown as PlatformBridge;

    const client = new AOEventStreamClient({
      baseUrl: 'https://silent-proxy.example.com/AppA',
      token: 'aod_tok',
      hostId: 'h_silent',
      bridge,
      jitterFn: () => 0,
      stableWindowMs: DEFAULT_SSE_STABLE_WINDOW_MS, // 10s
      idleTimeoutMs: DEFAULT_SSE_IDLE_TIMEOUT_MS, // 120s
      failoverThreshold: DEFAULT_SSE_FAILOVER_THRESHOLD, // 2
      onEndpointFailoverNeeded: failoverSpy,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);

    // Round 1: valid 200 text/event-stream headers, 10s stable window elapses, ZERO events/heartbeats -> 120s idle timeout
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    await vi.advanceTimersByTimeAsync(10_000); // stableWindow fires
    await vi.advanceTimersByTimeAsync(110_000); // 120s idle timeout fires (#1)
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(failoverSpy).not.toHaveBeenCalled();

    // Round 2: reconnect after 1s -> valid headers -> 10s stable window fires again (MUST NOT clear silent idle counter!) -> 120s idle timeout (#2) -> FAILOVER!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closeSpies).toHaveLength(2);
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    await vi.advanceTimersByTimeAsync(10_000); // stableWindow fires
    await vi.advanceTimersByTimeAsync(110_000); // 120s idle timeout fires (#2)
    expect(closeSpies[1]).toHaveBeenCalledTimes(1);
    expect(failoverSpy).toHaveBeenCalledTimes(1);
    expect(failoverSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: 'h_silent',
        failedBaseUrl: 'https://silent-proxy.example.com/AppA',
        consecutiveFailures: 2,
      }),
    );

    // Round 3: receives a real heartbeat comment -> clears silent idle counter so a subsequent single idle timeout does NOT trigger failover
    await vi.advanceTimersByTimeAsync(1_000);
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    currentHandlers!.onChunk(': keepalive\n');
    await vi.advanceTimersByTimeAsync(120_000); // single idle timeout after real data (not silent)
    expect(failoverSpy).toHaveBeenCalledTimes(1);

    // Round 4: silent idle #1 after reset -> still no failover until #2
    await vi.advanceTimersByTimeAsync(1_000);
    currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(failoverSpy).toHaveBeenCalledTimes(1);

    client.stop();
  });

  it('P1-04: raceHostEndpoints deprioritization key lowercases scheme/host only and preserves case-sensitive basePath', async () => {
    vi.useRealTimers();
    const requestMock = vi.fn(async (req: { url: string }) => {
      if (
        req.url === 'https://ao.example.com/TeamA/api/v1/identity' ||
        req.url === 'https://ao.example.com/teama/api/v1/identity'
      ) {
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ hostId: 'h_case', apiVersion: 1 }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    const mockBridge = {
      platform: 'web',
      transport: { request: requestMock },
    } as unknown as PlatformBridge;

    const result = await raceHostEndpoints(
      [
        { kind: 'custom', host: 'ao.example.com', port: 443, secure: true, basePath: '/TeamA' },
        { kind: 'custom', host: 'ao.example.com', port: 443, secure: true, basePath: '/teama' },
      ],
      {
        expectedHostId: 'h_case',
        // Uppercase scheme & host MUST match `/TeamA`, while preserving `/teama` as non-deprioritized!
        deprioritizeBaseUrl: 'HTTPS://AO.EXAMPLE.COM/TeamA/',
        graceWindowMs: 10,
        bridge: mockBridge,
      },
    );

    expect(result.baseUrl).toBe('https://ao.example.com/teama');
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://ao.example.com/teama/api/v1/identity' }),
    );
  });

  it('N01: webBridge rejects 2xx non-SSE large stream with bounded <=512 B read, cancels stream immediately, and never calls res.text()', async () => {
    vi.useRealTimers();
    let pullCount = 0;
    const cancelSpy = vi.fn();
    const textSpy = vi.fn(async () => 'MUST_NEVER_CALL_UNBOUNDED_TEXT');

    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        // Each chunk is 1024 bytes (> 512 B cap); an unbounded reader would loop 1000 times (~1 MiB).
        const chunk = new Uint8Array(1024).fill(65); // 'A'
        controller.enqueue(chunk);
        if (pullCount >= 1000) {
          controller.close();
        }
      },
      cancel() {
        cancelSpy();
      },
    });

    const fetchMock = vi.fn(async () => ({
      ok: true,
      type: 'basic',
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
      text: textSpy,
      body: hugeStream,
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const bridge = createWebPlatformBridge({ useProxy: false });
      const onOpen = vi.fn();
      const onChunk = vi.fn();
      const onError = vi.fn();
      const onClose = vi.fn();

      await bridge.transport.openEventStream(
        { url: 'https://ao.example.com/api/v1/events' },
        { onOpen, onChunk, onError, onClose },
      );

      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(textSpy).not.toHaveBeenCalled();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      // Stopped immediately after hitting the 512 B cap (only initial pull(s), never the full 1000 chunks)
      expect(pullCount).toBeLessThanOrEqual(2);
      expect(onOpen).not.toHaveBeenCalled();
      expect(onChunk).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 200,
          code: 'SSE_INVALID_CONTENT_TYPE',
        }),
      );
      const errMsg = String(onError.mock.calls[0][0].message);
      expect(errMsg.length).toBeLessThan(260);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('M4-R5: preserves case-sensitive basePath (/ApiV1 vs /apiv1) across full eventsStore -> hostsStore -> probeHost -> raceHostEndpoints chain', async () => {
    // 1. Canonical key helper lowercases ONLY scheme+host (and strips default port & trailing slashes), preserving basePath case
    expect(normalizeDeprioritizedKey('HTTPS://AO.EXAMPLE.COM:443/ApiV1///')).toBe(
      'https://ao.example.com/ApiV1',
    );
    expect(normalizeDeprioritizedKey('https://ao.example.com/apiv1/')).toBe(
      'https://ao.example.com/apiv1',
    );
    expect(normalizeDeprioritizedKey('https://ao.example.com/ApiV1')).not.toBe(
      normalizeDeprioritizedKey('https://ao.example.com/apiv1'),
    );

    // 2. End-to-end integration: same origin, two endpoints differing ONLY in basePath case (/ApiV1 vs /apiv1),
    // BOTH returning 200 OK on /api/v1/identity.
    const openedStreamUrls: string[] = [];
    let currentHandlers: BridgeStreamHandlers | null = null;
    const identityProbeUrls: string[] = [];

    const openEventStream = vi.fn(async (req: BridgeStreamRequest, handlers: BridgeStreamHandlers) => {
      openedStreamUrls.push(req.url);
      currentHandlers = handlers;
      return { close: vi.fn() };
    });

    const requestMock = vi.fn(async (req: { url: string }) => {
      if (req.url.endsWith('/api/v1/identity')) {
        identityProbeUrls.push(req.url);
      }
      if (
        req.url === 'https://ao.example.com/ApiV1/api/v1/identity' ||
        req.url === 'https://ao.example.com/apiv1/api/v1/identity' ||
        req.url === 'http://192.168.1.100:3011/ApiV1/api/v1/identity' ||
        req.url === 'https://h-case-backup.useao.dev/apiv1/api/v1/identity'
      ) {
        const hostId = req.url.includes('ao.example.com') ? 'h_case_chain' : 'h_case_lan';
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ hostId, apiVersion: 1 }),
        };
      }
      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '{}' };
    });

    const bridge = {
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
        request: requestMock,
        openEventStream,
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
    } as PlatformBridge;

    setPlatformBridge(bridge);
    useHostsStore.getState().resetStoreForTesting();
    useHostsStore.setState({
      hydrated: true,
      activeHostId: 'h_case_chain',
      hosts: [
        {
          id: 'h_case_chain',
          name: 'Case Path Host',
          platform: 'daemon',
          endpoints: [
            { kind: 'custom', host: 'ao.example.com', port: 443, secure: true, basePath: '/ApiV1' },
            { kind: 'custom', host: 'ao.example.com', port: 443, secure: true, basePath: '/apiv1' },
          ],
          pinnedEndpointKey: null,
          lastConnectedAt: Date.now(),
          createdAt: Date.now(),
        },
        {
          id: 'h_case_lan',
          name: 'Case LAN + Tunnel Host',
          platform: 'daemon',
          endpoints: [
            { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false, basePath: '/ApiV1' },
            {
              kind: 'tunnel',
              host: 'h-case-backup.useao.dev',
              port: 443,
              secure: true,
              basePath: '/apiv1',
            },
          ],
          pinnedEndpointKey: null,
          lastConnectedAt: Date.now(),
          createdAt: Date.now(),
        },
      ],
      tokensByHostId: { h_case_chain: 'aod_case_tok', h_case_lan: 'aod_lan_tok' },
      connectionStates: {
        h_case_chain: {
          status: 'connected',
          activeEndpoint: {
            kind: 'custom',
            host: 'ao.example.com',
            port: 443,
            secure: true,
            basePath: '/ApiV1',
          },
          candidateBaseUrl: 'https://ao.example.com/ApiV1',
          activeBaseUrl: 'https://ao.example.com/ApiV1',
          latencyMs: 10,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
        h_case_lan: {
          status: 'connected',
          activeEndpoint: {
            kind: 'lan',
            host: '192.168.1.100',
            port: 3011,
            secure: false,
            basePath: '/ApiV1',
          },
          candidateBaseUrl: 'http://192.168.1.100:3011/ApiV1',
          activeBaseUrl: 'http://192.168.1.100:3011/ApiV1',
          latencyMs: 5,
          apiVersion: 1,
          lastCheckedAt: Date.now(),
          lastError: null,
          lockoutUntil: null,
          fallbackFromPinned: false,
          pinnedFailureReason: null,
        },
      },
    });

    const probeSpy = vi.spyOn(useHostsStore.getState(), 'probeHost');

    try {
      // Connect with uppercase scheme/host and trailing slash while preserving /ApiV1
      useEventsStore.getState().connectHostStream({
        hostId: 'h_case_chain',
        baseUrl: 'HTTPS://AO.EXAMPLE.COM/ApiV1/',
        token: 'aod_case_tok',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(openedStreamUrls).toEqual(['https://ao.example.com/ApiV1/api/v1/events?after=latest']);

      // Consecutive SSE failures #1 and #2 on /ApiV1 trigger real eventsStore -> hostsStore.probeHost -> raceHostEndpoints
      currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
      currentHandlers!.onClose();
      await vi.advanceTimersByTimeAsync(1500);
      currentHandlers!.onOpen?.({ status: 200, headers: { 'content-type': 'text/event-stream' } });
      currentHandlers!.onClose();

      expect(probeSpy).toHaveBeenCalledWith('h_case_chain', {
        deprioritizeBaseUrl: 'https://ao.example.com/ApiV1',
      });

      // Advance past endpoint race grace window -> MUST switch to /apiv1 (NOT keep /ApiV1 or wrongly demote /apiv1!)
      await vi.advanceTimersByTimeAsync(500);
      expect(useHostsStore.getState().connectionStates.h_case_chain.status).toBe('connected');
      expect(useHostsStore.getState().connectionStates.h_case_chain.activeBaseUrl).toBe(
        'https://ao.example.com/apiv1',
      );
      expect(identityProbeUrls).toEqual(['https://ao.example.com/apiv1/api/v1/identity']);

      // Subsequent probeHost within TTL MUST still keep /ApiV1 deprioritized and choose /apiv1
      identityProbeUrls.length = 0;
      const reProbePromise = useHostsStore.getState().probeHost('h_case_chain');
      await vi.advanceTimersByTimeAsync(500);
      const reProbe = await reProbePromise;
      expect(reProbe.status).toBe('connected');
      expect(reProbe.activeBaseUrl).toBe('https://ao.example.com/apiv1');
      expect(identityProbeUrls).toEqual(['https://ao.example.com/apiv1/api/v1/identity']);

      // eventsStore stream key MUST distinguish /ApiV1 from /apiv1 (opens a new stream),
      // while treating scheme/host casing + trailing slash on /apiv1 as the SAME stream.
      const beforeSwitchCount = openedStreamUrls.length;
      useEventsStore.getState().connectHostStream({
        hostId: 'h_case_chain',
        baseUrl: 'https://ao.example.com/apiv1',
        token: 'aod_case_tok',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(openedStreamUrls.length).toBe(beforeSwitchCount + 1);
      expect(openedStreamUrls[openedStreamUrls.length - 1]).toBe(
        'https://ao.example.com/apiv1/api/v1/events?after=latest',
      );

      useEventsStore.getState().connectHostStream({
        hostId: 'h_case_chain',
        baseUrl: 'HTTPS://AO.EXAMPLE.COM/apiv1/',
        token: 'aod_case_tok',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(openedStreamUrls.length).toBe(beforeSwitchCount + 1);

      // 3. Higher-priority LAN endpoint with uppercase basePath (/ApiV1) whose /identity is still 200 OK
      // MUST be genuinely deprioritized in hostsStore so failover switches to lower-priority tunnel backup!
      identityProbeUrls.length = 0;
      useHostsStore.getState().selectActiveHost('h_case_lan');
      useEventsStore.getState().connectHostStream({
        hostId: 'h_case_lan',
        baseUrl: 'http://192.168.1.100:3011/ApiV1',
        token: 'aod_lan_tok',
      });
      await vi.advanceTimersByTimeAsync(0);

      currentHandlers!.onError({ message: 'lan sse broken #1' });
      await vi.advanceTimersByTimeAsync(1500);
      currentHandlers!.onError({ message: 'lan sse broken #2' });

      await vi.advanceTimersByTimeAsync(500);
      expect(useHostsStore.getState().connectionStates.h_case_lan.status).toBe('connected');
      expect(useHostsStore.getState().connectionStates.h_case_lan.activeBaseUrl).toBe(
        'https://h-case-backup.useao.dev/apiv1',
      );
      expect(identityProbeUrls).toEqual(['https://h-case-backup.useao.dev/apiv1/api/v1/identity']);
    } finally {
      useEventsStore.getState().disconnectStream();
      probeSpy.mockRestore();
      resetPlatformBridge();
    }
  });
});
