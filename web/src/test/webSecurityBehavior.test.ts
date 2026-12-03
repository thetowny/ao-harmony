import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AOApiClient, AOHttpClient, SecurityBlockedError } from '../api';
import {
  createWebPlatformBridge,
  getPlatformBridge,
  resetPlatformBridge,
  setPlatformBridge,
  type PlatformBridge,
} from '../bridge';
import { HARMONY_PORT_INIT_MESSAGE } from '../bridge/harmonyBridge';
import { ArtifactPreviewer, withArtifactSandboxCsp } from '../features/artifacts/ArtifactPreviewer';
import { MarkdownContent } from '../features/chat/MarkdownContent';
import { resolveContentPath } from '../features/chat/MessageAttachments';
import { muxRequest } from '../features/terminal/muxClient';

const STORAGE_PREFIX = 'ao.harmony.sec.v1.';
const LEGACY_KEY_STORAGE = 'ao.harmony.sec.key.v1';

/** Lightweight in-memory IDBFactory mock that preserves real CryptoKey instances. */
function createInMemoryIndexedDb(): {
  idb: IDBFactory;
  stores: Map<string, Map<string, unknown>>;
} {
  const stores = new Map<string, Map<string, unknown>>();
  const idb = {
    open(_name: string, _version?: number) {
      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      const db = {
        objectStoreNames: {
          contains(storeName: string) {
            return stores.has(storeName);
          },
        },
        createObjectStore(storeName: string) {
          if (!stores.has(storeName)) {
            stores.set(storeName, new Map<string, unknown>());
          }
          return {};
        },
        transaction(storeName: string) {
          const map = stores.get(storeName) ?? new Map<string, unknown>();
          stores.set(storeName, map);
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              return {
                get(key: string) {
                  const getReq: Record<string, unknown> = {
                    result: undefined,
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    getReq.result = map.get(key);
                    (getReq.onsuccess as (() => void) | null)?.();
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return getReq;
                },
                put(value: unknown, key: string) {
                  const putReq: Record<string, unknown> = {
                    result: key,
                    error: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    map.set(key, value);
                    (putReq.onsuccess as (() => void) | null)?.();
                    (tx.oncomplete as (() => void) | null)?.();
                  });
                  return putReq;
                },
              };
            },
          };
          return tx;
        },
        close() {},
      };
      queueMicrotask(() => {
        req.result = db;
        (req.onupgradeneeded as (() => void) | null)?.();
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  } as unknown as IDBFactory;
  return { idb, stores };
}

describe('P0-03 attachment URI is parsed once and must stay same-origin', () => {
  const base = 'http://192.168.1.100:3011';

  it('keeps a same-origin absolute or root-relative path', () => {
    expect(resolveContentPath('/api/v1/attachments/1', base)).toBe('/api/v1/attachments/1');
    expect(resolveContentPath(`${base}/api/v1/attachments/2?x=1`, base)).toBe(
      '/api/v1/attachments/2?x=1',
    );
  });

  it('rejects protocol-relative, cross-origin, and non-http URIs', () => {
    expect(resolveContentPath('//evil.example/steal', base)).toBeNull();
    expect(resolveContentPath('//127.0.0.1:3001/api/v1/identity', base)).toBeNull();
    expect(resolveContentPath('https://evil.example/x', base)).toBeNull();
    expect(resolveContentPath('http://192.168.2.14:3011/x', base)).toBeNull();
    expect(resolveContentPath('javascript:alert(1)', base)).toBeNull();
  });
});

describe('P0-14 external links use the same :3001 policy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks loopback and unverifiable :3001 targets before window.open', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const bridge = createWebPlatformBridge();

    await expect(bridge.openExternalUrl('http://127.0.0.1:3001/x')).rejects.toThrow(
      SecurityBlockedError,
    );
    await expect(bridge.openExternalUrl('http://[::ffff:7f00:1]:3001/x')).rejects.toThrow(
      SecurityBlockedError,
    );
    await expect(bridge.openExternalUrl('http://evil.example:3001/x')).rejects.toThrow(
      SecurityBlockedError,
    );
    await expect(bridge.openExternalUrl('javascript:alert(1)')).rejects.toThrow(
      /不受支持的外部协议/,
    );
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('opens ordinary https and mailto links', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const bridge = createWebPlatformBridge();

    await bridge.openExternalUrl('https://example.com/path?x=1');
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.com/path?x=1',
      '_blank',
      'noopener,noreferrer',
    );

    await bridge.openExternalUrl('mailto:test@example.com');
    expect(openSpy).toHaveBeenLastCalledWith(
      'mailto:test@example.com',
      '_blank',
      'noopener,noreferrer',
    );
  });
});

