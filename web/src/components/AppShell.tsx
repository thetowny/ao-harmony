import {
  Activity,
  Bell,
  ChartColumn,
  Ellipsis,
  FileCheck2,
  Files,
  FolderKanban,
  GitPullRequest,
  MessageSquare,
  Monitor,
  Moon,
  Radio,
  Server,
  Settings,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { getPlatformBridge } from '../bridge';
import { useEventsStore, useHostsStore, useSettingsStore } from '../stores';
import { SecurityBadge } from './SecurityBadge';

const TABS = [
  { to: '/sessions', label: '项目/会话', icon: FolderKanban },
  { to: '/chat', label: '对话', icon: MessageSquare },
  { to: '/approvals', label: '审批/动态', icon: Activity },
] as const;

const MORE_LINKS = [
  { to: '/terminal', label: '终端', icon: Terminal },
  { to: '/prs', label: 'PR 看板', icon: GitPullRequest },
  { to: '/reviews', label: '代码审查', icon: FileCheck2 },
  { to: '/artifacts', label: '产物中心', icon: Files },
  { to: '/usage', label: '用量统计', icon: ChartColumn },
  { to: '/notifications', label: '通知中心', icon: Bell },
  { to: '/settings', label: '应用设置', icon: Settings },
  { to: '/hosts', label: '主机管理', icon: Server },
] as const;

const SESSION_LINKS = [
  ['.', '对话'], ['terminal', '终端'], ['files', '文件'], ['diff', 'Diff'],
  ['reviews', '审查'], ['artifacts', '产物'], ['settings', '设置'],
] as const;

export function SessionLayout() {
  const { pathname } = useLocation();
  const strip = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = strip.current;
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (nav && active) {
      // Keep deep links and browser history in view without scrolling the page.
      if (active.offsetLeft < nav.scrollLeft) nav.scrollLeft = active.offsetLeft;
      else if (active.offsetLeft + active.offsetWidth > nav.scrollLeft + nav.clientWidth) {
        nav.scrollLeft = active.offsetLeft + active.offsetWidth - nav.clientWidth;
      }
    }
  }, [pathname]);

  return (
    <>
      <nav ref={strip} aria-label="会话导航" className="relative mb-3 flex gap-1 overflow-x-auto border-b border-[var(--border)]">
        {SESSION_LINKS.map(([to, label]) => (
          <NavLink key={to} to={to} end
            className="inline-flex min-h-11 min-w-12 shrink-0 items-center justify-center border-b-2 border-transparent px-2 text-sm text-[var(--muted)] aria-[current=page]:border-[var(--accent)] aria-[current=page]:text-[var(--fg)]">
            {label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </>
  );
}

function MoreNavigation() {
  const dialog = useRef<HTMLDialogElement>(null);
  const { key, pathname } = useLocation();
  const selected = MORE_LINKS.some(({ to }) => pathname === to || pathname.startsWith(`${to}/`));
  useEffect(() => {
    if (dialog.current?.open) dialog.current.close();
  }, [key]);

  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}
        className="flex flex-col items-center justify-center gap-1 text-[11px] font-medium"
        style={{ color: selected ? 'var(--accent)' : 'var(--muted)' }}>
        <Ellipsis className="h-5 w-5" />
        更多
      </button>
      <dialog ref={dialog} aria-labelledby="more-title"
        className="fixed inset-x-0 top-auto bottom-0 mx-auto max-h-[80dvh] w-full max-w-md rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] px-4 pt-2 text-[var(--fg)] backdrop:bg-black/50"
        style={{ paddingBottom: 'calc(16px + var(--safe-bottom))' }}
        onClick={event => { if (event.target === dialog.current) dialog.current?.close(); }}>
        <div className="flex items-center justify-between">
          <h2 id="more-title" className="font-semibold">更多</h2>
          <button type="button" aria-label="关闭" className="grid size-11 place-items-center" onClick={() => dialog.current?.close()}>
            <X size={18} />
          </button>
        </div>
        <nav aria-label="更多页面" className="grid grid-cols-2 gap-2">
          {MORE_LINKS.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} onClick={() => dialog.current?.close()}
              className="flex min-h-11 items-center gap-3 rounded-xl bg-[var(--surface-elevated)] px-3 text-sm aria-[current=page]:text-[var(--accent)]">
              <Icon size={18} />
              {label}
            </NavLink>
          ))}
        </nav>
      </dialog>
    </>
  );
}

