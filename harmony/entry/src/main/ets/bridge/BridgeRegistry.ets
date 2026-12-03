import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import {
  LocalNotificationInput,
  MediaDeviceBridge,
  PickedFilePayload,
  PickDocumentsOptions,
  PickImagesOptions,
  SaveOrShareFileInput
} from './MediaDeviceBridge';
import { NativeHttpBridge, NativeHttpRequest, NativeHttpResponse, NativeStreamRequest } from './NativeHttpBridge';
import { NativeWsBridge, NativeWsRequest, NativeWsSendPayload } from './NativeWsBridge';
import { PushBridge, PushPermissionResult, PushStatusResult, PushTokenResult } from './PushBridge';
import { ScanBridge, ScanQrResult } from './ScanBridge';
import { SecureStorageBridge } from './SecureStorageBridge';
import { BridgeSecurityError, SecurityGuard } from './SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOBridgeRegistry';

export interface SystemInsetsPayload {
  top: number;
  bottom: number;
  left: number;
  right: number;
  keyboardHeight: number;
}

export type HarmonyNetworkType = 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'none' | 'unknown';

export interface SystemNetworkPayload {
  connected: boolean;
  type: HarmonyNetworkType;
}

export interface SystemBarsStylePayload {
  theme: 'light' | 'dark';
  backgroundColor: string;
}

export interface SystemHostCallbacks {
  setSystemBars: (style: SystemBarsStylePayload) => void;
  moveToBackground: () => void;
}

interface RpcErrorBody {
  code: string;
  message: string;
  status?: number;
  blockedTarget?: string;
}

interface RpcEnvelope {
  type: 'rpc.result';
  id: string;
  ok: boolean;
  result?: Object | null;
  error?: RpcErrorBody;
}

interface OkResult {
  ok: boolean;
}

interface StorageGetResult {
  value: string | null;
}

interface StreamOpenResult {
  streamId: string;
}

interface SocketOpenResult {
  socketId: string;
}

interface VoiceStartResult {
  voiceId: string;
}

interface FilesResult {
  files: PickedFilePayload[];
}

interface ClipboardReadResult {
  text: string;
}

interface InitialSystemStateResult {
  insets: SystemInsetsPayload;
  network: SystemNetworkPayload;
  pendingDeepLink: string | null;
}

interface SystemInsetsEnvelope {
  type: 'system.insets';
  insets: SystemInsetsPayload;
}

interface SystemNetworkEnvelope {
  type: 'system.network';
  connected: boolean;
  networkType: HarmonyNetworkType;
}

interface SystemLifecycleEnvelope {
  type: 'system.lifecycle';
  state: 'foreground' | 'background';
}

interface SystemDeepLinkEnvelope {
  type: 'system.deepLink';
  url: string;
}

interface SseOpenEnvelope {
  type: 'sse.open';
  streamId: string;
  status: number;
  headers: Record<string, string>;
}

interface SseChunkEnvelope {
  type: 'sse.chunk';
  streamId: string;
  chunkBase64: string;
}

interface SseErrorEnvelope {
  type: 'sse.error';
  streamId: string;
  status?: number;
  code?: string;
  message: string;
}

interface SseCloseEnvelope {
  type: 'sse.close';
  streamId: string;
}

interface WsOpenEnvelope {
  type: 'ws.open';
  socketId: string;
}

interface WsMessageEnvelope {
  type: 'ws.message';
  socketId: string;
  kind: 'text' | 'binaryBase64';
  data: string;
}

interface WsErrorEnvelope {
  type: 'ws.error';
  socketId: string;
  message: string;
}

interface WsCloseEnvelope {
  type: 'ws.close';
  socketId: string;
  code: number;
  reason: string;
}

interface VoiceTextEnvelope {
  type: 'voice.partial' | 'voice.final';
  voiceId: string;
  text: string;
}

interface VoiceErrorEnvelope {
  type: 'voice.error';
  voiceId: string;
  code: string;
  message: string;
}

interface VoiceEndEnvelope {
  type: 'voice.end';
  voiceId: string;
}

interface KeyPayload {
  key: string;
}

interface KeyValuePayload {
  key: string;
  value: string;
}

interface RequestIdPayload {
  requestId: string;
}

interface StreamIdPayload {
  streamId: string;
}

interface SocketClosePayload {
  socketId: string;
  code?: number;
  reason?: string;
}

interface VoiceStartPayload {
  voiceId: string;
  lang?: string;
}

