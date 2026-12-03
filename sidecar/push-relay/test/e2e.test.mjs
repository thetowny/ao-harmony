import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadConfigFile,
  runPairCommand,
  runStartCommand,
  runTestPushCommand,
  saveConfigFile,
} from '../src/cli.mjs';
import {
  HUAWEI_OAUTH_AUDIENCE,
  verifyHuaweiPushJwt,
} from '../src/huaweiPush.mjs';
import {
  SecurityError,
  createSafeLogger,
  maskPushToken,
} from '../src/security.mjs';
import { computeFeishuSignature } from '../src/webhookNotifier.mjs';

const TEST_HOST_ID = 'h_e2e_host_001';
const TEST_PROJECT_ID = 'e2e_huawei_proj_001';
const TEST_KEY_ID = 'e2e_kid_ps256_001';
const TEST_SUB_ACCOUNT = '100099999999999999';
const TEST_GOOD_PUSH_TOKEN = `IQAAAACy0T_e2e_good_device_token_${'A'.repeat(84)}`;
const TEST_BAD_PUSH_TOKEN = `IQAAAACy0T_e2e_bad_device_token_${'B'.repeat(85)}`;
const TEST_WEBHOOK_HOOK_ID = 'hook-e2e-secret-998877665544332211';
const TEST_WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/${TEST_WEBHOOK_HOOK_ID}`;
const TEST_WEBHOOK_SECRET = 'e2e_feishu_hmac_secret_20261203';

/**
 * Waits until `predicate()` returns truthy or rejects on timeout.
 * @param {() => unknown} predicate
 * @param {number} [timeoutMs]
 * @param {string} [label]
 */
async function waitFor(predicate, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/**
 * Reads the full UTF-8 request body from an `http.IncomingMessage`.
 * @param {http.IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Starts a local HTTP server bound strictly to `127.0.0.1:0` (never port 3001)
 * with tracked sockets for deterministic teardown.
 *
 * @param {(req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>} handler
 */
async function startLocalHttpServer(handler) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const close = async () => {
    for (const socket of Array.from(sockets)) {
      socket.destroy();
    }
    sockets.clear();
    if (!server.listening) return;
    await new Promise((resolve) => server.close(() => resolve()));
  };

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  // N11: wrap post-listen address/port validation in try/catch so a failed assertion ALWAYS closes the bound server!
  let port;
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    assert.notEqual(addr.port, 3001, 'mock test server must never bind blocked port 3001');
    port = addr.port;
  } catch (err) {
    await close();
    throw err;
  }

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close,
  };
}

/**
 * Creates a real local mock Orchestrator server implementing:
 * - `GET /api/v1/identity` (verifies anonymous calls)
 * - `POST /api/v1/remote-host/devices` (one-time pairing code -> `aod_*` token)
 * - `GET /api/v1/notifications/stream` (live SSE)
 * - `GET /api/v1/events` (live SSE with `after`, `Last-Event-ID`, `X-AO-Event-After`)
 * - `GET /api/v1/notifications?status=unresolved` (multi-page `cursor`/`nextCursor`)
 */
async function startMockOrchestrator(options = {}) {
  const hostId = options.hostId || TEST_HOST_ID;
  const pairCode = options.pairCode || 'E2E-PAIR-CODE-9021';
  const issuedToken = options.issuedToken || 'aod_e2e_sidecar_secret_token_9876543210';
  const deviceId = options.deviceId || 'dev_e2e_sidecar_01';

  const state = {
    hostId,
    apiVersion: 1,
    pairCode,
    pairCodeUsed: false,
    issuedToken,
    deviceId,
    authRevoked: false,
    rateLimitRemaining: 0,
    rateLimitRetryAfter: '2',
    /** @type {Array<{ cursor: string, notifications: any[], nextCursor?: string | null }>} */
    unresolvedPages: [{ cursor: '', notifications: [], nextCursor: null }],
    initialEventCursor: 'ev-001',
    headerEventAfter: '',
  };

  const records = {
    identityRequests: /** @type {Array<{ ts: number, authorization: string | undefined }>} */ ([]),
    pairRequests: /** @type {Array<{ ts: number, authorization: string | undefined, expectedHostId: string | undefined, body: any }>} */ ([]),
    notifStreamConnects: /** @type {Array<{ ts: number, authorization: string | undefined, expectedHostId: string | undefined }>} */ ([]),
    eventStreamConnects: /** @type {Array<{ ts: number, after: string | null, lastEventId: string | undefined, authorization: string | undefined }>} */ ([]),
    unresolvedRequests: /** @type {Array<{ ts: number, cursor: string, status: string | null }>} */ ([]),
    rateLimitedResponses: /** @type {Array<{ ts: number, path: string, retryAfter: string }>} */ ([]),
    authRejectedResponses: /** @type {Array<{ ts: number, path: string }>} */ ([]),
    allRequestTimestamps: /** @type {Array<{ ts: number, path: string, status: number }>} */ ([]),
  };

  /** @type {Set<http.ServerResponse>} */
  const activeNotifStreams = new Set();
  /** @type {Set<http.ServerResponse>} */
  const activeEventStreams = new Set();

  const httpSrv = await startLocalHttpServer(async (req, res) => {
    const now = Date.now();
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/api/v1/identity') {
      records.identityRequests.push({
        ts: now,
        authorization: req.headers.authorization,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ hostId: state.hostId, apiVersion: state.apiVersion }));
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 200 });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/v1/remote-host/devices') {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      records.pairRequests.push({
        ts: now,
        authorization: req.headers.authorization,
        expectedHostId: /** @type {string | undefined} */ (req.headers['x-ao-expected-host-id']),
        body,
      });
      if (state.pairCodeUsed || req.headers.authorization !== `Bearer ${state.pairCode}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_or_used_pairing_code' }));
        records.allRequestTimestamps.push({ ts: now, path: pathname, status: 401 });
        return;
      }
      state.pairCodeUsed = true;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          deviceId: state.deviceId,
          token: state.issuedToken,
          hostId: state.hostId,
          credential: 'pairing-code',
        }),
      );
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 200 });
      return;
    }

    // Authenticated endpoints below
    if (state.authRevoked || req.headers.authorization !== `Bearer ${state.issuedToken}`) {
      records.authRejectedResponses.push({ ts: now, path: pathname });
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'device_token_revoked' }));
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 401 });
      return;
    }

    if (state.rateLimitRemaining > 0) {
      state.rateLimitRemaining -= 1;
      const retryAfter = state.rateLimitRetryAfter;
      records.rateLimitedResponses.push({ ts: now, path: pathname, retryAfter });
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': retryAfter,
      });
      res.end(JSON.stringify({ error: 'rate_limited' }));
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 429 });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/notifications/stream') {
      records.notifStreamConnects.push({
        ts: now,
        authorization: req.headers.authorization,
        expectedHostId: /** @type {string | undefined} */ (req.headers['x-ao-expected-host-id']),
      });
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 200 });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      activeNotifStreams.add(res);
      req.on('close', () => activeNotifStreams.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/events') {
      records.eventStreamConnects.push({
        ts: now,
        after: parsedUrl.searchParams.get('after'),
        lastEventId: /** @type {string | undefined} */ (req.headers['last-event-id']),
        authorization: req.headers.authorization,
      });
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 200 });
      /** @type {Record<string, string>} */
      const headers = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      };
      if (state.headerEventAfter) {
        headers['X-AO-Event-After'] = state.headerEventAfter;
      }
      const afterParam = parsedUrl.searchParams.get('after');
      const resumeCursor =
        afterParam && afterParam !== 'latest' ? afterParam : state.initialEventCursor;
      res.writeHead(200, headers);
      res.write(`event: cursor\nid: ${resumeCursor}\ndata: {}\n\n`);
      activeEventStreams.add(res);
      req.on('close', () => activeEventStreams.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/notifications') {
      const cursor = parsedUrl.searchParams.get('cursor') || '';
      const status = parsedUrl.searchParams.get('status');
      records.unresolvedRequests.push({ ts: now, cursor, status });
      const page =
        state.unresolvedPages.find((p) => (p.cursor || '') === cursor) || {
          notifications: [],
          nextCursor: null,
        };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          notifications: page.notifications,
          nextCursor: page.nextCursor ?? null,
        }),
      );
      records.allRequestTimestamps.push({ ts: now, path: pathname, status: 200 });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
    records.allRequestTimestamps.push({ ts: now, path: pathname, status: 404 });
  });

  const writeToStreams = (streamSet, rawChunk) => {
    let written = 0;
    for (const res of Array.from(streamSet)) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(rawChunk);
        written += 1;
      }
    }
    return written;
  };

  const formatSseFrame = ({ event = 'notification', id, data }) => {
    const lines = [];
    if (event) lines.push(`event: ${event}`);
    if (id) lines.push(`id: ${id}`);
    lines.push(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
    return `${lines.join('\n')}\n\n`;
  };

  return {
    ...httpSrv,
    state,
    records,
    activeNotifStreams,
    activeEventStreams,
    pushNotifFrames(frames) {
      const chunk = frames.map(formatSseFrame).join('');
      return writeToStreams(activeNotifStreams, chunk);
    },
    pushEventFrames(frames) {
      const chunk = frames.map(formatSseFrame).join('');
      return writeToStreams(activeEventStreams, chunk);
    },
    dropAllStreams() {
      for (const res of Array.from(activeNotifStreams)) {
        res.end();
        res.socket?.destroy();
      }
      activeNotifStreams.clear();
      for (const res of Array.from(activeEventStreams)) {
        res.end();
        res.socket?.destroy();
      }
      activeEventStreams.clear();
    },
  };
}

