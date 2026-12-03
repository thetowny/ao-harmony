import { getPlatformBridge, type BridgeHandle, type PlatformBridge } from '../bridge';
import { normalizeDeprioritizedKey } from './endpoints';
import { buildApiUrl } from './httpClient';
import { assertSafeBaseUrl, isQuickTunnelHostname } from './security';
import type { AOStreamEvent } from './types';

export const QUICK_TUNNEL_POLL_MS = 2000;
export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
/**
 * Default SSE idle watchdog timeout (120s). If no raw bytes, heartbeat comments,
 * or events arrive within this window, the client proactively tears down and
 * reconnects to recover from silent half-open proxies (e.g. Cloudflare ~100s
 * idle timeout or carrier 5G CGNAT).
 */
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 120_000;
/** P2-01: default handshake timeout (15s) covering waiting for SSE response headers before onOpen. */
export const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 15_000;
/** P1-04: connection stability window (10s) after onOpen before clearing consecutive failure counters if no event/heartbeat arrived. */
export const DEFAULT_SSE_STABLE_WINDOW_MS = 10_000;
/** Number of consecutive SSE reconnect failures on the same baseUrl before triggering endpoint failover. */
export const DEFAULT_SSE_FAILOVER_THRESHOLD = 2;
/** P1-13: independent upper bound (2 MiB) on a single SSE frame's UTF-8 byte size. */
export const DEFAULT_SSE_MAX_FRAME_BYTES = 2 * 1024 * 1024;
/** P1-13: independent upper bound (2 MiB) on unparsed buffered SSE bytes without a frame boundary. */
export const DEFAULT_SSE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export type EventStreamMode = 'sse' | 'polling';
export type EventStreamStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopped';

export interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

export interface SseParserOptions {
  maxFrameBytes?: number;
  maxBufferBytes?: number;
}

export interface SseFeedResult {
  frames: SseFrame[];
  sawHeartbeat: boolean;
}

export class SseFrameOverflowError extends Error {
  readonly kind: 'frame' | 'buffer';
  readonly limitBytes: number;
  readonly actualBytes: number;

  constructor(kind: 'frame' | 'buffer', limitBytes: number, actualBytes: number) {
    super(
      kind === 'frame'
        ? `SSE 单帧大小超出上限（${actualBytes} > ${limitBytes} 字节），已丢弃并准备重连`
        : `SSE 未解析缓冲超出上限（${actualBytes} > ${limitBytes} 字节），已丢弃并准备重连`,
    );
    this.name = 'SseFrameOverflowError';
    this.kind = kind;
    this.limitBytes = limitBytes;
    this.actualBytes = actualBytes;
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Incremental Server-Sent Events parser handling arbitrary UTF-8 chunk boundaries,
 * cross-chunk CRLF splits (P2-07), and independent frame/unparsed-buffer caps (P1-13).
 */
export class SseChunkParser {
  private buffer = '';
  private bufferBytes = 0;
  private pendingCr = false;
  private readonly maxFrameBytes: number;
  private readonly maxBufferBytes: number;

  constructor(options: SseParserOptions = {}) {
    this.maxFrameBytes = Math.max(1, options.maxFrameBytes ?? DEFAULT_SSE_MAX_FRAME_BYTES);
    this.maxBufferBytes = Math.max(1, options.maxBufferBytes ?? DEFAULT_SSE_MAX_BUFFER_BYTES);
  }

  feed(chunk: string): SseFrame[] {
    return this.feedDetailed(chunk).frames;
  }

  feedDetailed(chunk: string, onFrame?: (frame: SseFrame) => void): SseFeedResult {
    if (!chunk) {
      return { frames: [], sawHeartbeat: false };
    }

    // P2-07: normalize CRLF across chunk boundaries using pendingCr so a CR at the end
    // of chunk N and LF at the start of chunk N+1 count as ONE line ending, never two.
    let input = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (input.startsWith('\n')) {
        input = input.slice(1);
      }
    }

    let normalized = '';
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === '\r') {
        if (i + 1 < input.length) {
          if (input[i + 1] === '\n') {
            i += 1;
          }
          normalized += '\n';
        } else {
          normalized += '\n';
          this.pendingCr = true;
        }
      } else {
        normalized += ch;
      }
    }

    const frames: SseFrame[] = [];
    let sawHeartbeat = false;
    if (!normalized) {
      return { frames, sawHeartbeat };
    }

