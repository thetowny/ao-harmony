import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_SIDECAR_ROOT,
  PRIVATE_DIR_APP_NAME,
  assertSafeSecretConfigGitGuard,
  assertSafeSecretConfigPath,
  getDefaultPrivateDataDir,
  loadConfigFile,
  parseCliArgs,
  parseWindowsWhoamiUserCsv,
  runPairCommand,
  runStartCommand,
  runTestPushCommand,
  saveConfigFile,
  verifyWindowsPrivateDaclSddl,
  verifyWindowsPrivatePathDacl,
} from '../src/cli.mjs';
import { SecurityError, createSafeLogger } from '../src/security.mjs';

test('parseCliArgs parses pair, test-push, and start flags cleanly', () => {
  const pair = parseCliArgs([
    'pair',
    '--base-url',
    'http://192.168.1.100:3011',
    '--code',
    'ABCD1234',
    '--device-name=my-relay',
  ]);
  assert.equal(pair.command, 'pair');
  assert.equal(pair.flags['base-url'], 'http://192.168.1.100:3011');
  assert.equal(pair.flags.code, 'ABCD1234');
  assert.equal(pair.flags['device-name'], 'my-relay');

  const tp = parseCliArgs(['test-push', '--session', 'ao-harmony-28', '--webhook']);
  assert.equal(tp.command, 'test-push');
  assert.equal(tp.flags.session, 'ao-harmony-28');
  assert.equal(tp.flags.webhook, true);
});

test('P1-07 & P2-14: defaults config to user private directory and blocks writing secrets to template files', async () => {
  // Default config path MUST be outside project repo, inside user private data directory
  assert.ok(DEFAULT_CONFIG_PATH.includes(PRIVATE_DIR_APP_NAME));
  assert.ok(!DEFAULT_CONFIG_PATH.startsWith(DEFAULT_SIDECAR_ROOT));

  const winDir = getDefaultPrivateDataDir({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    homedir: 'C:\\Users\\Alice',
  });
  assert.ok(winDir.endsWith(path.join('AppData', 'Local', PRIVATE_DIR_APP_NAME)));

  const posixDir = getDefaultPrivateDataDir({
    platform: 'linux',
    env: {},
    homedir: '/home/alice',
  });
  assert.ok(posixDir.endsWith(path.join('.config', PRIVATE_DIR_APP_NAME)));

  // Reject writing real secrets into template / example / project metadata files
  const blockedPaths = [
    path.join(DEFAULT_SIDECAR_ROOT, 'config.example.json'),
    path.join(os.tmpdir(), 'my.example.json'),
    path.join(os.tmpdir(), 'relay.sample.json'),
    path.join(os.tmpdir(), 'relay.template.json'),
    path.join(DEFAULT_SIDECAR_ROOT, 'package.json'),
  ];
  for (const badPath of blockedPaths) {
    assert.throws(
      () => assertSafeSecretConfigPath(badPath),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_TEMPLATE_CONFIG_PATH',
    );
    await assert.rejects(
      () => saveConfigFile(badPath, { orchestrator: { token: 'aod_nope' } }),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_TEMPLATE_CONFIG_PATH',
    );
  }
});

