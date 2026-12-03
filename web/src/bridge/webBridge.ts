import { assertDnsIndependentTarget, assertSafeBaseUrl, assertSafeExternalUrl } from '../api/security';
import type {
  BridgeHandle,
  BridgeHttpRequest,
  BridgeHttpResponse,
  BridgeStreamHandlers,
  BridgeStreamRequest,
  BridgeWsHandle,
  BridgeWsHandlers,
  BridgeWsRequest,
  HarmonyNetworkType,
  PickedFile,
  PlatformBridge,
  SystemInsets,
} from './types';

export interface WebBridgeOptions {
  proxyHttpPrefix?: string;
  proxyWsPath?: string;
  useProxy?: boolean;
}

const DEFAULT_PROXY_HTTP_PREFIX = '/__ao_proxy__';
const DEFAULT_PROXY_WS_PATH = '/__ao_ws__';
const STORAGE_PREFIX = 'ao.harmony.sec.v1.';
/** Legacy localStorage key from older builds — only ever deleted, never written. */
const LEGACY_CRYPTO_KEY_STORAGE = 'ao.harmony.sec.key.v1';
const CRYPTO_KEY_DB_NAME = 'ao-harmony-sec-keystore';
const CRYPTO_KEY_STORE_NAME = 'keys';
const CRYPTO_KEY_RECORD_ID = 'aes-gcm-v2';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function getLocalStorageSafe(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getIndexedDbSafe(): IDBFactory | null {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
    if (typeof window !== 'undefined' && window.indexedDB) {
      return window.indexedDB;
    }
    return null;
  } catch {
    return null;
  }
}

function removeLegacyLocalStorageKey(storage: Storage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(LEGACY_CRYPTO_KEY_STORAGE);
  } catch {
    // ignore storage errors
  }
}

function isNonExtractableCryptoKey(candidate: unknown): candidate is CryptoKey {
  if (!candidate || typeof candidate !== 'object') return false;
  const key = candidate as Partial<CryptoKey>;
  return key.type === 'secret' && key.extractable === false;
}

function openCryptoKeyDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(CRYPTO_KEY_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CRYPTO_KEY_STORE_NAME)) {
        db.createObjectStore(CRYPTO_KEY_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

function readKeyFromDb(db: IDBDatabase): Promise<CryptoKey | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CRYPTO_KEY_STORE_NAME, 'readonly');
    const store = tx.objectStore(CRYPTO_KEY_STORE_NAME);
    const req = store.get(CRYPTO_KEY_RECORD_ID);
    req.onsuccess = () => {
      resolve(isNonExtractableCryptoKey(req.result) ? req.result : null);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB key read failed'));
  });
}

function writeKeyToDb(db: IDBDatabase, key: CryptoKey): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CRYPTO_KEY_STORE_NAME, 'readwrite');
    const store = tx.objectStore(CRYPTO_KEY_STORE_NAME);
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    tx.oncomplete = () => finish();
    tx.onerror = () => finish(tx.error ?? new Error('IndexedDB key write failed'));
    tx.onabort = () => finish(tx.error ?? new Error('IndexedDB key write aborted'));
    const req = store.put(key, CRYPTO_KEY_RECORD_ID);
    req.onerror = () => finish(req.error ?? new Error('IndexedDB key put failed'));
  });
}

/**
 * P0-12: stores only a non-extractable AES-256-GCM CryptoKey inside IndexedDB
 * and wipes any legacy raw key material from localStorage. When WebCrypto or
 * IndexedDB is unavailable, returns null so callers degrade strictly to
 * session-only memory storage instead of persisting raw keys or plaintext.
 */