interface VoiceStopPayload {
  voiceId: string;
}

interface HapticsImpactPayload {
  style: string;
}

interface HapticsNotificationPayload {
  type: string;
}

interface ClipboardWritePayload {
  text: string;
}

interface ExternalUrlPayload {
  url: string;
}

interface DataPlaneFrame {
  type: string;
  socketId?: string;
  kind?: 'text' | 'binaryBase64';
  data?: string;
}

/**
 * Central native bridge coordinator shared between EntryAbility and Index Web host.
 * Dispatches control-plane RPC calls and streams SSE/WS/Voice/System events over WebMessagePort.
 */
export class BridgeRegistry {
  private static instance: BridgeRegistry | null = null;

  readonly httpBridge: NativeHttpBridge = new NativeHttpBridge();
  readonly wsBridge: NativeWsBridge = new NativeWsBridge();
  readonly secureStorage: SecureStorageBridge = new SecureStorageBridge();
  readonly scanBridge: ScanBridge = new ScanBridge();
  readonly mediaDevice: MediaDeviceBridge = new MediaDeviceBridge();
  readonly pushBridge: PushBridge = new PushBridge();

  private systemHostCallbacks: SystemHostCallbacks | null = null;
  private messageEmitter: ((envelopeJson: string) => void) | null = null;
  private webReady: boolean = false;

  private latestInsets: SystemInsetsPayload = {
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    keyboardHeight: 0
  };
  private latestNetwork: SystemNetworkPayload = {
    connected: true,
    type: 'unknown'
  };
  private pendingDeepLink: string | null = null;

  static getInstance(): BridgeRegistry {
    if (!BridgeRegistry.instance) {
      BridgeRegistry.instance = new BridgeRegistry();
    }
    return BridgeRegistry.instance;
  }

  attachContext(context: common.UIAbilityContext): void {
    this.secureStorage.setContext(context);
    this.scanBridge.setContext(context);
    this.mediaDevice.setContext(context);
    this.pushBridge.setContext(context);
  }

  /**
   * P0-12: exposes the current hardware-backed secure storage availability
   * reported by SecureStorageBridge (AssetStore / HUKS) instead of hardcoding.
   */
  hasHardwareSecureStore(): boolean {
    return this.secureStorage.isHardwareSecureStoreAvailable();
  }

  setSystemHostCallbacks(callbacks: SystemHostCallbacks | null): void {
    this.systemHostCallbacks = callbacks;
  }

  setMessageEmitter(emitter: ((envelopeJson: string) => void) | null): void {
    this.messageEmitter = emitter;
    if (!emitter) {
      this.webReady = false;
      return;
    }
    if (this.webReady) {
      this.flushReadyState();
    }
  }

  markWebReady(): void {
    this.webReady = true;
    this.flushReadyState();
  }

  private flushReadyState(): void {
    if (!this.webReady || !this.messageEmitter) {
      return;
    }
    const insetsMsg: SystemInsetsEnvelope = {
      type: 'system.insets',
      insets: this.latestInsets
    };
    this.pushEnvelope(insetsMsg);

    const networkMsg: SystemNetworkEnvelope = {
      type: 'system.network',
      connected: this.latestNetwork.connected,
      networkType: this.latestNetwork.type
    };
    this.pushEnvelope(networkMsg);

    if (this.pendingDeepLink) {
      const urlToDeliver: string = this.pendingDeepLink;
      this.pendingDeepLink = null;
      const linkMsg: SystemDeepLinkEnvelope = {
        type: 'system.deepLink',
        url: urlToDeliver
      };
      this.pushEnvelope(linkMsg);
    }
  }

  emitInsets(insets: SystemInsetsPayload): void {
    this.latestInsets = insets;
    const msg: SystemInsetsEnvelope = {
      type: 'system.insets',
      insets
    };
    this.pushEnvelope(msg);
  }

  emitNetwork(connected: boolean, networkType: HarmonyNetworkType): void {
    this.latestNetwork = { connected, type: networkType };
    const msg: SystemNetworkEnvelope = {
      type: 'system.network',
      connected,
      networkType
    };
    this.pushEnvelope(msg);
  }

  emitLifecycle(state: 'foreground' | 'background'): void {
    const msg: SystemLifecycleEnvelope = {
      type: 'system.lifecycle',
      state
    };
    this.pushEnvelope(msg);
  }