test('P0-01, P1-05, P1-06, P1-07, P2-14 & P2-17: runPairCommand pre-checks URL/config/identity before spending one-time code and writes atomically', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-pair-'));
  const configPath = path.join(tempDir, 'config.local.json');

  try {
    // 1. P0-01 & P1-06: blocks :3001 loopback, :3001 domains, AND public plaintext HTTP with ZERO fetch calls
    let blockedFetchCalled = false;
    for (const badUrl of [
      'http://127.0.0.1:3001',
      'http://home-pc.local:3001',
      'https://ao.example.com:3001',
      'http://203.0.113.10:3011',
      'http://ao.example.com',
    ]) {
      await assert.rejects(
        () =>
          runPairCommand({
            baseUrl: badUrl,
            code: 'PAIRCODE1',
            configPath,
            hardenWindowsAcl: false,
            fetchImpl: async () => {
              blockedFetchCalled = true;
              return new Response('{}', { status: 200 });
            },
          }),
        SecurityError,
      );
    }
    assert.equal(blockedFetchCalled, false);

    // 2. P2-14: rejects config.example.json BEFORE any HTTP call
    let templateFetchCalled = false;
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'PAIRCODE2',
          configPath: path.join(DEFAULT_SIDECAR_ROOT, 'config.example.json'),
          fetchImpl: async () => {
            templateFetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_TEMPLATE_CONFIG_PATH',
    );
    assert.equal(templateFetchCalled, false);

    // 3. P2-17: corrupted existing config JSON MUST fail BEFORE calling GET /identity or POST /devices!
    await fs.writeFile(configPath, '{ broken json !!!', 'utf8');
    let corruptFetchCalled = false;
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'DO_NOT_WASTE_THIS_CODE',
          configPath,
          fetchImpl: async () => {
            corruptFetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      /JSON 解析失败/,
    );
    assert.equal(corruptFetchCalled, false, 'corrupted config must abort before spending one-time code');

    // 4. P1-05: rejects identity.apiVersion !== 1 BEFORE POST /devices
    await fs.rm(configPath, { force: true });
    let pairPostCalled = false;
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'CODE_BAD_VER',
          configPath,
          hardenWindowsAcl: false,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/v1/identity')) {
              return new Response(JSON.stringify({ hostId: 'h_v2', apiVersion: 2 }), { status: 200 });
            }
            pairPostCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'UNSUPPORTED_API_VERSION',
    );
    assert.equal(pairPostCalled, false);

    // 5. P1-05: rejects mismatched hostId in POST /devices response without writing config
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'CODE_MISMATCH',
          configPath,
          hardenWindowsAcl: false,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/v1/identity')) {
              return new Response(JSON.stringify({ hostId: 'h_probed', apiVersion: 1 }), {
                status: 200,
              });
            }
            return new Response(
              JSON.stringify({ hostId: 'h_other', deviceId: 'd1', token: 'aod_bad_host' }),
              { status: 200 },
            );
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'HOST_IDENTITY_MISMATCH',
    );
    await assert.rejects(() => fs.stat(configPath));

    // 6. Happy path: merges existing valid config, writes atomically, cleans up temp files, redacts logs
    await fs.writeFile(
      configPath,
      JSON.stringify({ huaweiPush: { category: 'IM', pushTokens: ['tok-keep'] } }),
      'utf8',
    );

    const requests = [];
    const logLines = [];
    const logger = createSafeLogger({ writer: (line) => logLines.push(line) });
    const mockDeviceToken = 'aod_paired_secret_device_token_99887766';

    const result = await runPairCommand({
      baseUrl: 'http://192.168.1.100:3011',
      code: 'ONETIME99',
      configPath,
      hardenWindowsAcl: false,
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith('/api/v1/identity')) {
          return new Response(JSON.stringify({ hostId: 'h_demo_001', apiVersion: 1 }), {
            status: 200,
          });
        }
        if (url.endsWith('/api/v1/remote-host/devices')) {
          return new Response(
            JSON.stringify({
              hostId: 'h_demo_001',
              deviceId: 'dev_sidecar_01',
              token: mockDeviceToken,
              credential: 'pairing-code',
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      },
      logger,
    });

    assert.equal(result.ok, true);
    assert.equal(result.hostId, 'h_demo_001');
    assert.equal(result.deviceId, 'dev_sidecar_01');
    assert.equal(result.deviceName, 'ao-push-sidecar');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].init.headers.Authorization, 'Bearer ONETIME99');
    assert.equal(requests[1].init.headers['X-AO-Expected-Host-ID'], 'h_demo_001');

    // Verify no leftover .tmp-* files in directory (atomic write cleanup)
    const dirEntries = await fs.readdir(tempDir);
    assert.deepEqual(dirEntries, ['config.local.json']);

    const saved = JSON.parse(await fs.readFile(configPath, 'utf8'));
    assert.equal(saved.orchestrator.token, mockDeviceToken);
    assert.equal(saved.orchestrator.hostId, 'h_demo_001');
    assert.equal(saved.huaweiPush.category, 'IM');
    assert.deepEqual(saved.huaweiPush.pushTokens, ['tok-keep']);

    const logBlob = logLines.join('\n');
    assert.ok(!logBlob.includes('ONETIME99'));
    assert.ok(!logBlob.includes(mockDeviceToken));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P2-11: runTestPushCommand returns three-state receipt and surfaces partial_success clearly with redacted logs', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-tp-'));
  const configPath = path.join(tempDir, 'config.local.json');
  const saPath = path.join(tempDir, 'service-account.local.json');

  try {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const fakePushToken1 = 'IQAAAACy0_test_push_cli_token_00112233445566778899_END1';
    const fakePushToken2 = 'IQAAAACy0_test_push_cli_token_00112233445566778899_BAD2';

    await fs.writeFile(
      saPath,
      JSON.stringify({
        project_id: 'proj_cli_01',
        key_id: 'kid_cli_01',
        private_key: privateKey,
        sub_account: 'sub_cli_01',
      }),
      'utf8',
    );

    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: 'h_cli_01',
          token: 'aod_cli_secret_token_555555',
        },
        huaweiPush: {
          enabled: true,
          serviceAccountPath: './service-account.local.json',
          pushTokens: [fakePushToken1, fakePushToken2],
          category: 'MARKETING',
          testMessage: true,
          ttl: 86400,
        },
      }),
      'utf8',
    );

    // Case 1: Full success (80000000)
    const logLines = [];
    const logger = createSafeLogger({ writer: (line) => logLines.push(line) });
    const receipt = await runTestPushCommand({
      configPath,
      sessionId: 'ao-harmony-28',
      logger,
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://push-api.cloud.huawei.com/v3/proj_cli_01/messages:send');
        assert.equal(init.headers['push-type'], '0');
        return new Response(
          JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'cli-req-1' }),
          { status: 200 },
        );
      },
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.status, 'success');
    assert.equal(receipt.results[0].code, '80000000');
    assert.equal(receipt.results[0].clickUri, 'ao://sessions/ao-harmony-28?hostId=h_cli_01');

    // Case 2: Partial success (80100000) -> MUST NOT report ok=true!
    const partialReceipt = await runTestPushCommand({
      configPath,
      sessionId: 'ao-harmony-28',
      logger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: '80100000',
            msg: JSON.stringify({
              success: 1,
              failure: 1,
              illegal_tokens: [fakePushToken2],
            }),
            requestId: 'cli-req-partial',
          }),
          { status: 200 },
        ),
    });

    assert.equal(partialReceipt.ok, false);
    assert.equal(partialReceipt.status, 'partial_success');
    assert.equal(partialReceipt.partialSuccess, true);
    assert.equal(partialReceipt.failedCount, 1);
    assert.equal(partialReceipt.failedMaskedTokens.length, 1);

    const logBlob = logLines.join('\n');
    assert.ok(!logBlob.includes('BEGIN PRIVATE KEY'));
    assert.ok(!logBlob.includes(fakePushToken1));
    assert.ok(!logBlob.includes(fakePushToken2));
    assert.ok(!logBlob.includes('aod_cli_secret_token_555555'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P0-01, P1-05, P1-06, P1-08 & P2-06: runStartCommand enforces guardrails, anonymous identity, origin-only webhook logs, and clean shutdown', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-start-'));
  const configPath = path.join(tempDir, 'config.local.json');

  try {
    // 1. Blocked :3001 domain / mapped IPv6 / public HTTP fail immediately
    for (const badBase of [
      'http://[::ffff:127.0.0.1]:3001',
      'http://home-pc.local:3001',
      'http://203.0.113.10:3011',
    ]) {
      await fs.writeFile(
        configPath,
        JSON.stringify({
          orchestrator: {
            baseUrl: badBase,
            hostId: 'h_start_01',
            token: 'aod_blocked_test_token',
          },
          huaweiPush: { enabled: false },
        }),
        'utf8',
      );
      await assert.rejects(
        () => runStartCommand({ configPath, registerSignals: false }),
        SecurityError,
      );
    }

    // 2. Missing hostId fails closed before sending credentials
    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: '',
          token: 'aod_no_hostid_token',
        },
        huaweiPush: { enabled: false },
      }),
      'utf8',
    );
    await assert.rejects(
      () => runStartCommand({ configPath, registerSignals: false }),
      (err) => err instanceof SecurityError && err.code === 'MISSING_ORCHESTRATOR_HOST_ID',
    );

    // 3. Valid config with generic webhook secret path -> logs ONLY provider + origin, verifies anonymous identity, starts/stops cleanly
    const secretWebhookUrl =
      'https://custom-alert.example.org/tenant/ultra-secret-path-token-999/fire?k=secretval';
    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: 'h_start_01',
          token: 'aod_valid_start_token_1234',
        },
        huaweiPush: { enabled: false },
        webhook: {
          enabled: true,
          provider: 'generic',
          url: secretWebhookUrl,
        },
        relay: { reconcileOnStart: false },
      }),
      'utf8',
    );

    const logLines = [];
    const logger = createSafeLogger({ writer: (line) => logLines.push(line) });
    const engine = await runStartCommand({
      configPath,
      registerSignals: false,
      tokenSync: false,
      logger,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/identity')) {
          assert.equal(init.headers?.Authorization, undefined);
          return new Response(JSON.stringify({ hostId: 'h_start_01', apiVersion: 1 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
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

    assert.equal(engine.stopped, false);
    await engine.stop();
    assert.equal(engine.stopped, true);

    const logBlob = logLines.join('\n');
    assert.ok(logBlob.includes('https://custom-alert.example.org'));
    assert.ok(!logBlob.includes('ultra-secret-path-token-999'));
    assert.ok(!logBlob.includes('secretval'));
    assert.ok(!logBlob.includes('aod_valid_start_token_1234'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-02 & P1-05: runPairCommand strictly requires valid non-empty hostId in both identity and pair responses per OpenAPI', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-hostid-'));
  const configPath = path.join(tempDir, 'config.local.json');

  try {
    // 1. Pair response missing required `hostId` MUST be rejected and NEVER write config!
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'CODE_MISSING_HOSTID',
          configPath,
          hardenWindowsAcl: false,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/v1/identity')) {
              return new Response(JSON.stringify({ hostId: 'h_valid_01', apiVersion: 1 }), {
                status: 200,
              });
            }
            return new Response(
              JSON.stringify({ deviceId: 'dev_1', token: 'aod_token_missing_hostid', credential: 'pairing-code' }),
              { status: 200 },
            );
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
    );
    await assert.rejects(() => fs.stat(configPath), 'config must not be written when pair response omits hostId');

    // 2. Identity returns overlong/illegal hostId -> rejected BEFORE POST /remote-host/devices!
    let pairPostCalled = false;
    await assert.rejects(
      () =>
        runPairCommand({
          baseUrl: 'http://192.168.1.100:3011',
          code: 'CODE_OVERLONG_HOSTID',
          configPath,
          hardenWindowsAcl: false,
          fetchImpl: async (url) => {
            if (url.endsWith('/api/v1/identity')) {
              return new Response(JSON.stringify({ hostId: 'h'.repeat(130), apiVersion: 1 }), {
                status: 200,
              });
            }
            pairPostCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
    );
    assert.equal(pairPostCalled, false, 'invalid hostId on identity must abort before spending one-time code');

    // 3. runStartCommand rejects overlong/malformed hostId in config
    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: 'bad/host/id',
          token: 'aod_bad_hostid_start',
        },
        huaweiPush: { enabled: false },
      }),
      'utf8',
    );
    await assert.rejects(
      () => runStartCommand({ configPath, registerSignals: false }),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-09: runStartCommand with zero Huawei Push tokens does NOT register active channel and retains pending notifications', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-zerotok-'));
  const configPath = path.join(tempDir, 'config.local.json');
  const statePath = path.join(tempDir, 'state.local.json');

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: 'h_zero_tok',
          token: 'aod_zero_tok_123456',
        },
        huaweiPush: {
          enabled: true,
          serviceAccountPath: './does-not-even-need-to-exist.json',
          pushTokens: ['<PASTE_YOUR_PUSH_TOKEN_HERE>'],
        },
        webhook: { enabled: false },
        relay: {
          statePath,
          reconcileOnStart: false,
          graceMs: 0,
          sessionDebounceMs: 0,
        },
      }),
      'utf8',
    );

    const logs = [];
    const logger = createSafeLogger({ writer: (line) => logs.push(line) });
    const engine = await runStartCommand({
      configPath,
      statePath,
      registerSignals: false,
      tokenSync: false,
      logger,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/identity')) {
          return new Response(JSON.stringify({ hostId: 'h_zero_tok', apiVersion: 1 }), { status: 200 });
        }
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

    assert.equal(engine.notifiers.length, 0, 'zero-token Huawei Push must NOT be registered as an active notifier');
    engine.ingestNotification({
      id: 'notif-deferred-zero-tok',
      type: 'ready_to_merge',
      title: 'Deferred item',
      body: 'Must stay in pendingDeliveries',
      sessionId: 'sess-zero',
    });
    await new Promise((r) => setTimeout(r, 40));
    await engine.stop();

    const savedState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(savedState.pendingDeliveries.length, 1);
    assert.equal(savedState.pendingDeliveries[0].stage, 'deferred');
    assert.equal(savedState.recentDedup.length, 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P1-07: Windows pre-write DACL hardening verifies SDDL before writing plaintext, aborts on broad principals preserving old config, and passes real Windows ACL smoke', async () => {
  const fakeSid = 'S-1-5-21-1131880524-654674673-319689310-1000';
  assert.deepEqual(parseWindowsWhoamiUserCsv(`"DESKTOP\\Alice","${fakeSid}"\r\n`), {
    accountName: 'DESKTOP\\Alice',
    sid: fakeSid,
  });

  // 1. SDDL verification unit matrix
  assert.equal(
    verifyWindowsPrivateDaclSddl(`cfg.json\r\nD:P(A;;FA;;;${fakeSid})\r\n`, fakeSid).ok,
    true,
  );
  assert.equal(
    verifyWindowsPrivateDaclSddl(
      `cfg.json\r\nD:PAI(A;;FA;;;${fakeSid})(A;;FA;;;SY)(A;;FA;;;BA)\r\n`,
      fakeSid,
    ).ok,
    true,
  );
  // Rejects unprotected inheritance, inherited ACEs, Users(BU), Everyone(WD), Authenticated Users(AU), and unknown SIDs
  for (const [label, badSddl] of [
    ['missing_P', `cfg.json\r\nD:(A;;FA;;;${fakeSid})\r\n`],
    ['inherited_ID', `cfg.json\r\nD:P(A;ID;FA;;;${fakeSid})\r\n`],
    ['everyone_WD', `cfg.json\r\nD:P(A;;FA;;;${fakeSid})(A;;FR;;;WD)\r\n`],
    ['users_BU', `cfg.json\r\nD:P(A;;FA;;;${fakeSid})(A;;FR;;;BU)\r\n`],
    ['auth_users_AU', `cfg.json\r\nD:P(A;;FA;;;${fakeSid})(A;;FR;;;AU)\r\n`],
    ['other_user_sid', `cfg.json\r\nD:P(A;;FA;;;${fakeSid})(A;;FA;;;S-1-5-21-1-2-3-1001)\r\n`],
    ['missing_current_user', `cfg.json\r\nD:P(A;;FA;;;SY)(A;;FA;;;BA)\r\n`],
    ['denied_current_user', `cfg.json\r\nD:P(D;;FA;;;${fakeSid})(A;;FA;;;${fakeSid})\r\n`],
  ]) {
    const res = verifyWindowsPrivateDaclSddl(badSddl, fakeSid);
    assert.equal(res.ok, false, `Expected SDDL case "${label}" to be rejected`);
  }

  // 2. Pre-write ordering & abort test: temp file MUST still be 0 bytes during ACL read-back,
  //    and broad principal rejection MUST abort BEFORE writing plaintext and keep old config intact!
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p107-mock-'));
  const configPath = path.join(tempDir, 'config.local.json');
  const oldContent = JSON.stringify({ orchestrator: { token: 'aod_old_intact_token' } });
  try {
    await fs.writeFile(configPath, oldContent, 'utf8');

    const observedSizesAtReadback = [];
    await assert.rejects(
      () =>
        saveConfigFile(
          configPath,
          { orchestrator: { token: 'aod_NEW_SECRET_MUST_NEVER_BE_WRITTEN' } },
          {
            platform: 'win32',
            hardenWindowsAcl: true,
            windowsAclRunner: async (cmd, args) => {
              if (cmd === 'whoami') {
                return { stdout: `"DESKTOP\\Alice","${fakeSid}"\r\n` };
              }
              if (cmd === 'icacls' && args[1] === '/save') {
                const target = args[0];
                const stat = await fs.stat(target);
                if (stat.isFile()) {
                  observedSizesAtReadback.push(stat.size);
                  // Simulate broad BUILTIN\Users (BU) remaining in effective DACL -> MUST reject BEFORE write!
                  return { stdout: `tmp.json\r\nD:P(A;;FA;;;${fakeSid})(A;;FR;;;BU)\r\n` };
                }
                return { stdout: `stage\r\nD:P(A;OICI;FA;;;${fakeSid})\r\n` };
              }
              return { stdout: 'Successfully processed 1 files' };
            },
          },
        ),
      (err) => err instanceof SecurityError && err.code === 'WINDOWS_ACL_VERIFICATION_FAILED',
    );

    assert.deepEqual(
      observedSizesAtReadback,
      [0],
      'temp file MUST be 0 bytes (zero plaintext written) when pre-write DACL read-back executes',
    );
    assert.equal(
      await fs.readFile(configPath, 'utf8'),
      oldContent,
      'old config file MUST remain completely untouched when pre-write ACL verification fails',
    );
    const remainingEntries = await fs.readdir(tempDir);
    assert.deepEqual(remainingEntries, ['config.local.json'], 'staging dir and temp files must be cleaned up');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  // 3. REAL Windows NTFS pre-write ACL smoke test (actual `whoami` + `icacls` + `/save` read-back!)
  if (process.platform === 'win32') {
    const realTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-p107-realwin-'));
    const realConfigPath = path.join(realTempDir, 'config.local.json');
    try {
      await saveConfigFile(
        realConfigPath,
        { orchestrator: { baseUrl: 'http://192.168.1.100:3011', hostId: 'h_real_win', token: 'aod_real_acl_test' } },
        { hardenWindowsAcl: true },
      );

      const written = JSON.parse(await fs.readFile(realConfigPath, 'utf8'));
      assert.equal(written.orchestrator.hostId, 'h_real_win');

      // Independently verify the resulting file's real NTFS DACL via icacls /save
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const { stdout: whoamiOut } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'], {
        windowsHide: true,
      });
      const { sid: realSid } = parseWindowsWhoamiUserCsv(whoamiOut);
      const verified = await verifyWindowsPrivatePathDacl(realConfigPath, {
        currentUserSid: realSid,
        sddlTempDir: realTempDir,
      });
      assert.equal(verified.ok, true);
      assert.ok(verified.allowedTrustees.includes(realSid));

      const dirAfter = await fs.readdir(realTempDir);
      assert.deepEqual(dirAfter, ['config.local.json']);
    } finally {
      await fs.rm(realTempDir, { recursive: true, force: true });
    }
  }
});

