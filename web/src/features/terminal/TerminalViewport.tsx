import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Clipboard, Minus, Plus, Search, Trash2, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { PlatformBridge } from '../../bridge';
import { DEFAULT_GRID, isTerminalGrid, type ChannelStatus, type MuxClient, type TerminalGrid } from './muxClient';
import { findBufferMatch, terminalKeyData, withControl, type BufferMatch, type TerminalKey } from './terminalInteraction';
import type { TerminalTarget } from './terminalApi';

const VIRTUAL_KEYS: { key: TerminalKey; label: string; name?: string }[] = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Tab', label: 'Tab' },
  { key: 'ArrowUp', label: '↑', name: '上方向键' },
  { key: 'ArrowDown', label: '↓', name: '下方向键' },
  { key: 'ArrowLeft', label: '←', name: '左方向键' },
  { key: 'ArrowRight', label: '→', name: '右方向键' },
  { key: 'CtrlC', label: '^C', name: 'Ctrl+C' },
  { key: 'CtrlD', label: '^D', name: 'Ctrl+D' },
  { key: 'CtrlL', label: '^L', name: 'Ctrl+L' },
];

function terminalTheme(host: HTMLElement): ITheme {
  const css = getComputedStyle(host);
  const color = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: color('--surface-elevated', '#1a2233'),
    foreground: color('--fg', '#f1f5f9'),
    cursor: color('--accent', '#3b82f6'),
    selectionBackground: color('--accent-soft', '#3b82f640'),
    selectionForeground: color('--fg', '#f1f5f9'),
  };
}

interface TerminalViewportProps {
  target: TerminalTarget;
  mux: MuxClient;
  bridge: PlatformBridge;
  visible: boolean;
}

