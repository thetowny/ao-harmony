#!/usr/bin/env node
/**
 * AO 鸿蒙客户端（ao-harmony）M0 契约验证与移动监听实测脚本
 *
 * 零外部依赖，仅使用 Node.js 内置模块（建议 Node.js >= 20）。
 * 兼容局域网 HTTP 移动监听（如 http://<lan-ip>:3011）与自定义 HTTPS 外网域名
 * （Cloudflare Tunnel / Tailscale / 自建反代）。
 *
 * 最高安全红线：
 * 严禁访问无鉴权桌面主监听 127.0.0.1:3001 / localhost:3001 / [::1]:3001
 * （及 127.x.x.x / ::ffff:127.0.0.1 / 0.0.0.0 / [::] 的 3001 端口）。
 */

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import process from 'node:process';

const DEFAULT_ORIGIN = 'https://ao-harmony.local';
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_SSE_SECONDS = 5;
const DEFAULT_DEVICE_NAME = 'ao-harmony-m0-probe';
const DEFAULT_PLATFORM = 'harmonyos';
const DEFAULT_WRITE_TEXT = '[ao-harmony M0 probe] contract verification ping';
const BLOCKED_DESKTOP_PORT = '3001';

function printHelp() {
  console.log(`AO 鸿蒙客户端 M0 契约验证脚本 (verify-m0-contract.mjs)

用法:
  node scripts/verify-m0-contract.mjs --base-url <URL> --probe [选项]
  node scripts/verify-m0-contract.mjs --base-url <URL> --pairing-code <CODE> [选项]
  node scripts/verify-m0-contract.mjs --base-url <URL> --token <BEARER_TOKEN> [选项]

必填参数:
  --base-url <url>          目标移动监听地址，例如 http://192.168.1.100:3011 或 https://ao.example.com
                            [安全红线] 禁止指向 127.0.0.1:3001 / localhost:3001 / [::1]:3001

运行模式:
  --probe                   无鉴权探测模式：仅调用 GET /api/v1/identity，并模拟浏览器
                            发送 Origin 头与 OPTIONS 预检请求，检测 CORS 响应头
  --pairing-code <code>     完整联调模式：使用一次性配对码（或配对密码）调用
                            POST /api/v1/remote-host/devices 换取设备 bearer token 后跑全链路
                            (也可通过环境变量 AO_PAIRING_CODE 传入)
  --token <bearer>          完整联调模式：直接使用已有设备 bearer token 跑全链路
                            (也可通过环境变量 AO_BEARER_TOKEN 传入)

可选参数:
  --origin <origin>         CORS 探测使用的浏览器 Origin 头 (默认: ${DEFAULT_ORIGIN})
  --device-name <name>      配对时上报的设备名 (默认: ${DEFAULT_DEVICE_NAME})
  --platform <platform>     配对时上报的平台标识 (默认: ${DEFAULT_PLATFORM})
  --session <sessionId>     指定要读取详情/对话的 sessionId (默认自动挑选第一个会话)
  --write-session <id>      显式指定允许发送安全测试消息的 sessionId（不传则绝不写入消息）
  --write-text <text>       配合 --write-session 发送的测试文本
  --sse-seconds <sec>       主事件流 GET /api/v1/events 订阅秒数 (默认: ${DEFAULT_SSE_SECONDS})
  --ws-path <path>          指定终端 WebSocket 握手探测路径 (默认依次探测 /mux、/ws/mux 与 /api/v1/ws/mux)
  --timeout-ms <ms>         单次 HTTP 请求超时毫秒数 (默认: ${DEFAULT_TIMEOUT_MS})
  --insecure                允许自签名 HTTPS 证书（仅限测试自定义反代，默认关闭）
  --list-lan                列出本机非回环 IPv4 地址并退出
  -h, --help                显示本帮助信息

示例:
  # 1. 仅探测局域网移动监听与 CORS
  node scripts/verify-m0-contract.mjs --base-url http://192.168.1.100:3011 --probe

  # 2. 使用一次性配对码走完整只读联调（HTTPS 外网域名）
  node scripts/verify-m0-contract.mjs --base-url https://ao.example.com --pairing-code <CODE>

  # 3. 使用已有 token 联调并向指定测试会话发送一条验证消息
  node scripts/verify-m0-contract.mjs --base-url http://192.168.1.100:3011 --token <TOKEN> --write-session my-test-1
`);
}

function listNonLoopbackIPv4() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        result.push({ name, address: entry.address, netmask: entry.netmask });
      }
    }
  }
  return result;
}

