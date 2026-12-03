/**
 * Optional pluggable Webhook notifier (secondary strong-alert channel).
 *
 * Disabled by default. Users who want guaranteed lock-screen ring/vibration
 * alongside Huawei Push Kit v3 can fill a single Webhook URL (Feishu / WeCom /
 * DingTalk / generic HTTPS) in `config.local.json`.
 *
 * Security:
 * - Requires strict HTTPS and blocks loopback / `:3001` targets.
 * - P1-08: Logs ONLY `provider` and `origin` (never path, query, or fragment),
 *   and registers full webhook URL + secret with the logger redactor.
 * - P2-13: Known providers (Feishu / WeCom / DingTalk) require valid JSON and
 *   explicit business success codes (`code===0` / `StatusCode===0` / `errcode===0`);
 *   `generic` retains HTTP 2xx success semantics.
 */

import crypto from 'node:crypto';
import { buildClickAction } from './huaweiPush.mjs';
import {
  assertSafeWebhookUrl,
  assertValidHostId,
  createLinkedTimeoutSignal,
  extractSafeUrlOrigin,
  redactText,
} from './security.mjs';

const TYPE_LABELS = {
  needs_input: '需要人工输入 / 工具审批',
  ready_to_merge: 'PR 已就绪可合并',
  review_changes_requested: '代码审查要求修改',
  review_completed: '代码审查已完成',
  pr_merged: 'PR 已合并',
  pr_closed_unmerged: 'PR 已关闭（未合并）',
  turn_completed: '回复已完成',
};

/**
 * Infers webhook provider from hostname when `provider === 'auto'`.
 * @param {string} rawUrl
 * @param {string} [configuredProvider]
 * @returns {'feishu' | 'wecom' | 'dingtalk' | 'generic'}
 */
export function detectWebhookProvider(rawUrl, configuredProvider = 'auto') {
  const explicit = String(configuredProvider || 'auto').trim().toLowerCase();
  if (
    explicit === 'feishu' ||
    explicit === 'wecom' ||
    explicit === 'dingtalk' ||
    explicit === 'generic'
  ) {
    return explicit;
  }
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (
      host === 'open.feishu.cn' ||
      host.endsWith('.feishu.cn') ||
      host === 'open.larksuite.com' ||
      host.endsWith('.larksuite.com')
    ) {
      return 'feishu';
    }
    if (host === 'qyapi.weixin.qq.com') {
      return 'wecom';
    }
    if (host === 'oapi.dingtalk.com') {
      return 'dingtalk';
    }
  } catch {
    // fallback to generic
  }
  return 'generic';
}

/**
 * Signs a Feishu custom bot webhook payload (HMAC-SHA256 with `${timestamp}\n${secret}` as key).
 * @param {string} secret
 * @param {number} timestampSec
 */