const KEYBOARD_OPEN_THRESHOLD_PX = 100;
const VIEWPORT_WIDTH_CHANGE_THRESHOLD_PX = 8;
const OUTER_HEIGHT_CHANGE_THRESHOLD_PX = 24;

type KeyboardRecomputeReason =
  | 'init'
  | 'insets'
  | 'visualViewport'
  | 'virtualKeyboard'
  | 'resize'
  | 'orientation'
  | 'focus';

interface VirtualKeyboardLike extends EventTarget {
  boundingRect?: { height?: number };
}

function readOrientationSignature(): string {
  if (typeof window === 'undefined') return 'portrait';
  const aspect = window.innerWidth > window.innerHeight ? 'landscape' : 'portrait';
  const screenType = window.screen?.orientation?.type;
  return typeof screenType === 'string' && screenType.length > 0
    ? `${screenType}|${aspect}`
    : aspect;
}

function readVirtualKeyboardHeight(): number {
  if (typeof navigator === 'undefined') return 0;
  const vk = (navigator as Navigator & { virtualKeyboard?: VirtualKeyboardLike }).virtualKeyboard;
  const height = vk?.boundingRect?.height;
  return typeof height === 'number' && Number.isFinite(height) && height > 0
    ? Math.round(height)
    : 0;
}

