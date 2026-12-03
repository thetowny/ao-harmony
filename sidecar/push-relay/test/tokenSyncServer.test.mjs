import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultConfig,
  loadConfigFile,
  parseCliArgs,
  runStartCommand,
  saveConfigFile,
} from '../src/cli.mjs';
import { HuaweiPushClient } from '../src/huaweiPush.mjs';
import { SecurityError, createSafeLogger, maskSecret } from '../src/security.mjs';
import {
  DEFAULT_TOKEN_SYNC_HOST,
  DEFAULT_TOKEN_SYNC_PORT,
  TOKEN_SYNC_HEALTH_PATH,
  TOKEN_SYNC_REGISTER_PATH,
  TokenSyncServer,
  assertSafeTokenSyncPort,
  extractBearerToken,
  isAllowedLanSourceIp,
  isValidPushToken,
  mergePushTokens,
} from '../src/tokenSyncServer.mjs';

const VALID_HOST_ID = 'h_sync_test_001';
const VALID_DEVICE_TOKEN = 'aod_device_paired_token_valid_999';
const VALID_PUSH_TOKEN_1 = 'DEMO_TOK_TestHuaweiPushTokenAlpha1234567890abcdefghijKLmNoPqRstUvWxYz0123456789END001';
const VALID_PUSH_TOKEN_2 = 'DEMO_TOK_TestHuaweiPushTokenBeta_9876543210zyxwvutsrqponmlkjihgfedcba9876543210END002';

async function createTempServiceAccount(dir) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const saPath = path.join(dir, 'service-account.local.json');
  await fs.writeFile(
    saPath,
    JSON.stringify({
      project_id: '100000000000000001',
      key_id: 'kid-sync-test',
      private_key: privateKey,
      sub_account: 'sub-sync-test@example.com',
    }),
    'utf8',
  );
  return { saPath, privateKey };
}

