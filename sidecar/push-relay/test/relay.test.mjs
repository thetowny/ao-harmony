import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HuaweiPushClient, buildClickAction } from '../src/huaweiPush.mjs';
import {
  BoundedLruCache,
  DEFAULT_SESSION_STATE_MAX_ENTRIES,
  PushRelayEngine,
  SseChunkParser,
  SseFrameOverflowError,
  TURN_COMPLETED_SAFE_BODY,
  classifySessionLifecycleState,
  interpretSseFrame,
  isWithinQuietHours,
  loadRelayState,
  matchesResolutionSignal,
  mergeSessionNotifications,
  normalizeNotificationRecord,
  parseRetryAfterMs,
  saveRelayState,
} from '../src/relay.mjs';
import { SecurityError, createSafeLogger, hashPushToken } from '../src/security.mjs';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(stepMs);
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createControllableSseResponse(status = 200, extraHeaders = {}) {
  let streamController;
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    response: new Response(body, {
      status,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        ...extraHeaders,
      },
    }),
    push(text) {
      streamController.enqueue(encoder.encode(text));
    },
    close() {
      try {
        streamController.close();
      } catch {
        // already closed
      }
    },
    error(err) {
      try {
        streamController.error(err);
      } catch {
        // already closed
      }
    },
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

test('P0-01 & P1-06: PushRelayEngine rejects :3001 domains/loopback and public HTTP at construction with zero fetch calls', () => {
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    return jsonResponse({});
  };

  for (const badUrl of [
    'http://127.0.0.1:3001',
    'http://home-pc.local:3001',
    'https://ao.example.com:3001',
    'http://[::ffff:127.0.0.1]:3001',
    'http://203.0.113.10:3011',
    'http://ao.example.com:3011',
  ]) {
    assert.throws(
      () =>
        new PushRelayEngine({
          baseUrl: badUrl,
          token: 'aod_test_token_123456',
          notifiers: [],
          fetchImpl,
        }),
      SecurityError,
    );
  }
  assert.equal(fetchCalled, false);
});

test('P2-07: SseChunkParser handles byte-level cross-chunk CRLF splits without creating bogus frame boundaries', () => {
  const parser = new SseChunkParser();
  assert.deepEqual(parser.feed(': keepalive\r'), []);
  assert.deepEqual(parser.feed('\n\r'), []);
  assert.deepEqual(parser.feed('\n'), []);

  // Split EVERY CRLF right between '\r' and '\n' across adjacent chunks!
  const chunks = [
    'id: 42\r',
    '\nevent: cur',
    'sor\r',
    '\ndata: {"a":1}\r',
    '\ndata: line2\r',
    '\n\r',
    '\n',
  ];
  const collected = [];
  for (const chunk of chunks) {
    collected.push(...parser.feed(chunk));
  }
  assert.equal(collected.length, 1);
  assert.deepEqual(collected[0], { id: '42', event: 'cursor', data: '{"a":1}\nline2' });

  // Also test bare CR followed by normal text (not LF)
  const parser2 = new SseChunkParser();
  assert.deepEqual(parser2.feed('id: 9\r'), []);
  const frames2 = parser2.feed('data: ok\r\r');
  assert.equal(frames2.length, 1);
  assert.deepEqual(frames2[0], { id: '9', event: 'message', data: 'ok' });
});

test('P1-13: SseChunkParser enforces independent maxFrameBytes and maxBufferBytes caps and SSE reconnect preserves last cursor', async () => {
  // 1. Buffer cap overflow without any frame boundary
  const bufParser = new SseChunkParser({ maxFrameBytes: 1024, maxBufferBytes: 32 });
  assert.throws(
    () => bufParser.feed('data: ' + 'x'.repeat(40)),
    (err) => err instanceof SseFrameOverflowError && err.kind === 'buffer',
  );
  // Parser must have reset its buffer so subsequent valid frame parses cleanly
  const afterReset = bufParser.feed('id: 1\ndata: ok\n\n');
  assert.equal(afterReset.length, 1);

  // 2. Frame cap overflow even when buffer cap is larger
  const frameParser = new SseChunkParser({ maxFrameBytes: 24, maxBufferBytes: 256 });
  assert.throws(
    () => frameParser.feed('data: ' + 'y'.repeat(30) + '\n\n'),
    (err) => err instanceof SseFrameOverflowError && err.kind === 'frame',
  );

  // 3. End-to-end SSE stream overflow closes stream, reconnects, and preserves last complete cursor!
  let eventsAttempt = 0;
  const eventRequests = [];
  let stream1;
  let stream2;

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_overflow_token_1234',
    hostId: 'h_overflow',
    reconcileOnStart: false,
    sseMaxFrameBytes: 64,
    sseMaxBufferBytes: 64,
    backoffScheduleMs: [15],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_overflow', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        return jsonResponse({ notifications: [] });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsAttempt += 1;
        eventRequests.push(url);
        if (eventsAttempt === 1) {
          stream1 = createControllableSseResponse(200);
          return stream1.response;
        }
        stream2 = createControllableSseResponse(200);
        return stream2.response;
      }
      return jsonResponse({}, 404);
    },
    notifiers: [],
  });

  await engine.start();
  await waitFor(() => Boolean(stream1));

  // First deliver a valid complete cursor frame
  stream1.push('event: cursor\nid: 777\ndata: {}\n\n');
  await waitFor(() => engine.eventCursor === '777');

  // Now push an oversized incomplete frame (with a fake id: 999 inside) -> must overflow, discard, reconnect from 777!
  stream1.push(`id: 999\ndata: ${'A'.repeat(120)}`);
  await waitFor(() => eventsAttempt >= 2);
  assert.equal(engine.eventCursor, '777');
  assert.ok(eventRequests[1].endsWith('/api/v1/events?after=777'));
  assert.ok(engine.stats.sseFrameOverflows >= 1);

  await engine.stop();
});

test('BoundedLruCache bounds size, updates LRU recency, and expires entries by TTL', () => {
  let now = 10_000;
  const cache = new BoundedLruCache({ maxEntries: 2, ttlMs: 1000, nowFn: () => now });
  cache.add('k1');
  cache.add('k2');
  assert.equal(cache.has('k1'), true);
  cache.add('k3');
  assert.equal(cache.has('k1'), true);
  assert.equal(cache.has('k2'), false);
  assert.equal(cache.has('k3'), true);
  assert.equal(cache.size, 2);

  now += 1500;
  assert.equal(cache.has('k1'), false);
  assert.equal(cache.size, 0);
});

test('isWithinQuietHours evaluates overnight, daytime, and allowTypes rules in Asia/Shanghai', () => {
  const overnight = {
    enabled: true,
    start: '23:00',
    end: '08:00',
    timeZone: 'Asia/Shanghai',
    allowTypes: [],
  };
  assert.equal(
    isWithinQuietHours(overnight, Date.parse('2026-12-03T01:30:00+08:00'), 'needs_input'),
    true,
  );
  assert.equal(
    isWithinQuietHours(overnight, Date.parse('2026-12-03T23:15:00+08:00'), 'needs_input'),
    true,
  );
  assert.equal(
    isWithinQuietHours(overnight, Date.parse('2026-12-03T10:00:00+08:00'), 'needs_input'),
    false,
  );

  const allowUrgent = { ...overnight, allowTypes: ['needs_input'] };
  assert.equal(
    isWithinQuietHours(allowUrgent, Date.parse('2026-12-03T01:30:00+08:00'), 'needs_input'),
    false,
  );
  assert.equal(
    isWithinQuietHours(allowUrgent, Date.parse('2026-12-03T01:30:00+08:00'), 'ready_to_merge'),
    true,
  );
  assert.equal(
    isWithinQuietHours(allowUrgent, Date.parse('2026-12-03T01:30:00+08:00'), 'turn_completed'),
    true,
  );
});

test('P2-12: normalizeNotificationRecord preserves target.kind for PR and session notifications', () => {
  const prNotif = normalizeNotificationRecord({
    id: 'n-pr-1',
    type: 'ready_to_merge',
    sessionId: 'sess-1',
    prUrl: 'https://github.com/acme/repo/pull/42',
    target: {
      kind: 'pr',
      sessionId: 'sess-1',
      prUrl: 'https://github.com/acme/repo/pull/42',
    },
    title: 'PR #42 ready',
    body: 'CI passed',
  });
  assert.equal(prNotif.targetKind, 'pr');
  assert.equal(prNotif.prUrl, 'https://github.com/acme/repo/pull/42');
  assert.equal(prNotif.sessionId, 'sess-1');
});

test('P1-04: rejects 2xx non-text/event-stream SSE responses (e.g. HTML error page) and retries with backoff', async () => {
  let attempts = 0;
  let validStream;

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_ct_token_1234',
    hostId: 'h_ct',
    reconcileOnStart: false,
    backoffScheduleMs: [15, 25],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_ct', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        attempts += 1;
        if (attempts <= 2) {
          // Proxy 200 OK HTML error page -> MUST NOT be accepted as connected SSE!
          return new Response('<html><body>Bad Gateway Page</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        validStream = createControllableSseResponse(200);
        return validStream.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [],
  });

  await engine.start();
  await waitFor(() => attempts >= 3 && Boolean(validStream));
  validStream.push('event: cursor\nid: 500\ndata: {}\n\n');
  await waitFor(() => engine.eventCursor === '500');
  await engine.stop();
});

test('P1-05: anonymous /api/v1/identity runs BEFORE Bearer on start and reconnect; halts immediately on hostId/version mismatch', async () => {
  // Case 1: Startup hostId mismatch -> ZERO Bearer requests ever sent!
  const startupCalls = [];
  const engineMismatch = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_secret_never_send_to_wrong_host',
    hostId: 'h_expected_A',
    reconcileOnStart: true,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url, init) => {
      startupCalls.push({ url, auth: init?.headers?.Authorization || null });
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_rogue_B', apiVersion: 1 });
      }
      return jsonResponse({});
    },
    notifiers: [],
  });

  await assert.rejects(
    () => engineMismatch.start(),
    (err) => err instanceof SecurityError && err.code === 'HOST_IDENTITY_MISMATCH',
  );
  assert.equal(engineMismatch.authHalted, true);
  assert.equal(startupCalls.length, 1);
  assert.equal(startupCalls[0].auth, null, 'identity probe must be strictly anonymous');

  // Case 2: Reconnect after DHCP swaps host -> detects new hostId anonymously and sends ZERO Bearer after swap!
  let currentRemoteHost = 'h_host_A';
  let bearerCallsAfterSwap = 0;
  let eventsStream1;

  const engineReconnect = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_secret_reconnect_check',
    hostId: 'h_host_A',
    reconcileOnStart: false,
    backoffScheduleMs: [15],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url, init) => {
      const hasAuth = Boolean(init?.headers?.Authorization);
      if (url.endsWith('/api/v1/identity')) {
        assert.equal(hasAuth, false, 'identity check must NEVER carry Authorization');
        return jsonResponse({ hostId: currentRemoteHost, apiVersion: 1 });
      }
      if (currentRemoteHost !== 'h_host_A' && hasAuth) {
        bearerCallsAfterSwap += 1;
      }
      if (url.includes('/api/v1/events')) {
        eventsStream1 = createControllableSseResponse(200);
        return eventsStream1.response;
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });

  await engineReconnect.start();
  await waitFor(() => Boolean(eventsStream1));

  // Simulate DHCP reassigning the IP to another host while stream drops
  currentRemoteHost = 'h_different_host_B';
  eventsStream1.close();

  await waitFor(() => engineReconnect.authHalted === true);
  assert.equal(engineReconnect.authHaltReason?.code, 'HOST_IDENTITY_MISMATCH');
  assert.equal(bearerCallsAfterSwap, 0, 'must NOT send Bearer token to swapped host');
  await engineReconnect.stop();
});