function parseArgs(argv) {
  const opts = {
    baseUrl: '',
    probe: false,
    pairingCode: process.env.AO_PAIRING_CODE || '',
    token: process.env.AO_BEARER_TOKEN || '',
    origin: DEFAULT_ORIGIN,
    deviceName: DEFAULT_DEVICE_NAME,
    platform: DEFAULT_PLATFORM,
    sessionId: '',
    writeSessionId: '',
    writeText: DEFAULT_WRITE_TEXT,
    sseSeconds: DEFAULT_SSE_SECONDS,
    wsPath: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    insecure: false,
    listLan: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      return argv[++i];
    };

    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--list-lan':
        opts.listLan = true;
        break;
      case '--probe':
        opts.probe = true;
        break;
      case '--insecure':
        opts.insecure = true;
        break;
      case '--base-url':
        opts.baseUrl = nextValue();
        break;
      case '--pairing-code':
        opts.pairingCode = nextValue();
        break;
      case '--token':
        opts.token = nextValue();
        break;
      case '--origin':
        opts.origin = nextValue();
        break;
      case '--device-name':
        opts.deviceName = nextValue();
        break;
      case '--platform':
        opts.platform = nextValue();
        break;
      case '--session':
        opts.sessionId = nextValue();
        break;
      case '--write-session':
        opts.writeSessionId = nextValue();
        break;
      case '--write-text':
        opts.writeText = nextValue();
        break;
      case '--sse-seconds': {
        const val = Number(nextValue());
        if (!Number.isFinite(val) || val <= 0 || val > 60) {
          throw new Error('--sse-seconds 必须为 1~60 的数字');
        }
        opts.sseSeconds = val;
        break;
      }
      case '--ws-path':
        opts.wsPath = nextValue();
        break;
      case '--timeout-ms': {
        const val = Number(nextValue());
        if (!Number.isFinite(val) || val < 500 || val > 120000) {
          throw new Error('--timeout-ms 必须为 500~120000 的数字');
        }
        opts.timeoutMs = val;
        break;
      }
      default:
        throw new Error(`未知参数: ${arg}（运行 --help 查看用法）`);
    }
  }
  return opts;
}

/**
 * 脱敏展示敏感凭据，避免明文泄露。
 */
export function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '(empty)';
  const sha = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
  if (secret.length <= 10) {
    return `*** (len=${secret.length}, sha256=${sha})`;
  }
  return `${secret.slice(0, 4)}...${secret.slice(-4)} (len=${secret.length}, sha256=${sha})`;
}

function normalizeHost(hostname) {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isLoopbackOrAnyHost(hostname) {
  const h = normalizeHost(hostname);
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '0.0.0.0' ||
    h === '::'
  ) {
    return true;
  }
  // 127.0.0.0/8 (IPv4 loopback range)
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(h)) {
    return true;
  }
  // IPv4-mapped IPv6 loopback ::ffff:127.x.x.x or ::ffff:7f00:1
  if (h.startsWith('::ffff:127.') || h === '::ffff:7f00:1' || h === '::ffff:7f00:0001') {
    return true;
  }
  return false;
}

/**
 * 校验并规范化目标地址，硬性拦截无鉴权桌面主监听 127.0.0.1:3001 / localhost:3001 / [::1]:3001。
 */
export function assertSafeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 --base-url: "${rawUrl}"（示例: http://192.168.1.100:3011 或 https://ao.example.com）`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http:// 或 https:// 协议，收到: ${parsed.protocol}`);
  }

  const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if (effectivePort === BLOCKED_DESKTOP_PORT && isLoopbackOrAnyHost(parsed.hostname)) {
    const err = new Error(
      `[安全拦截] 禁止访问无鉴权桌面主监听 ${parsed.hostname}:${effectivePort}！\n` +
      `本脚本仅允许连接带鉴权的移动监听（例如局域网 http://<lan-ip>:3011 或自定义 HTTPS 外网域名）。`
    );
    err.code = 'SECURITY_BLOCKED_PRIMARY_LISTENER';
    throw err;
  }

  // 去掉尾部斜杠，保留可选路径前缀
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return {
    origin: parsed.origin,
    baseUrl: `${parsed.origin}${normalizedPath}`,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: Number(effectivePort),
    pathPrefix: normalizedPath,
  };
}