async function getOrCreateWebCryptoKey(): Promise<CryptoKey | null> {
  const storage = getLocalStorageSafe();
  removeLegacyLocalStorageKey(storage);

  if (
    typeof crypto === 'undefined' ||
    !crypto.subtle ||
    typeof crypto.subtle.generateKey !== 'function'
  ) {
    return null;
  }
  const idb = getIndexedDbSafe();
  if (!idb) {
    return null;
  }

  let db: IDBDatabase | null = null;
  try {
    db = await openCryptoKeyDb(idb);
    const existing = await readKeyFromDb(db);
    if (existing) {
      return existing;
    }
    const generated = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    await writeKeyToDb(db, generated);
    return generated;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function createWebSecureStorage() {
  // Session-only fallback. Values here are intentionally never written to
  // localStorage: without WebCrypto + IndexedDB non-extractable key storage,
  // a plaintext device token or raw key must never be persisted.
  const memoryFallback = new Map<string, string>();
  let cachedKeyPromise: Promise<CryptoKey | null> | null = null;

  function resolveWebCryptoKey(): Promise<CryptoKey | null> {
    if (!cachedKeyPromise) {
      cachedKeyPromise = getOrCreateWebCryptoKey().then((key) => {
        if (!key) {
          cachedKeyPromise = null;
        }
        return key;
      });
    }
    return cachedKeyPromise;
  }

  async function encryptValue(value: string, cryptoKey: CryptoKey): Promise<string | null> {
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encoded = new TextEncoder().encode(value);
      const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, encoded);
      return `enc:${JSON.stringify({
        iv: bytesToBase64(iv),
        data: bytesToBase64(new Uint8Array(cipherBuf)),
      })}`;
    } catch {
      return null;
    }
  }

  async function persistEncrypted(
    key: string,
    value: string,
    cryptoKey: CryptoKey,
  ): Promise<boolean> {
    const serialized = await encryptValue(value, cryptoKey);
    if (!serialized) return false;
    const storage = getLocalStorageSafe();
    if (!storage) {
      memoryFallback.set(key, value);
      return true;
    }
    try {
      storage.setItem(`${STORAGE_PREFIX}${key}`, serialized);
      memoryFallback.delete(key);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async get(key: string): Promise<string | null> {
      const storage = getLocalStorageSafe();
      removeLegacyLocalStorageKey(storage);
      if (!storage) {
        return memoryFallback.get(key) ?? null;
      }
      const raw = storage.getItem(`${STORAGE_PREFIX}${key}`);
      if (!raw) {
        return memoryFallback.get(key) ?? null;
      }

      if (raw.startsWith('enc:')) {
        const cryptoKey = await resolveWebCryptoKey();
        if (!cryptoKey) {
          // IndexedDB / WebCrypto unavailable: evict stale ciphertext and stay
          // strictly in session memory.
          storage.removeItem(`${STORAGE_PREFIX}${key}`);
          return memoryFallback.get(key) ?? null;
        }
        try {
          const payload = JSON.parse(raw.slice(4)) as { iv: string; data: string };
          const iv = base64ToBytes(payload.iv);
          const cipher = base64ToBytes(payload.data);
          const plainBuf = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv },
            cryptoKey,
            cipher,
          );
          return new TextDecoder().decode(plainBuf);
        } catch {
          // Undecryptable (e.g. rotated from legacy localStorage raw key): clear stale entry.
          storage.removeItem(`${STORAGE_PREFIX}${key}`);
          return memoryFallback.get(key) ?? null;
        }
      }

      // Legacy plaintext entry (either `plain:` prefixed or unprefixed from
      // older builds). Return it once so the existing pairing survives, then
      // immediately migrate to IndexedDB-keyed ciphertext or evict to memory.
      const legacy = raw.startsWith('plain:') ? raw.slice(6) : raw;
      const cryptoKey = await resolveWebCryptoKey();
      const migrated = cryptoKey ? await persistEncrypted(key, legacy, cryptoKey) : false;
      if (!migrated) {
        storage.removeItem(`${STORAGE_PREFIX}${key}`);
        memoryFallback.set(key, legacy);
      }
      return legacy;
    },

    async set(key: string, value: string): Promise<void> {
      const storage = getLocalStorageSafe();
      removeLegacyLocalStorageKey(storage);
      const cryptoKey = await resolveWebCryptoKey();
      if (cryptoKey) {
        const persisted = await persistEncrypted(key, value, cryptoKey);
        if (persisted) return;
      }
      // Do not persist plaintext or stale ciphertext when secure key storage is
      // unavailable; keep the credential strictly in session memory.
      storage?.removeItem(`${STORAGE_PREFIX}${key}`);
      memoryFallback.set(key, value);
    },

    async remove(key: string): Promise<void> {
      const storage = getLocalStorageSafe();
      removeLegacyLocalStorageKey(storage);
      if (storage) {
        storage.removeItem(`${STORAGE_PREFIX}${key}`);
      }
      memoryFallback.delete(key);
    },
  };
}