test('P1-09: persists pendingDeliveries before send, retries failures, recovers after restart without re-sending succeeded channels', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p109-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    const chACalls = [];
    const chBCalls = [];
    let chAShouldFail = true;

    const makeNotifiers = () => [
      {
        channelId: 'ch_a',
        async sendNotification(n) {
          chACalls.push(n.id);
          if (chAShouldFail) {
            return { ok: false, httpStatus: 503, retryable: true, code: 'HTTP_503' };
          }
          return { ok: true };
        },
      },
      {
        channelId: 'ch_b',
        async sendNotification(n) {
          chBCalls.push(n.id);
          return { ok: true };
        },
      },
    ];

    const engine1 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p109_token_1234',
      hostId: 'h_p109',
      statePath,
      graceMs: 0,
      sessionDebounceMs: 0,
      deliveryBackoffScheduleMs: [60_000], // long backoff so we stop & simulate crash before retry fires
      jitterFn: () => 0,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_p109', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: makeNotifiers(),
    });

    await engine1.start();
    engine1.ingestNotification({
      id: 'notif-durable-1',
      type: 'ready_to_merge',
      title: 'PR Ready',
      body: 'CI passed',
      sessionId: 'sess-durable',
    });

    await waitFor(() => chACalls.length === 1 && chBCalls.length === 1);
    await engine1.stop();

    // Inspect persisted state after engine1 stops mid-retry:
    // - pendingDeliveries MUST contain notif-durable-1 with succeededChannels=['ch_b']
    // - recentDedup MUST NOT yet suppress notif-durable-1!
    const midState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(midState.pendingDeliveries.length, 1);
    assert.deepEqual(midState.pendingDeliveries[0].succeededChannels, ['ch_b']);
    assert.equal(midState.recentDedup.length, 0);

    // Restart engine2 with Channel A now healthy (simulate restart after nextRetryAt passes by adjusting clock)
    chAShouldFail = false;
    const futureNow = Date.now() + 120_000;
    const engine2 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p109_token_1234',
      hostId: 'h_p109',
      statePath,
      graceMs: 0,
      sessionDebounceMs: 0,
      reconcileOnStart: false,
      nowFn: () => futureNow,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_p109', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: makeNotifiers(),
    });

    await engine2.start();
    await waitFor(() => chACalls.length === 2);
    await wait(30);
    // Channel B MUST NOT receive a duplicate send!
    assert.equal(chBCalls.length, 1, 'already-succeeded channel must not be sent twice on recovery');
    assert.equal(engine2.stats.recoveredDeliveries, 1);

    await engine2.stop();

    // After full delivery, pendingDeliveries must be empty and recentDedup must be populated!
    const finalState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(finalState.pendingDeliveries.length, 0);
    assert.equal(finalState.recentDedup.length, 1);

    // Also verify: zero active notifiers MUST NOT write dedupCache (deferred until enabled on restart)
    const statePath2 = path.join(tempDir, 'state-zero-ch.json');
    const engineZero = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p109_zero_1234',
      hostId: 'h_p109_zero',
      statePath: statePath2,
      graceMs: 0,
      sessionDebounceMs: 0,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return jsonResponse({ hostId: 'h_p109_zero', apiVersion: 1 });
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });
    await engineZero.start();
    engineZero.ingestNotification({
      id: 'notif-no-channel',
      type: 'ready_to_merge',
      title: 'Deferred',
      body: 'No channel yet',
      sessionId: 'sess-zero',
    });
    await wait(30);
    await engineZero.stop();

    const zeroState = JSON.parse(await fs.readFile(statePath2, 'utf8'));
    assert.equal(zeroState.recentDedup.length, 0);
    assert.equal(zeroState.pendingDeliveries.length, 1);

    const recovered = [];
    const engineEnabled = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p109_zero_1234',
      hostId: 'h_p109_zero',
      statePath: statePath2,
      graceMs: 0,
      sessionDebounceMs: 0,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return jsonResponse({ hostId: 'h_p109_zero', apiVersion: 1 });
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [
        {
          channelId: 'ch_new',
          async sendNotification(n) {
            recovered.push(n.id);
            return { ok: true };
          },
        },
      ],
    });
    await engineEnabled.start();
    await waitFor(() => recovered.length === 1);
    assert.equal(recovered[0], 'notif-no-channel');
    await engineEnabled.stop();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-10: paginates fetchUnresolvedNotifications via nextCursor and NEVER cancels pending items when pagination is incomplete', async () => {
  // Case 1: Full 2-page pagination finds item on page 2 -> item is NOT cancelled!
  const sentFull = [];
  const requestedUrls = [];
  const engine1 = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_page_token_1234',
    hostId: 'h_page',
    graceMs: 25,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    maxUnresolvedPages: 5,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_page', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        if (!url.includes('cursor=')) {
          return jsonResponse({
            notifications: [
              { id: 'n-page-1', type: 'needs_input', sessionId: 's1', title: 'P1', body: 'P1' },
            ],
            nextCursor: 'cur_page_2',
          });
        }
        return jsonResponse({
          notifications: [
            { id: 'n-page-2', type: 'needs_input', sessionId: 's2', title: 'P2', body: 'P2' },
          ],
          nextCursor: '',
        });
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [
      {
        async sendNotification(n) {
          sentFull.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engine1.stopped = false;

  engine1.ingestNotification({
    id: 'n-page-2',
    type: 'needs_input',
    title: 'Page 2 approval',
    body: 'Must survive recheck',
    sessionId: 's2',
  });
  await waitFor(() => sentFull.includes('n-page-2'));
  assert.ok(requestedUrls.some((u) => u.includes('cursor=cur_page_2')));
  assert.equal(engine1.stats.suppressedResolvedOnRecheck, 0);
  await engine1.stop();

  // Case 2: Truncated pagination (maxUnresolvedPages=1 while nextCursor still non-empty) -> NEVER cancels pending item!
  const sentTrunc = [];
  const engine2 = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_page_trunc_1234',
    hostId: 'h_trunc',
    graceMs: 25,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    maxUnresolvedPages: 1,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_trunc', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        return jsonResponse({
          notifications: [
            { id: 'n-other', type: 'needs_input', sessionId: 's1', title: 'Other', body: 'Other' },
          ],
          nextCursor: 'more_pages_exist',
        });
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          sentTrunc.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engine2.stopped = false;

  engine2.ingestNotification({
    id: 'n-on-unfetched-page',
    type: 'needs_input',
    title: 'Page 21 item',
    body: 'Must NOT be dropped when snapshot is incomplete',
    sessionId: 's21',
  });
  await waitFor(() => sentTrunc.includes('n-on-unfetched-page'));
  assert.equal(engine2.stats.suppressedResolvedOnRecheck, 0);
  await engine2.stop();
});

test('P1-11, P2-15 & P2-18: grace/resolution race ordering, strict requestId matching, and single-flight shared snapshots', async () => {
  // 1. P2-15 strict priority matching unit checks
  const itemReq1 = { id: 'n-1', requestId: 'req-1', sessionId: 'sess-A', type: 'needs_input' };
  const itemReq2 = { id: 'n-2', requestId: 'req-2', sessionId: 'sess-A', type: 'needs_input' };
  assert.equal(
    matchesResolutionSignal(itemReq1, { requestId: 'req-1', sessionId: 'sess-A' }),
    true,
  );
  assert.equal(
    matchesResolutionSignal(itemReq2, { requestId: 'req-1', sessionId: 'sess-A' }),
    false,
    'requestId mismatch MUST NOT fall back to sessionId and kill concurrent request!',
  );
  assert.equal(
    matchesResolutionSignal(itemReq2, { notificationId: 'n-1', sessionId: 'sess-A' }),
    false,
    'notificationId mismatch MUST NOT fall back to sessionId!',
  );
  assert.equal(
    matchesResolutionSignal(itemReq2, { sessionId: 'sess-A' }, { graceEventTypes: new Set(['needs_input']) }),
    true,
    'sessionId fallback allowed ONLY when both notificationId and requestId are absent',
  );

  // 2. P1-11 race: live resolution & duplicate arriving WHILE grace HTTP recheck is in flight!
  let resolveGraceHttp;
  const sent = [];
  let unresolvedCallCount = 0;

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_race_token_1234',
    hostId: 'h_race',
    graceMs: 25,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_race', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        unresolvedCallCount += 1;
        await new Promise((r) => {
          resolveGraceHttp = r;
        });
        return jsonResponse({
          notifications: [
            {
              id: 'n-race-cancel',
              requestId: 'req-cancel',
              type: 'needs_input',
              sessionId: 'sess-race',
              title: 'Will be resolved mid-flight',
              body: 'body',
            },
            {
              id: 'n-race-keep',
              requestId: 'req-keep',
              type: 'needs_input',
              sessionId: 'sess-race',
              title: 'Concurrent request in same session',
              body: 'body',
            },
          ],
        });
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          sent.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engine.stopped = false;

  // Schedule BOTH concurrent requests in the same session at the same time (also verifies P2-18 shared snapshot!)
  engine.ingestNotification({
    id: 'n-race-cancel',
    requestId: 'req-cancel',
    type: 'needs_input',
    sessionId: 'sess-race',
    title: 'Req 1',
    body: 'body',
  });
  engine.ingestNotification({
    id: 'n-race-keep',
    requestId: 'req-keep',
    type: 'needs_input',
    sessionId: 'sess-race',
    title: 'Req 2',
    body: 'body',
  });

  // Wait until the single coalesced grace HTTP recheck is in flight
  await waitFor(() => typeof resolveGraceHttp === 'function');
  // P2-18: both simultaneously expiring grace items MUST share ONE HTTP request!
  assert.equal(unresolvedCallCount, 1);

  // Duplicate arriving mid-recheck MUST be suppressed (not re-scheduled!)
  const midDup = engine.ingestNotification({
    id: 'n-race-keep',
    requestId: 'req-keep',
    type: 'needs_input',
    sessionId: 'sess-race',
    title: 'Req 2 dup',
    body: 'body',
  });
  assert.equal(midDup.accepted, false);
  assert.equal(midDup.reason, 'duplicate');

  // Live resolution for ONLY req-cancel arrives mid-recheck (P1-11 + P2-15!)
  const cancelledCount = engine.handleResolution({
    requestId: 'req-cancel',
    sessionId: 'sess-race',
  });
  assert.equal(cancelledCount, 1);

  // Now complete the stale HTTP recheck which still listed BOTH items as unresolved
  resolveGraceHttp();
  await waitFor(() => sent.length === 1);
  await wait(30);

  // ONLY n-race-keep should be pushed; n-race-cancel was cancelled mid-recheck and MUST NOT be pushed!
  assert.deepEqual(sent, ['n-race-keep']);
  assert.equal(engine.stats.suppressedResolvedDuringGrace, 1);
  await engine.stop();

  // 3. P2-18 single-flight reconcile coalescing + P1-11 tombstone preventing stale reconcile resurrection
  let releaseReconcile1;
  let recCalls = 0;
  const sentRec = [];
  const engineRec = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_rec_token_1234',
    hostId: 'h_rec',
    graceMs: 0,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_rec', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        recCalls += 1;
        if (recCalls === 1) {
          await new Promise((r) => {
            releaseReconcile1 = r;
          });
          return jsonResponse({
            notifications: [
              {
                id: 'n-resolved-during-reconcile',
                type: 'ready_to_merge',
                sessionId: 'sess-x',
                title: 'Stale item',
                body: 'Should not resurrect',
              },
            ],
          });
        }
        return jsonResponse({ notifications: [] });
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          sentRec.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engineRec.stopped = false;

  // Fire 4 concurrent reconcileUnresolved calls -> only 1 HTTP call in flight + at most 1 coalesced follow-up!
  const p1 = engineRec.reconcileUnresolved('hint1');
  const p2 = engineRec.reconcileUnresolved('hint2');
  const p3 = engineRec.reconcileUnresolved('hint3');
  const p4 = engineRec.reconcileUnresolved('hint4');
  await waitFor(() => typeof releaseReconcile1 === 'function');
  assert.equal(recCalls, 1);

  // Resolve n-resolved-during-reconcile while reconcile #1 is still in flight -> leaves tombstone!
  engineRec.handleResolution({ notificationId: 'n-resolved-during-reconcile' });

  releaseReconcile1();
  await Promise.all([p1, p2, p3, p4]);
  await waitFor(() => recCalls === 2);
  await wait(20);
  // Stale reconcile #1 MUST NOT resurrect the tombstoned notification, and 4 calls collapsed to 2 (never 4)!
  assert.deepEqual(sentRec, []);
  assert.equal(recCalls, 2);
  await engineRec.stop();
});

test('P1-12: 401/421 immediately halts both SSE streams; 429 Retry-After enforces shared cooldown across streams and reconcile', async () => {
  // Helper unit checks for Retry-After seconds & HTTP-date
  assert.equal(parseRetryAfterMs('30', 1_000_000), 30_000);
  const futureHttpDate = new Date(1_000_000 + 12_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureHttpDate, 1_000_000), 12_000);
  assert.equal(parseRetryAfterMs('invalid', 1_000_000), null);

  // Case 1: HTTP 401 on /events immediately halts BOTH /events and /notifications/stream (no retry storm!)
  let sseCalls = 0;
  let haltCallbackReason = null;
  const engine401 = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_revoked_token_1234',
    hostId: 'h_401',
    reconcileOnStart: false,
    backoffScheduleMs: [10],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    onAuthHalt: (reason) => {
      haltCallbackReason = reason;
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_401', apiVersion: 1 });
      sseCalls += 1;
      if (url.includes('/api/v1/events')) {
        return jsonResponse({ error: 'revoked' }, 401);
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });

  await engine401.start();
  await waitFor(() => engine401.authHalted === true);
  await wait(50);
  assert.equal(haltCallbackReason?.httpStatus, 401);
  assert.ok(sseCalls <= 2, `Expected both streams to halt immediately without retrying, got ${sseCalls} calls`);
  await engine401.stop();

  // Case 2: HTTP 421 host mismatch halts immediately
  const engine421 = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_421_token_1234',
    hostId: 'h_421',
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_421', apiVersion: 1 });
      return jsonResponse({ error: 'wrong host' }, 421);
    },
    notifiers: [],
  });
  await engine421.start();
  await waitFor(() => engine421.authHalted === true);
  assert.equal(engine421.authHaltReason?.code, 'HOST_MISMATCH_421');
  await engine421.stop();

  // Case 3: HTTP 429 with Retry-After sets shared rateLimitUntilMs respected by reconcile & both streams
  let rateLimitedOnce = false;
  let unresolvedCallsDuringCooldown = 0;
  let streamRequests = 0;

  const engine429 = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_429_token_1234',
    hostId: 'h_429',
    reconcileOnStart: false,
    backoffScheduleMs: [5],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_429', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        unresolvedCallsDuringCooldown += 1;
        return jsonResponse({ notifications: [] });
      }
      streamRequests += 1;
      if (!rateLimitedOnce && url.includes('/api/v1/events')) {
        rateLimitedOnce = true;
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '0.15' },
        });
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });

  await engine429.start();
  await waitFor(() => engine429.stats.rateLimitCooldowns >= 1);
  // Trigger reconcile immediately during cooldown -> MUST defer and NOT hit unresolved endpoint immediately!
  await engine429.reconcileUnresolved('during_429');
  assert.equal(unresolvedCallsDuringCooldown, 0);
  // After cooldown passes, stream recovers cleanly
  await waitFor(() => streamRequests >= 3, 2000);
  await engine429.stop();
});

