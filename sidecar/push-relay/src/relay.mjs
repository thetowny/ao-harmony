/**
 * Core Orchestrator event subscription, deduplication, 3-second desk-grace
 * anti-disturbance, 10-second session merge debounce, quiet-hours, durable
 * delivery retry queue, and cursor/unresolved reconciliation engine.
 *
 * Strictly connects ONLY to the authenticated Orchestrator mobile listener
 * (e.g. `http://192.168.1.100:3011` or HTTPS endpoint) with a dedicated `aod_*`
 * device token. Hard-blocks all `:3001` loopback/wildcard/domain targets and
 * public plaintext HTTP endpoints, and verifies anonymous `/api/v1/identity`
 * before sending Bearer credentials.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SecurityError,
  assertSafeOrchestratorUrl,
  assertValidHostId,
  createSafeLogger,
  isValidHostId,
  redactText,
} from './security.mjs';

export const DEFAULT_EVENT_WHITELIST = Object.freeze([
  'needs_input',
  'ready_to_merge',
  'review_changes_requested',
]);

export const DEFAULT_GRACE_EVENT_TYPES = Object.freeze(['needs_input']);
export const DEFAULT_GRACE_MS = 3000;
export const DEFAULT_SESSION_DEBOUNCE_MS = 10_000;
export const DEFAULT_SESSION_STATE_MAX_ENTRIES = 500;
export const DEFAULT_TURN_COMPLETE_MAX_EVENT_AGE_MS = 120_000; // 2 minutes (skip stale historical replay)
export const DEFAULT_DEDUP_MAX_ENTRIES = 1000;
export const DEFAULT_DEDUP_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_SSE_MAX_FRAME_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_SSE_MAX_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_UNRESOLVED_PAGES = 20;
export const DEFAULT_RECONNECT_BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000, 15000, 30000]);
export const DEFAULT_DELIVERY_BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000, 15000, 30000]);
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 8;
// P1-12: allow valid long Retry-After headers up to 3600s (1 hour) instead of truncating at 5 minutes.
export const DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS = 3_600_000; // 60 minutes (3600s)
// P1-09: soft high-watermark warning threshold only — pending deliveries are NEVER silently truncated.
export const DEFAULT_PENDING_QUEUE_WARN_THRESHOLD = 200;
const PERSISTED_DEDUP_LIMIT = 250;
const PERSISTED_CHANNEL_DEDUP_LIMIT = 500;
const TOMBSTONE_MAX_ENTRIES = 1000;
const TOMBSTONE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class RateLimitCooldownError extends Error {
  /**
   * @param {number} remainingMs
   */
  constructor(remainingMs) {
    super(`服务端处于 HTTP 429 共享冷却期，剩余 ${remainingMs}ms，已阻止提前拨号`);
    this.name = 'RateLimitCooldownError';
    this.code = 'RATE_LIMIT_COOLDOWN';
    this.httpStatus = 429;
    this.remainingMs = remainingMs;
  }
}

const NOTIFICATION_PRIORITY = {
  needs_input: 100,
  review_changes_requested: 80,
  ready_to_merge: 70,
  review_completed: 50,
  pr_closed_unmerged: 40,
  pr_merged: 30,
  turn_completed: 25,
};

const TYPE_ZH_LABELS = {
  needs_input: '等待输入/审批',
  ready_to_merge: 'PR 可合并',
  review_changes_requested: '审查要求修改',
  review_completed: '审查完成',
  pr_merged: 'PR 已合并',
  pr_closed_unmerged: 'PR 已关闭',
  turn_completed: '回复已完成',
};

export const TURN_COMPLETED_SAFE_BODY = 'Agent 已完成本轮回复，点击查看详情';

const SESSION_TERMINATED_STATES = new Set([
  'exited',
  'terminated',
  'killed',
  'failed',
  'error',
  'errored',
  'crashed',
  'closed',
  'archived',
  'stopped',
]);

const SESSION_WAITING_INPUT_STATES = new Set([
  'waiting_input',
  'waitinginput',
  'needs_input',
  'needsinput',
  'needs_approval',
  'needsapproval',
  'pending_approval',
  'pendingapproval',
  'approval',
  'blocked',
]);

const SESSION_ACTIVE_STATES = new Set([
  'active',
  'working',
  'running',
  'streaming',
  'busy',
  'thinking',
  'in_progress',
  'inprogress',
]);

const SESSION_IDLE_STATES = new Set(['idle', 'waiting', 'completed', 'ready', 'done']);

const EXPLICIT_TURN_COMPLETED_EVENTS = new Set([
  'turn_completed',
  'turn.completed',
  'conversation_turn_completed',
  'conversation.turn.completed',
  'turn_finished',
  'turn.finished',
  'reply_completed',
  'reply.completed',
]);

const TURN_UPDATE_EVENTS = new Set([
  'turn_updated',
  'turn.updated',
  'conversation_updated',
  'conversation.updated',
]);

const SESSION_SNAPSHOT_EVENTS = new Set([
  'session_snapshot',
  'session.snapshot',
  'sessions_snapshot',
  'sessions.snapshot',
  'sessions_sync',
  'sessions.sync',
]);

const SESSION_STATE_EVENTS = new Set([
  'session_updated',
  'session.updated',
  'session_created',
  'session.created',
  'session_status',
  'session.status',
  'session_activity',
  'session.activity',
  'session_state',
  'session.state',
  'session_terminated',
  'session.terminated',
  'session_deleted',
  'session.deleted',
]);

/**
 * Thrown by `SseChunkParser` when a single SSE frame or unparsed buffer exceeds its byte cap (P1-13).
 */
export class SseFrameOverflowError extends Error {
  /**
   * @param {'frame' | 'buffer'} kind
   * @param {number} limitBytes
   * @param {number} actualBytes
   */
  constructor(kind, limitBytes, actualBytes) {
    super(
      kind === 'frame'
        ? `SSE 单帧大小超出上限（${actualBytes} > ${limitBytes} 字节），已丢弃并准备重连`
        : `SSE 未解析缓冲超出上限（${actualBytes} > ${limitBytes} 字节），已丢弃并准备重连`,
    );
    this.name = 'SseFrameOverflowError';
    this.code = 'SSE_FRAME_OVERFLOW';
    this.kind = kind;
    this.limitBytes = limitBytes;
    this.actualBytes = actualBytes;
  }
}

/**
 * Incremental Server-Sent Events parser handling arbitrary UTF-8 chunk boundaries,
 * cross-chunk CRLF splits (`pendingCr`, P2-07), and independent frame / unparsed-buffer
 * byte caps (P1-13).
 */
export class SseChunkParser {
  /**
   * @param {{ maxFrameBytes?: number, maxBufferBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.maxFrameBytes =
      typeof options.maxFrameBytes === 'number' && options.maxFrameBytes > 0
        ? Math.trunc(options.maxFrameBytes)
        : DEFAULT_SSE_MAX_FRAME_BYTES;
    this.maxBufferBytes =
      typeof options.maxBufferBytes === 'number' && options.maxBufferBytes > 0
        ? Math.trunc(options.maxBufferBytes)
        : DEFAULT_SSE_MAX_BUFFER_BYTES;
    this.buffer = '';
    this.bufferBytes = 0;
    this.pendingCr = false;
  }

  /**
   * Feeds a decoded UTF-8 text chunk and returns complete SSE frames.
   * P1-13: when `onFrame` is provided, each complete valid frame is delivered immediately
   * as it is parsed BEFORE scanning further in the chunk, so an overflowing trailing
   * frame/suffix in the same chunk NEVER swallows valid prefix frames.
   *
   * @param {string} chunk
   * @param {(frame: { id?: string, event: string, data: string }) => void} [onFrame]
   * @returns {Array<{ id?: string, event: string, data: string }>}
   */
  feed(chunk, onFrame) {
    const raw = String(chunk ?? '');
    if (!raw) return [];

    // P2-07: normalize CRLF across chunk boundaries using `pendingCr` so a trailing `\r`
    // in chunk N followed by a leading `\n` in chunk N+1 counts as ONE line ending, never two.
    let input = raw;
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

    const frames = [];
    if (!normalized) return frames;

    const throwOverflow = (kind, limitBytes, actualBytes) => {
      this.reset();
      const err = new SseFrameOverflowError(kind, limitBytes, actualBytes);
      /** @type {any} */ (err).deliveredFrames = frames;
      throw err;
    };

    const emitRawBlock = (rawBlock, blockBytes) => {
      if (blockBytes > this.maxFrameBytes) {
        throwOverflow('frame', this.maxFrameBytes, blockBytes);
      }
      const frame = this._parseBlock(rawBlock);
      if (frame) {
        frames.push(frame);
        if (typeof onFrame === 'function') {
          onFrame(frame);
        }
      }
    };

    let cursor = 0;
    // Handle a `\n\n` boundary straddling the previous buffer and the new chunk.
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
        const remainderBytes = Buffer.byteLength(remainder, 'utf8');
        const nextBufferBytes = this.bufferBytes + remainderBytes;
        if (nextBufferBytes > this.maxBufferBytes) {
          throwOverflow('buffer', this.maxBufferBytes, nextBufferBytes);
        }
        this.buffer += remainder;
        this.bufferBytes = nextBufferBytes;
        break;
      }

      const part = normalized.slice(cursor, boundary);
      const partBytes = Buffer.byteLength(part, 'utf8');
      const blockBytes = this.bufferBytes + partBytes;
      if (blockBytes > this.maxFrameBytes) {
        throwOverflow('frame', this.maxFrameBytes, blockBytes);
      }
      const rawBlock = this.buffer + part;
      this.buffer = '';
      this.bufferBytes = 0;
      cursor = boundary + 2;
      emitRawBlock(rawBlock, blockBytes);
    }

    return frames;
  }

  reset() {
    this.buffer = '';
    this.bufferBytes = 0;
    this.pendingCr = false;
  }

  /**
   * @param {string} block
   */
  _parseBlock(block) {
    if (!block.trim()) return null;
    let id;
    let event = 'message';
    const dataLines = [];

    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'id') id = value;
      else if (field === 'event') event = value || 'message';
      else if (field === 'data') dataLines.push(value);
    }

    if (id === undefined && dataLines.length === 0 && event === 'message') {
      return null;
    }

    return { id, event, data: dataLines.join('\n') };
  }
}

/**
 * Bounded LRU deduplication store with optional TTL expiration.
 * Uses Map insertion order: oldest entries sit at the front and are evicted first.
 */
export class BoundedLruCache {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number, nowFn?: () => number }} [options]
   */
  constructor(options = {}) {
    this.maxEntries =
      Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : DEFAULT_DEDUP_MAX_ENTRIES;
    this.ttlMs =
      typeof options.ttlMs === 'number' && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_DEDUP_TTL_MS;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    /** @type {Map<string, number>} */
    this._entries = new Map();
  }

  get size() {
    this._pruneExpired();
    return this._entries.size;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    const ts = this._entries.get(key);
    if (ts === undefined) return false;
    if (this.ttlMs > 0 && this.nowFn() - ts >= this.ttlMs) {
      this._entries.delete(key);
      return false;
    }
    // Refresh LRU recency
    this._entries.delete(key);
    this._entries.set(key, ts);
    return true;
  }

  /**
   * @param {string} key
   * @param {number} [timestamp]
   */
  add(key, timestamp = this.nowFn()) {
    this._pruneExpired();
    if (this._entries.has(key)) {
      this._entries.delete(key);
    }
    this._entries.set(key, timestamp);
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._entries.delete(oldestKey);
    }
  }

  /**
   * @param {string} key
   */
  delete(key) {
    this._entries.delete(key);
  }

  /**
   * Serializes the most recent entries for persistence.
   * @param {number} [limit]
   */
  exportEntries(limit = PERSISTED_DEDUP_LIMIT) {
    this._pruneExpired();
    const all = Array.from(this._entries.entries()).map(([key, sentAt]) => ({ key, sentAt }));
    return all.slice(-Math.min(limit, this.maxEntries));
  }

  /**
   * Restores previously persisted entries.
   * @param {Array<{ key?: string, sentAt?: number }>} entries
   */
  importEntries(entries) {
    if (!Array.isArray(entries)) return;
    const now = this.nowFn();
    for (const item of entries) {
      if (!item || typeof item.key !== 'string' || !item.key) continue;
      const sentAt =
        typeof item.sentAt === 'number' && Number.isFinite(item.sentAt) ? item.sentAt : now;
      if (this.ttlMs > 0 && now - sentAt >= this.ttlMs) continue;
      this.add(item.key, sentAt);
    }
  }

  _pruneExpired() {
    if (this.ttlMs <= 0) return;
    const now = this.nowFn();
    for (const [k, ts] of this._entries.entries()) {
      if (now - ts >= this.ttlMs) {
        this._entries.delete(k);
      }
    }
  }
}

/**
 * Computes deterministic hashed deduplication key for a notification.
 * Never embeds raw user text into persisted state files.
 *
 * @param {{ id?: string, sessionId?: string, type?: string, requestId?: string, title?: string }} notification
 * @param {string} [hostId]
 * @returns {string}
 */
export function computeNotificationDedupKey(notification, hostId = '') {
  const safeHost = String(hostId || 'default').trim();
  const notifId = typeof notification.id === 'string' ? notification.id.trim() : '';
  const raw = notifId
    ? `id|${safeHost}|${notifId}`
    : `sig|${safeHost}|${notification.sessionId || ''}|${notification.type || ''}|${notification.requestId || ''}|${notification.title || ''}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Parses `Retry-After` HTTP header value (delta-seconds or HTTP-date) into delay milliseconds (P1-12).
 * Returns `null` when missing or invalid.
 *
 * @param {string | null | undefined} headerValue
 * @param {number} [nowMs]
 * @param {number} [maxMs]
 * @returns {number | null}
 */
export function parseRetryAfterMs(
  headerValue,
  nowMs = Date.now(),
  maxMs = DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS,
) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Math.ceil(seconds * 1000), maxMs);
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const delta = Math.max(0, parsedDateMs - nowMs);
  return Math.min(delta, maxMs);
}

/**
 * Validates an Orchestrator event cursor string (e.g. from `X-AO-Event-After` or SSE `id`).
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeEventCursor(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Checks whether an HTTP `Content-Type` header specifies `text/event-stream` (P1-04).
 * @param {string | null | undefined} contentType
 * @returns {boolean}
 */
export function isEventStreamContentType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return false;
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  return mediaType === 'text/event-stream';
}

/**
 * Parses `HH:MM` into minutes since midnight [0, 1439].
 * @param {string} text
 * @returns {number | null}
 */
function parseClockMinutes(text) {
  const match = String(text || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

/**
 * Evaluates whether `nowMs` falls within configured quiet hours.
 * Supports overnight windows (e.g. `23:00` -> `08:00`) and same-day windows (`12:00` -> `14:00`).
 *
 * @param {{ enabled?: boolean, start?: string, end?: string, timeZone?: string, allowTypes?: string[] } | null | undefined} quietHours
 * @param {number} nowMs
 * @param {string} [eventType]
 * @returns {boolean}
 */
export function isWithinQuietHours(quietHours, nowMs, eventType = '') {
  if (!quietHours || !quietHours.enabled) return false;
  if (
    eventType &&
    Array.isArray(quietHours.allowTypes) &&
    quietHours.allowTypes.includes(eventType)
  ) {
    return false;
  }

  const startMin = parseClockMinutes(quietHours.start || '23:00');
  const endMin = parseClockMinutes(quietHours.end || '08:00');
  if (startMin === null || endMin === null || startMin === endMin) {
    return false;
  }

  const timeZone = quietHours.timeZone || 'Asia/Shanghai';
  let hour;
  let minute;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(nowMs));
    hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  } catch {
    const dt = new Date(nowMs);
    hour = dt.getHours();
    minute = dt.getMinutes();
  }

  const currentMin = hour * 60 + minute;
  if (startMin > endMin) {
    return currentMin >= startMin || currentMin < endMin;
  }
  return currentMin >= startMin && currentMin < endMin;
}

/**
 * Computes exponential backoff delay with bounded jitter.
 * @param {number} attempt
 * @param {readonly number[]} [schedule]
 * @param {() => number} [jitterFn]
 */
export function computeBackoffDelayMs(
  attempt,
  schedule = DEFAULT_RECONNECT_BACKOFF_MS,
  jitterFn = Math.random,
) {
  const list =
    Array.isArray(schedule) && schedule.length > 0 ? schedule : DEFAULT_RECONNECT_BACKOFF_MS;
  const idx = Math.min(Math.max(0, attempt), list.length - 1);
  const base = list[idx];
  const jitter = Math.round(base * 0.2 * Math.max(0, Math.min(1, jitterFn())));
  return base + jitter;
}

/**
 * Strictly matches a resolution signal against a pending notification (P2-15):
 * 1. `clearAll` matches everything.
 * 2. When `signal.notificationId` is present, ONLY match exact `notification.id`.
 * 3. Else when `signal.requestId` is present, ONLY match exact `notification.requestId`.
 * 4. ONLY when BOTH `notificationId` and `requestId` are absent, fall back to `sessionId + type`.
 *
 * @param {{ id?: string, requestId?: string, sessionId?: string, type?: string }} notification
 * @param {{ notificationId?: string, requestId?: string, sessionId?: string, type?: string, clearAll?: boolean }} signal
 * @param {{ graceEventTypes?: Set<string> }} [options]
 * @returns {boolean}
 */
export function matchesResolutionSignal(notification, signal, options = {}) {
  if (!notification || !signal) return false;
  if (signal.clearAll) return true;

  const targetId = String(signal.notificationId || '').trim();
  const targetReq = String(signal.requestId || '').trim();
  const targetSession = String(signal.sessionId || '').trim();
  const targetType = String(signal.type || '').trim();

  if (targetId) {
    return Boolean(notification.id) && notification.id === targetId;
  }
  if (targetReq) {
    return Boolean(notification.requestId) && notification.requestId === targetReq;
  }
  if (targetSession) {
    if (notification.sessionId !== targetSession) return false;
    if (targetType) return notification.type === targetType;
    if (options.graceEventTypes instanceof Set) {
      return options.graceEventTypes.has(notification.type);
    }
    return true;
  }
  return false;
}

/**
 * Reads persisted relay state (`state.local.json`) gracefully (supports v1 & v2 schemas).
 * @param {string} statePath
 */
export async function loadRelayState(statePath) {
  const empty = {
    version: 2,
    hostId: '',
    eventCursor: null,
    recentDedup: [],
    channelDedup: [],
    pendingDeliveries: [],
    updatedAt: null,
  };
  if (!statePath) return empty;
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      version: 2,
      hostId: typeof parsed.hostId === 'string' ? parsed.hostId : '',
      eventCursor: normalizeEventCursor(parsed.eventCursor),
      recentDedup: Array.isArray(parsed.recentDedup) ? parsed.recentDedup : [],
      channelDedup: Array.isArray(parsed.channelDedup) ? parsed.channelDedup : [],
      pendingDeliveries: Array.isArray(parsed.pendingDeliveries) ? parsed.pendingDeliveries : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return empty;
  }
}

/**
 * Atomically writes relay state (`state.local.json`) to disk via same-directory
 * restricted temp file + atomic rename, enforcing `0600` on POSIX.
 *
 * @param {string} statePath
 * @param {Record<string, unknown>} state
 */
export async function saveRelayState(statePath, state) {
  if (!statePath) return;
  const dir = path.dirname(statePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const serialized = `${JSON.stringify({ version: 2, ...state }, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.tmp-state-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  let handle = null;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600);
    }
    await fs.rename(tmpPath, statePath);
    if (process.platform !== 'win32') {
      await fs.chmod(statePath, 0o600).catch(() => {});
    }
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Normalizes a NotificationResponse-like record into a clean internal notification object.
 * Preserves `targetKind` (`'pr' | 'session' | ''`) from `raw.target.kind` (P2-12).
 *
 * @param {Record<string, unknown>} raw
 */
export function normalizeNotificationRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (!type) return null;

  const targetObj = raw.target && typeof raw.target === 'object' ? raw.target : null;
  const rawTargetKind =
    (targetObj && typeof targetObj.kind === 'string' && targetObj.kind.trim().toLowerCase()) ||
    (typeof raw.targetKind === 'string' && raw.targetKind.trim().toLowerCase()) ||
    '';
  const targetKind = rawTargetKind === 'pr' || rawTargetKind === 'session' ? rawTargetKind : '';

  const sessionId =
    (typeof raw.sessionId === 'string' && raw.sessionId.trim()) ||
    (targetObj && typeof targetObj.sessionId === 'string' && targetObj.sessionId.trim()) ||
    '';
  const prUrl =
    (typeof raw.prUrl === 'string' && raw.prUrl.trim()) ||
    (targetObj && typeof targetObj.prUrl === 'string' && targetObj.prUrl.trim()) ||
    '';
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : '';
  const requestId = typeof raw.requestId === 'string' ? raw.requestId.trim() : '';
  const resolvedAt =
    typeof raw.resolvedAt === 'string' && raw.resolvedAt.trim() ? raw.resolvedAt.trim() : null;
  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : '';

  const route =
    typeof raw.route === 'string' && raw.route.trim() ? raw.route.trim() : '';
  const uri = typeof raw.uri === 'string' && raw.uri.trim() ? raw.uri.trim() : '';

  const fallbackLabel = TYPE_ZH_LABELS[type] || type;
  const title =
    (typeof raw.title === 'string' && raw.title.trim()) ||
    (sessionId ? `[${sessionId}] ${fallbackLabel}` : `AO ${fallbackLabel}`);
  const body =
    (typeof raw.body === 'string' && raw.body.trim()) ||
    (type === 'turn_completed'
      ? TURN_COMPLETED_SAFE_BODY
      : projectId
        ? `项目 ${projectId} 有新的 ${fallbackLabel} 待查看`
        : `点击查看 ${fallbackLabel}`);

  const normalized = {
    id,
    type,
    targetKind,
    title,
    body,
    sessionId,
    projectId,
    prUrl,
    requestId,
    resolvedAt,
    createdAt,
  };
  if (route) normalized.route = route;
  if (uri) normalized.uri = uri;
  return normalized;
}