export default function TerminalViewport({ target, mux, bridge, visible }: TerminalViewportProps) {
  const { id, projectId } = target;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<{ terminal: Terminal; scheduleFit: () => void } | null>(null);
  const ctrlRef = useRef(false);
  const pastingRef = useRef(false);
  const pinchDistance = useRef<number | null>(null);
  const matchRef = useRef<BufferMatch | undefined>(undefined);
  const [ctrl, setCtrl] = useState(false);
  const [status, setStatus] = useState<ChannelStatus>({ kind: 'connecting' });
  const [renderError, setRenderError] = useState(false);
  const [renderAttempt, setRenderAttempt] = useState(0);
  const [fontSize, setFontSize] = useState(13);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<boolean>();
  const [clipboardMessage, setClipboardMessage] = useState('');

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let terminal: Terminal | undefined;
    let remoteGrid: TerminalGrid | undefined;
    let frame = 0;
    let attachFrame = 0;
    let attachedBefore = false;
    let stopObserving: (() => void) | undefined;
    let detach: (() => void) | undefined;

    function scheduleFit() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refit);
    }

    const fit = new FitAddon();
    function refit() {
      const element = terminal?.element;
      if (!terminal || !element || !host?.clientWidth || !host.clientHeight) return;
      const proposed = fit.proposeDimensions();
      if (!isTerminalGrid(proposed)) return;
      mux.resize(id, proposed);
      if (!remoteGrid || (remoteGrid.cols === proposed.cols && remoteGrid.rows === proposed.rows)) {
        element.style.removeProperty('transform');
        element.style.removeProperty('width');
        element.style.removeProperty('height');
        fit.fit();
        return;
      }

      terminal.resize(remoteGrid.cols, remoteGrid.rows);
      const scale = Math.min(1, proposed.cols / remoteGrid.cols, proposed.rows / remoteGrid.rows);
      element.style.width = `${host.clientWidth / scale}px`;
      element.style.height = `${host.clientHeight / scale}px`;
      element.style.transform = `scale(${scale})`;
    }

    function cleanup() {
      viewRef.current = null;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(attachFrame);
      stopObserving?.();
      detach?.();
      terminal?.dispose();
      host?.replaceChildren();
    }

    try {
      terminal = new Terminal({
        cursorBlink: true,
        disableStdin: true,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
        fontSize: 13,
        minimumContrastRatio: 4.5,
        scrollback: 3000,
        theme: terminalTheme(host),
      });
      const xterm = terminal;
      xterm.loadAddon(fit);
      xterm.open(host);
      xterm.textarea?.setAttribute('aria-label', '终端输入');
      xterm.onData((data) => mux.sendInput(id, ctrlRef.current && !pastingRef.current ? withControl(data) : data));
      xterm.onBinary((data) => mux.sendInput(id, Uint8Array.from(data, (char) => char.charCodeAt(0))));
      viewRef.current = { terminal: xterm, scheduleFit };

      const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleFit);
      resize?.observe(host);
      const themeObserver = new MutationObserver(() => { xterm.options.theme = terminalTheme(host); });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      window.addEventListener('resize', scheduleFit);
      stopObserving = () => {
        resize?.disconnect();
        themeObserver.disconnect();
        window.removeEventListener('resize', scheduleFit);
      };
      const listener = {
        onState(next: ChannelStatus) {
          xterm.options.disableStdin = next.kind !== 'ready';
          if (next.kind === 'attaching') {
            remoteGrid = undefined;
            // Start a fresh local buffer before the daemon can replay the PTY history.
            if (attachedBefore) xterm.write('\x1bc');
            attachedBefore = true;
            matchRef.current = undefined;
            setFound(undefined);
            scheduleFit();
          }
          setStatus(next);
        },
        onData: (data: Uint8Array) => xterm.write(data),
        onResize: (grid: TerminalGrid) => {
          remoteGrid = grid;
          scheduleFit();
        },
      };
      function attach(grid: TerminalGrid) {
        detach = mux.attach(id, projectId, grid, listener);
      }
      const initialGrid = fit.proposeDimensions();
      if (isTerminalGrid(initialGrid)) {
        attach(initialGrid);
      } else {
        attachFrame = requestAnimationFrame(() => attach(fit.proposeDimensions() ?? DEFAULT_GRID));
      }
      setRenderError(false);
    } catch {
      cleanup();
      setRenderError(true);
      return;
    }
    scheduleFit();
    return cleanup;
  }, [mux, id, projectId, renderAttempt]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.terminal.options.fontSize = fontSize;
    if (visible) view.scheduleFit();
  }, [fontSize, visible, searchOpen, renderAttempt, mux, id, projectId]);

  function sendKey(key: TerminalKey) {
    const terminal = viewRef.current?.terminal;
    if (!terminal) return;
    bridge.haptics.impact('light');
    mux.sendInput(id, terminalKeyData(key, terminal.modes.applicationCursorKeysMode, ctrlRef.current));
    terminal.focus();
  }

  async function paste() {
    const view = viewRef.current;
    if (!view) return;
    bridge.haptics.impact('light');
    setClipboardMessage('');
    try {
      const text = await bridge.clipboard.readText();
      if (viewRef.current !== view || hostRef.current?.closest('[hidden]')) return;
      if (!text) {
        setClipboardMessage('剪贴板为空或不可读。');
        return;
      }
      if (view.terminal.options.disableStdin) {
        setClipboardMessage('终端已断开，请重连后再粘贴。');
        return;
      }
      pastingRef.current = true;
      try {
        view.terminal.paste(text);
        view.terminal.focus();
      } finally {
        pastingRef.current = false;
      }
    } catch {
      if (viewRef.current === view) setClipboardMessage('无法读取剪贴板，请检查浏览器权限。');
    }
  }

  function search(backward: boolean) {
    const terminal = viewRef.current?.terminal;
    if (!terminal || !query) return;
    const match = findBufferMatch(terminal, query, matchRef.current, backward);
    matchRef.current = match;
    setFound(Boolean(match));
    if (!match) {
      terminal.clearSelection();
      return;
    }
    const row = Math.floor(match.position / terminal.cols);
    terminal.select(match.position % terminal.cols, row, match.length);
    terminal.scrollToLine(row);
  }

  const ready = !renderError && status.kind === 'ready';
  const message = renderError ? '当前设备无法启动终端视图。'
    : status.kind === 'connecting' ? '正在连接终端服务…'
      : status.kind === 'attaching' ? '正在附加终端…'
        : status.kind === 'exited' ? `终端已退出（退出码 ${status.code}）。`
          : status.kind === 'reconnecting' || status.kind === 'error' ? status.message
            : '';

  return (
    <>
      <div className="terminal-view-actions" aria-label="终端视图操作">
        <button type="button" className="terminal-icon" aria-label="缩小字号" disabled={renderError || fontSize <= 9} onClick={() => setFontSize(fontSize - 1)}><Minus size={16} /></button>
        <span className="terminal-font-size" aria-label={`字号 ${fontSize}`}>{fontSize}</span>
        <button type="button" className="terminal-icon" aria-label="放大字号" disabled={renderError || fontSize >= 24} onClick={() => setFontSize(fontSize + 1)}><Plus size={16} /></button>
        <button type="button" className="terminal-icon" aria-label="清屏" disabled={renderError} onClick={() => {
          viewRef.current?.terminal.clear();
          matchRef.current = undefined;
          setFound(undefined);
        }}><Trash2 size={16} /></button>
        <button type="button" className="terminal-icon" aria-label="搜索终端输出" aria-expanded={searchOpen} disabled={renderError} onClick={() => {
          if (searchOpen) viewRef.current?.terminal.clearSelection();
          setSearchOpen(!searchOpen);
        }}><Search size={16} /></button>
      </div>
      {searchOpen && (
        <form className="terminal-search" onSubmit={(event) => { event.preventDefault(); search(false); }}>
          <input className="ao-input" aria-label="搜索词" placeholder="搜索终端输出" value={query} autoFocus onChange={(event) => {
            setQuery(event.target.value);
            setFound(undefined);
            matchRef.current = undefined;
            viewRef.current?.terminal.clearSelection();
          }} />
          <button type="button" className="terminal-icon" aria-label="上一条匹配" disabled={!query} onClick={() => search(true)}>↑</button>
          <button type="submit" className="terminal-icon" aria-label="下一条匹配" disabled={!query}>↓</button>
          <button type="button" className="terminal-icon" aria-label="关闭搜索" onClick={() => {
            setSearchOpen(false);
            viewRef.current?.terminal.clearSelection();
          }}><X size={16} /></button>
          {found !== undefined && <span role="status">{found ? '已定位匹配项' : '没有匹配项'}</span>}
        </form>
      )}
      {message && (
        <div className="terminal-notice" role={renderError || status.kind === 'error' ? 'alert' : 'status'}>
          <span>{message}</span>
          {(renderError || status.kind === 'error' || status.kind === 'exited' || status.kind === 'reconnecting') && (
            <button type="button" className="terminal-text-button" onClick={() => {
              if (renderError) setRenderAttempt((attempt) => attempt + 1);
              else mux.retry(id);
            }}>重试连接</button>
          )}
        </div>
      )}
      <div className="terminal-screen" aria-label={target.title} onTouchMove={(event) => {
        if (event.touches.length !== 2) return;
        const [first, second] = Array.from(event.touches);
        const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
        const previous = pinchDistance.current;
        if (previous && Math.abs(distance / previous - 1) < 0.12) return;
        pinchDistance.current = distance;
        if (previous) setFontSize((size) => Math.max(9, Math.min(24, size + Math.sign(distance - previous))));
      }} onTouchEnd={() => { pinchDistance.current = null; }} onTouchCancel={() => { pinchDistance.current = null; }}>
        <div className="terminal-emulator" ref={hostRef} />
      </div>
      <div className="terminal-keys" role="group" aria-label="终端快捷键" onMouseDown={(event) => event.preventDefault()}>
        <button type="button" aria-label="粘贴" className="terminal-key" disabled={!ready} onClick={() => void paste()}><Clipboard size={15} /></button>
        <button type="button" className="terminal-key" aria-pressed={ctrl} disabled={!ready} onClick={() => {
          bridge.haptics.impact('light');
          ctrlRef.current = !ctrlRef.current;
          setCtrl(ctrlRef.current);
          viewRef.current?.terminal.focus();
        }}>Ctrl</button>
        {VIRTUAL_KEYS.map(({ key, label, name }) => (
          <button type="button" className="terminal-key" key={key} aria-label={name} disabled={!ready} onClick={() => sendKey(key)}>{label}</button>
        ))}
      </div>
      {clipboardMessage && <p className="terminal-notice" role="status">{clipboardMessage}</p>}
    </>
  );
}
