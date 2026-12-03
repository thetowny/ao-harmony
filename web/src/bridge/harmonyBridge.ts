import { SecurityBlockedError } from '../api/errors';
import { assertSafeBaseUrl, assertSafeExternalUrl } from '../api/security';
import type {
  BridgeHandle,
  BridgeHttpRequest,
  BridgeHttpResponse,
  BridgeStreamHandlers,
  BridgeStreamRequest,
  BridgeWsHandle,
  BridgeWsHandlers,
  BridgeWsRequest,
  HarmonyNetworkType,
  PickedFile,
  PlatformBridge,
  PushPermissionResult,
  PushStatusResult,
  PushTokenResult,
  ScanQrFailureReason,
  ScanQrResult,
  SystemInsets,
} from './types';

export const HARMONY_BRIDGE_PROTOCOL_VERSION = 1;
export const HARMONY_PORT_INIT_MESSAGE = '__AO_HARMONY_PORT_INIT__';

/**
 * Raw HarmonyOS ArkUI Web injected bridge shape registered by HarmonyWebInjector.ets
 * via javaScriptProxy (`window.__AO_HARMONY_BRIDGE__`), paired with a WebMessagePort
 * data plane for high-frequency streaming (SSE, /mux WS, voice, insets/system events).
 */
export interface RawHarmonyInjectedBridge {
  readonly version?: number;
  readonly platform?: 'harmony';
  readonly capabilities?: Partial<PlatformBridge['capabilities']>;
  readonly bridge?: PlatformBridge;
  getVersion?: () => number;
  getPlatform?: () => string;
  getCapabilitiesJson?: () => string;
  invoke?: (id: string, method: string, payloadJson: string) => void;
  setBackHandlerActive?: (active: boolean) => void;
  notifyWebReady?: () => void;
}

export interface HarmonyRpcErrorPayload {
  code?: string;
  message?: string;
  status?: number;
  blockedTarget?: string;
}

export type HarmonyNativeEnvelope =
  | {
      type: 'rpc.result';
      id: string;
      ok: boolean;
      result?: unknown;
      error?: HarmonyRpcErrorPayload;
    }
  | {
      type: 'sse.open';
      streamId: string;
      status: number;
      headers?: Record<string, string>;
    }
  | {
      type: 'sse.chunk';
      streamId: string;
      chunk?: string;
      chunkBase64?: string;
    }
  | {
      type: 'sse.error';
      streamId: string;
      status?: number;
      code?: string;
      message: string;
    }
  | {
      type: 'sse.close';
      streamId: string;
    }
  | {
      type: 'ws.open';
      socketId: string;
    }
  | {
      type: 'ws.message';
      socketId: string;
      kind: 'text' | 'binaryBase64';
      data: string;
    }
  | {
      type: 'ws.error';
      socketId: string;
      message: string;
    }
  | {
      type: 'ws.close';
      socketId: string;
      code: number;
      reason: string;
    }
  | {
      type: 'voice.partial' | 'voice.final';
      voiceId: string;
      text: string;
    }
  | {
      type: 'voice.error';
      voiceId: string;
      code: string;
      message: string;
    }
  | {
      type: 'voice.end';
      voiceId: string;
    }
  | {
      type: 'system.backPress';
    }
  | {
      type: 'system.insets';
      insets: SystemInsets;
    }
  | {
      type: 'system.network';
      connected: boolean;
      networkType?: string;
      typeName?: string;
    }
  | {
      type: 'system.lifecycle';
      state: 'foreground' | 'background';
    }
  | {
      type: 'rpc.chunk';
      transferId: string;
      rpcId?: string;
      index: number;
      total: number;
      data: string;
    }
  | {
      type: 'rpc.chunk.abort';
      transferId: string;
      rpcId?: string;
    }
  | {
      type: 'system.deepLink';
      url: string;
    };

declare global {
  interface Window {
    __AO_HARMONY_BRIDGE__?: PlatformBridge | RawHarmonyInjectedBridge;
    __AO_HARMONY_BRIDGE_ON_MESSAGE__?: (payload: string | HarmonyNativeEnvelope) => void;
    __AO_HARMONY_BRIDGE_DISPATCH_BACK__?: () => boolean;
  }
}

const DEFAULT_HARMONY_CAPABILITIES: PlatformBridge['capabilities'] = {
  nativeTransport: true,
  qrScanner: true,
  speechRecognition: true,
  haptics: true,
  hardwareSecureStore: true,
  localNotifications: true,
};