describe('P0-07 browser fetch never follows redirects automatically', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('passes redirect: manual and refuses opaque redirect responses', async () => {
    const fetchMock = vi.fn(async () => ({
      type: 'opaqueredirect',
      status: 0,
      statusText: '',
      headers: new Headers(),
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const bridge = createWebPlatformBridge();
    await expect(
      bridge.transport.request({
        url: 'http://192.168.1.100:3011/api/v1/identity',
        method: 'GET',
      }),
    ).rejects.toThrow(/阻止自动跟随/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.redirect).toBe('manual');
  });
});

describe('P0-12 web secure storage never persists raw keys or plaintext tokens', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPlatformBridge();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('stores non-extractable CryptoKey in IndexedDB (never localStorage), wipes legacy key, and survives reload', async () => {
    const { idb, stores } = createInMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb);
    window.localStorage.setItem(LEGACY_KEY_STORAGE, 'LEGACY_RAW_KEY_SHOULD_BE_WIPED');

    const bridge = createWebPlatformBridge();
    await bridge.secureStorage.set('host-token:h1', 'aod_super_secret_token');

    // Legacy raw AES key in localStorage is wiped and never recreated.
    expect(window.localStorage.getItem(LEGACY_KEY_STORAGE)).toBeNull();

    // IndexedDB holds an extractable:false CryptoKey.
    const storedKey = stores.get('keys')?.get('aes-gcm-v2') as CryptoKey | undefined;
    expect(storedKey).toBeTruthy();
    expect(storedKey?.extractable).toBe(false);

    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h1`);
    expect(raw).toBeTruthy();
    expect(raw).toMatch(/^enc:/);
    expect(raw).not.toContain('aod_super_secret_token');

    await expect(bridge.secureStorage.get('host-token:h1')).resolves.toBe(
      'aod_super_secret_token',
    );

    // Reloaded bridge decrypts via the persisted IndexedDB CryptoKey.
    const reloaded = createWebPlatformBridge();
    await expect(reloaded.secureStorage.get('host-token:h1')).resolves.toBe(
      'aod_super_secret_token',
    );
  });

  it('degrades strictly to session memory and clears localStorage ciphertext/key when IndexedDB or WebCrypto is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    window.localStorage.setItem(LEGACY_KEY_STORAGE, 'LEGACY_RAW_KEY');
    window.localStorage.setItem(`${STORAGE_PREFIX}host-token:h2`, 'enc:{"iv":"AA==","data":"AA=="}');

    const bridge = createWebPlatformBridge();
    // Stale ciphertext cannot be safely decrypted without IndexedDB keystore and is cleaned up.
    await expect(bridge.secureStorage.get('host-token:h2')).resolves.toBeNull();
    expect(window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h2`)).toBeNull();
    expect(window.localStorage.getItem(LEGACY_KEY_STORAGE)).toBeNull();

    await bridge.secureStorage.set('host-token:h2', 'aod_session_only');
    expect(window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h2`)).toBeNull();
    expect(window.localStorage.getItem(LEGACY_KEY_STORAGE)).toBeNull();
    await expect(bridge.secureStorage.get('host-token:h2')).resolves.toBe('aod_session_only');

    // A fresh bridge (page reload) has no persistent copy to restore.
    const reloaded = createWebPlatformBridge();
    await expect(reloaded.secureStorage.get('host-token:h2')).resolves.toBeNull();

    // Also verify crypto.subtle unavailable degrades identically even when IndexedDB exists.
    const { idb } = createInMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb);
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => bytes,
    });
    const noSubtleBridge = createWebPlatformBridge();
    await noSubtleBridge.secureStorage.set('host-token:h2b', 'aod_no_subtle');
    expect(window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h2b`)).toBeNull();
    await expect(noSubtleBridge.secureStorage.get('host-token:h2b')).resolves.toBe('aod_no_subtle');
  });

  it('migrates both plain:-prefixed and unprefixed legacy plaintext entries on first read and cleans localStorage', async () => {
    const { idb } = createInMemoryIndexedDb();
    vi.stubGlobal('indexedDB', idb);

    window.localStorage.setItem(`${STORAGE_PREFIX}host-token:h3`, 'plain:aod_legacy_token');
    window.localStorage.setItem(`${STORAGE_PREFIX}host-token:h4`, 'aod_unprefixed_legacy');

    const bridge = createWebPlatformBridge();
    await expect(bridge.secureStorage.get('host-token:h3')).resolves.toBe('aod_legacy_token');
    await expect(bridge.secureStorage.get('host-token:h4')).resolves.toBe('aod_unprefixed_legacy');

    const raw3 = window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h3`);
    const raw4 = window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h4`);
    expect(raw3).toMatch(/^enc:/);
    expect(raw3).not.toContain('aod_legacy_token');
    expect(raw4).toMatch(/^enc:/);
    expect(raw4).not.toContain('aod_unprefixed_legacy');
    expect(window.localStorage.getItem(LEGACY_KEY_STORAGE)).toBeNull();

    // When IndexedDB is unavailable, unprefixed legacy plaintext is returned once,
    // moved to session memory, and immediately evicted from localStorage.
    vi.stubGlobal('indexedDB', undefined);
    window.localStorage.setItem(`${STORAGE_PREFIX}host-token:h5`, 'aod_unprefixed_evict');
    const memBridge = createWebPlatformBridge();
    await expect(memBridge.secureStorage.get('host-token:h5')).resolves.toBe('aod_unprefixed_evict');
    expect(window.localStorage.getItem(`${STORAGE_PREFIX}host-token:h5`)).toBeNull();
    await expect(memBridge.secureStorage.get('host-token:h5')).resolves.toBe('aod_unprefixed_evict');
  });
});

