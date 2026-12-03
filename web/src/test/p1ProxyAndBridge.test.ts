import { once } from 'node:events';
import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AOApiClient,
  AOApiError,
  AOEventStreamClient,
  endpointKey,
  type ConversationMessage,
} from '../api';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHandle,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type BridgeStreamHandlers,
  type PlatformBridge,
} from '../bridge';
import {
  createHarmonyPlatformBridge,
  HARMONY_PORT_INIT_MESSAGE,
  type HarmonyNativeEnvelope,
  type RawHarmonyInjectedBridge,
} from '../bridge/harmonyBridge';
import { fetchAggregatedApprovals } from '../features/approvals/approvalsHelpers';
import { ScopedMessageAttachmentCache } from '../features/chat/attachmentCache';
import { isAutomationReportMessage } from '../features/chat/chatHelpers';
import { isSessionTerminated } from '../features/sessions/sessionUtils';
import { useEventsStore, useHostsStore } from '../stores';
import {
  attachAoWsProxy,
  MAX_WS_HANDSHAKE_BYTES,
  PROXY_WS_PATH,
  validateSafeTargetUrl,
} from '../../server/aoProxyCore.mjs';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockMessagePortPair() {
  const receivedFromWeb: string[] = [];
  let webOnMessage: ((ev: MessageEvent) => void) | null = null;

  const webPort = {
    get onmessage() {
      return webOnMessage;
    },
    set onmessage(fn: ((ev: MessageEvent) => void) | null) {
      webOnMessage = fn;
    },
    postMessage(data: unknown) {
      receivedFromWeb.push(typeof data === 'string' ? data : JSON.stringify(data));
    },
    start() {},
    close() {
      webOnMessage = null;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  } as unknown as MessagePort;

  return {
    nativePort: {
      receivedFromWeb,
      postToWeb(payload: HarmonyNativeEnvelope | string) {
        const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
        webOnMessage?.(new MessageEvent('message', { data: serialized }));
      },
    },
    webPort,
  };
}

function createTestBridge(overrides?: {
  request?: ReturnType<typeof vi.fn>;
  openEventStream?: ReturnType<typeof vi.fn>;
  secureStorageRemove?: ReturnType<typeof vi.fn>;
}): PlatformBridge {
  return {
    platform: 'web',
    capabilities: {
      nativeTransport: true,
      qrScanner: false,
      speechRecognition: false,
      haptics: false,
      hardwareSecureStore: false,
      localNotifications: false,
    },
    secureStorage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      remove: overrides?.secureStorageRemove ?? vi.fn(async () => {}),
    },
    transport: {
      request: overrides?.request ?? vi.fn(async () => ({ status: 200, statusText: 'OK', headers: {}, bodyText: '{}' })),
      openEventStream: overrides?.openEventStream ?? vi.fn(async () => ({ close: vi.fn() })),
      openWebSocket: vi.fn(async () => ({ sendText: vi.fn(), sendBinary: vi.fn(), close: vi.fn() })),
    },
    scanner: { scanQR: vi.fn(async () => ({ ok: false as const, reason: 'unsupported' as const })) },
    picker: {
      pickImages: vi.fn(async () => []),
      pickDocuments: vi.fn(async () => []),
      saveOrShareFile: vi.fn(async () => {}),
    },
    haptics: { impact: vi.fn(), notification: vi.fn() },
    voice: { start: vi.fn(async () => ({ close: vi.fn() })) },
    clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => {}) },
    openExternalUrl: vi.fn(async () => {}),
    system: {
      onBackPress: () => () => {},
      onInsetsChange: () => () => {},
      setSystemBars: vi.fn(),
      onNetworkChange: () => () => {},
      onAppLifecycle: () => () => {},
      onDeepLink: () => () => {},
      showLocalNotification: vi.fn(async () => {}),
    },
  };
}

function jsonResp(body: unknown, status = 200): BridgeHttpResponse {
  return {
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'ERR',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(body),
  };
}