let detachActiveHarmonyListeners: (() => void) | null = null;

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) {
      out[key.toLowerCase()] = String(value);
    }
  }
  return out;
}

function normalizeNetworkType(raw?: string): HarmonyNetworkType {
  if (
    raw === 'wifi' ||
    raw === 'cellular' ||
    raw === 'ethernet' ||
    raw === 'vpn' ||
    raw === 'none'
  ) {
    return raw;
  }
  return 'unknown';
}

function applyInsetsToCssVariables(insets: SystemInsets): void {
  if (typeof document === 'undefined') return;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--safe-top', `${Math.max(0, insets.top)}px`);
  rootStyle.setProperty('--safe-bottom', `${Math.max(0, insets.bottom)}px`);
  rootStyle.setProperty('--safe-left', `${Math.max(0, insets.left)}px`);
  rootStyle.setProperty('--safe-right', `${Math.max(0, insets.right)}px`);
  rootStyle.setProperty('--kb-height', `${Math.max(0, insets.keyboardHeight)}px`);
}

function applyDocumentThemeBars(style: { theme: 'light' | 'dark'; backgroundColor: string }): void {
  if (typeof document === 'undefined') return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = style.backgroundColor;
  document.documentElement.style.colorScheme = style.theme;
}

function resolveCapabilities(raw: RawHarmonyInjectedBridge): PlatformBridge['capabilities'] {
  let parsed: Partial<PlatformBridge['capabilities']> | undefined = raw.capabilities;
  if (!parsed && typeof raw.getCapabilitiesJson === 'function') {
    try {
      const json = raw.getCapabilitiesJson();
      const candidate = JSON.parse(json) as Partial<PlatformBridge['capabilities']>;
      if (candidate && typeof candidate === 'object') {
        parsed = candidate;
      }
    } catch {
      parsed = undefined;
    }
  }
  return {
    nativeTransport: parsed?.nativeTransport ?? DEFAULT_HARMONY_CAPABILITIES.nativeTransport,
    qrScanner: parsed?.qrScanner ?? DEFAULT_HARMONY_CAPABILITIES.qrScanner,
    speechRecognition: parsed?.speechRecognition ?? DEFAULT_HARMONY_CAPABILITIES.speechRecognition,
    haptics: parsed?.haptics ?? DEFAULT_HARMONY_CAPABILITIES.haptics,
    hardwareSecureStore:
      parsed?.hardwareSecureStore ?? DEFAULT_HARMONY_CAPABILITIES.hardwareSecureStore,
    localNotifications:
      parsed?.localNotifications ?? DEFAULT_HARMONY_CAPABILITIES.localNotifications,
  };
}

function toBridgeError(errPayload?: HarmonyRpcErrorPayload): Error {
  const message = errPayload?.message || 'Harmony 原生桥接调用失败';
  if (errPayload?.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER') {
    return new SecurityBlockedError(
      message,
      errPayload.blockedTarget || '127.0.0.1:3001',
      'SECURITY_BLOCKED_PRIMARY_LISTENER',
    );
  }
  if (errPayload?.code === 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP') {
    return new SecurityBlockedError(
      message,
      errPayload.blockedTarget || '',
      'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
    );
  }
  if (errPayload?.code === 'SECURITY_BLOCKED_REDIRECT') {
    return new SecurityBlockedError(
      message,
      errPayload.blockedTarget || '',
      'SECURITY_BLOCKED_REDIRECT',
    );
  }
  const error = new Error(message) as Error & { code?: string; status?: number };
  if (errPayload?.code) error.code = errPayload.code;
  if (errPayload?.status !== undefined) error.status = errPayload.status;
  return error;
}

function parseEnvelope(raw: unknown): HarmonyNativeEnvelope | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && 'type' in parsed) {
        return parsed as HarmonyNativeEnvelope;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && 'type' in raw) {
    return raw as HarmonyNativeEnvelope;
  }
  return null;
}

export function isHarmonyRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__AO_HARMONY_BRIDGE__);
}

