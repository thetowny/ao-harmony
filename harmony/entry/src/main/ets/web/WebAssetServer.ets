import { resourceManager } from '@kit.LocalizationKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SecurityGuard, TRUSTED_APP_WEB_ORIGIN } from '../bridge/SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOWebAssets';
const RAWFILE_WEB_ROOT: string = 'web/';

/**
 * Serves the Vite production bundle from `resources/rawfile/web/` behind a stable
 * virtual HTTPS origin (`https://app.ao-harmony.local`).
 *
 * Why this exists:
 *   ArkWeb loads `$rawfile('web/index.html')` under `resource://rawfile/...`, which
 *   has an opaque `null` origin. Chromium refuses to load `<script type="module">`
 *   and `<link rel="stylesheet" crossorigin>` from that scheme:
 *   "Cross origin requests are only supported for protocol schemes: ..., http, https".
 *   The Vite entry chunk therefore never executes and the React root stays empty
 *   (a pure black screen, additionally reported by ArkWeb's BlankScreenDetector).
 *
 * Intercepting an https URL and serving the same bytes from rawfile keeps the
 * application fully offline while giving every asset a real, same-origin https URL.
 */
export class WebAssetServer {
  private readonly resourceManager: resourceManager.ResourceManager;

  constructor(resourceManager: resourceManager.ResourceManager) {
    this.resourceManager = resourceManager;
  }

  /**
   * Returns a synthetic response for the virtual AO origin, or null to let ArkWeb
   * handle any unrelated request (external preview iframes, data/blob URLs, ...).
   */
  handleRequest(request: WebResourceRequest): WebResourceResponse | null {
    const requestUrl: string = request.getRequestUrl();
    if (requestUrl.length === 0 || !requestUrl.startsWith(TRUSTED_APP_WEB_ORIGIN)) {
      return null;
    }

    const method: string = (request.getRequestMethod() || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return WebAssetServer.createTextResponse(405, 'Method Not Allowed', 'text/plain', 'GET, HEAD');
    }

    const assetPath: string | null = WebAssetServer.resolveAssetPath(requestUrl);
    if (assetPath === null) {
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Rejected virtual web path: %{public}s',
        SecurityGuard.redactUrlForLog(requestUrl)
      );
      return WebAssetServer.createTextResponse(400, 'Bad Request', 'text/plain', undefined);
    }

    const mimeType: string = WebAssetServer.resolveMimeType(assetPath);
    const isDocument: boolean = mimeType === 'text/html';
    const isHashedAsset: boolean = assetPath.startsWith('assets/') && !isDocument;
    const cacheControl: string = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache, no-store, must-revalidate';

    let data: Uint8Array;
    try {
      data = this.resourceManager.getRawFileContentSync(RAWFILE_WEB_ROOT + assetPath);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.error(
        LOG_DOMAIN,
        LOG_TAG,
        'Rawfile asset missing: %{public}s (%{public}s)',
        assetPath,
        bizErr?.message || String(err)
      );
      return WebAssetServer.createTextResponse(404, 'Not Found', 'text/plain', undefined);
    }

    const rawBuffer: ArrayBuffer = data.buffer as ArrayBuffer;
    const body: ArrayBuffer = method === 'HEAD'
      ? new ArrayBuffer(0)
      : rawBuffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const response: WebResourceResponse = new WebResourceResponse();
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    response.setResponseMimeType(mimeType);
    response.setResponseEncoding('utf-8');
    response.setResponseData(body);
    response.setResponseHeader(WebAssetServer.buildHeaders(cacheControl));
    response.setResponseIsReady(true);