/**
 * Creates a real local mock Huawei Push Kit v3 server that cryptographically verifies
 * PS256 Bearer JWTs on every request and returns scripted v3 responses.
 */
async function startMockHuaweiPushServer({ publicKey, expectedSubAccount, expectedKid, expectedProjectId }) {
  /** @type {Array<{ ts: number, url: string, jwt: string, jwtValid: boolean, jwtHeader: any, jwtPayload: any, pushType: string | undefined, body: any }>} */
  const requests = [];
  /** @type {Array<{ httpStatus?: number, payload: Record<string, unknown> }>} */
  const responseQueue = [];
  let seq = 0;

  const httpSrv = await startLocalHttpServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const authHeader = String(req.headers.authorization || '');
    const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verifyRes = verifyHuaweiPushJwt(jwt, publicKey, {
      expectedAudience: HUAWEI_OAUTH_AUDIENCE,
      expectedIssuer: expectedSubAccount,
      expectedKid,
    });

    const record = {
      ts: Date.now(),
      url: req.url || '',
      jwt,
      jwtValid: verifyRes.valid,
      jwtHeader: verifyRes.valid ? verifyRes.header : null,
      jwtPayload: verifyRes.valid ? verifyRes.payload : null,
      pushType: /** @type {string | undefined} */ (req.headers['push-type']),
      body,
    };
    requests.push(record);

    const expectedPath = `/v3/${encodeURIComponent(expectedProjectId)}/messages:send`;
    if (req.method !== 'POST' || req.url !== expectedPath || record.pushType !== '0') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: '80100001', msg: 'Invalid path or push-type' }));
      return;
    }

    if (!verifyRes.valid) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: '80200001', msg: verifyRes.reason }));
      return;
    }

    const scripted = responseQueue.shift();
    if (scripted) {
      res.writeHead(scripted.httpStatus ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(scripted.payload));
      return;
    }

    seq += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        code: '80000000',
        msg: 'Success',
        requestId: `e2e-req-${seq}`,
      }),
    );
  });

  return {
    ...httpSrv,
    requests,
    enqueueResponse(payload, httpStatus = 200) {
      responseQueue.push({ httpStatus, payload });
    },
  };
}