describe('P1 bridge lifecycle, chunked port transfer, and SSE handle cleanup', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPlatformBridge();
    useEventsStore.getState().disconnectStream();
  });

  afterEach(() => {
    useEventsStore.getState().disconnectStream();
    resetPlatformBridge();
    vi.restoreAllMocks();
  });

  it('P1-02 / P1-24: assigns per-instance unique bridge IDs and cancels in-flight RPCs on pagehide', async () => {
    const calls1: Array<{ id: string; method: string }> = [];
    const raw1: RawHarmonyInjectedBridge = {
      invoke(id, method) {
        calls1.push({ id, method });
      },
    };
    const bridge1 = createHarmonyPlatformBridge(raw1);
    const pending1 = bridge1.clipboard.readText();
    const firstId = calls1.find((c) => c.method === 'clipboard.readText')!.id;

    // Unload / pagehide cancels in-flight RPC rather than letting it hang or collide.
    window.dispatchEvent(new Event('pagehide'));
    await expect(pending1).rejects.toThrow(/页面已卸载/);

    // A refreshed page creates a new bridge with a distinct ID namespace.
    const calls2: Array<{ id: string; method: string }> = [];
    const raw2: RawHarmonyInjectedBridge = {
      invoke(id, method) {
        calls2.push({ id, method });
        if (method === 'clipboard.readText') {
          window.__AO_HARMONY_BRIDGE_ON_MESSAGE__?.({
            type: 'rpc.result',
            id,
            ok: true,
            result: { text: 'fresh-page' },
          });
        }
      },
    };
    const bridge2 = createHarmonyPlatformBridge(raw2);
    const text = await bridge2.clipboard.readText();
    const secondId = calls2.find((c) => c.method === 'clipboard.readText')!.id;

    expect(text).toBe('fresh-page');
    expect(secondId).not.toBe(firstId);
  });

  it('P1-05: reassembles chunked WebMessagePort RPC envelopes and handles abort frames cleanly', async () => {
    const invoked: Array<{ id: string; method: string }> = [];
    const raw: RawHarmonyInjectedBridge = {
      invoke(id, method) {
        invoked.push({ id, method });
      },
    };
    const bridge = createHarmonyPlatformBridge(raw);
    const { nativePort, webPort } = createMockMessagePortPair();

    // Perform tokenized WebMessagePort handshake.
    const token = 'token-1234567890abcdef';
    window.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: HARMONY_PORT_INIT_MESSAGE, token, generation: 1 }),
        ports: [webPort],
        origin: window.location.origin,
        source: window,
      }),
    );

    const pickPromise = bridge.picker.pickDocuments({ maxCount: 2 });
    const rpcCall = invoked.find((c) => c.method === 'picker.pickDocuments')!;

    // First simulate an aborted transfer that must not pollute the next transfer.
    nativePort.postToWeb({
      type: 'rpc.chunk',
      transferId: 'aborted_1',
      index: 0,
      total: 2,
      data: '{"type":"rpc.result",',
    });
    nativePort.postToWeb({
      type: 'rpc.chunk.abort',
      transferId: 'aborted_1',
    });

    // Now send a valid 3-chunk RPC result over WebMessagePort.
    const fullEnvelope = JSON.stringify({
      type: 'rpc.result',
      id: rpcCall.id,
      ok: true,
      result: {
        files: [
          {
            name: 'big.pdf',
            mimeType: 'application/pdf',
            size: 12,
            dataBase64: 'SGVsbG8gV29ybGQh',
          },
        ],
      },
    });
    const partLen = Math.ceil(fullEnvelope.length / 3);
    for (let i = 0; i < 3; i += 1) {
      nativePort.postToWeb({
        type: 'rpc.chunk',
        transferId: 'ok_1',
        index: i,
        total: 3,
        data: fullEnvelope.slice(i * partLen, (i + 1) * partLen),
      });
    }

    const res = await pickPromise;
    expect(res).toHaveLength(1);
    expect(res[0].name).toBe('big.pdf');
    expect(res[0].dataBase64).toBe('SGVsbG8gV29ybGQh');
  });

  it('REG-P2-04: rejects pending RPC immediately when rpc.chunk exceeds 32 MiB reassembly limit instead of hanging', async () => {
    const invoked: Array<{ id: string; method: string }> = [];
    const raw: RawHarmonyInjectedBridge = {
      invoke(id, method) {
        invoked.push({ id, method });
      },
    };
    const bridge = createHarmonyPlatformBridge(raw);
    const { nativePort, webPort } = createMockMessagePortPair();

    const token = 'token-oversize-chunk-test';
    window.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: HARMONY_PORT_INIT_MESSAGE, token, generation: 1 }),
        ports: [webPort],
        origin: window.location.origin,
        source: window,
      }),
    );

    // Case 1: without explicit rpcId — extracted from chunk 0 header.
    const req1 = bridge.transport.request({
      url: 'http://192.168.1.20:3011/api/v1/artifacts/huge',
      method: 'GET',
    });
    const rpc1 = invoked.find((c) => c.method === 'transport.request')!;
    const headChunk = `{"type":"rpc.result","id":"${rpc1.id}","ok":true,"result":{"bodyBase64":"${'A'.repeat(17 * 1024 * 1024)}`;
    nativePort.postToWeb({
      type: 'rpc.chunk',
      transferId: 'oversize_1',
      index: 0,
      total: 2,
      data: headChunk,
    });
    nativePort.postToWeb({
      type: 'rpc.chunk',
      transferId: 'oversize_1',
      index: 1,
      total: 2,
      data: 'B'.repeat(17 * 1024 * 1024),
    });

    await expect(req1).rejects.toThrow(/超出 32 MiB/);

    // Case 2: chunk count > MAX_CHUNKS_PER_TRANSFER with rpcId rejects immediately.
    const req2 = bridge.clipboard.readText();
    const rpc2 = invoked.find((c) => c.method === 'clipboard.readText')!;
    nativePort.postToWeb({
      type: 'rpc.chunk',
      transferId: 'too_many_chunks',
      rpcId: rpc2.id,
      index: 0,
      total: 300,
      data: '{"type":"rpc.result"',
    });
    await expect(req2).rejects.toThrow(/超出上限/);
  });

  it('P1-04: closes late native SSE handle arriving after stop() or switchToPolling() and ignores its callbacks', async () => {
    const firstOpen = deferred<BridgeHandle>();
    const handlersHolder: { first?: BridgeStreamHandlers; second?: BridgeStreamHandlers } = {};
    const closeSpy = vi.fn();
    const onEvent = vi.fn();

    const bridge = createTestBridge({
      openEventStream: vi.fn((_req, handlers: BridgeStreamHandlers) => {
        handlersHolder.first = handlers;
        return firstOpen.promise;
      }),
    });

    const client = new AOEventStreamClient({
      hostId: 'host-a',
      baseUrl: 'http://192.168.1.20:3011',
      token: 'aod_test_token',
      bridge,
      onEvent,
    });

    client.start();
    client.stop();

    firstOpen.resolve({ close: closeSpy });
    await Promise.resolve();
    await Promise.resolve();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    handlersHolder.first?.onOpen?.({ status: 200, headers: {} });
    handlersHolder.first?.onChunk('id: 1\nevent: session.updated\ndata: {"ok":true}\n\n');
    expect(onEvent).not.toHaveBeenCalled();

    // Also verify switchToPolling() closes a late SSE handle.
    const secondOpen = deferred<BridgeHandle>();
    const closeSpy2 = vi.fn();
    const onEvent2 = vi.fn();
    const bridge2 = createTestBridge({
      openEventStream: vi.fn((_req, handlers: BridgeStreamHandlers) => {
        handlersHolder.second = handlers;
        return secondOpen.promise;
      }),
    });
    const client2 = new AOEventStreamClient({
      hostId: 'host-a',
      baseUrl: 'http://192.168.1.20:3011',
      token: 'aod_test_token',
      bridge: bridge2,
      onEvent: onEvent2,
    });
    client2.start();
    client2.switchToPolling();
    secondOpen.resolve({ close: closeSpy2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(closeSpy2).toHaveBeenCalledTimes(1);
    handlersHolder.second?.onChunk('id: 2\nevent: session.updated\ndata: {"ok":true}\n\n');
    expect(onEvent2).not.toHaveBeenCalled();
    client2.stop();
  });

  it('P1-04: eventsStore ignores late callbacks from a superseded host stream', async () => {
    const hostAOpen = deferred<BridgeHandle>();
    const hostBOpen = deferred<BridgeHandle>();
    const closeA = vi.fn();
    const closeB = vi.fn();
    const handlersByHost: Record<string, BridgeStreamHandlers> = {};
    let callCount = 0;

    const bridge = createTestBridge({
      openEventStream: vi.fn((_req, handlers: BridgeStreamHandlers) => {
        callCount += 1;
        if (callCount === 1) {
          handlersByHost.a = handlers;
          return hostAOpen.promise;
        }
        handlersByHost.b = handlers;
        return hostBOpen.promise;
      }),
    });
    setPlatformBridge(bridge);

    const receivedEvents: string[] = [];
    const unsub = useEventsStore.getState().subscribeEvents((ev) => receivedEvents.push(ev.event));

    useEventsStore.getState().connectHostStream({
      hostId: 'host-a',
      baseUrl: 'http://192.168.1.20:3011',
      token: 'aod_token_aaaaaaaa',
    });
    useEventsStore.getState().connectHostStream({
      hostId: 'host-b',
      baseUrl: 'http://192.168.1.21:3011',
      token: 'aod_token_bbbbbbbb',
    });

    hostAOpen.resolve({ close: closeA });
    hostBOpen.resolve({ close: closeB });
    await Promise.resolve();
    await Promise.resolve();

    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).not.toHaveBeenCalled();

    // Late event from host A must be ignored; event from host B arrives.
    handlersByHost.a.onChunk('id: 1\nevent: stale.hostA\ndata: {}\n\n');
    handlersByHost.b.onChunk('id: 2\nevent: live.hostB\ndata: {}\n\n');

    expect(receivedEvents).toEqual(['live.hostB']);
    expect(useEventsStore.getState().connectedHostId).toBe('host-b');
    unsub();
  });

  it('P1-01: removeHost propagates secureStorage.remove failure and keeps host entry intact for retry', async () => {
    const failingRemove = vi.fn(async () => {
      throw new Error('凭据删除未完成：仍有旧副本未能清除，请重试。');
    });
    setPlatformBridge(createTestBridge({ secureStorageRemove: failingRemove }));

    useHostsStore.setState({
      hydrated: true,
      hosts: [
        {
          id: 'host-1',
          name: 'Workstation',
          platform: 'win32',
          endpoints: [{ kind: 'lan', host: '192.168.1.20', port: 3011, secure: false }],
          pinnedEndpointKey: null,
          lastConnectedAt: 1,
          createdAt: 1,
        },
      ],
      activeHostId: 'host-1',
      tokensByHostId: { 'host-1': 'aod_secret' },
      connectionStates: {},
    });

    await expect(useHostsStore.getState().removeHost('host-1')).rejects.toThrow(/凭据删除未完成/);
    expect(useHostsStore.getState().hosts).toHaveLength(1);
    expect(useHostsStore.getState().tokensByHostId['host-1']).toBe('aod_secret');
  });

  it('P0-04: isolates probeHost by per-host generation across pinEndpoint, removeEndpoint, and removeHost', async () => {
    const epA = { kind: 'lan' as const, host: '192.168.1.10', port: 3011, secure: false };
    const epB = { kind: 'custom' as const, host: '192.168.1.99', port: 3011, secure: false };
    const epAIdentity1 = deferred<BridgeHttpResponse>();
    const epAIdentity2 = deferred<BridgeHttpResponse>();
    const epAIdentity3 = deferred<BridgeHttpResponse>();
    let epACalls = 0;

    const requestMock = vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
      if (req.url.includes('192.168.1.10:3011/api/v1/identity')) {
        epACalls += 1;
        // Call 1: Case 1 stale probe #1 (gen 1)
        if (epACalls === 1) return epAIdentity1.promise;
        // Call 2: Case 1 M4-A fallback probe triggered by pinEndpoint(epB) (gen 2) fails too
        if (epACalls === 2) throw new Error('ECONNREFUSED epA fallback');
        // Call 3: Case 2 probe #2 (removeEndpoint)
        if (epACalls === 3) return epAIdentity2.promise;
        // Call 4: Case 3 probe #3 (removeHost)
        return epAIdentity3.promise;
      }
      if (req.url.includes('192.168.1.99:3011/api/v1/identity')) {
        throw new Error('ECONNREFUSED epB');
      }
      return jsonResp({});
    });
    setPlatformBridge(createTestBridge({ request: requestMock }));
    useHostsStore.getState().resetStoreForTesting();

    const seedHost = () => {
      useHostsStore.setState({
        hydrated: true,
        hosts: [
          {
            id: 'host-race',
            name: 'Race Host',
            platform: 'win32',
            endpoints: [epA, epB],
            pinnedEndpointKey: null,
            lastConnectedAt: 1,
            createdAt: 1,
          },
        ],
        activeHostId: 'host-race',
        tokensByHostId: { 'host-race': 'aod_race_token' },
        connectionStates: {},
      });
    };

    // Case 1: probe #1 (epA) in flight -> pinEndpoint(epB) fails -> late probe #1 must be discarded.
    seedHost();
    const probe1 = useHostsStore.getState().probeHost('host-race');
    await useHostsStore.getState().pinEndpoint('host-race', endpointKey(epB));
    expect(useHostsStore.getState().connectionStates['host-race']?.status).toBe('offline');
    expect(useHostsStore.getState().connectionStates['host-race']?.activeBaseUrl).toBeNull();

    epAIdentity1.resolve(jsonResp({ hostId: 'host-race', apiVersion: 1, platform: 'win32' }));
    await probe1;

    expect(useHostsStore.getState().connectionStates['host-race']?.status).toBe('offline');
    expect(useHostsStore.getState().connectionStates['host-race']?.activeBaseUrl).toBeNull();
    expect(useHostsStore.getState().getApiClientForHost('host-race')).toBeNull();

    // Case 2: probe #2 (epA) in flight -> removeEndpoint(epA) -> late probe #2 must be discarded.
    seedHost();
    const probe2 = useHostsStore.getState().probeHost('host-race');
    useHostsStore.getState().removeEndpoint('host-race', endpointKey(epA));
    epAIdentity2.resolve(jsonResp({ hostId: 'host-race', apiVersion: 1, platform: 'win32' }));
    await probe2;

    expect(useHostsStore.getState().connectionStates['host-race']?.activeBaseUrl).toBeNull();
    expect(useHostsStore.getState().getApiClientForHost('host-race')).toBeNull();

    // Case 3: probe #3 (epA) in flight -> removeHost -> late probe #3 must not resurrect connectionState.
    seedHost();
    const probe3 = useHostsStore.getState().probeHost('host-race');
    await useHostsStore.getState().removeHost('host-race');
    epAIdentity3.resolve(jsonResp({ hostId: 'host-race', apiVersion: 1, platform: 'win32' }));
    await probe3;

    expect(useHostsStore.getState().hosts).toHaveLength(0);
    expect(useHostsStore.getState().connectionStates['host-race']).toBeUndefined();
  });
});

