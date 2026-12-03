import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REDACTED_WEBHOOK_URL_PLACEHOLDER,
  SecurityError,
  assertHuaweiPushUrl,
  assertSafeOrchestratorUrl,
  assertSafeOrchestratorUrlResolved,
  assertSafeWebhookUrl,
  assertValidHostId,
  createSafeLogger,
  isIpLiteral,
  isLoopbackOrAnyHost,
  isTrustedPlaintextHostname,
  isValidHostId,
  maskPushToken,
  redactObject,
  redactText,
  redactUrl,
} from '../src/security.mjs';

test('P0-01: blocks all loopback, wildcard, mapped IPv6, AND ALL non-IP domain :3001 Orchestrator URLs fail-closed', async () => {
  const blockedUrls = [
    'http://127.0.0.1:3001',
    'https://127.0.0.1:3001/api/v1/identity',
    'http://127.0.0.2:3001',
    'http://127.255.255.254:3001',
    'http://127.1:3001',
    'http://2130706433:3001',
    'http://0x7f000001:3001',
    'http://0177.0.0.1:3001',
    'http://localhost:3001',
    'https://LOCALHOST.:3001',
    'http://sub.localhost:3001',
    'http://deep.sub.localhost:3001',
    'http://[::1]:3001',
    'http://[0:0:0:0:0:0:0:1]:3001',
    'http://0.0.0.0:3001',
    'http://[::]:3001',
    'http://[0:0:0:0:0:0:0:0]:3001',
    'http://[::ffff:127.0.0.1]:3001',
    'http://[::ffff:127.12.34.56]:3001',
    'http://[::ffff:7f00:1]:3001',
    'http://[0:0:0:0:0:ffff:7f00:1]:3001',
    'http://[::127.0.0.1]:3001',
    'http://[::127.9.8.7]:3001',
    'http://[::7f00:1]:3001',
    'http://[::ffff:0.0.0.0]:3001',
    'http://[::0.0.0.0]:3001',
    // P0-01: ALL non-IP domain names on port 3001 MUST be blocked unconditionally (no DNS TOCTOU!)
    'http://home-pc.local:3001',
    'https://home-pc.local:3001',
    'https://ao.example.com:3001',
    'http://rebind.evil.test:3001/api/v1/events',
    'https://myhost.ts.net:3001',
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => assertSafeOrchestratorUrl(url),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
      `Expected blocked :3001 URL to throw SECURITY_BLOCKED_PRIMARY_LISTENER: ${url}`,
    );

    // Compatibility async wrapper MUST ALSO reject fail-closed without ever calling dnsLookup!
    let dnsCalled = false;
    await assert.rejects(
      () =>
        assertSafeOrchestratorUrlResolved(url, {
          dnsLookup: async () => {
            dnsCalled = true;
            return [{ address: '192.168.2.50' }];
          },
        }),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
    );
    assert.equal(dnsCalled, false, `Must never call dnsLookup for :3001 target: ${url}`);
  }
});

test('recognizes loopback and wildcard hostnames directly', () => {
  assert.equal(isLoopbackOrAnyHost('127.0.0.1'), true);
  assert.equal(isLoopbackOrAnyHost('127.42.0.1'), true);
  assert.equal(isLoopbackOrAnyHost('localhost'), true);
  assert.equal(isLoopbackOrAnyHost('api.localhost.'), true);
  assert.equal(isLoopbackOrAnyHost('::1'), true);
  assert.equal(isLoopbackOrAnyHost('[::1]'), true);
  assert.equal(isLoopbackOrAnyHost('0.0.0.0'), true);
  assert.equal(isLoopbackOrAnyHost('::'), true);
  assert.equal(isLoopbackOrAnyHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackOrAnyHost('::127.0.0.1'), true);
  assert.equal(isLoopbackOrAnyHost('::ffff:0:127.0.0.1'), true);
  assert.equal(isLoopbackOrAnyHost('192.168.1.100'), false);
  assert.equal(isLoopbackOrAnyHost('h-demo.useao.dev'), false);
});