test('P1-14 & P2-06: stop() resolves immediately during long backoff _sleep and aborts hanging SSE handshake', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-stop-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    let attempts = 0;
    const engine = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_stop_token_1234',
      hostId: 'h_stop',
      statePath,
      reconcileOnStart: false,
      backoffScheduleMs: [60_000], // 60-second backoff sleep!
      jitterFn: () => 0,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_stop', apiVersion: 1 });
        attempts += 1;
        return jsonResponse({ error: 'temp unavailable' }, 503);
      },
      notifiers: [],
    });

    await engine.start();
    // Wait until both loops hit 503 and enter 60s `_sleep`
    await waitFor(() => attempts >= 2);
    await wait(20);

    const t0 = Date.now();
    await engine.stop();
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `stop() must resolve immediately during 60s backoff sleep, took ${elapsed}ms`);
    // Final state file MUST be written before stop() resolves!
    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(saved.hostId, 'h_stop');

    // Also test P2-06: hanging SSE response headers aborted cleanly by sseConnectTimeoutMs & stop()
    let abortedHandshake = false;
    const engineHang = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_hang_token_1234',
      hostId: 'h_hang',
      reconcileOnStart: false,
      sseConnectTimeoutMs: 40,
      backoffScheduleMs: [60_000],
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_hang', apiVersion: 1 });
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            abortedHandshake = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      },
      notifiers: [],
    });
    await engineHang.start();
    await waitFor(() => abortedHandshake === true, 1000);
    const t1 = Date.now();
    await engineHang.stop();
    assert.ok(Date.now() - t1 < 500);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P2-08: rapid cursor mutations coalesce through single-flight persistence and persist latest cursor on stop()', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p208-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    let eventsStream;
    const engine = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p208_token_1234',
      hostId: 'h_p208',
      statePath,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_p208', apiVersion: 1 });
        if (url.includes('/api/v1/events')) {
          eventsStream = createControllableSseResponse(200);
          return eventsStream.response;
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });

    await engine.start();
    await waitFor(() => Boolean(eventsStream));

    // Burst 25 cursor frames in a single synchronous wave
    let burst = '';
    for (let i = 1; i <= 25; i += 1) {
      burst += `event: cursor\nid: ${1000 + i}\ndata: {}\n\n`;
    }
    eventsStream.push(burst);
    await waitFor(() => engine.eventCursor === '1025');

    await engine.stop();
    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(saved.eventCursor, '1025');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P2-16: adopts and persists X-AO-Event-After cursor reset header, reconciles once, and avoids duplicate reconcile on matching anchor frame', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p216-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    // Pre-seed stale cursor '100' on disk
    await fs.writeFile(
      statePath,
      JSON.stringify({ version: 2, hostId: 'h_p216', eventCursor: '100', recentDedup: [] }),
      'utf8',
    );

    let eventsStream;
    let unresolvedFetches = 0;

    const engine = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p216_token_1234',
      hostId: 'h_p216',
      statePath,
      reconcileOnStart: false,
      reconcileDebounceMs: 10,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_p216', apiVersion: 1 });
        if (url.includes('/api/v1/notifications?status=unresolved')) {
          unresolvedFetches += 1;
          return jsonResponse({ notifications: [] });
        }
        if (url.includes('/api/v1/events')) {
          eventsStream = createControllableSseResponse(200, {
            'X-AO-Event-After': '9500',
          });
          return eventsStream.response;
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });

    await engine.start();
    await waitFor(() => engine.eventCursor === '9500' && unresolvedFetches === 1);

    // Server follows up with matching cursor_reset and cursor anchor frames for 9500 -> MUST NOT re-reconcile!
    eventsStream.push('event: cursor_reset\nid: 9500\ndata: {"after":"9500"}\n\n');
    eventsStream.push('event: cursor\nid: 9500\ndata: {}\n\n');
    await wait(50);

    assert.equal(unresolvedFetches, 1, 'matching anchor/reset frame after X-AO-Event-After must not duplicate reconcile');
    await engine.stop();

    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(saved.eventCursor, '9500');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('3-second desk-grace suppresses needs_input resolved during grace OR on unresolved recheck', async () => {
  const sent = [];
  let unresolvedItems = [];

  const mockFetch = async (url) => {
    if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_grace', apiVersion: 1 });
    if (url.includes('/api/v1/notifications?status=unresolved')) {
      return jsonResponse({ notifications: unresolvedItems });
    }
    return jsonResponse({}, 404);
  };

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_test_grace_token_123456',
    hostId: 'h_grace',
    graceMs: 50,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    fetchImpl: mockFetch,
    logger: createSafeLogger({ writer: () => {} }),
    notifiers: [
      {
        async sendNotification(n) {
          sent.push(n);
          return { ok: true };
        },
      },
    ],
  });
  engine.stopped = false;

  const resA = engine.ingestNotification({
    id: 'notif-resolved-in-grace',
    type: 'needs_input',
    title: '审批 A',
    body: '桌面秒批',
    sessionId: 'sess-A',
  });
  assert.equal(resA.reason, 'grace_scheduled');
  await wait(15);
  engine.handleResolution({ notificationId: 'notif-resolved-in-grace', sessionId: 'sess-A' });
  await wait(60);
  assert.equal(sent.length, 0);
  assert.equal(engine.stats.suppressedResolvedDuringGrace, 1);

  unresolvedItems = [];
  engine.ingestNotification({
    id: 'notif-resolved-on-recheck',
    type: 'needs_input',
    title: '审批 B',
    body: '复查发现已解决',
    sessionId: 'sess-B',
  });
  await wait(90);
  assert.equal(sent.length, 0);
  assert.equal(engine.stats.suppressedResolvedOnRecheck, 1);

  unresolvedItems = [
    {
      id: 'notif-still-open',
      type: 'needs_input',
      title: '审批 C',
      body: '用户已离开电脑',
      sessionId: 'sess-C',
      resolvedAt: null,
    },
  ];
  engine.ingestNotification(unresolvedItems[0]);
  await waitFor(() => sent.length === 1);
  assert.equal(sent[0].id, 'notif-still-open');
  assert.equal(sent[0].sessionId, 'sess-C');

  await engine.stop();
});

test('deduplicates repeated IDs, filters whitelist, and merges same-session burst within 10s debounce', async () => {
  const sent = [];
  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_test_debounce_123456',
    hostId: 'h_debounce',
    graceMs: 0,
    sessionDebounceMs: 80,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    notifiers: [
      {
        async sendNotification(n) {
          sent.push(n);
          return { ok: true };
        },
      },
    ],
  });
  engine.stopped = false;

  const filtered = engine.ingestNotification({
    id: 'notif-pr-merged',
    type: 'pr_merged',
    title: 'PR #1 merged',
    body: 'done',
    sessionId: 'sess-1',
  });
  assert.equal(filtered.accepted, false);
  assert.equal(filtered.reason, 'filtered_whitelist');

  engine.ingestNotification({
    id: 'n-1',
    type: 'ready_to_merge',
    title: 'PR #10 CI 通过',
    body: '可以合并',
    sessionId: 'sess-1',
  });
  const dup = engine.ingestNotification({
    id: 'n-1',
    type: 'ready_to_merge',
    title: 'PR #10 CI 通过',
    body: '可以合并',
    sessionId: 'sess-1',
  });
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'duplicate');

  engine.ingestNotification({
    id: 'n-2',
    type: 'review_changes_requested',
    title: 'Review 发现 2 个问题',
    body: '请修复',
    sessionId: 'sess-1',
  });
  engine.ingestNotification({
    id: 'n-3',
    type: 'needs_input',
    title: '请求工具审批',
    body: '需要批准执行测试',
    sessionId: 'sess-1',
  });

  engine.ingestNotification({
    id: 'n-other',
    type: 'ready_to_merge',
    title: '另一个会话 PR 就绪',
    body: 'sess-2 ready',
    sessionId: 'sess-2',
  });

  await waitFor(() => sent.length === 2);

  const merged = sent.find((n) => n.sessionId === 'sess-1');
  const other = sent.find((n) => n.sessionId === 'sess-2');
  assert.ok(merged);
  assert.ok(other);
  assert.equal(merged.mergedCount, 3);
  assert.equal(merged.type, 'needs_input');
  assert.ok(merged.title.includes('[sess-1] 3 条新动态待处理'));
  assert.equal(other.id, 'n-other');
  assert.equal(engine.stats.mergedEvents, 2);
  assert.equal(engine.stats.suppressedDuplicate, 1);

  const postDup = engine.ingestNotification({
    id: 'n-1',
    type: 'ready_to_merge',
    title: 'PR #10 CI 通过',
    body: '可以合并',
    sessionId: 'sess-1',
  });
  assert.equal(postDup.accepted, false);
  assert.equal(postDup.reason, 'duplicate');

  await engine.stop();
});

test('persists SSE cursor, reconnects with Last-Event-ID, and reconciles missed unresolved notifications', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-relay-test-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    const sent = [];
    const eventRequests = [];
    let unresolvedFetchCount = 0;
    let unresolvedPayload = [];

    let eventsAttempt = 0;
    let eventsStream1;
    let eventsStream2;

    const mockFetch = async (url, init) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_stream_test', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        unresolvedFetchCount += 1;
        return jsonResponse({ notifications: unresolvedPayload });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsAttempt += 1;
        eventRequests.push({
          url,
          lastEventId: init.headers['Last-Event-ID'] || null,
          auth: init.headers.Authorization,
        });
        if (eventsAttempt === 1) {
          eventsStream1 = createControllableSseResponse(200);
          return eventsStream1.response;
        }
        eventsStream2 = createControllableSseResponse(200);
        return eventsStream2.response;
      }
      return jsonResponse({}, 404);
    };

    const engine = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_stream_token_abcdef1234',
      hostId: 'h_stream_test',
      statePath,
      graceMs: 20,
      sessionDebounceMs: 0,
      backoffScheduleMs: [20, 40],
      jitterFn: () => 0,
      reconcileOnStart: true,
      fetchImpl: mockFetch,
      logger: createSafeLogger({ writer: () => {} }),
      notifiers: [
        {
          async sendNotification(n) {
            sent.push(n);
            return { ok: true };
          },
        },
      ],
    });

    await engine.start();
    await waitFor(() => eventsAttempt === 1 && Boolean(eventsStream1));

    assert.ok(eventRequests[0].url.endsWith('/api/v1/events?after=latest'));
    assert.equal(eventRequests[0].lastEventId, null);

    eventsStream1.push('event: cursor\nid: 12952\ndata: {}\n\n');
    await waitFor(() => engine.eventCursor === '12952');

    unresolvedPayload = [
      {
        id: 'notif-missed-during-drop',
        type: 'needs_input',
        title: '断线期间漏掉的审批',
        body: '点击进入审批',
        sessionId: 'ao-harmony-28',
        resolvedAt: null,
      },
    ];

    eventsStream1.close();

    await waitFor(() => eventsAttempt >= 2);
    assert.ok(eventRequests[1].url.endsWith('/api/v1/events?after=12952'));
    assert.equal(eventRequests[1].lastEventId, '12952');

    await waitFor(() => sent.length === 1);
    assert.equal(sent[0].id, 'notif-missed-during-drop');
    assert.ok(unresolvedFetchCount >= 2);

    await engine.stop();

    const savedRaw = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(savedRaw.eventCursor, '12952');
    assert.equal(savedRaw.hostId, 'h_stream_test');
    assert.ok(Array.isArray(savedRaw.recentDedup) && savedRaw.recentDedup.length >= 1);

    const restartRequests = [];
    const restartSent = [];
    const engine2 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_stream_token_abcdef1234',
      hostId: 'h_stream_test',
      statePath,
      graceMs: 10,
      sessionDebounceMs: 0,
      reconcileOnStart: true,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/identity')) {
          return jsonResponse({ hostId: 'h_stream_test', apiVersion: 1 });
        }
        if (url.includes('/api/v1/notifications?status=unresolved')) {
          return jsonResponse({ notifications: unresolvedPayload });
        }
        if (url.includes('/api/v1/events')) {
          restartRequests.push({ url, lastEventId: init.headers['Last-Event-ID'] || null });
          return createControllableSseResponse(200).response;
        }
        return createControllableSseResponse(200).response;
      },
      logger: createSafeLogger({ writer: () => {} }),
      notifiers: [
        {
          async sendNotification(n) {
            restartSent.push(n);
            return { ok: true };
          },
        },
      ],
    });

    await engine2.start();
    await waitFor(() => restartRequests.length >= 1);
    assert.ok(restartRequests[0].url.endsWith('/api/v1/events?after=12952'));
    assert.equal(restartRequests[0].lastEventId, '12952');
    await wait(40);
    assert.equal(restartSent.length, 0);

    await engine2.stop();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('handles /api/v1/notifications/stream live frames, resolution frames, and lightweight reconcile hints', async () => {
  const sent = [];
  let notifStream;
  const unresolvedItems = [
    {
      id: 'n-live-1',
      type: 'needs_input',
      title: '来自通知流的审批',
      body: '实时到达',
      sessionId: 'sess-live',
      resolvedAt: null,
    },
  ];

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_live_notif_stream_token',
    hostId: 'h_live',
    graceMs: 30,
    sessionDebounceMs: 0,
    reconcileDebounceMs: 10,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_live', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        return jsonResponse({ notifications: unresolvedItems });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        notifStream = createControllableSseResponse(200);
        return notifStream.response;
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [
      {
        async sendNotification(n) {
          sent.push(n);
          return { ok: true };
        },
      },
    ],
  });

  await engine.start();
  await waitFor(() => Boolean(notifStream));

  notifStream.push(
    `event: notification\ndata: ${JSON.stringify({
      notification: {
        id: 'n-live-cancel',
        type: 'needs_input',
        title: '马上会解决的审批',
        body: 'desktop quick approve',
        sessionId: 'sess-cancel',
        resolvedAt: null,
      },
    })}\n\n`,
  );
  await wait(10);
  notifStream.push(
    `event: notification.resolved\ndata: ${JSON.stringify({
      id: 'n-live-cancel',
      sessionId: 'sess-cancel',
      resolvedAt: '2026-12-03T03:55:00Z',
    })}\n\n`,
  );

  notifStream.push('event: change\ndata: {}\n\n');

  await waitFor(() => sent.length === 1);
  assert.equal(sent[0].id, 'n-live-1');
  assert.equal(engine.stats.suppressedResolvedDuringGrace, 1);

  await engine.stop();
});

