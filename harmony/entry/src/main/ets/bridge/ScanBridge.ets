import { scanBarcode, scanCore } from '@kit.ScanKit';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOScanBridge';
const SCAN_CANCELLED_CODE: number = 1000500002;
const CAPABILITY_NOT_SUPPORTED_CODE: number = 801;
const PERMISSION_DENIED_CODE: number = 201;

export interface ScanQrResult {
  ok: boolean;
  raw?: string;
  reason?: 'cancelled' | 'permission_denied' | 'unsupported' | 'error';
  message?: string;
}

export class ScanBridge {
  private context: common.UIAbilityContext | null = null;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  /**
   * Opens the system ScanKit default UI and returns the decoded value.
   *
   * The ScanKit default UI owns the camera preview and its system-level camera
   * permission is pre-granted (see @hms.core.scan.scanBarcode docs: "you do not
   * need to request the camera permission again"). Do not gate the scan behind
   * requestPermissionsFromUser: a previously denied app-level CAMERA result
   * would otherwise silently block a perfectly valid system scan UI.
   */
  async scanQR(): Promise<ScanQrResult> {
    const supported: boolean = canIUse('SystemCapability.Multimedia.Scan.ScanBarcode');
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'scanQR start (context=%{public}s, syscap=%{public}s)',
      this.context ? 'ready' : 'missing',
      String(supported)
    );

    if (!this.context) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'scanQR aborted: UIAbilityContext is missing');
      return {
        ok: false,
        reason: 'unsupported',
        message: '缺少 UIAbilityContext，无法拉起系统扫码界面'
      };
    }

    if (!supported) {
      hilog.error(
        LOG_DOMAIN,
        LOG_TAG,
        'scanQR aborted: SystemCapability.Multimedia.Scan.ScanBarcode is unavailable'
      );
      return {
        ok: false,
        reason: 'unsupported',
        message: '当前设备缺少 ScanKit ScanBarcode 系统能力'
      };
    }

    try {
      const options: scanBarcode.ScanOptions = {
        scanTypes: [scanCore.ScanType.QR_CODE],
        enableMultiMode: false,
        enableAlbum: true
      };
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Launching ScanKit default UI for QR_CODE');
      const result: scanBarcode.ScanResult = await scanBarcode.startScanForResult(this.context, options);
      const raw: string =
        result && typeof result.originalValue === 'string' ? result.originalValue.trim() : '';
      hilog.info(LOG_DOMAIN, LOG_TAG, 'ScanKit returned resultLength=%{public}d', raw.length);
      if (raw.length > 0) {
        return { ok: true, raw };
      }
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'ScanKit returned an empty scan result');
      return { ok: false, reason: 'cancelled', message: '扫码结果为空' };
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      const code: number = bizErr?.code ?? 0;
      const detail: string = bizErr?.message || String(err);
      hilog.error(LOG_DOMAIN, LOG_TAG, 'ScanKit failed (code=%{public}d): %{public}s', code, detail);

      if (code === SCAN_CANCELLED_CODE) {
        return { ok: false, reason: 'cancelled' };
      }
      if (code === PERMISSION_DENIED_CODE) {
        return { ok: false, reason: 'permission_denied', message: detail };
      }
      if (code === CAPABILITY_NOT_SUPPORTED_CODE) {
        return { ok: false, reason: 'unsupported', message: detail };
      }
      return {
        ok: false,
        reason: 'error',
        message: `ScanKit 错误 ${code}: ${detail}`
      };
    }
  }
}
