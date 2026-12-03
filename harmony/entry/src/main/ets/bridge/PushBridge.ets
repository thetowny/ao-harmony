import { pushService } from '@kit.PushKit';
import { notificationManager } from '@kit.NotificationKit';
import { bundleManager, common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOPushBridge';

export interface PushStatusResult {
  supported: boolean;
  configured: boolean;
  notificationEnabled: boolean;
  bundleName?: string;
  token: string | null;
  tokenPreview: string | null;
  needsVerification: boolean;
  errorCode: string | null;
  message: string | null;
  updatedAt: number | null;
}

export interface PushPermissionResult {
  granted: boolean;
  notificationEnabled: boolean;
  errorCode: string | null;
  message: string | null;
}

export interface PushTokenResult {
  ok: boolean;
  supported: boolean;
  configured: boolean;
  notificationEnabled: boolean;
  token: string | null;
  tokenPreview: string | null;
  needsVerification: boolean;
  errorCode: string | null;
  message: string | null;
  updatedAt: number | null;
}

interface PushAppConfigInspection {
  bundleName: string;
  hasClientIdMetadata: boolean;
}

interface PushErrorDiagnostic {
  supported: boolean;
  configured: boolean;
  invalidateCache: boolean;
  transient: boolean;
  errorCode: string;
  message: string;
}

/**
 * Huawei Push Kit client bridge for HarmonyOS NEXT (API 12-26).
 *
 * Exposes `push.getStatus`, `push.requestPermission`, and `push.getToken` to the
 * Web settings diagnostic card. Safely converts AGC configuration errors
 * (1000900010 / 1000900012 etc.) into structured guidance without crashing the app
 * while running under the default `com.ao.harmony` bundleName.
 */
export class PushBridge {
  private context: common.UIAbilityContext | null = null;
  private cachedToken: string | null = null;
  private cachedTokenUpdatedAt: number | null = null;
  private tokenNeedsVerification: boolean = false;
  private lastErrorCode: string | null = null;
  private lastErrorMessage: string | null = null;
  private lastConfiguredFlag: boolean | null = null;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  private clearCachedToken(clearUpdatedAt: boolean): void {
    this.cachedToken = null;
    this.tokenNeedsVerification = false;
    if (clearUpdatedAt) {
      this.cachedTokenUpdatedAt = null;
    }
  }

  async getStatus(): Promise<PushStatusResult> {
    const supported: boolean = this.canUsePushService();
    const notificationEnabled: boolean = await this.isNotificationEnabledSafe();
    const inspection: PushAppConfigInspection = this.inspectAppConfig();

    if (!supported) {
      return {
        supported: false,
        configured: false,
        notificationEnabled,
        bundleName: inspection.bundleName,
        token: null,
        tokenPreview: null,
        needsVerification: false,
        errorCode: 'PUSH_SYSCAP_UNAVAILABLE',
        message: '当前设备系统不支持 SystemCapability.Push.PushService。',
        updatedAt: null
      };
    }

    const hasUsableToken: boolean = this.cachedToken !== null && !this.tokenNeedsVerification;
    const configured: boolean =
      hasUsableToken
        ? true
        : (this.lastConfiguredFlag !== null ? this.lastConfiguredFlag : inspection.hasClientIdMetadata);

    let errorCode: string | null = this.lastErrorCode;
    let message: string | null = this.lastErrorMessage;
    if (!hasUsableToken && !this.tokenNeedsVerification && !configured && !message) {
      errorCode = 'AGC_NOT_CONFIGURED';
      message =
        `当前包名 ${inspection.bundleName} 尚未配置 AGC client_id 与手动调试签名。` +
        '在 AppGallery Connect 创建私有包名应用、开通 Push Kit 并在 module.json5 写入字面量 client_id 后即可获取 Push Token。';
    } else if (hasUsableToken && !message) {
      message = notificationEnabled
        ? '已获取 Huawei Push Token，可复制到 PC Sidecar 配置文件。'
        : '已获取 Huawei Push Token，但系统通知权限尚未开启，请先点击申请通知权限。';
    }

    return {
      supported: true,
      configured,
      notificationEnabled,
      bundleName: inspection.bundleName,
      // P2-05: never expose an unverified or invalidated cached token for copy.
      token: hasUsableToken ? this.cachedToken : null,
      tokenPreview: this.cachedToken ? this.maskPushToken(this.cachedToken) : null,
      needsVerification: this.tokenNeedsVerification,
      errorCode,
      message,
      updatedAt: this.cachedTokenUpdatedAt
    };
  }

  async requestPermission(): Promise<PushPermissionResult> {
    const alreadyEnabled: boolean = await this.isNotificationEnabledSafe();
    if (alreadyEnabled) {
      return {
        granted: true,
        notificationEnabled: true,
        errorCode: null,
        message: '系统通知权限已开启。'
      };
    }

    if (!this.context) {
      return {
        granted: false,
        notificationEnabled: false,
        errorCode: 'CONTEXT_UNAVAILABLE',
        message: '应用上下文未就绪，暂无法弹出系统通知授权弹窗。'
      };
    }

    try {
      await notificationManager.requestEnableNotification(this.context);
      const enabledAfter: boolean = await this.isNotificationEnabledSafe();
      return {
        granted: enabledAfter,
        notificationEnabled: enabledAfter,
        errorCode: enabledAfter ? null : 'NOTIFICATION_DISABLED',
        message: enabledAfter
          ? '系统通知权限已授予。'
          : '通知权限仍未开启，请前往系统「设置 → 通知和状态栏」手动允许本应用发送通知。'
      };
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      const codeNum: number = bizErr?.code ?? 0;
      const enabledAfter: boolean = await this.isNotificationEnabledSafe();
      if (enabledAfter) {
        return {
          granted: true,
          notificationEnabled: true,
          errorCode: null,
          message: '系统通知权限已开启。'
        };
      }
      const codeStr: string = codeNum !== 0 ? String(codeNum) : 'PERMISSION_DENIED';
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'requestEnableNotification declined or failed (code=%{public}s)', codeStr);
      const msg: string =
        codeNum === 1600004
          ? '通知权限已被拒绝或此前已关闭（1600004），请前往系统「设置 → 通知和状态栏」为本应用开启通知。'
          : `申请通知权限未完成（${codeStr}）：${bizErr?.message || String(err)}`;
      return {
        granted: false,
        notificationEnabled: false,
        errorCode: codeStr,
        message: msg
      };
    }
  }

  async getToken(): Promise<PushTokenResult> {
    const supported: boolean = this.canUsePushService();
    const notificationEnabled: boolean = await this.isNotificationEnabledSafe();
    const inspection: PushAppConfigInspection = this.inspectAppConfig();

    if (!supported) {
      const msg: string = '当前设备系统不支持 Huawei Push Kit（SystemCapability.Push.PushService 不可用）。';
      this.clearCachedToken(true);
      this.lastConfiguredFlag = false;
      this.lastErrorCode = 'PUSH_SYSCAP_UNAVAILABLE';
      this.lastErrorMessage = msg;
      return {
        ok: false,
        supported: false,
        configured: false,
        notificationEnabled,
        token: null,
        tokenPreview: null,
        needsVerification: false,
        errorCode: 'PUSH_SYSCAP_UNAVAILABLE',
        message: msg,
        updatedAt: null
      };
    }

    try {
      const token: string = await pushService.getToken();
      const trimmed: string = token ? token.trim() : '';
      if (trimmed.length === 0) {
        const emptyMsg: string = 'Push Kit 返回了空 Token，已清除旧缓存，请稍后重试或检查 AGC Push 配置。';
        // P2-05: empty token invalidates any previously cached token immediately.
        this.clearCachedToken(true);
        this.lastConfiguredFlag = false;
        this.lastErrorCode = 'PUSH_EMPTY_TOKEN';
        this.lastErrorMessage = emptyMsg;
        return {
          ok: false,
          supported: true,
          configured: false,
          notificationEnabled,
          token: null,
          tokenPreview: null,
          needsVerification: false,
          errorCode: 'PUSH_EMPTY_TOKEN',
          message: emptyMsg,
          updatedAt: null
        };
      }

      const now: number = Date.now();
      this.cachedToken = trimmed;
      this.cachedTokenUpdatedAt = now;
      this.tokenNeedsVerification = false;
      this.lastConfiguredFlag = true;
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      const preview: string = this.maskPushToken(trimmed);
      // Never log the full Push Token; log only its length and masked preview.
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'Obtained Huawei Push Token (len=%{public}d, preview=%{public}s)',
        trimmed.length,
        preview
      );
      return {
        ok: true,
        supported: true,
        configured: true,
        notificationEnabled,
        token: trimmed,
        tokenPreview: preview,
        needsVerification: false,
        errorCode: null,
        message: notificationEnabled
          ? '已成功获取 Huawei Push Token，可复制填入 PC Sidecar。'
          : '已成功获取 Huawei Push Token（提示：请同时开启系统通知权限以便展示推送）。',
        updatedAt: now
      };
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      const diag: PushErrorDiagnostic = this.diagnosePushError(bizErr, inspection);
      let needsVerification: boolean = false;
      let diagnosticMessage: string = diag.message;
      if (diag.invalidateCache) {
        // P2-05: deterministic identity/entitlement/region/device failures must
        // clear cachedToken so getStatus() never reports configured=true or exposes a stale copy button.
        this.clearCachedToken(true);
      } else if (diag.transient && this.cachedToken !== null) {
        // Transient network/service error: keep previous updatedAt/preview for
        // reference, withhold direct copy, and explicitly mark needsVerification.
        this.tokenNeedsVerification = true;
        needsVerification = true;
        diagnosticMessage = `${diag.message} 上次获取的 Token 当前待核验，请恢复网络后重新获取再复制。`;
      }
      this.lastConfiguredFlag = diag.configured;
      this.lastErrorCode = diag.errorCode;
      this.lastErrorMessage = diagnosticMessage;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'pushService.getToken returned structured diagnostic (code=%{public}s, configured=%{public}s, needsVerification=%{public}s)',
        diag.errorCode,
        String(diag.configured),
        String(needsVerification)
      );
      return {
        ok: false,
        supported: diag.supported,
        configured: diag.configured,
        notificationEnabled,
        token: null,
        tokenPreview: needsVerification && this.cachedToken ? this.maskPushToken(this.cachedToken) : null,
        needsVerification,
        errorCode: diag.errorCode,
        message: diagnosticMessage,
        updatedAt: needsVerification ? this.cachedTokenUpdatedAt : null
      };
    }
  }

  private canUsePushService(): boolean {
    try {
      return canIUse('SystemCapability.Push.PushService');
    } catch {
      return false;
    }
  }

  private async isNotificationEnabledSafe(): Promise<boolean> {
    try {
      return await notificationManager.isNotificationEnabled();
    } catch {
      return false;
    }
  }

  private inspectAppConfig(): PushAppConfigInspection {
    let bundleName: string = this.context?.abilityInfo?.bundleName || 'com.ao.harmony';
    let hasClientIdMetadata: boolean = false;
    try {
      const flags: number =
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_HAP_MODULE |
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_METADATA;
      const info: bundleManager.BundleInfo = bundleManager.getBundleInfoForSelfSync(flags);
      if (info.name && info.name.length > 0) {
        bundleName = info.name;
      }
      const modules = info.hapModulesInfo ?? [];
      for (let i = 0; i < modules.length; i++) {
        const metadataList = modules[i].metadata ?? [];
        for (let j = 0; j < metadataList.length; j++) {
          const item = metadataList[j];
          if (item.name === 'client_id' && item.value && item.value.trim().length > 0) {
            hasClientIdMetadata = true;
            break;
          }
        }
        if (hasClientIdMetadata) {
          break;
        }
      }
    } catch {
      // Fall back to abilityInfo bundleName without failing status queries
    }
    return {
      bundleName,
      hasClientIdMetadata
    };
  }

  private diagnosePushError(
    bizErr: BusinessError,
    inspection: PushAppConfigInspection
  ): PushErrorDiagnostic {
    const codeNum: number = bizErr?.code ?? 0;
    const codeStr: string = codeNum !== 0 ? String(codeNum) : 'PUSH_TOKEN_ERROR';

    if (codeNum === 1000900010) {
      return {
        supported: true,
        configured: false,
        invalidateCache: true,
        transient: false,
        errorCode: '1000900010',
        message:
          `应用身份未通过 AGC 校验（1000900010，当前包名 ${inspection.bundleName}）：` +
          '需在 AppGallery Connect 创建私有包名应用、配置手动调试签名证书指纹，并在 module.json5 中写入字面量 client_id（更新签名后请递增 versionCode 重装）。'
      };
    }

    if (codeNum === 1000900012) {
      return {
        supported: true,
        configured: false,
        invalidateCache: true,
        transient: false,
        errorCode: '1000900012',
        message:
          'Push Kit 推送权益尚未激活（1000900012）：请在 AGC「项目设置 → API 管理」及「增长 → 推送服务」开启 Push Kit，并等待证书指纹生效后重试。'
      };
    }

    if (codeNum === 1000900011) {
      return {
        supported: true,
        configured: inspection.hasClientIdMetadata,
        invalidateCache: false,
        transient: true,
        errorCode: '1000900011',
        message: '当前网络不可用（1000900011），无法连接华为 Push 服务获取 Token，请恢复网络后重试。'
      };
    }

    if (codeNum === 1000900008) {
      return {
        supported: true,
        configured: inspection.hasClientIdMetadata,
        invalidateCache: false,
        transient: true,
        errorCode: '1000900008',
        message: '连接华为 Push 服务失败（1000900008），请稍后重试。'
      };
    }

    if (codeNum === 1000900013) {
      return {
        supported: true,
        configured: false,
        invalidateCache: true,
        transient: false,
        errorCode: '1000900013',
        message: '跨区域应用不允许获取 Push Token（1000900013），请检查 AGC 数据处理位置配置。'
      };
    }

    if (codeNum === 1000900014) {
      return {
        supported: false,
        configured: false,
        invalidateCache: true,
        transient: false,
        errorCode: '1000900014',
        message: '当前设备不支持获取 Huawei Push Token（1000900014）。'
      };
    }

    return {
      supported: true,
      configured: inspection.hasClientIdMetadata,
      invalidateCache: false,
      transient: true,
      errorCode: codeStr,
      message: `获取 Push Token 失败（${codeStr}）：${bizErr?.message || String(bizErr)}`
    };
  }

  private maskPushToken(token: string): string {
    if (token.length <= 16) {
      return '***';
    }
    return `${token.substring(0, 8)}...${token.substring(token.length - 6)}`;
  }
}