test('P1-06: requires HTTPS for public IPs and non-localhost domains; allows trusted LAN/Tailscale/link-local/non-3001 loopback HTTP', () => {
  const allowedUrls = [
    // RFC1918 private LAN
    'http://192.168.1.100:3011/',
    'http://10.0.0.5:3011',
    'http://172.16.10.20:3011',
    'http://172.31.255.1:3011',
    // Tailscale / CGNAT 100.64.0.0/10
    'http://100.64.0.1:3011',
    'http://100.127.255.254:3011',
    // Link-local & IPv6 ULA
    'http://169.254.10.20:3011',
    'http://[fe80::1]:3011',
    'http://[fd7a:115c:a1e0::1]:3011',
    // Non-3001 loopback
    'http://127.0.0.1:3011',
    'http://localhost:3011',
    'http://[::1]:3011',
    // Public HTTPS
    'https://h-demo.useao.dev',
    'https://ao.example.com:8443/prefix/',
    'https://203.0.113.10:8443',
  ];

  for (const url of allowedUrls) {
    const info = assertSafeOrchestratorUrl(url);
    assert.ok(info.baseUrl.startsWith('http'));
  }

  const blockedPublicHttp = [
    'http://8.8.8.8:3011',
    'http://203.0.113.10:3011',
    'http://100.63.255.254:3011',
    'http://100.128.0.1:3011',
    'http://172.15.0.1:3011',
    'http://172.32.0.1:3011',
    'http://[2001:db8::1]:3011',
    'http://0.0.0.0:3011',
    'http://[::]:3011',
    'http://ao.example.com',
    'http://ao.example.com:3011',
    'http://h-demo.useao.dev',
    'http://home-pc.local:3011',
    'http://myhost.ts.net:3011',
  ];

  for (const url of blockedPublicHttp) {
    assert.throws(
      () => assertSafeOrchestratorUrl(url),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
      `Expected plaintext public HTTP URL to be blocked: ${url}`,
    );
  }

  assert.equal(isTrustedPlaintextHostname('192.168.1.1'), true);
  assert.equal(isTrustedPlaintextHostname('100.100.100.100'), true);
  assert.equal(isTrustedPlaintextHostname('8.8.8.8'), false);
  assert.equal(isTrustedPlaintextHostname('ao.example.com'), false);
});

test('assertHuaweiPushUrl strictly permits official HTTPS push-api.cloud.huawei.com only', () => {
  const valid = assertHuaweiPushUrl(
    'https://push-api.cloud.huawei.com/v3/proj_12345/messages:send',
    { requireV3MessagesSend: true },
  );
  assert.equal(valid.origin, 'https://push-api.cloud.huawei.com');

  const rejected = [
    'http://push-api.cloud.huawei.com/v3/proj_12345/messages:send',
    'https://push-api.cloud.huawei.com:8443/v3/proj_12345/messages:send',
    'https://push-api.cloud.huawei.com.evil.com/v3/proj_12345/messages:send',
    'https://evil.example/v3/proj_12345/messages:send',
    'https://user:pass@push-api.cloud.huawei.com/v3/proj_12345/messages:send',
    'https://push-api.cloud.huawei.com/v3/../admin/messages:send',
    'https://push-api.cloud.huawei.com/v3/proj%2e%2e/messages:send',
    'https://127.0.0.1:3001/v3/proj/messages:send',
  ];

  for (const badUrl of rejected) {
    assert.throws(
      () => assertHuaweiPushUrl(badUrl, { requireV3MessagesSend: true }),
      (err) => err instanceof SecurityError,
      `Expected Huawei Push URL to be rejected: ${badUrl}`,
    );
  }
});

test('P1-08: assertSafeWebhookUrl returns origin only and blocks HTTP, loopback, and :3001 targets', () => {
  const ok = assertSafeWebhookUrl(
    'https://notify.example.com/custom/path-secret-token-123/extra?foo=bar#frag',
  );
  assert.equal(ok.hostname, 'notify.example.com');
  assert.equal(ok.origin, 'https://notify.example.com');
  assert.equal(ok.redactedUrl, 'https://notify.example.com');
  assert.ok(!ok.redactedUrl.includes('path-secret-token-123'));
  assert.ok(!ok.redactedUrl.includes('foo=bar'));
  assert.ok(!ok.redactedUrl.includes('#frag'));

  for (const bad of [
    'http://open.feishu.cn/open-apis/bot/v2/hook/abc',
    'https://127.0.0.1:3001/hook/abc',
    'https://notify.example.com:3001/custom/abc',
    'https://localhost/hook/abc',
    'https://[::1]/hook/abc',
    'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/abc',
  ]) {
    assert.throws(() => assertSafeWebhookUrl(bad), SecurityError);
  }
});