function isFullPlatformBridge(candidate: unknown): candidate is PlatformBridge {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Record<string, unknown>;
  return (
    obj.platform === 'harmony' &&
    typeof obj.secureStorage === 'object' &&
    obj.secureStorage !== null &&
    typeof obj.transport === 'object' &&
    obj.transport !== null &&
    typeof obj.system === 'object' &&
    obj.system !== null
  );
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface StreamEntry {
  handlers: BridgeStreamHandlers;
  decoder: TextDecoder;
  closed: boolean;
}

const MAX_REASSEMBLED_ENVELOPE_CHARS = 32 * 1024 * 1024;
const MAX_CHUNKS_PER_TRANSFER = 256;

interface ChunkTransferState {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  totalChars: number;
  rpcId?: string;
}

function extractRpcIdFromChunkHead(chunk: string | undefined): string | undefined {
  if (!chunk) return undefined;
  const match = /^\s*\{\s*"type"\s*:\s*"rpc\.result"\s*,\s*"id"\s*:\s*"([^"]+)"/.exec(chunk);
  return match?.[1];
}
interface VoiceEntry {
  handlers: {
    onPartial: (text: string) => void;
    onFinal: (text: string) => void;
    onError: (code: string, message: string) => void;
    onEnd: () => void;
  };
  closed: boolean;
}

/**
 * Wraps the HarmonyOS ArkTS javaScriptProxy (`window.__AO_HARMONY_BRIDGE__`) and its
 * paired WebMessagePort data channel into the unified PlatformBridge contract.
 */
