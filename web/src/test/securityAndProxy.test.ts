import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeBaseUrl,
  assertSafeExternalUrl,
  inspectConnectionSecurity,
  isLoopbackOrAnyHostname,
  isTrustedPlaintextHostname,
  redactUrlForLog,
  SecurityBlockedError,
} from '../api';
import {
  attachAoWsProxy,
  createAoHttpProxyMiddleware,
  hardenResponseHeaders,
  PROXY_WS_PATH,
  resolvePinnedAddress,
  resolveProxyUpstreamUrl,
  sanitizeUpstreamHeaders,
  setDnsLookupForTesting,
  validateSafeTargetUrl,
  WS_HANDSHAKE_TIMEOUT_MS,
} from '../../server/aoProxyCore.mjs';
import {
  ALLOWED_HOSTS,
  BLOCKED_LOOPBACK_HOSTS,
  hostToUrl,
} from './securityHostFixtures';

const BLOCKED_URLS = [
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3001/api/v1/identity',
  'http://localhost:3001',
  'http://sub.localhost:3001/api/v1/sessions',
  'http://[::1]:3001',
  'http://127.0.0.2:3001',
  'http://127.255.255.254:3001',
  'http://0.0.0.0:3001',
  'http://[::]:3001',
];

describe('Security red-line guard (client + proxy)', () => {
  it.each(BLOCKED_URLS)('blocks unauthenticated desktop listener %s in client API layer', (url) => {
    expect(() => assertSafeBaseUrl(url)).toThrow(SecurityBlockedError);
    const inspection = inspectConnectionSecurity(url);
    expect(inspection.valid).toBe(false);
    expect(inspection.level).toBe('blocked');
  });

  it.each(BLOCKED_URLS)('blocks unauthenticated desktop listener %s in proxy core', (url) => {
    expect(() => validateSafeTargetUrl(url)).toThrow(/Security policy blocked/);
    try {
      validateSafeTargetUrl(url);
    } catch (err) {
      expect((err as { code?: string; statusCode?: number }).code).toBe(
        'SECURITY_BLOCKED_PRIMARY_LISTENER',
      );
      expect((err as { statusCode?: number }).statusCode).toBe(403);
    }
  });

  it('blocks WebSocket upgrades targeting loopback port 3001', () => {
    expect(() => assertSafeBaseUrl('ws://127.0.0.1:3001/mux', { allowWs: true })).toThrow(
      SecurityBlockedError,
    );
    expect(() =>
      validateSafeTargetUrl('ws://localhost:3001/mux', { allowWs: true }),
    ).toThrow(/Security policy blocked/);
  });

  it('allows LAN mobile listener HTTP and custom HTTPS domains', () => {
    const lan = assertSafeBaseUrl('http://192.168.1.100:3011');
    expect(lan.securityLevel).toBe('lan-http');
    expect(lan.port).toBe(3011);

    const httpsCustom = assertSafeBaseUrl('https://ao.example.com/ao/');
    expect(httpsCustom.securityLevel).toBe('https-tls');
    expect(httpsCustom.baseUrl).toBe('https://ao.example.com/ao');
    expect(httpsCustom.port).toBe(443);

    expect(validateSafeTargetUrl('http://192.168.1.100:3011').port).toBe(3011);
    expect(validateSafeTargetUrl('https://ao.example.com').isSecure).toBe(true);
  });

  it('proxy middleware responds with HTTP 403 JSON when target is 127.0.0.1:3001', () => {
    const middleware = createAoHttpProxyMiddleware();
    const writeHead = vi.fn();
    const end = vi.fn();

    const handled = middleware(
      {
        url: '/__ao_proxy__/api/v1/identity',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'http://127.0.0.1:3001',
        },
      } as never,
      {
        headersSent: false,
        writeHead,
        end,
      } as never,
    );

    expect(handled).toBe(true);
    expect(writeHead).toHaveBeenCalledWith(
      403,
      expect.objectContaining({ 'Content-Type': 'application/json; charset=utf-8' }),
    );
    const payload = JSON.parse(String(end.mock.calls[0][0]));
    expect(payload.code).toBe('SECURITY_BLOCKED_PRIMARY_LISTENER');
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  paused = false;
  readonly written: string[] = [];

  write(chunk: string | Uint8Array): boolean {
    this.written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }

  pause(): this {
    this.paused = true;
    return this;
  }

  resume(): this {
    this.paused = false;
    return this;
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.writable = false;
      this.emit('close');
    }
    return this;
  }

  get writtenText(): string {
    return this.written.join('');
  }
}

function createFakeHttpRes() {
  const res = new PassThrough() as PassThrough & {
    headersSent: boolean;
    statusCode: number;
    responseHeaders: Record<string, string | string[] | number>;
    writableEnded: boolean;
    writableFinished: boolean;
    writeHead: (code: number, headers?: Record<string, string | string[] | number>) => unknown;
    flushHeaders: () => void;
  };
  const done = createDeferred<void>();
  const chunks: Buffer[] = [];
  res.headersSent = false;
  res.statusCode = 200;
  res.responseHeaders = {};
  res.writeHead = (code: number, headers: Record<string, string | string[] | number> = {}) => {
    res.headersSent = true;
    res.statusCode = code;
    res.responseHeaders = headers;
    return res;
  };
  res.flushHeaders = () => {
    res.headersSent = true;
  };
  res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  res.on('finish', () => done.resolve());
  res.on('close', () => done.resolve());

  return {
    res: res as unknown as http.ServerResponse,
    done: done.promise,
    getStatus: () => res.statusCode,
    getHeaders: () => res.responseHeaders,
    getBodyText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Same-origin proxy header sanitization & URL resolution', () => {
  it('P2-06: waits deterministically for the upstream identity response after the client request body ends', async () => {
    const identity = { apiVersion: 1, hostId: 'h_proxy_test' };
    const upstreamReceived = createDeferred<void>();
    const releaseUpstreamResponse = createDeferred<void>();
    let upstreamAborted = false;

    const upstream = createServer((req, res) => {
      req.resume();
      req.on('aborted', () => {
        upstreamAborted = true;
      });
      req.once('end', () => {
        upstreamReceived.resolve();
        void releaseUpstreamResponse.promise.then(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(identity));
          }
        });
      });
    });
    const proxy = createServer(createAoHttpProxyMiddleware());

    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);

      const responsePromise = fetch(
        `http://127.0.0.1:${proxyPort}/__ao_proxy__/api/v1/identity`,
        {
          headers: { 'x-ao-target-base': `http://127.0.0.1:${upstreamPort}` },
        },
      );

      // Synchronize on the exact moment upstream has finished reading the request.
      await upstreamReceived.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(upstreamAborted).toBe(false);

      // Now allow upstream to answer; no wall-clock sleep or short deadline needed.
      releaseUpstreamResponse.resolve();
      const response = await responsePromise;

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(identity);
      expect(upstreamAborted).toBe(false);
    } finally {
      releaseUpstreamResponse.resolve();
      await closeServers([proxy, upstream]);
    }
  });

  it('P2-06: destroys the upstream request deterministically when the client aborts mid-flight', async () => {
    const upstreamReceived = createDeferred<void>();
    const upstreamClosed = createDeferred<void>();

    const upstream = createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        upstreamReceived.resolve();
      });
      res.once('close', () => {
        if (!res.writableEnded) {
          upstreamClosed.resolve();
        }
      });
    });
    const proxy = createServer(createAoHttpProxyMiddleware());

    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);

      const abortController = new AbortController();
      const fetchPromise = fetch(
        `http://127.0.0.1:${proxyPort}/__ao_proxy__/api/v1/slow-stream`,
        {
          headers: { 'x-ao-target-base': `http://127.0.0.1:${upstreamPort}` },
          signal: abortController.signal,
        },
      );

      await upstreamReceived.promise;
      abortController.abort();

      await expect(fetchPromise).rejects.toThrow();
      await upstreamClosed.promise;
    } finally {
      await closeServers([proxy, upstream]);
    }
  });

  it('P2-06: times out a stalled upstream WebSocket handshake deterministically under fake timers', () => {
    vi.useFakeTimers();
    try {
      const mockServer = new EventEmitter();
      const upstreamSocket = new FakeSocket();
      const clientSocket = new FakeSocket();
      const netConnect = vi.fn(() => upstreamSocket as unknown as net.Socket);

      attachAoWsProxy(mockServer as unknown as http.Server, {
        netConnect: netConnect as unknown as typeof net.connect,
      });

      mockServer.emit(
        'upgrade',
        {
          url: `${PROXY_WS_PATH}?target=${encodeURIComponent('ws://192.168.1.100:3011/mux')}`,
          headers: {
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13',
          },
        },
        clientSocket,
        Buffer.alloc(0),
      );

      expect(netConnect).toHaveBeenCalledTimes(1);
      upstreamSocket.emit('connect');
      expect(clientSocket.destroyed).toBe(false);

      vi.advanceTimersByTime(WS_HANDSHAKE_TIMEOUT_MS - 1);
      expect(clientSocket.destroyed).toBe(false);

      vi.advanceTimersByTime(1);
      expect(clientSocket.writtenText).toContain('HTTP/1.1 504 Gateway Timeout');
      expect(clientSocket.destroyed).toBe(true);
      expect(upstreamSocket.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips Origin, Referer, Sec-Fetch-*, and proxy target headers', () => {
    const sanitized = sanitizeUpstreamHeaders(
      {
        host: 'localhost:5173',
        origin: 'http://192.168.1.100:5173',
        referer: 'http://192.168.1.100:5173/',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        'sec-ch-ua': '"Chromium";v="130"',
        'x-ao-target-base': 'http://192.168.1.100:3011',
        authorization: 'Bearer aod_test_token',
        'x-ao-expected-host-id': 'h_test_123',
        'last-event-id': '42',
      },
      new URL('http://192.168.1.100:3011/api/v1/sessions'),
    );

    expect(sanitized.origin).toBeUndefined();
    expect(sanitized.referer).toBeUndefined();
    expect(sanitized.host).toBeUndefined();
    expect(sanitized['sec-fetch-site']).toBeUndefined();
    expect(sanitized['sec-fetch-mode']).toBeUndefined();
    expect(sanitized['sec-fetch-dest']).toBeUndefined();
    expect(sanitized['sec-ch-ua']).toBeUndefined();
    expect(sanitized['x-ao-target-base']).toBeUndefined();
    expect(sanitized.authorization).toBe('Bearer aod_test_token');
    expect(sanitized['x-ao-expected-host-id']).toBe('h_test_123');
    expect(sanitized['last-event-id']).toBe('42');
  });

  it('sets accept-encoding: identity for SSE requests and localhost Origin only for accounts/WS', () => {
    const sseHeaders = sanitizeUpstreamHeaders(
      {
        origin: 'https://evil.example',
        'accept-encoding': 'gzip, deflate, br',
        authorization: 'Bearer aod_test',
      },
      new URL('http://192.168.1.100:3011/api/v1/events?after=latest'),
      { isSse: true },
    );
    expect(sseHeaders.origin).toBeUndefined();
    expect(sseHeaders['accept-encoding']).toBe('identity');

    const accountsHeaders = sanitizeUpstreamHeaders(
      {
        origin: 'http://192.168.1.100:5173',
        authorization: 'Bearer aod_test',
      },
      new URL('http://192.168.1.100:3011/api/v1/agents/accounts'),
    );
    expect(accountsHeaders.origin).toBe('http://localhost');
  });

  it('resolves upstream URL preserving custom base path and query params', () => {
    const resolved = resolveProxyUpstreamUrl({
      url: '/__ao_proxy__/api/v1/sessions?active=true&kind=worker',
      headers: {
        'x-ao-target-base': 'https://ao.example.com/subpath',
      },
    });
    expect(resolved.toString()).toBe(
      'https://ao.example.com/subpath/api/v1/sessions?active=true&kind=worker',
    );
  });
});