describe('P1 attachment cache, automation filter, and approvals helpers', () => {
  it('P1-15: isolates attachments by host+session+messageId, migrates client->server IDs, and enforces LRU byte/entry caps', () => {
    // 120 bytes max budget, max 2 entries
    const cache = new ScopedMessageAttachmentCache(120, 2);
    const imgA = [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'A'.repeat(60), isImage: true }]; // 45 bytes
    const imgB = [{ name: 'b.png', mimeType: 'image/png', dataBase64: 'B'.repeat(60), isImage: true }]; // 45 bytes
    const imgC = [{ name: 'c.png', mimeType: 'image/png', dataBase64: 'C'.repeat(60), isImage: true }]; // 45 bytes

    expect(cache.set('host-1', 'sess-1', 'client-1', imgA)).toBe(true);
    // Different host or session with the same messageId must NOT collide.
    expect(cache.get('host-2', 'sess-1', 'client-1')).toBeUndefined();
    expect(cache.get('host-1', 'sess-2', 'client-1')).toBeUndefined();
    expect(cache.get('host-1', 'sess-1', 'client-1')).toEqual(imgA);

    // Migrating client id to server id clears the temporary client key.
    expect(cache.bindClientToServer('host-1', 'sess-1', 'client-1', 'srv-1')).toBe(true);
    expect(cache.get('host-1', 'sess-1', 'client-1')).toBeUndefined();
    expect(cache.get('host-1', 'sess-1', 'srv-1')).toEqual(imgA);

    // Adding imgB stays within 120 bytes / 2 entries; touching srv-1 makes imgB oldest.
    expect(cache.set('host-1', 'sess-1', 'srv-2', imgB)).toBe(true);
    expect(cache.get('host-1', 'sess-1', 'srv-1')).toEqual(imgA);
    expect(cache.set('host-1', 'sess-1', 'srv-3', imgC)).toBe(true);

    // LRU evicted srv-2 while keeping srv-1 and srv-3 within budget.
    expect(cache.get('host-1', 'sess-1', 'srv-2')).toBeUndefined();
    expect(cache.get('host-1', 'sess-1', 'srv-1')).toEqual(imgA);
    expect(cache.get('host-1', 'sess-1', 'srv-3')).toEqual(imgC);
    expect(cache.sizeBytes).toBeLessThanOrEqual(120);
    expect(cache.entryCount).toBeLessThanOrEqual(2);

    // Single message exceeding the entire budget is not pinned in the cache.
    const huge = [{ name: 'huge.png', mimeType: 'image/png', dataBase64: 'Z'.repeat(400), isImage: true }];
    expect(cache.set('host-1', 'sess-1', 'srv-huge', huge)).toBe(false);
    expect(cache.get('host-1', 'sess-1', 'srv-huge')).toBeUndefined();
  });

  it('P1-16: never hides human messages or assistant replies quoting automation markers', () => {
    const humanQuotingMarker: ConversationMessage = {
      id: 'm1',
      sequence: 1,
      role: 'user',
      authoredByUser: true,
      text: '为什么日志里有 <system_message> 和 Reports since your previous turn: ？',
    };
    const humanWithoutMetadataQuotingInMiddle: ConversationMessage = {
      id: 'm2',
      sequence: 2,
      role: 'user',
      text: '请帮我排查这段报错：Reports since your previous turn: timeout',
    };
    const assistantExplainingMarker: ConversationMessage = {
      id: 'm3',
      sequence: 3,
      role: 'assistant',
      text: '```\n<system_message>\nReports since your previous turn:\n```\n这是守护进程生成的汇报格式。',
    };
    const modernUserWithOrigin: ConversationMessage = {
      id: 'm4',
      sequence: 4,
      role: 'user',
      origin: 'user',
      text: '<system_message> pasted verbatim by user',
    };
    const genuineAutomationOrigin: ConversationMessage = {
      id: 'm5',
      sequence: 5,
      role: 'user',
      origin: 'automation',
      authoredByUser: false,
      text: 'Reports since your previous turn:\n- worker finished',
    };
    const legacyDaemonHeaderOnly: ConversationMessage = {
      id: 'm6',
      sequence: 6,
      role: 'user',
      text: 'Reports since your previous turn:\n- task done',
    };

    expect(isAutomationReportMessage(humanQuotingMarker)).toBe(false);
    expect(isAutomationReportMessage(humanWithoutMetadataQuotingInMiddle)).toBe(false);
    expect(isAutomationReportMessage(assistantExplainingMarker)).toBe(false);
    expect(isAutomationReportMessage(modernUserWithOrigin)).toBe(false);
    expect(isAutomationReportMessage(genuineAutomationOrigin)).toBe(true);
    expect(isAutomationReportMessage(legacyDaemonHeaderOnly)).toBe(true);
  });

  it('P1-09 / P1-10 / P1-11 / P1-19: paginates unresolved notifications & sessions, passes 4s transport timeout, excludes terminated sessions before补位, and reports incomplete errors', async () => {
    expect(isSessionTerminated({ id: 's1', projectId: 'p', status: 'closed' })).toBe(true);
    expect(isSessionTerminated({ id: 's2', projectId: 'p', status: 'failed' })).toBe(true);
    expect(isSessionTerminated({ id: 's3', projectId: 'p', displayStatus: 'terminated' })).toBe(true);
    expect(isSessionTerminated({ id: 's4', projectId: 'p', activity: { state: 'exited' } })).toBe(true);
    expect(isSessionTerminated({ id: 's5', projectId: 'p', status: 'active' })).toBe(false);

    const observedTimeouts: Array<{ path: string; timeoutMs?: number }> = [];
    const reqMock = vi.fn(async (req: BridgeHttpRequest): Promise<BridgeHttpResponse> => {
      const url = new URL(req.url);
      observedTimeouts.push({ path: url.pathname, timeoutMs: req.timeoutMs });

      if (url.pathname === '/api/v1/approvals') {
        return jsonResp({ code: 'ROUTE_NOT_FOUND' }, 404);
      }
      if (url.pathname === '/api/v1/sessions') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResp({
            sessions: [
              // Closed session that still has a stale needs_input notification (P1-19)
              { id: 'closed-s', projectId: 'p1', status: 'closed', displayName: 'Closed Session' },
              { id: 'active-p1', projectId: 'p1', status: 'active', mode: 'chat' },
            ],
            nextCursor: 'page-2',
          });
        }
        return jsonResp({
          sessions: [{ id: 'active-p2', projectId: 'p1', status: 'active', mode: 'chat' }],
          nextCursor: null,
        });
      }
      if (url.pathname === '/api/v1/notifications') {
        const status = url.searchParams.get('status');
        const cursor = url.searchParams.get('cursor');
        if (status === 'all') {
          return jsonResp({
            notifications: [{ id: 'n-hist', type: 'info', status: 'read' }],
            unreadCount: 0,
            unresolvedCount: 2,
          });
        }
        if (status === 'unresolved' && !cursor) {
          return jsonResp({
            notifications: [
              { id: 'n-closed', type: 'needs_input', status: 'read', sessionId: 'closed-s', title: 'Stale closed' },
            ],
            unreadCount: 0,
            unresolvedCount: 2,
            nextCursor: 'u-2',
          });
        }
        return jsonResp({
          notifications: [
            { id: 'n-page2', type: 'needs_input', status: 'unread', sessionId: 'extra-s', title: 'Old unresolved on page 2' },
          ],
          unreadCount: 1,
          unresolvedCount: 2,
          nextCursor: null,
        });
      }
      if (url.pathname === '/api/v1/sessions/extra-s') {
        return jsonResp({
          session: { id: 'extra-s', projectId: 'p1', status: 'waiting_input', mode: 'tui', displayName: 'Extra TUI' },
        });
      }
      if (url.pathname === '/api/v1/sessions/active-p1/conversation') {
        return jsonResp({ messages: [], activities: [] });
      }
      if (url.pathname === '/api/v1/sessions/active-p2/conversation') {
        return jsonResp({ messages: [], activities: [] });
      }
      if (url.pathname === '/api/v1/sessions/extra-s/conversation') {
        return jsonResp({ code: 'ROUTE_NOT_FOUND' }, 404);
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const api = new AOApiClient({
      baseUrl: 'http://192.168.1.20:3011',
      token: 'aod_token',
      bridge: createTestBridge({ request: reqMock }),
    });

    const result = await fetchAggregatedApprovals(api, { hostId: 'host-1' });

    expect(result.hostId).toBe('host-1');
    expect(result.complete).toBe(true);
    expect(result.errors).toEqual([]);
    // Closed session must NOT appear even though it had an unresolved notification.
    expect(result.notificationActions.map((a) => a.session.id)).toEqual(['extra-s']);
    expect(observedTimeouts.some((r) => r.path === '/api/v1/sessions/closed-s')).toBe(false);
    // Real 4000ms transport deadline passed to getSession & getConversation.
    expect(observedTimeouts.find((r) => r.path === '/api/v1/sessions/extra-s')?.timeoutMs).toBe(4000);
    expect(observedTimeouts.find((r) => r.path === '/api/v1/sessions/active-p2/conversation')?.timeoutMs).toBe(4000);

    // Verify P1-11: 401/500 marks complete=false with explicit errors.
    const authFailApi = new AOApiClient({
      baseUrl: 'http://192.168.1.20:3011',
      token: 'aod_bad',
      bridge: createTestBridge({
        request: vi.fn(async () => {
          throw new AOApiError('Unauthorized', { status: 401, code: 'UNAUTHORIZED' });
        }),
      }),
    });
    const failed = await fetchAggregatedApprovals(authFailApi, { hostId: 'host-1' });
    expect(failed.complete).toBe(false);
    expect(failed.errors.length).toBeGreaterThan(0);
  });
});

