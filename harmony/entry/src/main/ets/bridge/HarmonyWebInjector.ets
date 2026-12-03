import { webview } from '@kit.ArkWeb';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BridgeRegistry } from './BridgeRegistry';
import { SecurityGuard, TRUSTED_APP_WEB_ORIGIN, TRUSTED_RAWFILE_WEB_PREFIX } from './SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOWebInjector';
/**
 * P1-05: envelopes above this size (e.g. a picked document batch) must not be
 * compiled into a synchronous runJavaScript string. The verified WebMessagePort
 * data plane carries them instead; the JS hook remains the small-RPC path.
 */
const LARGE_ENVELOPE_PORT_THRESHOLD: number = 64 * 1024;
/**
 * P1-05: chunk size for large WebMessagePort envelopes (256 KiB UTF-16 chars)
 * so multi-megabyte attachments never hit single-message IPC limits or
 * synchronous runJavaScript compilation.
 */
const PORT_ENVELOPE_CHUNK_CHARS: number = 256 * 1024;

export const HARMONY_BRIDGE_NAME: string = '__AO_HARMONY_BRIDGE__';
export const HARMONY_BRIDGE_VERSION: number = 1;
export const HARMONY_PORT_INIT_MESSAGE: string = '__AO_HARMONY_PORT_INIT__';
export const HARMONY_ON_MESSAGE_HOOK: string = '__AO_HARMONY_BRIDGE_ON_MESSAGE__';
export const HARMONY_DISPATCH_BACK_HOOK: string = '__AO_HARMONY_BRIDGE_DISPATCH_BACK__';

export interface HarmonyBridgeCapabilities {
  nativeTransport: boolean;
  qrScanner: boolean;
  speechRecognition: boolean;
  haptics: boolean;
  hardwareSecureStore: boolean;
  localNotifications: boolean;
}

interface InjectorErrorPayload {
  code: string;
  message: string;
  status?: number;
}

interface InjectorRpcErrorEnvelope {
  type: 'rpc.result';
  id: string;
  ok: boolean;
  error: InjectorErrorPayload;
}

interface BackPressEnvelope {
  type: 'system.backPress';
}

interface PortAckFrame {
  type: string;
  token?: string;
  generation?: number;
}

interface RpcChunkEnvelope {
  type: 'rpc.chunk';
  transferId: string;
  rpcId?: string;
  index: number;
  total: number;
  data: string;
}

interface RpcChunkAbortEnvelope {
  type: 'rpc.chunk.abort';
  transferId: string;
  rpcId?: string;
}

/**
 * Object exposed into ArkUI Web as window.__AO_HARMONY_BRIDGE__ via javaScriptProxy.
 * Exposes version/capabilities getters and the control-plane invoke(id, method, payloadJson) RPC entrypoint.
 */
class HarmonyJsProxyObject {
  readonly version: number = HARMONY_BRIDGE_VERSION;
  readonly platform: string = 'harmony';

  private readonly injector: HarmonyWebInjector;

  constructor(injector: HarmonyWebInjector) {
    this.injector = injector;
  }

  getVersion(): number {
    return this.injector.isTrustedProxyCaller() ? HARMONY_BRIDGE_VERSION : 0;
  }

  getPlatform(): string {
    return this.injector.isTrustedProxyCaller() ? 'harmony' : '';
  }

  getCapabilitiesJson(): string {
    if (!this.injector.isTrustedProxyCaller()) {
      return '{}';
    }
    return JSON.stringify(this.injector.getCapabilities());
  }

  invoke(id: string, method: string, payloadJson: string): void {
    this.injector.handleJsInvoke(id, method, payloadJson);
  }

  setBackHandlerActive(active: boolean): void {
    this.injector.setBackHandlerActive(active);
  }

  notifyWebReady(): void {
    this.injector.handleWebReady();
  }
}

/**
 * Manages the dual-plane HarmonyOS ArkUI Web <-> ArkTS communication channel:
 * - Control plane: javaScriptProxy exposing window.__AO_HARMONY_BRIDGE__
 * - Data plane: WebMessagePort for high-throughput SSE chunks, /mux WebSocket frames, voice, and system events
 * - Security boundary: strictly restricted to resource://rawfile/web/ URLs
 */
export class HarmonyWebInjector {
  private readonly controller: webview.WebviewController;
  private readonly registry: BridgeRegistry;
  private readonly proxyObj: HarmonyJsProxyObject;