    const emitRawBlock = (rawBlock: string, blockBytes: number) => {
      if (blockBytes > this.maxFrameBytes) {
        this.reset();
        throw new SseFrameOverflowError('frame', this.maxFrameBytes, blockBytes);
      }
      const parsed = this.parseBlock(rawBlock);
      if (parsed.sawComment) {
        sawHeartbeat = true;
      }
      if (parsed.frame) {
        frames.push(parsed.frame);
        onFrame?.(parsed.frame);
      }
    };

    let cursor = 0;
    // Handle a `\n\n` boundary straddling the previous buffer and this chunk.
    if (this.buffer.endsWith('\n') && normalized.startsWith('\n')) {
      const rawBlock = this.buffer.slice(0, -1);
      const blockBytes = Math.max(0, this.bufferBytes - 1);
      this.buffer = '';
      this.bufferBytes = 0;
      cursor = 1;
      emitRawBlock(rawBlock, blockBytes);
    }

    while (cursor < normalized.length) {
      const boundary = normalized.indexOf('\n\n', cursor);
      if (boundary === -1) {
        const remainder = normalized.slice(cursor);
        const remainderBytes = utf8ByteLength(remainder);
        const nextBufferBytes = this.bufferBytes + remainderBytes;
        if (nextBufferBytes > this.maxBufferBytes) {
          this.reset();
          throw new SseFrameOverflowError('buffer', this.maxBufferBytes, nextBufferBytes);
        }
        this.buffer += remainder;
        this.bufferBytes = nextBufferBytes;
        break;
      }

      const part = normalized.slice(cursor, boundary);
      const partBytes = utf8ByteLength(part);
      const blockBytes = this.bufferBytes + partBytes;
      if (blockBytes > this.maxFrameBytes) {
        this.reset();
        throw new SseFrameOverflowError('frame', this.maxFrameBytes, blockBytes);
      }
      const rawBlock = this.buffer + part;
      this.buffer = '';
      this.bufferBytes = 0;
      cursor = boundary + 2;
      emitRawBlock(rawBlock, blockBytes);
    }

    if (!sawHeartbeat && this.buffer.includes('\n')) {
      const completedLines = this.buffer.split('\n');
      // Exclude the trailing incomplete line after the last '\n'.
      for (let i = 0; i < completedLines.length - 1; i += 1) {
        if (completedLines[i].startsWith(':')) {
          sawHeartbeat = true;
          break;
        }
      }
    }

    return { frames, sawHeartbeat };
  }

  reset(): void {
    this.buffer = '';
    this.bufferBytes = 0;
    this.pendingCr = false;
  }

  private parseBlock(block: string): { frame: SseFrame | null; sawComment: boolean } {
    if (!block.trim()) return { frame: null, sawComment: false };
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];
    let sawComment = false;

    for (const line of block.split('\n')) {
      if (!line) continue;
      if (line.startsWith(':')) {
        sawComment = true;
        continue;
      }
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'id') id = value;
      else if (field === 'event') event = value || 'message';
      else if (field === 'data') dataLines.push(value);
    }

    if (id === undefined && dataLines.length === 0 && event === 'message') {
      return { frame: null, sawComment };
    }

    return { frame: { id, event, data: dataLines.join('\n') }, sawComment };
  }
}