async function listenOn(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeServers(servers: net.Server[]): Promise<void> {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        }),
    ),
  );
}

describe('P0-05 shared IPv4-mapped IPv6 red-line fixtures', () => {
  it.each(BLOCKED_LOOPBACK_HOSTS)('blocks %s in the client and proxy predicates', (host) => {
    expect(isLoopbackOrAnyHostname(host)).toBe(true);
    expect(() => assertSafeBaseUrl(hostToUrl(host))).toThrow(SecurityBlockedError);
    expect(() => validateSafeTargetUrl(hostToUrl(host))).toThrow(/Security policy blocked/);
  });

  it.each(ALLOWED_HOSTS)('allows %s on port 3001 (with HTTPS for public hosts per P1-06)', (host) => {
    expect(isLoopbackOrAnyHostname(host)).toBe(false);
    const protocol = isTrustedPlaintextHostname(host) ? 'http' : 'https';
    expect(() => assertSafeBaseUrl(hostToUrl(host, 3001, protocol))).not.toThrow();
    expect(() => validateSafeTargetUrl(hostToUrl(host, 3001, protocol))).not.toThrow();
    if (protocol === 'https') {
      expect(() => validateSafeTargetUrl(hostToUrl(host, 3011, 'http'))).toThrow(
        /Security policy blocked plaintext/,
      );
    }
  });
});

