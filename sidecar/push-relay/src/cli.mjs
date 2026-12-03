#!/usr/bin/env node
/**
 * CLI entry point for AO HarmonyOS Push Relay Sidecar (`sidecar/push-relay`).
 *
 * Commands:
 *   node src/cli.mjs pair --base-url http://192.168.1.100:3011 --code <pairCode>
 *   node src/cli.mjs test-push [--config <PATH>]
 *   node src/cli.mjs start [--config <PATH>]
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HuaweiPushClient, loadServiceAccountFile } from './huaweiPush.mjs';
import {
  DEFAULT_DEDUP_MAX_ENTRIES,
  DEFAULT_DEDUP_TTL_MS,
  DEFAULT_EVENT_WHITELIST,
  DEFAULT_GRACE_EVENT_TYPES,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_UNRESOLVED_PAGES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_DEBOUNCE_MS,
  DEFAULT_SESSION_STATE_MAX_ENTRIES,
  DEFAULT_SSE_CONNECT_TIMEOUT_MS,
  DEFAULT_SSE_IDLE_TIMEOUT_MS,
  DEFAULT_SSE_MAX_BUFFER_BYTES,
  DEFAULT_SSE_MAX_FRAME_BYTES,
  PushRelayEngine,
} from './relay.mjs';
import {
  SecurityError,
  assertSafeOrchestratorUrl,
  assertValidHostId,
  createSafeLogger,
  maskPushToken,
  maskSecret,
  redactText,
} from './security.mjs';
import {
  DEFAULT_TOKEN_SYNC_HOST,
  DEFAULT_TOKEN_SYNC_PORT,
  TokenSyncServer,
  assertSafeTokenSyncPort,
} from './tokenSyncServer.mjs';
import { WebhookNotifier } from './webhookNotifier.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_SIDECAR_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_DEVICE_NAME = 'ao-push-sidecar';
export const PRIVATE_DIR_APP_NAME = 'ao-harmony-push-relay';

/**
 * Resolves the current user's private configuration/data directory (P1-07, P2-14):
 * - Overrideable via `AO_PUSH_RELAY_HOME`
 * - Windows: `%LOCALAPPDATA%\ao-harmony-push-relay`
 * - POSIX: `${XDG_CONFIG_HOME:-~/.config}/ao-harmony-push-relay`
 *
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, homedir?: string }} [options]
 * @returns {string}
 */
export function getDefaultPrivateDataDir(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const home = options.homedir || os.homedir();

  const customHome = typeof env.AO_PUSH_RELAY_HOME === 'string' ? env.AO_PUSH_RELAY_HOME.trim() : '';
  if (customHome) {
    return path.resolve(customHome);
  }

  if (platform === 'win32') {
    const localAppData =
      typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
        ? env.LOCALAPPDATA.trim()
        : path.join(home, 'AppData', 'Local');
    return path.join(localAppData, PRIVATE_DIR_APP_NAME);
  }

  const xdgConfig =
    typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(home, '.config');
  return path.join(xdgConfig, PRIVATE_DIR_APP_NAME);
}

export const DEFAULT_PRIVATE_DATA_DIR = getDefaultPrivateDataDir();
export const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PRIVATE_DATA_DIR, 'config.local.json');
export const DEFAULT_STATE_PATH = path.join(DEFAULT_PRIVATE_DATA_DIR, 'state.local.json');

const BLOCKED_TEMPLATE_BASENAMES = new Set([
  'config.example.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
]);

/**
 * Rejects writing real credentials into tracked template / example files (P1-07, P2-14).
 * @param {string} targetPath
 */
export function assertSafeSecretConfigPath(targetPath) {
  const resolved = path.resolve(String(targetPath || '').trim());
  const baseLower = path.basename(resolved).toLowerCase();
  const exampleAbs = path.resolve(DEFAULT_SIDECAR_ROOT, 'config.example.json').toLowerCase();

  if (
    resolved.toLowerCase() === exampleAbs ||
    BLOCKED_TEMPLATE_BASENAMES.has(baseLower) ||
    /\.(?:example|sample|template)\.json$/i.test(baseLower)
  ) {
    throw new SecurityError(
      'SECURITY_BLOCKED_TEMPLATE_CONFIG_PATH',
      `安全红线拦截：严禁将真实凭据写入示例模板或工程元数据文件（${resolved}）；请使用默认用户私有目录（${DEFAULT_CONFIG_PATH}）或被忽略的 .local/ 目录`,
      { configPath: resolved },
    );
  }
  return resolved;
}

/**
 * Resolves the real filesystem path of `targetPath` even when the leaf file or tail directories
 * do not yet exist (resolving the deepest existing ancestor via `fs.realpath` to defeat symlinks).
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
async function resolvePathThroughExistingAncestors(targetPath) {
  const resolved = path.resolve(targetPath);
  const tailSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const realAnchor = await fs.realpath(cursor);
      return tailSegments.length > 0
        ? path.join(realAnchor, ...tailSegments.reverse())
        : realAnchor;
    } catch (err) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Finds the nearest enclosing Git repository root (supporting both standard `.git/` directories
 * and linked worktree `.git` files), or returns `null` if outside any Git repository.
 * @param {string} realTargetPath
 * @returns {Promise<string | null>}
 */
async function findEnclosingGitRepoRoot(realTargetPath) {
  let cursor = path.dirname(realTargetPath);
  while (true) {
    try {
      await fs.lstat(path.join(cursor, '.git'));
      return cursor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  }
}

/**
 * Default Git command runner returning `{ exitCode, stdout, stderr }` without throwing on
 * non-zero exit codes (still throws on spawn error such as missing `git` binary).
 * @param {string[]} args
 * @param {string} cwd
 */
async function defaultGitRunner(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 5000,
      windowsHide: true,
    });
    return { exitCode: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    if (err && typeof /** @type {any} */ (err).code === 'number') {
      return {
        exitCode: /** @type {any} */ (err).code,
        stdout: String(/** @type {any} */ (err).stdout || ''),
        stderr: String(/** @type {any} */ (err).stderr || ''),
      };
    }
    throw err;
  }
}

/**
 * P2-14: Hard-blocks writing real credentials to any custom `--config` path inside a Git
 * repository that is either ALREADY tracked by Git OR NOT ignored by `.gitignore` (and fails
 * closed if Git status cannot be verified). Paths outside Git repositories (such as the default
 * user private directory `%LOCALAPPDATA%\ao-harmony-push-relay`) are allowed directly.
 *
 * @param {string} targetPath
 * @param {{ gitRunner?: (args: string[], cwd: string) => Promise<{ exitCode: number, stdout?: string, stderr?: string }> }} [options]
 * @returns {Promise<string>}
 */