test('P1-08: strictly redacts aod_* tokens, private keys, JWTs, push tokens, and replaces registered secret URLs completely', () => {
  const fakeAodToken = 'aod_super_secret_device_token_9876543210';
  const fakePrivateKey = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestSECRETkey',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const fakeJwt =
    'eyJhbGciOiJQUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImtpZDEifQ.eyJpc3MiOiJzdWIxIiwiYXVkIjoiaHR0cHM6Ly9vYXV0aCJ9.signatureBytesHere1234567890';
  const fakePushToken =
    'IQAAAACy0abcDEF1234567890ghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_FINAL99';
  const fakeFeishuUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-secret-99887766';
  const fakeWecomUrl = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-secret-key-112233';
  const fakeDingUrl =
    'https://oapi.dingtalk.com/robot/send?access_token=ding-secret-token-445566&sign=signedValue7788';
  // Generic webhook with custom multi-segment path secret that does NOT match `/hook/` prefix!
  const fakeGenericWebhook =
    'https://relay-alerts.example.com/v9/tenant-alpha/top-secret-path-token-778899/trigger?custom=abc#sec';

  const rawLine = `Auth Bearer ${fakeAodToken} jwt=${fakeJwt} pushToken=${fakePushToken} key=${fakePrivateKey} feishu=${fakeFeishuUrl} wecom=${fakeWecomUrl} ding=${fakeDingUrl} generic=${fakeGenericWebhook}`;
  const redacted = redactText(rawLine, [
    fakeAodToken,
    fakePushToken,
    fakePrivateKey,
    fakeGenericWebhook,
  ]);

  assert.ok(!redacted.includes(fakeAodToken));
  assert.ok(!redacted.includes('super_secret_device_token'));
  assert.ok(!redacted.includes('MIIEvQIBADAN'));
  assert.ok(!redacted.includes(fakeJwt));
  assert.ok(!redacted.includes(fakePushToken));
  assert.ok(!redacted.includes('feishu-secret-99887766'));
  assert.ok(!redacted.includes('wecom-secret-key-112233'));
  assert.ok(!redacted.includes('ding-secret-token-445566'));
  assert.ok(!redacted.includes('signedValue7788'));
  // Registered secret URL MUST be completely replaced with [REDACTED_WEBHOOK_URL] (no path/query/fragment!)
  assert.ok(redacted.includes(REDACTED_WEBHOOK_URL_PLACEHOLDER));
  assert.ok(!redacted.includes('top-secret-path-token-778899'));
  assert.ok(!redacted.includes('tenant-alpha'));
  assert.ok(!redacted.includes('custom=abc'));

  assert.equal(
    redactUrl(fakeFeishuUrl),
    'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]',
  );
  assert.equal(
    redactUrl(fakeWecomUrl),
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=[REDACTED]',
  );
  assert.equal(
    redactUrl(fakeDingUrl),
    'https://oapi.dingtalk.com/robot/send?access_token=[REDACTED]&sign=[REDACTED]',
  );

  const masked = maskPushToken(fakePushToken);
  assert.ok(!masked.includes(fakePushToken));
  assert.ok(masked.startsWith('IQAA***'));

  const redactedObj = redactObject(
    {
      token: fakeAodToken,
      private_key: fakePrivateKey,
      pushTokens: [fakePushToken],
      webhookUrl: fakeGenericWebhook,
      url: fakeGenericWebhook,
      code: '80000000',
    },
    [fakeAodToken, fakePushToken, fakeGenericWebhook],
  );
  const serialized = JSON.stringify(redactedObj);
  assert.ok(!serialized.includes(fakeAodToken));
  assert.ok(!serialized.includes('MIIEvQIBADAN'));
  assert.ok(!serialized.includes(fakePushToken));
  assert.ok(!serialized.includes('top-secret-path-token-778899'));
  assert.equal(redactedObj.webhookUrl, REDACTED_WEBHOOK_URL_PLACEHOLDER);
  assert.equal(redactedObj.url, REDACTED_WEBHOOK_URL_PLACEHOLDER);
  assert.equal(redactedObj.code, '80000000');

  const lines = [];
  const logger = createSafeLogger({
    knownSecrets: [fakeAodToken, fakePushToken, fakePrivateKey, fakeGenericWebhook],
    writer: (line) => lines.push(line),
  });
  logger.info(`Sending with ${fakeAodToken} and ${fakeGenericWebhook}`, {
    token: fakeAodToken,
    private_key: fakePrivateKey,
    pushTokens: [fakePushToken],
    url: fakeGenericWebhook,
  });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(fakeAodToken));
  assert.ok(!lines[0].includes(fakePushToken));
  assert.ok(!lines[0].includes('MIIEvQIBADAN'));
  assert.ok(!lines[0].includes('top-secret-path-token-778899'));
  assert.ok(lines[0].includes(REDACTED_WEBHOOK_URL_PLACEHOLDER));

  // Escaped single-line JSON private_key string redaction
  const escapedJson = JSON.stringify({
    project_id: 'p1',
    private_key: '-----BEGIN PRIVATE KEY-----\\nSECRET_LINE_XYZ\\n-----END PRIVATE KEY-----',
  });
  const redactedJson = redactText(escapedJson);
  assert.ok(!redactedJson.includes('SECRET_LINE_XYZ'));
});