export function computeFeishuSignature(secret, timestampSec) {
  const stringToSign = `${timestampSec}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).digest('base64');
}

/**
 * Signs a DingTalk custom bot webhook request (HMAC-SHA256 with secret over `${timestampMs}\n${secret}`).
 * @param {string} secret
 * @param {number} timestampMs
 */
export function computeDingTalkSignature(secret, timestampMs) {
  const stringToSign = `${timestampMs}\n${secret}`;
  return crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
}

/**
 * Builds an optional HTTPS jump URL if the user hosts a tiny redirector page.
 * @param {string} openBridgeBaseUrl
 * @param {string} deepLinkUri
 * @returns {string}
 */
function buildOptionalOpenLink(openBridgeBaseUrl, deepLinkUri) {
  const trimmed = String(openBridgeBaseUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== 'https:') return '';
    parsed.searchParams.set('to', deepLinkUri);
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Builds the provider-specific JSON payload for Feishu, WeCom, DingTalk, or generic webhooks.
 *
 * @param {'feishu' | 'wecom' | 'dingtalk' | 'generic'} provider
 * @param {{
 *   id?: string,
 *   notificationId?: string,
 *   type?: string,
 *   targetKind?: string,
 *   target?: { kind?: string, sessionId?: string, prUrl?: string } | null,
 *   title: string,
 *   body: string,
 *   sessionId?: string,
 *   prUrl?: string,
 *   uri?: string,
 *   route?: string,
 * }} notification
 * @param {{ hostId?: string, secret?: string, openBridgeBaseUrl?: string, nowMs?: number }} [options]
 */
export function buildWebhookPayload(provider, notification, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const title = redactText(notification.title || 'AO 通知').trim();
  const body = redactText(notification.body || '').trim();
  const typeLabel = TYPE_LABELS[notification.type || ''] || notification.type || '系统通知';
  const clickAction = buildClickAction(notification, options.hostId || '');
  const openLink = buildOptionalOpenLink(options.openBridgeBaseUrl || '', clickAction.uri);

  const lines = [
    `事件类型：${typeLabel}`,
    notification.sessionId ? `会话：${redactText(notification.sessionId)}` : '',
    body ? `详情：${body}` : '',
    `目标路由：${clickAction.uri}`,
    openLink ? `快捷打开：${openLink}` : '',
  ].filter(Boolean);
  const summaryText = lines.join('\n');

  if (provider === 'feishu') {
    const payload = {
      msg_type: 'post',
      content: {
        post: {
          zh_cn: {
            title,
            content: [
              [{ tag: 'text', text: summaryText }],
              ...(openLink ? [[{ tag: 'a', text: '打开 AO 客户端', href: openLink }]] : []),
            ],
          },
        },
      },
    };
    if (options.secret) {
      const timestamp = String(Math.floor(nowMs / 1000));
      payload.timestamp = timestamp;
      payload.sign = computeFeishuSignature(options.secret, Number(timestamp));
    }
    return payload;
  }

  if (provider === 'wecom') {
    const mdLines = [
      `### ${title}`,
      `> 类型：${typeLabel}`,
      notification.sessionId ? `> 会话：\`${redactText(notification.sessionId)}\`` : '',
      body ? `\n${body}` : '',
      `\n目标路由：\`${clickAction.uri}\``,
      openLink ? `[打开 AO 客户端](${openLink})` : '',
    ].filter(Boolean);
    return {
      msgtype: 'markdown',
      markdown: {
        content: mdLines.join('\n'),
      },
    };
  }

  if (provider === 'dingtalk') {
    const mdLines = [
      `### ${title}`,
      `- **类型**：${typeLabel}`,
      notification.sessionId ? `- **会话**：\`${redactText(notification.sessionId)}\`` : '',
      body ? `- **详情**：${body}` : '',
      `- **目标路由**：\`${clickAction.uri}\``,
      openLink ? `- [打开 AO 客户端](${openLink})` : '',
    ].filter(Boolean);
    return {
      msgtype: 'markdown',
      markdown: {
        title,
        text: mdLines.join('\n'),
      },
    };
  }

  return {
    title,
    body,
    type: notification.type || '',
    typeLabel,
    sessionId: notification.sessionId || '',
    notificationId: String(notification.notificationId ?? notification.id ?? ''),
    hostId: options.hostId || '',
    deepLink: clickAction.uri,
    route: clickAction.data.route,
    openLink: openLink || undefined,
    timestamp: new Date(nowMs).toISOString(),
  };
}

/**
 * Optional secondary Webhook notifier (default disabled).
 */
export class WebhookNotifier {
  /**
   * @param {{
   *   enabled?: boolean,
   *   provider?: 'auto' | 'feishu' | 'wecom' | 'dingtalk' | 'generic',
   *   url?: string,
   *   secret?: string,
   *   openBridgeBaseUrl?: string,
   *   hostId?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   *   logger?: { info: Function, warn: Function, error: Function, addSecret?: Function },
   * }} [options]
   */
  constructor(options = {}) {
    this.enabled = Boolean(options.enabled);
    this.url = typeof options.url === 'string' ? options.url.trim() : '';
    this.secret = typeof options.secret === 'string' ? options.secret.trim() : '';
    this.openBridgeBaseUrl =
      typeof options.openBridgeBaseUrl === 'string' ? options.openBridgeBaseUrl.trim() : '';
    // P1-02: reject invalid/overlong hostId at construction instead of silently clearing.
    this.hostId =
      options.hostId !== undefined && options.hostId !== null && options.hostId !== ''
        ? assertValidHostId(options.hostId, 'WebhookNotifier.hostId')
        : '';
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 8000;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.logger = options.logger || null;

    if (this.url) this.logger?.addSecret?.(this.url);
    if (this.secret) this.logger?.addSecret?.(this.secret);

    if (this.enabled && this.url) {
      const checked = assertSafeWebhookUrl(this.url);
      this.origin = checked.origin;
      this.redactedUrl = checked.origin;
      this.provider = detectWebhookProvider(this.url, options.provider);
    } else {
      this.origin = this.url ? extractSafeUrlOrigin(this.url) : '';
      this.redactedUrl = this.origin;
      this.provider = detectWebhookProvider(this.url, options.provider);
    }
    this.channelId = `webhook:${this.provider}`;
  }

