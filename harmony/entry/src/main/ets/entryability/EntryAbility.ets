import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { display, KeyboardAvoidMode, window } from '@kit.ArkUI';
import { connection } from '@kit.NetworkKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import {
  BridgeRegistry,
  HarmonyNetworkType,
  SystemBarsStylePayload,
  SystemInsetsPayload
} from '../bridge/BridgeRegistry';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOEntryAbility';
const MAX_DEEP_LINK_LENGTH: number = 4096;
const MAX_IDENTIFIER_PARAM_LENGTH: number = 256;
const MAX_HOST_ID_LENGTH: number = 128;

interface HostIdHintCollection {
  invalid: boolean;
  values: string[];
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private netConnection: connection.NetConnection | null = null;
  private networkMonitorGeneration: number = 0;
  private networkQuerySeq: number = 0;
  private activeNetId: number | null = null;
  private lastNetworkConnected: boolean | null = null;
  private lastNetworkType: HarmonyNetworkType | null = null;
  private currentInsets: SystemInsetsPayload = {
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    keyboardHeight: 0
  };

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    const registry: BridgeRegistry = BridgeRegistry.getInstance();
    registry.attachContext(this.context);
    this.handleIncomingWant(want);
    this.startNetworkMonitoring();
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.handleIncomingWant(want);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err && err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to load pages/Index: %{public}s', err.message);
        return;
      }
      this.configureMainWindow(windowStage);
    });
  }

  onWindowStageDestroy(): void {
    this.teardownWindowListeners();
  }

  onForeground(): void {
    BridgeRegistry.getInstance().emitLifecycle('foreground');
  }

  onBackground(): void {
    BridgeRegistry.getInstance().emitLifecycle('background');
  }

  onDestroy(): void {
    this.teardownWindowListeners();
    this.stopNetworkMonitoring();
    const registry: BridgeRegistry = BridgeRegistry.getInstance();
    registry.setSystemHostCallbacks(null);
    registry.disposeTransports();
  }

  private handleIncomingWant(want: Want): void {
    try {
      const resolvedLink: string | null = this.extractDeepLinkFromWant(want);
      if (!resolvedLink) {
        return;
      }
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Received AO deep link or push click route');
      BridgeRegistry.getInstance().emitDeepLink(resolvedLink);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Ignored malformed incoming Want (code=%{public}d)',
        bizErr?.code ?? 0
      );
    }
  }

  private extractDeepLinkFromWant(want: Want | undefined): string | null {
    if (!want) {
      return null;
    }

    let baseLink: string | null = null;
    const rawUri: string | undefined = want.uri;
    if (typeof rawUri === 'string') {
      baseLink = this.normalizeIncomingDeepLink(rawUri);
    }

    const hostHints: HostIdHintCollection = { invalid: false, values: [] };
    let isNotificationWant: boolean = want.action === 'action.ao.harmony.push.open';
    const params: Record<string, Object> | undefined = want.parameters as Record<string, Object> | undefined;
    if (params && typeof params === 'object') {
      if (
        params['aoSource'] === 'notification' ||
        params['source'] === 'notification' ||
        params['data'] !== undefined ||
        params['route'] !== undefined ||
        params['sessionId'] !== undefined
      ) {
        isNotificationWant = true;
      }
      this.collectHostIdHintFromRecord(params, hostHints);
      if (!baseLink) {
        baseLink = this.extractDeepLinkFromParamRecord(params);
      }

      // Huawei Push Kit clickAction.data may arrive nested under `data` (object or JSON string).
      // Always inspect `params` & nested `data` even when `want.uri` matched so `hostId` is never dropped.
      const nestedData: Object | undefined = params['data'];
      if (typeof nestedData === 'string') {
        const trimmedData: string = nestedData.trim();
        if (trimmedData.startsWith('{')) {
          try {
            const parsed: Object = JSON.parse(trimmedData) as Object;
            if (parsed && typeof parsed === 'object') {
              const parsedRecord: Record<string, Object> = parsed as Record<string, Object>;
              this.collectHostIdHintFromRecord(parsedRecord, hostHints);
              if (!baseLink) {
                baseLink = this.extractDeepLinkFromParamRecord(parsedRecord);
              }
            }
          } catch {
            // Fall through to raw string check
          }
        }
        if (!baseLink) {
          baseLink = this.normalizeIncomingDeepLink(trimmedData);
        }
      } else if (nestedData && typeof nestedData === 'object') {
        const nestedRecord: Record<string, Object> = nestedData as Record<string, Object>;
        this.collectHostIdHintFromRecord(nestedRecord, hostHints);
        if (!baseLink) {
          baseLink = this.extractDeepLinkFromParamRecord(nestedRecord);
        }
      }
    }

    if (!baseLink) {
      return null;
    }
    if (hostHints.invalid) {
      // Never strip a malformed or explicitly empty hostId and fall back to opening the currently active host.
      return null;
    }
    return this.attachHostIdHints(baseLink, hostHints.values, isNotificationWant);
  }

  private extractDeepLinkFromParamRecord(record: Record<string, Object>): string | null {
    const uriVal: Object | undefined = record['uri'];
    if (typeof uriVal === 'string') {
      const normalized: string | null = this.normalizeIncomingDeepLink(uriVal);
      if (normalized) {
        return normalized;
      }
    }

    const routeVal: Object | undefined = record['route'];
    if (typeof routeVal === 'string') {
      const normalized: string | null = this.normalizeIncomingDeepLink(routeVal);
      if (normalized) {
        return normalized;
      }
    }

    const sessionIdVal: Object | undefined = record['sessionId'];
    if (typeof sessionIdVal === 'string') {
      const safeSessionId: string | null = this.sanitizePathIdentifier(sessionIdVal, MAX_IDENTIFIER_PARAM_LENGTH);
      if (safeSessionId) {
        const encodedSessionId: string | null = this.safeEncodeUriComponent(safeSessionId);
        if (encodedSessionId) {
          return `ao://sessions/${encodedSessionId}`;
        }
      }
    }

    return null;
  }

  private collectHostIdHintFromRecord(
    record: Record<string, Object>,
    target: HostIdHintCollection
  ): void {
    const keys: string[] = Object.keys(record);
    if (keys.indexOf('hostId') < 0) {
      return;
    }
    const rawHostId: Object | undefined = record['hostId'];
    if (typeof rawHostId !== 'string') {
      target.invalid = true;
      return;
    }
    const trimmed: string = rawHostId.trim();
    if (trimmed.length === 0) {
      // P1-02: explicit empty/whitespace hostId must fail closed rather than falling back to active host.
      target.invalid = true;
      return;
    }
    const sanitized: string | null = this.sanitizeHostId(trimmed);
    if (!sanitized) {
      target.invalid = true;
      return;
    }
    if (!target.values.includes(sanitized)) {
      target.values.push(sanitized);
    }
  }

  private attachHostIdHints(
    baseLink: string,
    paramHostIds: string[],
    isNotificationWant: boolean = false
  ): string | null {
    if ((paramHostIds.length === 0 && !isNotificationWant) || this.isPairingDeepLink(baseLink)) {
      return baseLink;
    }

    const hashIdx: number = baseLink.indexOf('#');
    const beforeHash: string = hashIdx >= 0 ? baseLink.substring(0, hashIdx) : baseLink;
    const hashPart: string = hashIdx >= 0 ? baseLink.substring(hashIdx) : '';
    const queryIdx: number = beforeHash.indexOf('?');
    const pathPart: string = queryIdx >= 0 ? beforeHash.substring(0, queryIdx) : beforeHash;
    let queryPart: string = queryIdx >= 0 ? beforeHash.substring(queryIdx + 1) : '';

    const existingHostIds: string[] = this.extractHostIdsFromQuery(queryPart);
    for (let i = 0; i < paramHostIds.length; i++) {
      const candidate: string = paramHostIds[i];
      if (existingHostIds.includes(candidate)) {
        continue;
      }
      const encoded: string | null = this.safeEncodeUriComponent(candidate);
      if (!encoded) {
        return null;
      }
      queryPart = queryPart.length > 0 ? `${queryPart}&hostId=${encoded}` : `hostId=${encoded}`;
      existingHostIds.push(candidate);
    }

    if (isNotificationWant && !/(?:^|&)aoSource=/i.test(queryPart)) {
      queryPart = queryPart.length > 0 ? `${queryPart}&aoSource=notification` : 'aoSource=notification';
    }

    const rebuilt: string = queryPart.length > 0 ? `${pathPart}?${queryPart}${hashPart}` : `${pathPart}${hashPart}`;
    if (rebuilt.length > MAX_DEEP_LINK_LENGTH) {
      return null;
    }
    return rebuilt;
  }

  private extractHostIdsFromQuery(query: string): string[] {
    const result: string[] = [];
    if (query.length === 0) {
      return result;
    }
    const pairs: string[] = query.split('&');
    for (let i = 0; i < pairs.length; i++) {
      const pair: string = pairs[i];
      if (pair.length === 0) {
        continue;
      }
      const eqIdx: number = pair.indexOf('=');
      const rawKey: string = eqIdx >= 0 ? pair.substring(0, eqIdx) : pair;
      if (rawKey.toLowerCase() !== 'hostid') {
        continue;
      }
      const rawVal: string = eqIdx >= 0 ? pair.substring(eqIdx + 1) : '';
      try {
        const decoded: string = decodeURIComponent(rawVal.replace(/\+/g, ' ')).trim();
        if (decoded.length > 0 && !result.includes(decoded)) {
          result.push(decoded);
        }
      } catch {
        // Leave malformed query values for the Web deep-link parser to reject
      }
    }
    return result;
  }

  private isPairingDeepLink(link: string): boolean {
    const lower: string = link.toLowerCase();
    return (
      lower === '/pair' ||
      lower.startsWith('/pair?') ||
      lower.startsWith('/pair#') ||
      lower.startsWith('ao://pair') ||
      lower.startsWith('aomobile://pair')
    );
  }

  private isWellFormedUnicode(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
      const code: number = value.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF) {
        if (i + 1 >= value.length) {
          return false;
        }
        const next: number = value.charCodeAt(i + 1);
        if (next < 0xDC00 || next > 0xDFFF) {
          return false;
        }
        i += 1;
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        return false;
      }
    }
    return true;
  }

  private hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
      const code: number = value.charCodeAt(i);
      if (code <= 0x1F || code === 0x7F) {
        return true;
      }
    }
    return false;
  }

  private safeEncodeUriComponent(value: string): string | null {
    if (!this.isWellFormedUnicode(value)) {
      return null;
    }
    try {
      return encodeURIComponent(value);
    } catch {
      return null;
    }
  }

  private sanitizePathIdentifier(raw: string, maxLen: number): string | null {
    const trimmed: string = raw.trim();
    if (trimmed.length === 0 || trimmed.length > maxLen) {
      return null;
    }
    if (!this.isWellFormedUnicode(trimmed) || this.hasControlChars(trimmed)) {
      return null;
    }
    if (trimmed === '.' || trimmed === '..' || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
      return null;
    }
    if (/%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  private sanitizeHostId(raw: string): string | null {
    const trimmed: string = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_HOST_ID_LENGTH) {
      return null;
    }
    if (!this.isWellFormedUnicode(trimmed) || this.hasControlChars(trimmed)) {
      return null;
    }
    if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || /\s/.test(trimmed)) {
      return null;
    }
    if (/%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  private normalizeIncomingDeepLink(raw: string): string | null {
    const trimmed: string = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_DEEP_LINK_LENGTH) {
      return null;
    }
    if (!this.isWellFormedUnicode(trimmed) || this.hasControlChars(trimmed)) {
      return null;
    }
    const lower: string = trimmed.toLowerCase();
    if (lower.startsWith('ao://') || lower.startsWith('aomobile://')) {
      return trimmed;
    }
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      return trimmed;
    }
    return null;
  }

  private configureMainWindow(windowStage: window.WindowStage): void {
    try {
      const win: window.Window = windowStage.getMainWindowSync();
      this.mainWindow = win;

      win.setWindowLayoutFullScreen(true).catch((err: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowLayoutFullScreen warning: %{public}s', err?.message || '');
      });

      try {
        win.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.NONE);
      } catch (err) {
        const bizErr: BusinessError = err as BusinessError;
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setKeyboardAvoidMode warning: %{public}s', bizErr?.message || String(err));
      }

      this.applySystemBars({ theme: 'dark', backgroundColor: '#0b0f17' });

      const registry: BridgeRegistry = BridgeRegistry.getInstance();
      registry.setSystemHostCallbacks({
        setSystemBars: (style: SystemBarsStylePayload) => {
          this.applySystemBars(style);
        },
        moveToBackground: () => {
          if (deviceInfo.deviceType === '2in1') {
            return;
          }
          this.context.moveAbilityToBackground().catch(() => {
            // Fallback: let system handle back navigation
          });
        }
      });

      this.refreshAvoidAreas(win);

      win.on('avoidAreaChange', () => {
        this.refreshAvoidAreas(win);
      });

      win.on('keyboardHeightChange', (heightPx: number) => {
        const density: number = this.getDensityPixels();
        const kbVp: number = Math.max(0, Math.round(heightPx / density));
        this.currentInsets = {
          top: this.currentInsets.top,
          bottom: this.currentInsets.bottom,
          left: this.currentInsets.left,
          right: this.currentInsets.right,
          keyboardHeight: kbVp
        };
        BridgeRegistry.getInstance().emitInsets(this.currentInsets);
      });
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.error(LOG_DOMAIN, LOG_TAG, 'configureMainWindow failed: %{public}s', bizErr?.message || String(err));
    }
  }

  private refreshAvoidAreas(win: window.Window): void {
    try {
      const density: number = this.getDensityPixels();
      const systemArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const navArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);

      const topPx: number = systemArea.topRect.height;
      const bottomPx: number = Math.max(systemArea.bottomRect.height, navArea.bottomRect.height);
      const leftPx: number = systemArea.leftRect.width;
      const rightPx: number = systemArea.rightRect.width;

      this.currentInsets = {
        top: Math.max(0, Math.round(topPx / density)),
        bottom: Math.max(0, Math.round(bottomPx / density)),
        left: Math.max(0, Math.round(leftPx / density)),
        right: Math.max(0, Math.round(rightPx / density)),
        keyboardHeight: this.currentInsets.keyboardHeight
      };
      BridgeRegistry.getInstance().emitInsets(this.currentInsets);
    } catch {
      // Ignore avoid-area query failures during early window setup
    }
  }

  private applySystemBars(style: SystemBarsStylePayload): void {
    if (!this.mainWindow || deviceInfo.deviceType === '2in1') {
      return;
    }
    const isDark: boolean = style.theme === 'dark';
    const props: window.SystemBarProperties = {
      statusBarColor: style.backgroundColor,
      navigationBarColor: style.backgroundColor,
      statusBarContentColor: isDark ? '#F1F5F9' : '#0F172A',
      navigationBarContentColor: isDark ? '#F1F5F9' : '#0F172A'
    };
    this.mainWindow.setWindowSystemBarProperties(props).catch((err: BusinessError) => {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties warning: %{public}s', err?.message || '');
    });
  }

  private getDensityPixels(): number {
    try {
      const d: display.Display = display.getDefaultDisplaySync();
      return d && d.densityPixels > 0 ? d.densityPixels : 1;
    } catch {
      return 1;
    }
  }

  private teardownWindowListeners(): void {
    if (this.mainWindow) {
      try {
        this.mainWindow.off('avoidAreaChange');
        this.mainWindow.off('keyboardHeightChange');
      } catch {
        // ignore
      }
      this.mainWindow = null;
    }
  }

  private startNetworkMonitoring(): void {
    try {
      if (this.netConnection) {
        this.stopNetworkMonitoring();
      }
      const monitorGen: number = ++this.networkMonitorGeneration;
      const netCon: connection.NetConnection = connection.createNetConnection();
      this.netConnection = netCon;

      netCon.on('netAvailable', (handle: connection.NetHandle) => {
        if (monitorGen !== this.networkMonitorGeneration) {
          return;
        }
        if (!handle || handle.netId === 0) {
          return;
        }
        this.activeNetId = handle.netId;
        this.queryAndEmitNetCapabilities(handle, monitorGen);
      });

      netCon.on('netCapabilitiesChange', (data: connection.NetCapabilityInfo) => {
        if (monitorGen !== this.networkMonitorGeneration) {
          return;
        }
        const changedNetId: number = data.netHandle?.netId ?? 0;
        if (changedNetId !== 0) {
          this.activeNetId = changedNetId;
        }
        this.networkQuerySeq += 1;
        const netType: HarmonyNetworkType = this.mapBearerTypes(data.netCap?.bearerTypes);
        this.emitNetworkIfChanged(true, netType);
      });

      netCon.on('netLost', (handle: connection.NetHandle) => {
        if (monitorGen !== this.networkMonitorGeneration) {
          return;
        }
        const lostNetId: number = handle?.netId ?? 0;
        if (lostNetId !== 0 && this.activeNetId === lostNetId) {
          this.activeNetId = null;
        }
        const querySeq: number = ++this.networkQuerySeq;
        // Re-confirm current default network so losing Wi-Fi while 5G is already
        // default transitions accurately, and stale pre-loss queries are discarded.
        connection.getDefaultNet().then((defaultHandle: connection.NetHandle) => {
          if (monitorGen !== this.networkMonitorGeneration || querySeq !== this.networkQuerySeq) {
            return;
          }
          if (defaultHandle && defaultHandle.netId !== 0 && defaultHandle.netId !== lostNetId) {
            this.activeNetId = defaultHandle.netId;
            this.queryAndEmitNetCapabilities(defaultHandle, monitorGen);
            return;
          }
          this.activeNetId = null;
          this.emitNetworkIfChanged(false, 'none');
        }).catch(() => {
          if (monitorGen !== this.networkMonitorGeneration || querySeq !== this.networkQuerySeq) {
            return;
          }
          this.activeNetId = null;
          this.emitNetworkIfChanged(false, 'none');
        });
      });

      netCon.on('netUnavailable', () => {
        if (monitorGen !== this.networkMonitorGeneration) {
          return;
        }
        this.activeNetId = null;
        this.networkQuerySeq += 1;
        this.emitNetworkIfChanged(false, 'none');
      });

      netCon.register((err: BusinessError) => {
        if (err) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'NetConnection register warning: %{public}s', err.message);
        }
      });

      const initSeq: number = ++this.networkQuerySeq;
      connection.getDefaultNet().then((handle: connection.NetHandle) => {
        if (monitorGen !== this.networkMonitorGeneration || initSeq !== this.networkQuerySeq) {
          return;
        }
        if (handle && handle.netId !== 0) {
          this.activeNetId = handle.netId;
          this.queryAndEmitNetCapabilities(handle, monitorGen);
        } else {
          this.activeNetId = null;
          this.emitNetworkIfChanged(false, 'none');
        }
      }).catch(() => {
        // Keep default network state
      });
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Network monitoring init skipped: %{public}s', bizErr?.message || String(err));
    }
  }

  private emitNetworkIfChanged(connected: boolean, networkType: HarmonyNetworkType): void {
    const normalizedType: HarmonyNetworkType = connected ? networkType : 'none';
    if (
      this.lastNetworkConnected === connected &&
      this.lastNetworkType === normalizedType
    ) {
      return;
    }
    this.lastNetworkConnected = connected;
    this.lastNetworkType = normalizedType;
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'Network state changed: connected=%{public}s type=%{public}s',
      String(connected),
      normalizedType
    );
    BridgeRegistry.getInstance().emitNetwork(connected, normalizedType);
  }

  private queryAndEmitNetCapabilities(handle: connection.NetHandle, monitorGen: number): void {
    const expectedNetId: number = handle.netId;
    if (expectedNetId === 0 || monitorGen !== this.networkMonitorGeneration) {
      return;
    }
    const querySeq: number = ++this.networkQuerySeq;
    connection.getNetCapabilities(handle).then((cap: connection.NetCapabilities) => {
      if (
        monitorGen !== this.networkMonitorGeneration ||
        querySeq !== this.networkQuerySeq ||
        this.activeNetId !== expectedNetId
      ) {
        return;
      }
      const netType: HarmonyNetworkType = this.mapBearerTypes(cap?.bearerTypes);
      this.emitNetworkIfChanged(true, netType);
    }).catch((err: BusinessError) => {
      if (monitorGen !== this.networkMonitorGeneration || querySeq !== this.networkQuerySeq) {
        return;
      }
      // P2-04: never fabricate connected=true/unknown when capability query fails.
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'getNetCapabilities failed; skipping state emission (code=%{public}d)',
        err?.code ?? 0
      );
    });
  }

  private mapBearerTypes(bearers: Array<connection.NetBearType> | undefined): HarmonyNetworkType {
    if (!bearers || bearers.length === 0) {
      return 'unknown';
    }
    if (bearers.includes(connection.NetBearType.BEARER_VPN)) {
      return 'vpn';
    }
    if (bearers.includes(connection.NetBearType.BEARER_WIFI)) {
      return 'wifi';
    }
    if (bearers.includes(connection.NetBearType.BEARER_CELLULAR)) {
      return 'cellular';
    }
    if (bearers.includes(connection.NetBearType.BEARER_ETHERNET)) {
      return 'ethernet';
    }
    return 'unknown';
  }

  private stopNetworkMonitoring(): void {
    this.networkMonitorGeneration += 1;
    this.networkQuerySeq += 1;
    this.activeNetId = null;
    if (this.netConnection) {
      try {
        this.netConnection.unregister(() => {});
      } catch {
        // ignore
      }
      this.netConnection = null;
    }
    this.lastNetworkConnected = null;
    this.lastNetworkType = null;
  }
}
