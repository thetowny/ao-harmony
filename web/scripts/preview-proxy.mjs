#!/usr/bin/env node
/**
 * 轻量同源预览与反向代理服务器（零第三方依赖，用于手机/桌面浏览器自测构建后的 web/dist）
 *
 * 用法：
 *   node scripts/preview-proxy.mjs [--host 0.0.0.0] [--port 4173] [--dir dist] [--insecure]
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  attachAoWsProxy,
  createAoHttpProxyMiddleware,
  PROXY_HTTP_PREFIX,
} from '../server/aoProxyCore.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_ROOT = path.resolve(__dirname, '..');

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

export class PreviewHttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'PreviewHttpError';
    this.statusCode = statusCode;
  }
}

export function parseArgs(argv) {
  const opts = {
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 4173),
    dir: path.resolve(WEB_ROOT, 'dist'),
    insecure: process.env.AO_PROXY_INSECURE === '1',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--dir' && argv[i + 1]) opts.dir = path.resolve(WEB_ROOT, argv[++i]);
    else if (arg === '--insecure') opts.insecure = true;
  }
  return opts;
}

function assertInsideRoot(rootReal, target) {
  const rel = path.relative(rootReal, target);
  if (rel === '') return;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new PreviewHttpError(403, 'Forbidden');
  }
}

function decodePathname(rawPathname) {
  try {
    return decodeURIComponent(rawPathname);
  } catch {
    throw new PreviewHttpError(400, 'Bad Request: malformed percent-encoding');
  }
}

/**
 * Maps a URL pathname to a real file inside `distDir`.
 *
 * Uses realpath + path.relative (never a string prefix) so sibling directories
 * such as `dist-evil/` and symlinks that escape the root are rejected.
 */
export function resolveStaticFile(distDir, rawPathname) {
  let rootReal;
  try {
    rootReal = fs.realpathSync(distDir);
  } catch {
    throw new PreviewHttpError(404, 'dist directory not found. Run `npm run build` first.');
  }

  const pathname = decodePathname(rawPathname || '/');
  if (pathname.includes('\0')) {
    throw new PreviewHttpError(400, 'Bad Request: NUL byte in path');
  }

  const relative = pathname === '/' || pathname === '' ? '/index.html' : pathname;
  const candidate = path.resolve(rootReal, `.${relative}`);
  assertInsideRoot(rootReal, candidate);

  let filePath = candidate;
  let stat = null;
  try {
    stat = fs.statSync(candidate);
  } catch {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    // SPA fallback, but only to the real index.html inside the root.
    filePath = path.join(rootReal, 'index.html');
  }

  let realFile;
  try {
    realFile = fs.realpathSync(filePath);
  } catch {
    throw new PreviewHttpError(404, 'Not Found');
  }
  assertInsideRoot(rootReal, realFile);

  let realStat;
  try {
    realStat = fs.statSync(realFile);
  } catch {
    throw new PreviewHttpError(404, 'Not Found');
  }
  if (!realStat.isFile()) {
    throw new PreviewHttpError(404, 'Not Found');
  }
  return realFile;
}

export function serveStaticFile(distDir, req, res) {
  try {
    // Use the raw request target: `new URL()` normalizes `%2e%2e` dot segments
    // before `decodeURIComponent`, which would erase the traversal evidence.
    const rawUrl = req.url || '/';
    const queryIndex = rawUrl.indexOf('?');
    const hashIndex = rawUrl.indexOf('#');
    let cut = rawUrl.length;
    if (queryIndex >= 0 && queryIndex < cut) cut = queryIndex;
    if (hashIndex >= 0 && hashIndex < cut) cut = hashIndex;
    const rawPathname = rawUrl.slice(0, cut) || '/';

    const filePath = resolveStaticFile(distDir, rawPathname);
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const stat = fs.statSync(filePath);

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });

    if ((req.method || 'GET').toUpperCase() === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Internal Server Error: ${err.message}`);
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  } catch (err) {
    const status =
      err instanceof PreviewHttpError
        ? err.statusCode
        : err && err.code === 'ENOENT'
          ? 404
          : 500;
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(status === 500 ? 'Internal Server Error' : err.message);
    } else {
      res.end();
    }
  }
}

/**
 * Builds the preview HTTP server without starting it (used by tests and the CLI).
 */
export function createPreviewServer({ dir, insecure = false } = {}) {
  const distDir = dir || path.resolve(WEB_ROOT, 'dist');
  const proxyMiddleware = createAoHttpProxyMiddleware({ insecure });
  const server = http.createServer((req, res) => {
    try {
      if ((req.url || '').startsWith(PROXY_HTTP_PREFIX)) {
        proxyMiddleware(req, res, () => {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
        });
        return;
      }
      serveStaticFile(distDir, req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Server Error');
      } else {
        res.end();
      }
    }
  });
  attachAoWsProxy(server, { insecure });
  return server;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  const opts = parseArgs(process.argv.slice(2));
  const server = createPreviewServer({ dir: opts.dir, insecure: opts.insecure });
  server.listen(opts.port, opts.host, () => {
    console.log(`[ao-harmony preview-proxy] serving ${opts.dir}`);
    console.log(
      `[ao-harmony preview-proxy] http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}/`,
    );
    console.log(`[ao-harmony preview-proxy] HTTP/SSE proxy: ${PROXY_HTTP_PREFIX}/* | WS proxy: /__ao_ws__`);
  });
}
