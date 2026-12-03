import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WebhookNotifier,
  buildWebhookPayload,
  computeDingTalkSignature,
  computeFeishuSignature,
  detectWebhookProvider,
  evaluateWebhookProviderResponse,
} from '../src/webhookNotifier.mjs';
import { SecurityError, createSafeLogger } from '../src/security.mjs';

test('WebhookNotifier is disabled by default and skips network calls', async () => {
  let fetchCalled = false;
  const notifier = new WebhookNotifier({
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });

  assert.equal(notifier.isActive(), false);
  const res = await notifier.sendNotification({
    type: 'needs_input',
    title: 'Test',
    body: 'Body',
  });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(fetchCalled, false);
});

test('detectWebhookProvider infers feishu, wecom, dingtalk, and generic', () => {
  assert.equal(
    detectWebhookProvider('https://open.feishu.cn/open-apis/bot/v2/hook/abc123'),
    'feishu',
  );
  assert.equal(
    detectWebhookProvider('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc123'),
    'wecom',
  );
  assert.equal(
    detectWebhookProvider('https://oapi.dingtalk.com/robot/send?access_token=abc123'),
    'dingtalk',
  );
  assert.equal(detectWebhookProvider('https://hooks.example.com/notify'), 'generic');
});

test('P1-08: WebhookNotifier logs ONLY provider and origin with zero custom path/query leakage', async () => {
  const calls = [];
  const logs = [];
  const logger = createSafeLogger({ writer: (line) => logs.push(line) });
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ code: 0, errcode: 0 }), { status: 200 });
  };

  // 1. Feishu with optional HMAC signature
  const feishuSecret = 'feishu-signing-secret-xyz';
  const feishuHook = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-999999';
  const feishu = new WebhookNotifier({
    enabled: true,
    url: feishuHook,
    secret: feishuSecret,
    hostId: 'h_test',
    fetchImpl: mockFetch,
    nowFn: () => 1_765_000_000_000,
    logger,
  });
  const feishuRes = await feishu.sendNotification({
    id: 'n-1',
    type: 'needs_input',
    title: '审批请求',
    body: '请确认执行，不应泄露 aod_secret_token_123456',
    sessionId: 'ao-harmony-28',
  });
  assert.equal(feishuRes.ok, true);
  assert.equal(feishuRes.provider, 'feishu');
  assert.equal(feishuRes.origin, 'https://open.feishu.cn');
  assert.equal(feishuRes.target, 'https://open.feishu.cn');

  const feishuBody = JSON.parse(calls[0].init.body);
  assert.equal(feishuBody.msg_type, 'post');
  assert.equal(feishuBody.timestamp, '1765000000');
  assert.equal(feishuBody.sign, computeFeishuSignature(feishuSecret, 1765000000));
  assert.ok(!JSON.stringify(feishuBody).includes('aod_secret_token_123456'));
  assert.ok(JSON.stringify(feishuBody).includes('ao://sessions/ao-harmony-28?hostId=h_test'));

  // 2. DingTalk with query signing
  const dingSecret = 'SECdingtalksecret';
  const dingUrl = 'https://oapi.dingtalk.com/robot/send?access_token=ding-secret-token-8888';
  const ding = new WebhookNotifier({
    enabled: true,
    url: dingUrl,
    secret: dingSecret,
    fetchImpl: mockFetch,
    nowFn: () => 1_765_000_000_500,
    logger,
  });
  const dingRes = await ding.sendNotification({
    id: 'n-2',
    type: 'ready_to_merge',
    title: 'PR 可合并',
    body: 'CI 已绿',
    sessionId: 'ao-harmony-28',
  });
  assert.equal(dingRes.ok, true);
  assert.equal(dingRes.origin, 'https://oapi.dingtalk.com');
  const sentDingUrl = new URL(calls[1].url);
  assert.equal(sentDingUrl.searchParams.get('timestamp'), '1765000000500');
  assert.equal(
    sentDingUrl.searchParams.get('sign'),
    computeDingTalkSignature(dingSecret, 1_765_000_000_500),
  );

  // 3. Generic webhook with custom multi-segment path secret -> ZERO path/query/fragment in logs OR errors!
  const genericSecretUrl =
    'https://alerts.custom-domain.example/v3/private-tenant-abc/secret-path-token-556677/notify?chan=ops#top';
  const genericOk = new WebhookNotifier({
    enabled: true,
    url: genericSecretUrl,
    fetchImpl: async () => new Response('accepted', { status: 202 }),
    logger,
  });
  const genRes = await genericOk.sendNotification({
    id: 'n-gen',
    type: 'needs_input',
    title: 'Generic',
    body: 'test',
  });
  assert.equal(genRes.ok, true);
  assert.equal(genRes.provider, 'generic');
  assert.equal(genRes.origin, 'https://alerts.custom-domain.example');
  assert.equal(genRes.target, 'https://alerts.custom-domain.example');

  // Even if fetch throws an error message containing the full generic URL, logs MUST redact it completely!
  const genericErr = new WebhookNotifier({
    enabled: true,
    url: genericSecretUrl,
    fetchImpl: async () => {
      throw new Error(`ECONNREFUSED connecting to ${genericSecretUrl}`);
    },
    logger,
  });
  const errRes = await genericErr.sendNotification({
    id: 'n-gen-err',
    type: 'needs_input',
    title: 'Generic err',
    body: 'test',
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.retryable, true);
  assert.ok(!errRes.diagnosis.includes('secret-path-token-556677'));

  // 4. WeCom markdown payload
  const wecomPayload = buildWebhookPayload(
    'wecom',
    {
      id: 'n-3',
      type: 'review_changes_requested',
      title: '审查要求修改',
      body: '请修复 P0 问题',
      sessionId: 'ao-harmony-28',
    },
    { hostId: 'h_wecom', openBridgeBaseUrl: 'https://ao.example.com/open' },
  );
  assert.equal(wecomPayload.msgtype, 'markdown');
  assert.ok(wecomPayload.markdown.content.includes('ao://sessions/ao-harmony-28?hostId=h_wecom'));
  assert.ok(wecomPayload.markdown.content.includes('https://ao.example.com/open?to='));

  // Verify NO secret path, hook ID, query token, or signing secret appeared anywhere in logs
  const joinedLogs = logs.join('\n');
  assert.ok(!joinedLogs.includes('secret-hook-999999'));
  assert.ok(!joinedLogs.includes('ding-secret-token-8888'));
  assert.ok(!joinedLogs.includes('secret-path-token-556677'));
  assert.ok(!joinedLogs.includes('private-tenant-abc'));
  assert.ok(!joinedLogs.includes('chan=ops'));
  assert.ok(!joinedLogs.includes(feishuSecret));
  assert.ok(!joinedLogs.includes(dingSecret));

  // Rejects insecure HTTP webhook
  assert.throws(
    () =>
      new WebhookNotifier({
        enabled: true,
        url: 'http://open.feishu.cn/open-apis/bot/v2/hook/plain-http',
      }),
    SecurityError,
  );
});