  isActive() {
    return this.enabled && this.url.length > 0;
  }

  /**
   * @param {{
   *   id?: string,
   *   notificationId?: string,
   *   type?: string,
   *   targetKind?: string,
   *   target?: { kind?: string, sessionId?: string, prUrl?: string } | null,
   *   title: string,
   *   body: string,
   *   sessionId?: string,
   *   prUrl?: string,
   *   uri?: string,
   *   route?: string,
   * }} notification
   * @param {{ signal?: AbortSignal | null }} [sendOptions]
   */
  async sendNotification(notification, sendOptions = {}) {
    if (!this.isActive()) {
      return {
        ok: true,
        skipped: true,
        channel: 'webhook',
        provider: this.provider,
        origin: this.origin,
        reason: 'disabled',
        retryable: false,
      };
    }

    // Re-validate before every dispatch.
    const checked = assertSafeWebhookUrl(this.url);
    const parentSignal = sendOptions?.signal || null;
    if (parentSignal?.aborted) {
      return {
        ok: false,
        channel: 'webhook',
        provider: this.provider,
        origin: checked.origin,
        target: checked.origin,
        httpStatus: 0,
        code: 'ABORTED',
        retryable: true,
        aborted: true,
        diagnosis: '推送中继正在停止，已中止 Webhook 投递并保留待重试任务',
      };
    }

    const nowMs = this.nowFn();
    const payload = buildWebhookPayload(this.provider, notification, {
      hostId: this.hostId,
      secret: this.secret,
      openBridgeBaseUrl: this.openBridgeBaseUrl,
      nowMs,
    });

    // N06: keep per-request DingTalk signed URL & signature strictly inside local request
    // redaction context — NEVER append ephemeral timestamped URLs to the global logger secretSet!
    let requestUrl = this.url;
    let perRequestSign = '';
    if (this.provider === 'dingtalk' && this.secret) {
      const signedUrl = new URL(this.url);
      perRequestSign = computeDingTalkSignature(this.secret, nowMs);
      signedUrl.searchParams.set('timestamp', String(nowMs));
      signedUrl.searchParams.set('sign', perRequestSign);
      requestUrl = signedUrl.toString();
    }
    const requestSecrets = [this.url, requestUrl, this.secret, perRequestSign].filter(Boolean);

    const linked = createLinkedTimeoutSignal(this.timeoutMs, parentSignal);

    try {
      const res = await this.fetchImpl(requestUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: linked.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          channel: 'webhook',
          provider: this.provider,
          origin: checked.origin,
          target: checked.origin,
          httpStatus: res.status,
          code: 'SECURITY_BLOCKED_REDIRECT',
          retryable: false,
          diagnosis: `Webhook 拒绝跟随 ${res.status} 重定向`,
        };
      }

      const rawText = await res.text();
      let parsed = null;
      if (rawText && rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      const providerOk = evaluateWebhookProviderResponse(this.provider, res.status, parsed);
      const safeDiagnosis = redactText(providerOk.diagnosis, requestSecrets);
      const result = {
        ok: providerOk.ok,
        channel: 'webhook',
        provider: this.provider,
        origin: checked.origin,
        target: checked.origin,
        httpStatus: res.status,
        code: providerOk.code,
        retryable: providerOk.retryable,
        diagnosis: safeDiagnosis,
      };

      // P1-08: Webhook logs strictly emit provider and origin ONLY (never path, query, or fragment).
      if (this.logger) {
        if (result.ok) {
          this.logger.info('Webhook 副通道投递成功', {
            provider: this.provider,
            origin: checked.origin,
            httpStatus: res.status,
          });
        } else {
          this.logger.warn('Webhook 副通道投递失败', {
            provider: this.provider,
            origin: checked.origin,
            httpStatus: res.status,
            code: result.code,
            diagnosis: result.diagnosis,
          });
        }
      }

      return result;
    } catch (err) {
      const parentAborted = linked.isParentAborted();
      const isAbort = parentAborted || linked.isTimedOut() || (err instanceof Error && err.name === 'AbortError');
      const result = {
        ok: false,
        channel: 'webhook',
        provider: this.provider,
        origin: checked.origin,
        target: checked.origin,
        httpStatus: 0,
        code: parentAborted ? 'ABORTED' : isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        retryable: true,
        ...(parentAborted ? { aborted: true } : {}),
        diagnosis: parentAborted
          ? '推送中继正在停止，已中止 Webhook 投递并保留待重试任务'
          : isAbort
            ? `Webhook 请求超时 (${this.timeoutMs}ms)`
            : `Webhook 请求失败: ${redactText(err instanceof Error ? err.message : String(err), requestSecrets)}`,
      };
      if (parentAborted) {
        this.logger?.info('Webhook 副通道投递已随引擎停机中止', {
          provider: this.provider,
          origin: checked.origin,
          code: result.code,
        });
      } else {
        this.logger?.warn('Webhook 副通道异常', {
          provider: this.provider,
          origin: checked.origin,
          code: result.code,
          diagnosis: result.diagnosis,
        });
      }
      return result;
    } finally {
      linked.cleanup();
    }
  }
}

