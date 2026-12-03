/**
 * PlatformBridge abstract interface (aligned with docs/06-前端与桥接架构设计.md).
 * Business code in web/src/api, web/src/stores, and web/src/features depends ONLY on this contract,
 * enabling zero-rewrite reuse between M1-M2 Web mode and M3 HarmonyOS NEXT ArkUI Web HAP shell.
 */

export type HarmonyNetworkType = 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'none' | 'unknown';

export interface PushStatusResult {
  supported: boolean;
  configured: boolean;
  notificationEnabled: boolean;
  bundleName?: string;
  token: string | null;
  tokenPreview: string | null;
  /** P2-05: true when a prior token refresh failed transiently and needs re-verification before reuse/copy. */
  needsVerification?: boolean;
  errorCode?: string | null;
  message?: string | null;
  updatedAt?: number | null;
}

export interface PushPermissionResult {
  granted: boolean;
  notificationEnabled: boolean;
  errorCode?: string | null;
  message?: string | null;
}

export interface PushTokenResult {
  ok: boolean;
  supported: boolean;
  configured: boolean;
  notificationEnabled: boolean;
  token: string | null;
  tokenPreview: string | null;
  /** P2-05: true when a prior token refresh failed transiently and needs re-verification before reuse/copy. */
  needsVerification?: boolean;
  errorCode?: string | null;
  message?: string | null;
  updatedAt?: number | null;
}

export interface PlatformPushBridge {
  getStatus(): Promise<PushStatusResult>;
  requestPermission(): Promise<PushPermissionResult>;
  getToken(): Promise<PushTokenResult>;
}

export type ScanQrFailureReason =
  | 'cancelled'
  | 'permission_denied'
  | 'unsupported'
  | 'error';

export type ScanQrResult =
  | { ok: true; raw: string }
  | { ok: false; reason: ScanQrFailureReason; message?: string };

export interface PlatformBridge {
  readonly platform: 'web' | 'harmony';
  readonly capabilities: {
    nativeTransport: boolean;
    qrScanner: boolean;
    speechRecognition: boolean;
    haptics: boolean;
    hardwareSecureStore: boolean;
    localNotifications: boolean;
  };

  /** 1. Secure storage for device tokens (aod_*) and fallback credentials */
  secureStorage: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };

  /** 2. Unified network transport covering HTTP, SSE streams, and WebSocket */
  transport: {
    request(req: BridgeHttpRequest): Promise<BridgeHttpResponse>;
    openEventStream(
      req: BridgeStreamRequest,
      handlers: BridgeStreamHandlers,
    ): Promise<BridgeHandle>;
    openWebSocket(
      req: BridgeWsRequest,
      handlers: BridgeWsHandlers,
    ): Promise<BridgeWsHandle>;
  };

  /** 3. QR code scanner for pairing */
  scanner: {
    scanQR(): Promise<ScanQrResult>;
  };

  /** 4. Image and document pickers + file save/share */
  picker: {
    pickImages(options?: { maxCount?: number; maxDimension?: number }): Promise<PickedFile[]>;
    pickDocuments(options?: { maxCount?: number; accept?: string[] }): Promise<PickedFile[]>;
    saveOrShareFile(input: {
      filename: string;
      mimeType: string;
      dataBase64: string;
    }): Promise<void>;
  };

  /** 5. Haptic feedback */
  haptics: {
    impact(style: 'light' | 'medium' | 'heavy'): void;
    notification(type: 'success' | 'warning' | 'error'): void;
  };

  /** 6. Streaming voice transcription */
  voice: {
    start(
      options: { lang?: string },
      handlers: {
        onPartial: (text: string) => void;
        onFinal: (text: string) => void;
        onError: (code: string, message: string) => void;
        onEnd: () => void;
      },
    ): Promise<BridgeHandle>;
  };

  /** 7. Clipboard and external links */
  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
  };
  openExternalUrl(url: string): Promise<void>;

  /** 8. System UI, back gesture, keyboard/safe-area insets, network and lifecycle */
  system: {
    onBackPress(handler: () => boolean): () => void;
    onInsetsChange(handler: (insets: SystemInsets) => void): () => void;
    setSystemBars(style: { theme: 'light' | 'dark'; backgroundColor: string }): void;
    onNetworkChange(
      handler: (state: {
        connected: boolean;
        type: HarmonyNetworkType;
      }) => void,
    ): () => void;
    onAppLifecycle(handler: (state: 'foreground' | 'background') => void): () => void;
    onDeepLink(handler: (url: string) => void): () => void;
    showLocalNotification?(input: {
      id: string;
      title: string;
      body: string;
      route?: string;
      hostId?: string;
    }): Promise<void>;
  };

  /** 9. Huawei Push Kit diagnostics, notification permission, and Push Token retrieval */
  push?: PlatformPushBridge;
}

export interface BridgeHttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  responseType?: 'text' | 'base64';
  timeoutMs?: number;
  requestId?: string;
}

export interface BridgeHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBase64?: string;
}

export interface BridgeStreamRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface BridgeStreamHandlers {
  onOpen?: (info: { status: number; headers: Record<string, string> }) => void;
  onChunk: (utf8Text: string) => void;
  onError: (err: { status?: number; code?: string; message: string }) => void;
  onClose: () => void;
}

export interface BridgeWsRequest {
  url: string;
  headers?: Record<string, string>;
  binaryType?: 'arraybuffer';
}

export interface BridgeWsHandlers {
  onOpen: () => void;
  onMessageText?: (text: string) => void;
  onMessageBinaryBase64?: (b64: string) => void;
  onError: (message: string) => void;
  onClose: (code: number, reason: string) => void;
}

export interface BridgeHandle {
  close(): void;
}

export interface BridgeWsHandle extends BridgeHandle {
  sendText(text: string): void;
  sendBinaryBase64?(b64: string): void;
}

export interface PickedFile {
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  /** Set by native pickers when some selected items could not be read. */
  warning?: string;
}

export interface SystemInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
  keyboardHeight: number;
}