test('P2-13: known providers require valid JSON and explicit business success code; generic preserves HTTP 2xx', async () => {
  // Known providers MUST fail on HTML, empty body, array JSON, or missing business code even with HTTP 200
  for (const provider of ['feishu', 'wecom', 'dingtalk']) {
    assert.equal(evaluateWebhookProviderResponse(provider, 200, null).ok, false);
    assert.equal(evaluateWebhookProviderResponse(provider, 200, null).code, 'INVALID_PROVIDER_RESPONSE');
    assert.equal(evaluateWebhookProviderResponse(provider, 200, []).ok, false);
    assert.equal(evaluateWebhookProviderResponse(provider, 200, { ok: true }).ok, false);
    assert.equal(
      evaluateWebhookProviderResponse(provider, 200, { ok: true }).code,
      'MISSING_BUSINESS_CODE',
    );
  }

  // Feishu valid vs invalid business codes
  assert.equal(evaluateWebhookProviderResponse('feishu', 200, { code: 0, msg: 'success' }).ok, true);
  assert.equal(
    evaluateWebhookProviderResponse('feishu', 200, { StatusCode: 0, StatusMessage: 'success' }).ok,
    true,
  );
  assert.equal(evaluateWebhookProviderResponse('feishu', 200, { code: '0' }).ok, false);
  assert.equal(evaluateWebhookProviderResponse('feishu', 200, { code: 19021, msg: 'bad sign' }).ok, false);

  // WeCom & DingTalk valid vs invalid errcode
  assert.equal(evaluateWebhookProviderResponse('wecom', 200, { errcode: 0, errmsg: 'ok' }).ok, true);
  assert.equal(evaluateWebhookProviderResponse('wecom', 200, { errcode: 93000 }).ok, false);
  assert.equal(evaluateWebhookProviderResponse('dingtalk', 200, { errcode: 0, errmsg: 'ok' }).ok, true);
  assert.equal(evaluateWebhookProviderResponse('dingtalk', 200, { errcode: 310000 }).ok, false);

  // Generic preserves HTTP 2xx regardless of body format
  assert.equal(evaluateWebhookProviderResponse('generic', 200, null).ok, true);
  assert.equal(evaluateWebhookProviderResponse('generic', 204, null).ok, true);
  assert.equal(evaluateWebhookProviderResponse('generic', 503, null).ok, false);
  assert.equal(evaluateWebhookProviderResponse('generic', 503, null).retryable, true);

  // End-to-end Feishu receiving HTTP 200 HTML page -> protocol failure
  const feishuHtml = new WebhookNotifier({
    enabled: true,
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-html-resp',
    fetchImpl: async () =>
      new Response('<html><body>SSO Login Required</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
  });
  const htmlRes = await feishuHtml.sendNotification({
    id: 'n-html',
    type: 'needs_input',
    title: 'HTML test',
    body: 'test',
  });
  assert.equal(htmlRes.ok, false);
  assert.equal(htmlRes.code, 'INVALID_PROVIDER_RESPONSE');
});

test('N06 & P2-06: DingTalk per-request signed URL never grows global logger secretSet and AbortSignal cancels in-flight webhook immediately', async () => {
  const logs = [];
  const logger = createSafeLogger({ writer: (line) => logs.push(line) });
  let addSecretCalls = 0;
  const origAddSecret = logger.addSecret.bind(logger);
  logger.addSecret = (s) => {
    addSecretCalls += 1;
    origAddSecret(s);
  };

  let nowMs = 1_765_000_000_000;
  const dingSecret = 'SEC_dingtalk_n06_test_secret';
  const dingUrl = 'https://oapi.dingtalk.com/robot/send?access_token=ding-n06-access-token-12345';

  const notifier = new WebhookNotifier({
    enabled: true,
    url: dingUrl,
    secret: dingSecret,
    hostId: 'h_n06',
    nowFn: () => nowMs,
    logger,
    fetchImpl: async (reqUrl) => {
      if (nowMs === 1_765_000_005_000) {
        // Simulate network error echoing full signed URL -> MUST be redacted in request context!
        throw new Error(`ECONNRESET on ${reqUrl}`);
      }
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    },
  });

  const secretCountAfterCtor = logger.getSecretCount();
  const addCallsAfterCtor = addSecretCalls;
  assert.equal(secretCountAfterCtor, 2); // only base url + secret

  // Send 15 distinct DingTalk requests with changing timestamps
  for (let i = 0; i < 15; i += 1) {
    nowMs = 1_765_000_000_000 + i * 1000;
    await notifier.sendNotification({
      id: `n-ding-${i}`,
      type: 'needs_input',
      title: `Ding #${i}`,
      body: 'body',
      sessionId: 'sess-ding',
    });
  }

  // N06: global logger secretSet MUST NOT grow per request!
  assert.equal(logger.getSecretCount(), secretCountAfterCtor);
  assert.equal(addSecretCalls, addCallsAfterCtor);

  // Per-request error redaction still strips signed URL & signature!
  const expectedLeakedSign = computeDingTalkSignature(dingSecret, 1_765_000_005_000);
  const logBlob = logs.join('\n');
  assert.ok(!logBlob.includes('ding-n06-access-token-12345'));
  assert.ok(!logBlob.includes(expectedLeakedSign));
  assert.ok(!logBlob.includes(dingSecret));

  // P2-06: external AbortSignal cancels in-flight webhook promptly without waiting for timeoutMs
  let fetchAborted = false;
  const slowWebhook = new WebhookNotifier({
    enabled: true,
    url: 'https://hooks.example.com/slow-p206',
    timeoutMs: 30_000,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          fetchAborted = true;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      }),
  });

  const stopController = new AbortController();
  const sendPromise = slowWebhook.sendNotification(
    { id: 'n-abort', type: 'needs_input', title: 'Abort', body: 'test' },
    { signal: stopController.signal },
  );
  setTimeout(() => stopController.abort(), 20);
  const t0 = Date.now();
  const abortRes = await sendPromise;
  assert.ok(Date.now() - t0 < 500, 'webhook send must abort promptly when lifecycle signal aborts');
  assert.equal(fetchAborted, true);
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.code, 'ABORTED');
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.retryable, true);
});

test('M4-D: buildWebhookPayload formats turn_completed with Chinese label and session hostId deepLink', () => {
  const hostId = 'h_00000000-0000-0000-0000-000000000001';
  const payload = buildWebhookPayload(
    'generic',
    {
      id: 'turn:ao-harmony-42:seq:132580',
      type: 'turn_completed',
      targetKind: 'session',
      sessionId: 'ao-harmony-42',
      title: '[ao-harmony] ao-harmony-42 回复已完成',
      body: 'Agent 已完成本轮回复，点击查看详情',
    },
    { hostId },
  );
  assert.equal(payload.type, 'turn_completed');
  assert.equal(payload.typeLabel, '回复已完成');
  assert.equal(payload.deepLink, `ao://sessions/ao-harmony-42?hostId=${hostId}`);
  assert.equal(payload.route, `/sessions/ao-harmony-42?hostId=${hostId}`);
});