describe('P1-06 public IP/domain HTTPS enforcement vs trusted local plaintext allowlist', () => {
  const BLOCKED_PUBLIC_PLAINTEXT = [
    'http://ao.example.com',
    'http://ao.example.com:3011',
    'http://h-demo.useao.dev',
    'http://8.8.8.8:3011',
    'http://1.1.1.1:3011',
    'http://172.32.0.1:3011',
    'http://100.128.0.1:3011',
    'http://0.0.0.0:3011',
    'http://[2001:db8::1]:3011',
    'http://[::]:3011',
    'ws://ao.example.com/mux',
    'ws://8.8.8.8:3011/mux',
  ];

  const ALLOWED_TRUSTED_PLAINTEXT = [
    'http://192.168.1.100:3011',
    'http://10.0.0.5:3011',
    'http://172.16.0.5:3011',
    'http://172.31.255.1:3011',
    'http://100.64.0.9:3011',
    'http://100.127.255.1:3011',
    'http://169.254.10.20:3011',
    'http://127.0.0.1:3011',
    'http://localhost:3011',
    'http://[::1]:3011',
    'http://[fd7a:115c:a1e0::1]:3011',
    'http://[fe80::1]:3011',
    'ws://192.168.1.100:3011/mux',
    'ws://100.64.0.9:3011/mux',
  ];

  it.each(BLOCKED_PUBLIC_PLAINTEXT)(
    'rejects public plaintext endpoint %s before sending credentials',
    (url) => {
      const allowWs = url.startsWith('ws://');
      let caught: unknown;
      try {
        assertSafeBaseUrl(url, { allowWs });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SecurityBlockedError);
      expect((caught as SecurityBlockedError).code).toBe('SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP');

      if (!allowWs) {
        const inspection = inspectConnectionSecurity(url);
        expect(inspection.valid).toBe(false);
        expect(inspection.level).toBe('blocked');
      }
    },
  );

  it.each(ALLOWED_TRUSTED_PLAINTEXT)(
    'allows trusted private LAN / Tailscale / link-local / non-3001 loopback plaintext endpoint %s',
    (url) => {
      const allowWs = url.startsWith('ws://');
      const info = assertSafeBaseUrl(url, { allowWs });
      expect(info.securityLevel).toBe('lan-http');
    },
  );

  it('allows HTTPS/WSS on public IPs and domains, and keeps non-Bearer external HTTP browser links openable (excluding :3001)', () => {
    expect(assertSafeBaseUrl('https://ao.example.com').securityLevel).toBe('https-tls');
    expect(assertSafeBaseUrl('https://8.8.8.8:8443').securityLevel).toBe('https-tls');
    expect(assertSafeBaseUrl('wss://ao.example.com/mux', { allowWs: true }).securityLevel).toBe(
      'https-tls',
    );
    expect(assertSafeExternalUrl('http://example.com/docs')).toBe('http://example.com/docs');
    expect(() => assertSafeExternalUrl('http://evil.example:3001/docs')).toThrow(
      SecurityBlockedError,
    );
  });

  it.each([
    ...BLOCKED_PUBLIC_PLAINTEXT,
    'http://192.168.1.100..:3011',
    'http://10.0.0.1..:3011',
    'http://localhost..:3011',
  ])(
    'P1-06: dev proxy core rejects public/non-IP plaintext endpoint %s before forwarding credentials',
    (url) => {
      const allowWs = url.startsWith('ws://');
      let caught: unknown;
      try {
        validateSafeTargetUrl(url, { allowWs });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { code?: string; statusCode?: number }).code).toBe(
        'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
      );
      expect((caught as { statusCode?: number }).statusCode).toBe(403);

      // Client guard must reject the exact same trailing-dot non-IP targets consistently
      expect(() => assertSafeBaseUrl(url, { allowWs })).toThrow(SecurityBlockedError);
    },
  );

  it.each(ALLOWED_TRUSTED_PLAINTEXT)(
    'P1-06: dev proxy core allows trusted local/private plaintext endpoint %s',
    (url) => {
      const allowWs = url.startsWith('ws://');
      expect(() => validateSafeTargetUrl(url, { allowWs })).not.toThrow();
    },
  );

  it('P1-06: HTTP & WS proxy middleware block public plaintext HTTP/WS with Bearer credentials before dialing upstream', () => {
    const httpRequestMock = vi.fn();
    const middleware = createAoHttpProxyMiddleware({
      httpRequest: httpRequestMock as unknown as typeof http.request,
    });
    const fakeRes = createFakeHttpRes();
    const handled = middleware(
      {
        url: '/__ao_proxy__/api/v1/sessions',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'http://ao.example.com:3011',
          authorization: 'Bearer aod_must_not_leak_plaintext',
        },
      } as never,
      fakeRes.res,
    );
    expect(handled).toBe(true);
    expect(fakeRes.getStatus()).toBe(403);
    expect(JSON.parse(fakeRes.getBodyText())).toMatchObject({
      code: 'SECURITY_BLOCKED_INSECURE_PUBLIC_HTTP',
    });
    expect(httpRequestMock).not.toHaveBeenCalled();

    // WebSocket proxy must also refuse public ws:// before dialing netConnect
    const mockServer = new EventEmitter();
    const netConnectMock = vi.fn();
    attachAoWsProxy(mockServer as unknown as http.Server, {
      netConnect: netConnectMock as unknown as typeof net.connect,
    });
    const clientSocket = new FakeSocket();
    mockServer.emit(
      'upgrade',
      {
        url: `${PROXY_WS_PATH}?target=${encodeURIComponent('ws://8.8.8.8:3011/mux')}&token=aod_ws_secret`,
        headers: {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
        },
      },
      clientSocket,
      Buffer.alloc(0),
    );
    expect(clientSocket.writtenText).toContain('HTTP/1.1 403 Forbidden');
    expect(clientSocket.writtenText).toContain('plaintext');
    expect(clientSocket.destroyed).toBe(true);
    expect(netConnectMock).not.toHaveBeenCalled();
  });
});