export function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const isFullHeightChat = /^\/sessions\/[^/]+\/?$/.test(location.pathname);
  const hosts = useHostsStore((s) => s.hosts);
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const theme = useSettingsStore((s) => s.theme);
  const cycleTheme = useSettingsStore((s) => s.cycleTheme);
  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);

  const activeHost = hosts.find((h) => h.id === activeHostId) ?? null;
  const activeConn = activeHost ? connectionStates[activeHost.id] : null;
  const securityLevel = activeConn?.activeEndpoint
    ? activeConn.activeEndpoint.secure
      ? 'https-tls'
      : 'lan-http'
    : null;

  const ThemeIcon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor;
  const themeLabel = theme === 'dark' ? '深色' : theme === 'light' ? '浅色' : '自动';

  const baselineHeightRef = useRef(
    typeof window === 'undefined' ? 0 : window.innerHeight,
  );
  const baselineWidthRef = useRef(
    typeof window === 'undefined' ? 0 : window.innerWidth,
  );
  const baselineOuterHeightRef = useRef(
    typeof window === 'undefined' ? 0 : window.outerHeight,
  );
  const baselineOrientationRef = useRef(readOrientationSignature());
  const nativeKeyboardHeightRef = useRef(0);
  const authoritativeNativeImeRef = useRef(false);
  const wasRawKeyboardOpenRef = useRef(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const recomputeKeyboardViewport = useCallback(
    (reason: KeyboardRecomputeReason = 'resize') => {
      if (typeof window === 'undefined') return;
      const currentWidth = window.innerWidth;
      const currentHeight = window.innerHeight;
      const currentOuterHeight = window.outerHeight || 0;
      const currentOrientation = readOrientationSignature();

      // P2-03: screen rotation, horizontal split-screen (width change), or
      // vertical split-screen / multi-window resize (outerHeight change) alters
      // the window geometry itself rather than opening an on-screen keyboard.
      // Rebuild the height baseline immediately so the bottom nav is not hidden
      // and subsequent keyboard lift math does not subtract a stale baseline.
      const widthChanged =
        Math.abs(currentWidth - baselineWidthRef.current) > VIEWPORT_WIDTH_CHANGE_THRESHOLD_PX;
      const orientationChanged =
        reason === 'orientation' || currentOrientation !== baselineOrientationRef.current;
      const outerHeightChanged =
        baselineOuterHeightRef.current > 0 &&
        currentOuterHeight > 0 &&
        Math.abs(currentOuterHeight - baselineOuterHeightRef.current) >
          OUTER_HEIGHT_CHANGE_THRESHOLD_PX;
      const windowGeometryChanged = widthChanged || orientationChanged || outerHeightChanged;

      const rebuildBaseline = () => {
        baselineWidthRef.current = currentWidth;
        baselineHeightRef.current = currentHeight;
        baselineOuterHeightRef.current = currentOuterHeight;
        baselineOrientationRef.current = currentOrientation;
      };

      if (windowGeometryChanged) {
        rebuildBaseline();
      }

      const viewport = window.visualViewport;
      // A layout viewport that already shrank is the WebView avoiding the
      // keyboard. Only lift by the part the layout did not already avoid.
      const visualKeyboard = viewport
        ? Math.max(0, Math.round(currentHeight - viewport.height - viewport.offsetTop))
        : 0;
      const virtualKeyboard = readVirtualKeyboardHeight();
      const rawKeyboard = Math.max(
        nativeKeyboardHeightRef.current,
        visualKeyboard,
        virtualKeyboard,
      );
      const rawKeyboardOpen = rawKeyboard > KEYBOARD_OPEN_THRESHOLD_PX;
      const rawKeyboardJustClosed = wasRawKeyboardOpenRef.current && !rawKeyboardOpen;
      wasRawKeyboardOpenRef.current = rawKeyboardOpen;

      // When an authoritative native IME channel (Harmony EntryAbility) reports
      // the keyboard is closed, or a real IME/viewport inset just closed while
      // the input kept focus, re-anchor the baseline to the current height.
      if (rawKeyboardJustClosed || (authoritativeNativeImeRef.current && !rawKeyboardOpen)) {
        rebuildBaseline();
      }

      const layoutShrink = Math.max(0, Math.round(baselineHeightRef.current - currentHeight));
      const active = document.activeElement;
      const editing =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable);

      // Fallback only for non-Harmony WebViews that resize `innerHeight`
      // without reporting visualViewport / VirtualKeyboard insets, and never
      // when window geometry / split-screen changed or the IME explicitly closed.
      const layoutFallbackOpen =
        !authoritativeNativeImeRef.current &&
        !windowGeometryChanged &&
        !rawKeyboardJustClosed &&
        layoutShrink > KEYBOARD_OPEN_THRESHOLD_PX &&
        editing;

      const open = rawKeyboardOpen || layoutFallbackOpen;
      if (!open) {
        rebuildBaseline();
      }
      const lift = open ? Math.max(0, rawKeyboard - layoutShrink) : 0;
      setKeyboardOpen((prev) => (prev === open ? prev : open));
      setKeyboardHeight((prev) => (prev === lift ? prev : lift));
      document.documentElement.style.setProperty('--ao-keyboard-height', `${lift}px`);
    },
    [],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let disposed = false;
    const bridge = getPlatformBridge();
    authoritativeNativeImeRef.current = bridge.platform === 'harmony';

    const unsubscribe = bridge.system.onInsetsChange((insets) => {
      nativeKeyboardHeightRef.current = Math.max(0, Math.round(insets.keyboardHeight || 0));
      recomputeKeyboardViewport('insets');
    });
    const viewport = window.visualViewport;
    const screenOrientation = window.screen?.orientation;
    const virtualKeyboard = (
      navigator as Navigator & { virtualKeyboard?: VirtualKeyboardLike }
    ).virtualKeyboard;

    const onVisualViewportChange = () => recomputeKeyboardViewport('visualViewport');
    const onVirtualKeyboardChange = () => recomputeKeyboardViewport('virtualKeyboard');
    const onWindowResize = () => recomputeKeyboardViewport('resize');
    const onOrientationChange = () => recomputeKeyboardViewport('orientation');
    const onFocusIn = () => recomputeKeyboardViewport('focus');
    const onFocusOut = () => {
      queueMicrotask(() => {
        if (!disposed) {
          recomputeKeyboardViewport('focus');
        }
      });
    };

    viewport?.addEventListener('resize', onVisualViewportChange);
    viewport?.addEventListener('scroll', onVisualViewportChange);
    virtualKeyboard?.addEventListener?.('geometrychange', onVirtualKeyboardChange);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('orientationchange', onOrientationChange);
    screenOrientation?.addEventListener?.('change', onOrientationChange);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    recomputeKeyboardViewport('init');

    return () => {
      disposed = true;
      unsubscribe();
      viewport?.removeEventListener('resize', onVisualViewportChange);
      viewport?.removeEventListener('scroll', onVisualViewportChange);
      virtualKeyboard?.removeEventListener?.('geometrychange', onVirtualKeyboardChange);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('orientationchange', onOrientationChange);
      screenOrientation?.removeEventListener?.('change', onOrientationChange);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.documentElement.style.removeProperty('--ao-keyboard-height');
    };
  }, [recomputeKeyboardViewport]);

  return (
    <div
      className={`flex flex-col ${isFullHeightChat ? 'h-dvh overflow-hidden' : 'min-h-dvh'}`}
      data-keyboard-open={keyboardOpen ? 'true' : 'false'}
      data-keyboard-height={keyboardHeight}
      style={{ backgroundColor: 'var(--bg)', color: 'var(--fg)' }}
    >
      {/* Top Header */}
      <header
        className="sticky top-0 z-30 border-b backdrop-blur-md"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--surface) 88%, transparent)',
          borderColor: 'var(--border)',
          paddingTop: 'var(--safe-top)',
        }}
      >
        <div className="mx-auto flex h-14 w-full max-w-4xl items-center justify-between gap-2 px-4">
          <button
            type="button"
            onClick={() => navigate(activeHost ? '/hosts' : '/pair')}
            className="flex min-w-0 items-center gap-2.5 text-left"
          >
            <div
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-bold"
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              AO
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold">
                  {activeHost ? activeHost.name : '未配对主机'}
                </span>
                {activeHost && streamStatus === 'connected' && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                    style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                    title={streamMode === 'polling' ? 'Quick Tunnel 2s 轮询' : 'SSE 实时同步'}
                  >
                    <Radio className="h-2.5 w-2.5" />
                    {streamMode === 'polling' ? '轮询' : 'SSE'}
                  </span>
                )}
              </div>
              <p className="truncate text-[11px]" style={{ color: 'var(--muted)' }}>
                {activeConn?.activeBaseUrl || '点击配对局域网或 HTTPS 主机'}
              </p>
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-2">
            {securityLevel && <SecurityBadge level={securityLevel} compact />}
            <button
              type="button"
              onClick={cycleTheme}
              aria-label={`切换主题（当前：${themeLabel}）`}
              title={`切换主题（当前：${themeLabel}）`}
              className="inline-flex h-8 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium"
              style={{
                backgroundColor: 'var(--surface-elevated)',
                borderColor: 'var(--border-strong)',
                color: 'var(--fg-secondary)',
              }}
            >
              <ThemeIcon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{themeLabel}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Area (390px mobile first + centered desktop container) */}
      <main
        className="mx-auto flex min-h-0 w-full min-w-0 max-w-4xl flex-1 flex-col px-4 pt-4"
        style={{
          paddingBottom: keyboardOpen
            ? 'calc(var(--ao-keyboard-height) + 8px)'
            : 'calc(84px + var(--safe-bottom))',
          transition: 'padding-bottom 120ms ease-out',
        }}
      >
        <Suspense fallback={<p role="status">正在加载页面…</p>}>
          <Outlet />
        </Suspense>
      </main>

      {/* Mobile-First Bottom Tab Navigation (hidden while the soft keyboard is open) */}
      {!keyboardOpen && (
      <nav
        aria-label="主导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t backdrop-blur-md"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--surface) 92%, transparent)',
          borderColor: 'var(--border)',
          paddingBottom: 'var(--safe-bottom)',
        }}
      >
        <div className="mx-auto grid h-16 w-full max-w-4xl grid-cols-4">
          {TABS.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className="flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors"
              style={({ isActive }) => ({
                color: isActive ? 'var(--accent)' : 'var(--muted)',
              })}
            >
              <Icon className="h-5 w-5" />
              <span>{label}</span>
            </NavLink>
          ))}
          <MoreNavigation />
        </div>
      </nav>
      )}
    </div>
  );
}