test('P1-05 & N04: transient startup identity failure sends ZERO Bearer from restored grace items and completes owed startup reconciliation upon first verified identity', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p105-n04-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    // Pre-seed a persisted grace item that used to fire ~50ms after startup even before identity succeeded!
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 2,
        hostId: 'h_n04',
        eventCursor: null,
        recentDedup: [],
        channelDedup: [],
        pendingDeliveries: [
          {
            deliveryId: 'grace:k-restored-1',
            stage: 'grace',
            sessionKey: 'sess-restored',
            items: [
              {
                dedupKey: 'k-restored-1',
                notification: {
                  id: 'n-restored-grace',
                  type: 'needs_input',
                  title: 'Restored grace item',
                  body: 'Must wait for identity verification',
                  sessionId: 'sess-restored',
                },
              },
            ],
            succeededChannels: [],
            attempts: 0,
            nextRetryAt: null,
            createdAt: Date.now() - 5000,
          },
        ],
      }),
      'utf8',
    );

    let identityVerified = false;
    let identityCalls = 0;
    let bearerCallsBeforeIdentity = 0;
    const sentIds = [];

    const engine = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p105_n04_secret_token',
      hostId: 'h_n04',
      statePath,
      graceMs: 30,
      sessionDebounceMs: 0,
      reconcileOnStart: true,
      backoffScheduleMs: [120],
      jitterFn: () => 0,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url, init) => {
        const hasAuth = Boolean(init?.headers?.Authorization);
        if (url.endsWith('/api/v1/identity')) {
          assert.equal(hasAuth, false, '/api/v1/identity must be strictly anonymous');
          identityCalls += 1;
          if (identityCalls <= 2) {
            // Startup probe (#1) and first SSE loop attempt (#2) fail transiently with 503
            return jsonResponse({ error: 'temporary_503' }, 503);
          }
          identityVerified = true;
          return jsonResponse({ hostId: 'h_n04', apiVersion: 1 });
        }
        if (hasAuth && !identityVerified) {
          bearerCallsBeforeIdentity += 1;
        }
        if (url.includes('/api/v1/notifications?status=unresolved')) {
          return jsonResponse({
            notifications: [
              {
                id: 'n-restored-grace',
                type: 'needs_input',
                title: 'Restored grace item',
                body: 'Still unresolved',
                sessionId: 'sess-restored',
              },
              {
                id: 'n-prestartup-backlog',
                type: 'ready_to_merge',
                title: 'Pre-startup backlog item',
                body: 'Must be backfilled by owed startup reconcile (N04)',
                sessionId: 'sess-backlog',
              },
            ],
          });
        }
        // Streams open cleanly and emit ZERO live frames
        return createControllableSseResponse(200).response;
      },
      notifiers: [
        {
          channelId: 'ch_test',
          async sendNotification(n) {
            sentIds.push(n.id);
            return { ok: true };
          },
        },
      ],
    });

    await engine.start();
    // Wait > 80ms while identity is STILL failing (past the old 50ms restored-grace timer!)
    await wait(90);
    assert.equal(
      bearerCallsBeforeIdentity,
      0,
      'ZERO Bearer requests may be sent before anonymous /api/v1/identity succeeds for current generation',
    );

    // Once identity succeeds, BOTH the restored grace item AND pre-startup backlog (N04) MUST be delivered!
    await waitFor(
      () => sentIds.includes('n-restored-grace') && sentIds.includes('n-prestartup-backlog'),
      4000,
    );
    assert.equal(bearerCallsBeforeIdentity, 0);
    await engine.stop();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-09, N02 & P2-08: write failure blocks confirmation, 201+ pending items never truncated, startup mismatch/duplicate stop preserve disk queue, and cursor bursts add zero async waiters', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p109-n02-p208-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    // 1. P1-09: disk write failure MUST NOT advance persistedVersion or allow notifier dispatch/confirmation!
    let failWrites = true;
    let notifierCalls = 0;
    let persistedSnapshots = [];
    const engineWriteFail = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_write_fail_1234',
      hostId: 'h_wf',
      statePath,
      graceMs: 0,
      sessionDebounceMs: 0,
      reconcileOnStart: false,
      deliveryBackoffScheduleMs: [35],
      jitterFn: () => 0,
      saveStateFn: async (p, snap) => {
        if (failWrites) {
          throw Object.assign(new Error('EIO: simulated disk write failure'), { code: 'EIO' });
        }
        persistedSnapshots.push(snap);
        await fs.writeFile(p, JSON.stringify(snap), 'utf8');
      },
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_wf', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [
        {
          channelId: 'ch_wf',
          async sendNotification() {
            notifierCalls += 1;
            return { ok: true };
          },
        },
      ],
    });

    await engineWriteFail.start();
    engineWriteFail.ingestNotification({
      id: 'n-disk-fail-1',
      type: 'ready_to_merge',
      title: 'Disk Fail Test',
      body: 'body',
      sessionId: 'sess-wf',
    });

    await wait(70);
    assert.equal(notifierCalls, 0, 'notifier MUST NOT be called while pre-send state write fails');
    assert.equal(engineWriteFail._persistedVersion, 0, 'persistedVersion MUST NOT advance on write failure');
    assert.equal(engineWriteFail.dedupCache.size, 0, 'dedupCache MUST remain empty when persistence failed');
    assert.ok(engineWriteFail.stats.persistFailures >= 1);

    // Disk recovers -> pending item delivers cleanly!
    failWrites = false;
    await waitFor(() => notifierCalls === 1, 2000);
    assert.ok(engineWriteFail._persistedVersion > 0);
    await engineWriteFail.stop();

    // 2. P1-09: 205 independent pending items -> ALL 205 preserved on disk (zero silent 200-cap truncation!)
    const statePath205 = path.join(tempDir, 'state-205.json');
    const engine205 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_205_token_1234',
      hostId: 'h_205',
      statePath: statePath205,
      graceMs: 0,
      sessionDebounceMs: 60_000, // keep all 205 distinct sessions buffered
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_205', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });
    await engine205.start();
    for (let i = 1; i <= 205; i += 1) {
      engine205.ingestNotification({
        id: `n-bulk-${i}`,
        type: 'ready_to_merge',
        title: `Bulk #${i}`,
        body: 'must not drop',
        sessionId: `sess-bulk-${i}`,
      });
    }
    await engine205.stop();
    const saved205 = JSON.parse(await fs.readFile(statePath205, 'utf8'));
    assert.equal(saved205.pendingDeliveries.length, 205, 'all 205 pending deliveries must survive without 200 truncation');
    assert.equal(saved205.pendingDeliveries[0].items[0].notification.id, 'n-bulk-1');
    assert.equal(saved205.pendingDeliveries[204].items[0].notification.id, 'n-bulk-205');
    assert.ok(engine205.stats.pendingQueueHighWaterWarnings >= 1);

    // 3. N02: Startup identity/version mismatch MUST NOT overwrite disk state with empty pending queue!
    const engineBadHost = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_205_token_1234',
      hostId: 'h_205',
      statePath: statePath205,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return jsonResponse({ hostId: 'h_ROGUE_WRONG_HOST', apiVersion: 1 });
        }
        return jsonResponse({});
      },
      notifiers: [],
    });
    await assert.rejects(
      () => engineBadHost.start(),
      (err) => err instanceof SecurityError && err.code === 'HOST_IDENTITY_MISMATCH',
    );
    await engineBadHost.stop();
    await engineBadHost.stop(); // repeated stop()
    const afterMismatch = JSON.parse(await fs.readFile(statePath205, 'utf8'));
    assert.equal(
      afterMismatch.pendingDeliveries.length,
      205,
      'startup identity mismatch + stop() MUST preserve all 205 pending deliveries on disk',
    );

    // 4. N02: Repeated stop() after normal drain is idempotent and NEVER overwrites disk with empty queues!
    const statePathIdem = path.join(tempDir, 'state-idem.json');
    let writeCountIdem = 0;
    const engineIdem = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_idem_token_1234',
      hostId: 'h_idem',
      statePath: statePathIdem,
      graceMs: 60_000,
      sessionDebounceMs: 60_000,
      reconcileOnStart: false,
      saveStateFn: async (p, snap) => {
        writeCountIdem += 1;
        await fs.writeFile(p, JSON.stringify(snap), 'utf8');
      },
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_idem', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });
    await engineIdem.start();
    engineIdem.ingestNotification({
      id: 'n-keep-grace',
      type: 'needs_input',
      title: 'Grace keep',
      body: 'body',
      sessionId: 'sess-g',
    });
    engineIdem.ingestNotification({
      id: 'n-keep-batch',
      type: 'ready_to_merge',
      title: 'Batch keep',
      body: 'body',
      sessionId: 'sess-b',
    });
    await engineIdem.stop();
    const writesAfterFirstStop = writeCountIdem;
    await engineIdem.stop();
    await engineIdem.stop();
    assert.equal(writeCountIdem, writesAfterFirstStop, 'duplicate stop() calls must be strict no-ops');
    const savedIdem = JSON.parse(await fs.readFile(statePathIdem, 'utf8'));
    assert.equal(savedIdem.pendingDeliveries.length, 2, 'repeated stop() must NOT wipe persisted grace/batch queues');

    // 5. P2-08: High-frequency cursor updates while disk write #1 is blocked accumulate ZERO async waiters!
    const statePathP208 = path.join(tempDir, 'state-p208-nowait.json');
    let releaseFirstWrite;
    let p208WriteCount = 0;
    let eventsStreamP208;
    const engineP208 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_p208_nowait_1234',
      hostId: 'h_p208_nw',
      statePath: statePathP208,
      reconcileOnStart: false,
      saveStateFn: async (p, snap) => {
        p208WriteCount += 1;
        if (p208WriteCount === 1) {
          await new Promise((r) => {
            releaseFirstWrite = r;
          });
        }
        await fs.writeFile(p, JSON.stringify(snap), 'utf8');
      },
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_p208_nw', apiVersion: 1 });
        if (url.includes('/api/v1/events')) {
          eventsStreamP208 = createControllableSseResponse(200);
          return eventsStreamP208.response;
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });
    await engineP208.start();
    await waitFor(() => Boolean(eventsStreamP208));

    // Trigger write #1 (blocked), then burst 200 cursor updates while disk is blocked
    eventsStreamP208.push('event: cursor\nid: 1\ndata: {}\n\n');
    await waitFor(() => typeof releaseFirstWrite === 'function');
    let burst200 = '';
    for (let i = 2; i <= 200; i += 1) {
      burst200 += `event: cursor\nid: ${i}\ndata: {}\n\n`;
    }
    eventsStreamP208.push(burst200);
    await waitFor(() => engineP208.eventCursor === '200');
    assert.equal(
      engineP208._persistWaiters.size,
      0,
      'ordinary high-frequency cursor updates must mark dirty only with ZERO accumulated async waiters',
    );
    releaseFirstWrite();
    await engineP208.stop();
    const savedP208 = JSON.parse(await fs.readFile(statePathP208, 'utf8'));
    assert.equal(savedP208.eventCursor, '200');
    assert.ok(p208WriteCount <= 3, `expected coalesced writes (<=3), got ${p208WriteCount}`);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('N03 & P2-09: multi-batch mixed Huawei failure persists & retries ONLY failed batch across restart; 80300029 retries with backoff', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-n03-p209-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const sa = {
      project_id: 'proj_n03',
      key_id: 'kid_n03',
      private_key: privateKey,
      sub_account: 'sub_n03',
    };
    const tokens = Array.from(
      { length: 12 },
      (_, i) => `IQAAAACy0_relay_n03_${String(i).padStart(2, '0')}_abcdefgh12345678_${i}`,
    );

    // 1. N03: Batch 1 succeeds (80000000), Batch 2 returns 503 -> persisted with channelRetryTargets,
    //    then after restart ONLY Batch 2 (tokens 10..11) is retried!
    const huaweiCalls = [];
    let batch2ShouldFail = true;
    const makeHuaweiClient = () =>
      new HuaweiPushClient({
        serviceAccount: sa,
        pushTokens: tokens,
        testMessage: true,
        hostId: 'h_n03_relay',
        fetchImpl: async (_url, init) => {
          const sentTokens = JSON.parse(init.body).target.token;
          huaweiCalls.push(sentTokens);
          if (sentTokens.length === 10) {
            return jsonResponse({ code: '80000000', msg: 'Batch 1 ok', requestId: 'b1' });
          }
          if (batch2ShouldFail) {
            return jsonResponse({ code: '81000001', msg: 'Transient 503' }, 503);
          }
          return jsonResponse({ code: '80000000', msg: 'Batch 2 recovered', requestId: 'b2' });
        },
      });

    const engine1 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_n03_token_1234',
      hostId: 'h_n03_relay',
      statePath,
      graceMs: 0,
      sessionDebounceMs: 0,
      deliveryBackoffScheduleMs: [60_000],
      jitterFn: () => 0,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_n03_relay', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [makeHuaweiClient()],
    });

    await engine1.start();
    engine1.ingestNotification({
      id: 'n-mixed-persist',
      type: 'ready_to_merge',
      title: 'N03 Mixed Batch',
      body: '12 tokens',
      sessionId: 'sess-n03',
    });
    await waitFor(() => huaweiCalls.length === 2);
    await engine1.stop();

    const midState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(midState.pendingDeliveries.length, 1, 'retryable batch 2 must remain in pendingDeliveries');
    assert.equal(midState.recentDedup.length, 0, 'global dedup must NOT close while retryable batch remains');
    assert.deepEqual(
      midState.pendingDeliveries[0].channelRetryTargets.huawei_push.tokenHashes,
      [hashPushToken(tokens[10]), hashPushToken(tokens[11])],
    );
    // Raw push tokens MUST NOT appear in state.local.json!
    assert.ok(!(await fs.readFile(statePath, 'utf8')).includes(tokens[10]));

    // Restart engine2 after retry backoff -> ONLY tokens[10..11] are sent!
    batch2ShouldFail = false;
    const futureNow = Date.now() + 120_000;
    const engine2 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_n03_token_1234',
      hostId: 'h_n03_relay',
      statePath,
      graceMs: 0,
      sessionDebounceMs: 0,
      reconcileOnStart: false,
      nowFn: () => futureNow,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_n03_relay', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [makeHuaweiClient()],
    });

    await engine2.start();
    await waitFor(() => huaweiCalls.length === 3);
    await wait(30);
    assert.deepEqual(huaweiCalls[2], [tokens[10], tokens[11]], 'restart retry must target ONLY failed batch 2');
    await engine2.stop();

    const doneState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(doneState.pendingDeliveries.length, 0);
    assert.equal(doneState.recentDedup.length, 1);

    // 2. P2-09: Huawei 80300029 (test message too frequent) keeps task and retries with backoff until 80000000!
    let rateAttempts = 0;
    const rateClient = new HuaweiPushClient({
      serviceAccount: sa,
      pushTokens: [tokens[0]],
      testMessage: true,
      hostId: 'h_80300029',
      fetchImpl: async () => {
        rateAttempts += 1;
        if (rateAttempts === 1) {
          return jsonResponse({ code: '80300029', msg: 'Request too frequent' });
        }
        return jsonResponse({ code: '80000000', msg: 'Success after backoff' });
      },
    });
    const engineRate = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_80300029_1234',
      hostId: 'h_80300029',
      graceMs: 0,
      sessionDebounceMs: 0,
      deliveryBackoffScheduleMs: [20, 40],
      jitterFn: () => 0,
      reconcileOnStart: false,
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_80300029', apiVersion: 1 });
        return createControllableSseResponse(200).response;
      },
      notifiers: [rateClient],
    });
    await engineRate.start();
    engineRate.ingestNotification({
      id: 'n-80300029',
      type: 'ready_to_merge',
      title: 'Rate limit test',
      body: 'body',
      sessionId: 'sess-rl',
    });
    await waitFor(() => rateAttempts === 2 && engineRate.stats.dispatched === 1, 2000);
    assert.equal(engineRate.stats.deliveryRetries, 1);
    await engineRate.stop();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-10, P1-11, P1-12, P1-13, P2-06, P2-12 & P2-18: pagination resume & malformed page, scoped tombstones & retry-queue cancel, identity 401/403/421 & pre-dial cooldowns, SSE prefix frame & no-reader reject, PR merge, shared reconcile+grace snapshot, and stop AbortSignal', async () => {
  // 1. P1-10: Pagination continuation across maxUnresolvedPages=2 on a 3-page backlog + malformed page never cancels
  const backfilled = [];
  const requestedCursors = [];
  const enginePageCont = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_cont_1234',
    hostId: 'h_cont',
    graceMs: 0,
    sessionDebounceMs: 0,
    maxUnresolvedPages: 2,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_cont', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        const cur = new URL(url).searchParams.get('cursor') || '';
        requestedCursors.push(cur);
        if (cur === '') {
          return jsonResponse({
            notifications: [{ id: 'p1', type: 'ready_to_merge', sessionId: 's1', title: 'P1', body: 'P1' }],
            nextCursor: 'c2',
          });
        }
        if (cur === 'c2') {
          return jsonResponse({
            notifications: [{ id: 'p2', type: 'ready_to_merge', sessionId: 's2', title: 'P2', body: 'P2' }],
            nextCursor: 'c3',
          });
        }
        return jsonResponse({
          notifications: [{ id: 'p3', type: 'ready_to_merge', sessionId: 's3', title: 'P3', body: 'P3' }],
          nextCursor: '',
        });
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [
      {
        async sendNotification(n) {
          backfilled.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  enginePageCont.stopped = false;
  await enginePageCont.reconcileUnresolved('backlog_test');
  await waitFor(() => backfilled.includes('p3'), 2000);
  assert.deepEqual(requestedCursors, ['', 'c2', 'c3'], 'truncated pagination must continue from c3 instead of restarting at head');
  assert.ok(backfilled.includes('p1') && backfilled.includes('p2') && backfilled.includes('p3'));
  await enginePageCont.stop();

  // Malformed page missing `notifications` array MUST be marked unknown and NOT cancel pending grace item!
  const malformedSent = [];
  const engineMalformed = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_malformed_1234',
    hostId: 'h_malformed',
    graceMs: 25,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_malformed', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        return jsonResponse({ unreadCount: 0, unresolvedCount: 0 }); // missing `notifications` array!
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          malformedSent.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engineMalformed.stopped = false;
  engineMalformed.ingestNotification({
    id: 'n-survive-malformed',
    type: 'needs_input',
    title: 'Survive',
    body: 'Must not be falsely cancelled by malformed page',
    sessionId: 'sess-mal',
  });
  await waitFor(() => malformedSent.includes('n-survive-malformed'), 2000);
  assert.equal(engineMalformed.stats.suppressedResolvedOnRecheck, 0);
  await engineMalformed.stop();

  // 2. P1-11: Session-level & clearAll tombstones block stale snapshot resurrection, AND live resolution cancels promoted retry queue items!
  let releaseStaleSnap;
  const tombSent = [];
  const engineTomb = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_tomb_1234',
    hostId: 'h_tomb',
    graceMs: 0,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_tomb', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        await new Promise((r) => {
          releaseStaleSnap = r;
        });
        return jsonResponse({
          notifications: [
            { id: 'n-sess-stale', type: 'needs_input', sessionId: 'sess-tomb', title: 'Stale sess', body: 'b' },
            { id: 'n-other-stale', type: 'ready_to_merge', sessionId: 'sess-other', title: 'Stale other', body: 'b' },
          ],
        });
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          tombSent.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engineTomb.stopped = false;
  const recP = engineTomb.reconcileUnresolved('stale_check');
  await waitFor(() => typeof releaseStaleSnap === 'function');
  // Session-level resolution (target NOT in waiting tables yet!) + clearAll resolution
  engineTomb.handleResolution({ sessionId: 'sess-tomb', type: 'needs_input' });
  engineTomb.handleResolution({ clearAll: true });
  releaseStaleSnap();
  await recP;
  await wait(30);
  assert.deepEqual(tombSent, [], 'session-level and clearAll tombstones must block stale snapshot resurrection');
  await engineTomb.stop();

  // Promoted item in `_pendingDeliveries` waiting retry backoff MUST be cancelled by live resolution!
  let retryAttemptCount = 0;
  const engineRetryCancel = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_rc_1234',
    hostId: 'h_rc',
    graceMs: 0,
    sessionDebounceMs: 0,
    deliveryBackoffScheduleMs: [80],
    jitterFn: () => 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    notifiers: [
      {
        channelId: 'ch_rc',
        async sendNotification() {
          retryAttemptCount += 1;
          return { ok: false, httpStatus: 503, retryable: true, code: 'HTTP_503' };
        },
      },
    ],
  });
  engineRetryCancel.stopped = false;
  engineRetryCancel.ingestNotification({
    id: 'n-in-retry-queue',
    requestId: 'req-in-retry',
    type: 'needs_input',
    title: 'Retry queue item',
    body: 'body',
    sessionId: 'sess-rc',
  });
  await waitFor(() => retryAttemptCount === 1);
  assert.equal(engineRetryCancel._pendingDeliveries.size, 1);
  const cancelledRetry = engineRetryCancel.handleResolution({ requestId: 'req-in-retry' });
  assert.equal(cancelledRetry, 1);
  assert.equal(engineRetryCancel._pendingDeliveries.size, 0);
  await wait(130);
  assert.equal(retryAttemptCount, 1, 'cancelled item in _pendingDeliveries must NEVER execute scheduled retry');
  await engineRetryCancel.stop();

  // 3. P1-12: Retry-After > 5 min (600s / 3600s), anonymous identity 401/403/421 halt, and mid-pagination cooldown gate
  assert.equal(parseRetryAfterMs('600', 1_000_000), 600_000, 'must NOT truncate 10-minute Retry-After to 5 minutes');
  assert.equal(parseRetryAfterMs('3600', 1_000_000), 3_600_000);
  assert.equal(parseRetryAfterMs('999999', 1_000_000), 3_600_000);

  for (const status of [401, 403, 421]) {
    let idAttempts = 0;
    const engineIdReject = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_id_reject_1234',
      hostId: 'h_id_rej',
      reconcileOnStart: false,
      backoffScheduleMs: [10],
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          idAttempts += 1;
          return jsonResponse({ error: 'denied' }, status);
        }
        return jsonResponse({});
      },
      notifiers: [],
    });
    await assert.rejects(() => engineIdReject.start(), SecurityError);
    assert.equal(engineIdReject.authHalted, true, `anonymous /identity HTTP ${status} must halt immediately`);
    assert.equal(engineIdReject.authHaltReason?.httpStatus, status);
    assert.equal(idAttempts, 1);
  }

  // Mid-pagination cooldown: cooldown applied during page 1 prevents dialing page 2!
  let page2Dialed = false;
  const engineMidCool = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_midcool_1234',
    hostId: 'h_midcool',
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_midcool', apiVersion: 1 });
      if (url.includes('cursor=')) {
        page2Dialed = true;
        return jsonResponse({ notifications: [] });
      }
      // Simulate sibling stream receiving 429 while page 1 is returning!
      engineMidCool.rateLimitUntilMs = Date.now() + 60_000;
      return jsonResponse({
        notifications: [{ id: 'p1-cool', type: 'ready_to_merge', sessionId: 's1', title: 'P1', body: 'b' }],
        nextCursor: 'page-2-blocked-by-cooldown',
      });
    },
    notifiers: [],
  });
  engineMidCool.stopped = false;
  const coolSnap = await engineMidCool.fetchUnresolvedNotifications();
  assert.equal(page2Dialed, false, 'page 2 must NOT dial when shared 429 cooldown became active after page 1');
  assert.equal(coolSnap.complete, false);
  assert.equal(coolSnap.truncatedReason, 'rate_limited');
  assert.equal(coolSnap.nextCursor, 'page-2-blocked-by-cooldown');
  await engineMidCool.stop();

  // Post-identity cooldown gate: cooldown set WHILE verifyRemoteIdentity is in flight blocks immediate SSE dial!
  let sseDialedDuringPostIdCooldown = false;
  let identityStage = 0;
  const enginePostIdCool = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_postid_cool_1234',
    hostId: 'h_postid_cool',
    reconcileOnStart: false,
    backoffScheduleMs: [15],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        identityStage += 1;
        if (identityStage === 1) {
          // Startup identity fails transiently so SSE loop must call verifyRemoteIdentity itself
          return jsonResponse({ error: 'temp_503' }, 503);
        }
        // When SSE loop's verifyRemoteIdentity succeeds, simulate sibling stream setting 429 cooldown right before it returns!
        enginePostIdCool.rateLimitUntilMs = Date.now() + 20_000;
        return jsonResponse({ hostId: 'h_postid_cool', apiVersion: 1 });
      }
      sseDialedDuringPostIdCooldown = true;
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });
  await enginePostIdCool.start();
  await waitFor(() => identityStage >= 2, 1000);
  await wait(80);
  assert.equal(
    sseDialedDuringPostIdCooldown,
    false,
    'SSE dial must re-check shared 429 cooldown right after verifyRemoteIdentity returns',
  );
  await enginePostIdCool.stop();

  // 4. P1-13: Same-chunk prefix frame delivered BEFORE trailing overflow throws; missing getReader() rejected without response.text()!
  const deliveredInline = [];
  const inlineParser = new SseChunkParser({ maxFrameBytes: 48, maxBufferBytes: 48 });
  assert.throws(
    () =>
      inlineParser.feed(
        `event: cursor\nid: 888\ndata: {}\n\nid: 999\ndata: ${'Z'.repeat(80)}`,
        (frame) => deliveredInline.push(frame),
      ),
    SseFrameOverflowError,
  );
  assert.equal(deliveredInline.length, 1, 'valid prefix frame MUST be delivered before trailing overflow throws');
  assert.equal(deliveredInline[0].id, '888');

  // Engine-level test: single TCP chunk has valid cursor 888 + oversized suffix -> reconnects with after=888!
  // AND response without body.getReader() rejects WITHOUT calling response.text()!
  let sseReqUrls = [];
  let textCalled = false;
  let overflowStream1;
  let sseRound = 0;
  const engineSseEdge = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_sse_edge_1234',
    hostId: 'h_sse_edge',
    reconcileOnStart: false,
    sseMaxFrameBytes: 48,
    sseMaxBufferBytes: 48,
    backoffScheduleMs: [15],
    jitterFn: () => 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_sse_edge', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) return jsonResponse({ notifications: [] });
      if (url.includes('/api/v1/notifications/stream')) return createControllableSseResponse(200).response;
      if (url.includes('/api/v1/events')) {
        sseRound += 1;
        sseReqUrls.push(url);
        if (sseRound === 1) {
          // Fake non-streaming response lacking body.getReader() -> MUST reject without calling text()!
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'text/event-stream' }),
            body: null,
            async text() {
              textCalled = true;
              return 'event: cursor\nid: 1\ndata: {}\n\n';
            },
          };
        }
        if (sseRound === 2) {
          overflowStream1 = createControllableSseResponse(200);
          return overflowStream1.response;
        }
        return createControllableSseResponse(200).response;
      }
      return jsonResponse({}, 404);
    },
    notifiers: [],
  });
  await engineSseEdge.start();
  await waitFor(() => sseRound >= 2 && Boolean(overflowStream1), 2000);
  assert.equal(textCalled, false, 'response.text() MUST NEVER be called when body.getReader() is missing');
  // Push valid cursor 888 AND oversized suffix in ONE single chunk!
  overflowStream1.push(`event: cursor\nid: 888\ndata: {}\n\nid: 999\ndata: ${'X'.repeat(100)}`);
  await waitFor(() => sseRound >= 3, 2000);
  assert.equal(engineSseEdge.eventCursor, '888', 'prefix frame cursor 888 must be adopted before overflow');
  assert.ok(sseReqUrls[2].endsWith('/api/v1/events?after=888'));
  await engineSseEdge.stop();

  // 5. P2-12: Merging same-session notifications for the SAME PR preserves PR target & route; different PRs fall back to session!
  const samePrMerged = mergeSessionNotifications('sess-pr', [
    {
      dedupKey: 'k1',
      notification: normalizeNotificationRecord({
        id: 'n-pr-1',
        type: 'review_changes_requested',
        target: { kind: 'pr', sessionId: 'sess-pr', prUrl: 'https://github.com/acme/repo/pull/42' },
        title: 'Changes requested',
        body: 'Fix lint',
      }),
    },
    {
      dedupKey: 'k2',
      notification: normalizeNotificationRecord({
        id: 'n-pr-2',
        type: 'ready_to_merge',
        target: { kind: 'pr', sessionId: 'sess-pr', prUrl: 'https://github.com/acme/repo/pull/42/' },
        title: 'Ready to merge',
        body: 'All checks passed',
      }),
    },
  ]);
  assert.equal(samePrMerged.targetKind, 'pr');
  assert.equal(samePrMerged.prUrl, 'https://github.com/acme/repo/pull/42');
  const mergedPrClick = buildClickAction(samePrMerged, 'h_pr_merge');
  assert.equal(
    mergedPrClick.uri,
    'ao://prs/42?hostId=h_pr_merge&sessionId=sess-pr&prUrl=https%3A%2F%2Fgithub.com%2Facme%2Frepo%2Fpull%2F42',
  );

  const diffPrMerged = mergeSessionNotifications('sess-pr', [
    {
      dedupKey: 'k1',
      notification: normalizeNotificationRecord({
        id: 'n-pr-a',
        type: 'ready_to_merge',
        target: { kind: 'pr', sessionId: 'sess-pr', prUrl: 'https://github.com/acme/repo/pull/42' },
        title: 'PR 42',
        body: 'b',
      }),
    },
    {
      dedupKey: 'k2',
      notification: normalizeNotificationRecord({
        id: 'n-pr-b',
        type: 'ready_to_merge',
        target: { kind: 'pr', sessionId: 'sess-pr', prUrl: 'https://github.com/acme/repo/pull/99' },
        title: 'PR 99',
        body: 'b',
      }),
    },
  ]);
  assert.equal(diffPrMerged.targetKind, 'session');
  assert.equal(buildClickAction(diffPrMerged, 'h_pr_merge').uri, 'ao://sessions/sess-pr?hostId=h_pr_merge');

  // 6. P2-18: Reconcile and grace expiration share ONE in-flight unresolved HTTP snapshot!
  let releaseSharedSnap;
  let sharedUnresolvedFetches = 0;
  const sharedSent = [];
  const engineShared = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_shared_1234',
    hostId: 'h_shared',
    graceMs: 25,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_shared', apiVersion: 1 });
      if (url.includes('/api/v1/notifications?status=unresolved')) {
        sharedUnresolvedFetches += 1;
        await new Promise((r) => {
          releaseSharedSnap = r;
        });
        return jsonResponse({
          notifications: [
            { id: 'n-shared-grace', type: 'needs_input', sessionId: 's-sh', title: 'Shared', body: 'b' },
          ],
        });
      }
      return jsonResponse({});
    },
    notifiers: [
      {
        async sendNotification(n) {
          sharedSent.push(n.id);
          return { ok: true };
        },
      },
    ],
  });
  engineShared.stopped = false;
  engineShared.ingestNotification({
    id: 'n-shared-grace',
    type: 'needs_input',
    title: 'Shared',
    body: 'b',
    sessionId: 's-sh',
  });
  // Trigger reconcile immediately so its HTTP snapshot is in flight when grace expires ~25ms later
  const sharedRecPromise = engineShared.reconcileUnresolved('hint');
  await waitFor(() => typeof releaseSharedSnap === 'function');
  // Wait for grace timer (25ms) + coalesce timer (~10ms) to enter _executeGraceRecheckBatch while reconcile is STILL in flight!
  await wait(55);
  assert.equal(
    sharedUnresolvedFetches,
    1,
    'reconcileUnresolved and grace recheck MUST share ONE in-flight unresolved snapshot request',
  );
  releaseSharedSnap();
  await sharedRecPromise;
  await waitFor(() => sharedSent.includes('n-shared-grace'), 2000);
  assert.equal(sharedUnresolvedFetches, 1);
  await engineShared.stop();

  // 7. P2-06: Engine stop() propagates AbortSignal to notifier so hanging channel aborts immediately!
  let channelSawAbort = false;
  let channelStarted = false;
  const engineStopSig = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_stopsig_1234',
    hostId: 'h_stopsig',
    graceMs: 0,
    sessionDebounceMs: 0,
    reconcileOnStart: false,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) return jsonResponse({ hostId: 'h_stopsig', apiVersion: 1 });
      return createControllableSseResponse(200).response;
    },
    notifiers: [
      {
        channelId: 'ch_slow',
        sendNotification(_n, opts) {
          channelStarted = true;
          return new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => {
              channelSawAbort = true;
              resolve({ ok: false, delivered: false, aborted: true, retryable: true, code: 'ABORTED' });
            });
          });
        },
      },
    ],
  });
  await engineStopSig.start();
  engineStopSig.ingestNotification({
    id: 'n-abort-channel',
    type: 'ready_to_merge',
    title: 'Slow channel',
    body: 'body',
    sessionId: 'sess-slow',
  });
  await waitFor(() => channelStarted === true);
  const tStop = Date.now();
  await engineStopSig.stop();
  assert.ok(Date.now() - tStop < 500, 'stop() must abort slow notifier immediately');
  assert.equal(channelSawAbort, true);
});