export function shouldUseQuickTunnelPolling(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return isQuickTunnelHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function computeReconnectDelayMs(attempt: number, jitterFactor = Math.random()): number {
  const idx = Math.min(Math.max(0, attempt), RECONNECT_BACKOFF_MS.length - 1);
  const base = RECONNECT_BACKOFF_MS[idx];
  const jitter = Math.round(base * 0.2 * jitterFactor);
  return base + jitter;
}

export interface AOEventStreamOptions {
  baseUrl: string;
  token: string;
  hostId: string;
  initialCursor?: string | null;
  forcePolling?: boolean;
  pollIntervalMs?: number;
  /** P2-01: Handshake timeout in ms while waiting for SSE response headers before onOpen (defaults to 15000ms; 0 disables). */
  connectTimeoutMs?: number;
  /** Idle watchdog timeout in ms for SSE connections after onOpen (defaults to 120000ms; 0 disables). */
  idleTimeoutMs?: number;
  /** P1-04: Stable open duration in ms required to clear consecutive failures if no event/heartbeat arrived (defaults to 10000ms). */
  stableWindowMs?: number;
  /** Consecutive failures on the same baseUrl before invoking onEndpointFailoverNeeded (defaults to 2). */
  failoverThreshold?: number;
  /** P1-13: Max UTF-8 bytes per single SSE frame (defaults to 2 MiB). */
  maxFrameBytes?: number;
  /** P1-13: Max UTF-8 bytes buffered without a frame boundary (defaults to 2 MiB). */
  maxBufferBytes?: number;
  bridge?: PlatformBridge;
  jitterFn?: () => number;
  onEvent?: (event: AOStreamEvent) => void;
  onCursorChange?: (cursor: string) => void;
  onCursorReset?: (serverAfter: string) => void;
  onPollTick?: () => void | Promise<void>;
  onEndpointFailoverNeeded?: (info: {
    hostId: string;
    baseUrl: string;
    failedBaseUrl: string;
    consecutiveFailures: number;
    error?: string;
  }) => void;
  onStateChange?: (state: {
    status: EventStreamStatus;
    mode: EventStreamMode;
    attempt: number;
    error?: string;
  }) => void;
}

/**
 * Real-time sync engine for a single AO host:
 * - Primary channel: GET /api/v1/events?after=<cursor|latest> over PlatformBridge SSE
 * - Handshake timeout watchdog (default 15s) covering waiting for response headers (P2-01)
 * - Configurable idle watchdog (default 120s) to recover from half-open proxy/CGNAT drops
 * - Healthy-signal failure reset (valid event, heartbeat comment, or 10s stable window) + failedBaseUrl failover (P1-04)
 * - Independent frame & unparsed buffer limits (default 2 MiB) with cursor-preserving reconnect (P1-13)
 * - Automatic exponential backoff reconnect (1s -> 2s -> 4s -> 8s -> 15s + jitter)
 * - Automatic 2s polling fallback for Cloudflare Quick Tunnel (*.trycloudflare.com)
 */
export class AOEventStreamClient {
  private readonly opts: AOEventStreamOptions;
  private readonly bridge: PlatformBridge;
  private cursor: string | null;
  private mode: EventStreamMode;
  private status: EventStreamStatus = 'idle';
  private attempt = 0;
  private consecutiveFailures = 0;
  /** P1-04: independent counter for connections that receive valid headers but zero events/heartbeats before idle timeout. */
  private consecutiveSilentIdleTimeouts = 0;
  private stopped = true;
  /** Binds every connect attempt/callback to the active start/stop cycle. */
  private generation = 0;
  private streamHandle: BridgeHandle | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private parser: SseChunkParser;

  constructor(opts: AOEventStreamOptions) {
    assertSafeBaseUrl(opts.baseUrl);
    this.opts = opts;
    this.bridge = opts.bridge ?? getPlatformBridge();
    this.cursor = opts.initialCursor ?? null;
    this.parser = new SseChunkParser({
      maxFrameBytes: opts.maxFrameBytes,
      maxBufferBytes: opts.maxBufferBytes,
    });
    this.mode =
      opts.forcePolling || shouldUseQuickTunnelPolling(opts.baseUrl) ? 'polling' : 'sse';
  }

  getMode(): EventStreamMode {
    return this.mode;
  }

  getStatus(): EventStreamStatus {
    return this.status;
  }

  getCursor(): string | null {
    return this.cursor;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.consecutiveFailures = 0;
    this.consecutiveSilentIdleTimeouts = 0;
    this.generation += 1;

    if (this.mode === 'polling') {
      this.startPolling();
    } else {
      void this.connectSse();
    }
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    if (this.streamHandle) {
      this.streamHandle.close();
      this.streamHandle = null;
    }
    this.setState('stopped');
  }

  /**
   * Manually switches to 2s polling fallback (e.g., if a custom proxy buffers SSE).
   */
  switchToPolling(): void {
    if (this.mode === 'polling') return;
    this.mode = 'polling';
    // Invalidate an SSE open still in flight; its late handle is closed when
    // the awaited promise resolves (P1-04).
    this.generation += 1;
    this.clearTimers();
    if (this.streamHandle) {
      this.streamHandle.close();
      this.streamHandle = null;
    }
    if (!this.stopped) {
      this.startPolling();
    }
  }

  private setState(status: EventStreamStatus, error?: string): void {
    this.status = status;
    this.opts.onStateChange?.({
      status,
      mode: this.mode,
      attempt: this.attempt,
      error,
    });
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.clearConnectTimer();
    this.clearIdleTimer();
    this.clearStableTimer();
  }

  private startPolling(): void {
    this.clearTimers();
    this.setState('connected');
    const intervalMs = this.opts.pollIntervalMs ?? QUICK_TUNNEL_POLL_MS;
    const runTick = () => {
      if (this.stopped) return;
      void Promise.resolve(this.opts.onPollTick?.()).catch(() => {
        // Polling consumer handles individual request errors
      });
    };
    runTick();
    this.pollTimer = setInterval(runTick, intervalMs);
  }

  private async connectSse(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.parser.reset();
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');

    const generation = this.generation;
    const isCurrent = () => !this.stopped && generation === this.generation;
    const connectTimeoutMs = this.opts.connectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
    const idleTimeoutMs = this.opts.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
    const stableWindowMs = this.opts.stableWindowMs ?? DEFAULT_SSE_STABLE_WINDOW_MS;
    const failoverThreshold = Math.max(
      1,
      this.opts.failoverThreshold ?? DEFAULT_SSE_FAILOVER_THRESHOLD,
    );

    const after = this.cursor ?? 'latest';
    const url = buildApiUrl(this.opts.baseUrl, '/api/v1/events', { after });
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${this.opts.token}`,
      'X-AO-Expected-Host-ID': this.opts.hostId,
    };
    if (this.cursor) {
      headers['Last-Event-ID'] = this.cursor;
    }

    let handledDisconnect = false;
    let streamConfirmedHealthy = false;
    let sawValidDataOrHeartbeat = false;

    // P1-04: receiving an actual SSE frame or heartbeat comment confirms the stream
    // is genuinely delivering data and resets BOTH failure counters.
    const markStreamHealthyFromData = () => {
      if (!isCurrent() || handledDisconnect) return;
      sawValidDataOrHeartbeat = true;
      streamConfirmedHealthy = true;
      this.clearStableTimer();
      this.attempt = 0;
      this.consecutiveFailures = 0;
      this.consecutiveSilentIdleTimeouts = 0;
    };

    // P1-04: surviving the 10s header-only stability window resets rapid-disconnect
    // failures, but MUST NOT clear `consecutiveSilentIdleTimeouts` so a stream that
    // sends headers and hangs silently until idle timeout still fails over after 2 rounds.
    const markStreamStableHeaderOnly = () => {
      if (!isCurrent() || handledDisconnect || streamConfirmedHealthy) return;
      streamConfirmedHealthy = true;
      this.clearStableTimer();
      this.attempt = 0;
      this.consecutiveFailures = 0;
    };

    const scheduleReconnect = (
      errMessage?: string,
      closeActiveHandle = false,
      reason: 'default' | 'idle_timeout' = 'default',
    ) => {
      if (!isCurrent() || handledDisconnect) return;
      handledDisconnect = true;
      this.clearConnectTimer();
      this.clearIdleTimer();
      this.clearStableTimer();
      this.parser.reset();
      const staleHandle = this.streamHandle;
      this.streamHandle = null;
      if (closeActiveHandle && staleHandle) {
        try {
          staleHandle.close();
        } catch {
          // ignore close errors on already-stalled handle
        }
      }

      const delay = computeReconnectDelayMs(this.attempt, this.opts.jitterFn?.());
      this.attempt += 1;
      this.consecutiveFailures += 1;
      const isSilentIdleTimeout = reason === 'idle_timeout' && !sawValidDataOrHeartbeat;
      if (isSilentIdleTimeout) {
        this.consecutiveSilentIdleTimeouts += 1;
      }
      this.setState('reconnecting', errMessage);

      const regularFailoverDue =
        this.consecutiveFailures >= failoverThreshold &&
        this.consecutiveFailures % failoverThreshold === 0;
      const silentIdleFailoverDue =
        isSilentIdleTimeout &&
        this.consecutiveSilentIdleTimeouts >= failoverThreshold &&
        this.consecutiveSilentIdleTimeouts % failoverThreshold === 0;

      if (regularFailoverDue || silentIdleFailoverDue) {
        const canonicalBaseUrl = normalizeDeprioritizedKey(this.opts.baseUrl);
        this.opts.onEndpointFailoverNeeded?.({
          hostId: this.opts.hostId,
          baseUrl: canonicalBaseUrl,
          failedBaseUrl: canonicalBaseUrl,
          consecutiveFailures: Math.max(
            this.consecutiveFailures,
            this.consecutiveSilentIdleTimeouts,
          ),
          error: errMessage,
        });
      }

      // The failover callback may have stopped or replaced this stream synchronously.
      if (!isCurrent()) return;

      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!isCurrent()) return;
        void this.connectSse();
      }, delay);
    };

    const armConnectWatchdog = () => {
      this.clearConnectTimer();
      if (connectTimeoutMs <= 0 || !isCurrent() || handledDisconnect) return;
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null;
        scheduleReconnect(
          `SSE 握手超过 ${Math.round(connectTimeoutMs / 1000)} 秒未收到响应头，正在重连…`,
          true,
        );
      }, connectTimeoutMs);
    };

    const armIdleWatchdog = () => {
      this.clearIdleTimer();
      if (idleTimeoutMs <= 0 || !isCurrent() || handledDisconnect) return;
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        scheduleReconnect(
          `SSE 流超过 ${Math.round(idleTimeoutMs / 1000)} 秒无数据响应，正在主动重连…`,
          true,
          'idle_timeout',
        );
      }, idleTimeoutMs);
    };

    const armStableWindow = () => {
      this.clearStableTimer();
      if (streamConfirmedHealthy || !isCurrent() || handledDisconnect) return;
      if (stableWindowMs <= 0) {
        markStreamStableHeaderOnly();
        return;
      }
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        markStreamStableHeaderOnly();
      }, stableWindowMs);
    };

    const deliverFrame = (frame: SseFrame) => {
      markStreamHealthyFromData();
      if (frame.id) {
        this.cursor = frame.id;
        this.opts.onCursorChange?.(frame.id);
      }
      let parsedData: unknown = frame.data;
      if (frame.data) {
        try {
          parsedData = JSON.parse(frame.data);
        } catch {
          parsedData = frame.data;
        }
      }
      this.opts.onEvent?.({
        id: frame.id,
        event: frame.event,
        rawData: frame.data,
        data: parsedData,
        receivedAt: Date.now(),
      });
    };

    // P2-01: start the connection handshake timer BEFORE openEventStream() so a
    // proxy that accepts TCP but stalls response headers cannot hang in connecting.
    armConnectWatchdog();

    try {
      const handle = await this.bridge.transport.openEventStream(
        { url, headers },
        {
          onOpen: ({ headers: resHeaders }) => {
            if (!isCurrent() || handledDisconnect) return;
            this.clearConnectTimer();
            this.setState('connected');
            armIdleWatchdog();
            // P1-04: do NOT reset consecutiveFailures/attempt on onOpen alone;
            // require a valid event, heartbeat comment, or stable open window.
            armStableWindow();

            const serverAfter = resHeaders['x-ao-event-after'];
            if (serverAfter && this.cursor && serverAfter !== this.cursor) {
              this.cursor = serverAfter;
              this.opts.onCursorChange?.(serverAfter);
              this.opts.onCursorReset?.(serverAfter);
            }
          },
          onChunk: (utf8Text) => {
            if (!isCurrent() || handledDisconnect) return;
            if (utf8Text.length > 0) {
              armIdleWatchdog();
            }
            try {
              const { sawHeartbeat } = this.parser.feedDetailed(utf8Text, deliverFrame);
              if (sawHeartbeat) {
                markStreamHealthyFromData();
              }
            } catch (err) {
              if (err instanceof SseFrameOverflowError) {
                // P1-13: discard buffer (already reset by parser), close stream,
                // and reconnect with backoff while preserving the last complete cursor.
                scheduleReconnect(err.message, true);
                return;
              }
              scheduleReconnect(err instanceof Error ? err.message : String(err), true);
            }
          },
          onError: (err) => {
            if (!isCurrent() || handledDisconnect) return;
            if (err.status === 401 || err.status === 403 || err.status === 421) {
              // Do not spin-retry on auth/host mismatch errors
              this.stopped = true;
              this.generation += 1;
              this.clearTimers();
              this.streamHandle = null;
              this.setState('stopped', err.message);
              return;
            }
            scheduleReconnect(err.message, true);
          },
          onClose: () => {
            scheduleReconnect();
          },
        },
      );
      // P1-04 / P2-01: stop(), switchToPolling(), or handshake timeout may have
      // already fired while openEventStream() was awaiting. Close late handle immediately.
      if (this.stopped || generation !== this.generation || handledDisconnect) {
        try {
          handle.close();
        } catch {
          // already closed
        }
        return;
      }
      this.streamHandle = handle;
    } catch (err) {
      scheduleReconnect(err instanceof Error ? err.message : String(err));
    }
  }
}