test('P0-01 & P1-06: rejects non-canonical multi-trailing-dot numeric hostnames on :3001 and plaintext HTTP, and rebuilds canonical origin', () => {
  // Multi-trailing-dot numeric hosts remain domain names in WHATWG URL -> MUST NOT be treated as IPs!
  assert.equal(isIpLiteral('192.168.1.100'), true);
  assert.equal(isIpLiteral('192.168.1.100.'), false);
  assert.equal(isIpLiteral('192.168.1.100..'), false);
  assert.equal(isIpLiteral('10.0.0.1..'), false);
  assert.equal(isIpLiteral('10.1'), false);
  assert.equal(isIpLiteral('0177.0.0.1'), false);
  assert.equal(isIpLiteral('[fe80::1]'), true);
  assert.equal(isIpLiteral('[fe80::1].'), false);

  const nonCanonical3001 = [
    'http://192.168.1.100..:3001',
    'https://192.168.1.100..:3001',
    'http://10.0.0.1..:3001',
    'https://10.0.0.1..:3001',
    'https://8.8.8.8..:3001',
    'http://127.0.0.1..:3001',
    'http://127.0.0.1.:3001',
    'http://0x7f000001..:3001',
    'http://2130706433..:3001',
    'http://10.1..:3001',
    'http://localhost..:3001',
  ];
  for (const bad of nonCanonical3001) {
    assert.throws(
      () => assertSafeOrchestratorUrl(bad),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_PRIMARY_LISTENER',
      `Expected non-canonical :3001 URL to be rejected synchronously: ${bad}`,
    );
  }

  // Multi-trailing-dot numeric hosts on non-3001 plaintext HTTP are domains -> blocked by P1-06!
  for (const badPlain of [
    'http://192.168.1.100..:3011',
    'http://10.0.0.1..:3011',
    'http://100.64.0.1..:3011',
    'http://localhost..:3011',
  ]) {
    assert.throws(
      () => assertSafeOrchestratorUrl(badPlain),
      (err) => err instanceof SecurityError && err.code === 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
      `Expected non-canonical plaintext HTTP host to require HTTPS: ${badPlain}`,
    );
  }

  // Canonical origin rebuild check (WHATWG single trailing dot IPv4 normalizes to canonical dotted quad)
  const rebuilt = assertSafeOrchestratorUrl('http://192.168.1.100.:3011/api/');
  assert.equal(rebuilt.origin, 'http://192.168.1.100:3011');
  assert.equal(rebuilt.baseUrl, 'http://192.168.1.100:3011/api');
  assert.equal(rebuilt.url.hostname, '192.168.1.100');
  assert.equal(isIpLiteral(rebuilt.url.hostname), true);
});

test('P1-02: isValidHostId and assertValidHostId enforce strict hostId constraints', () => {
  assert.equal(isValidHostId('h_demo_001'), true);
  assert.equal(assertValidHostId('  h_valid-01.local  '), 'h_valid-01.local');

  const invalidIds = [
    '',
    '   ',
    null,
    undefined,
    123,
    'a'.repeat(129),
    'host/evil',
    'host\\evil',
    'host with space',
    'host\nline',
    'host\u0000null',
    '.',
    '..',
    'host%2fevil',
    'host%252fevil',
    'host%5cevil',
    'host%2e%2e',
    'bad\ud800surrogate',
  ];
  for (const bad of invalidIds) {
    assert.equal(isValidHostId(bad), false, `Expected invalid hostId: ${String(bad)}`);
    assert.throws(
      () => assertValidHostId(bad),
      (err) => err instanceof SecurityError && err.code === 'INVALID_HOST_ID',
    );
  }
});