function buildUrl(target, apiPath) {
  const full = `${target.baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  // 每次构造请求 URL 再次执行安全校验，防止意外拼接绕过
  assertSafeBaseUrl(full);
  return new URL(full);
}

function extractCorsHeaders(headers) {
  const keys = [
    'access-control-allow-origin',
    'access-control-allow-methods',
    'access-control-allow-headers',
    'access-control-allow-credentials',
    'access-control-expose-headers',
    'access-control-max-age',
    'vary',
  ];
  const out = {};
  for (const k of keys) {
    if (headers[k] !== undefined) {
      out[k] = Array.isArray(headers[k]) ? headers[k].join(', ') : String(headers[k]);
    }
  }
  return out;
}

/**
 * 零依赖 HTTP/HTTPS 请求（使用 node:http / node:https，不自动跟随重定向，支持 --insecure）。
 */
function httpRequest(target, { method = 'GET', path, headers = {}, body = null, timeoutMs = DEFAULT_TIMEOUT_MS, insecure = false }) {
  return new Promise((resolve, reject) => {
    const url = buildUrl(target, path);
    const mod = url.protocol === 'https:' ? https : http;
    const payload = body !== null && body !== undefined
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : null;

    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !insecure } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? '',
            headers: res.headers,
            rawText,
            json,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`请求超时 (${timeoutMs}ms)`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => reject(err));

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * 订阅 SSE 流指定秒数，采集状态码、Content-Type 与收到的事件/注释行。
 */
function probeSseStream(target, { path, token, durationMs, timeoutMs = DEFAULT_TIMEOUT_MS, insecure = false }) {
  return new Promise((resolve, reject) => {
    const url = buildUrl(target, path);
    const mod = url.protocol === 'https:' ? https : http;
    let settled = false;
    let stopTimer = null;
    let buffer = '';
    const events = [];
    let comments = 0;
    let rawBytes = 0;
    let status = 0;
    let contentType = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (stopTimer) clearTimeout(stopTimer);
      resolve(result);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (stopTimer) clearTimeout(stopTimer);
      reject(err);
    };

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !insecure } : {}),
      },
      (res) => {
        status = res.statusCode ?? 0;
        contentType = String(res.headers['content-type'] || '');

        if (status !== 200) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            finish({
              status,
              contentType,
              events: [],
              comments: 0,
              rawBytes: chunks.reduce((n, b) => n + b.length, 0),
              errorBody: Buffer.concat(chunks).toString('utf8').slice(0, 300),
            });
          });
          return;
        }

        stopTimer = setTimeout(() => {
          req.destroy();
          finish({ status, contentType, events, comments, rawBytes });
        }, durationMs);

        res.on('data', (chunk) => {
          rawBytes += chunk.length;
          buffer += chunk.toString('utf8');
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            let eventType = 'message';
            let id = '';
            const dataLines = [];
            for (const line of lines) {
              if (line.startsWith(':')) {
                comments++;
              } else if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('id:')) {
                id = line.slice(3).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0 || id) {
              events.push({
                id,
                event: eventType,
                dataPreview: dataLines.join('\n').slice(0, 120),
              });
            }
          }
        });

        res.on('end', () => {
          finish({ status, contentType, events, comments, rawBytes, endedEarly: true });
        });
      }
    );

    const connectTimer = setTimeout(() => {
      if (!status) {
        req.destroy(Object.assign(new Error(`SSE 连接超时 (${timeoutMs}ms)`), { code: 'ETIMEDOUT' }));
      }
    }, timeoutMs);

    req.on('response', () => clearTimeout(connectTimer));
    req.on('error', (err) => {
      clearTimeout(connectTimer);
      // 主动按时长中止时忽略 ECONNRESET / aborted
      if (settled) return;
      fail(err);
    });
    req.end();
  });
}

/**
 * 探测 WebSocket Upgrade 握手（RFC 6455），确认是否返回 101 Switching Protocols 或其他状态码。
 */
function probeWebSocketHandshake(target, { path, token, timeoutMs = DEFAULT_TIMEOUT_MS, insecure = false }) {
  return new Promise((resolve) => {
    const url = buildUrl(target, path);
    const mod = url.protocol === 'https:' ? https : http;
    const wsKey = crypto.randomBytes(16).toString('base64');
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      timeout: timeoutMs,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: !insecure } : {}),
    });

    req.on('upgrade', (res, socket) => {
      const accept = res.headers['sec-websocket-accept'] || '';
      const expected = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.destroy();
      done({
        ok: true,
        upgraded: true,
        status: res.statusCode ?? 101,
        acceptValid: accept === expected,
        headers: res.headers,
      });
    });

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        done({
          ok: false,
          upgraded: false,
          status: res.statusCode ?? 0,
          statusMessage: res.statusMessage ?? '',
          bodyPreview: Buffer.concat(chunks).toString('utf8').slice(0, 160),
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, upgraded: false, status: 0, error: `握手超时 (${timeoutMs}ms)` });
    });

    req.on('error', (err) => {
      done({ ok: false, upgraded: false, status: 0, error: formatNetError(err) });
    });

    req.end();
  });
}

function formatNetError(err) {
  if (!err) return '未知错误';
  const code = err.code || err.cause?.code;
  if (code === 'ECONNREFUSED') return 'ECONNREFUSED（目标端口未监听，可能桌面端 Connect Mobile 未开启）';
  if (code === 'ETIMEDOUT') return `ETIMEDOUT（连接或响应超时）`;
  if (code === 'ENOTFOUND') return `ENOTFOUND（域名无法解析）`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${code}（网络不可达，请检查防火墙/局域网互通）`;
  if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return `${code}（自签名证书校验失败，测试环境可加 --insecure）`;
  }
  return `${code ? `${code}: ` : ''}${err.message || String(err)}`;
}

function sanitizeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function printMarkdownSummary(rows) {
  console.log('\n## M0 契约实测汇总表\n');
  console.log('| # | 检查项 | 接口 / 通道 | 结果 | HTTP / 状态 | 关键发现 |');
  console.log('|---|---|---|---|---|---|');
  rows.forEach((row, idx) => {
    console.log(
      `| ${idx + 1} | ${sanitizeMarkdownCell(row.step)} | ${sanitizeMarkdownCell(row.endpoint)} | ${row.status} | ${sanitizeMarkdownCell(row.http)} | ${sanitizeMarkdownCell(row.detail)} |`
    );
  });
  console.log('');
}

async function runProbeMode(target, opts, rows) {
  let hasFatalError = false;

  // 1. GET /api/v1/identity（免鉴权）
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/identity',
      headers: { Accept: 'application/json' },
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = res.status === 200 && res.json && typeof res.json.hostId === 'string' && typeof res.json.apiVersion === 'number';
    if (!ok) hasFatalError = true;
    const detail = ok
      ? `hostId=${res.json.hostId}, apiVersion=${res.json.apiVersion}`
      : `非预期响应: ${res.rawText.slice(0, 140) || res.statusMessage}`;
    rows.push({
      step: '主机身份探测',
      endpoint: 'GET /api/v1/identity',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${res.status} ${res.statusMessage}`.trim(),
      detail,
    });
    console.log(`[identity] ${res.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    const msg = formatNetError(err);
    rows.push({
      step: '主机身份探测',
      endpoint: 'GET /api/v1/identity',
      status: '❌ UNREACHABLE',
      http: 'NET_ERR',
      detail: msg,
    });
    console.log(`[identity] 连接失败: ${msg}`);
    // 目标不可达时无需重复等待预检超时，但仍记录 CORS 跳过说明
    rows.push({
      step: '浏览器 Origin 跨源检测',
      endpoint: `GET /api/v1/identity (Origin: ${opts.origin})`,
      status: '⏭️ SKIP',
      http: '-',
      detail: '目标监听不可达，待开启 Connect Mobile 后重测',
    });
    rows.push({
      step: 'CORS 预检检测',
      endpoint: `OPTIONS /api/v1/identity (Origin: ${opts.origin})`,
      status: '⏭️ SKIP',
      http: '-',
      detail: '目标监听不可达，待开启 Connect Mobile 后重测',
    });
    return { hasFatalError };
  }

  // 2. 模拟浏览器带 Origin 头调用 GET /api/v1/identity
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/identity',
      headers: {
        Accept: 'application/json',
        Origin: opts.origin,
      },
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const cors = extractCorsHeaders(res.headers);
    const acao = cors['access-control-allow-origin'];
    const errInfo = res.json?.code
      ? `${res.json.code}: ${res.json.message || ''}`.trim()
      : (res.rawText ? res.rawText.trim().slice(0, 100) : '');
    const detail = acao
      ? `ACAO=${acao}; Vary=${cors['vary'] || '-'}; Creds=${cors['access-control-allow-credentials'] || '-'}`
      : `无 ACAO (Vary=${cors['vary'] || '-'}${errInfo ? `; body=${errInfo}` : ''})；浏览器跨源直连会被拦截`;
    rows.push({
      step: '浏览器 Origin 跨源检测',
      endpoint: `GET /api/v1/identity`,
      status: acao ? '✅ PASS' : '⚠️ WARN',
      http: `${res.status}`,
      detail,
    });
    console.log(`[cors-get] ${res.status} -> ${detail}`);
  } catch (err) {
    rows.push({
      step: '浏览器 Origin 跨源检测',
      endpoint: 'GET /api/v1/identity',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 3. 模拟浏览器 OPTIONS 预检（携带 Authorization 与 Content-Type）
  try {
    const res = await httpRequest(target, {
      method: 'OPTIONS',
      path: '/api/v1/identity',
      headers: {
        Origin: opts.origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const cors = extractCorsHeaders(res.headers);
    const acao = cors['access-control-allow-origin'];
    const acam = cors['access-control-allow-methods'];
    const acah = cors['access-control-allow-headers'];
    const errInfo = res.json?.code
      ? `${res.json.code}: ${res.json.message || ''}`.trim()
      : (res.rawText ? res.rawText.trim().slice(0, 100) : '');
    const pass = (res.status === 200 || res.status === 204) && Boolean(acao);
    const detail = acao
      ? `ACAO=${acao}; ACAM=${acam || '-'}; ACAH=${acah || '-'}`
      : `无 CORS 预检放行头 (HTTP ${res.status}${errInfo ? `; body=${errInfo}` : ''})`;
    rows.push({
      step: 'CORS 预检 (GET+Auth)',
      endpoint: 'OPTIONS /api/v1/identity',
      status: pass ? '✅ PASS' : '⚠️ WARN',
      http: `${res.status}`,
      detail,
    });
    console.log(`[cors-preflight] ${res.status} -> ${detail}`);
  } catch (err) {
    rows.push({
      step: 'CORS 预检 (GET+Auth)',
      endpoint: 'OPTIONS /api/v1/identity',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  return { hasFatalError };
}

async function runFullMode(target, opts, rows) {
  let hasFatalError = false;
  let bearerToken = opts.token;

  // 1. GET /api/v1/identity
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/identity',
      headers: { Accept: 'application/json' },
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = res.status === 200 && res.json && typeof res.json.hostId === 'string' && typeof res.json.apiVersion === 'number';
    if (!ok) hasFatalError = true;
    const detail = ok
      ? `hostId=${res.json.hostId}, apiVersion=${res.json.apiVersion}`
      : `非预期响应: ${res.rawText.slice(0, 140)}`;
    rows.push({
      step: '主机身份校验',
      endpoint: 'GET /api/v1/identity',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${res.status}`,
      detail,
    });
    console.log(`[identity] ${res.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    rows.push({
      step: '主机身份校验',
      endpoint: 'GET /api/v1/identity',
      status: '❌ UNREACHABLE',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
    return { hasFatalError };
  }

  // 2. 若未提供 --token，则使用 --pairing-code 调 POST /api/v1/remote-host/devices 换取设备 bearer token
  if (!bearerToken && opts.pairingCode) {
    console.log(`[pair] 使用配对凭据 ${maskSecret(opts.pairingCode)} 换取设备 token...`);
    try {
      const res = await httpRequest(target, {
        method: 'POST',
        path: '/api/v1/remote-host/devices',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${opts.pairingCode}`,
        },
        body: {
          name: opts.deviceName,
          platform: opts.platform,
        },
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = res.status === 200 && res.json && typeof res.json.token === 'string';
      if (ok) {
        bearerToken = res.json.token;
        const summary = `deviceId=${res.json.deviceId}, credential=${res.json.credential}, token=${maskSecret(bearerToken)}`;
        rows.push({
          step: '配对换取设备 Token',
          endpoint: 'POST /api/v1/remote-host/devices',
          status: '✅ PASS',
          http: `${res.status}`,
          detail: summary,
        });
        console.log(`[pair] 成功 -> ${summary}（未落盘）`);
      } else {
        hasFatalError = true;
        const errMsg = res.json?.message || res.rawText.slice(0, 140) || res.statusMessage;
        rows.push({
          step: '配对换取设备 Token',
          endpoint: 'POST /api/v1/remote-host/devices',
          status: '❌ FAIL',
          http: `${res.status}`,
          detail: errMsg,
        });
        console.log(`[pair] 失败 (${res.status}): ${errMsg}`);
        return { hasFatalError };
      }
    } catch (err) {
      hasFatalError = true;
      rows.push({
        step: '配对换取设备 Token',
        endpoint: 'POST /api/v1/remote-host/devices',
        status: '❌ FAIL',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
      return { hasFatalError };
    }
  } else {
    rows.push({
      step: '设备 Token 准备',
      endpoint: '复用 --token',
      status: '✅ PASS',
      http: '-',
      detail: `token=${maskSecret(bearerToken)}（未落盘）`,
    });
    console.log(`[auth] 复用外部传入 token: ${maskSecret(bearerToken)}`);
  }

  const authHeaders = {
    Accept: 'application/json',
    Authorization: `Bearer ${bearerToken}`,
  };

  // 2b. GET /api/v1/endpoints（移动监听发现端点列表）
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/endpoints',
      headers: authHeaders,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const list = Array.isArray(res.json?.endpoints) ? res.json.endpoints : (Array.isArray(res.json) ? res.json : null);
    const ok = res.status === 200 && res.json !== null;
    const summary = list
      ? `endpoints=${list.length} [${list.map((e) => `${e.kind || '?'}:${e.secure ? 'https' : 'http'}://${e.host || '?'}:${e.port ?? '?'}`).join(', ')}]`
      : (ok ? `keys=${Object.keys(res.json).join(',')}` : (res.json?.message || res.rawText.slice(0, 140)));
    rows.push({
      step: '可达端点发现',
      endpoint: 'GET /api/v1/endpoints',
      status: ok ? '✅ PASS' : '⚠️ WARN',
      http: `${res.status}`,
      detail: summary,
    });
    console.log(`[endpoints] ${res.status} -> ${summary}`);
  } catch (err) {
    rows.push({
      step: '可达端点发现',
      endpoint: 'GET /api/v1/endpoints',
      status: '⚠️ WARN',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 3. GET /api/v1/projects
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/projects',
      headers: authHeaders,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = res.status === 200 && Array.isArray(res.json?.projects);
    if (!ok) hasFatalError = true;
    const names = ok ? res.json.projects.slice(0, 5).map((p) => p.id).join(', ') : '';
    const detail = ok
      ? `projects=${res.json.projects.length}${names ? ` [${names}]` : ''}`
      : (res.json?.message || res.rawText.slice(0, 140));
    rows.push({
      step: '项目列表',
      endpoint: 'GET /api/v1/projects',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${res.status}`,
      detail,
    });
    console.log(`[projects] ${res.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    rows.push({
      step: '项目列表',
      endpoint: 'GET /api/v1/projects',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 4. GET /api/v1/sessions
  let sessions = [];
  let chosenSession = null;
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/sessions',
      headers: authHeaders,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = res.status === 200 && Array.isArray(res.json?.sessions);
    if (!ok) hasFatalError = true;
    if (ok) {
      sessions = res.json.sessions;
      if (opts.sessionId) {
        chosenSession = sessions.find((s) => s.id === opts.sessionId) || { id: opts.sessionId };
      } else {
        chosenSession =
          sessions.find((s) => !s.isTerminated && s.mode === 'chat') ||
          sessions.find((s) => !s.isTerminated) ||
          sessions[0] ||
          null;
      }
    }
    const detail = ok
      ? `sessions=${sessions.length}; sample=${chosenSession ? `${chosenSession.id}(mode=${chosenSession.mode || '?'},status=${chosenSession.status || '?'})` : 'none'}`
      : (res.json?.message || res.rawText.slice(0, 140));
    rows.push({
      step: '会话列表',
      endpoint: 'GET /api/v1/sessions',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${res.status}`,
      detail,
    });
    console.log(`[sessions] ${res.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    rows.push({
      step: '会话列表',
      endpoint: 'GET /api/v1/sessions',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 5. GET /api/v1/sessions/{sessionId} + GET /api/v1/sessions/{sessionId}/conversation + GET /history
  let terminalHandleId = '';
  if (chosenSession?.id) {
    const sid = encodeURIComponent(chosenSession.id);
    try {
      const res = await httpRequest(target, {
        method: 'GET',
        path: `/api/v1/sessions/${sid}`,
        headers: authHeaders,
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = res.status === 200 && Boolean(res.json?.session?.id);
      if (!ok) hasFatalError = true;
      const s = res.json?.session;
      if (s?.terminalHandleId) terminalHandleId = s.terminalHandleId;
      const detail = ok
        ? `mode=${s.mode}, status=${s.status}, activity=${s.activity?.state || '-'}, terminalHandle=${s.terminalHandleId || '-'}`
        : (res.json?.message || res.rawText.slice(0, 140));
      rows.push({
        step: '单会话详情与活动态',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}`,
        status: ok ? '✅ PASS' : '❌ FAIL',
        http: `${res.status}`,
        detail,
      });
      console.log(`[session-detail] ${res.status} -> ${detail}`);
    } catch (err) {
      hasFatalError = true;
      rows.push({
        step: '单会话详情与活动态',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}`,
        status: '❌ FAIL',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
    }

    // 5b. 读取会话消息（真实读接口为 GET /api/v1/sessions/{sessionId}/conversation）
    try {
      const res = await httpRequest(target, {
        method: 'GET',
        path: `/api/v1/sessions/${sid}/conversation?limit=20`,
        headers: authHeaders,
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = res.status === 200 && Array.isArray(res.json?.messages);
      const isNonChatConflict = res.status === 404 || res.status === 409;
      if (!ok && !isNonChatConflict) hasFatalError = true;
      const detail = ok
        ? `controller=${res.json.controller}, latestSeq=${res.json.latestSequence}, messages=${res.json.messages.length}, activities=${res.json.activities?.length ?? 0}`
        : `HTTP ${res.status}: ${res.json?.message || res.rawText.slice(0, 120)}（非 Chat 会话可回退 /history）`;
      rows.push({
        step: '读取会话消息',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}/conversation`,
        status: ok ? '✅ PASS' : (isNonChatConflict ? '⚠️ WARN' : '❌ FAIL'),
        http: `${res.status}`,
        detail,
      });
      console.log(`[conversation-read] ${res.status} -> ${detail}`);
    } catch (err) {
      hasFatalError = true;
      rows.push({
        step: '读取会话消息',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}/conversation`,
        status: '❌ FAIL',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
    }

    // 5c. 通用历史轮次 GET /api/v1/sessions/{sessionId}/history
    try {
      const res = await httpRequest(target, {
        method: 'GET',
        path: `/api/v1/sessions/${sid}/history?limit=5`,
        headers: authHeaders,
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = res.status === 200 && Array.isArray(res.json?.turns);
      const detail = ok
        ? `total=${res.json.total}, returned=${res.json.turns.length}`
        : (res.json?.message || res.rawText.slice(0, 140));
      rows.push({
        step: '读取会话历史轮次',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}/history`,
        status: ok ? '✅ PASS' : '⚠️ WARN',
        http: `${res.status}`,
        detail,
      });
      console.log(`[session-history] ${res.status} -> ${detail}`);
    } catch (err) {
      rows.push({
        step: '读取会话历史轮次',
        endpoint: `GET /api/v1/sessions/${chosenSession.id}/history`,
        status: '⚠️ WARN',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
    }
  } else {
    rows.push({
      step: '单会话详情与消息读取',
      endpoint: 'GET /api/v1/sessions/{id}/conversation',
      status: '⏭️ SKIP',
      http: '-',
      detail: '当前主机无可用会话，跳过单会话与消息读取',
    });
  }

  // 6. 可选安全写测试：仅当显式传入 --write-session 时触发
  if (opts.writeSessionId) {
    const wsid = encodeURIComponent(opts.writeSessionId);
    const clientMessageId = `m0-probe-${crypto.randomUUID()}`;
    try {
      const res = await httpRequest(target, {
        method: 'POST',
        path: `/api/v1/sessions/${wsid}/conversation/messages`,
        headers: authHeaders,
        body: {
          text: opts.writeText,
          clientMessageId,
        },
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = res.status === 202 && typeof res.json?.duplicate === 'boolean';
      if (!ok) hasFatalError = true;
      const detail = ok
        ? `turnId=${res.json.turnId || '-'}, state=${res.json.state || '-'}, duplicate=${res.json.duplicate}`
        : (res.json?.message || res.rawText.slice(0, 140));
      rows.push({
        step: '安全测试消息发送',
        endpoint: `POST /api/v1/sessions/${opts.writeSessionId}/conversation/messages`,
        status: ok ? '✅ PASS' : '❌ FAIL',
        http: `${res.status}`,
        detail,
      });
      console.log(`[conversation-write] ${res.status} -> ${detail}`);
    } catch (err) {
      hasFatalError = true;
      rows.push({
        step: '安全测试消息发送',
        endpoint: `POST /api/v1/sessions/${opts.writeSessionId}/conversation/messages`,
        status: '❌ FAIL',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
    }
  } else {
    rows.push({
      step: '安全测试消息发送',
      endpoint: 'POST /api/v1/sessions/{id}/conversation/messages',
      status: '⏭️ SKIP',
      http: '-',
      detail: '默认只读；传入 --write-session <id> 才执行发送测试',
    });
  }

  // 7. GET /api/v1/approvals
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/approvals',
      headers: authHeaders,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = res.status === 200 && Array.isArray(res.json?.pending);
    if (!ok) hasFatalError = true;
    const detail = ok
      ? `pending=${res.json.pending.length}`
      : (res.json?.message || res.rawText.slice(0, 140));
    rows.push({
      step: '待处理审批列表',
      endpoint: 'GET /api/v1/approvals',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${res.status}`,
      detail,
    });
    console.log(`[approvals] ${res.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    rows.push({
      step: '待处理审批列表',
      endpoint: 'GET /api/v1/approvals',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 8. 短时订阅主事件流 GET /api/v1/events?after=latest
  try {
    console.log(`[sse] 订阅 /api/v1/events?after=latest (${opts.sseSeconds}s)...`);
    const sse = await probeSseStream(target, {
      path: '/api/v1/events?after=latest',
      token: bearerToken,
      durationMs: Math.round(opts.sseSeconds * 1000),
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    const ok = sse.status === 200 && sse.contentType.toLowerCase().includes('text/event-stream');
    if (!ok) hasFatalError = true;
    const sampleEvents = sse.events.length > 0
      ? sse.events.slice(0, 3).map((e) => `${e.event}(id=${e.id || '-'}, data=${e.dataPreview.slice(0, 60)})`).join(' ; ')
      : '无新业务事件';
    const detail = ok
      ? `content-type=${sse.contentType}; bytes=${sse.rawBytes}; events=${sse.events.length}; heartbeats=${sse.comments}; sample=${sampleEvents}`
      : `status=${sse.status}, ct=${sse.contentType}, body=${sse.errorBody || '-'}`;
    rows.push({
      step: `主事件流 SSE (${opts.sseSeconds}s)`,
      endpoint: 'GET /api/v1/events?after=latest',
      status: ok ? '✅ PASS' : '❌ FAIL',
      http: `${sse.status}`,
      detail,
    });
    console.log(`[sse-events] ${sse.status} -> ${detail}`);
  } catch (err) {
    hasFatalError = true;
    rows.push({
      step: `主事件流 SSE (${opts.sseSeconds}s)`,
      endpoint: 'GET /api/v1/events?after=latest',
      status: '❌ FAIL',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  // 8b. 快速校验审批流与通知流 SSE 建连响应头
  for (const [label, ssePath] of [
    ['审批流 SSE', '/api/v1/approvals/stream'],
    ['通知流 SSE', '/api/v1/notifications/stream'],
  ]) {
    try {
      const sse = await probeSseStream(target, {
        path: ssePath,
        token: bearerToken,
        durationMs: 1200,
        timeoutMs: opts.timeoutMs,
        insecure: opts.insecure,
      });
      const ok = sse.status === 200 && sse.contentType.toLowerCase().includes('text/event-stream');
      rows.push({
        step: label,
        endpoint: `GET ${ssePath}`,
        status: ok ? '✅ PASS' : '⚠️ WARN',
        http: `${sse.status}`,
        detail: ok
          ? `content-type=${sse.contentType}; bytes=${sse.rawBytes}; events=${sse.events.length}`
          : `ct=${sse.contentType || '-'}; body=${sse.errorBody || '-'}`,
      });
    } catch (err) {
      rows.push({
        step: label,
        endpoint: `GET ${ssePath}`,
        status: '⚠️ WARN',
        http: 'NET_ERR',
        detail: formatNetError(err),
      });
    }
  }

  // 9. 检查独立终端列表 GET /api/v1/shell-terminals 与终端 WebSocket 握手响应
  try {
    const res = await httpRequest(target, {
      method: 'GET',
      path: '/api/v1/shell-terminals',
      headers: authHeaders,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    if (res.status === 200 && Array.isArray(res.json?.shellTerminals) && !terminalHandleId) {
      terminalHandleId = res.json.shellTerminals[0]?.handleId || '';
    }
    rows.push({
      step: '终端列表接口',
      endpoint: 'GET /api/v1/shell-terminals',
      status: res.status === 200 ? '✅ PASS' : '⚠️ WARN',
      http: `${res.status}`,
      detail: res.status === 200
        ? `shellTerminals=${res.json?.shellTerminals?.length ?? 0}${terminalHandleId ? `, sampleHandle=${terminalHandleId}` : ''}`
        : (res.json?.message || res.rawText.slice(0, 120)),
    });
  } catch (err) {
    rows.push({
      step: '终端列表接口',
      endpoint: 'GET /api/v1/shell-terminals',
      status: '⚠️ WARN',
      http: 'NET_ERR',
      detail: formatNetError(err),
    });
  }

  const wsCandidates = opts.wsPath
    ? [opts.wsPath]
    : [
        '/mux',
        '/ws/mux',
        '/api/v1/ws/mux',
        ...(terminalHandleId ? [`/api/v1/shell-terminals/${encodeURIComponent(terminalHandleId)}/ws`] : []),
      ];

  let wsUpgradedPath = '';
  const wsNotes = [];
  for (const wsPath of wsCandidates) {
    const wsRes = await probeWebSocketHandshake(target, {
      path: wsPath,
      token: bearerToken,
      timeoutMs: opts.timeoutMs,
      insecure: opts.insecure,
    });
    if (wsRes.upgraded) {
      wsUpgradedPath = wsPath;
      wsNotes.push(`${wsPath} -> 101 Switching Protocols (acceptValid=${wsRes.acceptValid})`);
      break;
    } else {
      wsNotes.push(`${wsPath} -> ${wsRes.status || wsRes.error}`);
    }
  }

  rows.push({
    step: '终端 WebSocket 握手',
    endpoint: wsUpgradedPath || wsCandidates.join(' | '),
    status: wsUpgradedPath ? '✅ PASS' : '⚠️ WARN',
    http: wsUpgradedPath ? '101' : 'NO_101',
    detail: wsNotes.join('; '),
  });
  console.log(`[ws-probe] ${wsNotes.join(' | ')}`);

  return { hasFatalError };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.listLan) {
    const lanList = listNonLoopbackIPv4();
    if (lanList.length === 0) {
      console.log('未检测到本机非回环 IPv4 地址。');
    } else {
      console.log('本机非回环 IPv4 地址（严禁使用 127.0.0.1:3001）：');
      for (const item of lanList) {
        console.log(`- ${item.name}: ${item.address} (推荐移动监听探测地址: http://${item.address}:3011)`);
      }
    }
    return;
  }

  if (!opts.baseUrl) {
    console.error('缺少必填参数 --base-url（运行 --help 查看完整用法）。');
    process.exitCode = 2;
    return;
  }

  let target;
  try {
    target = assertSafeBaseUrl(opts.baseUrl);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
    return;
  }

  const hasAuth = Boolean(opts.pairingCode || opts.token);
  if (!opts.probe && !hasAuth) {
    console.error('请指定 --probe（无鉴权探测），或传入 --pairing-code / --token 进行完整联调。');
    process.exitCode = 2;
    return;
  }

  console.log(`=== AO 鸿蒙客户端 M0 契约验证 ===`);
  console.log(`目标地址: ${target.baseUrl} (${target.protocol === 'https:' ? 'HTTPS 外网/隧道模式' : 'HTTP 局域网模式'})`);
  console.log(`运行模式: ${opts.probe ? 'probe (仅 identity + CORS 预检)' : 'full (完整联调)'}`);
  console.log(`安全守卫: 已确认目标非无鉴权桌面主监听 (127.0.0.1:3001 / localhost:3001 / [::1]:3001)\n`);

  const rows = [];
  const result = opts.probe
    ? await runProbeMode(target, opts, rows)
    : await runFullMode(target, opts, rows);

  printMarkdownSummary(rows);

  if (result.hasFatalError) {
    process.exitCode = 1;
  }
}

await main();