describe('P0-03 proxy path re-parse cannot move the bearer to another origin', () => {
  it('rejects protocol-relative forwarded paths before resolving an authority', () => {
    expect(() =>
      resolveProxyUpstreamUrl({
        url: '/__ao_proxy__//evil.example/steal',
        headers: { 'x-ao-target-base': 'http://192.168.1.100:3011' },
      }),
    ).toThrow(/Protocol-relative/);
  });

  it('never dials the protocol-relative destination embedded in the path', async () => {
    let evilHits = 0;
    const evil = createServer((_req, res) => {
      evilHits += 1;
      res.end('stolen');
    });
    const proxy = createServer(createAoHttpProxyMiddleware());
    const upstream = createServer((_req, res) => res.end('{}'));
    try {
      const evilPort = await listenOn(evil);
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);

      const response = await fetch(
        `http://127.0.0.1:${proxyPort}/__ao_proxy__//127.0.0.1:${evilPort}/steal`,
        {
          headers: {
            'x-ao-target-base': `http://127.0.0.1:${upstreamPort}`,
            authorization: 'Bearer aod_should_never_move',
          },
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 'INVALID_PROXY_PATH' });
      expect(evilHits).toBe(0);
    } finally {
      await closeServers([proxy, upstream, evil]);
    }
  });
});