  emitDeepLink(rawUrl: string, hostId?: string): void {
    let trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (hostId !== undefined) {
      const trimmedHostId: string = hostId.trim();
      if (
        trimmedHostId.length === 0 ||
        trimmedHostId.length > 128 ||
        trimmedHostId === '.' ||
        trimmedHostId === '..' ||
        trimmedHostId.includes('/') ||
        trimmedHostId.includes('\\') ||
        /\s/.test(trimmedHostId) ||
        /[\u0000-\u001F\u007F]/.test(trimmedHostId)
      ) {
        // P1-02: explicit empty or malformed hostId must fail closed rather than falling back to active host.
        return;
      }
      const lower: string = trimmed.toLowerCase();
      const isPair: boolean =
        lower === '/pair' ||
        lower.startsWith('/pair?') ||
        lower.startsWith('/pair#') ||
        lower.startsWith('ao://pair') ||
        lower.startsWith('aomobile://pair');
      if (!isPair) {
        try {
          const encodedHostId: string = encodeURIComponent(trimmedHostId);
          const hashIdx: number = trimmed.indexOf('#');
          const beforeHash: string = hashIdx >= 0 ? trimmed.substring(0, hashIdx) : trimmed;
          const hashPart: string = hashIdx >= 0 ? trimmed.substring(hashIdx) : '';
          const sep: string = beforeHash.includes('?') ? '&' : '?';
          trimmed = `${beforeHash}${sep}hostId=${encodedHostId}${hashPart}`;
        } catch {
          return;
        }
      }
    }
    if (!this.webReady || !this.messageEmitter) {
      this.pendingDeepLink = trimmed;
      return;
    }
    const msg: SystemDeepLinkEnvelope = {
      type: 'system.deepLink',
      url: trimmed
    };
    this.pushEnvelope(msg);
  }

  handleDataPlaneMessage(rawJson: string): void {
    let frame: DataPlaneFrame;
    try {
      frame = JSON.parse(rawJson) as DataPlaneFrame;
    } catch {
      return;
    }
    if (
      frame.type === 'ws.send' &&
      frame.socketId &&
      frame.kind &&
      frame.data !== undefined
    ) {
      const sendPayload: NativeWsSendPayload = {
        socketId: frame.socketId,
        kind: frame.kind,
        data: frame.data
      };
      this.wsBridge.send(sendPayload);
    }
  }

  async handleRpc(id: string, method: string, payloadJson: string): Promise<string> {
    try {
      const result: Object | null = await this.executeRpc(method, payloadJson);
      const envelope: RpcEnvelope = {
        type: 'rpc.result',
        id,
        ok: true,
        result
      };
      return JSON.stringify(envelope);
    } catch (err) {
      const errorBody: RpcErrorBody = this.serializeError(err as Object);
      const envelope: RpcEnvelope = {
        type: 'rpc.result',
        id,
        ok: false,
        error: errorBody
      };
      return JSON.stringify(envelope);
    }
  }

  disposeTransports(): void {
    this.httpBridge.dispose();
    this.wsBridge.dispose();
    this.mediaDevice.dispose();
  }

