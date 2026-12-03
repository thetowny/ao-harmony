import { rcp } from '@kit.RemoteCommunicationKit';
import { util } from '@kit.ArkTS';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SafeTargetUrlInfo, SecurityGuard, BridgeSecurityError } from './SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AONativeHttp';
const DEFAULT_TIMEOUT_MS: number = 12000;
const HTTP_POOL_MAX_CONNECTIONS_PER_HOST: number = 6;
const HTTP_POOL_MAX_TOTAL_CONNECTIONS: number = 32;
/**
 * Huawei RemoteCommunicationKit (RCP) error code for a closed or expired session
 * (`@hms.collaboration.rcp.d.ts`: 1007900993 - Session is closed).
 */
const RCP_SESSION_CLOSED_ERROR_CODE: number = 1007900993;
const SSE_CONNECT_TIMEOUT_MS: number = 15000;
/**
 * Upper bound for RCP transferMs on long-lived SSE streams (1 hour).
 * Using a strictly positive value avoids both the 60s default and any SDK
 * zero-value ambiguity, while staying within TcpConfiguration's 3,600,000 ms
 * userTimeoutMs cap; inactivityMs is omitted (unlimited by SDK).
 */
const SSE_TRANSFER_TIMEOUT_MS: number = 3600000;
/** Bound on bytes buffered before the real SSE status code is known. */
const MAX_SSE_PREOPEN_BUFFER_BYTES: number = 8 * 1024 * 1024;

export interface NativeHttpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  responseType?: string;
  timeoutMs?: number;
  requestId?: string;
}

export interface NativeHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBase64?: string;
}

export interface NativeStreamRequest {
  streamId: string;
  url: string;
  headers?: Record<string, string>;
}

export interface SseStreamCallbacks {
  onOpen: (streamId: string, status: number, headers: Record<string, string>) => void;
  onChunkBase64: (streamId: string, chunkBase64: string) => void;
  onError: (streamId: string, status: number | undefined, code: string | undefined, message: string) => void;
  onClose: (streamId: string) => void;
}

interface ActiveHttpRequestRecord {
  session: rcp.Session;
  request: rcp.Request;
  canceled: boolean;
}

interface ActiveStreamRecord {
  rcpSession: rcp.Session | null;
  rcpRequest: rcp.Request | null;
  sessionClosed: boolean;
  closed: boolean;
  opened: boolean;
  /** True once the real HTTP status code has been confirmed. */
  statusResolved: boolean;
  statusCode: number;
  headersReceived: boolean;
  dataEnded: boolean;
  capturedHeaders: Record<string, string>;
  /** Chunks that arrived before the status code was confirmed. */
  pendingChunks: string[];
  pendingBytes: number;
}

export class NativeHttpBridge {
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private readonly pooledHttpSessions: Map<string, rcp.Session> =
    new Map<string, rcp.Session>();
  private readonly activeRequests: Map<string, ActiveHttpRequestRecord> =
    new Map<string, ActiveHttpRequestRecord>();
  private readonly activeStreams: Map<string, ActiveStreamRecord> =
    new Map<string, ActiveStreamRecord>();