describe('P0-06 :3001 domain DNS pinning', () => {
  afterEach(() => setDnsLookupForTesting(null));

  it('rejects a domain whose resolved address is loopback', async () => {
    const calls: string[] = [];
    setDnsLookupForTesting(async (host: string) => {
      calls.push(host);
      return [{ address: '127.0.0.1', family: 4 }];
    });

    await expect(
      resolvePinnedAddress(validateSafeTargetUrl('https://evil-3001.test:3001')),
    ).rejects.toMatchObject({
      code: 'SECURITY_BLOCKED_PRIMARY_LISTENER',
      statusCode: 403,
    });
    expect(calls).toEqual(['evil-3001.test']);
  });

  it('rejects a domain resolving to an IPv4-mapped loopback address', async () => {
    setDnsLookupForTesting(async () => [{ address: '::ffff:7f00:1', family: 6 }]);
    await expect(
      resolvePinnedAddress(validateSafeTargetUrl('https://evil-mapped-3001.test:3001')),
    ).rejects.toMatchObject({ code: 'SECURITY_BLOCKED_PRIMARY_LISTENER' });
  });

  it('pins a public answer and does not resolve non-3001 targets', async () => {
    let calls = 0;
    setDnsLookupForTesting(async () => {
      calls += 1;
      return [{ address: '203.0.113.10', family: 4 }];
    });

    const pinned = await resolvePinnedAddress(
      validateSafeTargetUrl('https://public-3001.test:3001'),
    );
    expect(pinned).toEqual({ address: '203.0.113.10', family: 4 });
    expect(calls).toBe(1);

    expect(
      await resolvePinnedAddress(validateSafeTargetUrl('https://public.test:3011')),
    ).toBeNull();
    expect(calls).toBe(1);
  });
});

describe('P0-07 HTTP/SSE redirects are checked hop by hop', () => {
  it('follows same-origin redirects but blocks cross-origin and never contacts the target', async () => {
    let evilHits = 0;
    const evil = createServer((_req, res) => {
      evilHits += 1;
      res.end('stolen');
    });
    const evilPort = await listenOn(evil);

    const upstream = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${evilPort}/steal` });
        res.end();
        return;
      }
      if (req.url === '/same-origin') {
        res.writeHead(307, { Location: '/final' });
        res.end();
        return;
      }
      if (req.url === '/final') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization ?? null }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const proxy = createServer(createAoHttpProxyMiddleware());

    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);
      const target = `http://127.0.0.1:${upstreamPort}`;

      const blocked = await fetch(`http://127.0.0.1:${proxyPort}/__ao_proxy__/redirect`, {
        headers: { 'x-ao-target-base': target, authorization: 'Bearer aod_redirect_secret' },
      });
      expect(blocked.status).toBe(403);
      await expect(blocked.json()).resolves.toMatchObject({
        code: 'CROSS_ORIGIN_REDIRECT_BLOCKED',
      });
      expect(evilHits).toBe(0);

      const followed = await fetch(`http://127.0.0.1:${proxyPort}/__ao_proxy__/same-origin`, {
        headers: { 'x-ao-target-base': target, authorization: 'Bearer aod_redirect_secret' },
      });
      expect(followed.status).toBe(200);
      await expect(followed.json()).resolves.toEqual({
        ok: true,
        auth: 'Bearer aod_redirect_secret',
      });
    } finally {
      await closeServers([proxy, upstream, evil]);
    }
  });
});

describe('P0-08 WebSocket upgrade header validation', () => {
  async function sendUpgrade(proxyPort: number, path: string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: proxyPort,
        path,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('upgrade', () => reject(new Error('unexpected upgrade')));
      req.on('error', reject);
      req.end();
    });
  }

  it('rejects CR/LF in the token and hostId before dialing upstream', async () => {
    let upstreamConnections = 0;
    const upstream = net.createServer((socket) => {
      upstreamConnections += 1;
      socket.destroy();
    });
    const proxy = createServer();
    attachAoWsProxy(proxy);
    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);
      const target = encodeURIComponent(`ws://127.0.0.1:${upstreamPort}/mux`);

      const crlfToken = encodeURIComponent('\r\nX-Injected: true');
      expect(
        await sendUpgrade(proxyPort, `${PROXY_WS_PATH}?target=${target}&token=${crlfToken}`),
      ).toBe(400);
      expect(
        await sendUpgrade(
          proxyPort,
          `${PROXY_WS_PATH}?target=${target}&hostId=${encodeURIComponent('h\r\nX-Evil: 1')}`,
        ),
      ).toBe(400);
      expect(upstreamConnections).toBe(0);
    } finally {
      await closeServers([proxy, upstream]);
    }
  });
});

