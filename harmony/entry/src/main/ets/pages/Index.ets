import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BridgeRegistry } from '../bridge/BridgeRegistry';
import { HarmonyWebInjector } from '../bridge/HarmonyWebInjector';
import { SecurityGuard, TRUSTED_APP_WEB_URL } from '../bridge/SecurityGuard';
import { WebAssetServer } from '../web/WebAssetServer';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOIndexPage';

@Entry
@Component
struct Index {
  private readonly webController: webview.WebviewController = new webview.WebviewController();
  private readonly registry: BridgeRegistry = BridgeRegistry.getInstance();
  private readonly injector: HarmonyWebInjector = new HarmonyWebInjector(this.webController, this.registry);
  private assetServer: WebAssetServer | null = null;

  @State private loadErrorMessage: string = '';
  @State private pageLoaded: boolean = false;

  aboutToAppear(): void {
    try {
      const hostContext: common.Context | undefined = this.getUIContext().getHostContext();
      if (!hostContext) {
        throw new Error('UIAbility context is not available');
      }
      this.assetServer = new WebAssetServer(hostContext.resourceManager);
    } catch (err) {
      const message: string = err instanceof Error ? err.message : String(err);
      this.loadErrorMessage = `本地资源服务初始化失败：${message}`;
      hilog.error(LOG_DOMAIN, LOG_TAG, 'WebAssetServer init failed: %{public}s', message);
    }
  }

  aboutToDisappear(): void {
    // P1-25: dispose() closes ports/transports and idempotently unregisters the
    // javaScriptProxy by name while the controller is still attached, so the
    // proxy object cannot outlive this Web component.
    this.injector.dispose();
  }

  onBackPress(): boolean {
    if (this.injector.canWebHandleBack()) {
      this.injector.dispatchBackPress();
      return true;
    }
    try {
      if (this.webController.accessBackward()) {
        this.webController.backward();
        return true;
      }
    } catch {
      // Ignore if controller is not attached yet
    }
    return false;
  }