test('tokenSyncServer defaults, CLI args, and hard port 3001 prohibition', async () => {
  const defaults = createDefaultConfig();
  assert.deepEqual(defaults.tokenSync, {
    enabled: true,
    host: DEFAULT_TOKEN_SYNC_HOST,
    port: DEFAULT_TOKEN_SYNC_PORT,
  });
  assert.equal(DEFAULT_TOKEN_SYNC_PORT, 3019);

  const parsedNoSync = parseCliArgs(['start', '--no-token-sync', '--token-sync-port', '3020']);
  assert.equal(parsedNoSync.command, 'start');
  assert.equal(parsedNoSync.flags['no-token-sync'], true);
  assert.equal(parsedNoSync.flags['token-sync-port'], '3020');

  const parsedTestPush = parseCliArgs(['test-push', '--session-id', 'ao-harmony-1']);
  assert.equal(parsedTestPush.command, 'test-push');
  assert.equal(parsedTestPush.flags['session-id'], 'ao-harmony-1');

  // Port 3001 MUST be strictly rejected everywhere
  assert.throws(
    () => assertSafeTokenSyncPort(3001),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
  );
  assert.throws(
    () => assertSafeTokenSyncPort('3001'),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
  );
  assert.throws(
    () =>
      new TokenSyncServer({
        port: 3001,
        hostId: VALID_HOST_ID,
        orchestratorBaseUrl: 'http://192.168.1.100:3011',
        getPushTokens: () => [],
        onRegisterToken: async () => {},
      }),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
  );

  // Orchestrator URL targeting :3001 MUST also be rejected
  assert.throws(
    () =>
      new TokenSyncServer({
        port: 0,
        hostId: VALID_HOST_ID,
        orchestratorBaseUrl: 'http://127.0.0.1:3001',
        getPushTokens: () => [],
        onRegisterToken: async () => {},
      }),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
  );

  // runStartCommand rejects tokenSyncPort=3001 before starting engine
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-sync-3001-'));
  const configPath = path.join(tempDir, 'config.local.json');
  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: VALID_HOST_ID,
          token: 'aod_sidecar_tok_1234',
        },
        huaweiPush: { enabled: false },
        tokenSync: { enabled: true, host: '127.0.0.1', port: 3001 },
      }),
      'utf8',
    );
    await assert.rejects(
      () => runStartCommand({ configPath, registerSignals: false }),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('isAllowedLanSourceIp, isValidPushToken, extractBearerToken, and mergePushTokens enforce all boundaries', () => {
  // Allowed LAN / private / loopback sources
  for (const okIp of [
    '127.0.0.1',
    '127.0.1.5',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.2.50',
    '169.254.1.2',
    '100.64.0.10',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::abcd%eth0',
    '::ffff:192.168.2.50',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.8',
  ]) {
    assert.equal(isAllowedLanSourceIp(okIp), true, `expected ${okIp} to be allowed`);
  }

  // Blocked public / wildcard / invalid sources
  for (const badIp of [
    '',
    '0.0.0.0',
    '::',
    '8.8.8.8',
    '1.1.1.1',
    '203.0.113.10',
    '172.15.255.255',
    '172.32.0.1',
    '192.169.1.1',
    '2001:4860:4860::8888',
    '2400:3200::1',
    '::ffff:8.8.8.8',
    '::ffff:203.0.113.10',
    'evil.example.com',
  ]) {
    assert.equal(isAllowedLanSourceIp(badIp), false, `expected ${badIp} to be rejected`);
  }

  // Push token validation: 20..512 printable non-whitespace ASCII
  assert.equal(isValidPushToken('A'.repeat(20)), true);
  assert.equal(isValidPushToken('A'.repeat(512)), true);
  assert.equal(isValidPushToken(VALID_PUSH_TOKEN_1), true);
  assert.equal(isValidPushToken('A'.repeat(19)), false);
  assert.equal(isValidPushToken('A'.repeat(513)), false);
  assert.equal(isValidPushToken('A'.repeat(15) + ' ' + 'B'.repeat(15)), false);
  assert.equal(isValidPushToken('A'.repeat(15) + '\n' + 'B'.repeat(15)), false);
  assert.equal(isValidPushToken('A'.repeat(15) + '中' + 'B'.repeat(15)), false);

  assert.equal(extractBearerToken('Bearer aod_12345678'), 'aod_12345678');
  assert.equal(extractBearerToken('bearer aod_12345678'), 'aod_12345678');
  assert.equal(extractBearerToken('Basic abcdefgh'), null);
  assert.equal(extractBearerToken('Bearer short'), null);
  assert.equal(extractBearerToken('Bearer aod_12345678 extra'), null);

  // Merge deduplication, placeholder cleanup, and cap at 20
  const existing20 = Array.from({ length: 20 }, (_, i) => `Token_${String(i).padStart(2, '0')}_` + 'X'.repeat(20));
  const capped = mergePushTokens(existing20, VALID_PUSH_TOKEN_1, 20);
  assert.equal(capped.added, true);
  assert.equal(capped.tokens.length, 20);
  assert.equal(capped.tokens[0], existing20[1]);
  assert.equal(capped.tokens[19], VALID_PUSH_TOKEN_1);

  const dup = mergePushTokens(['<PASTE_TOKEN>', VALID_PUSH_TOKEN_1], VALID_PUSH_TOKEN_1, 20);
  assert.equal(dup.added, false);
  assert.equal(dup.changed, true);
  assert.deepEqual(dup.tokens, [VALID_PUSH_TOKEN_1]);
});

test('TokenSyncServer enforces all 4 security gates: public IP 403, invalid/revoked Bearer 401, wrong hostId 403, bad token 400, oversized body 413, and rate limit 429', async () => {
  let simulatedRemoteIp = '192.168.2.50';
  let orchVerifyStatus = 200;
  let orchVerifyCalls = 0;
  /** @type {string[]} */
  let storedTokens = [];
  let nowMs = 1_700_000_000_000;

  const logLines = [];
  const logger = createSafeLogger({ writer: (line) => logLines.push(line) });

  const server = new TokenSyncServer({
    host: '127.0.0.1',
    port: 0,
    hostId: VALID_HOST_ID,
    orchestratorBaseUrl: 'http://192.168.1.100:3011',
    getPushTokens: () => [...storedTokens],
    onRegisterToken: async ({ tokens }) => {
      storedTokens = [...tokens];
    },
    rateLimitMax: 15,
    rateLimitWindowMs: 60_000,
    nowFn: () => nowMs,
    logger,
    resolveRemoteAddress: () => simulatedRemoteIp,
    fetchImpl: async (url, init) => {
      orchVerifyCalls += 1;
      assert.equal(url, 'http://192.168.1.100:3011/api/v1/notifications?limit=1');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers['X-AO-Expected-Host-ID'], VALID_HOST_ID);
      if (init.headers.Authorization !== `Bearer ${VALID_DEVICE_TOKEN}`) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      return new Response(JSON.stringify({ notifications: [] }), { status: orchVerifyStatus });
    },
  });

  const { port } = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint returns { ok: true, hostId }
    const healthRes = await fetch(`${baseUrl}${TOKEN_SYNC_HEALTH_PATH}`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true, hostId: VALID_HOST_ID });

    // Query string / unknown path / wrong method rejected
    const queryTrick = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}?x=1`, { method: 'POST' });
    assert.equal(queryTrick.status, 404);
    const wrongMethod = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    // 2. Gate A: Public source IP -> 403 (even on health and register) with zero Orchestrator call
    simulatedRemoteIp = '203.0.113.10';
    const pubHealth = await fetch(`${baseUrl}${TOKEN_SYNC_HEALTH_PATH}`);
    assert.equal(pubHealth.status, 403);
    const pubReg = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(pubReg.status, 403);
    assert.equal((await pubReg.json()).error, 'FORBIDDEN_SOURCE_IP');
    assert.equal(orchVerifyCalls, 0);

    // Restore LAN client IP
    simulatedRemoteIp = '::ffff:192.168.2.50';

    // 3. Gate C: Wrong hostId -> 403, Invalid pushToken -> 400
    const badHostRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: 'h_wrong_host', pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(badHostRes.status, 403);
    assert.equal((await badHostRes.json()).error, 'HOST_ID_MISMATCH');

    const badTokenRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: 'too short with space' }),
    });
    assert.equal(badTokenRes.status, 400);
    assert.equal((await badTokenRes.json()).error, 'INVALID_PUSH_TOKEN');

    // 4. Gate B: Oversized body > 4096 B -> 413
    const hugeBody = JSON.stringify({ hostId: VALID_HOST_ID, pushToken: 'A'.repeat(4200) });
    const hugeRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: hugeBody,
    });
    assert.equal(hugeRes.status, 413);
    assert.equal((await hugeRes.json()).error, 'PAYLOAD_TOO_LARGE');

    // 5. Gate D: Missing or invalid/revoked Bearer -> 401 (no mutation)
    const noAuthRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(noAuthRes.status, 401);

    const revokedAuthRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer aod_revoked_token_000000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(revokedAuthRes.status, 401);
    assert.equal(storedTokens.length, 0);

    // Orchestrator 403 -> rejected with 403
    orchVerifyStatus = 403;
    const forbiddenOrchRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(forbiddenOrchRes.status, 403);
    assert.equal(storedTokens.length, 0);
    orchVerifyStatus = 200;

    // 6. Valid LAN registration succeeds, returns masked preview (never raw token)
    const okRes = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.deepEqual(okBody, {
      ok: true,
      registered: true,
      added: true,
      totalTokens: 1,
      tokenPreview: maskSecret(VALID_PUSH_TOKEN_1),
    });
    assert.ok(!JSON.stringify(okBody).includes(VALID_PUSH_TOKEN_1), 'response must never echo full token');
    assert.deepEqual(storedTokens, [VALID_PUSH_TOKEN_1]);

    // 7. Rate limit: 15 requests/min from same IP (normalized ::ffff:192.168.2.50 === 192.168.2.50)
    // We already sent 7 register requests above from 192.168.2.50; send 8 more to hit 15, then 16th must return 429
    simulatedRemoteIp = '192.168.2.50';
    for (let i = 0; i < 8; i += 1) {
      const r = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
      });
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.equal(b.added, false);
    }

    const callsBeforeLimit = orchVerifyCalls;
    const rateLimited = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_2 }),
    });
    assert.equal(rateLimited.status, 429);
    assert.equal((await rateLimited.json()).error, 'RATE_LIMITED');
    assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);
    assert.equal(orchVerifyCalls, callsBeforeLimit, 'rate-limited request must not call Orchestrator');

    // Advance virtual clock beyond 60s window -> allowed again
    nowMs += 61_000;
    const afterWindow = await fetch(`${baseUrl}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_2 }),
    });
    assert.equal(afterWindow.status, 200);
    const afterBody = await afterWindow.json();
    assert.equal(afterBody.added, true);
    assert.equal(afterBody.totalTokens, 2);

    // Logs must never leak raw push token or raw aod_* device token
    const logBlob = logLines.join('\n');
    assert.ok(!logBlob.includes(VALID_PUSH_TOKEN_1));
    assert.ok(!logBlob.includes(VALID_PUSH_TOKEN_2));
    assert.ok(!logBlob.includes(VALID_DEVICE_TOKEN));
  } finally {
    await server.close();
  }
});

