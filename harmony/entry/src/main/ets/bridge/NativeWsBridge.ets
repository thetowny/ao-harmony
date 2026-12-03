import { webSocket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SafeTargetUrlInfo, SecurityGuard } from './SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AONativeWs';

export interface NativeWsRequest {
  socketId: string;
  url: string;
  headers?: Record<string, string>;
  binaryType?: string;
}

export interface NativeWsSendPayload {
  socketId: string;
  kind: 'text' | 'binaryBase64';
  data: string;
}

export interface NativeWsCallbacks {
  onOpen: (socketId: string) => void;
  onMessageText: (socketId: string, text: string) => void;
  onMessageBinaryBase64: (socketId: string, base64: string) => void;
  onError: (socketId: string, message: string) => void;
  onClose: (socketId: string, code: number, reason: string) => void;
}

interface ActiveWsRecord {
  socket: webSocket.WebSocket;
  closed: boolean;
}

export class NativeWsBridge {
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private readonly sockets: Map<string, ActiveWsRecord> = new Map<string, ActiveWsRecord>();

  async openWebSocket(req: NativeWsRequest, callbacks: NativeWsCallbacks): Promise<void> {
    const safeTarget: SafeTargetUrlInfo = SecurityGuard.assertSafeTargetUrl(req.url, true);
    const sanitizedHeaders: Record<string, string> = SecurityGuard.sanitizeHeaders(
      req.headers,
      safeTarget,
      false,
      true
    );

    this.closeWebSocket(req.socketId, 1000, 'replaced');

    const socket: webSocket.WebSocket = webSocket.createWebSocket();
    const record: ActiveWsRecord = {
      socket,
      closed: false
    };
    this.sockets.set(req.socketId, record);

    socket.on('open', (err: BusinessError, _value: Object) => {
      if (record.closed) {
        return;
      }
      if (err) {
        callbacks.onError(req.socketId, err.message || 'WebSocket open failed');
        return;
      }
      callbacks.onOpen(req.socketId);
    });

    socket.on('message', (err: BusinessError, value: string | ArrayBuffer) => {
      if (record.closed) {
        return;
      }
      if (err) {
        callbacks.onError(req.socketId, err.message || 'WebSocket message error');
        return;
      }
      if (typeof value === 'string') {
        callbacks.onMessageText(req.socketId, value);
      } else if (value instanceof ArrayBuffer) {
        const b64: string = this.base64Helper.encodeToStringSync(new Uint8Array(value));
        callbacks.onMessageBinaryBase64(req.socketId, b64);
      }
    });

    socket.on('error', (err: BusinessError) => {
      if (record.closed) {
        return;
      }
      const msg: string = err?.message ? err.message : 'WebSocket transport error';
      // Transport messages can embed the socket URL; log only the code.
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'WS error [%{public}s] (code=%{public}d)', req.socketId, err?.code ?? 0);
      callbacks.onError(req.socketId, msg);
    });

    socket.on('close', (err: BusinessError, result: webSocket.CloseResult) => {
      if (record.closed) {
        return;
      }
      record.closed = true;
      this.detachSocketListeners(record);
      // P1-24: only remove the map entry while it still points at THIS record;
      // a replacement connection with the same id must survive an old close.
      if (this.sockets.get(req.socketId) === record) {
        this.sockets.delete(req.socketId);
      }
      const code: number = result?.code ?? (err ? 1006 : 1000);
      const reason: string = result?.reason ?? (err?.message || '');
      callbacks.onClose(req.socketId, code, reason);
    });

    try {
      const options: webSocket.WebSocketRequestOptions = {
        header: sanitizedHeaders
      };
      await socket.connect(safeTarget.normalizedUrl, options);
      // P1-24: if this record was replaced or closed while connect() was in
      // flight, tear down the superseded physical socket immediately.
      if (record.closed || this.sockets.get(req.socketId) !== record) {
        this.cleanupSocket(req.socketId, record);
        try {
          socket.close({ code: 1000, reason: 'replaced' }).catch(() => {
            // ignore
          });
        } catch {
          // ignore
        }
      }
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      const msg: string = bizErr?.message ? bizErr.message : String(err);
      this.cleanupSocket(req.socketId, record);
      throw new Error(msg);
    }
  }

  async send(payload: NativeWsSendPayload): Promise<void> {
    const record: ActiveWsRecord | undefined = this.sockets.get(payload.socketId);
    if (!record || record.closed) {
      return;
    }
    try {
      if (payload.kind === 'binaryBase64') {
        const bytes: Uint8Array = this.base64Helper.decodeSync(payload.data);
        const buffer: ArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        await record.socket.send(buffer);
      } else {
        await record.socket.send(payload.data);
      }
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'WS send failed [%{public}s] (code=%{public}d)',
        payload.socketId,
        bizErr?.code ?? 0
      );
    }
  }

  closeWebSocket(socketId: string, code: number = 1000, reason: string = 'client_close'): void {
    const record: ActiveWsRecord | undefined = this.sockets.get(socketId);
    if (!record) {
      return;
    }
    record.closed = true;
    this.detachSocketListeners(record);
    if (this.sockets.get(socketId) === record) {
      this.sockets.delete(socketId);
    }
    try {
      const closeOpts: webSocket.WebSocketCloseOptions = { code, reason };
      record.socket.close(closeOpts).catch(() => {
        // Ignore close errors on already disconnected sockets
      });
    } catch {
      // Ignore cleanup errors
    }
  }

  dispose(): void {
    const ids: string[] = Array.from(this.sockets.keys());
    for (let i = 0; i < ids.length; i++) {
      this.closeWebSocket(ids[i], 1001, 'ability_dispose');
    }
  }

  private cleanupSocket(socketId: string, record: ActiveWsRecord): void {
    record.closed = true;
    // P1-24: a late connect failure from a replaced record must not delete the
    // new connection that now owns the same socket id.
    if (this.sockets.get(socketId) === record) {
      this.sockets.delete(socketId);
    }
    this.detachSocketListeners(record);
  }

  private detachSocketListeners(record: ActiveWsRecord): void {
    try {
      record.socket.off('open');
      record.socket.off('message');
      record.socket.off('error');
      record.socket.off('close');
    } catch {
      // Ignore cleanup errors
    }
  }
}