  private currentUrl: string = `${TRUSTED_RAWFILE_WEB_PREFIX}index.html`;
  private nativePort: webview.WebMessagePort | null = null;
  private webPort: webview.WebMessagePort | null = null;
  private backHandlerActive: boolean = false;
  private webReady: boolean = false;
  private portReady: boolean = false;
  private portToken: string = '';
  private portGeneration: number = 0;
  private navigationGeneration: number = 0;
  private chunkTransferSeq: number = 0;
  private retryTimer: number = -1;
  private proxyRegistered: boolean = false;
  private disposed: boolean = false;

  constructor(controller: webview.WebviewController, registry: BridgeRegistry) {
    this.controller = controller;
    this.registry = registry;
    this.proxyObj = new HarmonyJsProxyObject(this);
  }

  /**
   * P0-12: computes capabilities dynamically so `hardwareSecureStore` reflects
   * real AssetStore/HUKS availability instead of a hardcoded constant.
   */
  getCapabilities(): HarmonyBridgeCapabilities {
    return {
      nativeTransport: true,
      qrScanner: true,
      speechRecognition: true,
      haptics: true,
      hardwareSecureStore: this.registry.hasHardwareSecureStore(),
      localNotifications: true
    };
  }

  getJavaScriptProxy(): JavaScriptProxy {
    this.proxyRegistered = true;
    return {
      object: this.proxyObj,
      name: HARMONY_BRIDGE_NAME,
      methodList: [
        'getVersion',
        'getPlatform',
        'getCapabilitiesJson',
        'invoke',
        'setBackHandlerActive',
        'notifyWebReady'
      ],
      controller: this.controller
    };
  }