  private async executeRpc(method: string, payloadJson: string): Promise<Object | null> {
    const raw: string = payloadJson && payloadJson.trim().length > 0 ? payloadJson : '{}';
    const okRes: OkResult = { ok: true };

    switch (method) {
      case 'secureStorage.get': {
        const p: KeyPayload = JSON.parse(raw) as KeyPayload;
        const value: string | null = await this.secureStorage.get(p.key);
        const res: StorageGetResult = { value };
        return res;
      }
      case 'secureStorage.set': {
        const p: KeyValuePayload = JSON.parse(raw) as KeyValuePayload;
        await this.secureStorage.set(p.key, p.value);
        return okRes;
      }
      case 'secureStorage.remove': {
        const p: KeyPayload = JSON.parse(raw) as KeyPayload;
        await this.secureStorage.remove(p.key);
        return okRes;
      }
      case 'transport.request': {
        const req: NativeHttpRequest = JSON.parse(raw) as NativeHttpRequest;
        SecurityGuard.assertSafeTargetUrl(req.url, false);
        const res: NativeHttpResponse = await this.httpBridge.request(req);
        return res;
      }
      case 'transport.cancelRequest': {
        const p: RequestIdPayload = JSON.parse(raw) as RequestIdPayload;
        this.httpBridge.cancelRequest(p.requestId);
        return okRes;
      }
      case 'transport.openEventStream': {
        const req: NativeStreamRequest = JSON.parse(raw) as NativeStreamRequest;
        SecurityGuard.assertSafeTargetUrl(req.url, false);
        await this.httpBridge.openEventStream(req, {
          onOpen: (streamId: string, status: number, headers: Record<string, string>) => {
            const msg: SseOpenEnvelope = { type: 'sse.open', streamId, status, headers };
            this.pushEnvelope(msg);
          },
          onChunkBase64: (streamId: string, chunkBase64: string) => {
            const msg: SseChunkEnvelope = { type: 'sse.chunk', streamId, chunkBase64 };
            this.pushEnvelope(msg);
          },
          onError: (streamId: string, status: number | undefined, code: string | undefined, message: string) => {
            const msg: SseErrorEnvelope = { type: 'sse.error', streamId, status, code, message };
            this.pushEnvelope(msg);
          },
          onClose: (streamId: string) => {
            const msg: SseCloseEnvelope = { type: 'sse.close', streamId };
            this.pushEnvelope(msg);
          }
        });
        const openRes: StreamOpenResult = { streamId: req.streamId };
        return openRes;
      }
      case 'transport.closeEventStream': {
        const p: StreamIdPayload = JSON.parse(raw) as StreamIdPayload;
        this.httpBridge.closeEventStream(p.streamId);
        return okRes;
      }
      case 'transport.openWebSocket': {
        const req: NativeWsRequest = JSON.parse(raw) as NativeWsRequest;
        SecurityGuard.assertSafeTargetUrl(req.url, true);
        await this.wsBridge.openWebSocket(req, {
          onOpen: (socketId: string) => {
            const msg: WsOpenEnvelope = { type: 'ws.open', socketId };
            this.pushEnvelope(msg);
          },
          onMessageText: (socketId: string, text: string) => {
            const msg: WsMessageEnvelope = { type: 'ws.message', socketId, kind: 'text', data: text };
            this.pushEnvelope(msg);
          },
          onMessageBinaryBase64: (socketId: string, base64: string) => {
            const msg: WsMessageEnvelope = { type: 'ws.message', socketId, kind: 'binaryBase64', data: base64 };
            this.pushEnvelope(msg);
          },
          onError: (socketId: string, message: string) => {
            const msg: WsErrorEnvelope = { type: 'ws.error', socketId, message };
            this.pushEnvelope(msg);
          },
          onClose: (socketId: string, code: number, reason: string) => {
            const msg: WsCloseEnvelope = { type: 'ws.close', socketId, code, reason };
            this.pushEnvelope(msg);
          }
        });
        const wsOpenRes: SocketOpenResult = { socketId: req.socketId };
        return wsOpenRes;
      }
      case 'transport.sendWebSocket': {
        const p: NativeWsSendPayload = JSON.parse(raw) as NativeWsSendPayload;
        await this.wsBridge.send(p);
        return okRes;
      }
      case 'transport.closeWebSocket': {
        const p: SocketClosePayload = JSON.parse(raw) as SocketClosePayload;
        this.wsBridge.closeWebSocket(p.socketId, p.code ?? 1000, p.reason ?? 'client_close');
        return okRes;
      }
      case 'scanner.scanQR': {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'scanner.scanQR RPC received');
        const scanResult: ScanQrResult = await this.scanBridge.scanQR();
        hilog.info(
          LOG_DOMAIN,
          LOG_TAG,
          'scanner.scanQR RPC completed (ok=%{public}s, reason=%{public}s)',
          String(scanResult.ok),
          scanResult.reason ? scanResult.reason : 'none'
        );
        return scanResult;
      }
      case 'picker.pickImages': {
        const opts: PickImagesOptions = JSON.parse(raw) as PickImagesOptions;
        const files: PickedFilePayload[] = await this.mediaDevice.pickImages(opts);
        const res: FilesResult = { files };
        return res;
      }
      case 'picker.pickDocuments': {
        const opts: PickDocumentsOptions = JSON.parse(raw) as PickDocumentsOptions;
        const files: PickedFilePayload[] = await this.mediaDevice.pickDocuments(opts);
        const res: FilesResult = { files };
        return res;
      }
      case 'picker.saveOrShareFile': {
        const input: SaveOrShareFileInput = JSON.parse(raw) as SaveOrShareFileInput;
        await this.mediaDevice.saveOrShareFile(input);
        return okRes;
      }
      case 'haptics.impact': {
        const p: HapticsImpactPayload = JSON.parse(raw) as HapticsImpactPayload;
        this.mediaDevice.hapticsImpact(p.style);
        return okRes;
      }
      case 'haptics.notification': {
        const p: HapticsNotificationPayload = JSON.parse(raw) as HapticsNotificationPayload;
        this.mediaDevice.hapticsNotification(p.type);
        return okRes;
      }
      case 'voice.start': {
        const p: VoiceStartPayload = JSON.parse(raw) as VoiceStartPayload;
        await this.mediaDevice.startVoice(p.voiceId, p.lang, {
          onPartial: (voiceId: string, text: string) => {
            const msg: VoiceTextEnvelope = { type: 'voice.partial', voiceId, text };
            this.pushEnvelope(msg);
          },
          onFinal: (voiceId: string, text: string) => {
            const msg: VoiceTextEnvelope = { type: 'voice.final', voiceId, text };
            this.pushEnvelope(msg);
          },
          onError: (voiceId: string, code: string, message: string) => {
            const msg: VoiceErrorEnvelope = { type: 'voice.error', voiceId, code, message };
            this.pushEnvelope(msg);
          },
          onEnd: (voiceId: string) => {
            const msg: VoiceEndEnvelope = { type: 'voice.end', voiceId };
            this.pushEnvelope(msg);
          }
        });
        const startRes: VoiceStartResult = { voiceId: p.voiceId };
        return startRes;
      }
      case 'voice.stop': {
        const p: VoiceStopPayload = JSON.parse(raw) as VoiceStopPayload;
        this.mediaDevice.stopVoice(p.voiceId);
        return okRes;
      }
      case 'clipboard.readText': {
        const text: string = await this.mediaDevice.readClipboard();
        const res: ClipboardReadResult = { text };
        return res;
      }
      case 'clipboard.writeText': {
        const p: ClipboardWritePayload = JSON.parse(raw) as ClipboardWritePayload;
        await this.mediaDevice.writeClipboard(p.text);
        return okRes;
      }
      case 'system.openExternalUrl': {
        const p: ExternalUrlPayload = JSON.parse(raw) as ExternalUrlPayload;
        await this.mediaDevice.openExternalUrl(p.url);
        return okRes;
      }
      case 'system.setSystemBars': {
        const style: SystemBarsStylePayload = JSON.parse(raw) as SystemBarsStylePayload;
        this.systemHostCallbacks?.setSystemBars(style);
        return okRes;
      }
      case 'system.showLocalNotification': {
        const input: LocalNotificationInput = JSON.parse(raw) as LocalNotificationInput;
        await this.mediaDevice.showLocalNotification(input);
        return okRes;
      }
      case 'system.getInitialState': {
        const pending: string | null = this.pendingDeepLink;
        this.pendingDeepLink = null;
        const state: InitialSystemStateResult = {
          insets: this.latestInsets,
          network: this.latestNetwork,
          pendingDeepLink: pending
        };
        return state;
      }
      case 'system.moveToBackground': {
        this.systemHostCallbacks?.moveToBackground();
        return okRes;
      }
      case 'push.getStatus': {
        const status: PushStatusResult = await this.pushBridge.getStatus();
        return status;
      }
      case 'push.requestPermission': {
        const perm: PushPermissionResult = await this.pushBridge.requestPermission();
        return perm;
      }
      case 'push.getToken': {
        const tokenRes: PushTokenResult = await this.pushBridge.getToken();
        return tokenRes;
      }
      default:
        throw new Error(`Unknown bridge method: ${method}`);
    }
  }

  private pushEnvelope(payload: Object): void {
    if (!this.messageEmitter) {
      return;
    }
    try {
      this.messageEmitter(JSON.stringify(payload));
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Failed to push bridge envelope: %{public}s', String(err));
    }
  }

  private serializeError(err: Object): RpcErrorBody {
    if (err instanceof BridgeSecurityError) {
      const secErr: RpcErrorBody = {
        code: err.code,
        message: err.message,
        status: err.status,
        blockedTarget: err.blockedTarget
      };
      return secErr;
    }
    if (err instanceof Error) {
      const genericErr: RpcErrorBody = {
        code: 'NATIVE_BRIDGE_ERROR',
        message: err.message
      };
      return genericErr;
    }
    const fallbackErr: RpcErrorBody = {
      code: 'NATIVE_BRIDGE_ERROR',
      message: String(err)
    };
    return fallbackErr;
  }
}