test('M4-R5: concurrent stop() while start() awaits loadRelayState() NEVER overwrites disk queue/cursor, aborts stale load without starting streams, and preserves recovery across generation restart', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-m4r5-load-stop-'));
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    const seededAt = Date.now() - 10_000;
    const seededState = {
      version: 2,
      hostId: 'h_load_stop',
      eventCursor: 'cursor-8848',
      recentDedup: [{ key: 'dedup-existing-1', sentAt: seededAt }],
      channelDedup: [{ key: 'ch_a:dedup-existing-1', sentAt: seededAt }],
      pendingDeliveries: [
        {
          deliveryId: 'grace:k-grace-1',
          stage: 'grace',
          sessionKey: 'sess-grace-1',
          items: [
            {
              dedupKey: 'k-grace-1',
              notification: {
                id: 'n-grace-1',
                type: 'needs_input',
                targetKind: 'session',
                title: 'Pending grace item',
                body: 'Must survive stop during load',
                sessionId: 'sess-grace-1',
                projectId: 'proj-1',
                prUrl: '',
                requestId: 'req-1',
                resolvedAt: null,
                createdAt: '',
              },
            },
          ],
          succeededChannels: [],
          partialDeliveredChannels: [],
          channelRetryTargets: {},
          attempts: 0,
          nextRetryAt: null,
          createdAt: seededAt,
        },
        {
          deliveryId: 'dlv-ready-1',
          stage: 'ready',
          sessionKey: 'sess-ready-1',
          items: [
            {
              dedupKey: 'k-ready-1',
              notification: {
                id: 'n-ready-1',
                type: 'ready_to_merge',
                targetKind: 'pr',
                title: 'Pending ready item',
                body: 'Must survive stop during load',
                sessionId: 'sess-ready-1',
                projectId: 'proj-1',
                prUrl: 'https://github.com/acme/repo/pull/99',
                requestId: '',
                resolvedAt: null,
                createdAt: '',
              },
            },
          ],
          succeededChannels: ['ch_done'],
          partialDeliveredChannels: [],
          channelRetryTargets: { ch_retry: { tokenHashes: ['abc123456789'] } },
          attempts: 2,
          nextRetryAt: seededAt + 1000,
          createdAt: seededAt,
        },
      ],
      updatedAt: new Date(seededAt).toISOString(),
    };
    const initialRaw = `${JSON.stringify(seededState, null, 2)}\n`;
    await fs.writeFile(statePath, initialRaw, 'utf8');

    // 1. Concurrent stop() while loadRelayState() is still pending
    let loadEntered = false;
    let releaseDelayedLoad;
    let saveCalls = 0;
    let fetchCalls = 0;

    const engine1 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_m4r5_load_stop_1234',
      hostId: 'h_load_stop',
      statePath,
      reconcileOnStart: false,
      graceMs: 50,
      sessionDebounceMs: 0,
      loadStateFn: async (p) => {
        loadEntered = true;
        await new Promise((resolve) => {
          releaseDelayedLoad = resolve;
        });
        return loadRelayState(p);
      },
      saveStateFn: async (p, snap) => {
        saveCalls += 1;
        return saveRelayState(p, snap);
      },
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async () => {
        fetchCalls += 1;
        return createControllableSseResponse(200).response;
      },
      notifiers: [],
    });

    const startPromise1 = engine1.start();
    await waitFor(() => loadEntered === true && typeof releaseDelayedLoad === 'function');

    // Ingesting during state load MUST be rejected without touching disk
    const duringLoadIngest = engine1.ingestNotification({
      id: 'n-during-load',
      type: 'ready_to_merge',
      title: 'Should reject while loading',
      body: 'body',
      sessionId: 'sess-during-load',
    });
    assert.equal(duringLoadIngest.accepted, false);
    assert.equal(duringLoadIngest.reason, 'state_loading');

    // Call stop() BEFORE loadRelayState() finishes!
    await engine1.stop();

    assert.equal(saveCalls, 0, 'stop() before state load MUST NOT call saveStateFn');
    assert.equal(
      await fs.readFile(statePath, 'utf8'),
      initialRaw,
      'disk state file (pendingDeliveries & eventCursor) MUST remain 100% byte-for-byte intact',
    );

    // Release delayed loadRelayState() -> start() MUST see stopped/generation change and exit immediately!
    releaseDelayedLoad();
    await startPromise1;
    await wait(30);

    assert.equal(saveCalls, 0, 'late loadRelayState() completion after stop() MUST NOT write disk');
    assert.equal(fetchCalls, 0, 'late loadRelayState() completion after stop() MUST NOT dial identity or SSE');
    assert.equal(engine1._runningLoops.length, 0, 'no SSE loops may start after stop()');
    assert.equal(engine1._stateLoadedFromDisk, false);
    assert.equal(engine1.stopped, true);
    assert.equal(engine1._pendingDeliveries.size, 0);
    assert.equal(engine1._pendingGrace.size, 0);
    assert.equal(await fs.readFile(statePath, 'utf8'), initialRaw);

    // Repeated stop() remains strict no-op
    await engine1.stop();
    assert.equal(saveCalls, 0);
    assert.equal(await fs.readFile(statePath, 'utf8'), initialRaw);

    // 2. Generation-change race: start #1 (delayed load #1) -> stop() -> start #2 (delayed load #2)
    //    -> release load #1 first (stale generation!) -> release load #2 -> full recovery succeeds!
    let loadInvocation = 0;
    let releaseLoad1;
    let releaseLoad2;
    let engine2SavesBeforeLoad2 = 0;
    let load2Released = false;
    const deliveredIds = [];

    const engine2 = new PushRelayEngine({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_m4r5_load_stop_1234',
      hostId: 'h_load_stop',
      statePath,
      reconcileOnStart: false,
      graceMs: 60_000,
      sessionDebounceMs: 0,
      loadStateFn: async (p) => {
        loadInvocation += 1;
        const idx = loadInvocation;
        await new Promise((resolve) => {
          if (idx === 1) releaseLoad1 = resolve;
          else releaseLoad2 = resolve;
        });
        return loadRelayState(p);
      },
      saveStateFn: async (p, snap) => {
        if (!load2Released) engine2SavesBeforeLoad2 += 1;
        return saveRelayState(p, snap);
      },
      logger: createSafeLogger({ writer: () => {} }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return jsonResponse({ hostId: 'h_load_stop', apiVersion: 1 });
        }
        return createControllableSseResponse(200).response;
      },
      notifiers: [
        {
          channelId: 'ch_retry',
          async sendNotification(n) {
            deliveredIds.push(n.id);
            return { ok: true, delivered: true };
          },
        },
      ],
    });

    const genStart1 = engine2.start();
    await waitFor(() => typeof releaseLoad1 === 'function');
    await engine2.stop();

    // Start generation #2 while generation #1's load is STILL unresolved!
    const genStart2 = engine2.start();
    await waitFor(() => typeof releaseLoad2 === 'function');

    // Release stale generation #1 load -> MUST exit immediately without touching memory, streams, or disk!
    releaseLoad1();
    await genStart1;
    await wait(25);
    assert.equal(engine2SavesBeforeLoad2, 0);
    assert.equal(engine2._stateLoadedFromDisk, false);
    assert.equal(engine2._runningLoops.length, 0);
    assert.equal(await fs.readFile(statePath, 'utf8'), initialRaw);

    // Now release generation #2 load -> MUST restore exact cursor & pending items and deliver ready item!
    load2Released = true;
    releaseLoad2();
    await genStart2;
    assert.equal(engine2.eventCursor, 'cursor-8848');
    await waitFor(() => deliveredIds.includes('n-ready-1'), 2000);
    assert.equal(engine2._pendingGrace.has('k-grace-1'), true);
    await engine2.stop();

    // Verify restored grace item & cursor remained persisted cleanly after graceful stop
    const finalSaved = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(finalSaved.eventCursor, 'cursor-8848');
    assert.ok(
      finalSaved.pendingDeliveries.some((d) =>
        d.items.some((item) => item.notification.id === 'n-grace-1'),
      ),
      'restored grace item must remain persisted after clean stop',
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('M4-D: working->idle and Orchestrator 0.15.9 session_updated active->idle emit safe turn_completed push with hostId route', async () => {
  let eventsStream;
  const delivered = [];
  const hostId = 'h_00000000-0000-0000-0000-000000000001';

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_turn_complete_token_1234',
    hostId,
    reconcileOnStart: false,
    filter: {
      notifyOnTurnComplete: true,
      events: ['needs_input', 'ready_to_merge', 'review_changes_requested'],
    },
    graceMs: 0,
    sessionDebounceMs: 25,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId, apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsStream = createControllableSseResponse(200);
        return eventsStream.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [
      {
        channelId: 'mock_push',
        async sendNotification(n) {
          delivered.push(n);
          return { ok: true, delivered: true };
        },
      },
    ],
  });

  await engine.start();
  await waitFor(() => Boolean(eventsStream));

  // 1. Real Orchestrator 0.15.9 SSE contract: `session_updated` active -> idle
  eventsStream.push(
    `id: 132529\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 132529,
      projectId: 'ao-harmony',
      sessionId: 'ao-harmony-42',
      type: 'session_updated',
      payload: {
        id: 'ao-harmony-42',
        activity: 'active',
        isTerminated: false,
        mode: 'chat',
      },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 132580\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 132580,
      projectId: 'ao-harmony',
      sessionId: 'ao-harmony-42',
      type: 'session_updated',
      payload: {
        id: 'ao-harmony-42',
        activity: 'idle',
        isTerminated: false,
        mode: 'chat',
        lastAssistantMessage: 'SENSITIVE_LONG_RAW_REPLY_MUST_NOT_APPEAR_ON_LOCKSCREEN',
      },
    })}\n\n`,
  );

  await waitFor(() => delivered.length === 1);
  const first = delivered[0];
  assert.equal(first.type, 'turn_completed');
  assert.equal(first.sessionId, 'ao-harmony-42');
  assert.equal(first.title, '[ao-harmony] ao-harmony-42 回复已完成');
  assert.equal(first.body, TURN_COMPLETED_SAFE_BODY);
  assert.ok(!first.body.includes('SENSITIVE_LONG_RAW_REPLY'));
  assert.equal(first.uri, `ao://sessions/ao-harmony-42?hostId=${hostId}`);
  const clickAction1 = buildClickAction(first, hostId);
  assert.equal(clickAction1.uri, `ao://sessions/ao-harmony-42?hostId=${hostId}`);
  assert.equal(clickAction1.data.route, `/sessions/ao-harmony-42?hostId=${hostId}`);
  assert.equal(clickAction1.data.type, 'turn_completed');

  // 2. Replaying the exact same seq frame must deduplicate cleanly
  eventsStream.push(
    `id: 132580\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 132580,
      projectId: 'ao-harmony',
      sessionId: 'ao-harmony-42',
      type: 'session_updated',
      payload: { id: 'ao-harmony-42', activity: 'idle', isTerminated: false },
    })}\n\n`,
  );

  // 3. Second turn on a session with displayName and working -> waiting + no projectId fallback `[AO]`
  eventsStream.push(
    `id: 132601\nevent: session.updated\ndata: ${JSON.stringify({
      sessionId: 'sess-alpha',
      displayName: '重构登录页',
      status: 'working',
    })}\n\n`,
  );
  eventsStream.push(
    `id: 132602\nevent: session.updated\ndata: ${JSON.stringify({
      sessionId: 'sess-alpha',
      status: 'waiting',
    })}\n\n`,
  );

  await waitFor(() => delivered.length === 2);
  const second = delivered[1];
  assert.equal(second.type, 'turn_completed');
  assert.equal(second.title, '[AO] 重构登录页 回复已完成');
  assert.equal(second.body, TURN_COMPLETED_SAFE_BODY);
  assert.equal(second.uri, `ao://sessions/sess-alpha?hostId=${hostId}`);

  // 4. Explicit turn.completed event triggers turn_completed even without prior active frame
  eventsStream.push(
    `id: 132610\nevent: turn.completed\ndata: ${JSON.stringify({
      sessionId: 'ao-harmony-42',
      projectId: 'ao-harmony',
      turnId: 'turn-explicit-9',
    })}\n\n`,
  );

  await waitFor(() => delivered.length === 3);
  assert.equal(delivered[2].id, 'turn:ao-harmony-42:turn-explicit-9');
  assert.equal(delivered[2].title, '[ao-harmony] ao-harmony-42 回复已完成');
  assert.equal(engine.stats.turnCompletedEmitted, 3);

  await engine.stop();
});