/**
 * Redacts notification text fields before persisting to disk in `pendingDeliveries`.
 * @param {ReturnType<typeof normalizeNotificationRecord>} n
 */
function sanitizeNotificationForPersistence(n) {
  const sanitized = {
    id: n.id,
    type: n.type,
    targetKind: n.targetKind || '',
    title: redactText(n.title),
    body: redactText(n.body),
    sessionId: n.sessionId,
    projectId: n.projectId,
    prUrl: n.prUrl,
    requestId: n.requestId,
    resolvedAt: n.resolvedAt,
    createdAt: n.createdAt,
  };
  if (n.route) sanitized.route = redactText(n.route);
  if (n.uri) sanitized.uri = redactText(n.uri);
  return sanitized;
}

/**
 * Normalizes a session status / activity string into a canonical underscore token.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeStateToken(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Validates that a session ID can safely appear in a single `/sessions/<id>` route segment.
 * @param {string} sessionId
 * @returns {boolean}
 */
function isSafeSessionRouteSegment(sessionId) {
  if (typeof sessionId !== 'string') return false;
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return false;
  }
  return true;
}

/**
 * Classifies a session-like SSE record into a canonical lifecycle bucket:
 * `'active' | 'idle' | 'waiting_input' | 'terminated' | null`.
 *
 * Matches Orchestrator 0.15.9 `/api/v1/events` (`session_updated` with
 * `payload.activity: "active" | "idle" | "exited" | "waiting_input"`) as well as
 * `status` / `state` / `controller` / `activity.state` / `displayStatus` shapes.
 *
 * @param {Record<string, any> | null | undefined} record
 * @param {Record<string, any> | null | undefined} [envelope]
 * @returns {'active' | 'idle' | 'waiting_input' | 'terminated' | null}
 */
export function classifySessionLifecycleState(record, envelope = null) {
  const src = record && typeof record === 'object' ? record : {};
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  if (src.isTerminated === true || env.isTerminated === true) {
    return 'terminated';
  }

  const rawActivity =
    typeof src.activity === 'string'
      ? src.activity
      : src.activity && typeof src.activity === 'object' && typeof src.activity.state === 'string'
        ? src.activity.state
        : typeof env.activity === 'string'
          ? env.activity
          : env.activity && typeof env.activity === 'object' && typeof env.activity.state === 'string'
            ? env.activity.state
            : '';

  const rawStatus =
    (typeof src.status === 'string' && src.status) ||
    (typeof env.status === 'string' && env.status) ||
    '';
  const rawTurnState =
    (src.turn && typeof src.turn === 'object' && typeof src.turn.state === 'string'
      ? src.turn.state
      : '') ||
    (env.turn && typeof env.turn === 'object' && typeof env.turn.state === 'string'
      ? env.turn.state
      : '');
  const rawState =
    (typeof src.state === 'string' && src.state) ||
    (typeof env.state === 'string' && env.state) ||
    '';
  const rawController =
    (typeof src.controller === 'string' && src.controller) ||
    (typeof env.controller === 'string' && env.controller) ||
    '';
  const rawDisplayStatus =
    (typeof src.displayStatus === 'string' && src.displayStatus) ||
    (typeof env.displayStatus === 'string' && env.displayStatus) ||
    '';

  const primaryTokens = [rawActivity, rawStatus, rawTurnState, rawState]
    .map(normalizeStateToken)
    .filter(Boolean);
  const allTokens = [
    rawActivity,
    rawStatus,
    rawTurnState,
    rawState,
    rawController,
    rawDisplayStatus,
  ]
    .map(normalizeStateToken)
    .filter(Boolean);

  for (const tok of primaryTokens) {
    if (SESSION_TERMINATED_STATES.has(tok)) return 'terminated';
  }
  for (const tok of allTokens) {
    if (SESSION_WAITING_INPUT_STATES.has(tok)) return 'waiting_input';
  }
  for (const tok of allTokens) {
    if (SESSION_ACTIVE_STATES.has(tok)) return 'active';
    if (SESSION_IDLE_STATES.has(tok)) return 'idle';
  }
  return null;
}

/**
 * Extracts normalized session metadata from a session-like SSE record + envelope.
 * @param {Record<string, any>} record
 * @param {Record<string, any>} envelope
 * @param {string} [fallbackSeq]
 */
function extractSessionMeta(record, envelope, fallbackSeq = '') {
  const src = record && typeof record === 'object' ? record : {};
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const sessionId =
    (typeof src.sessionId === 'string' && src.sessionId.trim()) ||
    (typeof src.id === 'string' && src.id.trim()) ||
    (typeof env.sessionId === 'string' && env.sessionId.trim()) ||
    (typeof env.id === 'string' && env.id.trim()) ||
    '';
  const projectId =
    (typeof src.projectId === 'string' && src.projectId.trim()) ||
    (typeof env.projectId === 'string' && env.projectId.trim()) ||
    '';
  const sessionName =
    (typeof src.displayName === 'string' && src.displayName.trim()) ||
    (typeof src.sessionName === 'string' && src.sessionName.trim()) ||
    (typeof src.name === 'string' && src.name.trim()) ||
    (typeof env.displayName === 'string' && env.displayName.trim()) ||
    (typeof env.sessionName === 'string' && env.sessionName.trim()) ||
    (typeof env.name === 'string' && env.name.trim()) ||
    '';
  const turnId =
    (typeof src.turnId === 'string' && src.turnId.trim()) ||
    (src.turn && typeof src.turn === 'object' && typeof src.turn.id === 'string'
      ? src.turn.id.trim()
      : '') ||
    (typeof env.turnId === 'string' && env.turnId.trim()) ||
    (env.turn && typeof env.turn === 'object' && typeof env.turn.id === 'string'
      ? env.turn.id.trim()
      : '') ||
    '';
  const seq =
    (typeof env.seq === 'number' && Number.isFinite(env.seq) ? String(env.seq) : '') ||
    (typeof env.seq === 'string' && env.seq.trim()) ||
    (typeof src.seq === 'number' && Number.isFinite(src.seq) ? String(src.seq) : '') ||
    fallbackSeq ||
    '';
  const createdAt =
    (typeof src.createdAt === 'string' && src.createdAt.trim()) ||
    (typeof env.createdAt === 'string' && env.createdAt.trim()) ||
    '';

  return { sessionId, projectId, sessionName, turnId, seq, createdAt };
}

/**
 * Interprets a parsed SSE frame from either `/api/v1/notifications/stream` or `/api/v1/events`.
 *
 * @param {'notifications' | 'events'} streamKind
 * @param {{ id?: string, event: string, data: string }} frame
 */
export function interpretSseFrame(streamKind, frame) {
  const eventName = String(frame.event || 'message').trim().toLowerCase();
  const safeFrameCursor = normalizeEventCursor(frame.id);
  let parsed = null;
  if (frame.data && frame.data.trim()) {
    try {
      parsed = JSON.parse(frame.data);
    } catch {
      parsed = null;
    }
  }

  // Cursor / replay control events on `/api/v1/events`
  if (eventName === 'cursor') {
    return { kind: 'cursor', cursor: safeFrameCursor };
  }
  if (eventName === 'cursor_reset') {
    const resetCursor =
      normalizeEventCursor(parsed && typeof parsed.after === 'string' ? parsed.after : '') ||
      safeFrameCursor;
    return { kind: 'cursor_reset', cursor: resetCursor };
  }

  const parsedTypeLower =
    parsed && typeof parsed === 'object' && typeof parsed.type === 'string'
      ? parsed.type.trim().toLowerCase()
      : '';
  const effectiveEventName =
    eventName === 'message' && parsedTypeLower ? parsedTypeLower : eventName;
  const hasEmbeddedNotification = Boolean(
    parsed && typeof parsed === 'object' && parsed.notification && typeof parsed.notification === 'object',
  );

  const candidate =
    parsed && typeof parsed === 'object'
      ? hasEmbeddedNotification
        ? parsed.notification
        : parsed.payload && typeof parsed.payload === 'object' && parsed.payload.type
          ? parsed.payload
          : parsed
      : null;

  const isSessionDeletionEvent =
    !hasEmbeddedNotification &&
    (effectiveEventName === 'session_deleted' || effectiveEventName === 'session.deleted');

  const isResolutionEvent =
    !isSessionDeletionEvent &&
    (eventName.includes('resolved') ||
      eventName.includes('dismissed') ||
      eventName.includes('deleted') ||
      eventName.includes('cleared') ||
      (parsed &&
        typeof parsed === 'object' &&
        (parsed.action === 'resolved' ||
          parsed.action === 'deleted' ||
          parsed.action === 'cleared' ||
          parsed.status === 'resolved')) ||
      (candidate &&
        typeof candidate === 'object' &&
        typeof candidate.resolvedAt === 'string' &&
        candidate.resolvedAt.trim().length > 0));

  if (isResolutionEvent) {
    const notificationId =
      (candidate && typeof candidate.id === 'string' && candidate.id.trim()) ||
      (parsed && typeof parsed.notificationId === 'string' && parsed.notificationId.trim()) ||
      (parsed && typeof parsed.id === 'string' && parsed.id.trim()) ||
      '';
    const sessionId =
      (candidate && typeof candidate.sessionId === 'string' && candidate.sessionId.trim()) ||
      (parsed && typeof parsed.sessionId === 'string' && parsed.sessionId.trim()) ||
      '';
    const requestId =
      (candidate && typeof candidate.requestId === 'string' && candidate.requestId.trim()) ||
      (parsed && typeof parsed.requestId === 'string' && parsed.requestId.trim()) ||
      '';
    const type =
      (candidate && typeof candidate.type === 'string' && candidate.type.trim()) ||
      (parsed && typeof parsed.type === 'string' && parsed.type.trim()) ||
      '';
    return {
      kind: 'resolved',
      cursor: safeFrameCursor,
      notificationId,
      sessionId,
      requestId,
      type,
      clearAll: eventName.includes('cleared'),
    };
  }

  // CDC approval / user_input event on `/api/v1/events`
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed.activityKind === 'approval' || parsed.activityKind === 'user_input') &&
    parsed.status !== 'resolved' &&
    parsed.status !== 'completed'
  ) {
    const normalized = normalizeNotificationRecord({
      id: parsed.notificationId || parsed.requestId || parsed.id || '',
      type: 'needs_input',
      targetKind: 'session',
      sessionId: parsed.sessionId || '',
      projectId: parsed.projectId || '',
      requestId: parsed.requestId || '',
      title:
        parsed.summary ||
        (parsed.sessionId ? `[${parsed.sessionId}] 等待工具审批/输入` : '等待工具审批/输入'),
      body: parsed.detail?.summary || parsed.summary || 'Agent 等待人工确认，点击查看并决策',
    });
    if (normalized) {
      return {
        kind: 'notification',
        cursor: safeFrameCursor,
        notification: normalized,
      };
    }
  }

  // Explicit turn-completion events (`turn_completed`, `turn.completed`, `conversation.turn.completed`,
  // or `turn_updated`/`conversation_updated` carrying completed turn state)
  if (parsed && typeof parsed === 'object' && !hasEmbeddedNotification) {
    const inner =
      parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
        ? parsed.payload
        : parsed.session && typeof parsed.session === 'object' && !Array.isArray(parsed.session)
          ? parsed.session
          : parsed;
    const isSnapshot = Boolean(parsed.snapshot === true || parsed.initial === true);

    const isExplicitTurnComplete =
      EXPLICIT_TURN_COMPLETED_EVENTS.has(effectiveEventName) ||
      (TURN_UPDATE_EVENTS.has(effectiveEventName) &&
        normalizeStateToken(
          inner.turn?.state ?? parsed.turn?.state ?? inner.state ?? inner.status ?? parsed.state ?? '',
        ) === 'completed');

    if (isExplicitTurnComplete) {
      const meta = extractSessionMeta(inner, parsed, safeFrameCursor || '');
      if (meta.sessionId) {
        return {
          kind: 'turn_completed',
          cursor: safeFrameCursor,
          isSnapshot,
          turnEvent: {
            ...meta,
            id:
              (typeof parsed.notificationId === 'string' && parsed.notificationId.trim()) ||
              (typeof inner.notificationId === 'string' && inner.notificationId.trim()) ||
              '',
          },
        };
      }
      return { kind: 'ignore', cursor: safeFrameCursor };
    }

    // Session snapshot / lifecycle state updates (`session_updated`, `session.updated`, `session_created`,
    // `session_snapshot`, etc.) -> track per-session state transitions without polluting notification whitelist stats
    if (
      SESSION_SNAPSHOT_EVENTS.has(effectiveEventName) ||
      SESSION_STATE_EVENTS.has(effectiveEventName)
    ) {
      const snapshotMode =
        SESSION_SNAPSHOT_EVENTS.has(effectiveEventName) ||
        isSnapshot ||
        Array.isArray(parsed.sessions) ||
        Array.isArray(parsed.payload?.sessions);
      const rawList = Array.isArray(parsed.sessions)
        ? parsed.sessions
        : Array.isArray(parsed.payload?.sessions)
          ? parsed.payload.sessions
          : [inner];
      const forceTerminated =
        isSessionDeletionEvent ||
        effectiveEventName === 'session_terminated' ||
        effectiveEventName === 'session.terminated';

      const updates = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const meta = extractSessionMeta(item, parsed, safeFrameCursor || '');
        if (!meta.sessionId) continue;
        const state = forceTerminated ? 'terminated' : classifySessionLifecycleState(item, parsed);
        updates.push({
          ...meta,
          state,
        });
      }

      if (updates.length > 0) {
        return {
          kind: 'session_state',
          cursor: safeFrameCursor,
          isSnapshot: snapshotMode,
          updates,
        };
      }
      return { kind: 'ignore', cursor: safeFrameCursor };
    }
  }

  // Full notification payload embedded in the SSE frame
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.type === 'string' &&
    candidate.type.trim()
  ) {
    const normalized = normalizeNotificationRecord(candidate);
    if (normalized) {
      return {
        kind: 'notification',
        cursor: safeFrameCursor,
        notification: normalized,
      };
    }
  }

  // Lightweight change signal -> reconcile via GET /api/v1/notifications?status=unresolved
  if (
    streamKind === 'notifications' ||
    eventName.includes('notification') ||
    eventName.includes('approval') ||
    eventName.includes('needs_input') ||
    eventName.includes('review') ||
    eventName.includes('pr_')
  ) {
    return {
      kind: 'reconcile_hint',
      cursor: safeFrameCursor,
    };
  }

  return { kind: 'ignore', cursor: safeFrameCursor };
}

/**
 * Normalizes an HTTP(S) PR URL for consistent target equality comparison (P2-12).
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
function normalizeComparablePrUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'https:' && protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    if (!/\/(?:pull|pulls|merge_requests)\/\d{1,16}(?:\/|$)/i.test(parsed.pathname)) {
      return '';
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * Merges multiple buffered notifications for the same session into a single summary notification.
 * P2-12: when EVERY merged notification targets the EXACT SAME valid PR (`targetKind === 'pr'`
 * and identical normalized `prUrl`), preserves `targetKind: 'pr'` and `prUrl` so clicking the
 * merged notification still opens that PR directly; mixed targets fall back to `session`.
 *
 * @param {string} sessionId
 * @param {Array<{ notification: ReturnType<typeof normalizeNotificationRecord>, dedupKey: string }>} items
 */
export function mergeSessionNotifications(sessionId, items) {
  if (items.length === 1) {
    return items[0].notification;
  }

  let primary = items[0].notification;
  for (const item of items) {
    const curPrio = NOTIFICATION_PRIORITY[item.notification.type] ?? 0;
    const bestPrio = NOTIFICATION_PRIORITY[primary.type] ?? 0;
    if (curPrio > bestPrio) {
      primary = item.notification;
    }
  }

  const latest = items[items.length - 1].notification;
  const labelPrefix = sessionId && sessionId !== '__global__' ? `[${sessionId}] ` : '[AO] ';
  const title = `${labelPrefix}${items.length} 条新动态待处理`;

  const bulletLines = items.slice(0, 4).map((entry) => {
    const tag = TYPE_ZH_LABELS[entry.notification.type] || entry.notification.type;
    return `• ${tag}：${entry.notification.title}`;
  });
  if (items.length > 4) {
    bulletLines.push(`• 另有 ${items.length - 4} 条同类动态`);
  }

  // P2-12: check whether every notification in this batch points to the exact same PR.
  const firstNormalizedPr =
    items[0].notification.targetKind === 'pr'
      ? normalizeComparablePrUrl(items[0].notification.prUrl)
      : '';
  const allSamePrTarget =
    Boolean(firstNormalizedPr) &&
    items.every(
      (entry) =>
        entry.notification.targetKind === 'pr' &&
        normalizeComparablePrUrl(entry.notification.prUrl) === firstNormalizedPr,
    );

  const resolvedSessionId = sessionId === '__global__' ? primary.sessionId : sessionId;
  const mergedTargetKind = allSamePrTarget
    ? 'pr'
    : resolvedSessionId
      ? 'session'
      : primary.targetKind || '';
  const mergedPrUrl = allSamePrTarget
    ? firstNormalizedPr
    : mergedTargetKind === 'pr'
      ? primary.prUrl || latest.prUrl
      : '';

  return {
    id: latest.id || primary.id,
    type: primary.type,
    targetKind: mergedTargetKind,
    title,
    body: bulletLines.join('\n'),
    sessionId: resolvedSessionId,
    projectId: primary.projectId || latest.projectId,
    prUrl: mergedPrUrl,
    requestId: latest.requestId || primary.requestId,
    resolvedAt: null,
    createdAt: latest.createdAt || primary.createdAt,
    mergedCount: items.length,
    mergedNotificationIds: items.map((i) => i.notification.id).filter(Boolean),
  };
}

/**
 * Determines whether a channel send result represents a COMPLETED delivery on that channel
 * (no retryable target subsets remain).
 * N03: `partial_retryable` (`delivered: false, retryable: true`) MUST return `false` so
 * PushRelayEngine persists and retries ONLY the failed retryable targets!
 *
 * @param {any} result
 */
function isChannelDelivered(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.retryable === true && result.ok !== true) return false;
  if (result.deliveryState === 'partial_retryable' || result.status === 'partial_retryable') {
    return false;
  }
  if (result.ok === true) return true;
  if (result.delivered === true) return true;
  if (result.deliveryState === 'partial_success' || result.status === 'partial_success') {
    return true;
  }
  return false;
}

/**
 * Determines whether a failed channel send result should be retried with exponential backoff.
 * @param {any} result
 */
function isChannelFailureRetryable(result) {
  if (!result || typeof result !== 'object') return true;
  if (result.retryable === true) return true;
  if (result.retryable === false) return false;
  if (typeof result.httpStatus === 'number' && (result.httpStatus === 429 || result.httpStatus >= 500)) {
    return true;
  }
  if (result.code === 'TIMEOUT' || result.code === 'NETWORK_ERROR') return true;
  return false;
}