test('P2-14: hard-rejects tracked, unignored, or unverifiable custom --config paths inside a Git repository before spending pairing code', async () => {
  // 1. Tracked file inside this actual repo (e.g. `README.md` or a tracked JSON) -> blocked!
  const trackedInRepo = path.join(DEFAULT_SIDECAR_ROOT, 'README.md');
  await assert.rejects(
    () => assertSafeSecretConfigGitGuard(trackedInRepo),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_GIT_TRACKED_CONFIG_PATH',
  );

  // 2. Untracked AND unignored custom filename inside this actual repo -> blocked BEFORE HTTP!
  const unignoredInRepo = path.join(DEFAULT_SIDECAR_ROOT, 'my-custom-creds.json');
  let pairHttpCalled = false;
  await assert.rejects(
    () =>
      runPairCommand({
        baseUrl: 'http://192.168.1.100:3011',
        code: 'DO_NOT_SPEND_UNIGNORED',
        configPath: unignoredInRepo,
        hardenWindowsAcl: false,
        fetchImpl: async () => {
          pairHttpCalled = true;
          return new Response('{}', { status: 200 });
        },
      }),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_UNIGNORED_REPO_CONFIG_PATH',
  );
  assert.equal(pairHttpCalled, false);

  // 3. Git binary missing while path is inside a repo -> fail-closed!
  await assert.rejects(
    () =>
      assertSafeSecretConfigGitGuard(path.join(DEFAULT_SIDECAR_ROOT, '.local', 'config.local.json'), {
        gitRunner: async () => {
          throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
        },
      }),
    (err) => err instanceof SecurityError && err.code === 'SECURITY_UNVERIFIED_GIT_CONFIG_PATH',
  );

  // 4. Untracked AND ignored `.local/config.local.json` inside repo -> allowed!
  const ignoredLocalPath = path.join(DEFAULT_SIDECAR_ROOT, '.local', 'config.local.json');
  const verifiedIgnored = await assertSafeSecretConfigGitGuard(ignoredLocalPath);
  assert.equal(verifiedIgnored, path.resolve(ignoredLocalPath));
});