test('runStartCommand hot-activates HuaweiPushClient from zero tokens, persists config atomically, flushes deferred delivery, and closes server on stop()', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-sync-hotmount-'));
  const configPath = path.join(tempDir, 'config.local.json');
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    const { saPath } = await createTempServiceAccount(tempDir);
    await saveConfigFile(
      configPath,
      {
        ...createDefaultConfig(),
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: VALID_HOST_ID,
          deviceId: 'dev_sidecar_01',
          deviceName: 'ao-push-sidecar',
          token: 'aod_sidecar_live_token_9999',
        },
        huaweiPush: {
          enabled: true,
          serviceAccountPath: saPath,
          pushTokens: [],
          category: 'MARKETING',
          testMessage: true,
          ttl: 86400,
        },
        webhook: { enabled: false },
        relay: {
          statePath,
          reconcileOnStart: false,
          graceMs: 0,
          sessionDebounceMs: 0,
        },
        tokenSync: {
          enabled: true,
          host: '127.0.0.1',
          port: 0,
        },
      },
      { hardenWindowsAcl: false },
    );

    /** @type {Array<{ tokens: string[], title: string }>} */
    const sentHuaweiPayloads = [];
    const logLines = [];
    const logger = createSafeLogger({ writer: (line) => logLines.push(line) });

    const engine = await runStartCommand({
      configPath,
      statePath,
      registerSignals: false,
      hardenWindowsAcl: false,
      logger,
      fetchImpl: async (url, init) => {
        if (url === 'http://192.168.1.100:3011/api/v1/identity') {
          return new Response(JSON.stringify({ hostId: VALID_HOST_ID, apiVersion: 1 }), { status: 200 });
        }
        if (url === 'http://192.168.1.100:3011/api/v1/notifications?limit=1') {
          if (init.headers?.Authorization === `Bearer ${VALID_DEVICE_TOKEN}`) {
            return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
        }
        if (url.startsWith('https://push-api.cloud.huawei.com/v3/')) {
          const parsed = JSON.parse(String(init.body || '{}'));
          sentHuaweiPayloads.push({
            tokens: parsed.target?.token || [],
            title: parsed.payload?.notification?.title || '',
          });
          return new Response(JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'req-hot-1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Hold SSE streams open until aborted
        const body = new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    assert.ok(engine.tokenSyncServer);
    const syncPort = engine.tokenSyncServer.boundPort;
    assert.ok(Number.isInteger(syncPort) && syncPort > 0 && syncPort !== 3001);
    assert.equal(engine.notifiers.length, 0, 'starts with 0 active channels when pushTokens is empty');

    // Ingest a notification BEFORE any push token arrives -> stays deferred (not lost!)
    engine.ingestNotification({
      id: 'notif-before-sync',
      type: 'ready_to_merge',
      sessionId: 'sess-hot-1',
      title: '热激活前的延迟通知',
      body: '同步首个 Token 后应立刻投递',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sentHuaweiPayloads.length, 0);

    // Client silently registers its Push Token via LAN sync port -> persists & hot-activates HuaweiPushClient!
    const regRes = await fetch(`http://127.0.0.1:${syncPort}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_1 }),
    });
    assert.equal(regRes.status, 200);
    const regBody = await regRes.json();
    assert.equal(regBody.ok, true);
    assert.equal(regBody.registered, true);
    assert.equal(regBody.added, true);
    assert.equal(regBody.totalTokens, 1);

    // Persisted on disk
    const persisted = await loadConfigFile(configPath);
    assert.deepEqual(persisted.huaweiPush.pushTokens, [VALID_PUSH_TOKEN_1]);

    // Hot-mounted in memory and automatically dispatched the deferred notification without restart!
    assert.equal(engine.notifiers.length, 1);
    assert.ok(engine.notifiers[0] instanceof HuaweiPushClient);
    assert.deepEqual(engine.notifiers[0].pushTokens, [VALID_PUSH_TOKEN_1]);

    const deadline = Date.now() + 3000;
    while (sentHuaweiPayloads.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(sentHuaweiPayloads.length, 1);
    assert.deepEqual(sentHuaweiPayloads[0].tokens, [VALID_PUSH_TOKEN_1]);
    assert.equal(sentHuaweiPayloads[0].title, '热激活前的延迟通知');

    // Second device token hot-updates existing HuaweiPushClient via setPushTokens
    const reg2Res = await fetch(`http://127.0.0.1:${syncPort}${TOKEN_SYNC_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_DEVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostId: VALID_HOST_ID, pushToken: VALID_PUSH_TOKEN_2 }),
    });
    assert.equal(reg2Res.status, 200);
    assert.equal((await reg2Res.json()).totalTokens, 2);
    assert.deepEqual(engine.notifiers[0].pushTokens, [VALID_PUSH_TOKEN_1, VALID_PUSH_TOKEN_2]);

    // Graceful engine.stop() also closes the LAN TokenSyncServer
    await engine.stop();
    await assert.rejects(() => fetch(`http://127.0.0.1:${syncPort}${TOKEN_SYNC_HEALTH_PATH}`));

    // Zero raw secret leak in logs
    const logBlob = logLines.join('\n');
    assert.ok(!logBlob.includes(VALID_PUSH_TOKEN_1));
    assert.ok(!logBlob.includes(VALID_PUSH_TOKEN_2));
    assert.ok(!logBlob.includes(VALID_DEVICE_TOKEN));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