/**
 * Core push relay engine connecting to Orchestrator `:3011` / HTTPS and dispatching
 * filtered, deduplicated, desk-grace-checked notifications to pluggable notifiers.
 */
export class PushRelayEngine {
  /**
   * @param {{
   *   baseUrl: string,
   *   token: string,
   *   hostId?: string,
   *   notifiers: Array<{ channelId?: string, name?: string, sendNotification: (notification: any) => Promise<any>, isActive?: () => boolean }>,
   *   statePath?: string,
   *   eventWhitelist?: string[],
   *   graceMs?: number,
   *   graceEventTypes?: string[],
   *   sessionDebounceMs?: number,
   *   dedupMaxEntries?: number,
   *   dedupTtlMs?: number,
   *   quietHours?: { enabled?: boolean, start?: string, end?: string, timeZone?: string, allowTypes?: string[] },
   *   sseIdleTimeoutMs?: number,
   *   sseConnectTimeoutMs?: number,
   *   requestTimeoutMs?: number,
   *   sseMaxFrameBytes?: number,
   *   sseMaxBufferBytes?: number,
   *   maxUnresolvedPages?: number,
   *   reconcileOnStart?: boolean,
   *   reconcileDebounceMs?: number,
   *   backoffScheduleMs?: readonly number[],
   *   deliveryBackoffScheduleMs?: readonly number[],
   *   maxDeliveryAttempts?: number,
   *   jitterFn?: () => number,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   *   logger?: ReturnType<typeof createSafeLogger>,
   *   onAuthHalt?: (reason: { code: string, httpStatus?: number, message: string }) => void,
   * }} options
   */
  constructor(options) {
    if (!options) throw new Error('PushRelayEngine 缺少配置选项');
    const safeUrl = assertSafeOrchestratorUrl(options.baseUrl);
    const token = String(options.token || '').trim();
    if (!token) {
      throw new Error('PushRelayEngine 缺少 Orchestrator 设备令牌 (token)');
    }

    this.baseUrl = safeUrl.baseUrl;
    this.token = token;
    this.hostId =
      options.hostId !== undefined && options.hostId !== null && options.hostId !== ''
        ? assertValidHostId(options.hostId, 'PushRelayEngine.hostId')
        : '';
    this.notifiers = Array.isArray(options.notifiers) ? options.notifiers : [];
    /** @type {Array<() => Promise<void> | void>} */
    this._stopHooks = [];
    /** @type {any} */
    this.tokenSyncServer = null;
    this.statePath = options.statePath || '';
    this._saveStateFn =
      typeof options.saveStateFn === 'function' ? options.saveStateFn : saveRelayState;
    this._loadStateFn =
      typeof options.loadStateFn === 'function' ? options.loadStateFn : loadRelayState;
    this.maxRateLimitCooldownMs =
      typeof options.maxRateLimitCooldownMs === 'number' && options.maxRateLimitCooldownMs > 0
        ? Math.trunc(options.maxRateLimitCooldownMs)
        : DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS;
    this.pendingQueueWarnThreshold =
      Number.isInteger(options.pendingQueueWarnThreshold) && options.pendingQueueWarnThreshold > 0
        ? options.pendingQueueWarnThreshold
        : DEFAULT_PENDING_QUEUE_WARN_THRESHOLD;

    const filterOpt =
      options.filter && typeof options.filter === 'object' ? options.filter : null;
    const rawWhitelist =
      Array.isArray(filterOpt?.events) && filterOpt.events.length > 0
        ? filterOpt.events
        : Array.isArray(options.eventWhitelist) && options.eventWhitelist.length > 0
          ? options.eventWhitelist
          : DEFAULT_EVENT_WHITELIST;
    this.eventWhitelist = new Set(
      rawWhitelist
        .map((e) => (typeof e === 'string' ? e.trim() : ''))
        .filter(Boolean),
    );
    if (this.eventWhitelist.size === 0) {
      for (const defEvent of DEFAULT_EVENT_WHITELIST) {
        this.eventWhitelist.add(defEvent);
      }
    }

    const explicitTurnFlag =
      typeof filterOpt?.notifyOnTurnComplete === 'boolean'
        ? filterOpt.notifyOnTurnComplete
        : typeof options.notifyOnTurnComplete === 'boolean'
          ? options.notifyOnTurnComplete
          : null;
    if (explicitTurnFlag === true) {
      this.notifyOnTurnComplete = true;
      this.eventWhitelist.add('turn_completed');
    } else if (explicitTurnFlag === false) {
      this.notifyOnTurnComplete = false;
      this.eventWhitelist.delete('turn_completed');
    } else {
      this.notifyOnTurnComplete = this.eventWhitelist.has('turn_completed');
    }

    this.sessionStateMaxEntries =
      Number.isInteger(options.sessionStateMaxEntries) && options.sessionStateMaxEntries > 0
        ? options.sessionStateMaxEntries
        : DEFAULT_SESSION_STATE_MAX_ENTRIES;
    this.turnCompleteConflictWindowMs =
      typeof options.turnCompleteConflictWindowMs === 'number' &&
      options.turnCompleteConflictWindowMs >= 0
        ? options.turnCompleteConflictWindowMs
        : null;
    this.turnCompleteMaxEventAgeMs =
      typeof options.turnCompleteMaxEventAgeMs === 'number' &&
      options.turnCompleteMaxEventAgeMs >= 0
        ? options.turnCompleteMaxEventAgeMs
        : DEFAULT_TURN_COMPLETE_MAX_EVENT_AGE_MS;
    this.graceMs =
      typeof options.graceMs === 'number' && options.graceMs >= 0
        ? options.graceMs
        : DEFAULT_GRACE_MS;
    this.graceEventTypes = new Set(
      Array.isArray(options.graceEventTypes)
        ? options.graceEventTypes
        : DEFAULT_GRACE_EVENT_TYPES,
    );
    this.sessionDebounceMs =
      typeof options.sessionDebounceMs === 'number' && options.sessionDebounceMs >= 0
        ? options.sessionDebounceMs
        : DEFAULT_SESSION_DEBOUNCE_MS;
    this.quietHours = options.quietHours || null;
    this.sseIdleTimeoutMs =
      typeof options.sseIdleTimeoutMs === 'number' && options.sseIdleTimeoutMs >= 0
        ? options.sseIdleTimeoutMs
        : DEFAULT_SSE_IDLE_TIMEOUT_MS;
    this.sseConnectTimeoutMs =
      typeof options.sseConnectTimeoutMs === 'number' && options.sseConnectTimeoutMs >= 0
        ? options.sseConnectTimeoutMs
        : DEFAULT_SSE_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs =
      typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.sseMaxFrameBytes =
      typeof options.sseMaxFrameBytes === 'number' && options.sseMaxFrameBytes > 0
        ? Math.trunc(options.sseMaxFrameBytes)
        : DEFAULT_SSE_MAX_FRAME_BYTES;
    this.sseMaxBufferBytes =
      typeof options.sseMaxBufferBytes === 'number' && options.sseMaxBufferBytes > 0
        ? Math.trunc(options.sseMaxBufferBytes)
        : DEFAULT_SSE_MAX_BUFFER_BYTES;
    this.maxUnresolvedPages =
      Number.isInteger(options.maxUnresolvedPages) && options.maxUnresolvedPages > 0
        ? options.maxUnresolvedPages
        : DEFAULT_MAX_UNRESOLVED_PAGES;
    this.reconcileOnStart = options.reconcileOnStart !== false;
    this.reconcileDebounceMs =
      typeof options.reconcileDebounceMs === 'number' && options.reconcileDebounceMs >= 0
        ? options.reconcileDebounceMs
        : 150;
    this.backoffScheduleMs = options.backoffScheduleMs || DEFAULT_RECONNECT_BACKOFF_MS;
    this.deliveryBackoffScheduleMs =
      options.deliveryBackoffScheduleMs || DEFAULT_DELIVERY_BACKOFF_MS;
    this.maxDeliveryAttempts =
      Number.isInteger(options.maxDeliveryAttempts) && options.maxDeliveryAttempts > 0
        ? options.maxDeliveryAttempts
        : DEFAULT_MAX_DELIVERY_ATTEMPTS;
    this.jitterFn = typeof options.jitterFn === 'function' ? options.jitterFn : Math.random;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.logger = options.logger || createSafeLogger({ knownSecrets: [this.token] });
    this.logger.addSecret?.(this.token);
    this.onAuthHalt = typeof options.onAuthHalt === 'function' ? options.onAuthHalt : null;

    const dedupMax = options.dedupMaxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES;
    const dedupTtl = options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;

    this.dedupCache = new BoundedLruCache({
      maxEntries: dedupMax,
      ttlMs: dedupTtl,
      nowFn: this.nowFn,
    });
    this.channelDedupCache = new BoundedLruCache({
      maxEntries: Math.max(dedupMax * 2, PERSISTED_CHANNEL_DEDUP_LIMIT),
      ttlMs: dedupTtl,
      nowFn: this.nowFn,
    });

    this.eventCursor = null;
    this.stopped = true;
    this.authHalted = false;
    this.authHaltReason = null;
    this.rateLimitUntilMs = 0;

    this._runGeneration = 0;
    /** @type {AbortController | null} */
    this._lifecycleController = null;
    this._runningLoops = [];
    /** @type {Set<Promise<unknown>>} */
    this._inFlightTasks = new Set();

    // Monotonic counters for versioned grace entries & race-free reconcile ordering (P1-11)
    this._entryVersionSeq = 0;
    this._ingestSeq = 0;

    /**
     * @type {Map<string, {
     *   notification: ReturnType<typeof normalizeNotificationRecord>,
     *   dedupKey: string,
     *   version: number,
     *   state: 'waiting_grace' | 'rechecking' | 'cancelled',
     *   ingestSeq: number,
     *   createdAt: number,
     *   timer: ReturnType<typeof setTimeout> | null,
     * }>}
     */
    this._pendingGrace = new Map();

    /**
     * @type {Map<string, {
     *   items: Array<{ notification: any, dedupKey: string, ingestSeq: number }>,
     *   createdAt: number,
     *   timer: ReturnType<typeof setTimeout>,
     * }>}
     */
    this._pendingSessionBatches = new Map();

    /**
     * Durable pending deliveries awaiting channel confirmation or retry (P1-09, N03).
     * @type {Map<string, {
     *   deliveryId: string,
     *   stage: 'ready' | 'deferred',
     *   sessionKey: string,
     *   items: Array<{ dedupKey: string, notification: any, ingestSeq?: number }>,
     *   succeededChannels: string[],
     *   partialDeliveredChannels: string[],
     *   channelRetryTargets: Record<string, { tokenHashes: string[] }>,
     *   attempts: number,
     *   nextRetryAt: number | null,
     *   createdAt: number,
     *   inFlight: boolean,
     *   countedDispatched: boolean,
     * }>}
     */
    this._pendingDeliveries = new Map();

    /**
     * Bounded cancellation tombstones (`key -> { seq, ts }`) covering item-level (`id:`, `req:`, `dedup:`)
     * AND session-level (`sessType:`, `sessGrace:`) signals so late HTTP snapshots cannot resurrect
     * notifications resolved while a fetch was in flight (P1-11).
     * @type {Map<string, { seq: number, ts: number }>}
     */
    this._tombstones = new Map();
    /** @type {{ seq: number, ts: number } | null} */
    this._clearAllTombstone = null;

    /**
     * Bounded LRU session lifecycle tracker (`sessionId -> state entry`, default max 500 sessions)
     * used to detect true observed `active -> idle` turn completions without unbounded memory growth.
     * @type {Map<string, {
     *   state: 'active' | 'idle' | 'waiting_input' | 'terminated' | null,
     *   projectId: string,
     *   sessionName: string,
     *   updatedAt: number,
     *   lastActiveAt: number | null,
     *   lastTurnCompletedAt: number | null,
     *   turnCount: number,
     * }>}
     */
    this._sessionStates = new Map();

    /**
     * Bounded LRU map recording the most recent `needs_input` queue/dispatch timestamp per session
     * so lower-priority `turn_completed` events do not double-disturb within the debounce window.
     * @type {Map<string, number>}
     */
    this._recentNeedsInputBySession = new Map();

    // Due grace recheck coalescer (P2-18)
    /** @type {Map<string, number>} */
    this._dueGraceQueue = new Map();
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._dueGraceBatchTimer = null;
    /** @type {Promise<void> | null} */
    this._graceRecheckInFlight = null;

    // Unified shared in-flight unresolved snapshot & reconcile/identity state (P1-05, P1-10, P2-18, N04)
    /** @type {{ promise: Promise<any>, snapshotStartSeq: number, startCursor: string, generation: number } | null} */
    this._sharedUnresolvedSnapshotInFlight = null;
    /** @type {Promise<any> | null} */
    this._reconcileInFlight = null;
    /** @type {string | null} */
    this._pendingReconcileReason = null;
    /** @type {string} */
    this._unresolvedResumeCursor = '';
    /** @type {Set<string>} */
    this._unresolvedContinuationSeenCursors = new Set();
    /** @type {Promise<any> | null} */
    this._identityCheckInFlight = null;
    this._startupIdentityVerified = false;
    this._verifiedIdentityGeneration = -1;
    this._startupReconcileOwed = false;

    // Lifecycle & idempotent stop state (N02)
    this._hasActiveLifecycle = false;
    this._stoppedAndFlushed = true;
    this._stateLoadedFromDisk = false;
    /** @type {Promise<void> | null} */
    this._stopInFlight = null;

    /** @type {Map<string, AbortController>} */
    this._streamControllers = new Map();
    /** @type {Set<{ timer: ReturnType<typeof setTimeout>, resolve: () => void, cleanup: () => void }>} */
    this._activeSleeps = new Set();
    /** @type {Set<ReturnType<typeof setTimeout>>} */
    this._deliveryRetryTimers = new Set();
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._reconcileHintTimer = null;

    // Single-flight coalesced state persistence without unbounded waiter accumulation (P1-09, P2-08)
    this._stateVersion = 0;
    this._persistedVersion = 0;
    /** @type {Promise<void> | null} */
    this._persistInFlight = null;
    /** @type {Set<{ targetVersion: number, resolve: () => void, reject: (err: unknown) => void }>} */
    this._persistWaiters = new Set();
    /** @type {unknown} */
    this._lastPersistError = null;
    this._lastPendingQueueWarnCount = 0;

    this.stats = {
      received: 0,
      filteredWhitelist: 0,
      suppressedQuietHours: 0,
      suppressedDuplicate: 0,
      suppressedResolvedDuringGrace: 0,
      suppressedResolvedOnRecheck: 0,
      mergedEvents: 0,
      dispatched: 0,
      dispatchFailures: 0,
      deliveryRetries: 0,
      recoveredDeliveries: 0,
      reconciliations: 0,
      reconnects: 0,
      identityChecks: 0,
      authHalts: 0,
      rateLimitCooldowns: 0,
      sseFrameOverflows: 0,
      persistFailures: 0,
      pendingQueueHighWaterWarnings: 0,
      turnCompletedEmitted: 0,
      suppressedTurnCompletedDisabled: 0,
      suppressedTurnCompletedByNeedsInput: 0,
      suppressedTurnCompletedStale: 0,
    };
  }

  /**
   * Current count of tracked sessions in the bounded LRU session state table.
   */
  get sessionStateSize() {
    return this._sessionStates.size;
  }

  /**
   * Tracks an async background task so `stop()` can cleanly await all in-flight work (P2-06).
   * @template T
   * @param {Promise<T>} promise
   * @returns {Promise<T>}
   */
  _trackTask(promise) {
    this._inFlightTasks.add(promise);
    const cleanup = () => {
      this._inFlightTasks.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Creates a child AbortController linked to both the engine lifecycle signal and a request timeout (P2-06).
   * @param {number} timeoutMs
   */
  _createRequestSignal(timeoutMs) {
    const controller = new AbortController();
    let timedOut = false;
    const parentSignal = this._lifecycleController?.signal || null;

    const onParentAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(parentSignal?.reason || new Error('Engine stopped'));
      }
    };

    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    if (timeoutMs > 0 && !controller.signal.aborted) {
      timer = setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) {
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    };

    return {
      controller,
      signal: controller.signal,
      cleanup,
      isTimedOut: () => timedOut,
    };
  }

  /**
   * Computes stable channel identifiers for active notifiers (P1-09).
   */
  _getActiveNotifierEntries() {
    const seen = new Map();
    const entries = [];
    for (let i = 0; i < this.notifiers.length; i += 1) {
      const notifier = this.notifiers[i];
      if (!notifier || typeof notifier.sendNotification !== 'function') continue;
      const active = typeof notifier.isActive === 'function' ? notifier.isActive() : true;
      if (!active) continue;
      const baseKey =
        (typeof notifier.channelId === 'string' && notifier.channelId.trim()) ||
        (typeof notifier.name === 'string' && notifier.name.trim()) ||
        `notifier_${i}`;
      const count = seen.get(baseKey) || 0;
      seen.set(baseKey, count + 1);
      const key = count === 0 ? baseKey : `${baseKey}#${count}`;
      entries.push({ key, notifier });
    }
    return entries;
  }

  /**
   * Registers an async cleanup hook invoked automatically on `stop()`.
   * @param {() => Promise<void> | void} hook
   */
  addStopHook(hook) {
    if (typeof hook === 'function') {
      this._stopHooks.push(hook);
    }
  }

  /**
   * Hot-mounts or replaces a notifier channel (matched by `channelId`) while the
   * engine is running, immediately activating any deferred pending deliveries.
   *
   * @param {{ channelId?: string, name?: string, sendNotification: Function, isActive?: () => boolean }} notifier
   */
  upsertNotifier(notifier) {
    if (!notifier || typeof notifier.sendNotification !== 'function') return;
    const channelId =
      typeof notifier.channelId === 'string' && notifier.channelId.trim()
        ? notifier.channelId.trim()
        : '';
    if (channelId) {
      const idx = this.notifiers.findIndex((n) => n && n.channelId === channelId);
      if (idx >= 0) {
        this.notifiers[idx] = notifier;
      } else {
        this.notifiers.push(notifier);
      }
    } else if (!this.notifiers.includes(notifier)) {
      this.notifiers.push(notifier);
    }

    const active = typeof notifier.isActive === 'function' ? notifier.isActive() : true;
    if (active) {
      this.triggerDeferredDeliveries();
    }
  }

  /**
   * Schedules immediate dispatch for any pending deliveries that were deferred
   * when zero delivery channels were active (e.g. before the first Push Token synced).
   */
  triggerDeferredDeliveries() {
    if (this.stopped || this.authHalted) return;
    if (this._getActiveNotifierEntries().length === 0) return;
    for (const delivery of this._pendingDeliveries.values()) {
      if (delivery.stage === 'deferred' && !delivery.inFlight && delivery.items.length > 0) {
        delivery.stage = 'ready';
        delivery.nextRetryAt = null;
        this._scheduleDeliveryRetry(delivery, 0);
      }
    }
  }

  /**
   * Halts both SSE loops and reconciliation immediately on revoked credentials or host mismatch (P1-05, P1-12).
   * @param {{ code: string, httpStatus?: number, message: string }} reason
   */
  _haltForAuthFailure(reason) {
    if (this.authHalted) return;
    this.authHalted = true;
    this.authHaltReason = { ...reason, detectedAt: this.nowFn() };
    this.stats.authHalts += 1;
    this.stopped = true;
    this._runGeneration += 1;
    this._verifiedIdentityGeneration = -1;
    this._startupReconcileOwed = false;

    this.logger.error('鉴权或主机身份校验失败，已立即停止全部 SSE 订阅与补偿循环，请重新配对或核验端点', {
      code: reason.code,
      httpStatus: reason.httpStatus || 0,
      hostId: this.hostId || '(none)',
      baseUrl: this.baseUrl,
      detail: redactText(reason.message, [this.token]),
      action: '请运行 node src/cli.mjs pair 重新配对或检查目标地址是否指向正确主机',
    });

    this._abortAllRuntimeActivities();
    // N02: ONLY persist on halt if disk state was already loaded AND mutated during this run,
    // so a startup identity/version failure NEVER overwrites existing pending deliveries on disk!
    if (this._stateLoadedFromDisk && this._stateVersion > this._persistedVersion) {
      this.markStateDirty();
    }

    if (this.onAuthHalt) {
      try {
        this.onAuthHalt(this.authHaltReason);
      } catch {
        // never throw out of halt handler
      }
    }
  }