function buildProxiedHttpTarget(
  rawUrl: string,
  headers: Record<string, string> | undefined,
  proxyHttpPrefix: string,
  useProxy: boolean,
): { fetchUrl: string; fetchHeaders: Record<string, string> } {
  // Always enforce hard security red-line before touching network.
  const safe = assertSafeBaseUrl(rawUrl, { allowWs: false });
  const parsed = new URL(rawUrl);
  const fetchHeaders: Record<string, string> = { ...(headers || {}) };

  if (!useProxy) {
    // A browser fetch cannot pin the DNS answer, so a :3001 domain is refused.
    assertDnsIndependentTarget(rawUrl, { allowWs: false });
    return { fetchUrl: parsed.toString(), fetchHeaders };
  }

  const normalizedPrefix = proxyHttpPrefix.replace(/\/+$/, '');
  const fetchUrl = `${normalizedPrefix}${parsed.pathname}${parsed.search}`;
  // The fetch target must stay on the current origin; the Node proxy performs
  // the paired-origin + DNS check on the upstream side.
  if (typeof window !== 'undefined' && window.location?.origin) {
    const resolved = new URL(fetchUrl, window.location.origin);
    if (resolved.origin !== window.location.origin) {
      throw new Error('代理请求路径试图离开当前应用 origin，已拒绝。');
    }
  }
  fetchHeaders['X-AO-Target-Base'] = safe.origin;
  fetchHeaders['X-AO-Target-Origin'] = safe.origin;
  return { fetchUrl, fetchHeaders };
}

function pickFilesFromBrowser(options: {
  accept: string;
  multiple: boolean;
  maxCount?: number;
}): Promise<PickedFile[]> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve([]);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = options.accept;
    input.multiple = options.multiple;
    input.style.display = 'none';

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener('change', async () => {
      const selected = Array.from(input.files || []);
      const limited =
        options.maxCount && options.maxCount > 0
          ? selected.slice(0, options.maxCount)
          : selected;
      const results: PickedFile[] = [];
      for (const file of limited) {
        const buffer = await file.arrayBuffer();
        results.push({
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          dataBase64: bytesToBase64(new Uint8Array(buffer)),
        });
      }
      cleanup();
      resolve(results);
    });

    input.addEventListener('cancel', () => {
      cleanup();
      resolve([]);
    });

    document.body.appendChild(input);
    input.click();
  });
}