/**
 * Creates a real local mock Feishu Webhook server that validates HMAC-SHA256 signatures
 * and returns strict business code `code: 0`.
 */
async function startMockWebhookServer({ expectedPath, secret }) {
  /** @type {Array<{ ts: number, url: string, signatureValid: boolean, body: any }>} */
  const requests = [];

  const httpSrv = await startLocalHttpServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const expectedSig = computeFeishuSignature(secret, Number(body.timestamp));
    const signatureValid = Boolean(body.timestamp) && body.sign === expectedSig;
    requests.push({
      ts: Date.now(),
      url: req.url || '',
      signatureValid,
      body,
    });

    if (req.method !== 'POST' || req.url !== expectedPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: 'not_found' }));
      return;
    }
    if (!signatureValid) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 19021, msg: 'sign match fail' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });

  return {
    ...httpSrv,
    requests,
  };
}

/**
 * Routes production-validated HTTPS targets (`push-api.cloud.huawei.com` & Feishu webhook)
 * to local ephemeral mock servers over real loopback HTTP while passing Orchestrator calls
 * straight through `globalThis.fetch` and fail-closing any unexpected outbound host.
 */
function createOfflineRoutingFetch({ orchOrigin, huaweiOrigin, webhookOrigin, webhookUrl }) {
  /** @type {Array<{ originalUrl: string, routedUrl: string }>} */
  const routedLog = [];
  const webhookParsed = webhookUrl ? new URL(webhookUrl) : null;

  /** @type {typeof fetch} */
  const routedFetch = async (input, init) => {
    const originalUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(originalUrl);

    if (parsed.origin === orchOrigin) {
      routedLog.push({ originalUrl, routedUrl: originalUrl });
      return globalThis.fetch(originalUrl, init);
    }

    if (parsed.origin === 'https://push-api.cloud.huawei.com') {
      const target = `${huaweiOrigin}${parsed.pathname}${parsed.search}`;
      routedLog.push({ originalUrl, routedUrl: target });
      return globalThis.fetch(target, init);
    }

    if (webhookParsed && parsed.origin === webhookParsed.origin && parsed.pathname === webhookParsed.pathname) {
      const target = `${webhookOrigin}${parsed.pathname}${parsed.search}`;
      routedLog.push({ originalUrl, routedUrl: target });
      return globalThis.fetch(target, init);
    }

    throw new Error(`E2E_BLOCKED_UNEXPECTED_OUTBOUND_URL: ${originalUrl}`);
  };

  return { fetchImpl: routedFetch, routedLog };
}

/**
 * Generates an ephemeral in-memory RSA-2048 keypair and writes a temporary Huawei
 * service-account JSON file inside `tempDir`.
 */
async function createTempServiceAccount(tempDir) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const saPath = path.join(tempDir, 'service-account.local.json');
  await fs.writeFile(
    saPath,
    JSON.stringify(
      {
        project_id: TEST_PROJECT_ID,
        key_id: TEST_KEY_ID,
        private_key: privateKey,
        sub_account: TEST_SUB_ACCOUNT,
        token_uri: HUAWEI_OAUTH_AUDIENCE,
      },
      null,
      2,
    ),
    'utf8',
  );
  return { saPath, privateKey, publicKey };
}

/**
 * N11: Deterministic LIFO resource cleanup registry so every temp directory, ephemeral key,
 * mock server, and relay engine is registered BEFORE or IMMEDIATELY UPON creation, ensuring
 * mid-initialization failures never leak temp files or open loopback sockets.
 */
function createCleanupStack() {
  /** @type {Array<() => void | Promise<void>>} */
  const cleanups = [];
  return {
    add(fn) {
      cleanups.push(fn);
    },
    async runAll() {
      const errors = [];
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          await cleanups[i]();
        } catch (err) {
          errors.push(err);
        }
      }
      cleanups.length = 0;
      if (errors.length > 0) {
        throw errors[0];
      }
    },
  };
}