test('M4-D: startup snapshots, initially idle sessions, exited/terminated, and waiting_input NEVER trigger false turn_completed push', async () => {
  let eventsStream;
  const delivered = [];

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_no_false_push_token_1234',
    hostId: 'h_nofalse',
    reconcileOnStart: false,
    notifyOnTurnComplete: true,
    graceMs: 0,
    sessionDebounceMs: 15,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_nofalse', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsStream = createControllableSseResponse(200);
        return eventsStream.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [
      {
        channelId: 'mock_push',
        async sendNotification(n) {
          delivered.push(n);
          return { ok: true, delivered: true };
        },
      },
    ],
  });

  await engine.start();
  await waitFor(() => Boolean(eventsStream));

  // Startup snapshot with idle & completed sessions -> must NEVER emit!
  eventsStream.push(
    `id: 100\nevent: session_snapshot\ndata: ${JSON.stringify({
      sessions: [
        { id: 'snap-idle', projectId: 'p1', activity: 'idle', isTerminated: false },
        { id: 'snap-done', projectId: 'p1', status: 'completed', isTerminated: false },
      ],
    })}\n\n`,
  );

  // Newly created idle session & repeated idle -> idle updates -> must NEVER emit!
  eventsStream.push(
    `id: 101\nevent: session_created\ndata: ${JSON.stringify({
      seq: 101,
      projectId: 'p1',
      sessionId: 'new-idle',
      type: 'session_created',
      payload: { id: 'new-idle', activity: 'idle', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 102\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 102,
      projectId: 'p1',
      sessionId: 'new-idle',
      type: 'session_updated',
      payload: { id: 'new-idle', activity: 'idle', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 103\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 103,
      projectId: 'p1',
      sessionId: 'first-seen-idle',
      type: 'session_updated',
      payload: { id: 'first-seen-idle', activity: 'idle', isTerminated: false },
    })}\n\n`,
  );

  // Active -> exited, Active -> isTerminated=true, Active -> waiting_input -> must NEVER emit turn_completed!
  eventsStream.push(
    `id: 104\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 104,
      projectId: 'p1',
      sessionId: 'sess-exited',
      type: 'session_updated',
      payload: { id: 'sess-exited', activity: 'active', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 105\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 105,
      projectId: 'p1',
      sessionId: 'sess-exited',
      type: 'session_updated',
      payload: { id: 'sess-exited', activity: 'exited', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 106\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 106,
      projectId: 'p1',
      sessionId: 'sess-term',
      type: 'session_updated',
      payload: { id: 'sess-term', activity: 'active', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 107\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 107,
      projectId: 'p1',
      sessionId: 'sess-term',
      type: 'session_updated',
      payload: { id: 'sess-term', activity: 'idle', isTerminated: true },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 108\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 108,
      projectId: 'p1',
      sessionId: 'sess-approval',
      type: 'session_updated',
      payload: { id: 'sess-approval', activity: 'active', isTerminated: false },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 109\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 109,
      projectId: 'p1',
      sessionId: 'sess-approval',
      type: 'session_updated',
      payload: { id: 'sess-approval', activity: 'waiting_input', isTerminated: false },
    })}\n\n`,
  );

  await wait(80);
  assert.equal(delivered.length, 0);
  assert.equal(engine.stats.turnCompletedEmitted, 0);
  assert.equal(classifySessionLifecycleState({ activity: 'exited' }), 'terminated');
  assert.equal(classifySessionLifecycleState({ activity: 'waiting_input' }), 'waiting_input');
  assert.equal(classifySessionLifecycleState({ status: 'streaming' }), 'active');
  assert.equal(classifySessionLifecycleState({ status: 'completed' }), 'idle');

  // Historical SSE replay older than turnCompleteMaxEventAgeMs (2m) updates state silently without stale push!
  const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  eventsStream.push(
    `id: 110\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 110,
      projectId: 'p1',
      sessionId: 'sess-stale-replay',
      type: 'session_updated',
      payload: { id: 'sess-stale-replay', activity: 'active', isTerminated: false },
      createdAt: staleIso,
    })}\n\n`,
  );
  eventsStream.push(
    `id: 111\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 111,
      projectId: 'p1',
      sessionId: 'sess-stale-replay',
      type: 'session_updated',
      payload: { id: 'sess-stale-replay', activity: 'idle', isTerminated: false },
      createdAt: staleIso,
    })}\n\n`,
  );
  await wait(60);
  assert.equal(delivered.length, 0);
  assert.equal(engine.stats.suppressedTurnCompletedStale, 1);

  await engine.stop();
});