  /**
   * Applies shared 429 Retry-After cooldown across both SSE streams and reconciliation (P1-12).
   * @param {Response | { headers?: { get?: (name: string) => string | null } }} response
   * @param {number} [fallbackMs]
   * @returns {number}
   */
  _applyRateLimitCooldown(response, fallbackMs = 5000) {
    const now = this.nowFn();
    const headerVal =
      response && response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('retry-after')
        : null;
    const parsedMs = parseRetryAfterMs(headerVal, now, this.maxRateLimitCooldownMs);
    const cooldownMs = parsedMs !== null ? parsedMs : fallbackMs;
    const targetUntil = now + cooldownMs;
    if (targetUntil > this.rateLimitUntilMs) {
      this.rateLimitUntilMs = targetUntil;
    }
    this.stats.rateLimitCooldowns += 1;
    this.logger.warn('服务端返回 HTTP 429 限流，双流与补偿循环进入共享冷却', {
      cooldownMs,
      retryAfterHeader: headerVal || '(none)',
    });
    return cooldownMs;
  }

  /**
   * Returns remaining shared 429 cooldown milliseconds, or 0 if not rate-limited.
   */
  _getRemainingRateLimitMs() {
    const remaining = this.rateLimitUntilMs - this.nowFn();
    return remaining > 0 ? remaining : 0;
  }

  /**
   * Unified pre-dial check enforced before EVERY outbound Orchestrator HTTP dial (P1-12).
   * Throws immediately if stopped/halted or inside shared 429 cooldown.
   *
   * @param {number} [expectedGeneration]
   */
  _assertCanDialOrchestrator(expectedGeneration = this._runGeneration) {
    if (this.stopped || this.authHalted || expectedGeneration !== this._runGeneration) {
      throw new Error('Engine stopped or halted');
    }
    const remaining = this._getRemainingRateLimitMs();
    if (remaining > 0) {
      throw new RateLimitCooldownError(remaining);
    }
  }

  /**
   * Runs once when anonymous `/api/v1/identity` FIRST succeeds for the current generation:
   * 1. P1-05: arms any disk-restored grace recheck timers that were held back prior to identity proof.
   * 2. N04: executes owed startup unresolved reconciliation if initial startup probe had transiently failed.
   *
   * @param {number} generation
   * @param {string} triggerReason
   */
  _onFirstGenerationIdentityVerified(generation, triggerReason) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
    if (this._verifiedIdentityGeneration !== generation) return;

    this._armDeferredRestoredGraceTimers(generation);