describe('P1 proxy IPv6 dialing and WS handshake cap', () => {
  it('P1-22: strips IPv6 brackets for dialHostname while preserving bracketed URL hostname', () => {
    const validated = validateSafeTargetUrl('https://[2001:db8::1]:3011/api/v1/identity');
    expect(validated.hostname).toBe('[2001:db8::1]');
    expect(validated.dialHostname).toBe('2001:db8::1');
    expect(net.isIP(validated.hostname)).toBe(0);
    expect(net.isIP(validated.dialHostname)).toBe(6);
  });

  it('P1-21: rejects oversized upstream WebSocket handshake headers with HTTP 502 and closes sockets', async () => {
    // Upstream TCP server that streams > MAX_WS_HANDSHAKE_BYTES without CRLFCRLF
    const upstreamServer = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nX-Junk: ${'A'.repeat(MAX_WS_HANDSHAKE_BYTES + 1024)}`);
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const proxyServer = createServer();
    attachAoWsProxy(proxyServer);
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const target = encodeURIComponent(`ws://127.0.0.1:${upstreamPort}/mux`);
      const client = net.connect({ host: '127.0.0.1', port: proxyPort });
      await once(client, 'connect');
      client.write(
        `GET ${PROXY_WS_PATH}?target=${target} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${proxyPort}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Protocol: ao-mux, ao-auth.aod_test\r\n\r\n`,
      );

      let response = '';
      await new Promise<void>((resolve) => {
        client.on('data', (chunk) => {
          response += chunk.toString('utf8');
        });
        client.on('close', () => resolve());
      });

      expect(response).toContain('HTTP/1.1 502 Bad Gateway');
    } finally {
      proxyServer.close();
      upstreamServer.close();
    }
  });
});