test('E2E 1: anonymous identity -> CLI pair -> start live SSE + grace batch merge + disconnect paginated backfill -> graceful stop() with redacted logs', async () => {
  const cleanups = createCleanupStack();
  let engine = null;

  try {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-e2e-full-'));
    cleanups.add(() => fs.rm(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, 'config.local.json');
    const statePath = path.join(tempDir, 'state.local.json');
    const logLines = [];
    const logger = createSafeLogger({
      writer: (line) => logLines.push(line),
    });

    const { saPath, privateKey, publicKey } = await createTempServiceAccount(tempDir);
    const orch = await startMockOrchestrator();
    cleanups.add(() => orch.close());
    const huawei = await startMockHuaweiPushServer({
      publicKey,
      expectedSubAccount: TEST_SUB_ACCOUNT,
      expectedKid: TEST_KEY_ID,
      expectedProjectId: TEST_PROJECT_ID,
    });
    cleanups.add(() => huawei.close());
    const webhook = await startMockWebhookServer({
      expectedPath: new URL(TEST_WEBHOOK_URL).pathname,
      secret: TEST_WEBHOOK_SECRET,
    });
    cleanups.add(() => webhook.close());

    const { fetchImpl, routedLog } = createOfflineRoutingFetch({
      orchOrigin: orch.baseUrl,
      huaweiOrigin: huawei.baseUrl,
      webhookOrigin: webhook.baseUrl,
      webhookUrl: TEST_WEBHOOK_URL,
    });
    // 1. Anonymous identity guardrail: apiVersion !== 1 MUST abort pair before spending one-time code
    orch.state.apiVersion = 2;
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: orch.baseUrl,
          code: orch.state.pairCode,
          configPath,
          hardenWindowsAcl: false,
          fetchImpl,
          logger,
        }),
      (err) => err instanceof SecurityError && err.code === 'UNSUPPORTED_API_VERSION',
    );
    assert.equal(orch.records.pairRequests.length, 0, 'invalid apiVersion must not consume pairing code');
    assert.equal(orch.records.identityRequests[0].authorization, undefined, 'identity check must be anonymous');

    // 2. CLI pair writes private temp config atomically
    orch.state.apiVersion = 1;
    const pairSummary = await runPairCommand({
      baseUrl: orch.baseUrl,
      code: orch.state.pairCode,
      configPath,
      hardenWindowsAcl: false,
      fetchImpl,
      logger,
    });
    assert.equal(pairSummary.ok, true);
    assert.equal(pairSummary.hostId, TEST_HOST_ID);
    assert.equal(pairSummary.apiVersion, 1);
    assert.equal(orch.records.pairRequests.length, 1);
    assert.equal(orch.records.pairRequests[0].expectedHostId, TEST_HOST_ID);
    assert.equal(orch.records.identityRequests.at(-1)?.authorization, undefined);

    // Populate Huawei Push + Webhook + fast E2E timings in the private temp config
    const pairedConfig = await loadConfigFile(configPath);
    assert.equal(pairedConfig.orchestrator.token, orch.state.issuedToken);
    pairedConfig.huaweiPush.enabled = true;
    pairedConfig.huaweiPush.serviceAccountPath = saPath;
    pairedConfig.huaweiPush.pushTokens = [TEST_GOOD_PUSH_TOKEN];
    pairedConfig.huaweiPush.testMessage = true;
    pairedConfig.webhook.enabled = true;
    pairedConfig.webhook.provider = 'auto';
    pairedConfig.webhook.url = TEST_WEBHOOK_URL;
    pairedConfig.webhook.secret = TEST_WEBHOOK_SECRET;
    pairedConfig.relay.statePath = statePath;
    pairedConfig.relay.graceMs = 90;
    pairedConfig.relay.sessionDebounceMs = 120;
    await saveConfigFile(configPath, pairedConfig, { hardenWindowsAcl: false, logger });

    // 3. Start engine via CLI runStartCommand -> verifies anonymous identity + opens dual SSE streams
    const identityCountBeforeStart = orch.records.identityRequests.length;
    engine = await runStartCommand({
      configPath,
      statePath,
      fetchImpl,
      logger,
      registerSignals: false,
      tokenSync: false,
    });

    await waitFor(
      () => orch.activeNotifStreams.size === 1 && orch.activeEventStreams.size === 1,
      4000,
      'both SSE streams connected',
    );
    assert.ok(
      orch.records.identityRequests.length > identityCountBeforeStart,
      'start() must verify remote identity before opening SSE streams',
    );
    assert.ok(
      orch.records.identityRequests.every((r) => r.authorization === undefined),
      'every /api/v1/identity request must be strictly anonymous',
    );

    // 4. Live SSE push delivery (PR notification -> Huawei Push v3 + Feishu Webhook)
    orch.pushNotifFrames([
      {
        event: 'notification',
        data: {
          id: 'notif-live-pr-1',
          type: 'ready_to_merge',
          target: {
            kind: 'pr',
            sessionId: 'sess-pr-42',
            prUrl: 'https://github.com/org/ao-harmony/pull/42',
          },
          title: 'PR #42 CI 全绿可合并',
          body: '点击查看 PR 详情',
        },
      },
    ]);
    orch.pushEventFrames([{ event: 'cursor', id: 'ev-100', data: {} }]);

    await waitFor(
      () => huawei.requests.length >= 1 && webhook.requests.length >= 1,
      4000,
      'live SSE notification delivered to both Huawei Push and Webhook',
    );
    assert.equal(huawei.requests[0].jwtValid, true);
    assert.equal(huawei.requests[0].pushType, '0');
    assert.equal(
      huawei.requests[0].body.payload.notification.clickAction.uri,
      `ao://prs/42?hostId=${TEST_HOST_ID}&sessionId=sess-pr-42&prUrl=https%3A%2F%2Fgithub.com%2Forg%2Fao-harmony%2Fpull%2F42`,
    );
    assert.equal(webhook.requests[0].signatureValid, true);
    assert.ok(
      routedLog.some((r) =>
        r.originalUrl.startsWith(`https://push-api.cloud.huawei.com/v3/${TEST_PROJECT_ID}/messages:send`),
      ),
      'production HuaweiPushClient must target official HTTPS domain',
    );

    // 5. Grace-period batch coalescing + desk-grace resolution suppression + session merge
    const graceItem1 = {
      id: 'notif-grace-1',
      type: 'needs_input',
      sessionId: 'sess-grace-batch',
      requestId: 'req-g1',
      title: '需要批准执行 npm test',
      body: '步骤 1 待审批',
    };
    const graceItem2 = {
      id: 'notif-grace-2',
      type: 'needs_input',
      sessionId: 'sess-grace-batch',
      requestId: 'req-g2',
      title: '需要确认构建参数',
      body: '步骤 2 待审批',
    };
    const graceItemResolved = {
      id: 'notif-grace-resolved',
      type: 'needs_input',
      sessionId: 'sess-grace-batch',
      requestId: 'req-g3',
      title: '桌前已秒批的请求',
      body: '不应推送到手机',
    };
    // Only graceItem1 & graceItem2 remain unresolved on recheck; graceItemResolved is already resolved!
    orch.state.unresolvedPages = [
      { cursor: '', notifications: [graceItem1, graceItem2], nextCursor: null },
    ];
    const unresolvedBeforeGrace = orch.records.unresolvedRequests.length;
    const huaweiBeforeGrace = huawei.requests.length;
    const webhookBeforeGrace = webhook.requests.length;

    // Deliver all 3 simultaneously in a single TCP SSE write so grace expirations coalesce
    orch.pushNotifFrames([
      { event: 'notification', data: graceItem1 },
      { event: 'notification', data: graceItem2 },
      { event: 'notification', data: graceItemResolved },
    ]);

    await waitFor(
      () =>
        huawei.requests.length >= huaweiBeforeGrace + 1 &&
        webhook.requests.length >= webhookBeforeGrace + 1,
      4000,
      'merged grace batch notification delivered',
    );
    // Allow brief settle to ensure no duplicate push arrives
    await new Promise((resolve) => setTimeout(resolve, 160));

    assert.equal(
      orch.records.unresolvedRequests.length - unresolvedBeforeGrace,
      1,
      'simultaneously expiring grace items must coalesce into ONE shared unresolved snapshot',
    );
    assert.equal(
      huawei.requests.length - huaweiBeforeGrace,
      1,
      'same-session unresolved grace items must merge into ONE summary push',
    );
    assert.equal(webhook.requests.length - webhookBeforeGrace, 1);
    assert.equal(engine.stats.suppressedResolvedOnRecheck, 1);
    assert.ok(engine.stats.mergedEvents >= 1);

    const mergedNotif = huawei.requests[huaweiBeforeGrace].body.payload.notification;
    assert.match(mergedNotif.title, /2 条新动态待处理/);
    assert.ok(!mergedNotif.body.includes('桌前已秒批'), 'resolved grace item must be suppressed');
    assert.equal(
      mergedNotif.clickAction.uri,
      `ao://sessions/sess-grace-batch?hostId=${TEST_HOST_ID}`,
    );

    // 6. Disconnect + offline multi-page unresolved backfill on reconnect
    orch.pushEventFrames([{ event: 'cursor', id: 'ev-200', data: {} }]);
    await waitFor(() => engine.eventCursor === 'ev-200', 2000, 'event cursor advanced to ev-200');

    const offlinePage1Item = {
      id: 'notif-offline-p1',
      type: 'ready_to_merge',
      sessionId: 'sess-offline-p1',
      title: '离线补推第 1 页通知',
      body: '断线期间产生的第 1 页待处理通知',
    };
    const offlinePage2Item = {
      id: 'notif-offline-p2',
      type: 'review_changes_requested',
      sessionId: 'sess-offline-p2',
      title: '离线补推第 2 页通知',
      body: '断线期间产生的第 2 页待处理通知',
    };
    orch.state.unresolvedPages = [
      { cursor: '', notifications: [offlinePage1Item], nextCursor: 'page-2-cursor' },
      { cursor: 'page-2-cursor', notifications: [offlinePage2Item], nextCursor: null },
    ];

    const huaweiBeforeDrop = huawei.requests.length;
    const identityBeforeDrop = orch.records.identityRequests.length;
    const eventConnectsBeforeDrop = orch.records.eventStreamConnects.length;

    orch.dropAllStreams();

    await waitFor(
      () =>
        huawei.requests.length >= huaweiBeforeDrop + 2 &&
        orch.records.eventStreamConnects.length > eventConnectsBeforeDrop,
      6000,
      'reconnect and 2-page offline backfill delivered',
    );

    assert.ok(
      orch.records.identityRequests.length > identityBeforeDrop,
      'reconnect must perform anonymous identity check before re-sending Bearer token',
    );
    const reconnectedEventReq = orch.records.eventStreamConnects.at(-1);
    assert.equal(reconnectedEventReq?.after, 'ev-200');
    assert.equal(reconnectedEventReq?.lastEventId, 'ev-200');
    assert.ok(
      orch.records.unresolvedRequests.some((r) => r.cursor === 'page-2-cursor'),
      'paginated reconnect reconciliation must follow nextCursor to page 2',
    );
    const backfilledTitles = huawei.requests
      .slice(huaweiBeforeDrop)
      .map((r) => r.body.payload.notification.title);
    assert.ok(backfilledTitles.includes('离线补推第 1 页通知'));
    assert.ok(backfilledTitles.includes('离线补推第 2 页通知'));

    // 7. Graceful stop() while streams are open + final state persistence + zero secret leakage
    const stopStart = Date.now();
    await engine.stop();
    const stopElapsedMs = Date.now() - stopStart;
    assert.ok(stopElapsedMs < 1500, `stop() should exit cleanly and promptly, took ${stopElapsedMs}ms`);
    assert.equal(engine.stopped, true);

    const savedState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(savedState.hostId, TEST_HOST_ID);
    assert.equal(savedState.eventCursor, 'ev-200');
    assert.ok(Array.isArray(savedState.recentDedup) && savedState.recentDedup.length >= 4);
    assert.equal(savedState.pendingDeliveries.length, 0);

    const joinedLogs = logLines.join('\n');
    for (const secret of [
      orch.state.pairCode,
      orch.state.issuedToken,
      privateKey.slice(0, 60),
      TEST_GOOD_PUSH_TOKEN,
      TEST_WEBHOOK_HOOK_ID,
      TEST_WEBHOOK_SECRET,
    ]) {
      assert.ok(!joinedLogs.includes(secret), `logs leaked sensitive secret fragment`);
    }
    assert.ok(!/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(joinedLogs), 'logs must never emit raw JWT');
  } finally {
    if (engine) await engine.stop().catch(() => {});
    await cleanups.runAll();
  }
});

