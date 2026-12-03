import { create } from 'zustand';
import {
  AOEventStreamClient,
  normalizeDeprioritizedKey,
  type AOStreamEvent,
  type EventStreamMode,
  type EventStreamStatus,
} from '../api';
import { useHostsStore } from './hostsStore';

const CURSOR_STORAGE_KEY = 'ao.harmony.event-cursors.v1';
const MAX_RECENT_EVENTS = 50;

type EventListener = (event: AOStreamEvent) => void;
type PollTickListener = () => void;

const eventListeners = new Set<EventListener>();
const pollListeners = new Set<PollTickListener>();
let activeStream: AOEventStreamClient | null = null;
let activeStreamKey: string | null = null;

function loadCursors(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(CURSOR_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveCursors(cursors: Record<string, string>): void {
  try {
    window.localStorage.setItem(CURSOR_STORAGE_KEY, JSON.stringify(cursors));
  } catch {
    // ignore
  }
}

export interface EventsStoreState {
  connectedHostId: string | null;
  status: EventStreamStatus;
  mode: EventStreamMode;
  attempt: number;
  lastError: string | null;
  lastEventAt: number | null;
  lastPollAt: number | null;
  revision: number;
  cursorByHost: Record<string, string>;
  recentEvents: AOStreamEvent[];

  connectHostStream: (params: {
    hostId: string;
    baseUrl: string;
    token: string;
    forcePolling?: boolean;
    connectTimeoutMs?: number;
    idleTimeoutMs?: number;
    stableWindowMs?: number;
    failoverThreshold?: number;
    onEndpointFailoverNeeded?: (info: {
      hostId: string;
      baseUrl: string;
      failedBaseUrl: string;
      consecutiveFailures: number;
      error?: string;
    }) => void;
  }) => void;
  disconnectStream: () => void;
  subscribeEvents: (listener: EventListener) => () => void;
  subscribePollTicks: (listener: PollTickListener) => () => void;
}

export const useEventsStore = create<EventsStoreState>((set, get) => ({
  connectedHostId: null,
  status: 'idle',
  mode: 'sse',
  attempt: 0,
  lastError: null,
  lastEventAt: null,
  lastPollAt: null,
  revision: 0,
  cursorByHost: typeof window !== 'undefined' ? loadCursors() : {},
  recentEvents: [],

  connectHostStream({
    hostId,
    baseUrl,
    token,
    forcePolling,
    connectTimeoutMs,
    idleTimeoutMs,
    stableWindowMs,
    failoverThreshold,
    onEndpointFailoverNeeded,
  }) {
    const canonicalBaseUrl = normalizeDeprioritizedKey(baseUrl);
    const nextKey = `${hostId}|${canonicalBaseUrl}|${token.slice(0, 8)}|${Boolean(forcePolling)}`;
    if (activeStream && activeStreamKey === nextKey) {
      return;
    }

    if (activeStream) {
      // Clear module slot BEFORE stopping so synchronous/late callbacks from
      // the previous client instance cannot mutate the new host's store state.
      const prevStream = activeStream;
      activeStream = null;
      activeStreamKey = null;
      prevStream.stop();
    }

    const initialCursor = get().cursorByHost[hostId] ?? null;

    const stream = new AOEventStreamClient({
      hostId,
      baseUrl,
      token,
      initialCursor,
      forcePolling,
      connectTimeoutMs,
      idleTimeoutMs,
      stableWindowMs,
      failoverThreshold,
      onEndpointFailoverNeeded: (info) => {
        if (activeStream !== stream) return;
        if (onEndpointFailoverNeeded) {
          onEndpointFailoverNeeded(info);
          return;
        }
        const hostsState = useHostsStore.getState();
        if (hostsState.activeHostId !== info.hostId) return;
        const conn = hostsState.connectionStates[info.hostId];
        if (conn?.status === 'probing') return;
        if (
          conn?.status === 'locked_out' &&
          conn.lockoutUntil !== null &&
          Date.now() < conn.lockoutUntil
        ) {
          return;
        }
        // P1-04: carry canonical failedBaseUrl (scheme+host lowercased, basePath case preserved)
        // so probeHost temporarily deprioritizes an endpoint whose /identity is healthy but SSE is broken.
        void hostsState
          .probeHost(info.hostId, {
            deprioritizeBaseUrl: normalizeDeprioritizedKey(info.failedBaseUrl),
          })
          .catch(() => {
            // probeHost records offline state internally
          });
      },
      onCursorChange: (cursor) => {
        if (activeStream !== stream) return;
        const nextCursors = { ...get().cursorByHost, [hostId]: cursor };
        saveCursors(nextCursors);
        set({ cursorByHost: nextCursors });
      },
      onCursorReset: () => {
        if (activeStream !== stream) return;
        set((s) => ({ revision: s.revision + 1 }));
      },
      onEvent: (event) => {
        if (activeStream !== stream) return;
        set((s) => ({
          lastEventAt: event.receivedAt,
          revision: s.revision + 1,
          recentEvents: [event, ...s.recentEvents].slice(0, MAX_RECENT_EVENTS),
        }));
        for (const fn of eventListeners) {
          fn(event);
        }
      },
      onPollTick: () => {
        if (activeStream !== stream) return;
        set((s) => ({
          lastPollAt: Date.now(),
          revision: s.revision + 1,
        }));
        for (const fn of pollListeners) {
          fn();
        }
      },
      onStateChange: ({ status, mode, attempt, error }) => {
        if (activeStream !== stream) return;
        set({
          connectedHostId: hostId,
          status,
          mode,
          attempt,
          lastError: error ?? null,
        });
      },
    });

    activeStream = stream;
    activeStreamKey = nextKey;
    set({
      connectedHostId: hostId,
      mode: stream.getMode(),
      status: 'connecting',
      lastError: null,
    });
    stream.start();
  },

  disconnectStream() {
    if (activeStream) {
      const prevStream = activeStream;
      activeStream = null;
      activeStreamKey = null;
      prevStream.stop();
    }
    set({
      connectedHostId: null,
      status: 'stopped',
      attempt: 0,
      lastError: null,
    });
  },

  subscribeEvents(listener) {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  },

  subscribePollTicks(listener) {
    pollListeners.add(listener);
    return () => {
      pollListeners.delete(listener);
    };
  },
}));