test('M4-D: loadConfigFile & runStartCommand wire filter.notifyOnTurnComplete, filter.events, and redacted --log-file', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao-push-cli-turn-'));
  const cfgA = path.join(tempDir, 'cfg-a.json');
  const cfgB = path.join(tempDir, 'cfg-b.json');
  const cfgC = path.join(tempDir, 'cfg-c.json');
  const cfgLegacy = path.join(tempDir, 'cfg-legacy.json');
  const logPath = path.join(tempDir, 'relay.log');

  try {
    // 1. filter.notifyOnTurnComplete=true keeps existing relay.eventWhitelist and enables turn_completed
    await fs.writeFile(
      cfgA,
      JSON.stringify({
        orchestrator: {
          baseUrl: 'http://192.168.1.100:3011',
          hostId: 'h_cli_turn',
          token: 'aod_cli_turn_secret_99887766',
        },
        huaweiPush: { enabled: false },
        filter: { notifyOnTurnComplete: true },
        relay: {
          eventWhitelist: ['needs_input', 'ready_to_merge'],
          reconcileOnStart: false,
        },
      }),
      'utf8',
    );
    const loadedA = await loadConfigFile(cfgA);
    assert.equal(loadedA.filter.notifyOnTurnComplete, true);
    assert.deepEqual(loadedA.filter.events, ['needs_input', 'ready_to_merge']);

    // 2. filter.events containing 'turn_completed' (notifyOnTurnComplete omitted) enables turn_completed
    await fs.writeFile(
      cfgB,
      JSON.stringify({
        filter: { events: ['needs_input', 'turn_completed'] },
      }),
      'utf8',
    );
    const loadedB = await loadConfigFile(cfgB);
    assert.equal(loadedB.filter.notifyOnTurnComplete, true);
    assert.deepEqual(loadedB.filter.events, ['needs_input', 'turn_completed']);

    // 3. Explicit filter.notifyOnTurnComplete=false suppresses even when 'turn_completed' is in events
    await fs.writeFile(
      cfgC,
      JSON.stringify({
        filter: { notifyOnTurnComplete: false, events: ['needs_input', 'turn_completed'] },
      }),
      'utf8',
    );
    const loadedC = await loadConfigFile(cfgC);
    assert.equal(loadedC.filter.notifyOnTurnComplete, false);

    // 4. Legacy config with only relay.eventWhitelist remains backward compatible (default false)
    await fs.writeFile(
      cfgLegacy,
      JSON.stringify({
        relay: { eventWhitelist: ['needs_input'] },
      }),
      'utf8',
    );
    const loadedLegacy = await loadConfigFile(cfgLegacy);
    assert.equal(loadedLegacy.filter.notifyOnTurnComplete, false);
    assert.deepEqual(loadedLegacy.relay.eventWhitelist, ['needs_input']);

    // 5. parseCliArgs parses --log-file
    const parsedStart = parseCliArgs(['start', '--config', cfgA, '--log-file', logPath]);
    assert.equal(parsedStart.command, 'start');
    assert.equal(parsedStart.flags['log-file'], logPath);

    // 6. runStartCommand wires notifyOnTurnComplete=true and writes strictly redacted logs to --log-file
    const engine = await runStartCommand({
      configPath: cfgA,
      statePath: path.join(tempDir, 'state.local.json'),
      logFile: logPath,
      registerSignals: false,
      tokenSync: false,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/identity')) {
          return new Response(JSON.stringify({ hostId: 'h_cli_turn', apiVersion: 1 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          new ReadableStream({
            start() {},
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
    });
    assert.equal(engine.notifyOnTurnComplete, true);
    assert.equal(engine.eventWhitelist.has('turn_completed'), true);
    await engine.stop();

    const logContent = await fs.readFile(logPath, 'utf8');
    assert.ok(logContent.includes('notifyOnTurnComplete'));
    assert.ok(logContent.includes('turn_completed'));
    assert.ok(!logContent.includes('aod_cli_turn_secret_99887766'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