  onPageBegin(url: string): void {
    this.currentUrl = url;
    this.backHandlerActive = false;
    this.webReady = false;
    this.portReady = false;
    this.portToken = '';
    this.navigationGeneration += 1;
    this.clearRetryTimer();
    // P1-02: every navigation invalidates the previous document's port, RPC
    // deliveries and retry timer. Keeping the old port alive here would let a
    // late native reply reach the next page (whose JS request ids restart at 0).
    this.detachPorts();
    this.registry.setMessageEmitter(null);
    if (!SecurityGuard.isTrustedLocalWebUrl(url)) {
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Untrusted URL entered WebView; detaching bridge: %{public}s',
        SecurityGuard.redactUrlForLog(url)
      );
    }
  }

  onPageEnd(url: string): void {
    this.currentUrl = url;
    if (!SecurityGuard.isTrustedLocalWebUrl(url)) {
      this.detachPorts();
      this.registry.setMessageEmitter(null);
      return;
    }

    const generation: number = this.navigationGeneration;
    this.registry.setMessageEmitter((envelopeJson: string) => {
      if (this.disposed || generation !== this.navigationGeneration) {
        return;
      }
      this.deliverToWeb(envelopeJson, generation);
    });
    this.setupWebMessagePorts();
  }

  /**
   * The javaScriptProxy object is injected into every frame of the WebView.
   * `getLastJavascriptProxyCallingFrameUrl()` (API 12+) reports the actual
   * caller frame, so a sandboxed artifact iframe (`about:srcdoc`) can never use
   * the privileged native methods even though the object name is visible.
   */
  isTrustedProxyCaller(): boolean {
    if (this.disposed || !SecurityGuard.isTrustedLocalWebUrl(this.currentUrl)) {
      return false;
    }
    let callingFrameUrl: string = '';
    try {
      callingFrameUrl = this.controller.getLastJavascriptProxyCallingFrameUrl();
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Unable to resolve JavaScriptProxy caller frame: %{public}s',
        bizErr?.message || String(err)
      );
      return false;
    }
    if (callingFrameUrl.length === 0) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'JavaScriptProxy caller frame URL is empty; denying call');
      return false;
    }
    return SecurityGuard.isTrustedLocalWebUrl(callingFrameUrl);
  }

  handleJsInvoke(id: string, method: string, payloadJson: string): void {
    if (method === 'scanner.scanQR') {
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Received scanner.scanQR invoke (id=%{public}s)', id);
    }
    // P1-02: bind this RPC to the document generation that issued it. A reply
    // that resolves after a navigation must never be delivered to the next
    // document, even when the JS-side request id happens to match.
    const generation: number = this.navigationGeneration;
    const deliverForGeneration = (envelopeJson: string): void => {
      if (this.disposed || generation !== this.navigationGeneration) {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Dropped RPC reply from an expired page generation');
        return;
      }
      this.deliverToWeb(envelopeJson, generation);
    };

    if (!this.isTrustedProxyCaller()) {
      // REG-P2-01: log and drop untrusted caller frames immediately without
      // running JavaScript against the trusted main document.
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Rejected UNTRUSTED_WEB_FRAME javaScriptProxy invoke (method=%{public}s)',
        method
      );
      return;
    }

    this.registry.handleRpc(id, method, payloadJson).then((responseJson: string) => {
      deliverForGeneration(responseJson);
    }).catch((err: BusinessError) => {
      const fallback: InjectorRpcErrorEnvelope = {
        type: 'rpc.result',
        id,
        ok: false,
        error: {
          code: 'NATIVE_BRIDGE_ERROR',
          message: err?.message || String(err)
        }
      };
      deliverForGeneration(JSON.stringify(fallback));
    });
  }

  setBackHandlerActive(active: boolean): void {
    if (!this.isTrustedProxyCaller()) {
      return;
    }
    this.backHandlerActive = Boolean(active);
  }

  canWebHandleBack(): boolean {
    return (
      !this.disposed &&
      this.backHandlerActive &&
      SecurityGuard.isTrustedLocalWebUrl(this.currentUrl)
    );
  }

  dispatchBackPress(): void {
    if (this.disposed || !SecurityGuard.isTrustedLocalWebUrl(this.currentUrl)) {
      return;
    }
    if (this.nativePort) {
      const msg: BackPressEnvelope = { type: 'system.backPress' };
      this.deliverToWeb(JSON.stringify(msg));
      return;
    }
    try {
      this.controller.runJavaScript(
        `window.${HARMONY_DISPATCH_BACK_HOOK} && window.${HARMONY_DISPATCH_BACK_HOOK}();`
      ).catch(() => {
        // ignore
      });
    } catch {
      // ignore
    }
  }

  handleWebReady(): void {
    if (this.disposed || !this.isTrustedProxyCaller()) {
      return;
    }
    this.webReady = true;
    const generation: number = this.navigationGeneration;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Web bridge hook is ready');
    // Ensure messageEmitter is attached even if React calls notifyWebReady() before onPageEnd,
    // so cold-start buffered push/deep-link Wants are never dropped during startup.
    this.registry.setMessageEmitter((envelopeJson: string) => {
      if (this.disposed || generation !== this.navigationGeneration) {
        return;
      }
      this.deliverToWeb(envelopeJson, generation);
    });
    if (!this.portReady) {
      // The first init message is posted from onPageEnd, which can race the
      // page registering its window 'message' listener. The web hook is ready
      // now, so re-create the port to guarantee the data-plane handshake.
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Web hook ready before port ack; re-creating WebMessagePorts');
      this.setupWebMessagePorts();
      this.clearRetryTimer();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = -1;
        if (
          !this.disposed &&
          this.navigationGeneration === generation &&
          this.webReady &&
          !this.portReady
        ) {
          hilog.info(LOG_DOMAIN, LOG_TAG, 'Retrying WebMessagePort init after 300ms');
          this.setupWebMessagePorts();
        }
      }, 300);
    }
    this.registry.markWebReady();
  }

  dispose(): void {
    this.disposed = true;
    // Invalidate any in-flight RPC continuation before tearing the channel down.
    this.navigationGeneration += 1;
    this.webReady = false;
    this.clearRetryTimer();
    this.detachPorts();
    this.registry.setMessageEmitter(null);
    this.unregisterProxy();
    this.registry.disposeTransports();
  }

  /**
   * P1-25: remove the javaScriptProxy registration by name while the controller
   * is still attached. ArkWeb otherwise keeps the proxy object (and through it
   * this injector/registry graph) alive for the lifetime of the Web component.
   * Idempotent: a second call after a successful unregister is harmless.
   */
  unregisterProxy(): void {
    if (!this.proxyRegistered) {
      return;
    }
    this.proxyRegistered = false;
    try {
      this.controller.deleteJavaScriptRegister(HARMONY_BRIDGE_NAME);
      hilog.info(LOG_DOMAIN, LOG_TAG, 'JavaScriptProxy registration removed');
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'deleteJavaScriptRegister failed (already detached?): %{public}s',
        bizErr?.message || String(err)
      );
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer >= 0) {
      clearTimeout(this.retryTimer);
      this.retryTimer = -1;
    }
  }

  private setupWebMessagePorts(): void {
    if (this.disposed) {
      return;
    }
    this.detachPorts();
    this.portReady = false;
    try {
      const ports: Array<webview.WebMessagePort> = this.controller.createWebMessagePorts(false);
      if (!ports || ports.length < 2) {
        return;
      }
      this.nativePort = ports[0];
      this.webPort = ports[1];

      // A fresh, unguessable token per port pair. The Web side echoes it in the
      // one-time `port.ack`; a stale or forged ack cannot mark the data plane
      // ready, so terminal frames cannot be routed into an attacker's port.
      const token: string = util.generateRandomUUID(true);
      this.portGeneration += 1;
      const generation: number = this.portGeneration;
      const navGeneration: number = this.navigationGeneration;
      this.portToken = token;

      this.nativePort.onMessageEvent((message: webview.WebMessage) => {
        if (this.disposed || navGeneration !== this.navigationGeneration) {
          return;
        }
        if (typeof message !== 'string') {
          return;
        }
        let frame: PortAckFrame | null = null;
        try {
          frame = JSON.parse(message) as PortAckFrame;
        } catch {
          return;
        }
        if (frame && frame.type === 'port.ack') {
          if (frame.token === token && frame.generation === generation) {
            this.portReady = true;
            hilog.info(LOG_DOMAIN, LOG_TAG, 'WebMessagePort handshake complete');
            this.registry.markWebReady();
          } else {
            hilog.warn(LOG_DOMAIN, LOG_TAG, 'Ignored port.ack with mismatched token/generation');
          }
          return;
        }
        // No data-plane frame is accepted before the tokenized handshake.
        if (!this.portReady || this.portToken !== token) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'Dropped data-plane frame before verified port handshake');
          return;
        }
        this.registry.handleDataPlaneMessage(message);
      });

      // Bind the init message to the app origin instead of '*'.
      this.controller.postMessage(
        JSON.stringify({
          type: HARMONY_PORT_INIT_MESSAGE,
          token,
          generation
        }),
        [this.webPort],
        TRUSTED_APP_WEB_ORIGIN
      );
      hilog.info(LOG_DOMAIN, LOG_TAG, 'WebMessagePort init message posted');
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'createWebMessagePorts failed: %{public}s', bizErr?.message || String(err));
      this.detachPorts();
    }
  }

  private deliverToWeb(envelopeJson: string, generation: number = this.navigationGeneration): void {
    if (
      this.disposed ||
      generation !== this.navigationGeneration ||
      !SecurityGuard.isTrustedLocalWebUrl(this.currentUrl)
    ) {
      return;
    }

    // Control-plane RPC results must survive the ScanKit UIExtension (or any
    // other) background/foreground transition: the WebMessagePort can be
    // paused while the system UI is in front, so prefer the page JS hook,
    // which is delivered by the WebView once the page is running again.
    // P1-05: but never push a multi-megabyte picked-file envelope through
    // runJavaScript; a verified port carries large payloads instead.
    const isRpcResult: boolean = envelopeJson.startsWith('{"type":"rpc.result"');
    const isLargeEnvelope: boolean = envelopeJson.length >= LARGE_ENVELOPE_PORT_THRESHOLD;
    if (isRpcResult && this.webReady && !isLargeEnvelope) {
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Delivering RPC result through JS hook');
      this.deliverViaJs(envelopeJson, generation);
      return;
    }

    if (isLargeEnvelope) {
      if (this.deliverChunkedViaPort(envelopeJson)) {
        return;
      }
      // Never synchronously compile a multi-megabyte script string. Fail the
      // call with a retryable channel error so the Web picker does not hang
      // until its five-minute timeout.
      this.deliverLargePayloadChannelError(envelopeJson, generation);
      return;
    }

    if (this.deliverViaPort(envelopeJson)) {
      return;
    }

    if (this.webReady) {
      this.deliverViaJs(envelopeJson, generation);
      return;
    }

    hilog.warn(LOG_DOMAIN, LOG_TAG, 'No live bridge delivery channel for envelope');
  }

  private extractRpcEnvelopeId(envelopeJson: string): string {
    if (!envelopeJson.startsWith('{"type":"rpc.result"')) {
      return '';
    }
    const marker: string = '"id":"';
    const markerIdx: number = envelopeJson.indexOf(marker);
    if (markerIdx < 0 || markerIdx > 256) {
      return '';
    }
    const valueStart: number = markerIdx + marker.length;
    const valueEnd: number = envelopeJson.indexOf('"', valueStart);
    if (valueEnd <= valueStart) {
      return '';
    }
    return envelopeJson.substring(valueStart, valueEnd);
  }

  private deliverLargePayloadChannelError(envelopeJson: string, generation: number): void {
    const id: string = this.extractRpcEnvelopeId(envelopeJson);
    if (id.length === 0) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Large envelope dropped: data port not ready');
      return;
    }
    const fallback: InjectorRpcErrorEnvelope = {
      type: 'rpc.result',
      id,
      ok: false,
      error: {
        code: 'BRIDGE_CHANNEL_NOT_READY',
        message: '大附件需要 WebMessagePort 数据通道，当前握手未完成，请稍后重试。'
      }
    };
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'Large envelope replaced with channel-not-ready error');
    this.deliverViaJs(JSON.stringify(fallback), generation);
  }

  private deliverChunkedViaPort(envelopeJson: string): boolean {
    if (!this.nativePort || !this.portReady) {
      return false;
    }
    if (envelopeJson.length <= PORT_ENVELOPE_CHUNK_CHARS) {
      return this.deliverViaPort(envelopeJson);
    }
    this.chunkTransferSeq += 1;
    const transferId: string = `t_${this.navigationGeneration}_${this.chunkTransferSeq}`;
    const rpcIdStr: string = this.extractRpcEnvelopeId(envelopeJson);
    const rpcId: string | undefined = rpcIdStr.length > 0 ? rpcIdStr : undefined;
    const total: number = Math.ceil(envelopeJson.length / PORT_ENVELOPE_CHUNK_CHARS);
    for (let index = 0; index < total; index++) {
      const start: number = index * PORT_ENVELOPE_CHUNK_CHARS;
      const chunk: RpcChunkEnvelope = {
        type: 'rpc.chunk',
        transferId,
        rpcId,
        index,
        total,
        data: envelopeJson.substring(start, start + PORT_ENVELOPE_CHUNK_CHARS)
      };
      if (!this.deliverViaPort(JSON.stringify(chunk))) {
        if (index > 0) {
          const abortMsg: RpcChunkAbortEnvelope = {
            type: 'rpc.chunk.abort',
            transferId,
            rpcId
          };
          this.deliverViaPort(JSON.stringify(abortMsg));
        }
        return false;
      }
    }
    return true;
  }

  private deliverViaPort(envelopeJson: string): boolean {
    if (!this.nativePort || !this.portReady) {
      return false;
    }
    try {
      this.nativePort.postMessageEvent(envelopeJson);
      return true;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'WebMessagePort post failed: %{public}s', bizErr?.message || String(err));
      return false;
    }
  }

  private deliverViaJs(envelopeJson: string, generation: number = this.navigationGeneration): void {
    if (this.disposed || generation !== this.navigationGeneration) {
      return;
    }
    try {
      const escaped: string = JSON.stringify(envelopeJson);
      this.controller.runJavaScript(
        `window.${HARMONY_ON_MESSAGE_HOOK} && window.${HARMONY_ON_MESSAGE_HOOK}(${escaped});`
      ).catch((err: BusinessError) => {
        // REG-P2-01: verify navigationGeneration before falling back to the
        // data port so a late runJavaScript rejection after navigation never
        // delivers an old page's envelope into the new page's port.
        if (
          !this.disposed &&
          generation === this.navigationGeneration &&
          this.deliverViaPort(envelopeJson)
        ) {
          hilog.info(LOG_DOMAIN, LOG_TAG, 'JS bridge delivery failed; envelope re-sent over WebMessagePort');
          return;
        }
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'JS bridge delivery failed: %{public}s', err?.message || String(err));
      });
    } catch (err) {
      if (
        !this.disposed &&
        generation === this.navigationGeneration &&
        this.deliverViaPort(envelopeJson)
      ) {
        return;
      }
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'JS bridge delivery unavailable: %{public}s', String(err));
    }
  }

  private detachPorts(): void {
    this.portReady = false;
    this.portToken = '';
    this.clearRetryTimer();
    if (this.nativePort) {
      try {
        this.nativePort.close();
      } catch {
        // ignore
      }
      this.nativePort = null;
    }
    this.webPort = null;
  }
}