describe('P0-09 proxy responses are inert data, never active documents', () => {
  it('rewrites HTML/SVG to an attachment, strips cookies, and adds sandbox CSP', async () => {
    const upstream = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'session=stolen',
        'Content-Security-Policy': "default-src *",
      });
      res.end('<html><script>globalThis.pwned=1</script></html>');
    });
    const proxy = createServer(createAoHttpProxyMiddleware());
    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);
      const response = await fetch(`http://127.0.0.1:${proxyPort}/__ao_proxy__/doc`, {
        headers: { 'x-ao-target-base': `http://127.0.0.1:${upstreamPort}` },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toBe('attachment');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain('sandbox');
      expect(response.headers.get('set-cookie')).toBeNull();
      const body = await response.text();
      expect(body).toContain('<html>');
      expect((globalThis as { pwned?: number }).pwned).toBeUndefined();
    } finally {
      await closeServers([proxy, upstream]);
    }
  });

  it('rejects navigation-mode requests and ignores __ao_target query selection', async () => {
    const upstream = createServer((_req, res) => res.end('{}'));
    const proxy = createServer(createAoHttpProxyMiddleware());
    try {
      const upstreamPort = await listenOn(upstream);
      const proxyPort = await listenOn(proxy);

      const navigationStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: proxyPort,
          path: '/__ao_proxy__/doc',
          headers: {
            'x-ao-target-base': `http://127.0.0.1:${upstreamPort}`,
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
        });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
      expect(navigationStatus).toBe(403);

      const queryOnly = await fetch(
        `http://127.0.0.1:${proxyPort}/__ao_proxy__/doc?__ao_target=${encodeURIComponent(
          `http://127.0.0.1:${upstreamPort}`,
        )}`,
      );
      expect(queryOnly.status).toBe(400);
      await expect(queryOnly.json()).resolves.toMatchObject({ code: 'MISSING_TARGET_BASE' });
    } finally {
      await closeServers([proxy, upstream]);
    }
  });

  it('exposes a unit-level hardening policy used by both SSE and regular responses', () => {
    const headers = hardenResponseHeaders(
      {
        'content-type': 'image/svg+xml',
        'set-cookie': 'a=1',
        location: 'http://evil.example/',
      },
      { isSse: false },
    );
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['set-cookie']).toBeUndefined();
    expect(headers.location).toBeUndefined();
    expect(headers['content-security-policy']).toContain('sandbox');
  });
});

describe('P0-13 public log URLs are redacted', () => {
  it('drops userinfo/query/fragment and opaque path segments', () => {
    expect(
      redactUrlForLog('https://user:pass@host:3011/api/v1/sessions?token=aod_secret#frag'),
    ).toBe('https://host:3011/api/v1/sessions?[redacted]#[redacted]');
    expect(redactUrlForLog('aomobile://pair?code=ABC')).toBe('aomobile://pair?[redacted]');
    expect(redactUrlForLog(`https://host/pair/${'a'.repeat(80)}`)).toBe(
      'https://host/pair/[redacted]',
    );
    expect(redactUrlForLog('http://host:3011/api/v1/identity')).toBe(
      'http://host:3011/api/v1/identity',
    );
  });
});