export async function assertSafeSecretConfigGitGuard(targetPath, options = {}) {
  const safePath = assertSafeSecretConfigPath(targetPath);
  const realPath = await resolvePathThroughExistingAncestors(safePath);
  const repoRoot = await findEnclosingGitRepoRoot(realPath);
  if (!repoRoot) {
    return safePath;
  }

  const relNative = path.relative(repoRoot, realPath);
  const relPosix = relNative.split(path.sep).join('/');
  if (!relPosix || relPosix === '.git' || relPosix.startsWith('.git/')) {
    throw new SecurityError(
      'SECURITY_BLOCKED_GIT_INTERNAL_CONFIG_PATH',
      `安全红线拦截：禁止将凭据配置文件写入 Git 内部元数据目录（${safePath}）`,
      { configPath: safePath },
    );
  }

  const gitRunner = typeof options.gitRunner === 'function' ? options.gitRunner : defaultGitRunner;

  // 1. Check whether the path is tracked by Git (tracked files stay committable even if ignored!)
  let trackedRes;
  try {
    trackedRes = await gitRunner(['ls-files', '--error-unmatch', '--', relPosix], repoRoot);
  } catch (err) {
    throw new SecurityError(
      'SECURITY_UNVERIFIED_GIT_CONFIG_PATH',
      `安全红线拦截：配置路径位于 Git 仓库内（${safePath}），但无法调用 git 核验跟踪/忽略状态（${err instanceof Error ? err.message : String(err)}），已拒绝写入凭据；请改用默认用户私有目录（${DEFAULT_CONFIG_PATH}）`,
      { configPath: safePath, repoRoot },
    );
  }

  if (trackedRes.exitCode === 0) {
    throw new SecurityError(
      'SECURITY_BLOCKED_GIT_TRACKED_CONFIG_PATH',
      `安全红线拦截：自定义配置路径已被 Git 跟踪（${safePath}），严禁将设备令牌写入可提交文件；请改用默认用户私有目录（${DEFAULT_CONFIG_PATH}）或被忽略的 .local/ 目录`,
      { configPath: safePath, repoRoot, relativePath: relPosix },
    );
  }
  if (trackedRes.exitCode !== 1) {
    throw new SecurityError(
      'SECURITY_UNVERIFIED_GIT_CONFIG_PATH',
      `安全红线拦截：无法确认仓库内配置路径的 Git 跟踪状态（exit=${trackedRes.exitCode}，${safePath}），已按 fail-closed 拒绝写入凭据`,
      { configPath: safePath, repoRoot },
    );
  }

  // 2. Check whether the untracked path is ignored by Git (`.gitignore` / `.git/info/exclude`)
  let ignoredRes;
  try {
    ignoredRes = await gitRunner(['check-ignore', '-q', '--', relPosix], repoRoot);
  } catch (err) {
    throw new SecurityError(
      'SECURITY_UNVERIFIED_GIT_CONFIG_PATH',
      `安全红线拦截：配置路径位于 Git 仓库内（${safePath}），但无法核验 Git 忽略规则（${err instanceof Error ? err.message : String(err)}），已拒绝写入凭据`,
      { configPath: safePath, repoRoot },
    );
  }

  if (ignoredRes.exitCode === 0) {
    return safePath;
  }
  if (ignoredRes.exitCode === 1) {
    throw new SecurityError(
      'SECURITY_BLOCKED_UNIGNORED_REPO_CONFIG_PATH',
      `安全红线拦截：自定义配置路径位于 Git 仓库内且未被 .gitignore 忽略（${safePath}），严禁写入真实凭据；请改用默认用户私有目录（${DEFAULT_CONFIG_PATH}）或已被忽略的 .local/config.local.json`,
      { configPath: safePath, repoRoot, relativePath: relPosix },
    );
  }

  throw new SecurityError(
    'SECURITY_UNVERIFIED_GIT_CONFIG_PATH',
    `安全红线拦截：Git 忽略规则校验返回异常退出码（exit=${ignoredRes.exitCode}，${safePath}），已拒绝写入凭据`,
    { configPath: safePath, repoRoot },
  );
}

export function formatHelpText() {
  return `AO 鸿蒙客户端 PC 本地推送中继服务 (ao-harmony-push-relay)

用法:
  node src/cli.mjs pair --base-url <URL> --code <PAIR_CODE> [--config <PATH>] [--device-name ao-push-sidecar]
  node src/cli.mjs test-push [--config <PATH>] [--title <TEXT>] [--body <TEXT>] [--session <ID> | --session-id <ID>] [--route <ROUTE>] [--webhook]
  node src/cli.mjs start [--config <PATH>] [--state <PATH>] [--log-file <PATH>] [--no-token-sync] [--token-sync-port <PORT>] [--token-sync-host <HOST>]

默认私有配置目录:
  ${DEFAULT_CONFIG_PATH}
  （也可通过环境变量 AO_PUSH_RELAY_HOME 或 --config .local/config.local.json 指定）

安全红线:
  • 仅连接带鉴权的 Orchestrator 移动监听（如 http://192.168.1.100:3011 或 HTTPS 外网端点）
  • Fail-closed 硬拦截全部回环/通配/映射 IPv6 及任意域名的 :3001 端口，公网 IP/域名默认强制 HTTPS
  • 局域网 Push Token 自动同步口默认监听 :${DEFAULT_TOKEN_SYNC_PORT}（严禁 :3001），仅放行私网/回环 IP + 限流 + hostId 精确匹配 + 本机 Orchestrator Bearer 强鉴权
  • 启动与每次重连先匿名校验 GET /api/v1/identity（apiVersion===1 且 hostId 匹配），不匹配立即停发凭据
  • Huawei Push Kit 仅允许请求 https://push-api.cloud.huawei.com/，固定官方 JWT aud 与 1 小时有效期
  • 日志严格脱敏，Webhook 仅输出 provider 与 origin，已登记机密 URL 整串替换为 [REDACTED_WEBHOOK_URL]

示例:
  # 1. 配对签发专属 aod_* 设备令牌写入用户私有配置目录（支持环境变量 AO_PAIRING_CODE）
  node src/cli.mjs pair --base-url http://192.168.1.100:3011 --code <一次性配对码>

  # 2. 发送一条测试通知直达手机，输出结构化三态回执诊断
  node src/cli.mjs test-push

  # 3. 前台常驻启动中继服务（Ctrl+C / SIGTERM 优雅退出）
  node src/cli.mjs start
`;
}

/**
 * Parses CLI arguments into command and option flags.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  let command = '';
  /** @type {Record<string, string | boolean>} */
  const flags = {};

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('-') && !command) {
      command = token;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx >= 0) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
        continue;
      }
      const key = token.slice(2);
      if (
        key === 'webhook' ||
        key === 'help' ||
        key === 'no-test-message' ||
        key === 'no-token-sync'
      ) {
        flags[key] = true;
        continue;
      }
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) {
        throw new Error(`参数 --${key} 缺少取值`);
      }
      flags[key] = args[++i];
      continue;
    }
    throw new Error(`无法识别的参数: ${token}`);
  }

  return { command, flags };
}

/**
 * Builds a complete default configuration structure.
 */
export function createDefaultConfig() {
  return {
    orchestrator: {
      baseUrl: 'http://192.168.1.100:3011',
      hostId: '',
      deviceId: '',
      deviceName: DEFAULT_DEVICE_NAME,
      token: '',
    },
    huaweiPush: {
      enabled: true,
      serviceAccountPath: './service-account.local.json',
      pushTokens: [],
      category: 'MARKETING',
      testMessage: true,
      ttl: 86400,
      jwtCacheTtlMs: 3000000,
      timeoutMs: 10000,
    },
    webhook: {
      enabled: false,
      provider: 'auto',
      url: '',
      secret: '',
      openBridgeBaseUrl: '',
      timeoutMs: 8000,
    },
    filter: {
      notifyOnTurnComplete: false,
      events: [...DEFAULT_EVENT_WHITELIST],
    },
    relay: {
      statePath: './state.local.json',
      eventWhitelist: [...DEFAULT_EVENT_WHITELIST],
      graceMs: DEFAULT_GRACE_MS,
      graceEventTypes: [...DEFAULT_GRACE_EVENT_TYPES],
      sessionDebounceMs: DEFAULT_SESSION_DEBOUNCE_MS,
      sessionStateMaxEntries: DEFAULT_SESSION_STATE_MAX_ENTRIES,
      dedupMaxEntries: DEFAULT_DEDUP_MAX_ENTRIES,
      dedupTtlMs: DEFAULT_DEDUP_TTL_MS,
      sseIdleTimeoutMs: DEFAULT_SSE_IDLE_TIMEOUT_MS,
      sseConnectTimeoutMs: DEFAULT_SSE_CONNECT_TIMEOUT_MS,
      requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      sseMaxFrameBytes: DEFAULT_SSE_MAX_FRAME_BYTES,
      sseMaxBufferBytes: DEFAULT_SSE_MAX_BUFFER_BYTES,
      maxUnresolvedPages: DEFAULT_MAX_UNRESOLVED_PAGES,
      reconcileOnStart: true,
      quietHours: {
        enabled: false,
        start: '23:00',
        end: '08:00',
        timeZone: 'Asia/Shanghai',
        allowTypes: [],
      },
    },
    tokenSync: {
      enabled: true,
      host: DEFAULT_TOKEN_SYNC_HOST,
      port: DEFAULT_TOKEN_SYNC_PORT,
    },
  };
}

/**
 * Loads and merges a local configuration file with defaults.
 * @param {string} configPath
 * @param {{ allowMissing?: boolean }} [options]
 */