/**
 * Evaluates a Webhook HTTP response per provider contract (P2-13).
 * Known providers (`feishu`, `wecom`, `dingtalk`) require valid JSON objects and explicit
 * business success codes (`code===0` / `StatusCode===0` / `errcode===0`).
 * `generic` retains standard HTTP 2xx success semantics.
 *
 * @param {'feishu' | 'wecom' | 'dingtalk' | 'generic'} provider
 * @param {number} httpStatus
 * @param {unknown} parsed
 */
export function evaluateWebhookProviderResponse(provider, httpStatus, parsed) {
  if (httpStatus < 200 || httpStatus >= 300) {
    return {
      ok: false,
      code: `HTTP_${httpStatus}`,
      retryable: httpStatus === 429 || httpStatus >= 500,
      diagnosis: `Webhook HTTP 错误 (${httpStatus})`,
    };
  }

  if (provider === 'generic') {
    return { ok: true, code: 'OK', retryable: false, diagnosis: 'Webhook 投递成功' };
  }

  // Known providers MUST return a valid non-array JSON object.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'INVALID_PROVIDER_RESPONSE',
      retryable: false,
      diagnosis: `${provider} Webhook 响应不是合法 JSON 对象（可能命中登录/HTML 错误页或空正文）`,
    };
  }

  const obj = /** @type {Record<string, unknown>} */ (parsed);

  if (provider === 'feishu') {
    const hasCode = Object.prototype.hasOwnProperty.call(obj, 'code') && obj.code !== undefined;
    const hasStatusCode =
      Object.prototype.hasOwnProperty.call(obj, 'StatusCode') && obj.StatusCode !== undefined;

    if (!hasCode && !hasStatusCode) {
      return {
        ok: false,
        code: 'MISSING_BUSINESS_CODE',
        retryable: false,
        diagnosis: '飞书 Webhook 响应缺少 code / StatusCode 业务状态码',
      };
    }

    const codeOk = !hasCode || obj.code === 0;
    const statusCodeOk = !hasStatusCode || obj.StatusCode === 0;
    if (codeOk && statusCodeOk) {
      return { ok: true, code: '0', retryable: false, diagnosis: '飞书 Webhook 投递成功' };
    }

    const failCode = !codeOk ? obj.code : obj.StatusCode;
    return {
      ok: false,
      code: String(failCode),
      retryable: false,
      diagnosis: `飞书 Webhook 返回错误: ${redactText(obj.msg || obj.StatusMessage || failCode)}`,
    };
  }

  if (provider === 'wecom' || provider === 'dingtalk') {
    const label = provider === 'wecom' ? '企业微信' : '钉钉';
    const hasErrcode =
      Object.prototype.hasOwnProperty.call(obj, 'errcode') && obj.errcode !== undefined;
    if (!hasErrcode) {
      return {
        ok: false,
        code: 'MISSING_BUSINESS_CODE',
        retryable: false,
        diagnosis: `${label} Webhook 响应缺少 errcode 业务状态码`,
      };
    }
    if (obj.errcode === 0) {
      return { ok: true, code: '0', retryable: false, diagnosis: `${label} Webhook 投递成功` };
    }
    return {
      ok: false,
      code: String(obj.errcode),
      retryable: false,
      diagnosis: `${label} Webhook 返回错误 (${obj.errcode}): ${redactText(obj.errmsg || obj.errcode)}`,
    };
  }

  return { ok: true, code: 'OK', retryable: false, diagnosis: 'Webhook 投递成功' };
}