  async request(req: NativeHttpRequest): Promise<NativeHttpResponse> {
    const safeTarget: SafeTargetUrlInfo = SecurityGuard.assertSafeTargetUrl(req.url, false);
    const sanitizedHeaders: Record<string, string> = SecurityGuard.sanitizeHeaders(
      req.headers,
      safeTarget,
      false,
      false
    );

    // P1-28: decode/validate every input BEFORE acquiring any RCP session so
    // an invalid Base64 payload or capability miss can never allocate a session.
    const timeoutMs: number = (req.timeoutMs && req.timeoutMs > 0) ? req.timeoutMs : DEFAULT_TIMEOUT_MS;
    const expectBinary: boolean = req.responseType === 'base64';
    const method: rcp.HttpMethod = this.mapMethod(req.method);

    let content: rcp.RequestContent | undefined = undefined;
    if (req.bodyBase64 !== undefined) {
      const decoded: Uint8Array = this.base64Helper.decodeSync(req.bodyBase64);
      content = decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
    } else if (req.body !== undefined) {
      content = req.body;
    }

    if (!this.canUseRcp()) {
      throw new Error('RemoteCommunicationKit 不可用：为强制禁止自动重定向与 :3001 红线校验，已拒绝发起原生请求。');
    }

    // P0-07 & M4-A: RemoteCommunicationKit supports `transfer.autoRedirect: false`
    // starting at API 11/12 and per-request `configuration` overrides on a shared
    // pooled `rcp.Session`, reusing TCP+TLS connections across public HTTPS calls.
    const requestConfig: rcp.Configuration = {
      transfer: {
        autoRedirect: false,
        timeout: {
          connectMs: timeoutMs,
          transferMs: timeoutMs
        }
      }
    };
    const rcpReq: rcp.Request = new rcp.Request(
      safeTarget.normalizedUrl,
      method,
      sanitizedHeaders as rcp.RequestHeaders,
      content,
      undefined,
      undefined,
      requestConfig
    );
    const poolKey: string = safeTarget.secure ? 'http:no-redirect:https' : 'http:no-redirect:http';
    const session: rcp.Session = this.acquirePooledHttpSession(poolKey);
    const record: ActiveHttpRequestRecord = {
      session,
      request: rcpReq,
      canceled: false
    };

    const requestId: string | undefined = req.requestId;
    if (requestId && requestId.length > 0) {
      this.activeRequests.set(requestId, record);
    }

    try {
      const response: rcp.Response = await session.fetch(rcpReq);
      const headers: Record<string, string> = this.normalizeResponseHeaders(response.headers as Object);
      const status: number = response.statusCode;
      const statusText: string =
        (response.reasonPhrase && response.reasonPhrase.length > 0)
          ? response.reasonPhrase
          : this.statusTextFromCode(status);

      // Defense in depth: verify both any 3xx Location and effectiveUrl stay
      // strictly same-origin and off the :3001 red-line.
      if (response.effectiveUrl) {
        const effectiveStr: string = response.effectiveUrl.toString();
        if (effectiveStr.startsWith('http://') || effectiveStr.startsWith('https://')) {
          SecurityGuard.assertSafeRedirectLocation(effectiveStr, safeTarget.normalizedUrl);
        }
      }
      const location: string | undefined = headers['location'];
      if (status >= 300 && status < 400 && location) {
        SecurityGuard.assertSafeRedirectLocation(location, safeTarget.normalizedUrl);
      }

      if (expectBinary) {
        const bodyBase64: string = this.encodeRcpResponseToBase64(response);
        return {
          status,
          statusText,
          headers,
          bodyBase64
        };
      }

      const bodyText: string = this.decodeRcpResponseToString(response);
      return {
        status,
        statusText,
        headers,
        bodyText
      };
    } catch (err) {
      if (err instanceof BridgeSecurityError) {
        throw err;
      }
      const bizErr: BusinessError = err as BusinessError;
      if (bizErr?.code === RCP_SESSION_CLOSED_ERROR_CODE) {
        // P1-01: evict and close the closed/expired pooled session only if it is
        // still the current pool entry so the next request rebuilds cleanly.
        // Never replay requests automatically (especially non-idempotent writes).
        this.evictPooledHttpSession(poolKey, session);
      }
      const msg: string = bizErr?.message ? bizErr.message : String(err);
      // The transport error message can embed the request URL; log only the code.
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'HTTP request failed (code=%{public}d)', bizErr?.code ?? 0);
      throw new Error(msg);
    } finally {
      if (requestId && requestId.length > 0 && this.activeRequests.get(requestId) === record) {
        this.activeRequests.delete(requestId);
      }
    }
  }

  private evictPooledHttpSession(poolKey: string, session: rcp.Session): void {
    if (this.pooledHttpSessions.get(poolKey) !== session) {
      return;
    }
    this.pooledHttpSessions.delete(poolKey);
    try {
      session.close();
    } catch {
      // Ignore already closed pooled session
    }
  }

  private acquirePooledHttpSession(poolKey: string): rcp.Session {
    const existing: rcp.Session | undefined = this.pooledHttpSessions.get(poolKey);
    if (existing) {
      return existing;
    }
    const defaultConfig: rcp.Configuration = {
      transfer: {
        autoRedirect: false,
        timeout: {
          connectMs: DEFAULT_TIMEOUT_MS,
          transferMs: DEFAULT_TIMEOUT_MS
        }
      }
    };
    const connConfig: rcp.ConnectionConfiguration = {
      maxConnectionsPerHost: HTTP_POOL_MAX_CONNECTIONS_PER_HOST,
      maxTotalConnections: HTTP_POOL_MAX_TOTAL_CONNECTIONS
    };
    const session: rcp.Session = rcp.createSession({
      requestConfiguration: defaultConfig,
      connectionConfiguration: connConfig
    });
    this.pooledHttpSessions.set(poolKey, session);
    return session;
  }

  cancelRequest(requestId: string): void {
    const record: ActiveHttpRequestRecord | undefined = this.activeRequests.get(requestId);
    if (record) {
      this.activeRequests.delete(requestId);
      record.canceled = true;
      try {
        record.session.cancel(record.request);
      } catch {
        // Ignore already finished/canceled request
      }
    }
  }

  async openEventStream(req: NativeStreamRequest, callbacks: SseStreamCallbacks): Promise<void> {
    const safeTarget: SafeTargetUrlInfo = SecurityGuard.assertSafeTargetUrl(req.url, false);
    const sanitizedHeaders: Record<string, string> = SecurityGuard.sanitizeHeaders(
      req.headers,
      safeTarget,
      true,
      false
    );

    // Replace existing stream if the same streamId was reused
    this.closeEventStream(req.streamId);

    // P0-07: unify API 12+ SSE onto RemoteCommunicationKit so `autoRedirect: false`
    // is enforced across all supported HarmonyOS API levels (12-26).
    if (!this.canUseRcp()) {
      throw new Error('RemoteCommunicationKit 不可用：无法在关闭自动重定向的情况下建立原生 SSE 连接。');
    }

    this.openEventStreamWithRcp(req.streamId, safeTarget.normalizedUrl, sanitizedHeaders, callbacks);
  }

  private canUseRcp(): boolean {
    try {
      return canIUse('SystemCapability.Collaboration.RemoteCommunication');
    } catch {
      return false;
    }
  }

  private supportsRcpStatusCodeCallback(): boolean {
    try {
      return deviceInfo.sdkApiVersion >= 20;
    } catch {
      return false;
    }
  }

  private createStreamRecord(
    rcpSession: rcp.Session | null,
    rcpRequest: rcp.Request | null
  ): ActiveStreamRecord {
    return {
      rcpSession,
      rcpRequest,
      sessionClosed: false,
      closed: false,
      opened: false,
      statusResolved: false,
      statusCode: 0,
      headersReceived: false,
      dataEnded: false,
      capturedHeaders: {},
      pendingChunks: [],
      pendingBytes: 0
    };
  }

  private openEventStreamWithRcp(
    streamId: string,
    normalizedUrl: string,
    sanitizedHeaders: Record<string, string>,
    callbacks: SseStreamCallbacks
  ): void {
    const record: ActiveStreamRecord = this.createStreamRecord(null, null);
    this.activeStreams.set(streamId, record);
    const supportsStatusCallback: boolean = this.supportsRcpStatusCodeCallback();

    const terminateWithError = (
      status: number | undefined,
      code: string | undefined,
      message: string,
      fromSyncCallback: boolean
    ): void => {
      if (record.closed) {
        return;
      }
      this.cleanupStream(streamId, record, fromSyncCallback);
      callbacks.onError(streamId, status, code, message);
      callbacks.onClose(streamId);
    };

    const terminateNormally = (fromSyncCallback: boolean): void => {
      if (record.closed) {
        return;
      }
      this.cleanupStream(streamId, record, fromSyncCallback);
      callbacks.onClose(streamId);
    };

    const flushPendingChunks = (): void => {
      const pending: string[] = record.pendingChunks;
      record.pendingChunks = [];
      record.pendingBytes = 0;
      for (let i = 0; i < pending.length; i++) {
        if (record.closed) {
          return;
        }
        callbacks.onChunkBase64(streamId, pending[i]);
      }
    };

    const publishOpenIfReady = (fromSyncCallback: boolean): void => {
      if (record.closed || record.opened || !record.statusResolved) {
        return;
      }
      if (record.statusCode < 200 || record.statusCode >= 300) {
        return;
      }
      if (!record.headersReceived && !record.dataEnded) {
        return;
      }
      const contentType: string = record.capturedHeaders['content-type'] ?? '';
      if (!this.isEventStreamContentType(contentType)) {
        terminateWithError(
          record.statusCode,
          'SSE_INVALID_CONTENT_TYPE',
          `SSE 响应 Content-Type 无效（期望 text/event-stream，实际 "${contentType || '缺失'}"）`,
          fromSyncCallback
        );
        return;
      }
      record.opened = true;
      callbacks.onOpen(streamId, record.statusCode, record.capturedHeaders);
      flushPendingChunks();
    };

    const handleConfirmedStatus = (statusCode: number, fromSyncCallback: boolean): void => {
      if (record.closed || record.statusResolved) {
        return;
      }
      record.statusResolved = true;
      record.statusCode = statusCode;
      if (statusCode >= 300 && statusCode < 400) {
        const location: string | undefined = record.capturedHeaders['location'];
        if (location) {
          try {
            SecurityGuard.assertSafeRedirectLocation(location, normalizedUrl);
          } catch (err) {
            if (err instanceof BridgeSecurityError) {
              terminateWithError(err.status, err.code, err.message, fromSyncCallback);
              return;
            }
          }
        }
        terminateWithError(
          statusCode,
          'SECURITY_BLOCKED_REDIRECT',
          `SSE stream returned redirect HTTP ${statusCode}; auto-redirect is disabled`,
          fromSyncCallback
        );
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        terminateWithError(
          statusCode,
          this.sseErrorCodeFromStatus(statusCode),
          `SSE stream failed with HTTP ${statusCode}`,
          fromSyncCallback
        );
        return;
      }
      if (record.headersReceived || record.dataEnded) {
        publishOpenIfReady(fromSyncCallback);
      }
    };

    const eventsHandler: rcp.HttpEventsHandler = {
      onHeaderReceive: (rawHeaders: rcp.ResponseHeaders) => {
        if (record.closed) {
          return;
        }
        record.capturedHeaders = this.normalizeResponseHeaders(rawHeaders as Object);
        record.headersReceived = true;

        // Validate any Location header immediately against the same-origin & :3001 red-line.
        const location: string | undefined = record.capturedHeaders['location'];
        if (location) {
          try {
            SecurityGuard.assertSafeRedirectLocation(location, normalizedUrl);
          } catch (err) {
            if (err instanceof BridgeSecurityError) {
              terminateWithError(err.status, err.code, err.message, true);
              return;
            }
          }
        }

        if (!record.statusResolved) {
          const explicitStatus: number | null = this.extractStatusFromHeaders(record.capturedHeaders);
          if (explicitStatus !== null) {
            handleConfirmedStatus(explicitStatus, true);
            return;
          }
        }

        if (record.statusResolved) {
          publishOpenIfReady(true);
          return;
        }

        // On API 12-19, `onStatusCodeReceive` (API 20+) is unavailable and
        // `fetch()` settles only at EOF. Never emit a fake 200 for JSON error
        // or redirect responses: open early ONLY when `text/event-stream` is
        // confirmed and no `Location` redirect header is present.
        if (!supportsStatusCallback && !location) {
          if (this.isEventStreamContentType(record.capturedHeaders['content-type']) && !record.opened) {
            record.opened = true;
            callbacks.onOpen(streamId, 200, record.capturedHeaders);
            flushPendingChunks();
          }
        }
      },
      onDataReceive: (chunk: ArrayBuffer) => {
        if (record.closed || chunk.byteLength === 0) {
          return chunk.byteLength;
        }
        const chunkBase64: string = this.base64Helper.encodeToStringSync(new Uint8Array(chunk));
        if (!record.opened) {
          if (record.statusResolved && (record.statusCode < 200 || record.statusCode >= 300)) {
            return chunk.byteLength;
          }
          if (!record.statusResolved || !record.headersReceived) {
            record.pendingBytes += chunkBase64.length;
            if (record.pendingBytes > MAX_SSE_PREOPEN_BUFFER_BYTES) {
              terminateWithError(
                undefined,
                'SSE_PREOPEN_BUFFER_OVERFLOW',
                'SSE stream produced too much data before its status code and headers were confirmed',
                true
              );
              return chunk.byteLength;
            }
            record.pendingChunks.push(chunkBase64);
            return chunk.byteLength;
          }
          publishOpenIfReady(true);
          if (!record.closed) {
            callbacks.onChunkBase64(streamId, chunkBase64);
          }
          return chunk.byteLength;
        }
        callbacks.onChunkBase64(streamId, chunkBase64);
        return chunk.byteLength;
      },
      onDataEnd: () => {
        if (record.closed) {
          return;
        }
        record.dataEnded = true;
        if (!record.statusResolved) {
          // Wait for session.fetch() to settle with the real status code so a
          // non-2xx response is never masked when dataEnd fires first.
          return;
        }
        publishOpenIfReady(true);
        terminateNormally(true);
      },
      onCanceled: () => {
        // Explicit client cancel/close already ran cleanupStream; ignore.
      }
    };

    // P1-03: On API 20+, attach `onStatusCodeReceive` so non-2xx responses fail
    // immediately on the status line. Cancel is safe inside this callback, and
    // `session.close()` is always deferred until `fetch()` unwinds.
    if (supportsStatusCallback) {
      eventsHandler.onStatusCodeReceive = (statusCode: number) => {
        handleConfirmedStatus(statusCode, true);
      };
    }

    const requestConfig: rcp.Configuration = {
      transfer: {
        autoRedirect: false,
        timeout: {
          connectMs: SSE_CONNECT_TIMEOUT_MS,
          transferMs: SSE_TRANSFER_TIMEOUT_MS
        }
      },
      tracing: {
        httpEventsHandler: eventsHandler
      }
    };

    let session: rcp.Session;
    let rcpReq: rcp.Request;
    try {
      rcpReq = new rcp.Request(normalizedUrl, 'GET', sanitizedHeaders as rcp.RequestHeaders);
      session = rcp.createSession({ requestConfiguration: requestConfig });
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      this.cleanupStream(streamId, record, false);
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'RCP SSE setup failed (code=%{public}d)',
        bizErr?.code ?? 0
      );
      callbacks.onError(streamId, undefined, 'SSE_NETWORK_ERROR', bizErr?.message || String(err));
      callbacks.onClose(streamId);
      return;
    }

    record.rcpSession = session;
    record.rcpRequest = rcpReq;

    session.fetch(rcpReq).then((response: rcp.Response) => {
      if (record.closed) {
        return;
      }
      if (!record.headersReceived && response.headers) {
        record.capturedHeaders = this.normalizeResponseHeaders(response.headers as Object);
        record.headersReceived = true;
      }
      if (response.effectiveUrl) {
        const effectiveStr: string = response.effectiveUrl.toString();
        if (effectiveStr.startsWith('http://') || effectiveStr.startsWith('https://')) {
          try {
            SecurityGuard.assertSafeRedirectLocation(effectiveStr, normalizedUrl);
          } catch (err) {
            if (err instanceof BridgeSecurityError) {
              terminateWithError(err.status, err.code, err.message, false);
              return;
            }
          }
        }
      }
      handleConfirmedStatus(response.statusCode, false);
      if (record.closed) {
        return;
      }
      record.dataEnded = true;
      publishOpenIfReady(false);
      terminateNormally(false);
    }).catch((err: BusinessError) => {
      if (record.closed) {
        return;
      }
      const msg: string = err?.message ? err.message : String(err);
      // Do not log the transport message: it can contain the full stream URL.
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'RCP SSE stream error [%{public}s] (code=%{public}d)',
        streamId,
        err?.code ?? 0
      );
      terminateWithError(undefined, 'SSE_NETWORK_ERROR', msg, false);
    }).finally(() => {
      this.closeStreamSessionOnce(record);
    });
  }

  private isEventStreamContentType(rawContentType: string | undefined): boolean {
    if (!rawContentType) {
      return false;
    }
    const semiIdx: number = rawContentType.indexOf(';');
    const mediaType: string = (semiIdx >= 0 ? rawContentType.substring(0, semiIdx) : rawContentType)
      .trim()
      .toLowerCase();
    return mediaType === 'text/event-stream';
  }

  private sseErrorCodeFromStatus(statusCode: number): string {
    if (statusCode === 401) {
      return 'UNAUTHORIZED';
    }
    if (statusCode === 421) {
      return 'HOST_ID_MISMATCH';
    }
    return 'SSE_HTTP_ERROR';
  }

  private extractStatusFromHeaders(headers: Record<string, string>): number | null {
    const raw: string | undefined = headers[':status'] ?? headers['status'] ?? headers['statuscode'];
    if (!raw) {
      return null;
    }
    const trimmed: string = raw.trim();
    const match: RegExpMatchArray | null = trimmed.match(/^(\d{3})\b/);
    if (!match) {
      return null;
    }
    const parsed: number = Number(match[1]);
    return (parsed >= 100 && parsed <= 599) ? parsed : null;
  }

  closeEventStream(streamId: string): void {
    const record: ActiveStreamRecord | undefined = this.activeStreams.get(streamId);
    if (record) {
      // Cancel first and defer session.close() so an in-flight fetch unwinds cleanly.
      this.cleanupStream(streamId, record, true);
    }
  }

  dispose(): void {
    const reqRecords: ActiveHttpRequestRecord[] = Array.from(this.activeRequests.values());
    this.activeRequests.clear();
    for (let i = 0; i < reqRecords.length; i++) {
      const rec: ActiveHttpRequestRecord = reqRecords[i];
      rec.canceled = true;
      try {
        rec.session.cancel(rec.request);
      } catch {
        // Ignore cancel errors during dispose
      }
    }

    const pooledSessions: rcp.Session[] = Array.from(this.pooledHttpSessions.values());
    this.pooledHttpSessions.clear();
    for (let i = 0; i < pooledSessions.length; i++) {
      try {
        pooledSessions[i].close();
      } catch {
        // Ignore already closed pooled session
      }
    }

    const streamEntries: Array<[string, ActiveStreamRecord]> = Array.from(this.activeStreams.entries());
    for (let i = 0; i < streamEntries.length; i++) {
      this.cleanupStream(streamEntries[i][0], streamEntries[i][1], false);
    }
  }

  private closeStreamSessionOnce(record: ActiveStreamRecord): void {
    if (record.sessionClosed) {
      return;
    }
    const session: rcp.Session | null = record.rcpSession;
    record.sessionClosed = true;
    record.rcpSession = null;
    record.rcpRequest = null;
    if (!session) {
      return;
    }
    try {
      session.close();
    } catch {
      // Ignore already closed session
    }
  }

  private cleanupStream(streamId: string, record: ActiveStreamRecord, deferClose: boolean): void {
    if (record.closed) {
      if (this.activeStreams.get(streamId) === record) {
        this.activeStreams.delete(streamId);
      }
      return;
    }
    record.closed = true;
    record.pendingChunks = [];
    record.pendingBytes = 0;
    if (this.activeStreams.get(streamId) === record) {
      this.activeStreams.delete(streamId);
    }
    if (record.rcpSession) {
      const session: rcp.Session = record.rcpSession;
      const rcpReq: rcp.Request | null = record.rcpRequest;
      try {
        if (rcpReq) {
          session.cancel(rcpReq);
        }
      } catch {
        // Ignore cancel errors
      }
      if (deferClose) {
        // Never call session.close() synchronously inside RCP event callbacks
        // (e.g. onStatusCodeReceive/onHeaderReceive). `fetch().finally()` closes
        // it once settled; this async fallback guards against any stalled promise.
        setTimeout(() => {
          this.closeStreamSessionOnce(record);
        }, 0);
      } else {
        this.closeStreamSessionOnce(record);
      }
    }
  }

  private mapMethod(method: string): rcp.HttpMethod {
    const upper: string = method.trim().toUpperCase();
    switch (upper) {
      case 'POST':
        return 'POST';
      case 'PUT':
        return 'PUT';
      case 'DELETE':
        return 'DELETE';
      case 'HEAD':
        return 'HEAD';
      case 'OPTIONS':
        return 'OPTIONS';
      case 'PATCH':
        return 'PATCH';
      case 'GET':
      default:
        return 'GET';
    }
  }

  private normalizeResponseHeaders(rawHeader: Object | undefined): Record<string, string> {
    const normalized: Record<string, string> = {};
    if (!rawHeader) {
      return normalized;
    }
    const headerRecord: Record<string, Object> = rawHeader as Record<string, Object>;
    const keys: string[] = Object.keys(headerRecord);
    for (let i = 0; i < keys.length; i++) {
      const k: string = keys[i];
      const v: Object = headerRecord[k];
      if (v === undefined || v === null) {
        continue;
      }
      if (Array.isArray(v)) {
        normalized[k.toLowerCase()] = (v as string[]).join(', ');
      } else {
        normalized[k.toLowerCase()] = String(v);
      }
    }
    return normalized;
  }

  private decodeRcpResponseToString(response: rcp.Response): string {
    if (response.body) {
      const decoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
      return decoder.decodeToString(new Uint8Array(response.body));
    }
    try {
      const asText: string | null = response.toString();
      return asText ?? '';
    } catch {
      return '';
    }
  }

  private encodeRcpResponseToBase64(response: rcp.Response): string {
    if (response.body) {
      return this.base64Helper.encodeToStringSync(new Uint8Array(response.body));
    }
    try {
      const asText: string | null = response.toString();
      if (!asText || asText.length === 0) {
        return '';
      }
      const encoder: util.TextEncoder = new util.TextEncoder();
      const bytes: Uint8Array = encoder.encodeInto(asText);
      return this.base64Helper.encodeToStringSync(bytes);
    } catch {
      return '';
    }
  }

  private statusTextFromCode(code: number): string {
    if (code >= 200 && code < 300) {
      return 'OK';
    }
    if (code === 400) {
      return 'Bad Request';
    }
    if (code === 401) {
      return 'Unauthorized';
    }
    if (code === 403) {
      return 'Forbidden';
    }
    if (code === 404) {
      return 'Not Found';
    }
    if (code === 421) {
      return 'Misdirected Request';
    }
    if (code === 429) {
      return 'Too Many Requests';
    }
    return `HTTP ${code}`;
  }
}