export function createHarmonyPlatformBridge(raw: RawHarmonyInjectedBridge): PlatformBridge {
  if (typeof raw.invoke !== 'function') {
    throw new Error('Invalid Harmony injected bridge: missing invoke(id, method, payloadJson)');
  }
  const invokeNative = raw.invoke.bind(raw);
  const capabilities = resolveCapabilities(raw);

  // Detach any previous window hooks (e.g., when resetPlatformBridge() is used in tests)
  detachActiveHarmonyListeners?.();

  let seq = 0;
  // P1-02 / P1-24: include a per-document random instance token so a reloaded
  // page never reuses RPC/stream/socket IDs from an earlier page instance.
  const instanceId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  const nextId = (prefix: string): string => {
    seq += 1;
    return `ao_${prefix}_${instanceId}_${seq}`;
  };

  const pendingRpcs = new Map<string, PendingRpc>();
  const pendingChunkTransfers = new Map<string, ChunkTransferState>();
  const rejectedChunkTransfers = new Set<string>();
  const activeStreams = new Map<string, StreamEntry>();
  const activeSockets = new Map<string, BridgeWsHandlers>();
  const activeVoices = new Map<string, VoiceEntry>();

  const backHandlers = new Set<() => boolean>();
  const insetHandlers = new Set<(insets: SystemInsets) => void>();
  const networkHandlers = new Set<
    (state: { connected: boolean; type: HarmonyNetworkType }) => void
  >();
  const lifecycleHandlers = new Set<(state: 'foreground' | 'background') => void>();
  const deepLinkHandlers = new Set<(url: string) => void>();

  let latestInsets: SystemInsets | null = null;
  let bufferedDeepLink: string | null = null;
  let dataPort: MessagePort | null = null;
  let boundPortToken: string | null = null;

  const callRpc = <T = unknown>(
    method: string,
    payload: Record<string, unknown> = {},
    options?: { timeoutMs?: number; onTimeout?: () => void },
  ): Promise<T> => {
    const id = nextId('rpc');
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpc = {
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (options?.timeoutMs && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          pendingRpcs.delete(id);
          options.onTimeout?.();
          const abortErr = new Error(`Harmony bridge call "${method}" timed out after ${options.timeoutMs}ms`);
          abortErr.name = 'AbortError';
          reject(abortErr);
        }, options.timeoutMs);
      }
      pendingRpcs.set(id, entry);

      try {
        invokeNative(id, method, JSON.stringify(payload));
      } catch (err) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const callFireAndForget = (method: string, payload: Record<string, unknown> = {}): void => {
    void callRpc(method, payload).catch(() => {
      // Ignore fire-and-forget failures (e.g., haptics/close cleanup)
    });
  };

  const dispatchBackPress = (moveToBackgroundWhenUnhandled: boolean): boolean => {
    for (const handler of Array.from(backHandlers).reverse()) {
      try {
        if (handler()) {
          return true;
        }
      } catch {
        // Continue down the handler stack
      }
    }
    if (moveToBackgroundWhenUnhandled) {
      callFireAndForget('system.moveToBackground');
    }
    return false;
  };

  const rejectPendingRpcById = (rpcId: string | undefined, errPayload: HarmonyRpcErrorPayload): void => {
    if (!rpcId) return;
    const pending = pendingRpcs.get(rpcId);
    if (!pending) return;
    pendingRpcs.delete(rpcId);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.reject(toBridgeError(errPayload));
  };

  const handleEnvelope = (rawPayload: unknown): void => {
    const msg = parseEnvelope(rawPayload);
    if (!msg) return;

    switch (msg.type) {
      case 'rpc.chunk': {
        const { transferId, index, total, data } = msg;
        if (
          !transferId ||
          typeof data !== 'string' ||
          !Number.isInteger(total) ||
          total <= 0 ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= total
        ) {
          return;
        }
        const inferredRpcId = msg.rpcId || (index === 0 ? extractRpcIdFromChunkHead(data) : undefined);
        if (rejectedChunkTransfers.has(transferId)) {
          // If a later chunk reveals the rpcId of an already-rejected transfer, reject it too.
          rejectPendingRpcById(inferredRpcId, {
            code: 'BRIDGE_PAYLOAD_TOO_LARGE',
            message: '原生桥接响应超出 32 MiB 重组上限，已中止接收。',
          });
          return;
        }
        if (total > MAX_CHUNKS_PER_TRANSFER) {
          pendingChunkTransfers.delete(transferId);
          rejectedChunkTransfers.add(transferId);
          rejectPendingRpcById(inferredRpcId, {
            code: 'BRIDGE_PAYLOAD_TOO_LARGE',
            message: `原生桥接分片数 (${total}) 超出上限 (${MAX_CHUNKS_PER_TRANSFER})，已中止接收。`,
          });
          return;
        }
        let state = pendingChunkTransfers.get(transferId);
        if (!state || state.total !== total) {
          state = {
            total,
            parts: new Array<string | undefined>(total),
            received: 0,
            totalChars: 0,
            rpcId: inferredRpcId,
          };
          pendingChunkTransfers.set(transferId, state);
        } else if (!state.rpcId && inferredRpcId) {
          state.rpcId = inferredRpcId;
        }
        if (state.parts[index] === undefined) {
          state.totalChars += data.length;
          if (state.totalChars > MAX_REASSEMBLED_ENVELOPE_CHARS) {
            // REG-P2-04: reject the pending RPC immediately instead of hanging until timeout.
            const targetRpcId = state.rpcId ?? extractRpcIdFromChunkHead(state.parts[0]);
            pendingChunkTransfers.delete(transferId);
            rejectedChunkTransfers.add(transferId);
            rejectPendingRpcById(targetRpcId, {
              code: 'BRIDGE_PAYLOAD_TOO_LARGE',
              message: '原生桥接响应超出 32 MiB 重组上限，已中止接收。',
            });
            return;
          }
          state.parts[index] = data;
          state.received += 1;
        }
        if (state.received === state.total) {
          pendingChunkTransfers.delete(transferId);
          handleEnvelope(state.parts.join(''));
        }
        return;
      }

      case 'rpc.chunk.abort': {
        if (msg.transferId) {
          pendingChunkTransfers.delete(msg.transferId);
          rejectedChunkTransfers.delete(msg.transferId);
        }
        return;
      }

      case 'rpc.result': {
        const pending = pendingRpcs.get(msg.id);
        if (!pending) return;
        pendingRpcs.delete(msg.id);
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(toBridgeError(msg.error));
        }
        return;
      }

      case 'sse.open': {
        const stream = activeStreams.get(msg.streamId);
        if (!stream || stream.closed) return;
        stream.handlers.onOpen?.({
          status: msg.status,
          headers: normalizeHeaders(msg.headers),
        });
        return;
      }

      case 'sse.chunk': {
        const stream = activeStreams.get(msg.streamId);
        if (!stream || stream.closed) return;
        if (typeof msg.chunkBase64 === 'string' && msg.chunkBase64.length > 0) {
          const decoded = stream.decoder.decode(base64ToUint8Array(msg.chunkBase64), {
            stream: true,
          });
          if (decoded.length > 0) {
            stream.handlers.onChunk(decoded);
          }
        } else if (typeof msg.chunk === 'string' && msg.chunk.length > 0) {
          stream.handlers.onChunk(msg.chunk);
        }
        return;
      }

      case 'sse.error': {
        const stream = activeStreams.get(msg.streamId);
        if (!stream || stream.closed) return;
        stream.closed = true;
        activeStreams.delete(msg.streamId);
        stream.handlers.onError({
          status: msg.status,
          code: msg.code,
          message: msg.message,
        });
        return;
      }

      case 'sse.close': {
        const stream = activeStreams.get(msg.streamId);
        if (!stream || stream.closed) return;
        stream.closed = true;
        activeStreams.delete(msg.streamId);
        const tail = stream.decoder.decode();
        if (tail.length > 0) {
          stream.handlers.onChunk(tail);
        }
        stream.handlers.onClose();
        return;
      }

      case 'ws.open': {
        activeSockets.get(msg.socketId)?.onOpen();
        return;
      }

      case 'ws.message': {
        const handlers = activeSockets.get(msg.socketId);
        if (!handlers) return;
        if (msg.kind === 'binaryBase64') {
          handlers.onMessageBinaryBase64?.(msg.data);
        } else {
          handlers.onMessageText?.(msg.data);
        }
        return;
      }

      case 'ws.error': {
        activeSockets.get(msg.socketId)?.onError(msg.message);
        return;
      }

      case 'ws.close': {
        const handlers = activeSockets.get(msg.socketId);
        if (!handlers) return;
        activeSockets.delete(msg.socketId);
        handlers.onClose(msg.code, msg.reason);
        return;
      }

      case 'voice.partial': {
        const voice = activeVoices.get(msg.voiceId);
        if (!voice || voice.closed) return;
        voice.handlers.onPartial(msg.text);
        return;
      }

      case 'voice.final': {
        const voice = activeVoices.get(msg.voiceId);
        if (!voice || voice.closed) return;
        voice.handlers.onFinal(msg.text);
        return;
      }

      case 'voice.error': {
        const voice = activeVoices.get(msg.voiceId);
        if (!voice || voice.closed) return;
        voice.handlers.onError(msg.code, msg.message);
        return;
      }

      case 'voice.end': {
        const voice = activeVoices.get(msg.voiceId);
        if (!voice || voice.closed) return;
        voice.closed = true;
        activeVoices.delete(msg.voiceId);
        voice.handlers.onEnd();
        return;
      }

      case 'system.backPress': {
        dispatchBackPress(true);
        return;
      }

      case 'system.insets': {
        latestInsets = msg.insets;
        applyInsetsToCssVariables(msg.insets);
        for (const handler of insetHandlers) {
          handler(msg.insets);
        }
        return;
      }

      case 'system.network': {
        const state = {
          connected: Boolean(msg.connected),
          type: normalizeNetworkType(msg.networkType ?? msg.typeName),
        };
        for (const handler of networkHandlers) {
          handler(state);
        }
        return;
      }

      case 'system.lifecycle': {
        for (const handler of lifecycleHandlers) {
          handler(msg.state);
        }
        return;
      }

      case 'system.deepLink': {
        if (!msg.url) return;
        if (deepLinkHandlers.size === 0) {
          bufferedDeepLink = msg.url;
          return;
        }
        for (const handler of deepLinkHandlers) {
          handler(msg.url);
        }
        return;
      }
    }
  };

  const attachDataPort = (port: MessagePort, token: string, generation: number): void => {
    // A repeated handshake with the same native token is a replay; ignore it so
    // the existing authenticated data plane cannot be swapped.
    if (boundPortToken === token) return;

    if (dataPort && dataPort !== port) {
      try {
        dataPort.onmessage = null;
        dataPort.close?.();
      } catch {
        // ignore
      }
    }
    dataPort = port;
    boundPortToken = token;
    port.onmessage = (ev: MessageEvent) => {
      handleEnvelope(ev.data);
    };
    port.start?.();
    try {
      port.postMessage(JSON.stringify({ type: 'port.ack', token, generation }));
    } catch {
      // ignore
    }
  };

  const parsePortInit = (data: unknown): { token: string; generation: number } | null => {
    let payload: unknown = data;
    if (typeof data === 'string') {
      try {
        payload = JSON.parse(data) as unknown;
      } catch {
        return null;
      }
    }
    if (!payload || typeof payload !== 'object') return null;
    const record = payload as Record<string, unknown>;
    if (record.type !== HARMONY_PORT_INIT_MESSAGE) return null;
    if (typeof record.token !== 'string' || record.token.length < 16) return null;
    const generation = typeof record.generation === 'number' ? record.generation : 0;
    return { token: record.token, generation };
  };

  const isTrustedPortInitSource = (event: MessageEvent): boolean => {
    if (typeof window === 'undefined') return false;
    // Only the privileged top-level application document may own the bridge.
    if (window.top !== window.self) return false;
    // A child frame's `parent.postMessage(...)` has `source` set to that frame.
    // Native `WebviewController.postMessage` and same-window posts resolve to
    // `window` (or `null` for the native transport).
    if (event.source !== null && event.source !== window) return false;
    const origin = event.origin;
    if (origin && origin !== window.location.origin) return false;
    if (origin === 'null') return false;
    return true;
  };

  const onWindowMessage = (event: MessageEvent): void => {
    if (!isTrustedPortInitSource(event)) return;
    const init = parsePortInit(event.data);
    if (!init) return;
    if (!event.ports || event.ports.length !== 1) return;
    attachDataPort(event.ports[0], init.token, init.generation);
  };

  /**
   * P1-02: when the document goes away, reject outstanding RPCs instead of
   * letting them resolve into a dead/replaced page. The native injector also
   * binds replies to its navigation generation; this is the Web-side half.
   */
  const teardownPendingWork = () => {
    for (const pending of pendingRpcs.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new Error('页面已卸载，桥接调用已取消'));
    }
    pendingRpcs.clear();
    pendingChunkTransfers.clear();
    rejectedChunkTransfers.clear();
    activeStreams.clear();
    activeSockets.clear();
    activeVoices.clear();
  };
  const onPageHide = () => {
    teardownPendingWork();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('message', onWindowMessage);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    window.__AO_HARMONY_BRIDGE_ON_MESSAGE__ = (payload) => handleEnvelope(payload);
    window.__AO_HARMONY_BRIDGE_DISPATCH_BACK__ = () => dispatchBackPress(false);

    detachActiveHarmonyListeners = () => {
      window.removeEventListener('message', onWindowMessage);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      teardownPendingWork();
      if (dataPort) {
        try {
          dataPort.onmessage = null;
          dataPort.close?.();
        } catch {
          // ignore
        }
        dataPort = null;
        boundPortToken = null;
      }
    };
  }

  // Inform native shell that Web listeners are ready to receive cached insets/deep links
  try {
    raw.notifyWebReady?.();
  } catch {
    // ignore
  }

  return {
    platform: 'harmony',
    capabilities,

    secureStorage: {
      async get(key: string): Promise<string | null> {
        const res = await callRpc<{ value?: string | null }>('secureStorage.get', { key });
        return typeof res?.value === 'string' ? res.value : null;
      },
      async set(key: string, value: string): Promise<void> {
        await callRpc('secureStorage.set', { key, value });
      },
      async remove(key: string): Promise<void> {
        await callRpc('secureStorage.remove', { key });
      },
    },

    transport: {
      async request(req: BridgeHttpRequest): Promise<BridgeHttpResponse> {
        // Hard security red-line check on Web side (mirrored by ArkTS SecurityGuard.ets)
        assertSafeBaseUrl(req.url, { allowWs: false });

        const requestId = req.requestId ?? nextId('req');
        const response = await callRpc<BridgeHttpResponse>(
          'transport.request',
          {
            url: req.url,
            method: req.method,
            headers: req.headers,
            body: req.body,
            bodyBase64: req.bodyBase64,
            responseType: req.responseType,
            timeoutMs: req.timeoutMs,
            requestId,
          },
          req.timeoutMs && req.timeoutMs > 0
            ? {
                timeoutMs: req.timeoutMs + 500,
                onTimeout: () => {
                  callFireAndForget('transport.cancelRequest', { requestId });
                },
              }
            : undefined,
        );

        return {
          status: response.status,
          statusText: response.statusText ?? '',
          headers: normalizeHeaders(response.headers),
          bodyText: response.bodyText,
          bodyBase64: response.bodyBase64,
        };
      },

      async openEventStream(
        req: BridgeStreamRequest,
        handlers: BridgeStreamHandlers,
      ): Promise<BridgeHandle> {
        assertSafeBaseUrl(req.url, { allowWs: false });

        const streamId = nextId('sse');
        const entry: StreamEntry = {
          handlers,
          decoder: new TextDecoder('utf-8'),
          closed: false,
        };
        activeStreams.set(streamId, entry);

        try {
          await callRpc('transport.openEventStream', {
            streamId,
            url: req.url,
            headers: req.headers,
          });
        } catch (err) {
          entry.closed = true;
          activeStreams.delete(streamId);
          throw err;
        }

        return {
          close() {
            if (entry.closed) return;
            entry.closed = true;
            activeStreams.delete(streamId);
            callFireAndForget('transport.closeEventStream', { streamId });
          },
        };
      },

      async openWebSocket(
        req: BridgeWsRequest,
        handlers: BridgeWsHandlers,
      ): Promise<BridgeWsHandle> {
        assertSafeBaseUrl(req.url, { allowWs: true });

        const socketId = nextId('ws');
        activeSockets.set(socketId, handlers);

        try {
          await callRpc('transport.openWebSocket', {
            socketId,
            url: req.url,
            headers: req.headers,
            binaryType: req.binaryType,
          });
        } catch (err) {
          activeSockets.delete(socketId);
          throw err;
        }

        let closed = false;
        const sendFrame = (kind: 'text' | 'binaryBase64', data: string): void => {
          if (closed) return;
          if (dataPort) {
            try {
              dataPort.postMessage(
                JSON.stringify({
                  type: 'ws.send',
                  socketId,
                  kind,
                  data,
                }),
              );
              return;
            } catch {
              // Fall back to control-plane invoke
            }
          }
          callFireAndForget('transport.sendWebSocket', { socketId, kind, data });
        };

        return {
          close() {
            if (closed) return;
            closed = true;
            activeSockets.delete(socketId);
            callFireAndForget('transport.closeWebSocket', {
              socketId,
              code: 1000,
              reason: 'client_close',
            });
          },
          sendText(text: string) {
            sendFrame('text', text);
          },
          sendBinaryBase64(b64: string) {
            sendFrame('binaryBase64', b64);
          },
        };
      },
    },

    scanner: {
      async scanQR(): Promise<ScanQrResult> {
        // A system scan UI can legitimately stay open for a long time; 5 minutes
        // still guarantees the Web UI never waits forever on a lost native reply.
        const res = await callRpc<
          | { ok: true; raw: string }
          | { ok: false; reason?: ScanQrFailureReason; message?: string }
        >('scanner.scanQR', {}, { timeoutMs: 300_000 });
        if (res && res.ok && typeof res.raw === 'string') {
          return { ok: true, raw: res.raw };
        }
        return {
          ok: false,
          reason: res && !res.ok && res.reason ? res.reason : 'cancelled',
          message: res && !res.ok ? res.message : undefined,
        };
      },
    },

    picker: {
      async pickImages(options) {
        // Opening the system photo picker and browsing can legitimately take
        // minutes; do not drop a selection because a short RPC timer expired.
        const res = await callRpc<{ files?: PickedFile[] }>(
          'picker.pickImages',
          {
            maxCount: options?.maxCount,
            maxDimension: options?.maxDimension,
          },
          { timeoutMs: 300_000 },
        );
        return Array.isArray(res?.files) ? res.files : [];
      },
      async pickDocuments(options) {
        const res = await callRpc<{ files?: PickedFile[] }>(
          'picker.pickDocuments',
          {
            maxCount: options?.maxCount,
            accept: options?.accept,
          },
          { timeoutMs: 300_000 },
        );
        return Array.isArray(res?.files) ? res.files : [];
      },
      async saveOrShareFile(input) {
        await callRpc('picker.saveOrShareFile', {
          filename: input.filename,
          mimeType: input.mimeType,
          dataBase64: input.dataBase64,
        });
      },
    },

    haptics: {
      impact(style) {
        callFireAndForget('haptics.impact', { style });
      },
      notification(type) {
        callFireAndForget('haptics.notification', { type });
      },
    },

    voice: {
      async start(options, handlers): Promise<BridgeHandle> {
        const voiceId = nextId('voice');
        const entry: VoiceEntry = { handlers, closed: false };
        activeVoices.set(voiceId, entry);

        try {
          await callRpc('voice.start', {
            voiceId,
            lang: options.lang,
          });
        } catch (err) {
          entry.closed = true;
          activeVoices.delete(voiceId);
          handlers.onError('speech_error', err instanceof Error ? err.message : String(err));
          handlers.onEnd();
          return { close() {} };
        }

        return {
          close() {
            if (entry.closed) return;
            entry.closed = true;
            activeVoices.delete(voiceId);
            callFireAndForget('voice.stop', { voiceId });
          },
        };
      },
    },

    clipboard: {
      async readText(): Promise<string> {
        const res = await callRpc<{ text?: string }>('clipboard.readText');
        return typeof res?.text === 'string' ? res.text : '';
      },
      async writeText(text: string): Promise<void> {
        await callRpc('clipboard.writeText', { text });
      },
    },

    async openExternalUrl(url: string): Promise<void> {
      const safeUrl = assertSafeExternalUrl(url);
      await callRpc('system.openExternalUrl', { url: safeUrl });
    },

    system: {
      onBackPress(handler) {
        backHandlers.add(handler);
        raw.setBackHandlerActive?.(backHandlers.size > 0);
        return () => {
          backHandlers.delete(handler);
          raw.setBackHandlerActive?.(backHandlers.size > 0);
        };
      },

      onInsetsChange(handler) {
        insetHandlers.add(handler);
        if (latestInsets) {
          handler(latestInsets);
        }
        return () => {
          insetHandlers.delete(handler);
        };
      },

      setSystemBars(style) {
        applyDocumentThemeBars(style);
        callFireAndForget('system.setSystemBars', {
          theme: style.theme,
          backgroundColor: style.backgroundColor,
        });
      },

      onNetworkChange(handler) {
        networkHandlers.add(handler);
        return () => {
          networkHandlers.delete(handler);
        };
      },

      onAppLifecycle(handler) {
        lifecycleHandlers.add(handler);
        return () => {
          lifecycleHandlers.delete(handler);
        };
      },

      onDeepLink(handler) {
        deepLinkHandlers.add(handler);
        if (bufferedDeepLink) {
          const pending = bufferedDeepLink;
          bufferedDeepLink = null;
          handler(pending);
        }
        return () => {
          deepLinkHandlers.delete(handler);
        };
      },

      async showLocalNotification(input) {
        await callRpc('system.showLocalNotification', {
          id: input.id,
          title: input.title,
          body: input.body,
          route: input.route,
          hostId: input.hostId,
        });
      },
    },

    push: {
      async getStatus(): Promise<PushStatusResult> {
        const res = await callRpc<PushStatusResult>('push.getStatus');
        return {
          supported: Boolean(res?.supported),
          configured: Boolean(res?.configured),
          notificationEnabled: Boolean(res?.notificationEnabled),
          bundleName: res?.bundleName,
          token: typeof res?.token === 'string' && res.token.length > 0 ? res.token : null,
          tokenPreview: typeof res?.tokenPreview === 'string' ? res.tokenPreview : null,
          needsVerification: Boolean(res?.needsVerification),
          errorCode: res?.errorCode ?? null,
          message: res?.message ?? null,
          updatedAt: typeof res?.updatedAt === 'number' ? res.updatedAt : null,
        };
      },

      async requestPermission(): Promise<PushPermissionResult> {
        const res = await callRpc<PushPermissionResult>('push.requestPermission');
        return {
          granted: Boolean(res?.granted),
          notificationEnabled: Boolean(res?.notificationEnabled),
          errorCode: res?.errorCode ?? null,
          message: res?.message ?? null,
        };
      },

      async getToken(): Promise<PushTokenResult> {
        const res = await callRpc<PushTokenResult>('push.getToken');
        return {
          ok: Boolean(res?.ok),
          supported: Boolean(res?.supported),
          configured: Boolean(res?.configured),
          notificationEnabled: Boolean(res?.notificationEnabled),
          token: typeof res?.token === 'string' && res.token.length > 0 ? res.token : null,
          tokenPreview: typeof res?.tokenPreview === 'string' ? res.tokenPreview : null,
          needsVerification: Boolean(res?.needsVerification),
          errorCode: res?.errorCode ?? null,
          message: res?.message ?? null,
          updatedAt: typeof res?.updatedAt === 'number' ? res.updatedAt : null,
        };
      },
    },
  };
}

/**
 * Resolves the HarmonyOS native PlatformBridge when running inside the M3 ArkUI Web HAP shell.
 * Supports:
 * 1. Direct full PlatformBridge injection (M1-M2 test compatibility)
 * 2. Wrapper object `{ bridge: PlatformBridge }`
 * 3. Native ArkTS javaScriptProxy (`invoke` + WebMessagePort data plane)
 * Returns null when running in a standard browser environment.
 */
export function resolveHarmonyPlatformBridge(): PlatformBridge | null {
  if (typeof window === 'undefined' || !window.__AO_HARMONY_BRIDGE__) {
    return null;
  }
  const injected = window.__AO_HARMONY_BRIDGE__;
  if (isFullPlatformBridge(injected)) {
    return injected;
  }
  if ('bridge' in injected && isFullPlatformBridge(injected.bridge)) {
    return injected.bridge;
  }
  if ('invoke' in injected && typeof injected.invoke === 'function') {
    return createHarmonyPlatformBridge(injected);
  }
  return null;
}