test('M4-D: notifyOnTurnComplete=false suppresses turn_completed while filter.events including turn_completed enables it', async () => {
  let eventsStreamDisabled;
  const deliveredDisabled = [];

  // Explicit notifyOnTurnComplete=false MUST suppress even if turn_completed is listed in events!
  const disabledEngine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_turn_disabled_token_1234',
    hostId: 'h_disabled',
    reconcileOnStart: false,
    filter: {
      notifyOnTurnComplete: false,
      events: ['needs_input', 'turn_completed'],
    },
    graceMs: 0,
    sessionDebounceMs: 15,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_disabled', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsStreamDisabled = createControllableSseResponse(200);
        return eventsStreamDisabled.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [
      {
        channelId: 'mock_push',
        async sendNotification(n) {
          deliveredDisabled.push(n);
          return { ok: true, delivered: true };
        },
      },
    ],
  });

  await disabledEngine.start();
  await waitFor(() => Boolean(eventsStreamDisabled));

  eventsStreamDisabled.push(
    `id: 201\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 201,
      projectId: 'ao-harmony',
      sessionId: 'sess-off',
      type: 'session_updated',
      payload: { id: 'sess-off', activity: 'active' },
    })}\n\n`,
  );
  eventsStreamDisabled.push(
    `id: 202\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 202,
      projectId: 'ao-harmony',
      sessionId: 'sess-off',
      type: 'session_updated',
      payload: { id: 'sess-off', activity: 'idle' },
    })}\n\n`,
  );
  eventsStreamDisabled.push(
    `id: 203\nevent: turn.completed\ndata: ${JSON.stringify({
      sessionId: 'sess-off',
      projectId: 'ao-harmony',
      turnId: 't-off-1',
    })}\n\n`,
  );

  await wait(80);
  assert.equal(disabledEngine.notifyOnTurnComplete, false);
  assert.equal(deliveredDisabled.length, 0);
  assert.equal(disabledEngine.stats.suppressedTurnCompletedDisabled, 2);
  await disabledEngine.stop();

  // Including 'turn_completed' in filter.events (without explicit notifyOnTurnComplete: false) enables it!
  let eventsStreamEnabled;
  const deliveredEnabled = [];
  const enabledByEvents = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_turn_enabled_token_1234',
    hostId: 'h_enabled_ev',
    reconcileOnStart: false,
    filter: {
      events: ['needs_input', 'turn_completed'],
    },
    graceMs: 0,
    sessionDebounceMs: 15,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_enabled_ev', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        return createControllableSseResponse(200).response;
      }
      if (url.includes('/api/v1/events')) {
        eventsStreamEnabled = createControllableSseResponse(200);
        return eventsStreamEnabled.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [
      {
        channelId: 'mock_push',
        async sendNotification(n) {
          deliveredEnabled.push(n);
          return { ok: true, delivered: true };
        },
      },
    ],
  });

  await enabledByEvents.start();
  await waitFor(() => Boolean(eventsStreamEnabled));
  assert.equal(enabledByEvents.notifyOnTurnComplete, true);

  eventsStreamEnabled.push(
    `id: 301\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 301,
      projectId: 'ao-harmony',
      sessionId: 'sess-on',
      type: 'session_updated',
      payload: { id: 'sess-on', activity: 'running' },
    })}\n\n`,
  );
  eventsStreamEnabled.push(
    `id: 302\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 302,
      projectId: 'ao-harmony',
      sessionId: 'sess-on',
      type: 'session_updated',
      payload: { id: 'sess-on', activity: 'completed' },
    })}\n\n`,
  );

  await waitFor(() => deliveredEnabled.length === 1);
  assert.equal(deliveredEnabled[0].type, 'turn_completed');
  assert.equal(deliveredEnabled[0].uri, 'ao://sessions/sess-on?hostId=h_enabled_ev');
  await enabledByEvents.stop();
});

