import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  DEFAULT_JWT_CACHE_TTL_MS,
  HUAWEI_OAUTH_AUDIENCE,
  HuaweiPushClient,
  PS256_SALT_LENGTH,
  base64UrlDecode,
  base64UrlEncode,
  buildClickAction,
  buildHuaweiPushPayload,
  diagnoseHuaweiPushResponse,
  parseServiceAccount,
  signHuaweiPushJwt,
  verifyHuaweiPushJwt,
} from '../src/huaweiPush.mjs';
import { SecurityError, hashPushToken, maskPushToken } from '../src/security.mjs';

// Generate ephemeral RSA-2048 key pair in memory for all tests (zero checked-in keys)
const { privateKey: ephemeralPrivateKey, publicKey: ephemeralPublicKey } =
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

function createValidServiceAccountJson(overrides = {}) {
  return {
    project_id: '109876543210',
    key_id: 'kid-test-001',
    private_key: ephemeralPrivateKey,
    sub_account: '1000012345',
    ...overrides,
  };
}

/**
 * Helper to sign an arbitrary raw payload JSON with PS256 for verifier robustness tests.
 */
function signRawPs256Token(headerObj, payloadValue) {
  const h = base64UrlEncode(JSON.stringify(headerObj));
  const p = base64UrlEncode(JSON.stringify(payloadValue));
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`, 'utf8'), {
    key: ephemeralPrivateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: PS256_SALT_LENGTH,
  });
  return `${h}.${p}.${base64UrlEncode(sig)}`;
}

test('P2-10: parseServiceAccount validates fields, fixes official aud, and rejects non-official token_uri', () => {
  const parsed = parseServiceAccount(createValidServiceAccountJson());
  assert.equal(parsed.projectId, '109876543210');
  assert.equal(parsed.keyId, 'kid-test-001');
  assert.equal(parsed.subAccount, '1000012345');
  assert.equal(parsed.audience, HUAWEI_OAUTH_AUDIENCE);

  // Explicit official token_uri is allowed
  const parsedOfficial = parseServiceAccount(
    createValidServiceAccountJson({ token_uri: HUAWEI_OAUTH_AUDIENCE }),
  );
  assert.equal(parsedOfficial.audience, HUAWEI_OAUTH_AUDIENCE);

  // Non-official token_uri override MUST be rejected!
  assert.throws(
    () =>
      parseServiceAccount(
        createValidServiceAccountJson({ token_uri: 'https://evil.example/oauth2/v3/token' }),
      ),
    (err) => err instanceof SecurityError && err.code === 'INVALID_HUAWEI_TOKEN_URI',
  );

  for (const field of ['project_id', 'key_id', 'private_key', 'sub_account']) {
    const bad = createValidServiceAccountJson({ [field]: '' });
    assert.throws(() => parseServiceAccount(bad), new RegExp(field));
  }

  assert.throws(
    () => parseServiceAccount(createValidServiceAccountJson({ project_id: '../evil' })),
    /project_id/,
  );

  // Reject invalid PEM without echoing key text
  assert.throws(
    () =>
      parseServiceAccount(
        createValidServiceAccountJson({ private_key: 'NOT_A_VALID_SECRET_KEY_VALUE' }),
      ),
    (err) => !err.message.includes('NOT_A_VALID_SECRET_KEY_VALUE'),
  );

  // Reject non-RSA EC key
  const ec = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  assert.throws(
    () => parseServiceAccount(createValidServiceAccountJson({ private_key: ec.privateKey })),
    /RSA/,
  );
});

test('P2-10: PS256 signing fixes official aud/1h TTL and offline verifier safely handles malformed payloads without throwing', () => {
  const sa = parseServiceAccount(createValidServiceAccountJson());
  const fixedNowMs = 1_765_000_000_000;
  const signed = signHuaweiPushJwt(sa, { nowMs: fixedNowMs });

  assert.deepEqual(signed.header, {
    alg: 'PS256',
    typ: 'JWT',
    kid: 'kid-test-001',
  });
  assert.deepEqual(signed.payload, {
    iss: '1000012345',
    aud: HUAWEI_OAUTH_AUDIENCE,
    iat: 1_765_000_000,
    exp: 1_765_003_600,
  });

  // Production signing rejects audience override and non-3600s TTL
  assert.throws(
    () => signHuaweiPushJwt(sa, { nowMs: fixedNowMs, audience: 'https://evil.example/token' }),
    (err) => err instanceof SecurityError && err.code === 'INVALID_HUAWEI_AUDIENCE',
  );
  assert.throws(
    () => signHuaweiPushJwt(sa, { nowMs: fixedNowMs, ttlSeconds: 7200 }),
    (err) => err instanceof SecurityError && err.code === 'INVALID_JWT_TTL',
  );
  assert.throws(
    () =>
      new HuaweiPushClient({
        serviceAccount: sa,
        jwtTtlSeconds: 600,
      }),
    (err) => err instanceof SecurityError && err.code === 'INVALID_JWT_TTL',
  );

  // Verify valid PS256 token
  const verified = verifyHuaweiPushJwt(signed.token, ephemeralPublicKey, {
    nowMs: fixedNowMs + 60_000,
    expectedAudience: HUAWEI_OAUTH_AUDIENCE,
    expectedIssuer: '1000012345',
    expectedKid: 'kid-test-001',
  });
  assert.equal(verified.valid, true);

  // Cross-verify raw RSA-PSS saltLength=32
  const [h, p, s] = signed.token.split('.');
  const rawOk = crypto.verify(
    'sha256',
    Buffer.from(`${h}.${p}`, 'utf8'),
    {
      key: ephemeralPublicKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: PS256_SALT_LENGTH,
    },
    base64UrlDecode(s),
  );
  assert.equal(rawOk, true);

  // Reject RS256 signed with the same RSA private key
  const rsHeader = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: sa.keyId }));
  const rsPayload = base64UrlEncode(JSON.stringify(signed.payload));
  const rsSig = crypto.sign('sha256', Buffer.from(`${rsHeader}.${rsPayload}`, 'utf8'), {
    key: sa.privateKeyObject,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  const rsCheck = verifyHuaweiPushJwt(
    `${rsHeader}.${rsPayload}.${base64UrlEncode(rsSig)}`,
    ephemeralPublicKey,
    { nowMs: fixedNowMs + 1000 },
  );
  assert.equal(rsCheck.valid, false);
  assert.equal(rsCheck.code, 'UNSUPPORTED_JWT_ALG');

  // Reject alg: none
  const noneHeader = base64UrlEncode(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const noneCheck = verifyHuaweiPushJwt(`${noneHeader}.${rsPayload}.`, ephemeralPublicKey, {
    nowMs: fixedNowMs + 1000,
  });
  assert.equal(noneCheck.valid, false);
  assert.equal(noneCheck.code, 'UNSUPPORTED_JWT_ALG');

  // P2-10: validly signed PS256 JWTs with null, array, primitive, or non-finite numeric claims MUST NOT throw!
  const validHeader = { alg: 'PS256', typ: 'JWT', kid: sa.keyId };
  for (const badPayload of [null, [], 'scalar', 42, true]) {
    const token = signRawPs256Token(validHeader, badPayload);
    const res = verifyHuaweiPushJwt(token, ephemeralPublicKey, { nowMs: fixedNowMs + 1000 });
    assert.equal(res.valid, false);
    assert.equal(res.code, 'MALFORMED_JWT_PAYLOAD');
  }

  for (const badClaims of [
    { iss: 'sub', aud: HUAWEI_OAUTH_AUDIENCE, iat: '100', exp: 200 },
    { iss: 'sub', aud: HUAWEI_OAUTH_AUDIENCE, iat: 1_765_000_000, exp: null },
    { iss: 'sub', aud: HUAWEI_OAUTH_AUDIENCE, iat: 1_765_003_600, exp: 1_765_000_000 },
    { iss: '', aud: HUAWEI_OAUTH_AUDIENCE, iat: 1_765_000_000, exp: 1_765_003_600 },
    { iss: 'sub', aud: '', iat: 1_765_000_000, exp: 1_765_003_600 },
  ]) {
    const token = signRawPs256Token(validHeader, badClaims);
    const res = verifyHuaweiPushJwt(token, ephemeralPublicKey, { nowMs: fixedNowMs + 1000 });
    assert.equal(res.valid, false);
    assert.equal(res.code, 'INVALID_JWT_CLAIMS');
  }
});

test('caches PS256 JWT for 50 minutes and refreshes upon expiry', () => {
  let currentMs = 1_765_000_000_000;
  const client = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: ['IQAAAACy0_demo_token_0123456789_abcdef'],
    nowFn: () => currentMs,
  });

  const first = client.getAuthJwt();
  assert.equal(first.cached, false);

  currentMs += DEFAULT_JWT_CACHE_TTL_MS - 1000;
  const second = client.getAuthJwt();
  assert.equal(second.cached, true);
  assert.equal(second.token, first.token);

  currentMs += 1000;
  const third = client.getAuthJwt();
  assert.equal(third.cached, false);
  assert.notEqual(third.token, first.token);

  const verifiedThird = verifyHuaweiPushJwt(third.token, ephemeralPublicKey, {
    nowMs: currentMs + 1000,
  });
  assert.equal(verifiedThird.valid, true);
});

test('P1-02 & P2-12: clickAction attaches ?hostId to URI/route and honors target.kind=pr with prUrl + sessionId', () => {
  // 1. Session notification includes ?hostId= directly in clickAction.uri AND data.hostId
  const sessionClick = buildClickAction(
    {
      id: 'notif-42',
      type: 'needs_input',
      targetKind: 'session',
      sessionId: 'ao-harmony-28',
    },
    'h_demo_001',
  );
  assert.deepEqual(sessionClick, {
    actionType: 1,
    uri: 'ao://sessions/ao-harmony-28?hostId=h_demo_001',
    data: {
      route: '/sessions/ao-harmony-28?hostId=h_demo_001',
      sessionId: 'ao-harmony-28',
      notificationId: 'notif-42',
      type: 'needs_input',
      hostId: 'h_demo_001',
    },
  });

  // 2. PR notification with BOTH sessionId and prUrl + target.kind='pr' builds PR route (NOT session route!)
  const prClick = buildClickAction(
    {
      id: 'notif-pr-77',
      type: 'ready_to_merge',
      target: {
        kind: 'pr',
        sessionId: 'ao-harmony-28',
        prUrl: 'https://github.com/acme/ao-harmony/pull/77',
      },
      sessionId: 'ao-harmony-28',
      prUrl: 'https://github.com/acme/ao-harmony/pull/77',
    },
    'h_host_a',
  );
  assert.equal(
    prClick.uri,
    'ao://prs/77?hostId=h_host_a&sessionId=ao-harmony-28&prUrl=https%3A%2F%2Fgithub.com%2Facme%2Fao-harmony%2Fpull%2F77',
  );
  assert.equal(
    prClick.data.route,
    '/prs/77?hostId=h_host_a&sessionId=ao-harmony-28&prUrl=https%3A%2F%2Fgithub.com%2Facme%2Fao-harmony%2Fpull%2F77',
  );
  assert.equal(prClick.data.hostId, 'h_host_a');
  assert.equal(prClick.data.sessionId, 'ao-harmony-28');

  // 3. Invalid prUrl on PR target falls back safely to session route
  const badPrFallback = buildClickAction(
    {
      id: 'notif-pr-bad',
      type: 'ready_to_merge',
      targetKind: 'pr',
      sessionId: 'ao-harmony-28',
      prUrl: 'javascript:alert(1)',
    },
    'h_host_a',
  );
  assert.equal(badPrFallback.uri, 'ao://sessions/ao-harmony-28?hostId=h_host_a');

  // 4. Approval fallback also carries ?hostId=
  const approvalFallback = buildClickAction({ id: 'notif-99', type: 'needs_input' }, 'h_demo_001');
  assert.equal(approvalFallback.uri, 'ao://approvals?hostId=h_demo_001');
  assert.equal(approvalFallback.data.route, '/approvals?hostId=h_demo_001');

  // 5. Payload builder propagates hostId into clickAction
  const body = buildHuaweiPushPayload(
    {
      id: 'notif-42',
      type: 'needs_input',
      title: '[ao-harmony] 等待工具审批',
      body: 'Worker 请求执行命令',
      sessionId: 'ao-harmony-28',
    },
    {
      tokens: ['token-a-0123456789abcdef', 'token-a-0123456789abcdef'],
      category: 'IM',
      testMessage: false,
      ttl: 3600,
      hostId: 'h_demo_001',
    },
  );
  assert.equal(body.payload.notification.category, 'IM');
  assert.deepEqual(body.target.token, ['token-a-0123456789abcdef']);
  assert.deepEqual(body.pushOptions, { testMessage: false, ttl: 3600 });
  assert.equal(
    body.payload.notification.clickAction.uri,
    'ao://sessions/ao-harmony-28?hostId=h_demo_001',
  );
});

test('P2-09: HuaweiPushClient handles v3 80200005 JWT expiry retry-once and official 80300010/80300029/80300030 codes', async () => {
  const capturedCalls = [];
  let currentMs = 1_765_000_000_000;
  const fakePushToken = 'IQAAAACy0_test_push_token_1234567890_abcdefghijklmnopqrstuvwxyz';

  let responseQueue = [];
  const mockFetch = async (url, init) => {
    capturedCalls.push({ url, init });
    const next = responseQueue.shift() || {
      status: 200,
      body: { code: '80000000', msg: 'Success', requestId: 'req-default' },
    };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const client = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: [fakePushToken],
    category: 'MARKETING',
    testMessage: true,
    ttl: 86400,
    hostId: 'h_demo_001',
    fetchImpl: mockFetch,
    nowFn: () => currentMs,
  });

  // 1. Success (80000000)
  responseQueue.push({
    status: 200,
    body: { code: '80000000', msg: 'Success', requestId: 'req-001' },
  });
  const okRes = await client.sendNotification({
    id: 'notif-1',
    type: 'needs_input',
    title: '[ao-harmony] 等待审批',
    body: '请确认工具执行',
    sessionId: 'ao-harmony-28',
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.deliveryState, 'success');
  assert.equal(okRes.code, '80000000');
  assert.equal(capturedCalls[0].url, 'https://push-api.cloud.huawei.com/v3/109876543210/messages:send');
  assert.equal(capturedCalls[0].init.headers['push-type'], '0');
  assert.equal(
    JSON.parse(capturedCalls[0].init.body).payload.notification.clickAction.uri,
    'ao://sessions/ao-harmony-28?hostId=h_demo_001',
  );

  // 2. Official v3 JWT expired (80200005) -> clears cache and automatically re-signs + retries ONCE!
  const beforeRetryCalls = capturedCalls.length;
  currentMs += 2000;
  responseQueue.push(
    { status: 200, body: { code: '80200005', msg: 'JWT expired', requestId: 'req-exp-1' } },
    { status: 200, body: { code: '80000000', msg: 'Success', requestId: 'req-exp-2' } },
  );
  const retriedOk = await client.sendNotification({
    id: 'notif-jwt-retry',
    type: 'needs_input',
    title: 'Retry test',
    body: 'body',
  });
  assert.equal(retriedOk.ok, true);
  assert.equal(retriedOk.retriedAfterJwtExpiry, true);
  assert.equal(capturedCalls.length - beforeRetryCalls, 2);
  assert.notEqual(
    capturedCalls[beforeRetryCalls].init.headers.Authorization,
    capturedCalls[beforeRetryCalls + 1].init.headers.Authorization,
  );

  // 3. Persistent 80200005 retries AT MOST ONCE (2 calls), fails cleanly, and clears JWT cache
  const beforePersistExp = capturedCalls.length;
  responseQueue.push(
    { status: 200, body: { code: '80200005', msg: 'JWT expired', requestId: 'req-exp-a' } },
    { status: 200, body: { code: '80200005', msg: 'JWT expired again', requestId: 'req-exp-b' } },
  );
  const persistExp = await client.sendNotification({
    id: 'notif-jwt-fail',
    type: 'needs_input',
    title: 'Expired check',
    body: 'body',
  });
  assert.equal(persistExp.ok, false);
  assert.equal(persistExp.code, '80200005');
  assert.equal(persistExp.status, 'jwt_expired');
  assert.equal(capturedCalls.length - beforePersistExp, 2);
  assert.equal(client.getAuthJwt().cached, false);

  // 4. Official v3 code mapping checks: 80300010, 80300029, 80300030, 80200003 compat
  const c80300010 = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: { code: '80300010', msg: 'Tokens exceed max' },
  });
  assert.equal(c80300010.status, 'token_count_exceeded');
  assert.equal(c80300010.quotaExceeded, false);

  const c80300029 = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: { code: '80300029', msg: 'Test message requests too frequent' },
  });
  assert.equal(c80300029.status, 'test_rate_limited');
  assert.equal(c80300029.quotaExceeded, false);
  assert.equal(c80300029.rateLimited, true);
  assert.equal(c80300029.retryable, true);

  const c80300030 = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: { code: '80300030', msg: 'Test message token count exceeded' },
  });
  assert.equal(c80300030.status, 'test_token_count_exceeded');
  assert.equal(c80300030.quotaExceeded, false);

  const c80200003 = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: { code: '80200003', msg: 'Legacy expired' },
  });
  assert.equal(c80200003.status, 'jwt_expired');
  assert.equal(c80200003.retryable, true);

  // 5. Rejects non-official / HTTP endpointOrigin at construction
  assert.throws(
    () =>
      new HuaweiPushClient({
        serviceAccount: createValidServiceAccountJson(),
        endpointOrigin: 'http://push-api.cloud.huawei.com',
        fetchImpl: mockFetch,
      }),
    SecurityError,
  );
});

test('P2-11: single-batch and multi-batch pushes preserve success / partial_success / failed three-state semantics', async () => {
  const tokens = Array.from(
    { length: 12 },
    (_, idx) => `IQAAAACy0_token_${String(idx).padStart(2, '0')}_abcdefgh12${String(idx).padStart(2, '0')}`,
  );

  // Case A: Multi-batch where batch 1 returns 80000000 and batch 2 returns 80100000 -> MUST be partial_success (NOT 80000000!)
  let callIndex = 0;
  const badToken = tokens[11];
  const clientPartial = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    fetchImpl: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'b1' }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          code: '80100000',
          msg: JSON.stringify({ success: 1, failure: 1, illegal_tokens: [badToken] }),
          requestId: 'b2',
        }),
        { status: 200 },
      );
    },
  });

  const partialRes = await clientPartial.sendNotification({
    id: 'notif-partial',
    type: 'needs_input',
    title: 'Partial test',
    body: '12 tokens',
    sessionId: 'sess-partial',
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.delivered, true);
  assert.equal(partialRes.deliveryState, 'partial_success');
  assert.equal(partialRes.status, 'partial_success');
  assert.equal(partialRes.code, '80100000');
  assert.equal(partialRes.succeededCount, 11);
  assert.equal(partialRes.failedCount, 1);
  assert.equal(partialRes.retryable, false);
  assert.equal(partialRes.failedMaskedTokens.length, 1);
  assert.ok(!JSON.stringify(partialRes).includes(badToken), 'raw illegal token must never leak');

  // Case B: Multi-batch where batch 1 returns 80000000 and batch 2 returns 80300007 -> partial_success
  let mixIdx = 0;
  const clientMixed = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    fetchImpl: async () => {
      mixIdx += 1;
      if (mixIdx === 1) {
        return new Response(JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'm1' }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ code: '80300007', msg: 'All invalid', requestId: 'm2' }),
        { status: 200 },
      );
    },
  });
  const mixedRes = await clientMixed.sendNotification({
    id: 'notif-mixed',
    type: 'needs_input',
    title: 'Mixed test',
    body: '12 tokens',
  });
  assert.equal(mixedRes.ok, false);
  assert.equal(mixedRes.delivered, true);
  assert.equal(mixedRes.deliveryState, 'partial_success');
  assert.equal(mixedRes.code, '80100000');
  assert.equal(mixedRes.succeededCount, 10);
  assert.equal(mixedRes.failedCount, 2);
  assert.equal(mixedRes.failedMaskedTokens.length, 2);

  // Case C: Multi-batch where ALL batches fail -> failed
  const clientFailed = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: '80300007', msg: 'All invalid', requestId: 'f' }), {
        status: 200,
      }),
  });
  const failedRes = await clientFailed.sendNotification({
    id: 'notif-all-fail',
    type: 'needs_input',
    title: 'All fail',
    body: '12 tokens',
  });
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.delivered, false);
  assert.equal(failedRes.deliveryState, 'failed');
  assert.equal(failedRes.failedCount, 12);
  assert.equal(failedRes.succeededCount, 0);

  // Case D: Multi-batch where ALL batches succeed -> success (80000000)
  const tokenBatchSizes = [];
  const clientAllOk = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    fetchImpl: async (_url, init) => {
      tokenBatchSizes.push(JSON.parse(init.body).target.token.length);
      return new Response(JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'ok' }), {
        status: 200,
      });
    },
  });
  const okRes = await clientAllOk.sendNotification({
    id: 'notif-all-ok',
    type: 'needs_input',
    title: 'All ok',
    body: '12 tokens',
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.deliveryState, 'success');
  assert.equal(okRes.code, '80000000');
  assert.equal(okRes.succeededCount, 12);
  assert.equal(okRes.failedCount, 0);
  assert.deepEqual(tokenBatchSizes, [10, 2]);
});

test('P1-02: buildClickAction, buildHuaweiPushPayload, and HuaweiPushClient reject invalid or overlong hostId instead of silently clearing', async () => {
  const badHostIds = ['x'.repeat(129), '   ', 'bad/host', 'bad\\host', 'bad host', 'h%2fevil', 'h\nnewline'];
  for (const badHostId of badHostIds) {
    assert.throws(
      () =>
        buildClickAction(
          { id: 'n-1', type: 'needs_input', sessionId: 'sess-1' },
          badHostId,
        ),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
      `buildClickAction must reject invalid hostId: ${JSON.stringify(badHostId)}`,
    );
    assert.throws(
      () =>
        new HuaweiPushClient({
          serviceAccount: createValidServiceAccountJson(),
          pushTokens: ['IQAAAACy0_demo_token_0123456789_abcdef'],
          hostId: badHostId,
        }),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
    );
  }

  // Embedded empty or conflicting hostId in explicit uri/route must also fail closed
  assert.throws(
    () =>
      buildClickAction(
        { id: 'n-2', type: 'needs_input', uri: 'ao://sessions/s1?hostId=' },
        'h_valid',
      ),
    (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
  );
  assert.throws(
    () =>
      buildClickAction(
        { id: 'n-3', type: 'needs_input', uri: 'ao://sessions/s1?hostId=h_other' },
        'h_expected',
      ),
    (err) => err instanceof SecurityError && err.code === 'HOST_ID_CONFLICT',
  );

  // Zero-token HuaweiPushClient must report isActive() === false (P1-09)
  const zeroTokenClient = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: [],
    hostId: 'h_valid',
  });
  assert.equal(zeroTokenClient.isActive(), false);
});

test('N07: Huawei 80100000 parses BOTH official reason-grouped illegalTokens object and flat illegal_tokens array with masked output only', () => {
  const tokInvalid = 'IQAAAACy0_grouped_invalid_token_00112233445566778899_INV1';
  const tokExpired = 'IQAAAACy0_grouped_expired_token_00112233445566778899_EXP2';
  const tokFlat = 'IQAAAACy0_flat_illegal_token_00112233445566778899_FLT3';

  // Case 1: Official v3 grouped `illegalTokens` object
  const groupedDiag = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: {
      code: '80100000',
      msg: JSON.stringify({
        success: 2,
        failure: 2,
        illegalTokens: {
          invalid: [tokInvalid],
          expired: [tokExpired],
        },
      }),
      requestId: 'req-n07-grouped',
    },
    tokenCount: 4,
  });
  assert.equal(groupedDiag.ok, false);
  assert.equal(groupedDiag.deliveryState, 'partial_success');
  assert.equal(groupedDiag.succeededCount, 2);
  assert.equal(groupedDiag.failedCount, 2);
  assert.deepEqual(groupedDiag.failedMaskedTokens, [
    maskPushToken(tokInvalid),
    maskPushToken(tokExpired),
  ]);
  assert.deepEqual(groupedDiag.failedMaskedTokensByReason, {
    invalid: [maskPushToken(tokInvalid)],
    expired: [maskPushToken(tokExpired)],
  });
  const serializedGrouped = JSON.stringify(groupedDiag);
  assert.ok(!serializedGrouped.includes(tokInvalid), 'raw invalid token must never leak');
  assert.ok(!serializedGrouped.includes(tokExpired), 'raw expired token must never leak');

  // Case 2: Both flat `illegal_tokens` and grouped `illegalTokens` combined without duplicates
  const bothDiag = diagnoseHuaweiPushResponse({
    httpStatus: 200,
    payload: {
      code: '80100000',
      msg: JSON.stringify({
        success: 1,
        failure: 2,
        illegal_tokens: [tokFlat],
        illegalTokens: {
          invalid: [tokInvalid, tokFlat],
        },
      }),
    },
    tokenCount: 3,
  });
  assert.equal(bothDiag.failedMaskedTokens.length, 2);
  assert.ok(bothDiag.failedMaskedTokens.includes(maskPushToken(tokFlat)));
  assert.ok(bothDiag.failedMaskedTokens.includes(maskPushToken(tokInvalid)));
  assert.ok(!JSON.stringify(bothDiag).includes(tokFlat));
});

test('N03 & P2-06: multi-batch mixed success + retryable failure returns targeted retryableTokenHashes and AbortSignal stops subsequent batches', async () => {
  const tokens = Array.from(
    { length: 12 },
    (_, idx) => `IQAAAACy0_n03_token_${String(idx).padStart(2, '0')}_abcdefgh12${String(idx).padStart(2, '0')}`,
  );

  // 1. N03: Batch 1 (10 tokens) returns 80000000, Batch 2 (2 tokens) returns HTTP 503 -> MUST NOT be delivered=true, retryable=false!
  const sentBatches = [];
  let callNum = 0;
  const client = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    hostId: 'h_n03',
    fetchImpl: async (_url, init) => {
      callNum += 1;
      const body = JSON.parse(init.body);
      sentBatches.push(body.target.token);
      if (callNum === 1) {
        return new Response(JSON.stringify({ code: '80000000', msg: 'Success', requestId: 'b1' }), {
          status: 200,
        });
      }
      if (callNum === 2) {
        return new Response(JSON.stringify({ code: '81000001', msg: 'Server busy' }), {
          status: 503,
        });
      }
      return new Response(JSON.stringify({ code: '80000000', msg: 'Retry ok', requestId: 'b2-retry' }), {
        status: 200,
      });
    },
  });

  const firstRes = await client.sendNotification({
    id: 'n-mixed-retry',
    type: 'needs_input',
    title: 'Mixed Retry',
    body: '12 tokens',
    sessionId: 'sess-n03',
  });
  assert.equal(firstRes.ok, false);
  assert.equal(firstRes.delivered, false, 'mixed retryable batch must NOT mark channel delivered=true');
  assert.equal(firstRes.partialDelivered, true);
  assert.equal(firstRes.deliveryState, 'partial_retryable');
  assert.equal(firstRes.retryable, true);
  assert.equal(firstRes.retryableCount, 2);
  assert.deepEqual(firstRes.retryableTokenHashes, [hashPushToken(tokens[10]), hashPushToken(tokens[11])]);
  assert.ok(!JSON.stringify(firstRes).includes(tokens[10]), 'raw retryable token must not leak in result');

  // Targeted retry using `targetTokenHashes` sends ONLY tokens[10..11], NEVER re-sending Batch 1!
  const retryRes = await client.sendNotification(
    {
      id: 'n-mixed-retry',
      type: 'needs_input',
      title: 'Mixed Retry',
      body: '12 tokens',
      sessionId: 'sess-n03',
    },
    { targetTokenHashes: firstRes.retryableTokenHashes },
  );
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.delivered, true);
  assert.equal(sentBatches.length, 3);
  assert.deepEqual(sentBatches[2], [tokens[10], tokens[11]]);

  // 2. P2-06: AbortSignal aborts after Batch 1 -> Batch 2 MUST NOT dial fetchImpl!
  const stopController = new AbortController();
  let abortFetchCount = 0;
  const abortClient = new HuaweiPushClient({
    serviceAccount: createValidServiceAccountJson(),
    pushTokens: tokens,
    testMessage: true,
    hostId: 'h_p206',
    fetchImpl: async () => {
      abortFetchCount += 1;
      stopController.abort();
      return new Response(JSON.stringify({ code: '80000000', msg: 'Batch 1 ok' }), { status: 200 });
    },
  });
  const abortRes = await abortClient.sendNotification(
    { id: 'n-stop-batch', type: 'needs_input', title: 'Stop', body: 'test', sessionId: 'sess-stop' },
    { signal: stopController.signal },
  );
  assert.equal(abortFetchCount, 1, 'second batch must NOT fire after lifecycle signal aborted');
  assert.equal(abortRes.delivered, false);
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.retryable, true);
  assert.deepEqual(abortRes.retryableTokenHashes, [hashPushToken(tokens[10]), hashPushToken(tokens[11])]);
});