test('E2E 2: Huawei Push v3 80100000 partial_success (grouped illegalTokens + flat, no whitewash, no blind retry) & 80200005 JWT refresh-once retry', async () => {
  const cleanups = createCleanupStack();
  let engine = null;

  try {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-e2e-huawei-'));
    cleanups.add(() => fs.rm(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, 'config.local.json');
    const statePath = path.join(tempDir, 'state.local.json');
    const logLines = [];
    const logger = createSafeLogger({
      writer: (line) => logLines.push(line),
    });

    const { saPath, publicKey } = await createTempServiceAccount(tempDir);
    const orch = await startMockOrchestrator({ pairCode: 'E2E-PAIR-HUAWEI-02' });
    cleanups.add(() => orch.close());
    const huawei = await startMockHuaweiPushServer({
      publicKey,
      expectedSubAccount: TEST_SUB_ACCOUNT,
      expectedKid: TEST_KEY_ID,
      expectedProjectId: TEST_PROJECT_ID,
    });
    cleanups.add(() => huawei.close());
    const webhook = await startMockWebhookServer({
      expectedPath: new URL(TEST_WEBHOOK_URL).pathname,
      secret: TEST_WEBHOOK_SECRET,
    });
    cleanups.add(() => webhook.close());

    const { fetchImpl } = createOfflineRoutingFetch({
      orchOrigin: orch.baseUrl,
      huaweiOrigin: huawei.baseUrl,
      webhookOrigin: webhook.baseUrl,
      webhookUrl: TEST_WEBHOOK_URL,
    });
    await runPairCommand({
      baseUrl: orch.baseUrl,
      code: orch.state.pairCode,
      configPath,
      hardenWindowsAcl: false,
      fetchImpl,
      logger,
    });

    const cfg = await loadConfigFile(configPath);
    cfg.huaweiPush.enabled = true;
    cfg.huaweiPush.serviceAccountPath = saPath;
    cfg.huaweiPush.pushTokens = [TEST_GOOD_PUSH_TOKEN, TEST_BAD_PUSH_TOKEN];
    cfg.huaweiPush.testMessage = true;
    cfg.webhook.enabled = true;
    cfg.webhook.url = TEST_WEBHOOK_URL;
    cfg.webhook.secret = TEST_WEBHOOK_SECRET;
    cfg.relay.statePath = statePath;
    cfg.relay.graceMs = 0;
    cfg.relay.sessionDebounceMs = 0;
    await saveConfigFile(configPath, cfg, { hardenWindowsAcl: false, logger });

    // 2A. CLI test-push surfaces official v3 grouped `illegalTokens` 80100000 as `partial_success` with ok=false and masked failed token (N07)
    huawei.enqueueResponse({
      code: '80100000',
      msg: JSON.stringify({
        success: 1,
        failure: 1,
        illegalTokens: {
          invalid: [TEST_BAD_PUSH_TOKEN],
        },
      }),
      requestId: 'req-e2e-partial-cli',
    });

    const cliReceipt = await runTestPushCommand({
      configPath,
      sessionId: 'sess-partial-cli',
      includeWebhook: true,
      fetchImpl,
      logger,
    });
    assert.equal(cliReceipt.status, 'partial_success');
    assert.equal(cliReceipt.ok, false);
    assert.equal(cliReceipt.partialSuccess, true);
    assert.equal(cliReceipt.failedCount, 1);
    assert.deepEqual(cliReceipt.failedMaskedTokens, [maskPushToken(TEST_BAD_PUSH_TOKEN)]);
    assert.equal(webhook.requests.length, 1);

    // 2B. Live PushRelayEngine handles 80100000 as delivered without re-spamming good device
    engine = await runStartCommand({
      configPath,
      statePath,
      fetchImpl,
      logger,
      registerSignals: false,
      tokenSync: false,
    });
    await waitFor(() => orch.activeNotifStreams.size === 1, 4000, 'notif stream connected');

    const huaweiBeforePartial = huawei.requests.length;
    huawei.enqueueResponse({
      code: '80100000',
      msg: JSON.stringify({
        success: 1,
        failure: 1,
        illegal_tokens: [TEST_BAD_PUSH_TOKEN],
      }),
      requestId: 'req-e2e-partial-live',
    });
    orch.pushNotifFrames([
      {
        event: 'notification',
        data: {
          id: 'notif-live-80100000',
          type: 'ready_to_merge',
          sessionId: 'sess-partial-live',
          title: '部分成功实测通知',
          body: '其中一个设备 Token 失效',
        },
      },
    ]);

    await waitFor(
      () => huawei.requests.length >= huaweiBeforePartial + 1 && engine.stats.dispatched >= 1,
      4000,
      '80100000 live delivery processed',
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(
      huawei.requests.length - huaweiBeforePartial,
      1,
      '80100000 partial_success must NOT trigger outer retry loop',
    );

    // 2C. Huawei v3 80200005 JWT expired -> invalidates cache, re-signs fresh PS256 JWT, retries ONCE and succeeds
    const huaweiBeforeJwtRetry = huawei.requests.length;
    huawei.enqueueResponse({
      code: '80200005',
      msg: 'Bearer JWT expired',
      requestId: 'req-e2e-80200005-1',
    });
    huawei.enqueueResponse({
      code: '80000000',
      msg: 'Success after JWT refresh',
      requestId: 'req-e2e-80000000-2',
    });

    orch.pushNotifFrames([
      {
        event: 'notification',
        data: {
          id: 'notif-live-80200005',
          type: 'review_changes_requested',
          sessionId: 'sess-jwt-refresh',
          title: 'JWT 过期刷新重试测试',
          body: '首次 80200005 后应重签 PS256 JWT 重试成功',
        },
      },
    ]);

    await waitFor(
      () => huawei.requests.length >= huaweiBeforeJwtRetry + 2,
      4000,
      '80200005 refresh and retry completed',
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(
      huawei.requests.length - huaweiBeforeJwtRetry,
      2,
      '80200005 must refresh JWT and retry exactly once',
    );

    const attempt1 = huawei.requests[huaweiBeforeJwtRetry];
    const attempt2 = huawei.requests[huaweiBeforeJwtRetry + 1];
    assert.equal(attempt1.jwtValid, true);
    assert.equal(attempt2.jwtValid, true);
    assert.notEqual(
      attempt2.jwt,
      attempt1.jwt,
      'retry after 80200005 must use a freshly signed PS256 JWT',
    );

    await engine.stop();

    const joinedLogs = logLines.join('\n');
    assert.ok(joinedLogs.includes('80100000'));
    assert.ok(joinedLogs.includes('80200005'));
    assert.ok(!joinedLogs.includes(TEST_BAD_PUSH_TOKEN), 'bad push token must be masked in logs');
    assert.ok(!joinedLogs.includes(TEST_GOOD_PUSH_TOKEN), 'good push token must be masked in logs');
  } finally {
    if (engine) await engine.stop().catch(() => {});
    await cleanups.runAll();
  }
});

test('E2E 3: Orchestrator 429 Retry-After shared cooldown recovery + 401 auth halt alert & graceful stop()', async () => {
  const cleanups = createCleanupStack();
  let engine = null;

  try {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-e2e-resilience-'));
    cleanups.add(() => fs.rm(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, 'config.local.json');
    const statePath = path.join(tempDir, 'state.local.json');
    const logLines = [];
    const logger = createSafeLogger({
      writer: (line) => logLines.push(line),
    });

    const { saPath, publicKey } = await createTempServiceAccount(tempDir);
    const orch = await startMockOrchestrator({ pairCode: 'E2E-PAIR-RESILIENCE-03' });
    cleanups.add(() => orch.close());
    const huawei = await startMockHuaweiPushServer({
      publicKey,
      expectedSubAccount: TEST_SUB_ACCOUNT,
      expectedKid: TEST_KEY_ID,
      expectedProjectId: TEST_PROJECT_ID,
    });
    cleanups.add(() => huawei.close());

    const { fetchImpl } = createOfflineRoutingFetch({
      orchOrigin: orch.baseUrl,
      huaweiOrigin: huawei.baseUrl,
      webhookOrigin: '',
      webhookUrl: '',
    });
    await runPairCommand({
      baseUrl: orch.baseUrl,
      code: orch.state.pairCode,
      configPath,
      hardenWindowsAcl: false,
      fetchImpl,
      logger,
    });

    const cfg = await loadConfigFile(configPath);
    cfg.huaweiPush.enabled = true;
    cfg.huaweiPush.serviceAccountPath = saPath;
    cfg.huaweiPush.pushTokens = [TEST_GOOD_PUSH_TOKEN];
    cfg.huaweiPush.testMessage = true;
    cfg.webhook.enabled = false;
    cfg.relay.statePath = statePath;
    cfg.relay.graceMs = 0;
    cfg.relay.sessionDebounceMs = 0;
    await saveConfigFile(configPath, cfg, { hardenWindowsAcl: false, logger });

    engine = await runStartCommand({
      configPath,
      statePath,
      fetchImpl,
      logger,
      registerSignals: false,
      tokenSync: false,
    });

    await waitFor(
      () => orch.activeNotifStreams.size === 1 && orch.activeEventStreams.size === 1,
      4000,
      'initial SSE streams open',
    );

    // 3A. Inject HTTP 429 Retry-After: 2 on reconnect -> verify shared cooldown >= ~1.7s & full recovery
    orch.state.rateLimitRetryAfter = '2';
    orch.state.rateLimitRemaining = 2; // covers the reconnecting dual stream burst
    orch.dropAllStreams();

    await waitFor(() => orch.records.rateLimitedResponses.length >= 1, 4000, '429 Retry-After received');
    const last429Ts = orch.records.rateLimitedResponses.at(-1).ts;
    assert.ok(engine.stats.rateLimitCooldowns >= 1);

    // Wait for streams to recover AFTER the 2-second Retry-After cooldown expires
    await waitFor(
      () => orch.activeNotifStreams.size === 1 && orch.activeEventStreams.size === 1,
      7000,
      'both SSE streams recovered after 429 cooldown',
    );
    const recoveredNotifConnect = orch.records.notifStreamConnects.at(-1);
    assert.ok(recoveredNotifConnect);
    const cooldownDeltaMs = recoveredNotifConnect.ts - last429Ts;
    assert.ok(
      cooldownDeltaMs >= 1650,
      `expected Retry-After: 2 shared cooldown (>=1650ms), actual delta was ${cooldownDeltaMs}ms`,
    );

    // Confirm post-429 live push delivery still works cleanly
    orch.pushNotifFrames([
      {
        event: 'notification',
        data: {
          id: 'notif-after-429-recovery',
          type: 'ready_to_merge',
          sessionId: 'sess-post-429',
          title: '429 冷却恢复后通知',
          body: '共享冷却结束后正常送达',
        },
      },
    ]);
    await waitFor(() => huawei.requests.length >= 1, 4000, 'post-429 notification delivered');
    assert.equal(huawei.requests[0].body.payload.notification.title, '429 冷却恢复后通知');

    // 3B. Revoke device token -> HTTP 401 immediately halts both SSE streams with re-pair alert
    orch.state.authRevoked = true;
    orch.dropAllStreams();

    await waitFor(() => engine.authHalted === true, 4000, 'engine halted on HTTP 401');
    assert.equal(engine.stopped, true);
    assert.equal(engine.authHaltReason?.httpStatus, 401);
    assert.equal(engine.stats.authHalts, 1);

    // Verify complete silence after 401 halt (zero further reconnect spam)
    await new Promise((resolve) => setTimeout(resolve, 100));
    const reqCountAfterHalt = orch.records.allRequestTimestamps.length;
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(
      orch.records.allRequestTimestamps.length,
      reqCountAfterHalt,
      'engine must remain completely silent after HTTP 401 halt',
    );

    // Graceful stop() after halt finishes cleanly & quickly
    const stopStart = Date.now();
    await engine.stop();
    assert.ok(Date.now() - stopStart < 500, 'stop() after 401 halt must resolve promptly');

    const joinedLogs = logLines.join('\n');
    assert.ok(joinedLogs.includes('HTTP 429 限流'), 'logs should record 429 Retry-After cooldown');
    assert.ok(
      joinedLogs.includes('鉴权或主机身份校验失败') && joinedLogs.includes('node src/cli.mjs pair'),
      'logs should emit clear 401 halt and re-pair alert',
    );
    assert.ok(
      !joinedLogs.includes(orch.state.issuedToken),
      '401 alert logs must never leak raw aod_* token',
    );
  } finally {
    if (engine) await engine.stop().catch(() => {});
    await cleanups.runAll();
  }
});

test('E2E 4 (N11): mid-initialization failure cleans up previously created temp keys and listening loopback servers with zero leaks', async () => {
  const cleanups = createCleanupStack();
  let createdTempDir = '';
  let createdServer = null;

  await assert.rejects(
    async () => {
      try {
        createdTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-e2e-n11-'));
        cleanups.add(() => fs.rm(createdTempDir, { recursive: true, force: true }));
        await createTempServiceAccount(createdTempDir);

        createdServer = await startMockOrchestrator({ pairCode: 'E2E-N11-INIT-FAIL' });
        cleanups.add(() => createdServer.close());
        assert.equal(createdServer.server.listening, true);

        // Simulate failure during a later server startup step before the test body even begins
        throw new Error('SIMULATED_SECOND_SERVER_INIT_FAILURE');
      } finally {
        await cleanups.runAll();
      }
    },
    /SIMULATED_SECOND_SERVER_INIT_FAILURE/,
  );

  // Verify BOTH the first bound server and temporary key directory were cleaned up!
  assert.equal(createdServer?.server.listening, false, 'already-bound mock server must be closed on init error');
  await assert.rejects(() => fs.stat(createdTempDir), 'temp dir with ephemeral key must be deleted on init error');
});