test('M4-D: suppresses turn_completed when same session has needs_input queued or pushed within sessionDebounceMs (both orderings)', async () => {
  let nowMs = 1_700_000_000_000;
  let eventsStream;
  let notifStream;
  const delivered = [];

  const engine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_conflict_token_1234',
    hostId: 'h_conflict',
    reconcileOnStart: false,
    notifyOnTurnComplete: true,
    graceMs: 0,
    sessionDebounceMs: 100,
    nowFn: () => nowMs,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_conflict', apiVersion: 1 });
      }
      if (url.includes('/api/v1/notifications/stream')) {
        notifStream = createControllableSseResponse(200);
        return notifStream.response;
      }
      if (url.includes('/api/v1/events')) {
        eventsStream = createControllableSseResponse(200);
        return eventsStream.response;
      }
      return jsonResponse({ notifications: [] });
    },
    notifiers: [
      {
        channelId: 'mock_push',
        async sendNotification(n) {
          delivered.push(n);
          return { ok: true, delivered: true };
        },
      },
    ],
  });

  await engine.start();
  await waitFor(() => Boolean(eventsStream) && Boolean(notifStream));

  // Ordering A: needs_input arrives FIRST, then working -> idle within sessionDebounceMs -> suppress turn_completed!
  eventsStream.push(
    `id: 401\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 401,
      projectId: 'ao-harmony',
      sessionId: 'sess-a',
      type: 'session_updated',
      payload: { id: 'sess-a', activity: 'active' },
    })}\n\n`,
  );
  notifStream.push(
    `event: notification\ndata: ${JSON.stringify({
      id: 'notif-need-a1',
      type: 'needs_input',
      sessionId: 'sess-a',
      projectId: 'ao-harmony',
      title: '[ao-harmony] 需要工具审批',
      body: '请确认执行命令',
    })}\n\n`,
  );
  await waitFor(() => delivered.length === 1);
  assert.equal(delivered[0].type, 'needs_input');

  // 20ms later (still within 100ms sessionDebounceMs), session transitions active -> idle
  nowMs += 20;
  eventsStream.push(
    `id: 402\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 402,
      projectId: 'ao-harmony',
      sessionId: 'sess-a',
      type: 'session_updated',
      payload: { id: 'sess-a', activity: 'idle' },
    })}\n\n`,
  );

  // Ordering B: on sess-b, working -> idle enters debounce FIRST, then needs_input arrives before debounce fires!
  eventsStream.push(
    `id: 403\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 403,
      projectId: 'ao-harmony',
      sessionId: 'sess-b',
      type: 'session_updated',
      payload: { id: 'sess-b', activity: 'active' },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 404\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 404,
      projectId: 'ao-harmony',
      sessionId: 'sess-b',
      type: 'session_updated',
      payload: { id: 'sess-b', activity: 'idle' },
    })}\n\n`,
  );
  await wait(15);
  // Before sess-b's 100ms debounce timer flushes, higher-priority needs_input arrives for sess-b
  notifStream.push(
    `event: notification\ndata: ${JSON.stringify({
      id: 'notif-need-b1',
      type: 'needs_input',
      sessionId: 'sess-b',
      projectId: 'ao-harmony',
      title: '[ao-harmony] 等待确认',
      body: '点击审批',
    })}\n\n`,
  );

  await waitFor(() => delivered.length === 2);
  await wait(140);
  // MUST have ONLY 2 pushes total (sess-a needs_input & sess-b needs_input) — zero redundant turn_completed!
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].type, 'needs_input');
  assert.equal(delivered[1].sessionId, 'sess-b');
  assert.equal(delivered[1].mergedCount, undefined);
  assert.ok(engine.stats.suppressedTurnCompletedByNeedsInput >= 2);

  // After debounce window elapses, a subsequent real turn active -> idle on sess-a pushes normally!
  nowMs += 500;
  eventsStream.push(
    `id: 410\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 410,
      projectId: 'ao-harmony',
      sessionId: 'sess-a',
      type: 'session_updated',
      payload: { id: 'sess-a', activity: 'active' },
    })}\n\n`,
  );
  eventsStream.push(
    `id: 411\nevent: session_updated\ndata: ${JSON.stringify({
      seq: 411,
      projectId: 'ao-harmony',
      sessionId: 'sess-a',
      type: 'session_updated',
      payload: { id: 'sess-a', activity: 'idle' },
    })}\n\n`,
  );
  await waitFor(() => delivered.length === 3);
  assert.equal(delivered[2].type, 'turn_completed');
  assert.equal(delivered[2].sessionId, 'sess-a');

  await engine.stop();
});

test('M4-D: bounded session state table caps memory at sessionStateMaxEntries (default 500) with LRU eviction', async () => {
  // 1. Small explicit cap (5) verifies exact LRU eviction order
  const smallEngine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_lru_small_1234',
    hostId: 'h_lru_small',
    reconcileOnStart: false,
    notifyOnTurnComplete: true,
    sessionStateMaxEntries: 5,
    graceMs: 0,
    sessionDebounceMs: 0,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_lru_small', apiVersion: 1 });
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });

  await smallEngine.start();
  for (let i = 1; i <= 12; i += 1) {
    smallEngine._handleSseFrame('events', {
      id: String(i),
      event: 'session_updated',
      data: JSON.stringify({
        seq: i,
        projectId: 'p1',
        sessionId: `sess-${i}`,
        type: 'session_updated',
        payload: { id: `sess-${i}`, activity: 'active' },
      }),
    });
  }
  assert.equal(smallEngine.sessionStateSize, 5);
  assert.equal(smallEngine._sessionStates.has('sess-1'), false);
  assert.equal(smallEngine._sessionStates.has('sess-7'), false);
  assert.equal(smallEngine._sessionStates.has('sess-8'), true);
  assert.equal(smallEngine._sessionStates.has('sess-12'), true);

  // Refresh sess-8 recency then insert sess-13 -> sess-9 must be evicted instead of sess-8!
  smallEngine._handleSseFrame('events', {
    id: '13',
    event: 'session_updated',
    data: JSON.stringify({
      seq: 13,
      projectId: 'p1',
      sessionId: 'sess-8',
      type: 'session_updated',
      payload: { id: 'sess-8', activity: 'active' },
    }),
  });
  smallEngine._handleSseFrame('events', {
    id: '14',
    event: 'session_updated',
    data: JSON.stringify({
      seq: 14,
      projectId: 'p1',
      sessionId: 'sess-13',
      type: 'session_updated',
      payload: { id: 'sess-13', activity: 'idle' },
    }),
  });
  assert.equal(smallEngine.sessionStateSize, 5);
  assert.equal(smallEngine._sessionStates.has('sess-8'), true);
  assert.equal(smallEngine._sessionStates.has('sess-9'), false);
  await smallEngine.stop();
  assert.equal(smallEngine.sessionStateSize, 0, 'stop() must release tracked session states');

  // 2. Default cap (500) survives 650 unique sessions without exceeding 500 entries
  assert.equal(DEFAULT_SESSION_STATE_MAX_ENTRIES, 500);
  const defaultEngine = new PushRelayEngine({
    baseUrl: 'http://192.168.1.100:3011',
    token: 'aod_lru_default_1234',
    hostId: 'h_lru_default',
    reconcileOnStart: false,
    notifyOnTurnComplete: true,
    logger: createSafeLogger({ writer: () => {} }),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/identity')) {
        return jsonResponse({ hostId: 'h_lru_default', apiVersion: 1 });
      }
      return createControllableSseResponse(200).response;
    },
    notifiers: [],
  });
  await defaultEngine.start();
  for (let i = 1; i <= 650; i += 1) {
    defaultEngine._handleSseFrame('events', {
      id: String(i),
      event: 'session_updated',
      data: JSON.stringify({
        seq: i,
        projectId: 'ao-harmony',
        sessionId: `bulk-sess-${i}`,
        type: 'session_updated',
        payload: { id: `bulk-sess-${i}`, activity: 'idle' },
      }),
    });
  }
  assert.equal(defaultEngine.sessionStateSize, 500);
  assert.equal(defaultEngine._sessionStates.has('bulk-sess-150'), false);
  assert.equal(defaultEngine._sessionStates.has('bulk-sess-151'), true);
  assert.equal(defaultEngine._sessionStates.has('bulk-sess-650'), true);

  // Also verify interpretSseFrame recognizes session_updated cleanly without treating it as a notification
  const parsedFrame = interpretSseFrame('events', {
    id: '900',
    event: 'session_updated',
    data: JSON.stringify({
      seq: 900,
      projectId: 'ao-harmony',
      sessionId: 'ao-harmony-42',
      type: 'session_updated',
      payload: { id: 'ao-harmony-42', activity: 'active', isTerminated: false },
    }),
  });
  assert.equal(parsedFrame.kind, 'session_state');
  assert.equal(parsedFrame.updates[0].state, 'active');

  await defaultEngine.stop();
});