describe('P2-05 final transport boundaries (non-dialing recording transport & mock DNS)', () => {
  afterEach(() => {
    setDnsLookupForTesting(null);
    vi.restoreAllMocks();
  });

  function createRecordingHttpTransport(
    respond?: (options: Record<string, unknown>) => {
      statusCode: number;
      headers?: Record<string, string>;
      body?: string;
    },
  ) {
    const dialed: Array<Record<string, unknown>> = [];
    const fn = vi.fn((options: Record<string, unknown>, onResponse?: (res: unknown) => void) => {
      dialed.push(options);
      const reqStream = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      reqStream.destroy = () => {};
      reqStream.end = () => {
        const reply = respond?.(options) ?? {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}',
        };
        const upstreamRes = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
        };
        upstreamRes.statusCode = reply.statusCode;
        upstreamRes.headers = reply.headers ?? {};
        queueMicrotask(() => {
          onResponse?.(upstreamRes);
          upstreamRes.end(reply.body ?? '');
        });
      };
      return reqStream;
    });
    return { dialed, fn: fn as unknown as typeof http.request };
  }

  it('never invokes HTTP/HTTPS dialers for :3001 loopback, IPv4-mapped IPv6, or DNS-to-loopback targets', async () => {
    const httpRecorder = createRecordingHttpTransport();
    const httpsRecorder = createRecordingHttpTransport();
    const middleware = createAoHttpProxyMiddleware({
      httpRequest: httpRecorder.fn,
      httpsRequest: httpsRecorder.fn,
    });

    const directBlocked = [
      'http://127.0.0.1:3001',
      'http://localhost.:3001',
      'http://[::1]:3001',
      'http://[::ffff:7f00:1]:3001',
      'http://0.0.0.0:3001',
    ];

    for (const target of directBlocked) {
      const fakeRes = createFakeHttpRes();
      middleware(
        {
          url: '/__ao_proxy__/api/v1/identity',
          method: 'GET',
          headers: {
            'x-ao-target-base': target,
            authorization: 'Bearer aod_never_send_to_3001',
          },
        } as unknown as http.IncomingMessage,
        fakeRes.res,
      );
      await fakeRes.done;
      expect(fakeRes.getStatus()).toBe(403);
      expect(JSON.parse(fakeRes.getBodyText()).code).toBe('SECURITY_BLOCKED_PRIMARY_LISTENER');
    }

    // Domain on :3001 whose DNS includes any loopback or IPv4-mapped loopback answer.
    setDnsLookupForTesting(async () => [
      { address: '203.0.113.10', family: 4 },
      { address: '::ffff:7f00:1', family: 6 },
    ]);
    const dnsBlockedRes = createFakeHttpRes();
    middleware(
      {
        url: '/__ao_proxy__/api/v1/identity',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'https://rebind-3001.test:3001',
          authorization: 'Bearer aod_never_send_to_3001',
        },
      } as unknown as http.IncomingMessage,
      dnsBlockedRes.res,
    );
    await dnsBlockedRes.done;
    expect(dnsBlockedRes.getStatus()).toBe(403);
    expect(JSON.parse(dnsBlockedRes.getBodyText()).code).toBe('SECURITY_BLOCKED_PRIMARY_LISTENER');

    expect(httpRecorder.dialed).toHaveLength(0);
    expect(httpsRecorder.dialed).toHaveLength(0);
  });

  it('pins the resolved IP into the final HTTPS dialer (preserving SNI/Host) and stops DNS rebinding on redirect hops', async () => {
    let lookupAttempt = 0;
    setDnsLookupForTesting(async () => {
      lookupAttempt += 1;
      return lookupAttempt === 1
        ? [{ address: '203.0.113.10', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    });

    const httpRecorder = createRecordingHttpTransport();
    const httpsRecorder = createRecordingHttpTransport(() => ({
      statusCode: 302,
      headers: { location: '/api/v1/step2' },
    }));
    const middleware = createAoHttpProxyMiddleware({
      httpRequest: httpRecorder.fn,
      httpsRequest: httpsRecorder.fn,
    });

    const fakeRes = createFakeHttpRes();
    middleware(
      {
        url: '/__ao_proxy__/api/v1/step1',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'https://rebind-hop.test:3001',
          authorization: 'Bearer aod_pinned_secret',
        },
      } as unknown as http.IncomingMessage,
      fakeRes.res,
    );
    await fakeRes.done;

    expect(fakeRes.getStatus()).toBe(403);
    expect(JSON.parse(fakeRes.getBodyText()).code).toBe('SECURITY_BLOCKED_PRIMARY_LISTENER');
    expect(lookupAttempt).toBe(2);
    // Hop 0 dialed the pinned public IP with original SNI/Host; hop 1 was blocked before dialing.
    expect(httpsRecorder.dialed).toHaveLength(1);
    expect(httpsRecorder.dialed[0]).toMatchObject({
      hostname: '203.0.113.10',
      port: 3001,
      servername: 'rebind-hop.test',
      path: '/api/v1/step1',
      headers: expect.objectContaining({
        host: 'rebind-hop.test:3001',
        authorization: 'Bearer aod_pinned_secret',
      }),
    });
    expect(httpRecorder.dialed).toHaveLength(0);
  });

  it('never dials another origin or forwards Bearer on cross-origin redirect or protocol-relative path', async () => {
    const httpRecorder = createRecordingHttpTransport(() => ({
      statusCode: 302,
      headers: { location: 'https://evil.example/steal' },
    }));
    const httpsRecorder = createRecordingHttpTransport();
    const middleware = createAoHttpProxyMiddleware({
      httpRequest: httpRecorder.fn,
      httpsRequest: httpsRecorder.fn,
    });

    const protoRelRes = createFakeHttpRes();
    middleware(
      {
        url: '/__ao_proxy__//evil.example/steal',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'http://192.168.1.100:3011',
          authorization: 'Bearer aod_must_not_leak',
        },
      } as unknown as http.IncomingMessage,
      protoRelRes.res,
    );
    await protoRelRes.done;
    expect(protoRelRes.getStatus()).toBe(400);
    expect(httpRecorder.dialed).toHaveLength(0);
    expect(httpsRecorder.dialed).toHaveLength(0);

    const redirectRes = createFakeHttpRes();
    middleware(
      {
        url: '/__ao_proxy__/api/v1/redirect-out',
        method: 'GET',
        headers: {
          'x-ao-target-base': 'http://192.168.1.100:3011',
          authorization: 'Bearer aod_must_not_leak',
        },
      } as unknown as http.IncomingMessage,
      redirectRes.res,
    );
    await redirectRes.done;
    expect(redirectRes.getStatus()).toBe(403);
    expect(JSON.parse(redirectRes.getBodyText()).code).toBe('CROSS_ORIGIN_REDIRECT_BLOCKED');
    expect(httpRecorder.dialed).toHaveLength(1);
    expect(httpRecorder.dialed[0]).toMatchObject({ hostname: '192.168.1.100', port: 3011 });
    expect(httpsRecorder.dialed).toHaveLength(0);
  });

  it('never invokes netConnect/tlsConnect for WS upgrades targeting :3001 literals or loopback-resolving domains', async () => {
    const mockServer = new EventEmitter();
    const netCalls: Array<Record<string, unknown>> = [];
    const tlsCalls: Array<Record<string, unknown>> = [];
    const netConnect = vi.fn((opts: Record<string, unknown>) => {
      netCalls.push(opts);
      return new FakeSocket() as unknown as net.Socket;
    });
    const tlsConnect = vi.fn((opts: Record<string, unknown>) => {
      tlsCalls.push(opts);
      return new FakeSocket() as unknown as net.Socket;
    });

    attachAoWsProxy(mockServer as unknown as http.Server, {
      netConnect: netConnect as unknown as typeof net.connect,
      tlsConnect: tlsConnect as unknown as typeof import('node:tls').connect,
    });

    const emitUpgrade = (target: string) => {
      const clientSocket = new FakeSocket();
      mockServer.emit(
        'upgrade',
        {
          url: `${PROXY_WS_PATH}?target=${encodeURIComponent(target)}&token=aod_ws_never_send`,
          headers: {
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13',
          },
        },
        clientSocket,
        Buffer.alloc(0),
      );
      return clientSocket;
    };

    for (const target of [
      'ws://127.0.0.1:3001/mux',
      'ws://localhost:3001/mux',
      'ws://[::1]:3001/mux',
      'ws://[::ffff:7f00:1]:3001/mux',
      'wss://0.0.0.0:3001/mux',
    ]) {
      const sock = emitUpgrade(target);
      expect(sock.writtenText).toContain('HTTP/1.1 403 Forbidden');
      expect(sock.destroyed).toBe(true);
    }

    setDnsLookupForTesting(async () => [{ address: '127.0.0.1', family: 4 }]);
    const dnsSock = emitUpgrade('wss://rebind-ws.test:3001/mux');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(dnsSock.writtenText).toContain('HTTP/1.1 403 Forbidden');
    expect(dnsSock.destroyed).toBe(true);

    expect(netCalls).toHaveLength(0);
    expect(tlsCalls).toHaveLength(0);
  });

  it('pins resolved IP into final WS tlsConnect (preserving SNI/Host/Bearer) and strips brackets for IPv6 netConnect', async () => {
    setDnsLookupForTesting(async () => [{ address: '203.0.113.20', family: 4 }]);

    const mockServer = new EventEmitter();
    const netCalls: Array<{ opts: Record<string, unknown>; socket: FakeSocket }> = [];
    const tlsCalls: Array<{ opts: Record<string, unknown>; socket: FakeSocket }> = [];

    attachAoWsProxy(mockServer as unknown as http.Server, {
      netConnect: vi.fn((opts: Record<string, unknown>) => {
        const socket = new FakeSocket();
        netCalls.push({ opts, socket });
        return socket as unknown as net.Socket;
      }) as unknown as typeof net.connect,
      tlsConnect: vi.fn((opts: Record<string, unknown>) => {
        const socket = new FakeSocket();
        tlsCalls.push({ opts, socket });
        return socket as unknown as net.Socket;
      }) as unknown as typeof import('node:tls').connect,
    });

    // 1. WSS :3001 domain pinned to resolved IP while keeping SNI and Host header.
    const tlsClient = new FakeSocket();
    mockServer.emit(
      'upgrade',
      {
        url: `${PROXY_WS_PATH}?target=${encodeURIComponent('wss://public-3001.test:3001/mux')}&hostId=h_ws_1`,
        headers: {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
          'sec-websocket-protocol': 'ao-bearer.aod_ws_secret',
        },
      },
      tlsClient,
      Buffer.alloc(0),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(tlsCalls).toHaveLength(1);
    expect(tlsCalls[0].opts).toMatchObject({
      host: '203.0.113.20',
      port: 3001,
      servername: 'public-3001.test',
      rejectUnauthorized: true,
    });
    tlsCalls[0].socket.emit('secureConnect');
    expect(tlsCalls[0].socket.writtenText).toContain('GET /mux HTTP/1.1\r\n');
    expect(tlsCalls[0].socket.writtenText).toContain('Host: public-3001.test:3001\r\n');
    expect(tlsCalls[0].socket.writtenText).toContain('Authorization: Bearer aod_ws_secret\r\n');
    expect(tlsCalls[0].socket.writtenText).toContain('X-AO-Expected-Host-ID: h_ws_1\r\n');
    expect(tlsCalls[0].socket.writtenText).toContain('Origin: http://localhost\r\n');
    tlsClient.destroy();

    // 2. Trusted private IPv6 ULA literal dials bare IP without brackets while keeping bracketed Host header
    // (public IPv6 plaintext ws://[2001:db8::1] is rejected by P1-06).
    const v6Client = new FakeSocket();
    mockServer.emit(
      'upgrade',
      {
        url: `${PROXY_WS_PATH}?target=${encodeURIComponent('ws://[fd7a:115c:a1e0::1]:3011/mux')}`,
        headers: {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
        },
      },
      v6Client,
      Buffer.alloc(0),
    );
    expect(netCalls).toHaveLength(1);
    expect(netCalls[0].opts).toEqual({ host: 'fd7a:115c:a1e0::1', port: 3011 });
    netCalls[0].socket.emit('connect');
    expect(netCalls[0].socket.writtenText).toContain('Host: [fd7a:115c:a1e0::1]:3011\r\n');
    v6Client.destroy();
  });
});