    if (isDocument) {
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'Served document %{public}s (%{public}d bytes)',
        assetPath,
        data.byteLength
      );
    } else {
      hilog.debug(
        LOG_DOMAIN,
        LOG_TAG,
        'Served %{public}s (%{public}s, %{public}d bytes)',
        assetPath,
        mimeType,
        data.byteLength
      );
    }
    return response;
  }

  /**
   * Maps `https://app.ao-harmony.local/<path>` to a rawfile-relative path.
   * Returns null for any origin mismatch or traversal attempt.
   */
  static resolveAssetPath(requestUrl: string): string | null {
    const prefix: string = `${TRUSTED_APP_WEB_ORIGIN}/`;
    if (requestUrl === TRUSTED_APP_WEB_ORIGIN) {
      return 'index.html';
    }
    if (!requestUrl.startsWith(prefix)) {
      return null;
    }

    let path: string = requestUrl.substring(prefix.length);
    const hashIndex: number = path.indexOf('#');
    if (hashIndex >= 0) {
      path = path.substring(0, hashIndex);
    }
    const queryIndex: number = path.indexOf('?');
    if (queryIndex >= 0) {
      path = path.substring(0, queryIndex);
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return null;
    }
    if (decoded.length === 0) {
      return 'index.html';
    }
    if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
      return null;
    }
    while (decoded.startsWith('/')) {
      decoded = decoded.substring(1);
    }
    if (decoded.length === 0) {
      return 'index.html';
    }
    if (decoded.includes('//')) {
      return null;
    }
    return decoded;
  }

  static resolveMimeType(assetPath: string): string {
    const lower: string = assetPath.toLowerCase();
    if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      return 'text/html';
    }
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
      return 'text/javascript';
    }
    if (lower.endsWith('.css')) {
      return 'text/css';
    }
    if (lower.endsWith('.json')) {
      return 'application/json';
    }
    if (lower.endsWith('.svg')) {
      return 'image/svg+xml';
    }
    if (lower.endsWith('.png')) {
      return 'image/png';
    }
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (lower.endsWith('.webp')) {
      return 'image/webp';
    }
    if (lower.endsWith('.gif')) {
      return 'image/gif';
    }
    if (lower.endsWith('.ico')) {
      return 'image/x-icon';
    }
    if (lower.endsWith('.woff2')) {
      return 'font/woff2';
    }
    if (lower.endsWith('.woff')) {
      return 'font/woff';
    }
    if (lower.endsWith('.ttf')) {
      return 'font/ttf';
    }
    if (lower.endsWith('.otf')) {
      return 'font/otf';
    }
    if (lower.endsWith('.wasm')) {
      return 'application/wasm';
    }
    if (lower.endsWith('.txt') || lower.endsWith('.map')) {
      return 'text/plain';
    }
    return 'application/octet-stream';
  }

  private static buildHeaders(cacheControl: string): Array<Header> {
    const headers: Array<Header> = [
      {
        headerKey: 'Access-Control-Allow-Origin',
        headerValue: TRUSTED_APP_WEB_ORIGIN
      },
      {
        headerKey: 'Cache-Control',
        headerValue: cacheControl
      },
      {
        headerKey: 'X-Content-Type-Options',
        headerValue: 'nosniff'
      }
    ];
    return headers;
  }

  /**
   * Synthetic inert response returned by the WebView request interceptor when a
   * sub-resource targets a forbidden :3001 address.
   */
  static createBlockedResponse(): WebResourceResponse {
    const response: WebResourceResponse = new WebResourceResponse();
    response.setResponseCode(403);
    response.setReasonMessage('Forbidden');
    response.setResponseMimeType('text/plain');
    response.setResponseEncoding('utf-8');
    response.setResponseData('403 Forbidden');
    const headers: Array<Header> = [
      {
        headerKey: 'Cache-Control',
        headerValue: 'no-store'
      },
      {
        headerKey: 'X-Content-Type-Options',
        headerValue: 'nosniff'
      },
      {
        headerKey: 'Content-Security-Policy',
        headerValue: "sandbox; default-src 'none'"
      }
    ];
    response.setResponseHeader(headers);
    response.setResponseIsReady(true);
    return response;
  }

  private static createTextResponse(
    statusCode: number,
    reason: string,
    mimeType: string,
    allow: string | undefined
  ): WebResourceResponse {
    const response: WebResourceResponse = new WebResourceResponse();
    response.setResponseCode(statusCode);
    response.setReasonMessage(reason);
    response.setResponseMimeType(mimeType);
    response.setResponseEncoding('utf-8');
    response.setResponseData(`${statusCode} ${reason}`);
    const headers: Array<Header> = [
      {
        headerKey: 'Access-Control-Allow-Origin',
        headerValue: TRUSTED_APP_WEB_ORIGIN
      },
      {
        headerKey: 'Cache-Control',
        headerValue: 'no-store'
      }
    ];
    if (allow !== undefined) {
      headers.push({ headerKey: 'Allow', headerValue: allow });
    }
    response.setResponseHeader(headers);
    response.setResponseIsReady(true);
    return response;
  }
}