export async function loadConfigFile(configPath, options = {}) {
  const defaults = createDefaultConfig();
  let raw;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    if (options.allowMissing && err && /** @type {{ code?: string }} */ (err).code === 'ENOENT') {
      return defaults;
    }
    throw new Error(
      `无法读取配置文件 ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `配置文件 JSON 解析失败 ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件内容必须是 JSON 对象: ${configPath}`);
  }

  const explicitFilterEvents = Array.isArray(parsed.filter?.events)
    ? parsed.filter.events.map((e) => (typeof e === 'string' ? e.trim() : '')).filter(Boolean)
    : null;
  const explicitRelayWhitelist = Array.isArray(parsed.relay?.eventWhitelist)
    ? parsed.relay.eventWhitelist
        .map((e) => (typeof e === 'string' ? e.trim() : ''))
        .filter(Boolean)
    : null;
  const effectiveEvents =
    explicitFilterEvents && explicitFilterEvents.length > 0
      ? explicitFilterEvents
      : explicitRelayWhitelist && explicitRelayWhitelist.length > 0
        ? explicitRelayWhitelist
        : [...defaults.relay.eventWhitelist];

  const hasExplicitNotifyFlag =
    typeof parsed.filter?.notifyOnTurnComplete === 'boolean' ||
    typeof parsed.relay?.notifyOnTurnComplete === 'boolean';
  const notifyOnTurnComplete = hasExplicitNotifyFlag
    ? Boolean(
        typeof parsed.filter?.notifyOnTurnComplete === 'boolean'
          ? parsed.filter.notifyOnTurnComplete
          : parsed.relay.notifyOnTurnComplete,
      )
    : effectiveEvents.includes('turn_completed');

  return {
    orchestrator: { ...defaults.orchestrator, ...(parsed.orchestrator || {}) },
    huaweiPush: { ...defaults.huaweiPush, ...(parsed.huaweiPush || {}) },
    webhook: { ...defaults.webhook, ...(parsed.webhook || {}) },
    filter: {
      ...defaults.filter,
      ...(parsed.filter || {}),
      notifyOnTurnComplete,
      events: [...effectiveEvents],
    },
    relay: {
      ...defaults.relay,
      ...(parsed.relay || {}),
      eventWhitelist: [...effectiveEvents],
      quietHours: {
        ...defaults.relay.quietHours,
        ...(parsed.relay?.quietHours || {}),
      },
    },
    tokenSync: {
      ...defaults.tokenSync,
      ...(parsed.tokenSync || {}),
    },
  };
}

const WINDOWS_ALLOWED_PRIVILEGED_SIDS = new Set([
  'SY', // NT AUTHORITY\SYSTEM
  'S-1-5-18',
  'BA', // BUILTIN\Administrators
  'S-1-5-32-544',
]);

const WINDOWS_BROAD_SID_LABELS = {
  WD: 'Everyone (S-1-1-0)',
  'S-1-1-0': 'Everyone (S-1-1-0)',
  AU: 'Authenticated Users (S-1-5-11)',
  'S-1-5-11': 'Authenticated Users (S-1-5-11)',
  BU: 'BUILTIN\\Users (S-1-5-32-545)',
  'S-1-5-32-545': 'BUILTIN\\Users (S-1-5-32-545)',
  BG: 'BUILTIN\\Guests (S-1-5-32-546)',
  'S-1-5-32-546': 'BUILTIN\\Guests (S-1-5-32-546)',
  AN: 'ANONYMOUS LOGON (S-1-5-7)',
  'S-1-5-7': 'ANONYMOUS LOGON (S-1-5-7)',
  IU: 'INTERACTIVE (S-1-5-4)',
  'S-1-5-4': 'INTERACTIVE (S-1-5-4)',
  NU: 'NETWORK (S-1-5-2)',
  'S-1-5-2': 'NETWORK (S-1-5-2)',
  PU: 'Power Users (S-1-5-32-547)',
  'S-1-5-32-547': 'Power Users (S-1-5-32-547)',
};

/**
 * Parses `whoami /user /fo csv /nh` output to obtain the current Windows user SID.
 * @param {string} csvOutput
 * @returns {{ accountName: string, sid: string }}
 */
export function parseWindowsWhoamiUserCsv(csvOutput) {
  const lines = String(csvOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^"([^"]+)"\s*,\s*"(S-1-\d+(?:-\d+)+)"$/i);
    if (match) {
      return { accountName: match[1].trim(), sid: match[2].trim().toUpperCase() };
    }
  }
  throw new SecurityError(
    'WINDOWS_ACL_IDENTITY_FAILED',
    '无法解析当前 Windows 用户 SID（whoami /user 输出无效），已中止写入敏感配置',
  );
}

/**
 * Verifies a Windows DACL SDDL string exported by `icacls <path> /save <file>` (P1-07).
 * Locale-independent SID verification enforcing:
 * 1. DACL is Protected (`P` flag right after `D:`) — inheritance disabled.
 * 2. Zero inherited (`ID`) ACEs remain.
 * 3. Every Allow (`A`/`OA`) ACE trustee is strictly in `{ currentUserSid, SYSTEM (SY/S-1-5-18), Administrators (BA/S-1-5-32-544) }`.
 *    Explicitly rejects `Users` (`BU`), `Everyone` (`WD`), `Authenticated Users` (`AU`), and any other user/group SID.
 * 4. Current user has an Allow ACE granting read+write access and no Deny ACE blocking current user.
 *
 * @param {string} sddlText
 * @param {string} currentUserSid
 * @returns {{ ok: true, allowedTrustees: string[] } | { ok: false, reason: string, unauthorizedTrustees?: string[] }}
 */
export function verifyWindowsPrivateDaclSddl(sddlText, currentUserSid) {
  const cleanUserSid = String(currentUserSid || '').trim().toUpperCase();
  if (!/^S-1-\d+(?:-\d+)+$/.test(cleanUserSid)) {
    return { ok: false, reason: 'invalid_current_user_sid' };
  }

  const normalizedText = String(sddlText || '').replace(/^\uFEFF/, '');
  const daclLine = normalizedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^D:/i.test(l) || /\bD:[^\s]*/i.test(l));
  if (!daclLine) {
    return { ok: false, reason: 'missing_dacl_sddl' };
  }

  const daclMatch = daclLine.match(/D:([A-Z]*)((?:\([^)]*\))+)/i);
  if (!daclMatch) {
    return { ok: false, reason: 'empty_or_malformed_dacl' };
  }

  const daclFlags = daclMatch[1].toUpperCase();
  const aceBlock = daclMatch[2];
  // Protected DACL (`P`) is mandatory so parent directory inheritance cannot re-expose the file.
  if (!daclFlags.includes('P')) {
    return { ok: false, reason: 'dacl_inheritance_not_protected' };
  }

  const allowedSids = new Set([cleanUserSid, ...WINDOWS_ALLOWED_PRIVILEGED_SIDS]);
  const aceRe = /\(([^)]+)\)/g;
  /** @type {string[]} */
  const unauthorizedTrustees = [];
  /** @type {string[]} */
  const allowedTrustees = [];
  let currentUserHasAllow = false;
  let aceCount = 0;

  let m;
  while ((m = aceRe.exec(aceBlock)) !== null) {
    aceCount += 1;
    const fields = m[1].split(';');
    if (fields.length < 6) {
      return { ok: false, reason: 'malformed_ace_entry' };
    }
    const aceType = fields[0].trim().toUpperCase();
    const aceFlags = fields[1].trim().toUpperCase();
    const rights = fields[2].trim().toUpperCase();
    const trusteeSid = fields[5].trim().toUpperCase();

    if (!trusteeSid) {
      return { ok: false, reason: 'missing_ace_trustee' };
    }
    if (aceFlags.includes('ID')) {
      return {
        ok: false,
        reason: `inherited_ace_present:${trusteeSid}`,
        unauthorizedTrustees: [WINDOWS_BROAD_SID_LABELS[trusteeSid] || trusteeSid],
      };
    }

    if (aceType === 'D' || aceType === 'OD') {
      if (trusteeSid === cleanUserSid) {
        return { ok: false, reason: 'current_user_denied' };
      }
      continue;
    }

    if (aceType === 'A' || aceType === 'OA') {
      if (!allowedSids.has(trusteeSid)) {
        unauthorizedTrustees.push(WINDOWS_BROAD_SID_LABELS[trusteeSid] || trusteeSid);
        continue;
      }
      if (!allowedTrustees.includes(trusteeSid)) {
        allowedTrustees.push(trusteeSid);
      }
      if (trusteeSid === cleanUserSid) {
        let grantsRw =
          rights.includes('FA') ||
          rights.includes('GA') ||
          (rights.includes('GR') && rights.includes('GW')) ||
          (rights.includes('FR') && rights.includes('FW'));
        if (!grantsRw && /^0X[0-9A-F]+$/i.test(rights)) {
          const mask = Number.parseInt(rights, 16);
          // Require both FILE_READ_DATA (0x1) and FILE_WRITE_DATA (0x2)
          grantsRw = Number.isFinite(mask) && (mask & 0x3) === 0x3;
        }
        if (grantsRw) {
          currentUserHasAllow = true;
        }
      }
      continue;
    }

    // Fail-closed on unknown ACE types
    return { ok: false, reason: `unsupported_ace_type:${aceType}` };
  }

  if (aceCount === 0) {
    return { ok: false, reason: 'empty_ace_list' };
  }
  if (unauthorizedTrustees.length > 0) {
    return {
      ok: false,
      reason: `unauthorized_principals:${unauthorizedTrustees.join(',')}`,
      unauthorizedTrustees,
    };
  }
  if (!currentUserHasAllow) {
    return { ok: false, reason: 'current_user_missing_allow_ace' };
  }

  return { ok: true, allowedTrustees };
}

/**
 * Default Windows ACL command executor using native `whoami` and `icacls` (P1-07).
 * @param {string} command
 * @param {string[]} args
 */
async function defaultWindowsAclRunner(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: 5000,
    windowsHide: true,
  });
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

/**
 * Hardens a Windows directory or empty file DACL with `icacls /inheritance:r /grant:r *<SID>`
 * AND reads back + verifies the effective SDDL via `icacls <path> /save <sddlFile>` (P1-07).
 * Throws `SecurityError` on ANY failure so secrets are NEVER written to an unverified path.
 *
 * @param {string} targetPath
 * @param {{
 *   isDirectory: boolean,
 *   currentUserSid: string,
 *   sddlTempDir: string,
 *   windowsAclRunner?: (command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>,
 * }} opts
 */
export async function hardenAndVerifyWindowsPrivatePath(targetPath, opts) {
  const runner =
    typeof opts.windowsAclRunner === 'function' ? opts.windowsAclRunner : defaultWindowsAclRunner;
  const grantSpec = opts.isDirectory
    ? `*${opts.currentUserSid}:(OI)(CI)F`
    : `*${opts.currentUserSid}:F`;

  try {
    await runner('icacls', [targetPath, '/inheritance:r', '/grant:r', grantSpec]);
  } catch (err) {
    throw new SecurityError(
      'WINDOWS_ACL_HARDENING_FAILED',
      `收紧 Windows 私有 DACL 失败（${targetPath}）：${err instanceof Error ? err.message : String(err)}`,
      { targetPath },
    );
  }

  await verifyWindowsPrivatePathDacl(targetPath, {
    currentUserSid: opts.currentUserSid,
    sddlTempDir: opts.sddlTempDir,
    windowsAclRunner: runner,
  });
}

/**
 * Reads back a Windows path's effective DACL via `icacls /save` and verifies it permits ONLY
 * `{ currentUserSid, SYSTEM, Administrators }` with inheritance disabled (P1-07).
 *
 * @param {string} targetPath
 * @param {{
 *   currentUserSid: string,
 *   sddlTempDir: string,
 *   windowsAclRunner?: (command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>,
 * }} opts
 */
export async function verifyWindowsPrivatePathDacl(targetPath, opts) {
  const runner =
    typeof opts.windowsAclRunner === 'function' ? opts.windowsAclRunner : defaultWindowsAclRunner;
  const sddlPath = path.join(
    opts.sddlTempDir,
    `.tmp-dacl-${process.pid}-${crypto.randomBytes(6).toString('hex')}.sddl`,
  );

  let sddlText = '';
  try {
    const saveRes = await runner('icacls', [targetPath, '/save', sddlPath]);
    try {
      const buf = await fs.readFile(sddlPath);
      // `icacls /save` writes UTF-16LE (often without BOM); detect null bytes for UTF-16LE vs UTF-8.
      const looksUtf16Le =
        (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) ||
        (buf.length >= 4 && buf[1] === 0x00 && buf[3] === 0x00);
      sddlText = buf.toString(looksUtf16Le ? 'utf16le' : 'utf8');
    } catch {
      // Allow injected mock runners in unit tests to return SDDL directly on stdout if no file written
      sddlText = String(saveRes?.stdout || '');
    }
  } catch (err) {
    throw new SecurityError(
      'WINDOWS_ACL_READBACK_FAILED',
      `读回 Windows 有效 DACL 失败（${targetPath}）：${err instanceof Error ? err.message : String(err)}`,
      { targetPath },
    );
  } finally {
    await fs.rm(sddlPath, { force: true }).catch(() => {});
  }

  const check = verifyWindowsPrivateDaclSddl(sddlText, opts.currentUserSid);
  if (!check.ok) {
    throw new SecurityError(
      'WINDOWS_ACL_VERIFICATION_FAILED',
      `安全红线拦截：Windows 私有文件有效 DACL 核验未通过（${targetPath}，原因: ${check.reason}），已中止写入明文凭据并保留旧配置`,
      {
        targetPath,
        reason: check.reason,
        unauthorizedTrustees: check.unauthorizedTrustees || [],
      },
    );
  }
  return check;
}

/**
 * Resolves the current Windows user SID via `whoami /user /fo csv /nh`.
 * @param {(command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>} [windowsAclRunner]
 */
async function resolveCurrentWindowsUserSid(windowsAclRunner) {
  const runner =
    typeof windowsAclRunner === 'function' ? windowsAclRunner : defaultWindowsAclRunner;
  try {
    const res = await runner('whoami', ['/user', '/fo', 'csv', '/nh']);
    return parseWindowsWhoamiUserCsv(res?.stdout || '').sid;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new SecurityError(
      'WINDOWS_ACL_IDENTITY_FAILED',
      `无法查询当前 Windows 用户 SID（whoami /user 失败）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Atomically writes configuration JSON via same-directory restricted temporary file + `rename` (P1-07, P2-14):
 * - Rejects writing to template files AND tracked or unignored paths inside Git repositories.
 * - On Windows (default `hardenWindowsAcl !== false`):
 *   1. Creates an exclusive private staging directory, tightens its DACL via `icacls /inheritance:r`,
 *      and reads back + verifies effective SDDL allows ONLY `{ currentUser, SYSTEM, Administrators }`
 *      (rejecting `Users` / `Everyone` / `Authenticated Users` / other principals).
 *   2. Creates an EMPTY exclusive temporary file inside that staging directory (ZERO plaintext bytes),
 *      tightens its protected DACL, and reads back + verifies its effective DACL BEFORE writing a
 *      single byte of plaintext!
 *   3. Only AFTER verification passes, writes plaintext into the verified file handle, syncs, closes,
 *      atomically replaces `safePath` via `rename`, and re-verifies `safePath`'s DACL.
 *   4. Any failure at any step aborts, removes temporary artifacts, and preserves the existing config untouched!
 * - On POSIX: exclusive `0600` temp file, explicit `chmod 0o600`, atomic `rename`, `chmod 0o600`.
 *
 * @param {string} configPath
 * @param {Record<string, unknown>} config
 * @param {{
 *   logger?: ReturnType<typeof createSafeLogger>,
 *   hardenWindowsAcl?: boolean,
 *   platform?: string,
 *   windowsAclRunner?: (command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>,
 *   gitRunner?: (args: string[], cwd: string) => Promise<{ exitCode: number, stdout?: string, stderr?: string }>,
 * }} [options]
 */
export async function saveConfigFile(configPath, config, options = {}) {
  const safePath = await assertSafeSecretConfigGitGuard(configPath, {
    gitRunner: options.gitRunner,
  });
  const dir = path.dirname(safePath);
  let dirExistedBefore = false;
  try {
    await fs.stat(dir);
    dirExistedBefore = true;
  } catch {
    dirExistedBefore = false;
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const effectivePlatform = options.platform || process.platform;
  const useWindowsPreWriteAcl = effectivePlatform === 'win32' && options.hardenWindowsAcl !== false;

  if (useWindowsPreWriteAcl) {
    const currentUserSid = await resolveCurrentWindowsUserSid(options.windowsAclRunner);
    const stageDir = path.join(
      dir,
      `.tmp-priv-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
    );
    const tmpPath = path.join(
      stageDir,
      `.tmp-config-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
    );

    let handle = null;
    try {
      // Tighten newly created or dedicated private directories too (never break arbitrary shared dirs)
      const dirBaseLower = path.basename(dir).toLowerCase();
      if (
        !dirExistedBefore ||
        dirBaseLower === PRIVATE_DIR_APP_NAME ||
        dirBaseLower === '.local'
      ) {
        await hardenAndVerifyWindowsPrivatePath(dir, {
          isDirectory: true,
          currentUserSid,
          sddlTempDir: dir,
          windowsAclRunner: options.windowsAclRunner,
        });
      }

      // 1. Create & harden exclusive private staging directory BEFORE creating temp file
      await fs.mkdir(stageDir, { mode: 0o700 });
      await hardenAndVerifyWindowsPrivatePath(stageDir, {
        isDirectory: true,
        currentUserSid,
        sddlTempDir: dir,
        windowsAclRunner: options.windowsAclRunner,
      });

      // 2. Create EMPTY exclusive temp file (ZERO plaintext written yet!)
      handle = await fs.open(tmpPath, 'wx', 0o600);
      await handle.close();
      handle = null;

      // 3. Tighten & read-back verify temp file's own protected DACL BEFORE writing plaintext!
      await hardenAndVerifyWindowsPrivatePath(tmpPath, {
        isDirectory: false,
        currentUserSid,
        sddlTempDir: stageDir,
        windowsAclRunner: options.windowsAclRunner,
      });

      // 4. ONLY AFTER DACL read-back verification succeeded: write plaintext to the verified file
      handle = await fs.open(tmpPath, 'r+');
      await handle.writeFile(serialized, 'utf8');
      await handle.sync().catch(() => {});
      await handle.close();
      handle = null;

      // 5. Atomically replace target config (same-volume rename preserves explicit protected DACL)
      await fs.rename(tmpPath, safePath);

      // 6. Post-rename read-back verification on final path
      await verifyWindowsPrivatePathDacl(safePath, {
        currentUserSid,
        sddlTempDir: stageDir,
        windowsAclRunner: options.windowsAclRunner,
      });
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }

  const tmpPath = path.join(
    dir,
    `.tmp-config-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
  );

  let handle = null;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;

    if (effectivePlatform !== 'win32') {
      await fs.chmod(tmpPath, 0o600);
    }

    await fs.rename(tmpPath, safePath);

    if (effectivePlatform !== 'win32') {
      await fs.chmod(safePath, 0o600);
    }
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Pre-validates config path safety (including Git tracked/unignored guard, P2-14),
 * parses any existing config JSON, verifies directory writability, and (on Windows)
 * verifies private ACL capability BEFORE making network pairing calls that consume
 * one-time pairing codes (P1-07, P2-17).
 *
 * @param {string} configPath
 * @param {{
 *   hardenWindowsAcl?: boolean,
 *   platform?: string,
 *   windowsAclRunner?: (command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>,
 *   gitRunner?: (args: string[], cwd: string) => Promise<{ exitCode: number, stdout?: string, stderr?: string }>,
 * }} [options]
 */
export async function preflightPairConfigPath(configPath, options = {}) {
  const safePath = await assertSafeSecretConfigGitGuard(configPath, {
    gitRunner: options.gitRunner,
  });

  // Reject if target path is an existing directory
  try {
    const stat = await fs.stat(safePath);
    if (stat.isDirectory()) {
      throw new Error(`配置路径不能是目录: ${safePath}`);
    }
  } catch (err) {
    if (!err || /** @type {{ code?: string }} */ (err).code !== 'ENOENT') {
      throw err;
    }
  }

  // Parse existing config JSON BEFORE spending the one-time pairing code
  const existingConfig = await loadConfigFile(safePath, { allowMissing: true });

  // Verify output directory can be created, written atomically, and (on Windows) ACL-hardened
  const dir = path.dirname(safePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const probePath = path.join(
    dir,
    `.tmp-preflight-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let probeHandle = null;
  try {
    probeHandle = await fs.open(probePath, 'wx', 0o600);
    await probeHandle.close();
    probeHandle = null;

    const effectivePlatform = options.platform || process.platform;
    if (effectivePlatform === 'win32' && options.hardenWindowsAcl !== false) {
      const currentUserSid = await resolveCurrentWindowsUserSid(options.windowsAclRunner);
      await hardenAndVerifyWindowsPrivatePath(probePath, {
        isDirectory: false,
        currentUserSid,
        sddlTempDir: dir,
        windowsAclRunner: options.windowsAclRunner,
      });
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new Error(
      `私有配置目录不可写（已中止，未消耗一次性配对码）${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (probeHandle) {
      await probeHandle.close().catch(() => {});
    }
    await fs.rm(probePath, { force: true }).catch(() => {});
  }

  return { safePath, existingConfig };
}

/**
 * Resolves a config-relative file path against the directory containing `configPath`.
 * @param {string} configPath
 * @param {string} relativeOrAbs
 */
function resolveConfigRelativePath(configPath, relativeOrAbs) {
  if (!relativeOrAbs) return '';
  if (path.isAbsolute(relativeOrAbs)) return relativeOrAbs;
  return path.resolve(path.dirname(configPath), relativeOrAbs);
}

/**
 * Executes the `pair` workflow:
 * 1. Validates `--base-url` (fail-closed `:3001` & public HTTP block, P0-01 & P1-06).
 * 2. Pre-validates target config path safety, existing JSON integrity, and directory writability
 *    BEFORE any pairing POST so corrupted config never wastes a one-time pairing code (P2-14, P2-17).
 * 3. Calls anonymous `GET /api/v1/identity` and verifies `apiVersion === 1` + non-empty `hostId` (P1-05).
 * 4. Calls `POST /api/v1/remote-host/devices` (deviceName default `ao-push-sidecar`) and verifies returned
 *    `hostId` (if present) matches the probed `hostId` (P1-05).
 * 5. Atomically writes updated config to private path with restricted permissions (P1-07).
 *
 * @param {{
 *   baseUrl: string,
 *   code: string,
 *   configPath?: string,
 *   deviceName?: string,
 *   platform?: string,
 *   fetchImpl?: typeof fetch,
 *   hardenWindowsAcl?: boolean,
 *   logger?: ReturnType<typeof createSafeLogger>,
 * }} options
 */
export async function runPairCommand(options) {
  const baseUrlInput = String(options.baseUrl || '').trim();
  const code = String(options.code || process.env.AO_PAIRING_CODE || '').trim();
  const rawConfigPath = options.configPath || DEFAULT_CONFIG_PATH;
  const deviceName =
    String(options.deviceName || DEFAULT_DEVICE_NAME).trim() || DEFAULT_DEVICE_NAME;
  const platform = String(options.platform || process.platform).trim() || 'win32';
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const logger = options.logger || createSafeLogger({ knownSecrets: [code] });
  logger.addSecret?.(code);

  if (!baseUrlInput) {
    throw new Error('pair 命令缺少必填参数 --base-url（例如 http://192.168.1.100:3011）');
  }
  if (!code) {
    throw new Error('pair 命令缺少配对码，请传入 --code <pairCode> 或设置环境变量 AO_PAIRING_CODE');
  }

  // Step 1: Fail-closed URL validation (blocks all :3001 loopback/wildcard/domains and public HTTP)
  const safeTarget = assertSafeOrchestratorUrl(baseUrlInput);

  // Step 2: P2-14 & P2-17 preflight local config path (including Git & Windows ACL checks),
  // parse existing JSON, verify writability BEFORE HTTP so corrupted/unsafe paths never waste a one-time code!
  const { safePath: configPath, existingConfig } = await preflightPairConfigPath(rawConfigPath, {
    hardenWindowsAcl: options.hardenWindowsAcl,
    platform: options.windowsAclPlatform,
    windowsAclRunner: options.windowsAclRunner,
    gitRunner: options.gitRunner,
  });

  // Step 3: Anonymous GET /api/v1/identity with strict apiVersion===1 and valid non-empty hostId verification (P1-02, P1-05)
  const identityUrl = `${safeTarget.baseUrl}/api/v1/identity`;
  assertSafeOrchestratorUrl(identityUrl);
  const idRes = await fetchImpl(identityUrl, {
    method: 'GET',
    redirect: 'manual',
    headers: { Accept: 'application/json' },
  });
  if (idRes.status >= 300 && idRes.status < 400) {
    throw new Error(`SECURITY_BLOCKED_REDIRECT: /api/v1/identity 拒绝跟随 ${idRes.status} 重定向`);
  }
  if (!idRes.ok) {
    throw new Error(`探测主机身份失败: GET /api/v1/identity 返回 HTTP ${idRes.status}`);
  }
  const identity = await idRes.json();
  if (!identity || typeof identity !== 'object' || identity.apiVersion !== 1) {
    throw new SecurityError(
      'UNSUPPORTED_API_VERSION',
      `探测主机协议版本不兼容: GET /api/v1/identity 返回 apiVersion=${String(identity?.apiVersion)}（要求 === 1），已中止配对`,
      { apiVersion: identity?.apiVersion },
    );
  }
  const hostId = assertValidHostId(identity.hostId, 'GET /api/v1/identity hostId');

  // Step 4: POST /api/v1/remote-host/devices
  const pairUrl = `${safeTarget.baseUrl}/api/v1/remote-host/devices`;
  assertSafeOrchestratorUrl(pairUrl);
  const pairRes = await fetchImpl(pairUrl, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${code}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-AO-Expected-Host-ID': hostId,
    },
    body: JSON.stringify({ name: deviceName, platform }),
  });
  if (pairRes.status >= 300 && pairRes.status < 400) {
    throw new Error(
      `SECURITY_BLOCKED_REDIRECT: /api/v1/remote-host/devices 拒绝跟随 ${pairRes.status} 重定向`,
    );
  }
  if (!pairRes.ok) {
    const errText = redactText(await pairRes.text(), [code]).slice(0, 200);
    throw new Error(
      `设备配对失败: POST /api/v1/remote-host/devices 返回 HTTP ${pairRes.status} ${errText}`,
    );
  }

  const pairBody = await pairRes.json();
  const deviceToken = typeof pairBody?.token === 'string' ? pairBody.token.trim() : '';
  const deviceId = typeof pairBody?.deviceId === 'string' ? pairBody.deviceId.trim() : '';

  if (deviceToken) {
    logger.addSecret?.(deviceToken);
  }

  // P1-02 & P1-05: per OpenAPI ControllersPairDeviceResponse, `hostId` is REQUIRED, non-empty,
  // valid, AND MUST match the anonymously probed `identity.hostId`!
  const responseHostId = assertValidHostId(
    pairBody?.hostId,
    'POST /api/v1/remote-host/devices hostId',
  );
  if (responseHostId !== hostId) {
    throw new SecurityError(
      'HOST_IDENTITY_MISMATCH',
      `配对响应 hostId（${responseHostId}）与 /api/v1/identity 探测结果（${hostId}）不一致，已拒绝写入配置`,
      { probedHostId: hostId, responseHostId },
    );
  }

  if (!deviceToken) {
    throw new Error('配对响应缺少设备令牌 token');
  }

  // Step 5: Merge and atomically write config (P1-07, P2-14, P2-17 distinguish post-pair save failure)
  const nextConfig = {
    ...existingConfig,
    orchestrator: {
      ...existingConfig.orchestrator,
      baseUrl: safeTarget.baseUrl,
      hostId,
      deviceId,
      deviceName,
      token: deviceToken,
    },
  };
  try {
    await saveConfigFile(configPath, nextConfig, {
      logger,
      hardenWindowsAcl: options.hardenWindowsAcl,
      platform: options.windowsAclPlatform,
      windowsAclRunner: options.windowsAclRunner,
      gitRunner: options.gitRunner,
    });
  } catch (saveErr) {
    throw new Error(
      `服务端已完成设备配对（一次性配对码已消耗，请勿自动重放同一配对码），但保存本地配置失败 (${configPath}): ${redactText(saveErr instanceof Error ? saveErr.message : String(saveErr), [code, deviceToken])}`,
    );
  }

  const summary = {
    ok: true,
    baseUrl: safeTarget.baseUrl,
    hostId,
    apiVersion: 1,
    deviceId,
    deviceName,
    credential: pairBody?.credential || 'pairing-code',
    tokenPreview: maskSecret(deviceToken),
    configPath,
  };

  logger.info('配对成功，已写入专属设备令牌（已脱敏）', summary);
  return summary;
}

/**
 * Executes the `test-push` workflow using configured Huawei Service Account JSON and Push Tokens
 * (plus optional Webhook channel when requested or enabled).
 * P2-11: surfaces three-state `status` (`success` / `partial_success` / `failed`), failed counts,
 * and masked failed tokens clearly.
 *
 * @param {{
 *   configPath?: string,
 *   title?: string,
 *   body?: string,
 *   sessionId?: string,
 *   route?: string,
 *   pushToken?: string,
 *   testMessage?: boolean,
 *   includeWebhook?: boolean,
 *   fetchImpl?: typeof fetch,
 *   nowFn?: () => number,
 *   logger?: ReturnType<typeof createSafeLogger>,
 * }} [options]
 */
export async function runTestPushCommand(options = {}) {
  const configPath = path.resolve(options.configPath || DEFAULT_CONFIG_PATH);
  const config = await loadConfigFile(configPath);
  const logger = options.logger || createSafeLogger();

  if (config.orchestrator?.token) logger.addSecret?.(config.orchestrator.token);
  if (config.webhook?.url) logger.addSecret?.(config.webhook.url);
  if (config.webhook?.secret) logger.addSecret?.(config.webhook.secret);

  const notification = {
    id: `test-${Date.now()}`,
    type: 'needs_input',
    title: options.title || '[AO 测试推送] 华为 Push Kit v3 通道连通验证',
    body: options.body || '收到此通知表示 PC 本地推送中继与手机端点击直达链路已就绪',
    sessionId: options.sessionId || '',
    route: options.route || (options.sessionId ? '' : '/approvals'),
  };

  const results = [];

  if (config.huaweiPush?.enabled !== false) {
    const saPath = resolveConfigRelativePath(
      configPath,
      config.huaweiPush?.serviceAccountPath || './service-account.local.json',
    );
    const serviceAccount = await loadServiceAccountFile(saPath);
    logger.addSecret?.(serviceAccount.privateKeyPem);

    const tokens = options.pushToken
      ? [options.pushToken]
      : Array.isArray(config.huaweiPush?.pushTokens)
        ? config.huaweiPush.pushTokens
        : [];
    for (const t of tokens) logger.addSecret?.(t);

    const client = new HuaweiPushClient({
      serviceAccount,
      pushTokens: tokens,
      category: config.huaweiPush?.category,
      testMessage:
        options.testMessage !== undefined ? options.testMessage : config.huaweiPush?.testMessage,
      ttl: config.huaweiPush?.ttl,
      hostId: config.orchestrator?.hostId || '',
      jwtCacheTtlMs: config.huaweiPush?.jwtCacheTtlMs,
      timeoutMs: config.huaweiPush?.timeoutMs,
      fetchImpl: options.fetchImpl,
      nowFn: options.nowFn,
      logger,
    });

    const huaweiResult = await client.sendNotification(notification);
    results.push(huaweiResult);
  }

  if (options.includeWebhook || (config.webhook?.enabled && config.webhook?.url)) {
    const webhook = new WebhookNotifier({
      ...config.webhook,
      hostId: config.orchestrator?.hostId || '',
      fetchImpl: options.fetchImpl,
      nowFn: options.nowFn,
      logger,
    });
    if (webhook.isActive()) {
      results.push(await webhook.sendNotification(notification));
    }
  }

  if (results.length === 0) {
    throw new Error(
      '未启用任何推送通道（请检查配置文件中的 huaweiPush 或 webhook 配置）',
    );
  }

  // P2-11: three-state receipt (success / partial_success / failed)
  const allFullSuccess = results.every(
    (r) =>
      r.ok === true &&
      r.deliveryState !== 'partial_success' &&
      r.deliveryState !== 'partial_retryable' &&
      r.status !== 'partial_success' &&
      r.status !== 'partial_retryable',
  );
  const anyPartialOrDelivered = results.some(
    (r) =>
      r.ok === true ||
      r.delivered === true ||
      r.partialDelivered === true ||
      r.deliveryState === 'partial_success' ||
      r.deliveryState === 'partial_retryable' ||
      r.status === 'partial_success' ||
      r.status === 'partial_retryable',
  );
  const status = allFullSuccess ? 'success' : anyPartialOrDelivered ? 'partial_success' : 'failed';
  const failedCount = results.reduce(
    (sum, r) => sum + (typeof r.failedCount === 'number' ? r.failedCount : r.ok ? 0 : 1),
    0,
  );
  const failedMaskedTokens = results.flatMap((r) =>
    Array.isArray(r.failedMaskedTokens) ? r.failedMaskedTokens : [],
  );

  const receipt = {
    ok: status === 'success',
    status,
    partialSuccess: status === 'partial_success',
    failedCount,
    failedMaskedTokens,
    results,
  };

  if (status === 'success') {
    logger.info('测试推送全部成功', receipt);
  } else if (status === 'partial_success') {
    logger.warn('测试推送部分成功（存在失败设备或通道），请核对失败数与脱敏设备标识', receipt);
  } else {
    logger.error('测试推送失败', receipt);
  }

  return receipt;
}

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB

/**
 * Prepares a safe appending log writer for background daemon execution (`--log-file`).
 * Rotates files larger than 5 MiB on startup so disk usage stays bounded.
 *
 * @param {string} logFilePath
 * @returns {Promise<(line: string) => void>}
 */
export async function createFileLogWriter(logFilePath) {
  const resolved = path.resolve(String(logFilePath || '').trim());
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const stat = await fs.stat(resolved);
    if (stat.isFile() && stat.size > MAX_LOG_FILE_BYTES) {
      await fs.rename(resolved, `${resolved}.prev`).catch(() => {});
    }
  } catch {
    // file does not exist yet
  }
  return (line) => {
    try {
      fsSync.appendFileSync(resolved, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // never crash the relay loop on transient log write failure
    }
  };
}

/**
 * Constructs and starts the foreground `PushRelayEngine` from the configured file.
 * - Enforces fail-closed `:3001` & HTTPS rules (P0-01, P1-06).
 * - Requires persisted `hostId` and runs anonymous `/api/v1/identity` before any Bearer call (P1-05).
 * - Registers `SIGINT` / `SIGTERM` handlers BEFORE `engine.start()` (P2-06).
 * - Logs ONLY `provider` and `origin` for Webhook channels (P1-08).
 * - Starts the authenticated LAN Push Token sync HTTP server (default `:3019`, never `:3001`)
 *   and hot-updates / hot-activates Huawei Push Kit without restarting the Sidecar.
 *
 * @param {{
 *   configPath?: string,
 *   statePath?: string,
 *   logFile?: string,
 *   fetchImpl?: typeof fetch,
 *   nowFn?: () => number,
 *   logger?: ReturnType<typeof createSafeLogger>,
 *   registerSignals?: boolean,
 *   tokenSync?: boolean | { enabled?: boolean, host?: string, port?: number },
 *   tokenSyncHost?: string,
 *   tokenSyncPort?: number,
 *   hardenWindowsAcl?: boolean,
 *   windowsAclPlatform?: string,
 *   windowsAclRunner?: (command: string, args: string[]) => Promise<{ stdout?: string, stderr?: string }>,
 *   gitRunner?: (args: string[], cwd: string) => Promise<{ exitCode: number, stdout?: string, stderr?: string }>,
 *   resolveSyncRemoteAddress?: (req: import('node:http').IncomingMessage) => string,
 * }} [options]
 */
export async function runStartCommand(options = {}) {
  const configPath = path.resolve(options.configPath || DEFAULT_CONFIG_PATH);
  const config = await loadConfigFile(configPath);
  let logger = options.logger;
  if (!logger) {
    if (options.logFile && String(options.logFile).trim()) {
      const fileWriter = await createFileLogWriter(String(options.logFile).trim());
      logger = createSafeLogger({ writer: fileWriter });
    } else {
      logger = createSafeLogger();
    }
  }

  assertSafeOrchestratorUrl(config.orchestrator?.baseUrl || '');
  if (!config.orchestrator?.token) {
    throw new Error(
      `配置文件 ${configPath} 缺少 orchestrator.token，请先运行: node src/cli.mjs pair --base-url <URL> --code <PAIR_CODE>`,
    );
  }
  if (!config.orchestrator?.hostId || !String(config.orchestrator.hostId).trim()) {
    throw new SecurityError(
      'MISSING_ORCHESTRATOR_HOST_ID',
      `配置文件 ${configPath} 缺少 orchestrator.hostId，无法执行匿名身份核验，请重新运行 pair 命令绑定主机身份`,
    );
  }
  const validatedHostId = assertValidHostId(config.orchestrator.hostId, 'config.orchestrator.hostId');
  logger.addSecret?.(config.orchestrator.token);

  // Resolve effective LAN Token Sync server settings and enforce port red-line fail-closed
  const tokenSyncOpt =
    options.tokenSync && typeof options.tokenSync === 'object' ? options.tokenSync : null;
  const tokenSyncEnabled =
    options.tokenSync === false
      ? false
      : tokenSyncOpt && typeof tokenSyncOpt.enabled === 'boolean'
        ? tokenSyncOpt.enabled
        : config.tokenSync?.enabled !== false;
  const tokenSyncHost =
    (typeof options.tokenSyncHost === 'string' && options.tokenSyncHost.trim()) ||
    (tokenSyncOpt && typeof tokenSyncOpt.host === 'string' && tokenSyncOpt.host.trim()) ||
    (typeof config.tokenSync?.host === 'string' && config.tokenSync.host.trim()) ||
    DEFAULT_TOKEN_SYNC_HOST;
  const rawTokenSyncPort =
    options.tokenSyncPort !== undefined
      ? options.tokenSyncPort
      : tokenSyncOpt && tokenSyncOpt.port !== undefined
        ? tokenSyncOpt.port
        : config.tokenSync?.port !== undefined
          ? config.tokenSync.port
          : DEFAULT_TOKEN_SYNC_PORT;
  const tokenSyncPort = tokenSyncEnabled ? assertSafeTokenSyncPort(rawTokenSyncPort) : 0;

  const notifiers = [];
  /** @type {HuaweiPushClient | null} */
  let huaweiClient = null;

  const createHuaweiClientFromConfig = async (tokens) => {
    const saPath = resolveConfigRelativePath(
      configPath,
      config.huaweiPush?.serviceAccountPath || './service-account.local.json',
    );
    const serviceAccount = await loadServiceAccountFile(saPath);
    logger.addSecret?.(serviceAccount.privateKeyPem);
    for (const t of tokens) logger.addSecret?.(t);

    return {
      serviceAccount,
      client: new HuaweiPushClient({
        serviceAccount,
        pushTokens: tokens,
        category: config.huaweiPush?.category,
        testMessage: config.huaweiPush?.testMessage,
        ttl: config.huaweiPush?.ttl,
        hostId: validatedHostId,
        jwtCacheTtlMs: config.huaweiPush?.jwtCacheTtlMs,
        timeoutMs: config.huaweiPush?.timeoutMs,
        fetchImpl: options.fetchImpl,
        nowFn: options.nowFn,
        logger,
      }),
    };
  };

  if (config.huaweiPush?.enabled !== false) {
    const tokens = (config.huaweiPush?.pushTokens || []).filter(
      (t) => typeof t === 'string' && t.trim() && !t.includes('<PASTE_'),
    );
    // P1-09: NEVER register Huawei Push as an active channel when zero valid pushTokens are configured;
    // otherwise NO_PUSH_TOKENS would be classified as permanent failure and drop pending deliveries!
    if (tokens.length === 0) {
      logger.warn(
        'Huawei Push Kit 已启用但未配置有效 pushTokens，已跳过注册活跃通道（等待客户端局域网自动同步后热激活，待投递消息将保持延迟保留，不会误删）',
        { tokenCount: 0 },
      );
    } else {
      const { serviceAccount, client } = await createHuaweiClientFromConfig(tokens);
      huaweiClient = client;
      notifiers.push(huaweiClient);
      logger.info('已加载 Huawei Push Kit v3 主通道', {
        projectId: serviceAccount.projectId,
        category: huaweiClient.category,
        testMessage: huaweiClient.testMessage,
        tokenCount: tokens.length,
        maskedTokens: tokens.map(maskPushToken),
      });
    }
  }

  if (config.webhook?.enabled && config.webhook?.url) {
    logger.addSecret?.(config.webhook.url);
    if (config.webhook.secret) logger.addSecret?.(config.webhook.secret);
    const webhook = new WebhookNotifier({
      ...config.webhook,
      hostId: validatedHostId,
      fetchImpl: options.fetchImpl,
      nowFn: options.nowFn,
      logger,
    });
    notifiers.push(webhook);
    // P1-08: Webhook startup logs strictly record provider and origin only.
    logger.info('已加载可选 Webhook 副通道', {
      provider: webhook.provider,
      origin: webhook.origin,
    });
  }

  const statePath = options.statePath
    ? path.resolve(options.statePath)
    : resolveConfigRelativePath(configPath, config.relay?.statePath || './state.local.json');

  const engine = new PushRelayEngine({
    baseUrl: config.orchestrator.baseUrl,
    token: config.orchestrator.token,
    hostId: validatedHostId,
    notifiers,
    statePath,
    filter: config.filter,
    eventWhitelist: config.filter?.events || config.relay?.eventWhitelist,
    notifyOnTurnComplete: config.filter?.notifyOnTurnComplete,
    graceMs: config.relay?.graceMs,
    graceEventTypes: config.relay?.graceEventTypes,
    sessionDebounceMs: config.relay?.sessionDebounceMs,
    sessionStateMaxEntries: config.relay?.sessionStateMaxEntries,
    dedupMaxEntries: config.relay?.dedupMaxEntries,
    dedupTtlMs: config.relay?.dedupTtlMs,
    quietHours: config.relay?.quietHours,
    sseIdleTimeoutMs: config.relay?.sseIdleTimeoutMs,
    sseConnectTimeoutMs: config.relay?.sseConnectTimeoutMs,
    requestTimeoutMs: config.relay?.requestTimeoutMs,
    sseMaxFrameBytes: config.relay?.sseMaxFrameBytes,
    sseMaxBufferBytes: config.relay?.sseMaxBufferBytes,
    maxUnresolvedPages: config.relay?.maxUnresolvedPages,
    reconcileOnStart: config.relay?.reconcileOnStart,
    fetchImpl: options.fetchImpl,
    nowFn: options.nowFn,
    logger,
  });

  /** @type {TokenSyncServer | null} */
  let tokenSyncServer = null;
  if (tokenSyncEnabled) {
    tokenSyncServer = new TokenSyncServer({
      host: tokenSyncHost,
      port: tokenSyncPort,
      hostId: validatedHostId,
      orchestratorBaseUrl: config.orchestrator.baseUrl,
      fetchImpl: options.fetchImpl,
      nowFn: options.nowFn,
      logger,
      resolveRemoteAddress: options.resolveSyncRemoteAddress,
      getPushTokens: () =>
        Array.isArray(config.huaweiPush?.pushTokens) ? [...config.huaweiPush.pushTokens] : [],
      onRegisterToken: async ({ pushToken, tokens, added, changed }) => {
        logger.addSecret?.(pushToken);
        const nextConfig = {
          ...config,
          huaweiPush: {
            ...config.huaweiPush,
            pushTokens: [...tokens],
          },
        };

        if (changed || added) {
          await saveConfigFile(configPath, nextConfig, {
            logger,
            hardenWindowsAcl: options.hardenWindowsAcl,
            platform: options.windowsAclPlatform,
            windowsAclRunner: options.windowsAclRunner,
            gitRunner: options.gitRunner,
          });
          config.huaweiPush.pushTokens = [...tokens];
        }

        // Hot-update existing HuaweiPushClient OR hot-mount a fresh one if Sidecar started with zero tokens
        if (huaweiClient) {
          huaweiClient.setPushTokens(tokens);
          engine.triggerDeferredDeliveries();
        } else if (config.huaweiPush?.enabled !== false && tokens.length > 0) {
          try {
            const { serviceAccount, client } = await createHuaweiClientFromConfig(tokens);
            huaweiClient = client;
            engine.upsertNotifier(huaweiClient);
            logger.info('收到局域网 Push Token 后已热激活 Huawei Push Kit v3 主通道（无需重启）', {
              projectId: serviceAccount.projectId,
              category: huaweiClient.category,
              testMessage: huaweiClient.testMessage,
              tokenCount: tokens.length,
              maskedTokens: tokens.map(maskPushToken),
            });
          } catch (activateErr) {
            logger.warn(
              'Push Token 已安全持久化到配置文件，但暂未能热激活 Huawei Push Kit 通道（请检查 serviceAccountPath）',
              {
                error: activateErr,
                tokenCount: tokens.length,
              },
            );
          }
        }
      },
    });
    engine.tokenSyncServer = tokenSyncServer;
    engine.addStopHook(() => tokenSyncServer.close());
  }

  // P2-06: register SIGINT / SIGTERM handlers BEFORE `await engine.start()` so shutdown
  // interrupts slow startup identity verification or initial reconciliation immediately.
  let onSigInt = null;
  let onSigTerm = null;
  if (options.registerSignals !== false) {
    let shuttingDown = false;
    const shutdown = async (signalName) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`收到 ${signalName}，正在优雅关闭推送中继...`);
      await engine.stop();
      process.exitCode = 0;
    };
    onSigInt = () => {
      void shutdown('SIGINT');
    };
    onSigTerm = () => {
      void shutdown('SIGTERM');
    };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }

  try {
    await engine.start();
    if (tokenSyncServer && !engine.stopped) {
      await tokenSyncServer.start();
    }
  } catch (err) {
    if (onSigInt) process.removeListener('SIGINT', onSigInt);
    if (onSigTerm) process.removeListener('SIGTERM', onSigTerm);
    await engine.stop().catch(() => {});
    throw err;
  }

  return engine;
}

/**
 * Main CLI dispatcher.
 * @param {string[]} argv
 */
export async function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (flags.help || !command || command === 'help') {
    console.log(formatHelpText());
    return 0;
  }

  if (command === 'pair') {
    await runPairCommand({
      baseUrl: String(flags['base-url'] || ''),
      code: String(flags.code || ''),
      configPath: flags.config ? String(flags.config) : DEFAULT_CONFIG_PATH,
      deviceName: flags['device-name'] ? String(flags['device-name']) : DEFAULT_DEVICE_NAME,
    });
    return 0;
  }

  if (command === 'test-push') {
    const rawSession = flags.session || flags['session-id'];
    const receipt = await runTestPushCommand({
      configPath: flags.config ? String(flags.config) : DEFAULT_CONFIG_PATH,
      title: flags.title ? String(flags.title) : undefined,
      body: flags.body ? String(flags.body) : undefined,
      sessionId: rawSession ? String(rawSession) : undefined,
      route: flags.route ? String(flags.route) : undefined,
      pushToken: flags.token ? String(flags.token) : undefined,
      testMessage: flags['no-test-message'] ? false : undefined,
      includeWebhook: Boolean(flags.webhook),
    });
    return receipt.ok ? 0 : 1;
  }

  if (command === 'start') {
    await runStartCommand({
      configPath: flags.config ? String(flags.config) : DEFAULT_CONFIG_PATH,
      statePath: flags.state ? String(flags.state) : undefined,
      logFile: flags['log-file'] ? String(flags['log-file']) : undefined,
      tokenSync: flags['no-token-sync'] ? false : undefined,
      tokenSyncHost: flags['token-sync-host'] ? String(flags['token-sync-host']) : undefined,
      tokenSyncPort:
        flags['token-sync-port'] !== undefined ? Number(flags['token-sync-port']) : undefined,
    });
    return 0;
  }

  throw new Error(`未知子命令: "${command}"（支持: pair, test-push, start）`);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  main().then(
    (exitCode) => {
      if (typeof exitCode === 'number' && exitCode !== 0) {
        process.exitCode = exitCode;
      }
    },
    (err) => {
      const safeMessage = redactText(err instanceof Error ? err.message : String(err));
      const line = `${new Date().toISOString()} [ERROR] ${safeMessage}`;
      console.error(line);
      try {
        const logIdx = process.argv.indexOf('--log-file');
        const eqArg = process.argv.find((a) => a.startsWith('--log-file='));
        const logTarget =
          logIdx >= 0 && process.argv[logIdx + 1]
            ? process.argv[logIdx + 1]
            : eqArg
              ? eqArg.slice('--log-file='.length)
              : '';
        if (logTarget) {
          fsSync.mkdirSync(path.dirname(path.resolve(logTarget)), { recursive: true });
          fsSync.appendFileSync(path.resolve(logTarget), `${line}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
        }
      } catch {
        // ignore log fallback errors
      }
      process.exitCode = 1;
    },
  );
}