  build() {
    Stack() {
      Web({
        src: TRUSTED_APP_WEB_URL,
        controller: this.webController
      })
        .width('100%')
        .height('100%')
        .backgroundColor('#0B0F17')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .geolocationAccess(false)
        .zoomAccess(false)
        .mixedMode(MixedMode.None)
        .verticalScrollBarAccess(false)
        .horizontalScrollBarAccess(false)
        .javaScriptProxy(this.injector.getJavaScriptProxy())
        .onInterceptRequest((event) => {
          if (!event || !event.request) {
            return null;
          }
          const reqUrl: string = event.request.getRequestUrl();
          // Enforce the :3001 red-line at the WebView request layer for every
          // sub-resource, including images/scripts loaded by a sandboxed
          // artifact preview that never goes through the native HTTP bridge.
          if (
            reqUrl.startsWith('http://') ||
            reqUrl.startsWith('https://')
          ) {
            if (SecurityGuard.isBlockedNetworkUrl(reqUrl)) {
              hilog.warn(
                LOG_DOMAIN,
                LOG_TAG,
                'Blocked forbidden WebView subresource target: %{public}s',
                SecurityGuard.redactUrlForLog(reqUrl)
              );
              return WebAssetServer.createBlockedResponse();
            }
          }
          if (!this.assetServer) {
            return null;
          }
          return this.assetServer.handleRequest(event.request);
        })
        .onLoadIntercept((event) => {
          const reqUrl: string = event?.data?.getRequestUrl() ?? '';
          if (reqUrl.length === 0) {
            return false;
          }
          // Allow the bundled application origin plus internal blob/data resources.
          if (
            SecurityGuard.isTrustedLocalWebUrl(reqUrl) ||
            reqUrl.startsWith('blob:') ||
            reqUrl.startsWith('data:') ||
            reqUrl === 'about:blank' ||
            reqUrl === 'about:srcdoc'
          ) {
            return false;
          }
          const isMainFrame: boolean = event?.data?.isMainFrame() ?? true;
          if (!isMainFrame && (reqUrl.startsWith('http://') || reqUrl.startsWith('https://'))) {
            // Allow sandboxed preview iframes only if target passes the :3001 security red-line
            try {
              SecurityGuard.assertSafeTargetUrl(reqUrl, false, true);
              return false;
            } catch (err) {
              hilog.warn(
                LOG_DOMAIN,
                LOG_TAG,
                'Blocked unsafe iframe target: %{public}s',
                SecurityGuard.redactUrlForLog(reqUrl)
              );
              return true;
            }
          }
          // Block third-party external URLs from loading inside the privileged main WebView;
          // open safe http/https URLs in the system browser instead.
          if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
            this.registry.mediaDevice.openExternalUrl(reqUrl).catch(() => {
              // Do not log err.message here: it can embed the raw URL/query.
              hilog.warn(
                LOG_DOMAIN,
                LOG_TAG,
                'Blocked external navigation: %{public}s',
                SecurityGuard.redactUrlForLog(reqUrl)
              );
            });
          }
          return true;
        })
        .onPageBegin((event) => {
          this.loadErrorMessage = '';
          this.pageLoaded = false;
          const url: string = event?.url ?? '';
          hilog.info(LOG_DOMAIN, LOG_TAG, 'Page begin: %{public}s', SecurityGuard.redactUrlForLog(url));
          this.injector.onPageBegin(url);
        })
        .onPageEnd((event) => {
          const url: string = event?.url ?? '';
          this.pageLoaded = true;
          hilog.info(LOG_DOMAIN, LOG_TAG, 'Page end: %{public}s', SecurityGuard.redactUrlForLog(url));
          this.injector.onPageEnd(url);
        })
        .onConsole((event) => {
          const message: string = event?.message?.getMessage() ?? '';
          if (message.length === 0) {
            return true;
          }
          const source: string = SecurityGuard.redactUrlForLog(event?.message?.getSourceId() ?? '');
          const line: number = event?.message?.getLineNumber() ?? 0;
          const level: MessageLevel = event?.message?.getMessageLevel() ?? MessageLevel.Info;
          if (level === MessageLevel.Error) {
            hilog.error(LOG_DOMAIN, LOG_TAG, 'WebConsole[%{public}s:%{public}d] %{public}s', source, line, message);
          } else if (level === MessageLevel.Warn) {
            hilog.warn(LOG_DOMAIN, LOG_TAG, 'WebConsole[%{public}s:%{public}d] %{public}s', source, line, message);
          } else {
            hilog.info(LOG_DOMAIN, LOG_TAG, 'WebConsole[%{public}s:%{public}d] %{public}s', source, line, message);
          }
          return true;
        })
        .onErrorReceive((event) => {
          const isMainFrame: boolean = event?.request?.isMainFrame() ?? false;
          const info: string = event?.error?.getErrorInfo() ?? '页面加载失败';
          hilog.error(
            LOG_DOMAIN,
            LOG_TAG,
            'Resource load error (mainFrame=%{public}s): %{public}s',
            String(isMainFrame),
            info
          );
          if (isMainFrame) {
            this.loadErrorMessage = `本地前端资源未就绪或加载失败：${info}（请先运行 node scripts/sync-web-to-harmony.mjs 同步 web/dist）`;
          }
        })
        .onHttpErrorReceive((event) => {
          const isMainFrame: boolean = event?.request?.isMainFrame() ?? false;
          const status: number = event?.response?.getResponseCode() ?? 0;
          const url: string = event?.request?.getRequestUrl() ?? '';
          hilog.error(
            LOG_DOMAIN,
            LOG_TAG,
            'HTTP error %{public}d (mainFrame=%{public}s): %{public}s',
            status,
            String(isMainFrame),
            SecurityGuard.redactUrlForLog(url)
          );
          if (isMainFrame) {
            this.loadErrorMessage = `本地前端资源返回异常 HTTP ${status}`;
          }
        })

      if (!this.pageLoaded && this.loadErrorMessage.length === 0) {
        Column({ space: 14 }) {
          Text('AO')
            .fontSize(34)
            .fontWeight(FontWeight.Bold)
            .fontColor('#F1F5F9')
          LoadingProgress()
            .width(36)
            .height(36)
            .color('#3B82F6')
          Text('AO Harmony 正在启动…')
            .fontSize(13)
            .fontColor('#8B9BB4')
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor('#0B0F17')
      }

      if (this.loadErrorMessage.length > 0) {
        Column({ space: 12 }) {
          Text('AO Harmony')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor('#F1F5F9')
          Text(this.loadErrorMessage)
            .fontSize(13)
            .fontColor('#CBD5E1')
            .textAlign(TextAlign.Center)
            .padding({ left: 24, right: 24 })
          Button('重试加载')
            .onClick(() => {
              this.loadErrorMessage = '';
              this.pageLoaded = false;
              this.webController.refresh();
            })
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor('#0B0F17')
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0B0F17')
  }
}
