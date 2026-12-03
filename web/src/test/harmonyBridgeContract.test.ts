import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecurityBlockedError } from '../api/errors';
import { getPlatformBridge, isHarmonyRuntime, resetPlatformBridge } from '../bridge';
import {
  HARMONY_PORT_INIT_MESSAGE,
  type HarmonyNativeEnvelope,
  type RawHarmonyInjectedBridge,
} from '../bridge/harmonyBridge';
import type { PickedFile, PlatformBridge } from '../bridge/types';

interface MockPortPair {
  nativePort: {
    postToWeb: (payload: HarmonyNativeEnvelope | string) => void;
    receivedFromWeb: string[];
  };
  webPort: MessagePort;
}

function createMockMessagePortPair(): MockPortPair {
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

interface MockHarmonyHarness {
  rawProxy: RawHarmonyInjectedBridge;
  invokeSpy: ReturnType<typeof vi.fn>;
  setBackHandlerActiveSpy: ReturnType<typeof vi.fn>;
  notifyWebReadySpy: ReturnType<typeof vi.fn>;
  nativePort: MockPortPair['nativePort'];
  portToken: string;
  attachPort: (options?: {
    token?: string;
    generation?: number;
    source?: MessageEventSource | null;
    origin?: string;
    ports?: MessagePort[];
  }) => void;
  pushNativeMessage: (envelope: HarmonyNativeEnvelope) => void;
  setRpcHandler: (
    method: string,
    handler: (payload: Record<string, unknown>, id: string) => unknown | Promise<unknown>,
  ) => void;
}

function installMockHarmonyShell(options?: {
  attachPortImmediately?: boolean;
  useGetterCapabilities?: boolean;
}): MockHarmonyHarness {
  const portPair = createMockMessagePortPair();
  let portAttached = false;
  const rpcHandlers = new Map<
    string,
    (payload: Record<string, unknown>, id: string) => unknown | Promise<unknown>
  >();

  const pushNativeMessage = (envelope: HarmonyNativeEnvelope) => {
    if (portAttached) {
      portPair.nativePort.postToWeb(envelope);
    } else {
      window.__AO_HARMONY_BRIDGE_ON_MESSAGE__?.(JSON.stringify(envelope));
    }
  };

  const invokeSpy = vi.fn((id: string, method: string, payloadJson: string) => {
    const handler = rpcHandlers.get(method);
    const payload = payloadJson ? (JSON.parse(payloadJson) as Record<string, unknown>) : {};
    queueMicrotask(async () => {
      if (!handler) {
        pushNativeMessage({
          type: 'rpc.result',
          id,
          ok: true,
          result: { ok: true },
        });
        return;
      }
      try {
        const result = await handler(payload, id);
        pushNativeMessage({
          type: 'rpc.result',
          id,
          ok: true,
          result,
        });
      } catch (err) {
        const e = err as Error & { code?: string; status?: number; blockedTarget?: string };
        pushNativeMessage({
          type: 'rpc.result',
          id,
          ok: false,
          error: {
            code: e.code || 'NATIVE_BRIDGE_ERROR',
            message: e.message || String(err),
            status: e.status,
            blockedTarget: e.blockedTarget,
          },
        });
      }
    });
  });

  const setBackHandlerActiveSpy = vi.fn();
  const notifyWebReadySpy = vi.fn();

  const capabilities = {
    nativeTransport: true,
    qrScanner: true,
    speechRecognition: true,
    haptics: true,
    hardwareSecureStore: true,
    localNotifications: true,
  };

  const rawProxy: RawHarmonyInjectedBridge = options?.useGetterCapabilities
    ? {
        getVersion: () => 1,
        getPlatform: () => 'harmony',
        getCapabilitiesJson: () => JSON.stringify(capabilities),
        invoke: invokeSpy,
        setBackHandlerActive: setBackHandlerActiveSpy,
        notifyWebReady: notifyWebReadySpy,
      }
    : {
        version: 1,
        platform: 'harmony',
        capabilities,
        invoke: invokeSpy,
        setBackHandlerActive: setBackHandlerActiveSpy,
        notifyWebReady: notifyWebReadySpy,
      };

  window.__AO_HARMONY_BRIDGE__ = rawProxy;
  resetPlatformBridge();

  const portToken = 'test-port-token-0123456789';
  const attachPort = (options?: {
    token?: string;
    generation?: number;
    source?: MessageEventSource | null;
    origin?: string;
    ports?: MessagePort[];
  }) => {
    portAttached = true;
    const initEvent = new MessageEvent('message', {
      data: JSON.stringify({
        type: HARMONY_PORT_INIT_MESSAGE,
        token: options?.token ?? portToken,
        generation: options?.generation ?? 1,
      }),
      ports: options?.ports ?? [portPair.webPort],
      source: options?.source ?? null,
      origin: options?.origin ?? '',
    });
    window.dispatchEvent(initEvent);
  };

  if (options?.attachPortImmediately) {
    getPlatformBridge();
    attachPort();
  }

  return {
    rawProxy,
    invokeSpy,
    setBackHandlerActiveSpy,
    notifyWebReadySpy,
    nativePort: portPair.nativePort,
    portToken,
    attachPort,
    pushNativeMessage,
    setRpcHandler(method, handler) {
      rpcHandlers.set(method, handler);
    },
  };
}

describe('HarmonyPlatformBridge contract (javaScriptProxy + WebMessagePort)', () => {
  beforeEach(() => {
    delete window.__AO_HARMONY_BRIDGE__;
    delete window.__AO_HARMONY_BRIDGE_ON_MESSAGE__;
    delete window.__AO_HARMONY_BRIDGE_DISPATCH_BACK__;
    resetPlatformBridge();
  });

  afterEach(() => {
    delete window.__AO_HARMONY_BRIDGE__;
    delete window.__AO_HARMONY_BRIDGE_ON_MESSAGE__;
    delete window.__AO_HARMONY_BRIDGE_DISPATCH_BACK__;
    resetPlatformBridge();
    vi.useRealTimers();
  });

  it('falls back to WebPlatformBridge without injection and switches to Harmony when javaScriptProxy is injected', () => {
    expect(isHarmonyRuntime()).toBe(false);
    const webBridge = getPlatformBridge();
    expect(webBridge.platform).toBe('web');
    expect(webBridge.capabilities.nativeTransport).toBe(false);
    expect(webBridge.capabilities.qrScanner).toBe(false);

    const harness = installMockHarmonyShell({ useGetterCapabilities: true });
    expect(isHarmonyRuntime()).toBe(true);

    const harmonyBridge = getPlatformBridge();
    expect(harmonyBridge.platform).toBe('harmony');
    expect(harmonyBridge.capabilities).toEqual({
      nativeTransport: true,
      qrScanner: true,
      speechRecognition: true,
      haptics: true,
      hardwareSecureStore: true,
      localNotifications: true,
    });
    expect(harness.notifyWebReadySpy).toHaveBeenCalledTimes(1);

    harness.attachPort();
    expect(harness.nativePort.receivedFromWeb).toContain(
      JSON.stringify({ type: 'port.ack', token: harness.portToken, generation: 1 }),
    );
  });

  it('binds the data plane only to a trusted top-level init and rejects child-iframe, opaque-origin, non-top-level, and replay handshakes', () => {
    const harness = installMockHarmonyShell();
    getPlatformBridge();
    const evil = createMockMessagePortPair();

    // 1. Real attached child <iframe> contentWindow must be rejected for both
    // opaque ('null') and same-origin events.
    const childFrame = document.createElement('iframe');
    document.body.appendChild(childFrame);
    try {
      expect(childFrame.contentWindow).not.toBeNull();
      harness.attachPort({
        token: harness.portToken,
        source: childFrame.contentWindow,
        origin: 'null',
        ports: [evil.webPort],
      });
      harness.attachPort({
        token: harness.portToken,
        source: childFrame.contentWindow,
        origin: window.location.origin,
        ports: [evil.webPort],
      });
      expect(evil.nativePort.receivedFromWeb).toHaveLength(0);
    } finally {
      childFrame.remove();
    }

    // 2. Opaque sandbox origin ('null') must be rejected even when source is null.
    harness.attachPort({
      token: 'opaque-origin-token-0123456789',
      source: null,
      origin: 'null',
      ports: [evil.webPort],
    });
    expect(evil.nativePort.receivedFromWeb).toHaveLength(0);

    // 3. A foreign-origin sender is rejected even when the source is null.
    harness.attachPort({
      token: 'foreign-token-0123456789',
      origin: 'https://evil.example',
      ports: [evil.webPort],
    });
    expect(evil.nativePort.receivedFromWeb).toHaveLength(0);
    expect(harness.nativePort.receivedFromWeb).toHaveLength(0);

    // 4. Legitimate same-origin top-level handshake binds once and sends port.ack.
    harness.attachPort({
      source: window,
      origin: window.location.origin,
    });
    expect(harness.nativePort.receivedFromWeb).toEqual([
      JSON.stringify({ type: 'port.ack', token: harness.portToken, generation: 1 }),
    ]);

    // 5. Replaying the same native token must not re-bind or send another ack.
    harness.attachPort({
      source: window,
      origin: window.location.origin,
    });
    expect(harness.nativePort.receivedFromWeb).toHaveLength(1);

    // 6. A fresh native token (new navigation/generation) is a legitimate rebind
    // and must close the replaced port.
    const replacement = createMockMessagePortPair();
    harness.attachPort({
      token: 'replacement-token-0123456789',
      generation: 2,
      source: window,
      origin: window.location.origin,
      ports: [replacement.webPort],
    });
    expect(replacement.nativePort.receivedFromWeb).toEqual([
      JSON.stringify({ type: 'port.ack', token: 'replacement-token-0123456789', generation: 2 }),
    ]);
  });

  it('P2-05: refuses WebMessagePort handshake when executing inside a non-top-level frame (window.top !== window.self)', () => {
    const originalTopDescriptor = Object.getOwnPropertyDescriptor(window, 'top');
    const fakeParentWindow = {} as Window;
    Object.defineProperty(window, 'top', {
      configurable: true,
      get: () => fakeParentWindow,
    });

    try {
      const harness = installMockHarmonyShell();
      getPlatformBridge();
      harness.attachPort({
        token: 'valid-looking-token-0123456789',
        generation: 1,
        source: window,
        origin: window.location.origin,
      });
      expect(harness.nativePort.receivedFromWeb).toHaveLength(0);
    } finally {
      if (originalTopDescriptor) {
        Object.defineProperty(window, 'top', originalTopDescriptor);
      }
    }
  });

  it('ignores port init payloads without a token or with the wrong port count', () => {
    const harness = installMockHarmonyShell();
    getPlatformBridge();
    const evil = createMockMessagePortPair();

    harness.attachPort({ token: '', ports: [evil.webPort] });
    harness.attachPort({ ports: [evil.webPort, evil.webPort] });
    expect(evil.nativePort.receivedFromWeb).toHaveLength(0);
    expect(harness.nativePort.receivedFromWeb).toHaveLength(0);
  });

  it('preserves M1-M2 backward compatibility with wrapped { bridge } injection', () => {
    const customBridge = {
      ...getPlatformBridge(),
      platform: 'harmony',
      capabilities: {
        nativeTransport: true,
        qrScanner: true,
        speechRecognition: false,
        haptics: true,
        hardwareSecureStore: true,
        localNotifications: false,
      },
    } as PlatformBridge;

    window.__AO_HARMONY_BRIDGE__ = { version: 1, bridge: customBridge };
    resetPlatformBridge();

    const detected = getPlatformBridge();
    expect(detected).toBe(customBridge);
    expect(detected.platform).toBe('harmony');
  });

  it('hard-blocks 127.0.0.1:3001 / localhost:3001 / [::1]:3001 / 127.x.x.x:3001 before invoking native transport', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();

    const blockedHttp = [
      'http://127.0.0.1:3001/api/v1/identity',
      'http://localhost:3001/api/v1/sessions',
      'http://[::1]:3001/api/v1/events',
      'http://127.42.0.1:3001/api/v1/identity',
      'http://0.0.0.0:3001/api/v1/identity',
    ];

    for (const url of blockedHttp) {
      await expect(
        bridge.transport.request({ url, method: 'GET' }),
      ).rejects.toThrow(SecurityBlockedError);
      await expect(
        bridge.transport.openEventStream(
          { url },
          { onChunk: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
        ),
      ).rejects.toThrow(SecurityBlockedError);
    }

    const blockedWs = [
      'ws://127.0.0.1:3001/mux',
      'ws://localhost:3001/mux',
      'ws://[::1]:3001/mux',
      'ws://127.99.1.2:3001/mux',
    ];

    for (const url of blockedWs) {
      await expect(
        bridge.transport.openWebSocket(
          { url },
          { onOpen: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
        ),
      ).rejects.toThrow(SecurityBlockedError);
    }

    await expect(bridge.openExternalUrl('http://127.0.0.1:3001')).rejects.toThrow(
      SecurityBlockedError,
    );

    // None of the blocked URLs should ever cross the JS -> ArkTS boundary
    expect(harness.invokeSpy).not.toHaveBeenCalled();
  });

  it('maps native SecurityGuard SECURITY_BLOCKED_PRIMARY_LISTENER errors back to SecurityBlockedError', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    harness.setRpcHandler('transport.request', () => {
      const err = new Error('Harmony 原生层拦截') as Error & {
        code: string;
        status: number;
        blockedTarget: string;
      };
      err.code = 'SECURITY_BLOCKED_PRIMARY_LISTENER';
      err.status = 403;
      err.blockedTarget = '127.0.0.1:3001';
      throw err;
    });

    const bridge = getPlatformBridge();
    await expect(
      bridge.transport.request({
        url: 'http://192.168.1.10:3011/api/v1/identity',
        method: 'GET',
      }),
    ).rejects.toThrow(SecurityBlockedError);
  });

  it('supports native HTTP text & binary Base64 transport plus timeout cancellation', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();

    harness.setRpcHandler('transport.request', (payload) => {
      if (payload.responseType === 'base64') {
        expect(payload.bodyBase64).toBe('AQID');
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'Content-Type': 'image/png', 'X-AO-Artifact': 'v1' },
          bodyBase64: 'iVBORw0KGgo=',
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: { 'Content-Type': 'application/json' },
        bodyText: JSON.stringify({ hostId: 'h_lan_01', apiVersion: 1 }),
      };
    });

    const textRes = await bridge.transport.request({
      url: 'http://192.168.1.20:3011/api/v1/identity',
      method: 'GET',
    });
    expect(textRes.status).toBe(200);
    expect(textRes.headers['content-type']).toBe('application/json');
    expect(JSON.parse(textRes.bodyText || '')).toEqual({ hostId: 'h_lan_01', apiVersion: 1 });

    const binRes = await bridge.transport.request({
      url: 'https://ao.example.com/api/v1/artifacts/1/content',
      method: 'POST',
      bodyBase64: 'AQID',
      responseType: 'base64',
    });
    expect(binRes.bodyBase64).toBe('iVBORw0KGgo=');
    expect(binRes.headers['x-ao-artifact']).toBe('v1');

    // Timeout cancellation test
    vi.useFakeTimers();
    const cancelSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('transport.cancelRequest', cancelSpy);
    harness.setRpcHandler('transport.request', () => new Promise(() => {}));

    const pending = bridge.transport.request({
      url: 'https://ao.example.com/api/v1/slow',
      method: 'GET',
      timeoutMs: 1000,
      requestId: 'req_slow_1',
    });
    const rejection = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(1600);
    await rejection;
    expect(cancelSpy).toHaveBeenCalledWith({ requestId: 'req_slow_1' }, expect.any(String));
  });

  it('streams SSE chunks over WebMessagePort and decodes split multi-byte UTF-8 Base64 frames cleanly', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();

    let capturedStreamId = '';
    const closeRpcSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('transport.openEventStream', (payload) => {
      capturedStreamId = String(payload.streamId);
      return { streamId: capturedStreamId };
    });
    harness.setRpcHandler('transport.closeEventStream', closeRpcSpy);

    const onOpen = vi.fn();
    const chunks: string[] = [];
    const onError = vi.fn();
    const onClose = vi.fn();

    const handle = await bridge.transport.openEventStream(
      {
        url: 'http://192.168.1.20:3011/api/v1/events?after=10',
        headers: { Authorization: 'Bearer aod_token', 'X-AO-Expected-Host-ID': 'h_1' },
      },
      {
        onOpen,
        onChunk: (text) => chunks.push(text),
        onError,
        onClose,
      },
    );

    harness.pushNativeMessage({
      type: 'sse.open',
      streamId: capturedStreamId,
      status: 200,
      headers: { 'X-AO-Event-After': '10', 'Content-Type': 'text/event-stream' },
    });
    expect(onOpen).toHaveBeenCalledWith({
      status: 200,
      headers: { 'x-ao-event-after': '10', 'content-type': 'text/event-stream' },
    });

    // Split UTF-8 Chinese payload across two raw byte chunks (mid-character split!)
    const fullBytes = new TextEncoder().encode('id: 11\ndata: {"msg":"鸿蒙直连"}\n\n');
    const splitIndex = fullBytes.length - 8; // splits right inside a 3-byte Chinese char
    const part1B64 = Buffer.from(fullBytes.subarray(0, splitIndex)).toString('base64');
    const part2B64 = Buffer.from(fullBytes.subarray(splitIndex)).toString('base64');

    harness.pushNativeMessage({
      type: 'sse.chunk',
      streamId: capturedStreamId,
      chunkBase64: part1B64,
    });
    harness.pushNativeMessage({
      type: 'sse.chunk',
      streamId: capturedStreamId,
      chunkBase64: part2B64,
    });
    expect(chunks.join('')).toBe('id: 11\ndata: {"msg":"鸿蒙直连"}\n\n');

    handle.close();
    await Promise.resolve();
    expect(closeRpcSpy).toHaveBeenCalledWith({ streamId: capturedStreamId }, expect.any(String));
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('routes /mux WebSocket frames (text + binary Base64) bi-directionally over WebMessagePort', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();

    let capturedSocketId = '';
    const openSpy = vi.fn((payload: Record<string, unknown>) => {
      capturedSocketId = String(payload.socketId);
      return { socketId: capturedSocketId };
    });
    const closeSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('transport.openWebSocket', openSpy);
    harness.setRpcHandler('transport.closeWebSocket', closeSpy);

    const onOpen = vi.fn();
    const onMessageText = vi.fn();
    const onMessageBinaryBase64 = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();

    const wsHandle = await bridge.transport.openWebSocket(
      {
        url: 'wss://ao.example.com/mux',
        headers: { Authorization: 'Bearer aod_secret', 'X-AO-Expected-Host-ID': 'h_wss' },
        binaryType: 'arraybuffer',
      },
      { onOpen, onMessageText, onMessageBinaryBase64, onError, onClose },
    );

    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'wss://ao.example.com/mux',
        headers: { Authorization: 'Bearer aod_secret', 'X-AO-Expected-Host-ID': 'h_wss' },
      }),
      expect.any(String),
    );

    harness.pushNativeMessage({ type: 'ws.open', socketId: capturedSocketId });
    expect(onOpen).toHaveBeenCalledTimes(1);

    wsHandle.sendText('{"ch":"system","type":"ping"}');
    wsHandle.sendBinaryBase64?.('AAECAw==');

    expect(harness.nativePort.receivedFromWeb).toContain(
      JSON.stringify({
        type: 'ws.send',
        socketId: capturedSocketId,
        kind: 'text',
        data: '{"ch":"system","type":"ping"}',
      }),
    );
    expect(harness.nativePort.receivedFromWeb).toContain(
      JSON.stringify({
        type: 'ws.send',
        socketId: capturedSocketId,
        kind: 'binaryBase64',
        data: 'AAECAw==',
      }),
    );

    harness.pushNativeMessage({
      type: 'ws.message',
      socketId: capturedSocketId,
      kind: 'text',
      data: '{"ch":"system","type":"pong"}',
    });
    harness.pushNativeMessage({
      type: 'ws.message',
      socketId: capturedSocketId,
      kind: 'binaryBase64',
      data: '/9j/4AAQ',
    });

    expect(onMessageText).toHaveBeenCalledWith('{"ch":"system","type":"pong"}');
    expect(onMessageBinaryBase64).toHaveBeenCalledWith('/9j/4AAQ');

    harness.pushNativeMessage({
      type: 'ws.close',
      socketId: capturedSocketId,
      code: 1000,
      reason: 'server_shutdown',
    });
    expect(onClose).toHaveBeenCalledWith(1000, 'server_shutdown');

    wsHandle.close();
    await Promise.resolve();
    expect(closeSpy).toHaveBeenCalledWith(
      { socketId: capturedSocketId, code: 1000, reason: 'client_close' },
      expect.any(String),
    );
  });

  it('times out a stalled picker RPC after five minutes instead of dropping the selection', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();
    harness.setRpcHandler('picker.pickImages', () => new Promise(() => {}));

    vi.useFakeTimers();
    const pending = bridge.picker.pickImages({ maxCount: 1 });
    const rejection = expect(pending).rejects.toThrow('timed out after 300000ms');
    await vi.advanceTimersByTimeAsync(300_000);
    await rejection;
  });

  it('covers secureStorage, scanner, picker, haptics, voice, clipboard, notifications, insets, backPress, and deepLink', async () => {
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();

    // 1. SecureStorage
    const store = new Map<string, string>();
    harness.setRpcHandler('secureStorage.set', (p) => {
      store.set(String(p.key), String(p.value));
      return { ok: true };
    });
    harness.setRpcHandler('secureStorage.get', (p) => ({
      value: store.get(String(p.key)) ?? null,
    }));
    harness.setRpcHandler('secureStorage.remove', (p) => {
      store.delete(String(p.key));
      return { ok: true };
    });

    await bridge.secureStorage.set('host-token:h1', 'aod_hw_secret');
    expect(await bridge.secureStorage.get('host-token:h1')).toBe('aod_hw_secret');
    await bridge.secureStorage.remove('host-token:h1');
    expect(await bridge.secureStorage.get('host-token:h1')).toBeNull();

    // 2. Scanner
    harness.setRpcHandler('scanner.scanQR', () => ({
      ok: true,
      raw: 'aomobile://pair#eyJ2IjoyfQ',
    }));
    expect(await bridge.scanner.scanQR()).toEqual({
      ok: true,
      raw: 'aomobile://pair#eyJ2IjoyfQ',
    });

    // 3. Picker & saveOrShareFile
    const sampleImage: PickedFile = {
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 4,
      dataBase64: 'AQIDBA==',
    };
    const saveSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('picker.pickImages', () => ({ files: [sampleImage] }));
    harness.setRpcHandler('picker.pickDocuments', () => ({ files: [sampleImage] }));
    harness.setRpcHandler('picker.saveOrShareFile', saveSpy);

    expect(await bridge.picker.pickImages({ maxCount: 2, maxDimension: 1280 })).toEqual([
      sampleImage,
    ]);
    expect(await bridge.picker.pickDocuments({ maxCount: 1, accept: ['.md'] })).toEqual([
      sampleImage,
    ]);
    await bridge.picker.saveOrShareFile({
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      dataBase64: 'JVBERi0=',
    });
    expect(saveSpy).toHaveBeenCalledWith(
      { filename: 'report.pdf', mimeType: 'application/pdf', dataBase64: 'JVBERi0=' },
      expect.any(String),
    );

    // 4. Haptics & Clipboard & Notification
    const impactSpy = vi.fn(() => ({ ok: true }));
    const notifyHapticSpy = vi.fn(() => ({ ok: true }));
    const clipWriteSpy = vi.fn(() => ({ ok: true }));
    const localNotifSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('haptics.impact', impactSpy);
    harness.setRpcHandler('haptics.notification', notifyHapticSpy);
    harness.setRpcHandler('clipboard.writeText', clipWriteSpy);
    harness.setRpcHandler('clipboard.readText', () => ({ text: 'copied text' }));
    harness.setRpcHandler('system.showLocalNotification', localNotifSpy);

    bridge.haptics.impact('medium');
    bridge.haptics.notification('success');
    await bridge.clipboard.writeText('hello harmony');
    expect(await bridge.clipboard.readText()).toBe('copied text');
    await bridge.system.showLocalNotification?.({
      id: 'notif-1',
      title: '审批待确认',
      body: 'Worker 请求执行命令',
      route: '/approvals',
    });
    expect(impactSpy).toHaveBeenCalledWith({ style: 'medium' }, expect.any(String));
    expect(notifyHapticSpy).toHaveBeenCalledWith({ type: 'success' }, expect.any(String));
    expect(clipWriteSpy).toHaveBeenCalledWith({ text: 'hello harmony' }, expect.any(String));
    expect(localNotifSpy).toHaveBeenCalledWith(
      { id: 'notif-1', title: '审批待确认', body: 'Worker 请求执行命令', route: '/approvals' },
      expect.any(String),
    );

    // 5. Voice streaming
    let capturedVoiceId = '';
    const stopVoiceSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('voice.start', (p) => {
      capturedVoiceId = String(p.voiceId);
      return { voiceId: capturedVoiceId };
    });
    harness.setRpcHandler('voice.stop', stopVoiceSpy);

    const onPartial = vi.fn();
    const onFinal = vi.fn();
    const onVoiceErr = vi.fn();
    const onVoiceEnd = vi.fn();
    const voiceHandle = await bridge.voice.start(
      { lang: 'zh-CN' },
      { onPartial, onFinal, onError: onVoiceErr, onEnd: onVoiceEnd },
    );
    harness.pushNativeMessage({ type: 'voice.partial', voiceId: capturedVoiceId, text: '查看' });
    harness.pushNativeMessage({
      type: 'voice.final',
      voiceId: capturedVoiceId,
      text: '查看构建日志',
    });
    expect(onPartial).toHaveBeenCalledWith('查看');
    expect(onFinal).toHaveBeenCalledWith('查看构建日志');
    voiceHandle.close();
    await Promise.resolve();
    expect(stopVoiceSpy).toHaveBeenCalledWith({ voiceId: capturedVoiceId }, expect.any(String));

    // 6. System insets + CSS variables
    harness.pushNativeMessage({
      type: 'system.insets',
      insets: { top: 44, bottom: 28, left: 0, right: 0, keyboardHeight: 296 },
    });
    expect(document.documentElement.style.getPropertyValue('--safe-top')).toBe('44px');
    expect(document.documentElement.style.getPropertyValue('--safe-bottom')).toBe('28px');
    expect(document.documentElement.style.getPropertyValue('--kb-height')).toBe('296px');
    const insetSpy = vi.fn();
    const offInsets = bridge.system.onInsetsChange(insetSpy);
    expect(insetSpy).toHaveBeenCalledWith({
      top: 44,
      bottom: 28,
      left: 0,
      right: 0,
      keyboardHeight: 296,
    });
    offInsets();

    // 7. System bars, network, lifecycle, buffered cold-start deep link
    const barsSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('system.setSystemBars', barsSpy);
    bridge.system.setSystemBars({ theme: 'light', backgroundColor: '#f4f6fa' });
    await Promise.resolve();
    expect(barsSpy).toHaveBeenCalledWith(
      { theme: 'light', backgroundColor: '#f4f6fa' },
      expect.any(String),
    );

    const netSpy = vi.fn();
    const lifeSpy = vi.fn();
    const offNet = bridge.system.onNetworkChange(netSpy);
    const offLife = bridge.system.onAppLifecycle(lifeSpy);
    harness.pushNativeMessage({ type: 'system.network', connected: true, networkType: 'wifi' });
    harness.pushNativeMessage({ type: 'system.lifecycle', state: 'foreground' });
    expect(netSpy).toHaveBeenCalledWith({ connected: true, type: 'wifi' });
    expect(lifeSpy).toHaveBeenCalledWith('foreground');
    offNet();
    offLife();

    // Cold-start deep link buffered before subscriber attaches
    harness.pushNativeMessage({ type: 'system.deepLink', url: 'ao://pair#coldstart' });
    const deepLinkSpy = vi.fn();
    const offLink = bridge.system.onDeepLink(deepLinkSpy);
    expect(deepLinkSpy).toHaveBeenCalledWith('ao://pair#coldstart');
    offLink();

    // 8. Back press LIFO handling + moveToBackground fallback
    const moveBgSpy = vi.fn(() => ({ ok: true }));
    harness.setRpcHandler('system.moveToBackground', moveBgSpy);

    const rootHandler = vi.fn(() => false);
    const modalHandler = vi.fn(() => true);
    const offRoot = bridge.system.onBackPress(rootHandler);
    const offModal = bridge.system.onBackPress(modalHandler);
    expect(harness.setBackHandlerActiveSpy).toHaveBeenLastCalledWith(true);

    harness.pushNativeMessage({ type: 'system.backPress' });
    expect(modalHandler).toHaveBeenCalledTimes(1);
    expect(rootHandler).not.toHaveBeenCalled();
    expect(moveBgSpy).not.toHaveBeenCalled();

    offModal();
    harness.pushNativeMessage({ type: 'system.backPress' });
    await Promise.resolve();
    expect(rootHandler).toHaveBeenCalledTimes(1);
    expect(moveBgSpy).toHaveBeenCalledTimes(1);

    offRoot();
    expect(harness.setBackHandlerActiveSpy).toHaveBeenLastCalledWith(false);
  });

  it('aligns Harmony ArkTS project protocol constants, security red-line, and deep link config', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const injectorSrc = fs.readFileSync(
      path.join(repoRoot, 'harmony/entry/src/main/ets/bridge/HarmonyWebInjector.ets'),
      'utf8',
    );
    const securitySrc = fs.readFileSync(
      path.join(repoRoot, 'harmony/entry/src/main/ets/bridge/SecurityGuard.ets'),
      'utf8',
    );
    const moduleJson5 = fs.readFileSync(
      path.join(repoRoot, 'harmony/entry/src/main/module.json5'),
      'utf8',
    );

    expect(injectorSrc).toContain('__AO_HARMONY_BRIDGE__');
    expect(injectorSrc).toContain(HARMONY_PORT_INIT_MESSAGE);
    expect(injectorSrc).toContain('__AO_HARMONY_BRIDGE_ON_MESSAGE__');
    expect(injectorSrc).toContain('getLastJavascriptProxyCallingFrameUrl');
    expect(injectorSrc).toContain('UNTRUSTED_WEB_FRAME');
    expect(injectorSrc).toContain('port.ack');
    expect(injectorSrc).toContain('TRUSTED_APP_WEB_ORIGIN');
    expect(securitySrc).toContain('SECURITY_BLOCKED_PRIMARY_LISTENER');
    expect(securitySrc).toContain('BLOCKED_DESKTOP_PORT: number = 3001');
    expect(securitySrc).toContain('resource://rawfile/web/');
    expect(moduleJson5).toContain('"ohos.permission.INTERNET"');
    expect(moduleJson5).toContain('"scheme": "ao"');
    expect(moduleJson5).toContain('"scheme": "aomobile"');
  });

  it('implements the P0 native hardening contract (frame gate, DNS, redirects, HUKS, redaction)', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    const injectorSrc = read('harmony/entry/src/main/ets/bridge/HarmonyWebInjector.ets');
    const securitySrc = read('harmony/entry/src/main/ets/bridge/SecurityGuard.ets');
    const httpSrc = read('harmony/entry/src/main/ets/bridge/NativeHttpBridge.ets');
    const indexSrc = read('harmony/entry/src/main/ets/pages/Index.ets');
    const assetSrc = read('harmony/entry/src/main/ets/web/WebAssetServer.ets');
    const secureSrc = read('harmony/entry/src/main/ets/bridge/SecureStorageBridge.ets');
    const previewSrc = read('web/scripts/preview-proxy.mjs');

    // P0-01: the javaScriptProxy caller must be the trusted main frame.
    expect(injectorSrc).toContain('getLastJavascriptProxyCallingFrameUrl');
    expect(injectorSrc).toContain('UNTRUSTED_WEB_FRAME');
    // P0-02: tokenized, generation-bound one-time port handshake.
    expect(injectorSrc).toContain('port.ack');
    expect(injectorSrc).toContain('portGeneration');
    expect(injectorSrc).toContain('TRUSTED_APP_WEB_ORIGIN');

    // P0-05/P0-06: numeric IPv6 parsing + :3001 domain fail-closed.
    expect(securitySrc).toContain('parseIpv6Hextets');
    expect(securitySrc).toContain('isIpv4LoopbackOrAny');
    expect(securitySrc).toContain('isIpLiteral');
    expect(securitySrc).toContain('无法验证');
    // P0-07: unified API 12+ RCP autoRedirect: false + explicit red-line redirect validation.
    expect(securitySrc).toContain('assertSafeRedirectLocation');
    expect(httpSrc).toContain('autoRedirect: false');
    expect(httpSrc).not.toContain('maxRedirects: 0');
    expect(httpSrc).not.toContain('http.createHttp()');
    expect(httpSrc).toContain('assertSafeRedirectLocation');
    expect(httpSrc).not.toContain('transferMs: 0');
    // P0-13: public URL logging redaction.
    expect(securitySrc).toContain('redactUrlForLog');
    expect(indexSrc.match(/redactUrlForLog/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(indexSrc).not.toMatch(/Page begin: %\{public\}s',\s*url\)/);
    // P0-14: WebView subresource interceptor + inert blocked response.
    expect(indexSrc).toContain('isBlockedNetworkUrl');
    expect(indexSrc).toContain('createBlockedResponse');
    expect(assetSrc).toContain('createBlockedResponse');
    expect(assetSrc).toContain('redactUrlForLog');

    // P0-12 / REG-P1-02: HUKS AES-GCM envelope with AE_TAG decryption + abortSession,
    // dynamic hardwareSecureStore capability, never a plaintext preferences write.
    expect(secureSrc).toContain('HUKS_KEY_ALIAS');
    expect(secureSrc).toContain('HUKS_MODE_GCM');
    expect(secureSrc).toContain('HUKS_TAG_AE_TAG');
    expect(secureSrc).toContain('huks.abortSession');
    expect(secureSrc).toContain('encryptForFallback');
    expect(secureSrc).toContain('decryptFromFallback');
    expect(secureSrc).toContain('isHardwareSecureStoreAvailable');
    expect(secureSrc).toContain('ENC_PREFIX');
    expect(secureSrc).toContain('store.put(alias, encrypted)');
    expect(secureSrc).not.toContain('store.put(alias, value)');
    expect(secureSrc).toContain('sessionFallback');
    expect(injectorSrc).toContain('this.registry.hasHardwareSecureStore()');
    expect(injectorSrc).not.toContain('hardwareSecureStore: true');

    // P0-10/P0-11: realpath + path.relative, request-level decode handling.
    expect(previewSrc).toContain('realpathSync');
    expect(previewSrc).toContain('path.relative');
    expect(previewSrc).toContain('decodePathname');
    expect(previewSrc).toContain('PreviewHttpError');
    expect(previewSrc).not.toContain('startsWith(distDir)');
  });

  const extractMethodBody = (src: string, signaturePrefix: string): string => {
    const start = src.indexOf(signaturePrefix);
    expect(start, `Missing method ${signaturePrefix}`).toBeGreaterThanOrEqual(0);
    const braceStart = src.indexOf('{', start);
    expect(braceStart).toBeGreaterThan(start);
    let depth = 0;
    let quote: "'" | '"' | '`' | null = null;
    for (let i = braceStart; i < src.length; i += 1) {
      const ch = src[i];
      const next = src[i + 1];
      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') {
        while (i < src.length && src[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < src.length - 1 && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(braceStart, i + 1);
      }
    }
    throw new Error(`Unterminated method body for ${signaturePrefix}`);
  };

  it('P2-05: verifies structural ArkTS caller-frame gating, origin-pinned port handshake, and pre-handle :3001 guard ordering (static contract complementing on-device ArkWeb tests)', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    const injectorSrc = read('harmony/entry/src/main/ets/bridge/HarmonyWebInjector.ets');
    const httpSrc = read('harmony/entry/src/main/ets/bridge/NativeHttpBridge.ets');
    const wsSrc = read('harmony/entry/src/main/ets/bridge/NativeWsBridge.ets');

    // 1. Every method registered in javaScriptProxy methodList must enforce
    // isTrustedProxyCaller() before touching privileged native state.
    const methodListMatch = injectorSrc.match(/methodList:\s*\[([\s\S]*?)\]/);
    expect(methodListMatch).not.toBeNull();
    const registeredMethods = Array.from(methodListMatch![1].matchAll(/'([^']+)'/g)).map(
      (m) => m[1],
    );
    expect(registeredMethods).toEqual([
      'getVersion',
      'getPlatform',
      'getCapabilitiesJson',
      'invoke',
      'setBackHandlerActive',
      'notifyWebReady',
    ]);

    const proxyClassBody = extractMethodBody(injectorSrc, 'class HarmonyJsProxyObject');
    const injectorClassBody = extractMethodBody(injectorSrc, 'export class HarmonyWebInjector');
    const directGuarded = ['getVersion()', 'getPlatform()', 'getCapabilitiesJson()'];
    for (const sig of directGuarded) {
      expect(extractMethodBody(proxyClassBody, sig)).toContain('this.injector.isTrustedProxyCaller()');
    }

    const handleInvokeBody = extractMethodBody(injectorClassBody, 'handleJsInvoke(');
    expect(handleInvokeBody.indexOf('this.isTrustedProxyCaller()')).toBeGreaterThan(-1);
    expect(handleInvokeBody.indexOf('this.isTrustedProxyCaller()')).toBeLessThan(
      handleInvokeBody.indexOf('this.registry.handleRpc('),
    );

    const setBackBody = extractMethodBody(injectorClassBody, 'setBackHandlerActive(active: boolean): void');
    expect(setBackBody.indexOf('this.isTrustedProxyCaller()')).toBeGreaterThan(-1);
    expect(setBackBody.indexOf('this.isTrustedProxyCaller()')).toBeLessThan(
      setBackBody.indexOf('this.backHandlerActive ='),
    );

    const webReadyBody = extractMethodBody(injectorClassBody, 'handleWebReady(): void');
    expect(webReadyBody.indexOf('this.isTrustedProxyCaller()')).toBeGreaterThan(-1);
    expect(webReadyBody.indexOf('this.isTrustedProxyCaller()')).toBeLessThan(
      webReadyBody.indexOf('this.setupWebMessagePorts()'),
    );

    // 2. WebMessagePort init pins target origin to TRUSTED_APP_WEB_ORIGIN (never '*')
    // and nativePort.onMessageEvent gates data frames behind verified token+portReady.
    const setupPortsBody = extractMethodBody(injectorClassBody, 'private setupWebMessagePorts(): void');
    expect(setupPortsBody).toContain('TRUSTED_APP_WEB_ORIGIN');
    expect(setupPortsBody).not.toMatch(/postMessage\([\s\S]*['"]\*['"]/);
    expect(setupPortsBody.indexOf('!this.portReady || this.portToken !== token')).toBeGreaterThan(-1);
    expect(setupPortsBody.indexOf('!this.portReady || this.portToken !== token')).toBeLessThan(
      setupPortsBody.indexOf('this.registry.handleDataPlaneMessage('),
    );

    // 3. Native HTTP, SSE, and WS bridges must run SecurityGuard.assertSafeTargetUrl
    // BEFORE creating/acquiring any OS transport handle (acquirePooledHttpSession /
    // rcp.createSession / webSocket.createWebSocket), and both request() and
    // openEventStreamWithRcp() must disable autoRedirect across API 12+.
    // P1-01: NativeHttpBridge must evict closed/expired pooled RCP sessions on
    // Huawei SDK code 1007900993 (Session is closed), NOT 1007900994 (session count limit),
    // verifying object identity, safely closing the stale session, and never auto-replaying requests.
    expect(httpSrc).toContain('RCP_SESSION_CLOSED_ERROR_CODE: number = 1007900993;');
    expect(httpSrc).not.toContain('1007900994');

    const httpReqBody = extractMethodBody(httpSrc, 'async request(');
    expect(httpReqBody).toContain('autoRedirect: false');
    expect(httpReqBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeGreaterThan(-1);
    expect(httpReqBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeLessThan(
      httpReqBody.indexOf('this.acquirePooledHttpSession('),
    );
    expect(httpReqBody).not.toContain('session.close()');
    expect(httpReqBody).toContain('bizErr?.code === RCP_SESSION_CLOSED_ERROR_CODE');
    expect(httpReqBody).toContain('this.evictPooledHttpSession(poolKey, session)');
    // Exactly one session.fetch(rcpReq) call -> never auto-replays non-idempotent writes
    expect(httpReqBody.match(/session\.fetch\(/g)?.length).toBe(1);

    const evictBody = extractMethodBody(httpSrc, 'private evictPooledHttpSession(');
    expect(evictBody).toContain('this.pooledHttpSessions.get(poolKey) !== session');
    expect(evictBody).toContain('this.pooledHttpSessions.delete(poolKey)');
    expect(evictBody).toContain('session.close()');

    // M4-A: shared pooled rcp.Session for non-streaming HTTP requests with connectionConfiguration
    // and unified cleanup in dispose(); SSE keeps its own dedicated rcp.createSession.
    const poolMethodBody = extractMethodBody(httpSrc, 'private acquirePooledHttpSession(');
    expect(poolMethodBody).toContain('this.pooledHttpSessions.get(poolKey)');
    expect(poolMethodBody).toContain('autoRedirect: false');
    expect(poolMethodBody).toContain('connectionConfiguration:');
    expect(poolMethodBody).toContain('rcp.createSession(');
    expect(poolMethodBody).toContain('this.pooledHttpSessions.set(poolKey, session)');

    const cancelReqBody = extractMethodBody(httpSrc, 'cancelRequest(');
    expect(cancelReqBody).toContain('record.session.cancel(record.request)');

    const disposeHttpBody = extractMethodBody(httpSrc, 'dispose(): void');
    expect(disposeHttpBody).toContain('this.pooledHttpSessions.values()');
    expect(disposeHttpBody).toContain('this.pooledHttpSessions.clear()');
    expect(disposeHttpBody).toContain('.close()');

    const sseBody = extractMethodBody(httpSrc, 'async openEventStream(');
    expect(sseBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeGreaterThan(-1);
    expect(sseBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeLessThan(
      sseBody.indexOf('this.openEventStreamWithRcp('),
    );
    const sseRcpBody = extractMethodBody(httpSrc, 'private openEventStreamWithRcp(');
    expect(sseRcpBody).toContain('autoRedirect: false');
    expect(sseRcpBody).toContain('rcp.createSession(');
    expect(sseRcpBody).toContain('handleConfirmedStatus(statusCode, true)');
    expect(sseRcpBody).toContain('this.isEventStreamContentType(');
    expect(sseRcpBody).toContain('SSE_INVALID_CONTENT_TYPE');
    expect(sseRcpBody).toContain('this.closeStreamSessionOnce(record)');

    const cleanupStreamBody = extractMethodBody(httpSrc, 'private cleanupStream(');
    expect(cleanupStreamBody).toContain('session.cancel(rcpReq)');
    expect(cleanupStreamBody).toContain('if (deferClose)');

    const wsOpenBody = extractMethodBody(wsSrc, 'async openWebSocket(');
    expect(wsOpenBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeGreaterThan(-1);
    expect(wsOpenBody.indexOf('SecurityGuard.assertSafeTargetUrl(')).toBeLessThan(
      wsOpenBody.indexOf('webSocket.createWebSocket()'),
    );

    // 4. REG-P1-02 / REG-P1-03: SecureStorageBridge HUKS AE_TAG split + abortSession
    // and asset.add try/catch isolation so post-write metadata failure cannot wipe AssetStore.
    const secureSrc = read('harmony/entry/src/main/ets/bridge/SecureStorageBridge.ets');
    const decryptBody = extractMethodBody(secureSrc, 'private async decryptFromFallback(');
    expect(decryptBody).toContain('cipherWithTag.length <= GCM_TAG_BYTES');
    expect(decryptBody).toContain('cipherWithTag.slice(0, cipherWithTag.length - GCM_TAG_BYTES)');
    expect(decryptBody).toContain('cipherWithTag.slice(cipherWithTag.length - GCM_TAG_BYTES)');
    expect(decryptBody).toContain('inData: cipherBody');
    expect(decryptBody).toContain('abortHuksSessionSafe');

    const setBody = extractMethodBody(secureSrc, 'async set(');
    const catchIdx = setBody.indexOf('} catch (err)');
    expect(catchIdx).toBeGreaterThan(setBody.indexOf('await asset.add(attr)'));
    expect(setBody.indexOf('if (assetWritten)')).toBeGreaterThan(catchIdx);
    expect(setBody.indexOf('await this.clearFallback(alias)')).toBeGreaterThan(catchIdx);

    // 5. REG-P1-04: MediaDeviceBridge allocates voice generation before permission await
    // and stopVoice unconditionally advances voiceGenerations before checking voiceSessions.
    const mediaSrc = read('harmony/entry/src/main/ets/bridge/MediaDeviceBridge.ets');
    const startVoiceBody = extractMethodBody(mediaSrc, 'async startVoice(');
    const permIdx = startVoiceBody.indexOf('await this.ensureMicrophonePermission(');
    const createEngineIdx = startVoiceBody.indexOf('await speechRecognizer.createEngine(');
    expect(startVoiceBody.indexOf('this.stopVoice(voiceId)')).toBeLessThan(permIdx);
    expect(startVoiceBody.indexOf('this.voiceGenerations.set(voiceId, nextGeneration)')).toBeLessThan(permIdx);
    const firstGenCheck = startVoiceBody.indexOf('this.voiceGenerations.get(voiceId) !== nextGeneration');
    const secondGenCheck = startVoiceBody.indexOf(
      'this.voiceGenerations.get(voiceId) !== nextGeneration',
      firstGenCheck + 1,
    );
    expect(firstGenCheck).toBeGreaterThan(permIdx);
    expect(firstGenCheck).toBeLessThan(createEngineIdx);
    expect(secondGenCheck).toBeGreaterThan(createEngineIdx);

    const stopVoiceBody = extractMethodBody(mediaSrc, 'stopVoice(voiceId: string): void');
    expect(stopVoiceBody.indexOf('this.voiceGenerations.set(voiceId,')).toBeGreaterThan(-1);
    expect(stopVoiceBody.indexOf('this.voiceGenerations.set(voiceId,')).toBeLessThan(
      stopVoiceBody.indexOf('this.voiceSessions.get(voiceId)'),
    );

    // 6. REG-P2-01: untrusted invoke returns without main-document delivery, and
    // deliverViaJs checks generation === this.navigationGeneration before port fallback.
    const untrustedStart = handleInvokeBody.indexOf('if (!this.isTrustedProxyCaller())');
    const untrustedBlock = extractMethodBody(handleInvokeBody.slice(untrustedStart), 'if (!this.isTrustedProxyCaller())');
    expect(untrustedBlock).not.toContain('deliverForGeneration');
    expect(untrustedBlock).toContain('return;');

    const deliverViaJsBody = extractMethodBody(injectorClassBody, 'private deliverViaJs(');
    const deliverCatchIdx = deliverViaJsBody.indexOf('.catch(');
    expect(deliverCatchIdx).toBeGreaterThan(-1);
    expect(deliverViaJsBody.slice(deliverCatchIdx)).toContain('generation === this.navigationGeneration');
  });

  it('M4-A: exposes PlatformBridge.push RPCs (including 1000900010/1000900012 diagnostics), vpn/none network types, and ArkTS Push/WantAgent/Network dedup contracts', async () => {
    // 1. Web runtime push fallback contract
    const webBridge = getPlatformBridge();
    expect(webBridge.push).toBeDefined();
    const webStatus = await webBridge.push!.getStatus();
    expect(webStatus.supported).toBe(false);
    expect(webStatus.configured).toBe(false);
    expect(webStatus.token).toBeNull();
    const webToken = await webBridge.push!.getToken();
    expect(webToken.ok).toBe(false);
    expect(webToken.supported).toBe(false);

    // 2. Harmony runtime push RPCs & VPN/none network types
    const harness = installMockHarmonyShell({ attachPortImmediately: true });
    const bridge = getPlatformBridge();
    expect(bridge.push).toBeDefined();

    harness.setRpcHandler('push.getStatus', () => ({
      supported: true,
      configured: false,
      notificationEnabled: false,
      bundleName: 'com.ao.harmony',
      token: null,
      tokenPreview: null,
      errorCode: 'AGC_NOT_CONFIGURED',
      message: '当前包名 com.ao.harmony 尚未配置 AGC client_id',
      updatedAt: null,
    }));
    harness.setRpcHandler('push.requestPermission', () => ({
      granted: true,
      notificationEnabled: true,
      errorCode: null,
      message: '系统通知权限已授予。',
    }));
    harness.setRpcHandler('push.getToken', () => ({
      ok: false,
      supported: true,
      configured: false,
      notificationEnabled: true,
      token: null,
      tokenPreview: null,
      errorCode: '1000900010',
      message: '应用身份未通过 AGC 校验（1000900010）',
      updatedAt: null,
    }));

    const initialStatus = await bridge.push!.getStatus();
    expect(initialStatus.supported).toBe(true);
    expect(initialStatus.configured).toBe(false);
    expect(initialStatus.bundleName).toBe('com.ao.harmony');

    const permRes = await bridge.push!.requestPermission();
    expect(permRes.granted).toBe(true);
    expect(permRes.notificationEnabled).toBe(true);

    const diagRes = await bridge.push!.getToken();
    expect(diagRes.ok).toBe(false);
    expect(diagRes.configured).toBe(false);
    expect(diagRes.errorCode).toBe('1000900010');

    // Now simulate configured AGC returning a real Push Token
    const fakeToken = 'IQAAAACy0b3bAAD7_demo_huawei_push_token_112_chars_0123456789abcdef';
    harness.setRpcHandler('push.getToken', () => ({
      ok: true,
      supported: true,
      configured: true,
      notificationEnabled: true,
      token: fakeToken,
      tokenPreview: 'IQAAAACy...abcdef',
      errorCode: null,
      message: '已成功获取 Huawei Push Token',
      updatedAt: 1764700000000,
    }));

    const tokenRes = await bridge.push!.getToken();
    expect(tokenRes.ok).toBe(true);
    expect(tokenRes.token).toBe(fakeToken);
    expect(tokenRes.tokenPreview).toBe('IQAAAACy...abcdef');

    // VPN & none network type passthrough
    const netEvents: Array<{ connected: boolean; type: string }> = [];
    const offNet = bridge.system.onNetworkChange((s) => netEvents.push(s));
    harness.pushNativeMessage({ type: 'system.network', connected: true, networkType: 'vpn' });
    harness.pushNativeMessage({ type: 'system.network', connected: false, networkType: 'none' });
    expect(netEvents).toEqual([
      { connected: true, type: 'vpn' },
      { connected: false, type: 'none' },
    ]);
    offNet();

    // 3. ArkTS static contract checks for M4-A additions
    const repoRoot = path.resolve(process.cwd(), '..');
    const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    const entrySrc = read('harmony/entry/src/main/ets/entryability/EntryAbility.ets');
    const pushSrc = read('harmony/entry/src/main/ets/bridge/PushBridge.ets');
    const registrySrc = read('harmony/entry/src/main/ets/bridge/BridgeRegistry.ets');
    const mediaSrc = read('harmony/entry/src/main/ets/bridge/MediaDeviceBridge.ets');
    const moduleJson5 = read('harmony/entry/src/main/module.json5');
    const appJson5 = read('harmony/AppScope/app.json5');

    // EntryAbility network deduplication & BEARER_VPN + want.parameters Push click extraction
    expect(entrySrc).toContain('lastNetworkConnected');
    expect(entrySrc).toContain('lastNetworkType');
    expect(entrySrc).toContain('emitNetworkIfChanged');
    expect(entrySrc).toContain('connection.NetBearType.BEARER_VPN');
    expect(entrySrc).toContain("return 'vpn';");
    expect(entrySrc).toContain('extractDeepLinkFromWant');
    expect(entrySrc).toContain("record['route']");
    expect(entrySrc).toContain("record['uri']");
    expect(entrySrc).toContain("record['sessionId']");

    // PushBridge + BridgeRegistry wiring & safe error handling for 1000900010 / 1000900012
    expect(pushSrc).toContain("from '@kit.PushKit'");
    expect(pushSrc).toContain('pushService.getToken()');
    expect(pushSrc).toContain('notificationManager.isNotificationEnabled()');
    expect(pushSrc).toContain('notificationManager.requestEnableNotification(this.context)');
    expect(pushSrc).toContain('1000900010');
    expect(pushSrc).toContain('1000900012');
    expect(pushSrc).toContain('maskPushToken');
    expect(registrySrc).toContain("case 'push.getStatus':");
    expect(registrySrc).toContain("case 'push.requestPermission':");
    expect(registrySrc).toContain("case 'push.getToken':");
    expect(registrySrc).toContain("'vpn' | 'none'");

    // M4-R1 native ArkTS contracts:
    // - P1-02: EntryAbility preserves hostId from want.parameters / nested data even when want.uri matches
    // - P1-03: EntryAbility validates well-formed Unicode (rejects unpaired UTF-16 surrogates) and guards encodeURIComponent/handleIncomingWant
    // - P2-04: EntryAbility tracks networkMonitorGeneration, networkQuerySeq, activeNetId and never fabricates connected=true/unknown
    // - P2-05: PushBridge clears cachedToken on empty/deterministic failures (1000900010/1000900012) and marks transient errors needsVerification
    expect(entrySrc).toContain('collectHostIdHintFromRecord');
    expect(entrySrc).toContain('attachHostIdHints');
    expect(entrySrc).toContain('isWellFormedUnicode');
    expect(entrySrc).toContain('safeEncodeUriComponent');
    expect(entrySrc).toContain('0xD800');
    expect(entrySrc).toContain('0xDC00');
    expect(entrySrc).toContain('networkMonitorGeneration');
    expect(entrySrc).toContain('networkQuerySeq');
    expect(entrySrc).toContain('activeNetId');

    const handleWantBody = extractMethodBody(entrySrc, 'private handleIncomingWant(');
    expect(handleWantBody).toContain('try {');
    expect(handleWantBody).toContain('} catch (err)');

    const extractWantBody = extractMethodBody(entrySrc, 'private extractDeepLinkFromWant(');
    // Must NOT early-return on want.uri before inspecting want.parameters for hostId
    const uriMatchIdx = extractWantBody.indexOf('this.normalizeIncomingDeepLink(rawUri)');
    const paramsCollectIdx = extractWantBody.indexOf('this.collectHostIdHintFromRecord(params');
    const attachIdx = extractWantBody.indexOf('this.attachHostIdHints(baseLink');
    expect(uriMatchIdx).toBeGreaterThan(-1);
    expect(paramsCollectIdx).toBeGreaterThan(uriMatchIdx);
    expect(attachIdx).toBeGreaterThan(paramsCollectIdx);

    const queryNetBody = extractMethodBody(entrySrc, 'private queryAndEmitNetCapabilities(');
    expect(queryNetBody).toContain('monitorGen !== this.networkMonitorGeneration');
    expect(queryNetBody).toContain('querySeq !== this.networkQuerySeq');
    expect(queryNetBody).toContain('this.activeNetId !== expectedNetId');
    expect(queryNetBody).not.toContain("this.emitNetworkIfChanged(true, 'unknown')");

    const stopNetBody = extractMethodBody(entrySrc, 'private stopNetworkMonitoring(');
    expect(stopNetBody).toContain('this.networkMonitorGeneration += 1');
    expect(stopNetBody).toContain('this.networkQuerySeq += 1');

    expect(pushSrc).toContain('private clearCachedToken(');
    expect(pushSrc).toContain('tokenNeedsVerification');
    expect(pushSrc).toContain('needsVerification: boolean');
    expect(pushSrc).toContain('invalidateCache: true');
    const pushGetTokenBody = extractMethodBody(pushSrc, 'async getToken(');
    expect(pushGetTokenBody).toContain('this.clearCachedToken(true)');
    expect(pushGetTokenBody).toContain('if (diag.invalidateCache)');
    expect(pushGetTokenBody).toContain('this.tokenNeedsVerification = true');
    const pushGetStatusBody = extractMethodBody(pushSrc, 'async getStatus(');
    expect(pushGetStatusBody).toContain('const hasUsableToken: boolean = this.cachedToken !== null && !this.tokenNeedsVerification;');
    expect(pushGetStatusBody).toContain('token: hasUsableToken ? this.cachedToken : null');

    // P2-05: Harmony JS bridge forwards needsVerification from native push.getStatus / push.getToken
    harness.setRpcHandler('push.getStatus', () => ({
      supported: true,
      configured: true,
      notificationEnabled: true,
      bundleName: 'com.ao.harmony',
      token: null,
      tokenPreview: 'IQAAAACy...abcdef',
      needsVerification: true,
      errorCode: '1000900011',
      message: '当前网络不可用，待核验',
      updatedAt: 1764700000000,
    }));
    const unverifiedStatus = await bridge.push!.getStatus();
    expect(unverifiedStatus.token).toBeNull();
    expect(unverifiedStatus.needsVerification).toBe(true);
    expect(unverifiedStatus.updatedAt).toBe(1764700000000);

    // MediaDeviceBridge local notification wantAgent preserves hostId & tags aoSource=notification
    expect(mediaSrc).toContain("wantParams['hostId']");
    expect(mediaSrc).toContain("wantParams['aoSource'] = 'notification'");
    expect(mediaSrc).toContain('wantAgent.getWantAgent');
    expect(mediaSrc).toContain('wantAgent.OperationType.START_ABILITY');
    expect(mediaSrc).toContain('wantAgent: clickAgent');

    // M4-R3 native ArkTS security contracts:
    // - P1-02: EntryAbility fails closed on explicit empty hostId (no longer silently ignored) and tags notification Wants
    const collectHostBody = extractMethodBody(entrySrc, 'private collectHostIdHintFromRecord(');
    expect(collectHostBody).toContain("keys.indexOf('hostId') < 0");
    expect(collectHostBody).toContain('if (trimmed.length === 0)');
    expect(collectHostBody.slice(collectHostBody.indexOf('if (trimmed.length === 0)'))).toContain(
      'target.invalid = true;',
    );
    expect(entrySrc).toContain('aoSource=notification');

    // - P1-06: SecurityGuard enforces public plaintext HTTP/WS block & strict IP literals, and BridgeRegistry checks RPC entry points
    const securitySrc = read('harmony/entry/src/main/ets/bridge/SecurityGuard.ets');
    expect(securitySrc).toContain("SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP");
    expect(securitySrc).toContain('static parseStrictCanonicalIpv4(');
    expect(securitySrc).toContain('static parseStrictIpv6Hextets(');
    expect(securitySrc).toContain('static isTrustedPlaintextHostname(');
    const assertTargetBody = extractMethodBody(securitySrc, 'static assertSafeTargetUrl(');
    expect(assertTargetBody).toContain('SecurityGuard.isTrustedPlaintextHostname(');
    expect(assertTargetBody).toContain('SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP_CODE');

    const executeRpcBody = extractMethodBody(registrySrc, 'private async executeRpc(');
    const reqCaseIdx = executeRpcBody.indexOf("case 'transport.request':");
    const sseCaseIdx = executeRpcBody.indexOf("case 'transport.openEventStream':");
    const wsCaseIdx = executeRpcBody.indexOf("case 'transport.openWebSocket':");
    expect(
      executeRpcBody.slice(reqCaseIdx, sseCaseIdx),
    ).toContain('SecurityGuard.assertSafeTargetUrl(req.url, false)');
    expect(
      executeRpcBody.slice(sseCaseIdx, wsCaseIdx),
    ).toContain('SecurityGuard.assertSafeTargetUrl(req.url, false)');
    expect(
      executeRpcBody.slice(wsCaseIdx, wsCaseIdx + 400),
    ).toContain('SecurityGuard.assertSafeTargetUrl(req.url, true)');

    // harmonyBridge maps native SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP back to SecurityBlockedError
    harness.setRpcHandler('transport.request', () => {
      throw {
        code: 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
        message: '原生禁止公网明文 HTTP',
        status: 403,
        blockedTarget: 'ao.example.com:80',
      };
    });
    let nativePlaintextErr: unknown;
    try {
      // Use a private IP to pass web-side pre-check so the native error-mapping path is exercised
      await bridge.transport.request({ url: 'http://192.168.1.10:3011/api/v1/identity', method: 'GET' });
    } catch (err) {
      nativePlaintextErr = err;
    }
    expect(nativePlaintextErr).toBeInstanceOf(SecurityBlockedError);
    expect((nativePlaintextErr as SecurityBlockedError).code).toBe(
      'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
    );

    // module.json5 Push Kit actionType: 1 skill + generic open-source bundleName (no personal client_id committed)
    expect(moduleJson5).toContain('"action.ao.harmony.push.open"');
    expect(moduleJson5).toContain('"scheme": "ao"');
    expect(moduleJson5).toContain('"scheme": "aomobile"');
    const bundleNameMatch = appJson5.match(/"bundleName"\s*:\s*"([^"]+)"/);
    expect(bundleNameMatch).not.toBeNull();
    expect(bundleNameMatch![1]).toBe('com.ao.harmony');
    expect(bundleNameMatch![1]).toMatch(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+){2,}$/);
    const activeModuleJson5 = moduleJson5
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    const activeClientIdMatch = activeModuleJson5.match(
      /\{\s*"name"\s*:\s*"client_id"\s*,\s*"value"\s*:\s*"([^"]+)"\s*\}/,
    );
    // Open-source defaults must not hardcode a personal AGC client_id; if a user
    // configures one locally, it must be a literal numeric ID (never a $string: ref).
    if (activeClientIdMatch) {
      expect(activeClientIdMatch[1]).toMatch(/^\d+$/);
      expect(activeClientIdMatch[1]).not.toContain('$string:');
    } else {
      expect(activeModuleJson5).not.toContain('"client_id"');
    }
  });
});