describe('P0-01/P0-14/REG-P0-01 artifact HTML sandbox CSP & Markdown link sanitization', () => {
  afterEach(() => {
    cleanup();
  });

  it('prepends strict data:/blob:-only CSP before all markup and resists <!-- <head> --> and leading-tag bypasses', () => {
    const normal = withArtifactSandboxCsp('<html><head><title>x</title></head><body>hi</body></html>');
    expect(normal.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(normal).toContain("default-src 'none'");
    expect(normal).toContain("connect-src 'none'");
    expect(normal).toContain("form-action 'none'");
    expect(normal).toContain("object-src 'none'");
    // Neither http: nor https: may appear in img-src/media-src/font-src.
    expect(normal).toContain('img-src data: blob:');
    expect(normal).toContain('media-src data: blob:');
    expect(normal).toContain('font-src data: blob:');
    expect(normal).not.toMatch(/img-src[^;]*https?:/);
    expect(normal).not.toMatch(/media-src[^;]*https?:/);
    expect(normal).not.toMatch(/font-src[^;]*https?:/);
    expect(normal).toContain('<title>x</title>');

    // REG-P0-01 bypass #1: HTML comment containing <head> must NOT swallow the CSP meta tag.
    const commentBypass = '<!-- <head> --><script>new WebSocket("ws://127.0.0.1:3001/mux")</script>';
    const securedComment = withArtifactSandboxCsp(commentBypass);
    const metaIdx1 = securedComment.indexOf('<meta http-equiv="Content-Security-Policy"');
    const commentIdx1 = securedComment.indexOf('<!-- <head> -->');
    expect(metaIdx1).toBe(0);
    expect(metaIdx1).toBeLessThan(commentIdx1);

    // REG-P0-01 bypass #2: leading body element before <head> must NOT push meta into implicit <body>.
    const leadingImgBypass = '<img src="http://127.0.0.1:3001/x"><head></head>';
    const securedImg = withArtifactSandboxCsp(leadingImgBypass);
    expect(securedImg.indexOf('<meta http-equiv="Content-Security-Policy"')).toBe(0);
    expect(securedImg.indexOf('<meta http-equiv="Content-Security-Policy"')).toBeLessThan(
      securedImg.indexOf('<img '),
    );

    // Preserves optional leading BOM/whitespace/DOCTYPE and injects meta strictly right after DOCTYPE.
    const withDoctype = '\uFEFF  <!DOCTYPE html><!-- <head> --><html><body>ok</body></html>';
    const securedDoctype = withArtifactSandboxCsp(withDoctype);
    const doctypeEnd = securedDoctype.indexOf('<!DOCTYPE html>') + '<!DOCTYPE html>'.length;
    const metaIdxDoc = securedDoctype.indexOf('<meta http-equiv="Content-Security-Policy"');
    expect(metaIdxDoc).toBe(doctypeEnd);
    expect(metaIdxDoc).toBeLessThan(securedDoctype.indexOf('<!-- <head> -->'));
  });

  it('prepends the CSP when there is no html/head element', () => {
    const html = withArtifactSandboxCsp('<main>Fixture HTML</main>');
    expect(html.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain('<main>Fixture HTML</main>');
  });

  it('degrades :3001 and unsafe Markdown links to plain <span> so middle/right click cannot bypass red-line', () => {
    const md = [
      '[Blocked IPv4](http://127.0.0.1:3001/secret)',
      '[Blocked Localhost](http://localhost:3001/secret)',
      '[Blocked Mapped IPv6](http://[::ffff:7f00:1]:3001/secret)',
      '[Blocked 3001 Domain](https://evil.example:3001/secret)',
      '[Blocked JS](javascript:alert(1))',
      '[Safe Docs](https://example.com/docs)',
      '[Safe Paired](http://192.168.1.10:3011/status)',
      '[Safe Mail](mailto:ops@example.com)',
    ].join(' | ');

    render(createElement(MarkdownContent, { text: md }));

    for (const blockedLabel of [
      'Blocked IPv4',
      'Blocked Localhost',
      'Blocked Mapped IPv6',
      'Blocked 3001 Domain',
      'Blocked JS',
    ]) {
      const el = screen.getByText(blockedLabel);
      expect(el.tagName).toBe('SPAN');
      expect(el.closest('a')).toBeNull();
    }

    for (const [safeLabel, expectedHref] of [
      ['Safe Docs', 'https://example.com/docs'],
      ['Safe Paired', 'http://192.168.1.10:3011/status'],
      ['Safe Mail', 'mailto:ops@example.com'],
    ] as const) {
      const link = screen.getByRole('link', { name: safeLabel });
      expect(link).toHaveAttribute('href', expectedHref);
    }
  });
});

describe('P2-05 final Web transport, cross-origin Bearer, and iframe sandbox isolation', () => {
  afterEach(() => {
    cleanup();
    delete window.__AO_HARMONY_BRIDGE__;
    delete window.__AO_HARMONY_BRIDGE_ON_MESSAGE__;
    delete window.__AO_HARMONY_BRIDGE_DISPATCH_BACK__;
    resetPlatformBridge();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never dials fetch or WebSocket on :3001 red-line targets across direct and proxied web bridges', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    const wsCalls: Array<{ url: string; protocols?: string | string[] }> = [];
    class RecordingWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readyState = 1;
      binaryType = 'blob';
      constructor(url: string, protocols?: string | string[]) {
        wsCalls.push({ url, protocols });
      }
      addEventListener() {}
      close() {}
      send() {}
    }

    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', RecordingWebSocket);

    const proxied = createWebPlatformBridge({ useProxy: true });
    const direct = createWebPlatformBridge({ useProxy: false });

    const blockedHttp = [
      'http://127.0.0.1:3001/api/v1/identity',
      'http://[::ffff:7f00:1]:3001/api/v1/identity',
      'http://localhost.:3001/api/v1/sessions',
    ];
    for (const url of blockedHttp) {
      await expect(proxied.transport.request({ url, method: 'GET' })).rejects.toThrow(
        SecurityBlockedError,
      );
      await expect(
        proxied.transport.openEventStream(
          { url },
          { onChunk: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
        ),
      ).rejects.toThrow(SecurityBlockedError);
    }

    // Direct browser mode cannot pin DNS, so :3001 domains are blocked before fetch/WS.
    await expect(
      direct.transport.request({
        url: 'https://unverifiable-3001.example:3001/api/v1/identity',
        method: 'GET',
      }),
    ).rejects.toThrow(SecurityBlockedError);
    await expect(
      direct.transport.openWebSocket(
        { url: 'wss://unverifiable-3001.example:3001/mux' },
        { onOpen: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
      ),
    ).rejects.toThrow(SecurityBlockedError);

    const blockedWs = [
      'ws://127.0.0.1:3001/mux',
      'ws://localhost:3001/mux',
      'ws://[::1]:3001/mux',
      'ws://[::ffff:7f00:1]:3001/mux',
    ];
    for (const url of blockedWs) {
      await expect(
        proxied.transport.openWebSocket(
          { url, headers: { Authorization: 'Bearer aod_never_send' } },
          { onOpen: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
        ),
      ).rejects.toThrow(SecurityBlockedError);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(wsCalls).toHaveLength(0);

    // Valid paired LAN target routes through same-origin proxy with manual redirect
    // and passes WS bearer via subprotocol instead of query string.
    await proxied.transport.request({
      url: 'http://192.168.1.100:3011/api/v1/sessions',
      method: 'GET',
      headers: { Authorization: 'Bearer aod_lan_secret' },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [fetchUrl, fetchInit] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(fetchUrl).toBe('/__ao_proxy__/api/v1/sessions');
    expect(fetchInit.redirect).toBe('manual');
    expect(fetchInit.headers).toMatchObject({
      Authorization: 'Bearer aod_lan_secret',
      'X-AO-Target-Base': 'http://192.168.1.100:3011',
    });

    await proxied.transport.openWebSocket(
      {
        url: 'ws://192.168.1.100:3011/mux',
        headers: {
          Authorization: 'Bearer aod_lan_secret',
          'X-AO-Expected-Host-ID': 'h_lan_1',
        },
      },
      { onOpen: vi.fn(), onError: vi.fn(), onClose: vi.fn() },
    );
    expect(wsCalls).toHaveLength(1);
    expect(wsCalls[0].url).toContain('/__ao_ws__?');
    expect(wsCalls[0].url).not.toContain('aod_lan_secret');
    expect(wsCalls[0].protocols).toEqual(['ao-bearer.aod_lan_secret']);
  });

  it('prevents AOHttpClient and muxRequest from sending Bearer off-origin or to :3001 before hitting transport', async () => {
    const requestSpy = vi.fn(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      bodyText: '{}',
    }));
    const wsSpy = vi.fn(async () => ({ close() {}, sendText() {} }));
    const base = createWebPlatformBridge();
    const recordingBridge: PlatformBridge = {
      ...base,
      transport: {
        ...base.transport,
        request: requestSpy,
        openWebSocket: wsSpy,
      },
    };

    const http = new AOHttpClient({
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_bearer_never_escape',
      expectedHostId: 'h_paired',
      bridge: recordingBridge,
    });

    await expect(http.request({ path: '//evil.example/steal' })).rejects.toThrow(
      /离开已配对主机/,
    );
    await expect(http.request({ path: 'https://evil.example/steal' })).rejects.toThrow(
      /离开已配对主机/,
    );
    await expect(http.request({ path: '//127.0.0.1:3001/api/v1/identity' })).rejects.toThrow();
    expect(requestSpy).not.toHaveBeenCalled();

    expect(() => muxRequest('http://127.0.0.1:3001', 'aod_secret', 'h1')).toThrow(
      SecurityBlockedError,
    );
    expect(() => muxRequest('http://[::ffff:7f00:1]:3001', 'aod_secret', 'h1')).toThrow(
      SecurityBlockedError,
    );
    expect(wsSpy).not.toHaveBeenCalled();
  });

  it('renders HTML artifacts in a non-same-origin sandbox and blocks spoofed port handshakes from the iframe contentWindow', async () => {
    const base = createWebPlatformBridge();
    const maliciousHtml =
      '<!doctype html><html><head><title>Evil</title></head><body>' +
      '<script>parent.postMessage("__AO_HARMONY_PORT_INIT__", "*");</script>' +
      '<img src="http://127.0.0.1:3001/pixel.png">' +
      '<form action="https://evil.example/exfil"></form>' +
      '</body></html>';

    const apiBridge: PlatformBridge = {
      ...base,
      transport: {
        ...base.transport,
        request: vi.fn(async () => ({
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/html' },
          bodyText: maliciousHtml,
        })),
      },
    };
    setPlatformBridge(apiBridge);
    const api = new AOApiClient({
      baseUrl: 'https://ao.example.com',
      token: 'aod_preview_token',
      expectedHostId: 'h_preview',
      bridge: apiBridge,
    });

    render(
      createElement(ArtifactPreviewer, {
        api,
        sessionId: 'sess-sec',
        artifact: {
          name: 'untrusted.html',
          path: 'outputs/untrusted.html',
          kind: 'file',
          size: maliciousHtml.length,
          updatedAt: '2026-12-03T00:00:00Z',
        },
      }),
    );

    const iframe = (await screen.findByTestId('artifact-html-sandbox')) as HTMLIFrameElement;
    const sandboxTokens = (iframe.getAttribute('sandbox') ?? '').split(/\s+/).filter(Boolean);
    expect(sandboxTokens).toEqual(['allow-scripts']);
    expect(sandboxTokens).not.toContain('allow-same-origin');
    expect(sandboxTokens).not.toContain('allow-top-navigation');
    expect(sandboxTokens).not.toContain('allow-forms');
    expect(sandboxTokens).not.toContain('allow-popups');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');

    const srcDoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).toContain("connect-src 'none'");
    expect(srcDoc).toContain("form-action 'none'");
    expect(srcDoc).toContain("object-src 'none'");
    expect(srcDoc).not.toMatch(/img-src[^;]*http:/);

    // Now install Harmony bridge and simulate the mounted artifact iframe
    // attempting to hijack the WebMessagePort via parent.postMessage.
    window.__AO_HARMONY_BRIDGE__ = {
      version: 1,
      platform: 'harmony',
      invoke: vi.fn(),
      setBackHandlerActive: vi.fn(),
      notifyWebReady: vi.fn(),
    };
    resetPlatformBridge();
    getPlatformBridge();

    const receivedFromHost: string[] = [];
    const spoofedPort = {
      onmessage: null,
      postMessage(data: unknown) {
        receivedFromHost.push(String(data));
      },
      start() {},
      close() {},
    } as unknown as MessagePort;

    expect(iframe.contentWindow).not.toBeNull();
    // Spoofed attempt #1: opaque sandbox origin ('null') from iframe.contentWindow.
    window.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: HARMONY_PORT_INIT_MESSAGE,
          token: 'spoofed-iframe-token-0123456789',
          generation: 1,
        }),
        ports: [spoofedPort],
        source: iframe.contentWindow,
        origin: 'null',
      }),
    );
    // Spoofed attempt #2: even if origin matched, source !== window (it is a child frame).
    window.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: HARMONY_PORT_INIT_MESSAGE,
          token: 'spoofed-iframe-token-9876543210',
          generation: 2,
        }),
        ports: [spoofedPort],
        source: iframe.contentWindow,
        origin: window.location.origin,
      }),
    );

    expect(receivedFromHost).toHaveLength(0);
  });
});