    // N04: if startup reconciliation is still owed (e.g. initial startup probe failed transiently),
    // immediately backfill existing pre-startup unresolved notifications!
    if (this._startupReconcileOwed && triggerReason !== 'startup') {
      void this.reconcileUnresolved('startup_after_identity').catch((err) => {
        if (!this.stopped) {
          this.logger.warn('首次身份核验后的启动补偿核对失败', { error: err });
        }
      });
    }
  }

  /**
   * Anonymous `GET /api/v1/identity` check executed BEFORE any Bearer request on startup
   * and every reconnect (P1-05, P1-12).
   * Halts engine immediately on HTTP 401/403/421, `apiVersion !== 1`, missing/invalid `hostId`,
   * or `hostId` mismatch. Respects shared 429 cooldown before dialing.
   *
   * @param {string} [reason]
   * @returns {Promise<{ hostId: string, apiVersion: number }>}
   */
  verifyRemoteIdentity(reason = 'connect') {
    if (this._identityCheckInFlight) {
      return this._identityCheckInFlight;
    }

    const generation = this._runGeneration;
    try {
      this._assertCanDialOrchestrator(generation);
    } catch (err) {
      return Promise.reject(err);
    }

    const promise = this._trackTask(
      (async () => {
        const identityUrl = `${this.baseUrl}/api/v1/identity`;
        assertSafeOrchestratorUrl(identityUrl);
        // Re-check shared cooldown / halt right before dialing
        this._assertCanDialOrchestrator(generation);
        this.stats.identityChecks += 1;

        const req = this._createRequestSignal(this.requestTimeoutMs);
        try {
          const res = await this.fetchImpl(identityUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: req.signal,
            // Strictly anonymous: NEVER send Authorization / Bearer token during identity preflight!
            headers: { Accept: 'application/json' },
          });

          if (res.status >= 300 && res.status < 400) {
            throw new Error(`SECURITY_BLOCKED_REDIRECT: /api/v1/identity 拒绝跟随 ${res.status} 重定向`);
          }
          // P1-12: anonymous /api/v1/identity rejected with 401/403/421 -> halt immediately for manual review!
          if (res.status === 401 || res.status === 403 || res.status === 421) {
            const code =
              res.status === 421 ? 'HOST_MISMATCH_421' : `IDENTITY_REJECTED_${res.status}`;
            const err = new SecurityError(
              code,
              `匿名端点 /api/v1/identity 返回 HTTP ${res.status}，已立即停流等待人工复核目标端点配置`,
              { httpStatus: res.status },
            );
            if (generation === this._runGeneration) {
              this._haltForAuthFailure({
                code: err.code,
                httpStatus: res.status,
                message: err.message,
              });
            }
            throw err;
          }
          if (res.status === 429) {
            this._applyRateLimitCooldown(res);
            const err = new Error('HTTP 429 on /api/v1/identity');
            /** @type {any} */ (err).httpStatus = 429;
            throw err;
          }
          if (!res.ok) {
            const err = new Error(`HTTP ${res.status} on anonymous /api/v1/identity (${reason})`);
            /** @type {any} */ (err).httpStatus = res.status;
            throw err;
          }

          const body = await res.json();
          const remoteHostId = typeof body?.hostId === 'string' ? body.hostId.trim() : '';
          const apiVersion = body?.apiVersion;

          if (apiVersion !== 1) {
            const err = new SecurityError(
              'UNSUPPORTED_API_VERSION',
              `目标端点 /api/v1/identity 返回不支持的 apiVersion=${String(apiVersion)}（要求 === 1），已拒绝发送凭据`,
              { apiVersion },
            );
            if (generation === this._runGeneration) {
              this._haltForAuthFailure({
                code: err.code,
                httpStatus: res.status,
                message: err.message,
              });
            }
            throw err;
          }

          if (!isValidHostId(remoteHostId)) {
            const err = new SecurityError(
              'INVALID_REMOTE_IDENTITY',
              '目标端点 /api/v1/identity 缺少合法 hostId，已拒绝发送凭据',
            );
            if (generation === this._runGeneration) {
              this._haltForAuthFailure({
                code: err.code,
                httpStatus: res.status,
                message: err.message,
              });
            }
            throw err;
          }

          if (this.hostId && remoteHostId !== this.hostId) {
            const err = new SecurityError(
              'HOST_IDENTITY_MISMATCH',
              `目标主机身份不匹配（期望 ${this.hostId}，实际 ${remoteHostId}），可能发生 DHCP 换机或端点错绑，已停止发送设备令牌`,
              { expectedHostId: this.hostId, actualHostId: remoteHostId },
            );
            if (generation === this._runGeneration) {
              this._haltForAuthFailure({
                code: err.code,
                httpStatus: res.status,
                message: err.message,
              });
            }
            throw err;
          }

          if (!this.stopped && !this.authHalted && generation === this._runGeneration) {
            const firstForGeneration = this._verifiedIdentityGeneration !== generation;
            this._verifiedIdentityGeneration = generation;
            this._startupIdentityVerified = true;
            if (firstForGeneration) {
              queueMicrotask(() => {
                this._onFirstGenerationIdentityVerified(generation, reason);
              });
            }
          }

          return { hostId: remoteHostId, apiVersion: 1 };
        } finally {
          req.cleanup();
        }
      })(),
    ).finally(() => {
      if (this._identityCheckInFlight === promise) {
        this._identityCheckInFlight = null;
      }
    });

    this._identityCheckInFlight = promise;
    return promise;
  }

  /**
   * Starts the relay engine:
   * 1. N02: Loads ENTIRE persisted state (cursor, dedup, per-channel dedup, AND ALL `pendingDeliveries`)
   *    into memory FIRST so an identity/version halt can NEVER overwrite disk with an empty queue.
   * 2. P1-05: Performs anonymous `GET /api/v1/identity` BEFORE any Bearer request (and holds back
   *    disk-restored grace recheck timers until identity succeeds in the current generation!).
   * 3. N04: Records owed startup reconciliation and completes it on first verified identity.
   * 4. Starts both SSE subscription loops.
   */
  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.authHalted = false;
    this.authHaltReason = null;
    this._startupIdentityVerified = false;
    this._verifiedIdentityGeneration = -1;
    this._startupReconcileOwed = Boolean(this.reconcileOnStart);
    this._unresolvedResumeCursor = '';
    this._unresolvedContinuationSeenCursors.clear();
    this._hasActiveLifecycle = true;
    this._stoppedAndFlushed = false;
    this._stateLoadedFromDisk = false;
    this._lastPersistError = null;
    this._runGeneration += 1;
    const generation = this._runGeneration;
    this._lifecycleController = new AbortController();

    let saved;
    try {
      saved = await this._loadStateFn(this.statePath);
    } catch (err) {
      if (this.stopped || generation !== this._runGeneration) return;
      this.stopped = true;
      this._hasActiveLifecycle = false;
      this._stoppedAndFlushed = true;
      this._stateLoadedFromDisk = false;
      throw err;
    }
    if (this.stopped || generation !== this._runGeneration) return;

    const sameHost = !this.hostId || !saved?.hostId || saved.hostId === this.hostId;
    if (sameHost) {
      if (saved?.eventCursor) {
        this.eventCursor = saved.eventCursor;
      }
      if (Array.isArray(saved?.recentDedup) && saved.recentDedup.length > 0) {
        this.dedupCache.importEntries(saved.recentDedup);
      }
      if (Array.isArray(saved?.channelDedup) && saved.channelDedup.length > 0) {
        this.channelDedupCache.importEntries(saved.channelDedup);
      }
      // N02: load ALL persisted pending deliveries into memory BEFORE verifying remote identity!
      // Timers are NOT armed yet so ZERO Bearer requests or deliveries run prior to identity gate.
      if (Array.isArray(saved?.pendingDeliveries) && saved.pendingDeliveries.length > 0) {
        this._loadPendingDeliveriesIntoMemory(saved.pendingDeliveries);
      }
    }
    this._stateLoadedFromDisk = true;

    this.logger.info('Push Relay 启动', {
      baseUrl: this.baseUrl,
      hostId: this.hostId || '(auto)',
      eventCursor: this.eventCursor || 'latest',
      whitelist: Array.from(this.eventWhitelist),
      notifyOnTurnComplete: this.notifyOnTurnComplete,
      graceMs: this.graceMs,
      sessionDebounceMs: this.sessionDebounceMs,
    });

    // P1-05: anonymous identity verification BEFORE any Bearer-authenticated request.
    try {
      await this.verifyRemoteIdentity('startup');
      if (this.stopped || generation !== this._runGeneration) return;
    } catch (err) {
      if (err instanceof SecurityError || this.authHalted) {
        // Hard mismatch, invalid version, or 401/403/421: refuse to send credentials and stop cleanly
        // WITHOUT overwriting existing disk pending deliveries (N02).
        throw err;
      }
      if (this.stopped || generation !== this._runGeneration) return;
      // Transient startup network/5xx/429 failure: do NOT send Bearer yet; SSE loops will retry identity
      // and complete owed startup reconciliation & restored grace rechecks once verified (P1-05, N04).
      this.logger.warn('启动匿名身份探测暂时失败，将在重连前继续核验（暂不发送凭据）', {
        error: err,
      });
    }

    if (this.stopped || generation !== this._runGeneration) return;

    // Activate already-past-grace restored deliveries (push/webhook only, no Orchestrator Bearer).
    this._activateRestoredReadyDeliveries(generation);
    // P1-05: ONLY arm disk-restored grace recheck timers once current generation identity is verified!
    if (this._verifiedIdentityGeneration === generation) {
      this._armDeferredRestoredGraceTimers(generation);
    }

    if (this.stopped || generation !== this._runGeneration) return;

    if (this._startupReconcileOwed && this._verifiedIdentityGeneration === generation) {
      await this.reconcileUnresolved('startup').catch((err) => {
        if (!this.stopped) {
          this.logger.warn('启动未解决通知补偿核对失败', { error: err });
        }
      });
    }

    if (this.stopped || generation !== this._runGeneration) return;

    const notifLoop = this._runSseLoop('notifications', generation);
    const eventsLoop = this._runSseLoop('events', generation);
    this._runningLoops = [notifLoop, eventsLoop];
  }

  /**
   * Phase 1 of recovery (N02): loads persisted unfinished deliveries into in-memory structures
   * WITHOUT starting any timers or network requests. Safe to run BEFORE `verifyRemoteIdentity()`.
   * @param {Array<any>} records
   */
  _loadPendingDeliveriesIntoMemory(records) {
    const now = this.nowFn();
    for (const rec of records) {
      if (!rec || typeof rec !== 'object' || !Array.isArray(rec.items) || rec.items.length === 0) {
        continue;
      }
      const normalizedItems = [];
      for (const rawItem of rec.items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const notif = normalizeNotificationRecord(rawItem.notification);
        if (!notif) continue;
        const dedupKey =
          typeof rawItem.dedupKey === 'string' && rawItem.dedupKey.trim()
            ? rawItem.dedupKey.trim()
            : computeNotificationDedupKey(notif, this.hostId);
        if (this.dedupCache.has(dedupKey)) continue;
        normalizedItems.push({ dedupKey, notification: notif, ingestSeq: ++this._ingestSeq });
      }
      if (normalizedItems.length === 0) continue;

      const stage = rec.stage;
      if (
        stage === 'grace' &&
        normalizedItems.length === 1 &&
        this.graceEventTypes.has(normalizedItems[0].notification.type)
      ) {
        const { dedupKey, notification, ingestSeq } = normalizedItems[0];
        if (this._isAlreadyTracked(dedupKey)) continue;
        const entry = {
          notification,
          dedupKey,
          version: ++this._entryVersionSeq,
          state: /** @type {'waiting_grace'} */ ('waiting_grace'),
          ingestSeq,
          createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : now,
          timer: null,
          restoredPendingTimer: true,
        };
        this._pendingGrace.set(dedupKey, entry);
        this.stats.recoveredDeliveries += 1;
        continue;
      }

      const deliveryId =
        typeof rec.deliveryId === 'string' && rec.deliveryId.trim()
          ? rec.deliveryId.trim()
          : `dlv-${crypto.randomBytes(6).toString('hex')}`;
      if (this._pendingDeliveries.has(deliveryId)) continue;

      const succeededChannels = Array.isArray(rec.succeededChannels)
        ? rec.succeededChannels.filter((c) => typeof c === 'string' && c.trim())
        : [];
      const partialDeliveredChannels = Array.isArray(rec.partialDeliveredChannels)
        ? rec.partialDeliveredChannels.filter((c) => typeof c === 'string' && c.trim())
        : [];
      /** @type {Record<string, { tokenHashes: string[] }>} */
      const channelRetryTargets = {};
      if (rec.channelRetryTargets && typeof rec.channelRetryTargets === 'object') {
        for (const [chKey, targetVal] of Object.entries(rec.channelRetryTargets)) {
          const rawHashes = Array.isArray(targetVal?.tokenHashes) ? targetVal.tokenHashes : [];
          const cleanHashes = rawHashes.filter((h) => typeof h === 'string' && h.trim());
          if (cleanHashes.length > 0) {
            channelRetryTargets[chKey] = { tokenHashes: cleanHashes };
          }
        }
      }
      const nextRetryAt =
        typeof rec.nextRetryAt === 'number' && Number.isFinite(rec.nextRetryAt)
          ? rec.nextRetryAt
          : null;
      const delivery = {
        deliveryId,
        stage: /** @type {'ready'} */ ('ready'),
        sessionKey:
          typeof rec.sessionKey === 'string' && rec.sessionKey
            ? rec.sessionKey
            : normalizedItems[0].notification.sessionId || '__global__',
        items: normalizedItems,
        succeededChannels,
        partialDeliveredChannels,
        channelRetryTargets,
        attempts: Number.isInteger(rec.attempts) && rec.attempts >= 0 ? rec.attempts : 0,
        nextRetryAt,
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : now,
        inFlight: false,
        countedDispatched: succeededChannels.length > 0 || partialDeliveredChannels.length > 0,
        restoredPendingSchedule: true,
      };
      this._pendingDeliveries.set(deliveryId, delivery);
      this.stats.recoveredDeliveries += 1;
    }
  }

  /**
   * Arms retry timers for already-past-grace restored deliveries (no Orchestrator Bearer).
   * @param {number} generation
   */
  _activateRestoredReadyDeliveries(generation) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
    const now = this.nowFn();
    for (const delivery of this._pendingDeliveries.values()) {
      if (!delivery.restoredPendingSchedule) continue;
      delivery.restoredPendingSchedule = false;
      const delayMs = delivery.nextRetryAt !== null ? Math.max(0, delivery.nextRetryAt - now) : 0;
      this._scheduleDeliveryRetry(delivery, delayMs);
    }
  }

  /**
   * P1-05: arms restored grace recheck timers ONLY AFTER anonymous `/api/v1/identity`
   * has succeeded for `generation`, guaranteeing zero Bearer requests prior to verification.
   * @param {number} generation
   */
  _armDeferredRestoredGraceTimers(generation) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
    if (this._verifiedIdentityGeneration !== generation) return;
    for (const [dedupKey, entry] of this._pendingGrace.entries()) {
      if (entry.state !== 'waiting_grace' || entry.timer || !entry.restoredPendingTimer) continue;
      entry.restoredPendingTimer = false;
      entry.timer = setTimeout(() => {
        this._queueGraceRecheck(dedupKey, entry.version);
      }, Math.min(this.graceMs, 50));
    }
  }

  /**
   * Aborts all active streams, lifecycle requests, sleeps, and pending timers.
   */
  _abortAllRuntimeActivities() {
    if (this._lifecycleController && !this._lifecycleController.signal.aborted) {
      this._lifecycleController.abort(new Error('Engine stopped'));
    }

    for (const controller of this._streamControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    this._streamControllers.clear();

    // P1-14: immediately clear AND resolve all active backoff sleeps so stop() never hangs.
    for (const sleepEntry of Array.from(this._activeSleeps)) {
      clearTimeout(sleepEntry.timer);
      sleepEntry.cleanup();
      this._activeSleeps.delete(sleepEntry);
      sleepEntry.resolve();
    }

    for (const timer of this._deliveryRetryTimers) {
      clearTimeout(timer);
    }
    this._deliveryRetryTimers.clear();

    if (this._reconcileHintTimer) {
      clearTimeout(this._reconcileHintTimer);
      this._reconcileHintTimer = null;
    }

    this._dueGraceQueue.clear();
    if (this._dueGraceBatchTimer) {
      clearTimeout(this._dueGraceBatchTimer);
      this._dueGraceBatchTimer = null;
    }
    this._pendingReconcileReason = null;

    for (const entry of this._pendingGrace.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }

    for (const batch of this._pendingSessionBatches.values()) {
      clearTimeout(batch.timer);
    }
  }

  /**
   * Gracefully & idempotently stops SSE streams, aborts in-flight requests/sleeps/channels,
   * awaits all loops and in-flight tasks, and persists the final consistent state snapshot ONCE.
   * N02: repeated `stop()` calls after draining are strict no-ops and NEVER overwrite the
   * persisted state file with cleared in-memory queues!
   */
  stop() {
    if (this._stopInFlight) {
      return this._stopInFlight;
    }

    // N02: idempotent short-circuit once already stopped, drained, and flushed (or never started/mutated)
    if (
      this.stopped &&
      this._stoppedAndFlushed &&
      this._runningLoops.length === 0 &&
      this._inFlightTasks.size === 0 &&
      this._stopHooks.length === 0 &&
      !this._persistInFlight
    ) {
      return Promise.resolve();
    }

    const stopPromise = (async () => {
      const hadActiveRun =
        !this.stopped ||
        this._hasActiveLifecycle ||
        this._runningLoops.length > 0 ||
        this._inFlightTasks.size > 0;

      this.stopped = true;
      this._runGeneration += 1;
      this._verifiedIdentityGeneration = -1;
      this._startupReconcileOwed = false;
      this._unresolvedResumeCursor = '';
      this._unresolvedContinuationSeenCursors.clear();

      this._abortAllRuntimeActivities();

      // Run attached teardown hooks (e.g. LAN TokenSyncServer graceful close)
      if (this._stopHooks.length > 0) {
        const hooks = this._stopHooks.splice(0);
        await Promise.allSettled(hooks.map((fn) => fn()));
      }

      // Wait for both SSE loops and every tracked in-flight task (reconcile, grace recheck, dispatch)
      while (this._runningLoops.length > 0 || this._inFlightTasks.size > 0) {
        const loops = this._runningLoops;
        this._runningLoops = [];
        const tasks = Array.from(this._inFlightTasks);
        await Promise.allSettled([...loops, ...tasks]);
      }

      // N02 / M4-R5: if startup failed identity/version verification before any runtime mutation happened,
      // OR if disk state has NOT finished loading yet (e.g. stop() called concurrently during `await loadRelayState()`),
      // do NOT touch disk so any pre-existing state file (pending deliveries & cursor) remains 100% intact.
      const haltedBeforeAnyRuntimeMutation =
        this.authHalted &&
        !this._startupIdentityVerified &&
        this._stateVersion === 0 &&
        this._persistedVersion === 0;

      const shouldPersistFinal =
        Boolean(this.statePath) &&
        this._stateLoadedFromDisk &&
        !this._stoppedAndFlushed &&
        !haltedBeforeAnyRuntimeMutation &&
        (this._stateVersion > this._persistedVersion || hadActiveRun);

      if (shouldPersistFinal) {
        // Persist final consistent snapshot (still preserving ALL un-dispatched grace/batch/pending items!)
        // P1-09: if persistState fails, do NOT clear in-memory queues or mark `_stoppedAndFlushed`.
        await this.persistState();
      } else if (this._persistInFlight) {
        await this._persistInFlight.catch(() => {});
      }

      // Clear in-memory pending queues ONLY AFTER final snapshot is safely persisted (or skipped cleanly)
      this._pendingGrace.clear();
      this._pendingSessionBatches.clear();
      this._pendingDeliveries.clear();
      this._sessionStates.clear();
      this._recentNeedsInputBySession.clear();
      this._stateLoadedFromDisk = false;
      this._stoppedAndFlushed = true;
      this._hasActiveLifecycle = false;

      if (hadActiveRun) {
        this.logger.info('Push Relay 已优雅停止', {
          eventCursor: this.eventCursor,
          stats: this.stats,
        });
      }
    })().finally(() => {
      if (this._stopInFlight === stopPromise) {
        this._stopInFlight = null;
      }
    });

    this._stopInFlight = stopPromise;
    return stopPromise;
  }

  /**
   * Builds a point-in-time consistent state snapshot for persistence.
   * P1-09: NEVER silently truncates `pendingDeliveries` at 200 entries; emits a throttled
   * high-water warning when exceeding `pendingQueueWarnThreshold` while persisting EVERY item.
   */
  _buildStateSnapshot() {
    const pendingList = [];

    for (const entry of this._pendingGrace.values()) {
      if (entry.state === 'cancelled') continue;
      pendingList.push({
        deliveryId: `grace:${entry.dedupKey}`,
        stage: 'grace',
        sessionKey: entry.notification.sessionId || '__global__',
        items: [
          {
            dedupKey: entry.dedupKey,
            notification: sanitizeNotificationForPersistence(entry.notification),
          },
        ],
        succeededChannels: [],
        partialDeliveredChannels: [],
        channelRetryTargets: {},
        attempts: 0,
        nextRetryAt: null,
        createdAt: entry.createdAt,
      });
    }

    for (const [sessionKey, batch] of this._pendingSessionBatches.entries()) {
      if (batch.items.length === 0) continue;
      pendingList.push({
        deliveryId: `batch:${sessionKey}`,
        stage: 'debounce',
        sessionKey,
        items: batch.items.map((item) => ({
          dedupKey: item.dedupKey,
          notification: sanitizeNotificationForPersistence(item.notification),
        })),
        succeededChannels: [],
        partialDeliveredChannels: [],
        channelRetryTargets: {},
        attempts: 0,
        nextRetryAt: null,
        createdAt: batch.createdAt,
      });
    }

    for (const delivery of this._pendingDeliveries.values()) {
      if (!delivery.items || delivery.items.length === 0) continue;
      /** @type {Record<string, { tokenHashes: string[] }>} */
      const retryTargetsCopy = {};
      if (delivery.channelRetryTargets) {
        for (const [chKey, targetObj] of Object.entries(delivery.channelRetryTargets)) {
          if (Array.isArray(targetObj?.tokenHashes) && targetObj.tokenHashes.length > 0) {
            retryTargetsCopy[chKey] = { tokenHashes: [...targetObj.tokenHashes] };
          }
        }
      }
      pendingList.push({
        deliveryId: delivery.deliveryId,
        stage: delivery.stage,
        sessionKey: delivery.sessionKey,
        items: delivery.items.map((item) => ({
          dedupKey: item.dedupKey,
          notification: sanitizeNotificationForPersistence(item.notification),
        })),
        succeededChannels: [...delivery.succeededChannels],
        partialDeliveredChannels: Array.isArray(delivery.partialDeliveredChannels)
          ? [...delivery.partialDeliveredChannels]
          : [],
        channelRetryTargets: retryTargetsCopy,
        attempts: delivery.attempts,
        nextRetryAt: delivery.nextRetryAt,
        createdAt: delivery.createdAt,
      });
    }

    if (pendingList.length > this.pendingQueueWarnThreshold) {
      if (pendingList.length !== this._lastPendingQueueWarnCount) {
        this._lastPendingQueueWarnCount = pendingList.length;
        this.stats.pendingQueueHighWaterWarnings += 1;
        this.logger.warn('待投递持久队列超过高水位告警阈值，已保留全部待投递记录不截断', {
          pendingCount: pendingList.length,
          threshold: this.pendingQueueWarnThreshold,
        });
      }
    } else {
      this._lastPendingQueueWarnCount = 0;
    }

    return {
      hostId: this.hostId,
      eventCursor: this.eventCursor,
      recentDedup: this.dedupCache.exportEntries(PERSISTED_DEDUP_LIMIT),
      channelDedup: this.channelDedupCache.exportEntries(PERSISTED_CHANNEL_DEDUP_LIMIT),
      pendingDeliveries: pendingList,
      updatedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  /**
   * Starts (or reuses) the single-flight disk writer loop (P1-09, P2-08).
   * Write failures NEVER advance `_persistedVersion` and reject all durable waiters.
   */
  _ensurePersistLoop() {
    if (!this.statePath || !this._stateLoadedFromDisk || this._persistInFlight) return;
    this._persistInFlight = (async () => {
      while (this._persistedVersion < this._stateVersion) {
        const writingVersion = this._stateVersion;
        const snapshot = this._buildStateSnapshot();
        try {
          await this._saveStateFn(this.statePath, snapshot);
        } catch (err) {
          // P1-09 CRITICAL: NEVER advance `_persistedVersion` when disk write fails!
          this._lastPersistError = err;
          this.stats.persistFailures += 1;
          this.logger.warn('持久化状态文件失败（未推进已持久化版本）', { error: err });
          for (const waiter of Array.from(this._persistWaiters)) {
            this._persistWaiters.delete(waiter);
            waiter.reject(err);
          }
          break;
        }
        this._persistedVersion = writingVersion;
        this._lastPersistError = null;
        for (const waiter of Array.from(this._persistWaiters)) {
          if (waiter.targetVersion <= this._persistedVersion) {
            this._persistWaiters.delete(waiter);
            waiter.resolve();
          }
        }
      }
    })().finally(() => {
      this._persistInFlight = null;
      // Only auto-continue when dirty AND the previous write succeeded (avoid tight error spin)
      if (!this._lastPersistError && this._persistedVersion < this._stateVersion) {
        this._ensurePersistLoop();
      }
    });
  }

  /**
   * P2-08: non-blocking dirty mark for high-frequency cursor and queue mutations.
   * Coalesces into the single-flight writer WITHOUT allocating per-event async waiters!
   */
  markStateDirty() {
    if (!this.statePath || !this._stateLoadedFromDisk) return;
    this._stoppedAndFlushed = false;
    this._stateVersion += 1;
    this._ensurePersistLoop();
  }

  /**
   * Single-flight durable state persistence (P1-09, P2-08):
   * Used ONLY by callers requiring durability confirmation (pre/post delivery, `stop()`).
   * Rejects if disk write fails and NEVER advances `_persistedVersion` on error.
   */
  persistState() {
    if (!this.statePath || !this._stateLoadedFromDisk) return Promise.resolve();
    this._stoppedAndFlushed = false;
    this._stateVersion += 1;
    const targetVersion = this._stateVersion;

    return new Promise((resolve, reject) => {
      this._persistWaiters.add({ targetVersion, resolve, reject });
      this._ensurePersistLoop();
    });
  }

  /**
   * Builds authenticated Orchestrator request headers (never sends browser Origin).
   * @param {Record<string, string>} [extra]
   */
  _buildAuthHeaders(extra = {}) {
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
    if (this.hostId) {
      headers['X-AO-Expected-Host-ID'] = this.hostId;
    }
    return headers;
  }

  /**
   * Paginates `GET /api/v1/notifications?status=unresolved&limit=100` using `nextCursor` (P1-10).
   * - P1-05: Strictly gated behind current-generation anonymous `/api/v1/identity` verification.
   * - P1-12: Checks shared 429 cooldown and halt status BEFORE EVERY SINGLE PAGE dial.
   * - P1-10: Supports resuming from a truncated `startCursor`, detects malformed/missing
   *   `notifications` arrays as unknown (`complete: false`), and returns remaining `nextCursor`.
   *
   * @param {{ startCursor?: string, generation?: number }} [options]
   * @returns {Promise<{
   *   notifications: Array<ReturnType<typeof normalizeNotificationRecord>>,
   *   complete: boolean,
   *   pagesFetched: number,
   *   truncatedReason?: string,
   *   nextCursor: string,
   *   startedFromHead: boolean,
   * }>}
   */
  async fetchUnresolvedNotifications(options = {}) {
    const generation = options.generation ?? this._runGeneration;
    const startCursor = typeof options.startCursor === 'string' ? options.startCursor.trim() : '';
    const startedFromHead = !startCursor;

    const all = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    if (startCursor) seenCursors.add(startCursor);
    let cursor = startCursor;
    let remainingCursor = startCursor;
    let pagesFetched = 0;
    let complete = startedFromHead;
    let truncatedReason;

    if (this.stopped || this.authHalted || generation !== this._runGeneration) {
      return {
        notifications: [],
        complete: false,
        pagesFetched: 0,
        truncatedReason: 'stopped',
        nextCursor: startCursor,
        startedFromHead,
      };
    }

    // P1-05: NEVER send device Bearer to `/api/v1/notifications` before anonymous identity
    // has been verified for the current generation!
    if (this._verifiedIdentityGeneration !== generation) {
      if (this._getRemainingRateLimitMs() > 0) {
        return {
          notifications: [],
          complete: false,
          pagesFetched: 0,
          truncatedReason: 'rate_limited',
          nextCursor: startCursor,
          startedFromHead,
        };
      }
      await this.verifyRemoteIdentity('unresolved_preflight');
      if (
        this.stopped ||
        this.authHalted ||
        generation !== this._runGeneration ||
        this._verifiedIdentityGeneration !== generation
      ) {
        return {
          notifications: [],
          complete: false,
          pagesFetched: 0,
          truncatedReason: 'identity_unverified',
          nextCursor: startCursor,
          startedFromHead,
        };
      }
    }

    for (let page = 0; page < this.maxUnresolvedPages; page += 1) {
      if (this.stopped || this.authHalted || generation !== this._runGeneration) {
        complete = false;
        truncatedReason = 'stopped';
        remainingCursor = cursor;
        break;
      }

      // P1-12: check shared 429 cooldown BEFORE EVERY SINGLE page dial!
      if (this._getRemainingRateLimitMs() > 0) {
        complete = false;
        truncatedReason = 'rate_limited';
        remainingCursor = cursor;
        break;
      }

      if (this._verifiedIdentityGeneration !== generation) {
        complete = false;
        truncatedReason = 'identity_unverified';
        remainingCursor = cursor;
        break;
      }

      const url = cursor
        ? `${this.baseUrl}/api/v1/notifications?status=unresolved&limit=100&cursor=${encodeURIComponent(cursor)}`
        : `${this.baseUrl}/api/v1/notifications?status=unresolved&limit=100`;
      assertSafeOrchestratorUrl(url);

      const req = this._createRequestSignal(this.requestTimeoutMs);
      let res;
      let body;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          signal: req.signal,
          headers: this._buildAuthHeaders({ Accept: 'application/json' }),
        });

        if (res.status >= 300 && res.status < 400) {
          throw new Error(`SECURITY_BLOCKED_REDIRECT: 拒绝跟随 ${res.status} 重定向`);
        }
        if (res.status === 401 || res.status === 403 || res.status === 421) {
          this._haltForAuthFailure({
            code: res.status === 421 ? 'HOST_MISMATCH_421' : `AUTH_FAILED_${res.status}`,
            httpStatus: res.status,
            message: `GET /api/v1/notifications 返回 HTTP ${res.status}`,
          });
          throw new Error(`HTTP ${res.status} fetching unresolved notifications`);
        }
        if (res.status === 429) {
          this._applyRateLimitCooldown(res);
          const err = new Error('HTTP 429 fetching unresolved notifications');
          /** @type {any} */ (err).httpStatus = 429;
          throw err;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} fetching unresolved notifications`);
        }

        body = await res.json();
      } finally {
        req.cleanup();
      }

      pagesFetched += 1;

      // P1-10: per OpenAPI ListNotificationsResponse, `notifications` MUST be an array;
      // missing or non-array `notifications` MUST be marked unknown (NEVER empty-complete!).
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.notifications)) {
        complete = false;
        truncatedReason = 'invalid_notifications_payload';
        remainingCursor = '';
        this.logger.warn('未解决通知响应缺少合法 notifications 数组，标为未知状态不执行缺失撤销', {
          page: pagesFetched,
        });
        break;
      }

      for (const rawItem of body.notifications) {
        const normalized = normalizeNotificationRecord(rawItem);
        if (!normalized) continue;
        if (normalized.id) {
          if (seenIds.has(normalized.id)) continue;
          seenIds.add(normalized.id);
        }
        all.push(normalized);
      }

      const nextCursor =
        typeof body.nextCursor === 'string' && body.nextCursor.trim()
          ? body.nextCursor.trim()
          : '';
      if (!nextCursor) {
        remainingCursor = '';
        if (startedFromHead) {
          complete = true;
        } else {
          // Resumed partial-tail scan never saw pages 1..k, so callers MUST NOT prune by absence.
          complete = false;
          truncatedReason = 'resumed_partial_window';
        }
        break;
      }
      if (seenCursors.has(nextCursor) || this._unresolvedContinuationSeenCursors.has(nextCursor)) {
        complete = false;
        truncatedReason = 'cursor_cycle';
        remainingCursor = '';
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      remainingCursor = nextCursor;

      if (page === this.maxUnresolvedPages - 1) {
        complete = false;
        truncatedReason = 'max_pages_exceeded';
        break;
      }
    }

    return {
      notifications: all,
      complete,
      pagesFetched,
      truncatedReason,
      nextCursor: remainingCursor,
      startedFromHead,
    };
  }

  /**
   * P2-18: Single shared in-flight unresolved snapshot coordinator used by BOTH
   * `reconcileUnresolved` AND `_executeGraceRecheckBatch` so concurrent reconcile hints /
   * reconnects and grace expirations share ONE HTTP pagination pass per host instead of
   * scanning the same list in parallel.
   *
   * @param {{ startCursor?: string, generation?: number, reason?: string }} [options]
   */
  async _acquireUnresolvedSnapshot(options = {}) {
    const generation = options.generation ?? this._runGeneration;
    const startCursor = typeof options.startCursor === 'string' ? options.startCursor.trim() : '';

    while (this._sharedUnresolvedSnapshotInFlight) {
      const current = this._sharedUnresolvedSnapshotInFlight;
      if (current.generation === generation && current.startCursor === startCursor) {
        return current.promise;
      }
      // Wait for an in-flight scan with a different cursor/generation to finish so we NEVER run two in parallel
      await current.promise.catch(() => {});
      if (this.stopped || this.authHalted || generation !== this._runGeneration) {
        return {
          notifications: [],
          complete: false,
          pagesFetched: 0,
          truncatedReason: 'stopped',
          nextCursor: startCursor,
          startedFromHead: !startCursor,
          snapshotStartSeq: this._ingestSeq,
        };
      }
    }

    const snapshotStartSeq = this._ingestSeq;
    const promise = this._trackTask(
      (async () => {
        const snap = await this.fetchUnresolvedNotifications({ startCursor, generation });
        return { ...snap, snapshotStartSeq };
      })(),
    ).finally(() => {
      if (this._sharedUnresolvedSnapshotInFlight?.promise === promise) {
        this._sharedUnresolvedSnapshotInFlight = null;
      }
    });

    this._sharedUnresolvedSnapshotInFlight = {
      promise,
      snapshotStartSeq,
      startCursor,
      generation,
    };
    return promise;
  }

  /**
   * Records cancellation tombstones (item-level, session-level, AND clearAll) so in-flight
   * HTTP snapshots cannot resurrect resolved items even when the item was not yet in memory (P1-11).
   *
   * @param {{
   *   notificationId?: string,
   *   requestId?: string,
   *   dedupKey?: string,
   *   sessionId?: string,
   *   type?: string,
   *   clearAll?: boolean,
   * }} keys
   */
  _recordTombstone(keys) {
    const now = this.nowFn();
    const seq = this._ingestSeq;
    if (keys.clearAll) {
      this._clearAllTombstone = { seq, ts: now };
    }
    const toMark = [];
    if (keys.notificationId) toMark.push(`id:${keys.notificationId}`);
    if (keys.requestId) toMark.push(`req:${keys.requestId}`);
    if (keys.dedupKey) toMark.push(`dedup:${keys.dedupKey}`);
    // Session-level tombstone ONLY when signal has no narrower item IDs
    if (!keys.notificationId && !keys.requestId && !keys.dedupKey && keys.sessionId) {
      if (keys.type) {
        toMark.push(`sessType:${keys.sessionId}|${keys.type}`);
      } else {
        toMark.push(`sessGrace:${keys.sessionId}`);
      }
    }

    for (const k of toMark) {
      if (this._tombstones.has(k)) this._tombstones.delete(k);
      this._tombstones.set(k, { seq, ts: now });
    }
    while (this._tombstones.size > TOMBSTONE_MAX_ENTRIES) {
      const oldest = this._tombstones.keys().next().value;
      if (oldest === undefined) break;
      this._tombstones.delete(oldest);
    }
  }

  /**
   * Checks whether a notification has ANY cancellation tombstone (clearAll, item-level, or
   * matching session-level scope) recorded at or after `minSeq` (P1-11).
   *
   * @param {{ id?: string, requestId?: string, sessionId?: string, type?: string }} notification
   * @param {string} dedupKey
   * @param {number} minSeq
   */
  _hasTombstoneSince(notification, dedupKey, minSeq) {
    const now = this.nowFn();
    if (this._clearAllTombstone) {
      if (now - this._clearAllTombstone.ts >= TOMBSTONE_TTL_MS) {
        this._clearAllTombstone = null;
      } else if (this._clearAllTombstone.seq >= minSeq) {
        return true;
      }
    }

    const candidateKeys = [];
    if (notification.id) candidateKeys.push(`id:${notification.id}`);
    if (notification.requestId) candidateKeys.push(`req:${notification.requestId}`);
    if (dedupKey) candidateKeys.push(`dedup:${dedupKey}`);
    if (notification.sessionId) {
      if (notification.type) {
        candidateKeys.push(`sessType:${notification.sessionId}|${notification.type}`);
      }
      if (this.graceEventTypes.has(notification.type)) {
        candidateKeys.push(`sessGrace:${notification.sessionId}`);
      }
    }

    for (const k of candidateKeys) {
      const entry = this._tombstones.get(k);
      if (!entry) continue;
      if (now - entry.ts >= TOMBSTONE_TTL_MS) {
        this._tombstones.delete(k);
        continue;
      }
      if (entry.seq >= minSeq) {
        return true;
      }
    }
    return false;
  }

  /**
   * Checks whether a notification is still present in an unresolved snapshot.
   * @param {ReturnType<typeof normalizeNotificationRecord>} target
   * @param {Array<ReturnType<typeof normalizeNotificationRecord>>} unresolved
   */
  _isPresentInUnresolved(target, unresolved) {
    return unresolved.some((item) => {
      if (item.resolvedAt) return false;
      if (target.id && item.id) return item.id === target.id;
      if (target.requestId && item.requestId) return item.requestId === target.requestId;
      return (
        item.type === target.type &&
        Boolean(target.sessionId) &&
        item.sessionId === target.sessionId
      );
    });
  }

  /**
   * Reconciles against paginated `GET /api/v1/notifications?status=unresolved`.
   * Coalesces concurrent reconcile calls per host (single-flight + `pendingReconcileReason`, P2-18),
   * respects shared 429 cooldown (P1-12), preserves unknown state on incomplete pagination (P1-10),
   * and enforces snapshot-start ordering + cancellation tombstones (P1-11).
   *
   * @param {string} [reason]
   */
  reconcileUnresolved(reason = 'manual') {
    if (this.stopped || this.authHalted) {
      return Promise.resolve([]);
    }

    const remainingCooldown = this._getRemainingRateLimitMs();
    if (remainingCooldown > 0) {
      this._scheduleReconcileHint(reason, remainingCooldown);
      return Promise.resolve([]);
    }

    if (this._reconcileInFlight) {
      // P2-18: coalesce concurrent triggers into at most ONE follow-up run after current finishes.
      this._pendingReconcileReason = reason;
      return this._reconcileInFlight;
    }

    const generation = this._runGeneration;
    const run = this._trackTask(this._executeReconcile(reason, generation)).finally(() => {
      if (this._reconcileInFlight === run) {
        this._reconcileInFlight = null;
      }
      const nextReason = this._pendingReconcileReason;
      this._pendingReconcileReason = null;
      if (nextReason && !this.stopped && !this.authHalted && generation === this._runGeneration) {
        const cooldown = this._getRemainingRateLimitMs();
        if (cooldown > 0) {
          this._scheduleReconcileHint(nextReason, cooldown);
        } else {
          void this.reconcileUnresolved(nextReason).catch((err) => {
            if (!this.stopped) {
              this.logger.warn('合并补偿核对失败', { reason: nextReason, error: err });
            }
          });
        }
      }
    });

    this._reconcileInFlight = run;
    return run;
  }

  /**
   * @param {string} reason
   * @param {number} generation
   */
  async _executeReconcile(reason, generation) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) {
      return [];
    }

    this.stats.reconciliations += 1;
    const consumerStartSeq = this._ingestSeq;
    const startCursor = this._unresolvedResumeCursor || '';
    const snapshot = await this._acquireUnresolvedSnapshot({
      startCursor,
      generation,
      reason,
    });

    if (this.stopped || this.authHalted || generation !== this._runGeneration) {
      return [];
    }

    const effectiveStartSeq = Math.min(consumerStartSeq, snapshot.snapshotStartSeq);
    const { notifications: unresolved, complete, truncatedReason, nextCursor } = snapshot;

    // N04: mark startup reconciliation fulfilled once a valid page scan actually ran
    if (
      this._startupReconcileOwed &&
      snapshot.pagesFetched > 0 &&
      truncatedReason !== 'rate_limited' &&
      truncatedReason !== 'stopped' &&
      truncatedReason !== 'identity_unverified'
    ) {
      this._startupReconcileOwed = false;
    }

    // P1-10: resume pagination from truncated `nextCursor` on follow-up pass so backlogs > 2000 still backfill!
    if (truncatedReason === 'max_pages_exceeded' && nextCursor) {
      this._unresolvedContinuationSeenCursors.add(nextCursor);
      this._unresolvedResumeCursor = nextCursor;
      this._pendingReconcileReason = 'pagination_continue';
    } else if (truncatedReason === 'rate_limited') {
      if (nextCursor) {
        this._unresolvedResumeCursor = nextCursor;
      }
      const remaining = this._getRemainingRateLimitMs();
      this._scheduleReconcileHint('rate_limit_resume', Math.max(remaining, 10));
    } else if (truncatedReason !== 'stopped' && truncatedReason !== 'identity_unverified') {
      // Completed full or tail scan (or hit invalid payload / cycle) -> reset continuation cursor to head
      this._unresolvedResumeCursor = '';
      this._unresolvedContinuationSeenCursors.clear();
    }

    // P1-10: ONLY prune absent pending items when head-to-tail pagination completed cleanly!
    // P1-11: ONLY prune items that existed BEFORE the snapshot started (`ingestSeq <= effectiveStartSeq`)
    //        and are NOT currently mid-recheck in `_pendingGrace`.
    if (complete) {
      let pruned = false;

      for (const [dedupKey, entry] of Array.from(this._pendingGrace.entries())) {
        if (entry.state !== 'waiting_grace' || entry.ingestSeq > effectiveStartSeq) continue;
        if (!this._isPresentInUnresolved(entry.notification, unresolved)) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.state = 'cancelled';
          this._pendingGrace.delete(dedupKey);
          this.stats.suppressedResolvedOnRecheck += 1;
          pruned = true;
        }
      }

      for (const [sessionKey, batch] of Array.from(this._pendingSessionBatches.entries())) {
        const before = batch.items.length;
        batch.items = batch.items.filter((entry) => {
          if (entry.ingestSeq > effectiveStartSeq) return true;
          if (!this.graceEventTypes.has(entry.notification.type)) return true;
          return this._isPresentInUnresolved(entry.notification, unresolved);
        });
        const removed = before - batch.items.length;
        if (removed > 0) {
          this.stats.suppressedResolvedOnRecheck += removed;
          pruned = true;
          if (batch.items.length === 0) {
            clearTimeout(batch.timer);
            this._pendingSessionBatches.delete(sessionKey);
          }
        }
      }

      if (pruned) {
        this.markStateDirty();
      }
    } else {
      this.logger.warn('未解决通知分页快照未完整，保持待处理项未知状态不执行缺失撤销', {
        reason,
        pagesFetched: snapshot.pagesFetched,
        truncatedReason: truncatedReason || 'incomplete',
        resumingNextCursor: Boolean(this._unresolvedResumeCursor),
      });
    }

    // Ingest any missed unresolved notifications, skipping items tombstoned since effectiveStartSeq (P1-11)
    for (const item of unresolved) {
      if (this.stopped || generation !== this._runGeneration) break;
      if (item.resolvedAt) continue;
      const dedupKey = computeNotificationDedupKey(item, this.hostId);
      if (this._hasTombstoneSince(item, dedupKey, effectiveStartSeq)) {
        continue;
      }
      this.ingestNotification(item, { source: `reconcile:${reason}` });
    }

    return unresolved;
  }

  /**
   * Cancels pending desk-grace (including in-flight `rechecking` entries), session merge buffers,
   * AND promoted `_pendingDeliveries` not yet delivered using strict priority matching (P1-11, P2-15),
   * and records item-level, session-level, and `clearAll` cancellation tombstones.
   *
   * @param {{ notificationId?: string, sessionId?: string, requestId?: string, type?: string, clearAll?: boolean }} signal
   */
  handleResolution(signal = {}) {
    const targetId = String(signal.notificationId || '').trim();
    const targetReq = String(signal.requestId || '').trim();
    const targetSession = String(signal.sessionId || '').trim();
    const targetType = String(signal.type || '').trim();
    const clearAll = Boolean(signal.clearAll);

    this._ingestSeq += 1;
    // P1-11: record full-scope tombstones (clearAll, item-level, AND session-level when item IDs absent)
    this._recordTombstone({
      notificationId: targetId,
      requestId: targetReq,
      sessionId: targetSession,
      type: targetType,
      clearAll,
    });

    let cancelled = 0;

    for (const [dedupKey, entry] of Array.from(this._pendingGrace.entries())) {
      if (
        matchesResolutionSignal(entry.notification, signal, {
          graceEventTypes: this.graceEventTypes,
        })
      ) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
        entry.state = 'cancelled';
        this._pendingGrace.delete(dedupKey);
        this._dueGraceQueue.delete(dedupKey);
        this._recordTombstone({
          notificationId: entry.notification.id,
          requestId: entry.notification.requestId,
          dedupKey,
        });
        this.stats.suppressedResolvedDuringGrace += 1;
        cancelled += 1;
      }
    }

    // Drop resolved items still sitting inside a 10s session merge buffer
    for (const [sessionKey, batch] of Array.from(this._pendingSessionBatches.entries())) {
      const before = batch.items.length;
      batch.items = batch.items.filter((entry) => {
        const matched = matchesResolutionSignal(entry.notification, signal, {
          graceEventTypes: this.graceEventTypes,
        });
        if (matched) {
          this._recordTombstone({
            notificationId: entry.notification.id,
            requestId: entry.notification.requestId,
            dedupKey: entry.dedupKey,
          });
        }
        return !matched;
      });
      const removed = before - batch.items.length;
      if (removed > 0) {
        cancelled += removed;
        this.stats.suppressedResolvedDuringGrace += removed;
        if (batch.items.length === 0) {
          clearTimeout(batch.timer);
          this._pendingSessionBatches.delete(sessionKey);
        }
      }
    }

    // P1-11: ALSO match promoted `_pendingDeliveries` items not yet delivered (waiting retry,
    // deferred with 0 channels, or awaiting pre-send persist) so already-resolved approvals are NOT pushed!
    for (const [deliveryId, delivery] of Array.from(this._pendingDeliveries.entries())) {
      const before = delivery.items.length;
      delivery.items = delivery.items.filter((entry) => {
        const matched = matchesResolutionSignal(entry.notification, signal, {
          graceEventTypes: this.graceEventTypes,
        });
        if (matched) {
          this._recordTombstone({
            notificationId: entry.notification.id,
            requestId: entry.notification.requestId,
            dedupKey: entry.dedupKey,
          });
        }
        return !matched;
      });
      const removed = before - delivery.items.length;
      if (removed > 0) {
        cancelled += removed;
        this.stats.suppressedResolvedDuringGrace += removed;
        if (delivery.items.length === 0) {
          this._pendingDeliveries.delete(deliveryId);
        }
      }
    }

    if (cancelled > 0) {
      this.markStateDirty();
    }

    return cancelled;
  }

  /**
   * Main notification ingestion entry point: applies whitelist, quiet hours, dedup,
   * 3-second desk grace (for `needs_input`), and 10-second session merge debounce.
   *
   * @param {Record<string, unknown>} rawNotification
   * @param {{ source?: string, deferPersist?: boolean }} [meta]
   * @returns {{ accepted: boolean, reason: string, dedupKey?: string }}
   */
  ingestNotification(rawNotification, meta = {}) {
    if (this.stopped || this.authHalted) {
      return { accepted: false, reason: 'engine_stopped' };
    }
    if (this.statePath && !this._stateLoadedFromDisk) {
      return { accepted: false, reason: 'state_loading' };
    }

    const notification = normalizeNotificationRecord(rawNotification);
    if (!notification) {
      return { accepted: false, reason: 'invalid_notification' };
    }

    this.stats.received += 1;

    if (notification.resolvedAt) {
      this.handleResolution({
        notificationId: notification.id,
        sessionId: notification.sessionId,
        requestId: notification.requestId,
        type: notification.type,
      });
      return { accepted: false, reason: 'already_resolved' };
    }

    if (!this.eventWhitelist.has(notification.type)) {
      this.stats.filteredWhitelist += 1;
      return { accepted: false, reason: 'filtered_whitelist' };
    }

    if (isWithinQuietHours(this.quietHours, this.nowFn(), notification.type)) {
      this.stats.suppressedQuietHours += 1;
      return { accepted: false, reason: 'quiet_hours' };
    }

    const dedupKey = computeNotificationDedupKey(notification, this.hostId);
    if (this._isAlreadyTracked(dedupKey)) {
      this.stats.suppressedDuplicate += 1;
      return { accepted: false, reason: 'duplicate', dedupKey };
    }

    if (
      notification.type === 'turn_completed' &&
      notification.sessionId &&
      this._hasRecentOrPendingNeedsInput(notification.sessionId)
    ) {
      this.stats.suppressedTurnCompletedByNeedsInput += 1;
      return { accepted: false, reason: 'suppressed_by_needs_input', dedupKey };
    }

    if (notification.type === 'needs_input' && notification.sessionId) {
      this._recordRecentNeedsInput(notification.sessionId, this.nowFn());
      this._prunePendingTurnCompletedForSession(notification.sessionId);
    }

    const ingestSeq = ++this._ingestSeq;

    if (this.graceMs > 0 && this.graceEventTypes.has(notification.type)) {
      const version = ++this._entryVersionSeq;
      const entry = {
        notification,
        dedupKey,
        version,
        state: /** @type {'waiting_grace'} */ ('waiting_grace'),
        ingestSeq,
        createdAt: this.nowFn(),
        timer: null,
      };
      entry.timer = setTimeout(() => {
        this._queueGraceRecheck(dedupKey, version);
      }, this.graceMs);
      this._pendingGrace.set(dedupKey, entry);
      if (!meta.deferPersist) {
        this.markStateDirty();
      }
      this.logger.debug?.('进入桌前宽限等待期', {
        type: notification.type,
        sessionId: notification.sessionId,
        graceMs: this.graceMs,
        source: meta.source || 'direct',
      });
      return { accepted: true, reason: 'grace_scheduled', dedupKey };
    }

    this._enqueueForSessionDispatch(notification, dedupKey, ingestSeq, Boolean(meta.deferPersist));
    return { accepted: true, reason: 'queued', dedupKey };
  }

  /**
   * @param {string} dedupKey
   * @returns {boolean}
   */
  _isAlreadyTracked(dedupKey) {
    if (this.dedupCache.has(dedupKey)) return true;
    const graceEntry = this._pendingGrace.get(dedupKey);
    if (graceEntry && graceEntry.state !== 'cancelled') return true;
    for (const batch of this._pendingSessionBatches.values()) {
      if (batch.items.some((item) => item.dedupKey === dedupKey)) {
        return true;
      }
    }
    for (const delivery of this._pendingDeliveries.values()) {
      if (delivery.items.some((item) => item.dedupKey === dedupKey)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Marks an expired grace item as `rechecking` (retaining it in `_pendingGrace` so live
   * resolutions and duplicates still see it, P1-11) and batches simultaneously expiring
   * items onto a single shared unresolved snapshot (P2-18).
   *
   * @param {string} dedupKey
   * @param {number} version
   */
  _queueGraceRecheck(dedupKey, version) {
    if (this.stopped || this.authHalted) return;
    const entry = this._pendingGrace.get(dedupKey);
    if (!entry || entry.version !== version || entry.state !== 'waiting_grace') return;

    // P1-11: keep entry in `_pendingGrace` with state='rechecking' during HTTP recheck!
    entry.timer = null;
    entry.state = 'rechecking';
    this._dueGraceQueue.set(dedupKey, version);

    this._scheduleDueGraceDrain();
  }

  /**
   * Coalesces simultaneously expiring grace items onto a single shared unresolved snapshot (P2-18).
   */
  _scheduleDueGraceDrain() {
    if (this.stopped || this.authHalted) return;
    if (this._dueGraceBatchTimer || this._graceRecheckInFlight) return;
    if (this._dueGraceQueue.size === 0) return;

    const generation = this._runGeneration;
    const coalesceMs = this.graceMs > 0 ? Math.min(15, Math.max(5, Math.floor(this.graceMs / 4))) : 0;
    this._dueGraceBatchTimer = setTimeout(() => {
      this._dueGraceBatchTimer = null;
      if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
      const batchCandidates = Array.from(this._dueGraceQueue.entries());
      this._dueGraceQueue.clear();
      if (batchCandidates.length === 0) return;

      const run = this._trackTask(this._executeGraceRecheckBatch(batchCandidates, generation));
      this._graceRecheckInFlight = run;
      const onSettled = () => {
        if (this._graceRecheckInFlight === run) {
          this._graceRecheckInFlight = null;
        }
        if (
          this._dueGraceQueue.size > 0 &&
          !this.stopped &&
          !this.authHalted &&
          generation === this._runGeneration
        ) {
          this._scheduleDueGraceDrain();
        }
      };
      run.then(onSettled, onSettled);
    }, coalesceMs);
  }

  /**
   * Evaluates a coalesced batch of due grace entries against ONE shared paginated unresolved snapshot
   * (shared across BOTH reconcile AND grace expiration via `_acquireUnresolvedSnapshot`, P2-18).
   *
   * @param {Array<[string, number]>} candidates
   * @param {number} generation
   */
  async _executeGraceRecheckBatch(candidates, generation) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;

    const consumerStartSeq = this._ingestSeq;
    let snapshot = null;
    if (this._getRemainingRateLimitMs() > 0) {
      // Respect shared 429 cooldown: fail-open rather than bombarding rate-limited server.
      this.logger.warn('宽限复查处于 429 共享冷却期，跳过额外查询按未解决继续推送');
    } else {
      try {
        snapshot = await this._acquireUnresolvedSnapshot({
          startCursor: '',
          generation,
          reason: 'grace_recheck',
        });
      } catch (err) {
        if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
        // Fail-open on transient network errors during grace recheck so urgent approvals are not dropped.
        this.logger.warn('桌前宽限复查失败，按未解决继续推送', { error: err });
      }
    }

    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;

    const effectiveStartSeq = snapshot
      ? Math.min(consumerStartSeq, snapshot.snapshotStartSeq)
      : consumerStartSeq;
    const canCancelByAbsence = Boolean(snapshot && snapshot.complete);
    if (snapshot && !snapshot.complete) {
      this.logger.warn('桌前宽限复查分页未完整，保持未知状态按未解决继续推送', {
        pagesFetched: snapshot.pagesFetched,
        truncatedReason: snapshot.truncatedReason || 'incomplete',
      });
    }

    let stateDirty = false;
    for (const [dedupKey, expectedVersion] of candidates) {
      if (this.stopped || this.authHalted || generation !== this._runGeneration) return;

      // P1-11: operate ONLY on the exact same versioned entry that was still in `rechecking` state!
      const current = this._pendingGrace.get(dedupKey);
      if (!current || current.version !== expectedVersion || current.state !== 'rechecking') {
        continue;
      }

      if (this._hasTombstoneSince(current.notification, dedupKey, current.ingestSeq)) {
        this._pendingGrace.delete(dedupKey);
        stateDirty = true;
        continue;
      }

      // P2-18: when sharing an earlier in-flight snapshot, ONLY cancel by absence if `current`
      // already existed before that snapshot began (`current.ingestSeq <= effectiveStartSeq`)!
      if (
        canCancelByAbsence &&
        current.ingestSeq <= effectiveStartSeq &&
        !this._isPresentInUnresolved(current.notification, snapshot.notifications)
      ) {
        current.state = 'cancelled';
        this._pendingGrace.delete(dedupKey);
        this.stats.suppressedResolvedOnRecheck += 1;
        stateDirty = true;
        this.logger.info('桌前宽限复查发现已解决，取消推送', {
          type: current.notification.type,
          sessionId: current.notification.sessionId,
          notificationId: current.notification.id,
        });
        continue;
      }

      // Still unresolved (or fail-open on transient error / incomplete snapshot / newer than shared snapshot)
      this._pendingGrace.delete(dedupKey);
      this._enqueueForSessionDispatch(current.notification, dedupKey, current.ingestSeq, false);
    }

    if (stateDirty) {
      this.markStateDirty();
    }
  }

  /**
   * Queues a ready notification into the per-session 10-second merge debounce window.
   *
   * @param {ReturnType<typeof normalizeNotificationRecord>} notification
   * @param {string} dedupKey
   * @param {number} ingestSeq
   * @param {boolean} [deferPersist]
   */
  _enqueueForSessionDispatch(notification, dedupKey, ingestSeq, deferPersist = false) {
    if (this.stopped || this.authHalted) return;
    const sessionKey = notification.sessionId || '__global__';

    if (this.sessionDebounceMs <= 0) {
      this._promoteBatchToPendingDelivery(sessionKey, [{ notification, dedupKey }], deferPersist);
      return;
    }

    let batch = this._pendingSessionBatches.get(sessionKey);
    if (!batch) {
      const generation = this._runGeneration;
      const timer = setTimeout(() => {
        if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
        this._flushSessionBatch(sessionKey);
      }, this.sessionDebounceMs);
      batch = { items: [], createdAt: this.nowFn(), timer };
      this._pendingSessionBatches.set(sessionKey, batch);
    }

    if (notification.type === 'turn_completed') {
      if (batch.items.some((item) => item.notification.type === 'needs_input')) {
        this.stats.suppressedTurnCompletedByNeedsInput += 1;
        return;
      }
      const existingTurnIdx = batch.items.findIndex(
        (item) => item.notification.type === 'turn_completed',
      );
      if (existingTurnIdx >= 0) {
        batch.items[existingTurnIdx] = { notification, dedupKey, ingestSeq };
        if (!deferPersist) {
          this.markStateDirty();
        }
        return;
      }
    }

    batch.items.push({ notification, dedupKey, ingestSeq });
    if (!deferPersist) {
      this.markStateDirty();
    }
  }

  /**
   * @param {string} sessionKey
   */
  _flushSessionBatch(sessionKey) {
    const batch = this._pendingSessionBatches.get(sessionKey);
    if (!batch) return;
    clearTimeout(batch.timer);
    const items = batch.items.map(({ notification, dedupKey, ingestSeq }) => ({
      notification,
      dedupKey,
      ingestSeq,
    }));
    if (this.stopped || this.authHalted || items.length === 0) {
      this._pendingSessionBatches.delete(sessionKey);
      return;
    }

    // Create durable delivery BEFORE removing from `_pendingSessionBatches` so snapshots never have a gap (P1-09).
    this._promoteBatchToPendingDelivery(sessionKey, items, false, () => {
      this._pendingSessionBatches.delete(sessionKey);
    });
  }

  /**
   * Moves a ready batch into durable `_pendingDeliveries`, persists it BEFORE sending,
   * and triggers delivery attempt (P1-09).
   *
   * @param {string} sessionKey
   * @param {Array<{ notification: any, dedupKey: string, ingestSeq?: number }>} items
   * @param {boolean} deferPersist
   * @param {() => void} [afterInsert]
   */
  _promoteBatchToPendingDelivery(sessionKey, items, deferPersist, afterInsert) {
    if (items.length > 1) {
      this.stats.mergedEvents += items.length - 1;
    }

    const deliveryId = `dlv-${this.nowFn()}-${crypto.randomBytes(4).toString('hex')}`;
    const delivery = {
      deliveryId,
      stage: /** @type {'ready'} */ ('ready'),
      sessionKey,
      items: items.map((item) => ({
        notification: item.notification,
        dedupKey: item.dedupKey,
        ingestSeq: item.ingestSeq ?? this._ingestSeq,
      })),
      succeededChannels: [],
      partialDeliveredChannels: [],
      channelRetryTargets: {},
      attempts: 0,
      nextRetryAt: null,
      createdAt: this.nowFn(),
      inFlight: false,
      countedDispatched: false,
    };

    this._pendingDeliveries.set(deliveryId, delivery);
    afterInsert?.();

    const generation = this._runGeneration;
    void this._trackTask(this._dispatchDelivery(delivery, generation, deferPersist));
  }

  /**
   * Schedules an exponential-backoff retry for an unfinished delivery (P1-09).
   * @param {any} delivery
   * @param {number} delayMs
   */
  _scheduleDeliveryRetry(delivery, delayMs) {
    if (this.stopped || this.authHalted) return;
    const generation = this._runGeneration;
    const timer = setTimeout(() => {
      this._deliveryRetryTimers.delete(timer);
      if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
      if (!this._pendingDeliveries.has(delivery.deliveryId)) return;
      void this._trackTask(this._dispatchDelivery(delivery, generation, false));
    }, Math.max(0, delayMs));
    this._deliveryRetryTimers.add(timer);
  }

  /**
   * Executes durable delivery for a batch across all active channels (P1-09, N03, P2-06, P2-09, P1-11):
   * 1. Persists `pendingDeliveries` + cursor BEFORE calling notifiers; if disk write fails,
   *    NEVER confirms delivery or invokes notifiers — retains pending item and retries with backoff!
   * 2. Passes engine lifecycle `AbortSignal` and per-channel `targetTokenHashes` (for targeted
   *    multi-batch retry without re-sending already-succeeded devices).
   * 3. Records per-channel dedup & overall `dedupCache` ONLY AFTER full/permanent channel completion.
   * 4. Retains retryable failures (including Huawei 80300029 rate-limit backoff & N03 mixed batches).
   *
   * @param {any} delivery
   * @param {number} generation
   * @param {boolean} skipPrePersist
   */
  async _dispatchDelivery(delivery, generation, skipPrePersist) {
    if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
    if (!this._pendingDeliveries.has(delivery.deliveryId) || delivery.items.length === 0) return;
    if (delivery.inFlight) return;
    delivery.inFlight = true;

    try {
      // Step 1: Ensure pendingDelivery (+ caller's updated eventCursor) is durably persisted
      // BEFORE calling any notifier (P1-09). When triggered synchronously inside `_handleSseFrame`,
      // yield one microtask so the frame handler updates `eventCursor` before the atomic snapshot runs.
      if (skipPrePersist) {
        await Promise.resolve();
      }
      try {
        await this.persistState();
      } catch (persistErr) {
        // P1-09 CRITICAL: disk write failed -> MUST NOT call notifiers, MUST NOT advance dedup/confirm!
        this.logger.warn('投递前状态落盘失败，暂不外发通知并保留在待投递队列中等待重试', {
          deliveryId: delivery.deliveryId,
          error: persistErr,
        });
        if (
          !this.stopped &&
          !this.authHalted &&
          generation === this._runGeneration &&
          this._pendingDeliveries.has(delivery.deliveryId) &&
          delivery.items.length > 0
        ) {
          const retryDelayMs = computeBackoffDelayMs(
            delivery.attempts,
            this.deliveryBackoffScheduleMs,
            this.jitterFn,
          );
          delivery.nextRetryAt = this.nowFn() + retryDelayMs;
          this._scheduleDeliveryRetry(delivery, retryDelayMs);
        }
        return;
      }

      if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
      // P1-11: re-verify delivery was not cancelled by a resolution signal while waiting for persist!
      if (!this._pendingDeliveries.has(delivery.deliveryId) || delivery.items.length === 0) return;

      const activeEntries = this._getActiveNotifierEntries();
      const payload = mergeSessionNotifications(delivery.sessionKey, delivery.items);

      if (activeEntries.length === 0) {
        // P1-09: NEVER mark dedup when zero channels are active; leave deferred for future enablement/restart.
        delivery.stage = 'deferred';
        this.logger.warn('未启用任何推送通道，消息保留在待投递队列且未写入已发送去重', {
          type: payload.type,
          sessionId: payload.sessionId,
          deliveryId: delivery.deliveryId,
        });
        await this.persistState().catch(() => {});
        return;
      }

      delivery.stage = 'ready';
      if (!Array.isArray(delivery.partialDeliveredChannels)) {
        delivery.partialDeliveredChannels = [];
      }
      if (!delivery.channelRetryTargets || typeof delivery.channelRetryTargets !== 'object') {
        delivery.channelRetryTargets = {};
      }

      const pendingChannels = activeEntries.filter(({ key }) => {
        if (delivery.succeededChannels.includes(key)) return false;
        const allItemsDeliveredOnChannel = delivery.items.every((item) =>
          this.channelDedupCache.has(`${key}:${item.dedupKey}`),
        );
        if (allItemsDeliveredOnChannel) {
          delivery.succeededChannels.push(key);
          delete delivery.channelRetryTargets[key];
          return false;
        }
        return true;
      });

      let hasRetryableFailure = false;
      let anyAbortedByStop = false;
      let flowControlDelayMs = 0;
      const now = this.nowFn();
      const lifecycleSignal = this._lifecycleController?.signal || null;

      if (pendingChannels.length > 0) {
        const results = await Promise.allSettled(
          pendingChannels.map(({ key, notifier }) => {
            const targetHashes = delivery.channelRetryTargets[key]?.tokenHashes;
            /** @type {{ signal?: AbortSignal | null, targetTokenHashes?: string[] }} */
            const sendOptions = {};
            if (lifecycleSignal) sendOptions.signal = lifecycleSignal;
            if (Array.isArray(targetHashes) && targetHashes.length > 0) {
              sendOptions.targetTokenHashes = targetHashes;
            }
            return Object.keys(sendOptions).length > 0
              ? notifier.sendNotification(payload, sendOptions)
              : notifier.sendNotification(payload);
          }),
        );

        for (let i = 0; i < pendingChannels.length; i += 1) {
          const { key } = pendingChannels[i];
          const settled = results[i];

          if (settled.status === 'fulfilled' && isChannelDelivered(settled.value)) {
            if (!delivery.succeededChannels.includes(key)) {
              delivery.succeededChannels.push(key);
            }
            delete delivery.channelRetryTargets[key];
            for (const item of delivery.items) {
              this.channelDedupCache.add(`${key}:${item.dedupKey}`, now);
            }
            if (!delivery.countedDispatched) {
              delivery.countedDispatched = true;
              this.stats.dispatched += 1;
            }
          } else {
            const val = settled.status === 'fulfilled' ? settled.value : null;

            // N03: record partial delivery progress & exact retryable token hashes (NEVER re-send succeeded batches!)
            if (val && val.partialDelivered === true) {
              if (!delivery.partialDeliveredChannels.includes(key)) {
                delivery.partialDeliveredChannels.push(key);
              }
              if (!delivery.countedDispatched) {
                delivery.countedDispatched = true;
                this.stats.dispatched += 1;
              }
            }

            if (val && Array.isArray(val.retryableTokenHashes) && val.retryableTokenHashes.length > 0) {
              delivery.channelRetryTargets[key] = { tokenHashes: [...val.retryableTokenHashes] };
            }

            if (val && val.aborted === true) {
              anyAbortedByStop = true;
              hasRetryableFailure = true;
              continue;
            }

            this.stats.dispatchFailures += 1;
            if (settled.status === 'rejected') {
              this.logger.error('通知通道投递异常', { channel: key, error: settled.reason });
              hasRetryableFailure = true;
            } else if (isChannelFailureRetryable(val)) {
              hasRetryableFailure = true;
              // P2-09: honor flow-control backoff (e.g. Huawei 80300029 or HTTP 429 Retry-After)
              if (typeof val?.retryAfterMs === 'number' && val.retryAfterMs > flowControlDelayMs) {
                flowControlDelayMs = val.retryAfterMs;
              } else if (val?.rateLimited === true) {
                const minRateBackoff = computeBackoffDelayMs(
                  Math.max(1, delivery.attempts + 1),
                  this.deliveryBackoffScheduleMs,
                  this.jitterFn,
                );
                if (minRateBackoff > flowControlDelayMs) {
                  flowControlDelayMs = minRateBackoff;
                }
              }
            } else {
              // Permanent failure on remaining targets for this channel
              delete delivery.channelRetryTargets[key];
              if (delivery.partialDeliveredChannels.includes(key)) {
                if (!delivery.succeededChannels.includes(key)) {
                  delivery.succeededChannels.push(key);
                }
                for (const item of delivery.items) {
                  this.channelDedupCache.add(`${key}:${item.dedupKey}`, now);
                }
              }
            }
          }
        }
      }

      // P1-11: if a live resolution cancelled every item in this delivery while dispatch was in flight,
      // remove it immediately without scheduling retries!
      if (!this._pendingDeliveries.has(delivery.deliveryId) || delivery.items.length === 0) {
        this._pendingDeliveries.delete(delivery.deliveryId);
        await this.persistState().catch(() => {});
        return;
      }

      if (!hasRetryableFailure) {
        // Every active channel either succeeded or failed permanently.
        // P1-09: ONLY write overall dedupCache when at least ONE target channel truly delivered!
        if (delivery.succeededChannels.length > 0 || delivery.partialDeliveredChannels.length > 0) {
          const doneTs = this.nowFn();
          for (const item of delivery.items) {
            this.dedupCache.add(item.dedupKey, doneTs);
            if (item.notification?.type === 'needs_input' && item.notification?.sessionId) {
              this._recordRecentNeedsInput(item.notification.sessionId, doneTs);
            }
          }
        }
        this._pendingDeliveries.delete(delivery.deliveryId);
        await this.persistState().catch(() => {});
        return;
      }

      // P2-06: if aborted because the engine is stopping, retain remaining retry targets in
      // `_pendingDeliveries` WITHOUT burning an attempt so `stop()` persists them for next startup.
      if (anyAbortedByStop && (this.stopped || this.authHalted || generation !== this._runGeneration)) {
        delivery.nextRetryAt = null;
        this.markStateDirty();
        return;
      }

      // Retryable failure on >=1 remaining channel or batch subset: retain in pendingDeliveries with backoff
      delivery.attempts += 1;
      if (delivery.attempts >= this.maxDeliveryAttempts) {
        this.logger.warn('待投递通知达到最大重试次数，放弃剩余失败通道', {
          deliveryId: delivery.deliveryId,
          attempts: delivery.attempts,
          succeededChannels: delivery.succeededChannels,
        });
        if (delivery.succeededChannels.length > 0 || delivery.partialDeliveredChannels.length > 0) {
          const doneTs = this.nowFn();
          for (const item of delivery.items) {
            this.dedupCache.add(item.dedupKey, doneTs);
          }
        }
        this._pendingDeliveries.delete(delivery.deliveryId);
        await this.persistState().catch(() => {});
        return;
      }

      const baseDelayMs = computeBackoffDelayMs(
        delivery.attempts - 1,
        this.deliveryBackoffScheduleMs,
        this.jitterFn,
      );
      const retryDelayMs = Math.max(baseDelayMs, flowControlDelayMs);
      delivery.nextRetryAt = this.nowFn() + retryDelayMs;
      this.stats.deliveryRetries += 1;
      await this.persistState().catch(() => {});

      if (!this.stopped && !this.authHalted && generation === this._runGeneration) {
        this._scheduleDeliveryRetry(delivery, retryDelayMs);
      }
    } finally {
      delivery.inFlight = false;
    }
  }

  /**
   * Inserts or updates a session entry in the bounded LRU `_sessionStates` Map.
   * Evicts oldest entries beyond `this.sessionStateMaxEntries` (default 500).
   *
   * @param {string} sessionId
   * @param {{
   *   state: 'active' | 'idle' | 'waiting_input' | 'terminated' | null,
   *   projectId: string,
   *   sessionName: string,
   *   updatedAt: number,
   *   lastActiveAt: number | null,
   *   lastTurnCompletedAt: number | null,
   *   turnCount: number,
   * }} entry
   */
  _setSessionStateEntry(sessionId, entry) {
    if (this._sessionStates.has(sessionId)) {
      this._sessionStates.delete(sessionId);
    }
    this._sessionStates.set(sessionId, entry);
    while (this._sessionStates.size > this.sessionStateMaxEntries) {
      const oldestKey = this._sessionStates.keys().next().value;
      if (oldestKey === undefined) break;
      this._sessionStates.delete(oldestKey);
    }
  }

  /**
   * Records a `needs_input` timestamp for `sessionId` in a bounded LRU map.
   * @param {string} sessionId
   * @param {number} [ts]
   */
  _recordRecentNeedsInput(sessionId, ts = this.nowFn()) {
    if (!sessionId) return;
    if (this._recentNeedsInputBySession.has(sessionId)) {
      this._recentNeedsInputBySession.delete(sessionId);
    }
    this._recentNeedsInputBySession.set(sessionId, ts);
    while (this._recentNeedsInputBySession.size > this.sessionStateMaxEntries) {
      const oldestKey = this._recentNeedsInputBySession.keys().next().value;
      if (oldestKey === undefined) break;
      this._recentNeedsInputBySession.delete(oldestKey);
    }
  }

  /**
   * Returns the conflict suppression window for suppressing `turn_completed` when
   * higher-priority `needs_input` was recently queued or pushed for the same session.
   * @returns {number}
   */
  _getNeedsInputSuppressWindowMs() {
    if (this.turnCompleteConflictWindowMs !== null) {
      return this.turnCompleteConflictWindowMs;
    }
    return Math.max(this.sessionDebounceMs, this.graceMs);
  }

  /**
   * Checks whether `sessionId` currently has a pending `needs_input` notification
   * (in desk-grace, session debounce batch, or pending delivery) OR had a `needs_input`
   * queued/pushed within the conflict suppression window (`sessionDebounceMs`).
   *
   * @param {string} sessionId
   * @returns {boolean}
   */
  _hasRecentOrPendingNeedsInput(sessionId) {
    if (!sessionId) return false;

    for (const entry of this._pendingGrace.values()) {
      if (
        entry.state !== 'cancelled' &&
        entry.notification.sessionId === sessionId &&
        entry.notification.type === 'needs_input'
      ) {
        return true;
      }
    }

    const batch = this._pendingSessionBatches.get(sessionId);
    if (batch && batch.items.some((item) => item.notification.type === 'needs_input')) {
      return true;
    }

    for (const delivery of this._pendingDeliveries.values()) {
      if (
        delivery.items.some(
          (item) =>
            item.notification.sessionId === sessionId &&
            item.notification.type === 'needs_input',
        )
      ) {
        return true;
      }
    }

    const lastTs = this._recentNeedsInputBySession.get(sessionId);
    if (lastTs !== undefined) {
      const windowMs = this._getNeedsInputSuppressWindowMs();
      if (windowMs > 0 && this.nowFn() - lastTs <= windowMs) {
        return true;
      }
      if (windowMs <= 0 || this.nowFn() - lastTs > windowMs) {
        this._recentNeedsInputBySession.delete(sessionId);
      }
    }

    return false;
  }

  /**
   * Removes any buffered `turn_completed` notification for `sessionId` still waiting
   * inside `_pendingSessionBatches` when a higher-priority `needs_input` arrives.
   *
   * @param {string} sessionId
   */
  _prunePendingTurnCompletedForSession(sessionId) {
    if (!sessionId) return;
    const batch = this._pendingSessionBatches.get(sessionId);
    if (!batch) return;
    const before = batch.items.length;
    batch.items = batch.items.filter((item) => item.notification.type !== 'turn_completed');
    const removed = before - batch.items.length;
    if (removed > 0) {
      this.stats.suppressedTurnCompletedByNeedsInput += removed;
      if (batch.items.length === 0) {
        clearTimeout(batch.timer);
        this._pendingSessionBatches.delete(sessionId);
      }
      this.markStateDirty();
    }
  }

  /**
   * Processes session lifecycle state updates from `/api/v1/events`, tracking state in
   * the bounded LRU table and emitting `turn_completed` ONLY when a previously observed
   * `active` session transitions to `idle` (never on snapshots or initially idle sessions).
   *
   * @param {{
   *   updates: Array<{
   *     sessionId: string,
   *     projectId?: string,
   *     sessionName?: string,
   *     state: 'active' | 'idle' | 'waiting_input' | 'terminated' | null,
   *     seq?: string,
   *     turnId?: string,
   *     createdAt?: string,
   *   }>,
   *   isSnapshot?: boolean,
   *   cursor?: string | null,
   * }} action
   * @param {string} source
   * @returns {boolean}
   */
  _handleSessionStateUpdates(action, source = 'events') {
    if (!action || !Array.isArray(action.updates) || action.updates.length === 0) {
      return false;
    }

    const now = this.nowFn();
    const isSnapshot = Boolean(action.isSnapshot);
    let anyAccepted = false;

    for (const update of action.updates) {
      const sessionId = typeof update?.sessionId === 'string' ? update.sessionId.trim() : '';
      if (!sessionId) continue;

      const prev = this._sessionStates.get(sessionId);
      const nextProjectId =
        (typeof update.projectId === 'string' && update.projectId.trim()) ||
        prev?.projectId ||
        '';
      const nextSessionName =
        (typeof update.sessionName === 'string' && update.sessionName.trim()) ||
        prev?.sessionName ||
        '';
      const nextState = update.state || prev?.state || null;

      const entry = {
        state: nextState,
        projectId: nextProjectId,
        sessionName: nextSessionName,
        updatedAt: now,
        lastActiveAt: nextState === 'active' ? now : (prev?.lastActiveAt ?? null),
        lastTurnCompletedAt: prev?.lastTurnCompletedAt ?? null,
        turnCount: prev?.turnCount ?? 0,
      };
      this._setSessionStateEntry(sessionId, entry);

      // Emit ONLY on genuinely observed active -> idle transition (never on initial snapshot or initial idle)
      if (!isSnapshot && prev?.state === 'active' && update.state === 'idle') {
        entry.turnCount += 1;
        entry.lastTurnCompletedAt = now;
        const accepted = this._emitTurnCompletedNotification(
          {
            sessionId,
            projectId: entry.projectId,
            sessionName: entry.sessionName,
            turnId: update.turnId || '',
            seq: update.seq || action.cursor || '',
            turnCount: entry.turnCount,
            createdAt: update.createdAt || '',
          },
          source,
        );
        if (accepted) anyAccepted = true;
      }
    }

    return anyAccepted;
  }

  /**
   * Processes an explicit turn-completion SSE event (`turn_completed` / `turn.completed` / etc.).
   *
   * @param {{
   *   turnEvent?: {
   *     sessionId?: string,
   *     projectId?: string,
   *     sessionName?: string,
   *     turnId?: string,
   *     seq?: string,
   *     id?: string,
   *     createdAt?: string,
   *   },
   *   isSnapshot?: boolean,
   *   cursor?: string | null,
   * }} action
   * @param {string} source
   * @returns {boolean}
   */
  _handleTurnCompletedEvent(action, source = 'events') {
    const ev = action?.turnEvent;
    const sessionId = typeof ev?.sessionId === 'string' ? ev.sessionId.trim() : '';
    if (!sessionId) return false;

    const now = this.nowFn();
    const prev = this._sessionStates.get(sessionId);
    const entry = {
      state: /** @type {'idle'} */ ('idle'),
      projectId:
        (typeof ev.projectId === 'string' && ev.projectId.trim()) || prev?.projectId || '',
      sessionName:
        (typeof ev.sessionName === 'string' && ev.sessionName.trim()) || prev?.sessionName || '',
      updatedAt: now,
      lastActiveAt: prev?.lastActiveAt ?? null,
      lastTurnCompletedAt: action.isSnapshot ? (prev?.lastTurnCompletedAt ?? null) : now,
      turnCount: (prev?.turnCount ?? 0) + (action.isSnapshot ? 0 : 1),
    };
    this._setSessionStateEntry(sessionId, entry);

    if (action.isSnapshot) {
      return false;
    }

    return this._emitTurnCompletedNotification(
      {
        sessionId,
        projectId: entry.projectId,
        sessionName: entry.sessionName,
        turnId: ev.turnId || '',
        seq: ev.seq || action.cursor || '',
        id: ev.id || '',
        turnCount: entry.turnCount,
        createdAt: ev.createdAt || '',
      },
      source,
    );
  }

  /**
   * Builds and ingests a safe `turn_completed` notification (`[<projectId 或 AO>] <会话名> 回复已完成`)
   * with fixed safe lock-screen body and direct `ao://sessions/<sessionId>?hostId=<hostId>` routing.
   *
   * @param {{
   *   sessionId: string,
   *   projectId?: string,
   *   sessionName?: string,
   *   turnId?: string,
   *   seq?: string,
   *   id?: string,
   *   turnCount?: number,
   *   createdAt?: string,
   * }} info
   * @param {string} source
   * @returns {boolean}
   */
  _emitTurnCompletedNotification(info, source) {
    if (this.stopped || this.authHalted) return false;
    if (!this.notifyOnTurnComplete) {
      this.stats.suppressedTurnCompletedDisabled += 1;
      return false;
    }

    const sessionId = String(info.sessionId || '').trim();
    if (!sessionId) return false;

    const now = this.nowFn();
    if (this.turnCompleteMaxEventAgeMs > 0 && typeof info.createdAt === 'string' && info.createdAt.trim()) {
      const eventMs = Date.parse(info.createdAt.trim());
      if (Number.isFinite(eventMs) && now - eventMs > this.turnCompleteMaxEventAgeMs) {
        this.stats.suppressedTurnCompletedStale += 1;
        this.logger.debug?.('忽略历史回放中的过期回合完成事件', {
          sessionId,
          eventCreatedAt: info.createdAt.trim(),
          ageMs: now - eventMs,
        });
        return false;
      }
    }

    if (this._hasRecentOrPendingNeedsInput(sessionId)) {
      this.stats.suppressedTurnCompletedByNeedsInput += 1;
      this.logger.debug?.('同会话短时内存在更高优 needs_input 通知，抑制重复的回复已完成推送', {
        sessionId,
      });
      return false;
    }

    const projectTag =
      redactText(String(info.projectId || '').trim())
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 48) || 'AO';
    const rawName = String(info.sessionName || '').trim();
    const safeSessionLabel =
      (rawName
        ? redactText(rawName)
            .replace(/[\r\n]+/g, ' ')
            .trim()
            .slice(0, 48)
        : '') || sessionId;

    const explicitId = String(info.id || '').trim();
    const turnId = String(info.turnId || '').trim();
    const seq = String(info.seq || '').trim();
    const notifId = explicitId
      ? explicitId
      : turnId
        ? `turn:${sessionId}:${turnId}`
        : seq
          ? `turn:${sessionId}:seq:${seq}`
          : `turn:${sessionId}:n:${info.turnCount || 1}:${now}`;

    const safeSegment = isSafeSessionRouteSegment(sessionId) ? encodeURIComponent(sessionId) : '';
    const routeBase = safeSegment ? `/sessions/${safeSegment}` : '';
    const route =
      routeBase && this.hostId
        ? `${routeBase}?hostId=${encodeURIComponent(this.hostId)}`
        : routeBase;
    const uri = route ? `ao://${route.slice(1)}` : '';

    const res = this.ingestNotification(
      {
        id: notifId,
        type: 'turn_completed',
        targetKind: 'session',
        sessionId,
        projectId: info.projectId || '',
        title: `[${projectTag}] ${safeSessionLabel} 回复已完成`,
        body: TURN_COMPLETED_SAFE_BODY,
        route,
        uri,
        createdAt: info.createdAt || new Date(now).toISOString(),
      },
      { source: `${source}:turn_completed`, deferPersist: true },
    );

    if (res.accepted) {
      this.stats.turnCompletedEmitted += 1;
      return true;
    }
    return false;
  }

  /**
   * Handles a single parsed SSE frame from either stream.
   * Persists pending notification + cursor together in the same atomic snapshot (P1-09).
   *
   * @param {'notifications' | 'events'} streamKind
   * @param {{ id?: string, event: string, data: string }} frame
   * @param {{ headerAdoptedCursor?: string | null }} [streamCtx]
   */
  _handleSseFrame(streamKind, frame, streamCtx = {}) {
    if (this.stopped || this.authHalted) return;
    const action = interpretSseFrame(streamKind, frame);

    let stateMutated = false;

    if (action.kind === 'resolved') {
      this.handleResolution(action);
    } else if (action.kind === 'session_state') {
      if (this._handleSessionStateUpdates(action, streamKind)) {
        stateMutated = true;
      }
    } else if (action.kind === 'turn_completed') {
      if (this._handleTurnCompletedEvent(action, streamKind)) {
        stateMutated = true;
      }
    } else if (action.kind === 'notification') {
      // P1-09: enqueue pending item BEFORE advancing cursor so they persist atomically together!
      const res = this.ingestNotification(action.notification, {
        source: streamKind,
        deferPersist: true,
      });
      if (res.accepted) {
        stateMutated = true;
      }
    } else if (action.kind === 'cursor_reset') {
      const alreadyHandledFromHeader =
        Boolean(streamCtx.headerAdoptedCursor) &&
        action.cursor === streamCtx.headerAdoptedCursor;
      if (!alreadyHandledFromHeader) {
        this._scheduleReconcileHint('cursor_reset');
      }
    } else if (action.kind === 'reconcile_hint') {
      this._scheduleReconcileHint(streamKind);
    }

    if (streamKind === 'events' && action.cursor) {
      if (this.eventCursor !== action.cursor) {
        this.eventCursor = action.cursor;
        stateMutated = true;
      }
    }

    if (stateMutated) {
      // P2-08: ordinary high-frequency cursor updates mark dirty ONLY (zero per-event async waiters!)
      this.markStateDirty();
    }
  }

  /**
   * @param {string} reason
   * @param {number} [delayMs]
   */
  _scheduleReconcileHint(reason, delayMs = this.reconcileDebounceMs) {
    if (this.stopped || this.authHalted) return;
    if (this._reconcileInFlight) {
      this._pendingReconcileReason = reason;
      return;
    }
    if (this._reconcileHintTimer) return;
    const generation = this._runGeneration;
    this._reconcileHintTimer = setTimeout(() => {
      this._reconcileHintTimer = null;
      if (this.stopped || this.authHalted || generation !== this._runGeneration) return;
      void this.reconcileUnresolved(reason).catch((err) => {
        if (!this.stopped) {
          this.logger.warn('未解决通知核对失败', { reason, error: err });
        }
      });
    }, Math.max(0, delayMs));
  }

  /**
   * Persistent SSE subscription loop with:
   * - Anonymous `/api/v1/identity` preflight before every connect/reconnect (P1-05)
   * - Shared 429 Retry-After cooldown (P1-12)
   * - Engine-level halt on 401/403/421 (P1-12)
   * - Strict `text/event-stream` Content-Type check (P1-04)
   * - `X-AO-Event-After` response header cursor adoption (P2-16)
   * - Independent header-handshake timeout + idle watchdog (P2-06)
   * - Frame/buffer overflow protection + cross-chunk CRLF parser (P1-13, P2-07)
   *
   * @param {'notifications' | 'events'} streamKind
   * @param {number} generation
   */
  async _runSseLoop(streamKind, generation) {
    let attempt = 0;
    let hasConnectedOnce = false;

    while (!this.stopped && !this.authHalted && generation === this._runGeneration) {
      // P1-12: honor shared 429 Retry-After cooldown before attempting any request
      const cooldownRemaining = this._getRemainingRateLimitMs();
      if (cooldownRemaining > 0) {
        await this._sleep(cooldownRemaining);
        continue;
      }

      // P1-05: perform anonymous `/api/v1/identity` verification before sending Bearer token.
      // Reuse startup check only on the very first attempt right after start() when verified.
      const canReuseStartupIdentity =
        attempt === 0 &&
        !hasConnectedOnce &&
        this._verifiedIdentityGeneration === generation;
      if (!canReuseStartupIdentity) {
        try {
          await this.verifyRemoteIdentity(`${streamKind}_reconnect`);
        } catch (err) {
          if (this.stopped || this.authHalted || generation !== this._runGeneration) {
            break;
          }
          this.logger.warn('重连前匿名身份探测失败，暂不发送设备令牌并退避重试', {
            streamKind,
            attempt,
            error: redactText(err instanceof Error ? err.message : String(err), [this.token]),
          });
          const backoffMs = Math.max(
            this._getRemainingRateLimitMs(),
            computeBackoffDelayMs(attempt, this.backoffScheduleMs, this.jitterFn),
          );
          attempt += 1;
          await this._sleep(backoffMs);
          continue;
        }
      }

      if (this.stopped || this.authHalted || generation !== this._runGeneration) {
        break;
      }

      // P1-12: re-check shared 429 cooldown RIGHT BEFORE dialing SSE (covers cooldown set while
      // `verifyRemoteIdentity` was in flight on this or the sibling stream)!
      const postVerifyCooldown = this._getRemainingRateLimitMs();
      if (postVerifyCooldown > 0) {
        await this._sleep(postVerifyCooldown);
        continue;
      }

      // P1-05 defense-in-depth: refuse to dial Bearer SSE if identity is not verified for this generation.
      if (this._verifiedIdentityGeneration !== generation) {
        continue;
      }

      const url =
        streamKind === 'notifications'
          ? `${this.baseUrl}/api/v1/notifications/stream`
          : `${this.baseUrl}/api/v1/events?after=${encodeURIComponent(this.eventCursor || 'latest')}`;

      assertSafeOrchestratorUrl(url);
      const controller = new AbortController();
      this._streamControllers.set(streamKind, controller);

      // Link stream controller to engine lifecycle controller
      const parentSignal = this._lifecycleController?.signal || null;
      const onParentAbort = () => {
        if (!controller.signal.aborted) controller.abort();
      };
      if (parentSignal) {
        if (parentSignal.aborted) {
          onParentAbort();
        } else {
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }

      /** @type {ReturnType<typeof setTimeout> | null} */
      let connectTimer = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let idleTimer = null;

      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (this.sseIdleTimeoutMs > 0 && !this.stopped && !this.authHalted) {
          idleTimer = setTimeout(() => {
            this.logger.warn('SSE 流空闲超时，主动重连', {
              streamKind,
              idleTimeoutMs: this.sseIdleTimeoutMs,
            });
            controller.abort();
          }, this.sseIdleTimeoutMs);
        }
      };

      const headers = this._buildAuthHeaders({
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      if (streamKind === 'events' && this.eventCursor) {
        headers['Last-Event-ID'] = this.eventCursor;
      }

      let fatalUnsupported = false;
      let streamDisconnectedAfterOpen = false;
      let rateLimitDelayMs = 0;

      try {
        // P2-06: arm connection handshake timer BEFORE awaiting response headers.
        if (this.sseConnectTimeoutMs > 0 && !this.stopped) {
          connectTimer = setTimeout(() => {
            this.logger.warn('SSE 等待响应头超时，主动中断并重连', {
              streamKind,
              connectTimeoutMs: this.sseConnectTimeoutMs,
            });
            controller.abort();
          }, this.sseConnectTimeoutMs);
        }

        const response = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers,
        });
        clearConnectTimer();

        if (response.status >= 300 && response.status < 400) {
          throw new Error(`SECURITY_BLOCKED_REDIRECT: SSE 拒绝跟随 ${response.status} 重定向`);
        }

        // P1-12: halt both streams immediately on 401/403/421
        if (response.status === 401 || response.status === 403 || response.status === 421) {
          this._haltForAuthFailure({
            code: response.status === 421 ? 'HOST_MISMATCH_421' : `AUTH_FAILED_${response.status}`,
            httpStatus: response.status,
            message: `SSE ${streamKind} 返回 HTTP ${response.status}`,
          });
          break;
        }

        // P1-12: honor 429 Retry-After shared across streams & reconcile
        if (response.status === 429) {
          rateLimitDelayMs = this._applyRateLimitCooldown(
            response,
            computeBackoffDelayMs(attempt, this.backoffScheduleMs, this.jitterFn),
          );
          throw new Error(`HTTP 429 rate limited on ${streamKind} stream`);
        }

        if (response.status === 404 || response.status === 501) {
          if (streamKind === 'notifications') {
            this.logger.warn(
              '远端未挂载 /api/v1/notifications/stream，将依赖 /api/v1/events 与未解决补偿',
              { httpStatus: response.status },
            );
            fatalUnsupported = true;
          } else {
            throw new Error(`HTTP ${response.status} on ${streamKind} stream`);
          }
        } else if (!response.ok) {
          throw new Error(`HTTP ${response.status} on ${streamKind} stream`);
        } else {
          // P1-04: verify Content-Type is `text/event-stream` before treating stream as open!
          const contentType =
            response.headers && typeof response.headers.get === 'function'
              ? response.headers.get('content-type')
              : '';
          if (!isEventStreamContentType(contentType)) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error(
              `SSE_INVALID_CONTENT_TYPE: ${streamKind} 流响应 Content-Type 非 text/event-stream (${contentType || 'missing'})`,
            );
          }

          const isReconnect = hasConnectedOnce || attempt > 0;
          hasConnectedOnce = true;
          attempt = 0;

          /** @type {{ headerAdoptedCursor: string | null }} */
          const streamCtx = { headerAdoptedCursor: null };
          let triggeredHeaderResetReconcile = false;

          // P2-16: adopt and persist valid `X-AO-Event-After` cursor reset from response headers
          if (streamKind === 'events' && response.headers && typeof response.headers.get === 'function') {
            const serverAfter = normalizeEventCursor(response.headers.get('x-ao-event-after'));
            if (serverAfter && serverAfter !== this.eventCursor) {
              const previousCursor = this.eventCursor;
              this.eventCursor = serverAfter;
              streamCtx.headerAdoptedCursor = serverAfter;
              this.markStateDirty();
              this.logger.info('采纳服务端 X-AO-Event-After 响应头游标', {
                previousCursor: previousCursor || '(none)',
                eventCursor: serverAfter,
              });
              if (previousCursor !== null && !isReconnect) {
                triggeredHeaderResetReconcile = true;
                void this.reconcileUnresolved('header_cursor_reset').catch((err) => {
                  if (!this.stopped) {
                    this.logger.warn('响应头游标重置补偿核对失败', { error: err });
                  }
                });
              }
            }
          }

          if (isReconnect) {
            this.stats.reconnects += 1;
            this.logger.info('SSE 流重连成功，执行未解决通知补偿核对', {
              streamKind,
              eventCursor: this.eventCursor,
            });
            if (!triggeredHeaderResetReconcile) {
              void this.reconcileUnresolved(`${streamKind}_reconnect`).catch((err) => {
                if (!this.stopped) {
                  this.logger.warn('断线重连后未解决补偿核对失败', { streamKind, error: err });
                }
              });
            }
          } else {
            this.logger.info('SSE 流已连接', { streamKind });
            // N04: if owed startup reconciliation has not yet succeeded (e.g. initial startup
            // probe failed transiently), ensure backfill runs upon first live stream open!
            if (this._startupReconcileOwed && !triggeredHeaderResetReconcile) {
              void this.reconcileUnresolved('startup_first_connect').catch((err) => {
                if (!this.stopped) {
                  this.logger.warn('首连补齐启动未解决通知核对失败', { streamKind, error: err });
                }
              });
            }
          }

          // P1-13: strictly require streaming `response.body.getReader()`; NEVER fall back to
          // buffering an unbounded full response via `response.text()`!
          if (!response.body || typeof response.body.getReader !== 'function') {
            await response.body?.cancel?.().catch(() => {});
            controller.abort();
            throw new Error(
              `SSE_STREAM_READER_UNAVAILABLE: ${streamKind} 流响应缺少流式 body.getReader()，已拒绝整包缓冲读取`,
            );
          }

          const parser = new SseChunkParser({
            maxFrameBytes: this.sseMaxFrameBytes,
            maxBufferBytes: this.sseMaxBufferBytes,
          });
          const deliverFrame = (frame) => {
            if (!this.stopped && !this.authHalted && generation === this._runGeneration) {
              this._handleSseFrame(streamKind, frame, streamCtx);
            }
          };
          resetIdleTimer();

          const reader = response.body.getReader();
          const onAbort = () => {
            void reader.cancel().catch(() => {});
          };
          if (controller.signal.aborted) {
            onAbort();
          } else {
            controller.signal.addEventListener('abort', onAbort, { once: true });
          }
          const decoder = new TextDecoder();
          try {
            while (!this.stopped && !this.authHalted && generation === this._runGeneration) {
              const { done, value } = await reader.read();
              if (done) break;
              resetIdleTimer();
              const text =
                typeof value === 'string' ? value : decoder.decode(value, { stream: true });
              // P1-13: deliver every complete prefix frame immediately via `deliverFrame` BEFORE
              // scanning trailing bytes so a trailing overflow NEVER swallows valid prefix frames!
              parser.feed(text, deliverFrame);
            }
            if (!this.stopped && !this.authHalted && generation === this._runGeneration) {
              const tail = decoder.decode();
              if (tail) {
                parser.feed(tail, deliverFrame);
              }
            }
          } catch (readErr) {
            if (readErr instanceof SseFrameOverflowError) {
              this.stats.sseFrameOverflows += 1;
              void reader.cancel().catch(() => {});
              controller.abort();
            }
            throw readErr;
          } finally {
            controller.signal.removeEventListener('abort', onAbort);
            reader.releaseLock();
          }

          streamDisconnectedAfterOpen = true;
        }
      } catch (err) {
        if (!this.stopped && !this.authHalted && generation === this._runGeneration) {
          this.logger.warn('SSE 流中断，准备指数退避重连', {
            streamKind,
            attempt,
            error: redactText(err instanceof Error ? err.message : String(err), [this.token]),
          });
        }
      } finally {
        clearConnectTimer();
        if (idleTimer) clearTimeout(idleTimer);
        if (parentSignal) {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
        if (this._streamControllers.get(streamKind) === controller) {
          this._streamControllers.delete(streamKind);
        }
      }

      if (this.stopped || this.authHalted || fatalUnsupported || generation !== this._runGeneration) {
        break;
      }

      if (streamDisconnectedAfterOpen && !this.stopped) {
        this.logger.info('SSE 连接已关闭，准备重连', { streamKind });
      }

      const backoffDelayMs = computeBackoffDelayMs(attempt, this.backoffScheduleMs, this.jitterFn);
      const delayMs = Math.max(backoffDelayMs, rateLimitDelayMs, this._getRemainingRateLimitMs());
      attempt += 1;
      await this._sleep(delayMs);
    }
  }

  /**
   * Interruptible sleep bound to the engine lifecycle AbortController (P1-14).
   * Always resolves immediately when `stop()` or `_haltForAuthFailure()` fires.
   *
   * @param {number} ms
   */
  _sleep(ms) {
    if (this.stopped || this.authHalted || ms <= 0) return Promise.resolve();
    const signal = this._lifecycleController?.signal || null;
    if (signal?.aborted) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(entry.timer);
        entry.cleanup();
        this._activeSleeps.delete(entry);
        resolve();
      };

      const onAbort = () => done();
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const entry = {
        timer: setTimeout(done, ms),
        resolve: done,
        cleanup: () => {
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
        },
      };
      this._activeSleeps.add(entry);
    });
  }
}