type BrowserSpeechRecognitionCtor = new () => {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: {
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
  }) => void) | null;
  onerror: ((event: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function createWebPlatformBridge(options: WebBridgeOptions = {}): PlatformBridge {
  const proxyHttpPrefix = options.proxyHttpPrefix ?? DEFAULT_PROXY_HTTP_PREFIX;
  const proxyWsPath = options.proxyWsPath ?? DEFAULT_PROXY_WS_PATH;
  const useProxy = options.useProxy ?? true;

  const backHandlers = new Set<() => boolean>();
  const speechCtor = getSpeechRecognitionCtor();

  return {
    platform: 'web',
    capabilities: {
      nativeTransport: false,
      qrScanner: false,
      speechRecognition: Boolean(speechCtor),
      haptics: typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function',
      hardwareSecureStore: false,
      localNotifications: typeof Notification !== 'undefined',
    },

    secureStorage: createWebSecureStorage(),

    transport: {
      async request(req: BridgeHttpRequest): Promise<BridgeHttpResponse> {
        const { fetchUrl, fetchHeaders } = buildProxiedHttpTarget(
          req.url,
          req.headers,
          proxyHttpPrefix,
          useProxy,
        );

        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (req.timeoutMs && req.timeoutMs > 0) {
          timer = setTimeout(() => controller.abort(), req.timeoutMs);
        }

        let body: BodyInit | undefined;
        if (req.bodyBase64 !== undefined) {
          body = base64ToBytes(req.bodyBase64);
        } else if (req.body !== undefined) {
          body = req.body;
        }

        try {
          const response = await fetch(fetchUrl, {
            method: req.method,
            headers: fetchHeaders,
            body,
            signal: controller.signal,
            credentials: 'same-origin',
            cache: 'no-store',
            // Never follow a redirect blindly: the next hop could be a
            // forbidden target and browser-controlled redirects bypass the
            // proxy's per-hop policy.
            redirect: 'manual',
          });

          if (response.type === 'opaqueredirect' || response.status === 0) {
            throw new Error('服务端返回了重定向；安全策略已阻止自动跟随（请让服务端直接返回最终地址）。');
          }

          const resHeaders = headersToRecord(response.headers);
          if (req.responseType === 'base64') {
            const buf = await response.arrayBuffer();
            return {
              status: response.status,
              statusText: response.statusText,
              headers: resHeaders,
              bodyBase64: bytesToBase64(new Uint8Array(buf)),
            };
          }

          const bodyText = await response.text();
          return {
            status: response.status,
            statusText: response.statusText,
            headers: resHeaders,
            bodyText,
          };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      },

      async openEventStream(
        req: BridgeStreamRequest,
        handlers: BridgeStreamHandlers,
      ): Promise<BridgeHandle> {
        const { fetchUrl, fetchHeaders } = buildProxiedHttpTarget(
          req.url,
          { Accept: 'text/event-stream', ...(req.headers || {}) },
          proxyHttpPrefix,
          useProxy,
        );

        const controller = new AbortController();
        let closed = false;

        const close = () => {
          if (closed) return;
          closed = true;
          controller.abort();
        };

        void (async () => {
          try {
            const res = await fetch(fetchUrl, {
              method: 'GET',
              headers: fetchHeaders,
              signal: controller.signal,
              credentials: 'same-origin',
              cache: 'no-store',
              redirect: 'manual',
            });

            if (res.type === 'opaqueredirect' || res.status === 0) {
              handlers.onError({
                message: '服务端返回了重定向；安全策略已阻止自动跟随。',
              });
              handlers.onClose();
              return;
            }

            const readBoundedSnippet = async (
              response: Response,
              maxBytes: number,
              timeoutMs: number,
            ): Promise<string> => {
              const body = response.body;
              if (!body || typeof body.getReader !== 'function') {
                return '';
              }
              const reader = body.getReader();
              const chunks: Uint8Array[] = [];
              let totalBytes = 0;
              let timedOut = false;
              let timer: ReturnType<typeof setTimeout> | undefined;
              let resolveStop!: () => void;
              const stopPromise = new Promise<{ value: undefined; done: true }>((resolve) => {
                resolveStop = () => resolve({ value: undefined, done: true });
              });

              const onAbort = () => {
                void reader.cancel().catch(() => {});
                resolveStop();
              };
              controller.signal.addEventListener('abort', onAbort, { once: true });

              try {
                if (timeoutMs > 0) {
                  timer = setTimeout(() => {
                    timedOut = true;
                    void reader.cancel().catch(() => {});
                    resolveStop();
                  }, timeoutMs);
                }
                while (!closed && !timedOut && totalBytes < maxBytes) {
                  const { value, done } = await Promise.race([reader.read(), stopPromise]);
                  if (done || !value) break;
                  if (value.byteLength === 0) continue;
                  const remaining = maxBytes - totalBytes;
                  const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
                  chunks.push(slice);
                  totalBytes += slice.byteLength;
                  if (totalBytes >= maxBytes) break;
                }
              } catch {
                // Ignore read/cancel errors on rejected response streams
              } finally {
                if (timer !== undefined) clearTimeout(timer);
                controller.signal.removeEventListener('abort', onAbort);
                try {
                  await reader.cancel();
                } catch {
                  // Ignore cancel errors
                }
                try {
                  reader.releaseLock();
                } catch {
                  // Ignore lock release errors
                }
              }

              if (totalBytes === 0) return '';
              const merged = new Uint8Array(totalBytes);
              let offset = 0;
              for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
              }
              return new TextDecoder('utf-8').decode(merged);
            };

            const resHeaders = headersToRecord(res.headers);
            if (!res.ok) {
              const text =
                res.body && typeof res.body.getReader === 'function'
                  ? await readBoundedSnippet(res, 4096, 250)
                  : await res.text().catch(() => '');
              controller.abort();
              handlers.onError({
                status: res.status,
                message: text || `SSE stream failed with HTTP ${res.status}`,
              });
              handlers.onClose();
              return;
            }

            // P1-04 & N01: verify the 2xx response is actually an SSE stream so HTML error
            // pages or proxy interstitials are rejected instead of being treated as open.
            // NEVER call unbounded `await res.text()`; read at most a strict 512 B snippet
            // incrementally and immediately cancel/abort the stream.
            const rawContentType = resHeaders['content-type'] ?? '';
            const mediaType = rawContentType.split(';', 1)[0].trim().toLowerCase();
            if (mediaType !== 'text/event-stream') {
              const snippet = await readBoundedSnippet(res, 512, 250);
              controller.abort();
              const cleanSnippet = snippet.trim().slice(0, 120);
              handlers.onError({
                status: res.status,
                code: 'SSE_INVALID_CONTENT_TYPE',
                message:
                  `SSE 响应 Content-Type 无效（期望 text/event-stream，实际 "${rawContentType || '缺失'}"）` +
                  (cleanSnippet ? `：${cleanSnippet}` : ''),
              });
              handlers.onClose();
              return;
            }

            handlers.onOpen?.({ status: res.status, headers: resHeaders });

            const reader = res.body?.getReader();
            if (!reader) {
              handlers.onClose();
              return;
            }

            const decoder = new TextDecoder('utf-8');
            while (!closed) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                handlers.onChunk(decoder.decode(value, { stream: true }));
              }
            }
            const tail = decoder.decode();
            if (tail) handlers.onChunk(tail);
            if (!closed) {
              handlers.onClose();
            }
          } catch (err) {
            if (!closed) {
              handlers.onError({
                message: err instanceof Error ? err.message : String(err),
              });
              handlers.onClose();
            }
          }
        })();

        return { close };
      },

      async openWebSocket(
        req: BridgeWsRequest,
        handlers: BridgeWsHandlers,
      ): Promise<BridgeWsHandle> {
        assertSafeBaseUrl(req.url, { allowWs: true });

        let wsUrl = req.url;
        const protocols: string[] = [];
        const willProxy = useProxy && typeof window !== 'undefined' && Boolean(window.location);

        if (!willProxy) {
          // Browser-direct WebSocket cannot pin the DNS answer for a :3001 domain.
          assertDnsIndependentTarget(req.url, { allowWs: true });
        }

        if (willProxy && typeof window !== 'undefined' && window.location) {
          const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const params = new URLSearchParams({ target: req.url });

          const headers = req.headers || {};
          const authEntry = Object.entries(headers).find(
            ([k]) => k.toLowerCase() === 'authorization',
          );
          if (authEntry && authEntry[1].toLowerCase().startsWith('bearer ')) {
            const token = authEntry[1].slice(7).trim();
            if (token) {
              protocols.push(`ao-bearer.${encodeURIComponent(token)}`);
            }
          }
          const hostIdEntry = Object.entries(headers).find(
            ([k]) => k.toLowerCase() === 'x-ao-expected-host-id',
          );
          if (hostIdEntry && hostIdEntry[1]) {
            params.set('hostId', hostIdEntry[1]);
          }

          wsUrl = `${wsProto}//${window.location.host}${proxyWsPath}?${params.toString()}`;
        }

        const ws =
          protocols.length > 0 ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
        if (req.binaryType) {
          ws.binaryType = req.binaryType;
        }

        ws.addEventListener('open', () => handlers.onOpen());
        ws.addEventListener('message', (event) => {
          if (typeof event.data === 'string') {
            handlers.onMessageText?.(event.data);
          } else if (event.data instanceof ArrayBuffer) {
            handlers.onMessageBinaryBase64?.(bytesToBase64(new Uint8Array(event.data)));
          }
        });
        ws.addEventListener('error', () => handlers.onError('WebSocket connection error'));
        ws.addEventListener('close', (ev) => handlers.onClose(ev.code, ev.reason));

        return {
          close() {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close();
            }
          },
          sendText(text: string) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(text);
            }
          },
          sendBinaryBase64(b64: string) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(base64ToBytes(b64));
            }
          },
        };
      },
    },

    scanner: {
      async scanQR() {
        return { ok: false, reason: 'unsupported' };
      },
    },

    picker: {
      pickImages(opts) {
        return pickFilesFromBrowser({
          accept: 'image/*',
          multiple: (opts?.maxCount ?? 1) > 1,
          maxCount: opts?.maxCount,
        });
      },
      pickDocuments(opts) {
        return pickFilesFromBrowser({
          accept: opts?.accept?.length ? opts.accept.join(',') : '*/*',
          multiple: (opts?.maxCount ?? 1) > 1,
          maxCount: opts?.maxCount,
        });
      },
      async saveOrShareFile(input) {
        const bytes = base64ToBytes(input.dataBase64);
        const blob = new Blob([bytes], { type: input.mimeType });
        const url = URL.createObjectURL(blob);
        try {
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = input.filename;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      },
    },

    haptics: {
      impact(style) {
        if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
        const duration = style === 'heavy' ? 28 : style === 'medium' ? 16 : 8;
        navigator.vibrate(duration);
      },
      notification(type) {
        if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
        if (type === 'success') navigator.vibrate([12, 40, 18]);
        else if (type === 'warning') navigator.vibrate([18, 50, 18]);
        else navigator.vibrate([25, 40, 25, 40, 25]);
      },
    },

    voice: {
      async start(voiceOpts, handlers) {
        const Ctor = getSpeechRecognitionCtor();
        if (!Ctor) {
          handlers.onError('unsupported', '当前浏览器不支持 Web Speech API 语音输入');
          handlers.onEnd();
          return { close() {} };
        }
        const recognition = new Ctor();
        recognition.lang = voiceOpts.lang || 'zh-CN';
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.onresult = (event) => {
          let partial = '';
          let finalText = '';
          for (let i = 0; i < event.results.length; i++) {
            const res = event.results[i];
            if (res.isFinal) finalText += res[0].transcript;
            else partial += res[0].transcript;
          }
          if (partial) handlers.onPartial(partial);
          if (finalText) handlers.onFinal(finalText);
        };
        recognition.onerror = (ev) => {
          handlers.onError(ev.error || 'speech_error', ev.message || ev.error || '语音识别出错');
        };
        recognition.onend = () => handlers.onEnd();
        recognition.start();
        return {
          close() {
            try {
              recognition.stop();
            } catch {
              // ignore
            }
          },
        };
      },
    },

    clipboard: {
      async readText() {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          return navigator.clipboard.readText();
        }
        return '';
      },
      async writeText(text: string) {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            return;
          } catch {
            // Fall through to execCommand on non-HTTPS LAN pages
          }
        }
        if (typeof document !== 'undefined') {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          document.execCommand('copy');
          textarea.remove();
        }
      },
    },

    async openExternalUrl(url: string) {
      // Apply the same :3001 red-line as every in-app transport before handing
      // the URL to the system browser.
      const safeUrl = assertSafeExternalUrl(url);
      if (typeof window !== 'undefined') {
        window.open(safeUrl, '_blank', 'noopener,noreferrer');
      }
    },

    system: {
      onBackPress(handler) {
        backHandlers.add(handler);
        const onKeyDown = (ev: KeyboardEvent) => {
          if (ev.key === 'Escape') {
            for (const fn of Array.from(backHandlers).reverse()) {
              if (fn()) {
                ev.preventDefault();
                break;
              }
            }
          }
        };
        if (typeof window !== 'undefined') {
          window.addEventListener('keydown', onKeyDown);
        }
        return () => {
          backHandlers.delete(handler);
          if (typeof window !== 'undefined') {
            window.removeEventListener('keydown', onKeyDown);
          }
        };
      },

      onInsetsChange(handler) {
        if (typeof window === 'undefined' || !window.visualViewport) {
          return () => {};
        }
        const vv = window.visualViewport;
        const notify = () => {
          const kbHeight = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
          const insets: SystemInsets = {
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            keyboardHeight: kbHeight,
          };
          document.documentElement.style.setProperty('--kb-height', `${kbHeight}px`);
          handler(insets);
        };
        vv.addEventListener('resize', notify);
        vv.addEventListener('scroll', notify);
        notify();
        return () => {
          vv.removeEventListener('resize', notify);
          vv.removeEventListener('scroll', notify);
        };
      },

      setSystemBars(style) {
        if (typeof document === 'undefined') return;
        let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        if (!meta) {
          meta = document.createElement('meta');
          meta.name = 'theme-color';
          document.head.appendChild(meta);
        }
        meta.content = style.backgroundColor;
        document.documentElement.style.colorScheme = style.theme;
      },

      onNetworkChange(handler) {
        if (typeof window === 'undefined') return () => {};
        const emit = () => {
          const nav = navigator as Navigator & {
            connection?: { type?: string; addEventListener?: (e: string, cb: () => void) => void; removeEventListener?: (e: string, cb: () => void) => void };
          };
          const rawType = nav.connection?.type;
          const type: HarmonyNetworkType = !navigator.onLine
            ? 'none'
            : rawType === 'wifi' || rawType === 'cellular' || rawType === 'ethernet' || rawType === 'vpn'
              ? rawType
              : 'unknown';
          handler({ connected: navigator.onLine, type });
        };
        window.addEventListener('online', emit);
        window.addEventListener('offline', emit);
        return () => {
          window.removeEventListener('online', emit);
          window.removeEventListener('offline', emit);
        };
      },

      onAppLifecycle(handler) {
        if (typeof document === 'undefined') return () => {};
        const onVisibility = () => {
          handler(document.visibilityState === 'visible' ? 'foreground' : 'background');
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => document.removeEventListener('visibilitychange', onVisibility);
      },

      onDeepLink(handler) {
        if (typeof window === 'undefined') return () => {};
        const check = () => {
          const href = window.location.href;
          if (href.includes('aomobile://pair') || window.location.hash.includes('pair=')) {
            handler(href);
          }
        };
        window.addEventListener('hashchange', check);
        return () => window.removeEventListener('hashchange', check);
      },

      async showLocalNotification(input) {
        if (typeof Notification === 'undefined') return;
        if (Notification.permission === 'granted') {
          new Notification(input.title, { body: input.body, tag: input.id });
        }
      },
    },

    push: {
      async getStatus() {
        const notificationEnabled =
          typeof Notification !== 'undefined' && Notification.permission === 'granted';
        return {
          supported: false,
          configured: false,
          notificationEnabled,
          token: null,
          tokenPreview: null,
          errorCode: 'WEB_UNSUPPORTED',
          message:
            '当前为 Web 浏览器运行时，Huawei Push Kit 仅在 HarmonyOS HAP 客户端可用；PC 离线提醒可直接使用借船通道（飞书/企业微信/钉钉）。',
          updatedAt: null,
        };
      },

      async requestPermission() {
        if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
          return {
            granted: false,
            notificationEnabled: false,
            errorCode: 'WEB_UNSUPPORTED',
            message: '当前浏览器环境不支持通知权限申请。',
          };
        }
        try {
          const result = await Notification.requestPermission();
          const granted = result === 'granted';
          return {
            granted,
            notificationEnabled: granted,
            errorCode: granted ? null : 'PERMISSION_DENIED',
            message: granted ? '浏览器通知权限已授予。' : '浏览器通知权限未授予。',
          };
        } catch (err) {
          return {
            granted: false,
            notificationEnabled: false,
            errorCode: 'PERMISSION_ERROR',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },

      async getToken() {
        const notificationEnabled =
          typeof Notification !== 'undefined' && Notification.permission === 'granted';
        return {
          ok: false,
          supported: false,
          configured: false,
          notificationEnabled,
          token: null,
          tokenPreview: null,
          errorCode: 'WEB_UNSUPPORTED',
          message: 'Web 浏览器不支持获取华为 Push Token，请在 HarmonyOS 客户端中操作。',
          updatedAt: null,
        };
      },
    },
  };
}
