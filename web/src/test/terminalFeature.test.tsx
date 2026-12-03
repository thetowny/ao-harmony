import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWebPlatformBridge, resetPlatformBridge, setPlatformBridge,
  type BridgeHttpRequest, type BridgeWsHandlers, type BridgeWsRequest,
} from '../bridge';
import { TerminalFeatureEntry } from '../features/terminal';
import {
  decodeMuxFrame, DEFAULT_GRID, encodeMuxFrame, MuxClient, muxRequest,
} from '../features/terminal/muxClient';
import type { ShellTerminal } from '../features/terminal/terminalApi';
import { findBufferMatch, terminalKeyData, withControl } from '../features/terminal/terminalInteraction';
import { createEmptyConnectionState, useHostsStore } from '../stores';

const xterm = vi.hoisted(() => ({
  write: vi.fn(),
  dispose: vi.fn(),
  input: new Map<HTMLElement, (data: string) => void>(),
  fail: false,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    element?: HTMLElement;
    textarea?: HTMLTextAreaElement;
    modes = { applicationCursorKeysMode: false };
    write = xterm.write;
    dispose = xterm.dispose;
    loadAddon = vi.fn();
    focus = vi.fn();
    clear = vi.fn();
    cols = 64;
    rows = 20;
    constructor(public options: { disableStdin: boolean }) {
      if (xterm.fail) throw new Error('renderer unavailable');
    }
    open(host: HTMLElement) {
      this.element = document.createElement('div');
      this.textarea = document.createElement('textarea');
      this.element.append(this.textarea);
      host.append(this.element);
    }
    onData(handler: (data: string) => void) {
      xterm.input.set(this.textarea!, handler);
    }
    onBinary = vi.fn();
    paste(text: string) {
      xterm.input.get(this.textarea!)?.(text);
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions = () => ({ cols: 64, rows: 20 });
    fit = vi.fn();
  },
}));

const hostId = 'fixture-host';
const baseUrl = 'https://terminal.example.test/ao';
const fixtureToken = 'fixture-only';
const sessionId = 'test-session';
const projectId = 'test-project';
const ioRequest = muxRequest(baseUrl, fixtureToken, hostId);

function mockSocket() {
  const sockets: { handlers: BridgeWsHandlers; close: ReturnType<typeof vi.fn>; frames: unknown[] }[] = [];
  const transport = {
    openWebSocket: vi.fn(async (_request: BridgeWsRequest, handlers: BridgeWsHandlers) => {
      const frames: unknown[] = [];
      const close = vi.fn(() => handlers.onClose(1000, 'closed'));
      sockets.push({ handlers, close, frames });
      return { sendText: (text: string) => frames.push(JSON.parse(text)), close };
    }),
  };
  const terminalFrame = (type: string, id: string, fields = {}) => {
    sockets.at(-1)?.handlers.onMessageText?.(JSON.stringify({ ch: 'terminal', type, id, ...fields }));
  };
  return { sockets, transport, terminalFrame };
}

function createListener() {
  return { onState: vi.fn(), onData: vi.fn(), onResize: vi.fn() };
}

function shell(handleId: string, title: string, fields: Partial<ShellTerminal> = {}): ShellTerminal {
  return { handleId, title, workingDir: '/fixture', createdAt: '2026-11-30T01:00:00Z', ...fields };
}

function setupDaemon(options: { shells?: ShellTerminal[]; unavailable?: boolean; main?: boolean } = {}) {
  const { sockets, transport, terminalFrame } = mockSocket();
  const state = { shells: options.shells ?? [], unavailable: Boolean(options.unavailable) };
  const respond = (status: number, body?: unknown) => ({
    status, statusText: String(status), headers: {}, bodyText: JSON.stringify(body),
  });
  const request = vi.fn(async ({ url, method, body }: BridgeHttpRequest) => {
    const path = new URL(url).pathname.replace(/^\/ao/, '');
    if (path === '/api/v1/sessions/test-session') {
      return respond(200, { session: {
        id: sessionId, projectId, mode: options.main ? 'tui' : 'chat',
        terminalHandleId: options.main ? 'main-handle' : '',
      } });
    }
    if (path === '/api/v1/shell-terminals') {
      if (state.unavailable) return respond(501, { code: 'NOT_IMPLEMENTED' });
      if (method === 'GET') return respond(200, { shellTerminals: state.shells });
      const scope = JSON.parse(body!);
      const created = shell('created/handle', '新 Shell', { sessionId: scope.sessionId, projectId: scope.projectId });
      state.shells = [...state.shells, created];
      return respond(201, { shellTerminal: created });
    }
    if (method === 'DELETE' && path === '/api/v1/shell-terminals/created%2Fhandle') {
      state.shells = state.shells.filter((item) => item.handleId !== 'created/handle');
      return respond(204);
    }
    return respond(404, { code: 'ROUTE_NOT_FOUND' });
  });
  const bridge = createWebPlatformBridge();
  const unsubscribeInsets = vi.fn();
  bridge.system.onInsetsChange = vi.fn(() => unsubscribeInsets);
  bridge.haptics.impact = vi.fn();
  bridge.clipboard.readText = vi.fn(async () => 'c');
  bridge.transport = { ...bridge.transport, ...transport, request };
  setPlatformBridge(bridge);
  useHostsStore.setState({
    hydrated: true,
    activeHostId: hostId,
    hosts: [{ id: hostId, name: 'Fixture', platform: 'test', createdAt: 0, lastConnectedAt: 0, endpoints: [] }],
    tokensByHostId: { [hostId]: fixtureToken },
    connectionStates: { [hostId]: { ...createEmptyConnectionState(), status: 'connected', activeBaseUrl: baseUrl } },
  });
  return { state, sockets, request, terminalFrame, unsubscribeInsets, bridge };
}

function renderRoute(path = '/terminal') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/terminal" element={<TerminalFeatureEntry />} />
          <Route path="/sessions/:sessionId/terminal" element={<TerminalFeatureEntry />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  xterm.fail = false;
  xterm.input.clear();
  useHostsStore.getState().resetStoreForTesting();
  resetPlatformBridge();
});

describe('terminal mux protocol', () => {
  it('encodes binary PTY input and decodes data, resize, error and heartbeat frames', () => {
    const data = new Uint8Array([3, 0, 255, 27]);
    const frame = { ch: 'terminal', type: 'data', id: 'pty', data } as const;
    expect(encodeMuxFrame(frame)).toBe('{"ch":"terminal","type":"data","id":"pty","data":"AwD/Gw=="}');
    expect(decodeMuxFrame(encodeMuxFrame(frame))).toEqual(frame);
    expect(decodeMuxFrame('{"ch":"terminal","id":"pty","type":"resize","cols":120,"rows":38}')).toMatchObject({ cols: 120, rows: 38 });
    expect(decodeMuxFrame('{"ch":"terminal","id":"pty","type":"error","error":"gone"}')).toMatchObject({ message: 'gone' });
    expect(decodeMuxFrame('{"ch":"terminal","id":"pty","type":"exited","code":7}')).toMatchObject({ code: 7 });
    expect(decodeMuxFrame('{"ch":"system","type":"pong"}')).toEqual({ ch: 'system', type: 'pong' });
    expect(decodeMuxFrame('{"ch":"terminal","id":"pty","type":"data","data":"!"}')).toBeNull();
    expect(decodeMuxFrame('{"ch":"terminal","id":"pty","type":"resize","cols":0,"rows":24}')).toBeNull();
    expect(decodeMuxFrame('incomplete')).toBeNull();
    expect(ioRequest).toEqual({
      url: 'wss://terminal.example.test/ao/mux',
      headers: {
        Authorization: 'Bearer fixture-only',
        'X-AO-Expected-Host-ID': hostId,
        Origin: 'http://localhost',
      },
    });
  });

  it('backs off, reopens with the latest grid and releases channels, heartbeat and socket', async () => {
    vi.useFakeTimers();
    const { sockets, transport, terminalFrame } = mockSocket();
    const mux = new MuxClient(transport, ioRequest);
    const one = createListener();
    const two = createListener();
    const detachOne = mux.attach('one', projectId, DEFAULT_GRID, one);
    const detachTwo = mux.attach('two', undefined, { cols: NaN, rows: NaN }, two);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].handlers.onOpen();
    expect(sockets[0].frames).toEqual([
      { ch: 'terminal', id: 'one', type: 'open', role: 'secondary', projectId, ...DEFAULT_GRID },
      { ch: 'terminal', id: 'two', type: 'open', role: 'secondary', ...DEFAULT_GRID },
    ]);
    terminalFrame('opened', 'one');
    terminalFrame('data', 'one', { data: '5Lit' });
    terminalFrame('resize', 'one', { cols: 120, rows: 48 });
    expect(one.onData).toHaveBeenCalledWith(new Uint8Array([228, 184, 173]));
    expect(two.onData).not.toHaveBeenCalled();
    expect(one.onResize).toHaveBeenCalledWith({ cols: 120, rows: 48 });
    expect(mux.sendInput('one', '中')).toBe(true);
    expect(sockets[0].frames.at(-1)).toMatchObject({ type: 'data', data: '5Lit' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets[0].frames.at(-1)).toEqual({ ch: 'system', type: 'ping' });

    sockets[0].handlers.onClose(1006, '');
    expect(mux.sendInput('one', 'never replay this')).toBe(false);
    mux.resize('one', { cols: 44, rows: 16 });
    detachTwo();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1].handlers.onError('failed');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    sockets[2].handlers.onOpen();
    expect(sockets[2].frames).toEqual([
      { ch: 'terminal', id: 'one', projectId, type: 'open', role: 'secondary', cols: 44, rows: 16 },
    ]);
    mux.resize('one', { cols: 40, rows: 12 });
    expect(sockets[2].frames.at(-1)).toMatchObject({ type: 'resize', cols: 40, rows: 12 });
    detachOne();
    expect(sockets[2].frames.at(-1)).toMatchObject({ type: 'close', id: 'one' });
    expect(sockets.every((socket) => socket.close.mock.calls.length === 1)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a late bridge handle and ignores stale callbacks after unmount', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const sendText = vi.fn();
    let handlers: BridgeWsHandlers | undefined;
    let finish: (() => void) | undefined;
    const transport = {
      openWebSocket: (_request: BridgeWsRequest, callbacks: BridgeWsHandlers) =>
        new Promise<{ close: typeof close; sendText: typeof sendText }>((resolve) => {
          handlers = callbacks;
          finish = () => resolve({ close, sendText });
        }),
    };
    const mux = new MuxClient(transport, ioRequest);
    const listener = createListener();
    const detach = mux.attach('pty', undefined, DEFAULT_GRID, listener);
    detach();
    handlers?.onOpen();
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.onState).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows a failed channel to retry on the existing socket', async () => {
    vi.useFakeTimers();
    const { sockets, transport, terminalFrame } = mockSocket();
    const mux = new MuxClient(transport, ioRequest);
    const listener = createListener();
    const detach = mux.attach('pty', undefined, DEFAULT_GRID, listener);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].handlers.onOpen();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(listener.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'error' }));
    mux.retry('pty');
    expect(sockets[0].frames.map((frame) => (frame as { type: string }).type)).toEqual(['open', 'close', 'open']);
    terminalFrame('opened', 'pty');
    expect(listener.onState).toHaveBeenLastCalledWith({ kind: 'ready' });
    expect(sockets).toHaveLength(1);
    detach();
  });
});

describe('terminal input and search', () => {
  it('maps Ctrl letters, clipboard text and cursor sequences without corrupting UTF-8', () => {
    expect(withControl('c')).toBe('\x03');
    expect(withControl('D')).toBe('\x04');
    expect(withControl('l')).toBe('\x0c');
    expect(withControl('中')).toBe('中');
    expect(terminalKeyData('CtrlC', false, false)).toBe('\x03');
    expect(terminalKeyData('Tab', false, false)).toBe('\t');
    expect(terminalKeyData('Escape', false, true)).toBe('\x1b');
    expect(terminalKeyData('ArrowUp', true, false)).toBe('\x1bOA');
    expect(terminalKeyData('ArrowLeft', false, true)).toBe('\x1b[1;5D');
  });

  it('searches across soft wraps and maps wide characters to xterm cells', () => {
    function line(chars: [string, number][], isWrapped: boolean) {
      return {
        isWrapped,
        getCell: (column: number) => {
          const [value = '', width = 1] = chars[column] ?? [];
          return { getChars: () => value, getWidth: () => width };
        },
      };
    }
    const lines = [
      line([['a', 1], ['b', 1], ['c', 1]], false),
      line([['中', 2], ['', 0], ['文', 2], ['', 0]], true),
      line([['中', 2], ['', 0]], false),
    ];
    const terminal = { cols: 4, buffer: { active: {
      length: lines.length, getNullCell: () => undefined, getLine: (row: number) => lines[row],
    } } } as unknown as Terminal;
    expect(findBufferMatch(terminal, 'C中')).toEqual({ position: 2, length: 4 });
    const last = findBufferMatch(terminal, '中', undefined, true);
    expect(last).toEqual({ position: 8, length: 2 });
    expect(findBufferMatch(terminal, '中', last)).toEqual({ position: 4, length: 2 });
  });
});

describe('terminal route views', () => {
  it('offers pairing and host management when no host is active', () => {
    useHostsStore.setState({ hydrated: true });
    renderRoute();
    expect(screen.getByText('尚未连接 AO 主机')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '配对新主机' })).toBeEnabled();
  });

  it('shows an empty state for standalone Shells and excludes scoped handles', async () => {
    const daemon = setupDaemon({ shells: [shell('scoped', '会话 Shell', { sessionId })] });
    renderRoute();
    expect(await screen.findByText('暂无 Shell 终端')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建 Shell' })).toBeEnabled();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(daemon.sockets).toHaveLength(0);
  });

  it('attaches the main PTY, creates and deletes a scoped Shell, and preserves visited tabs', async () => {
    const daemon = setupDaemon({ main: true, shells: [
      shell('scoped', '会话 Shell', { sessionId, projectId }),
      shell('ended', '已结束 Shell', { sessionId, endedAt: '2026-11-30T01:01:00Z' }),
      shell('standalone', '独立 Shell'),
    ] });
    const view = renderRoute('/sessions/test-session/terminal');
    await screen.findByRole('textbox', { name: '终端输入' });
    expect(screen.getByRole('tab', { name: '会话主终端' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: '独立 Shell' })).not.toBeInTheDocument();
    act(() => {
      daemon.sockets[0].handlers.onOpen();
      daemon.terminalFrame('opened', 'main-handle');
      daemon.terminalFrame('data', 'main-handle', { data: 'aGk=' });
    });
    expect(daemon.sockets[0].frames.at(-1)).toMatchObject({
      id: 'main-handle', projectId, type: 'open', cols: 64, rows: 20,
    });
    expect(xterm.write).toHaveBeenCalledWith(new Uint8Array([104, 105]));

    fireEvent.click(await screen.findByRole('tab', { name: '已结束 Shell' }));
    expect(screen.getByText('Shell 已退出。可关闭此标签或新建 Shell。')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: '会话 Shell' }));
    await waitFor(() => expect(daemon.sockets[0].frames.at(-1)).toMatchObject({ id: 'scoped', type: 'open' }));
    fireEvent.click(screen.getByRole('tab', { name: '会话主终端' }));
    expect(xterm.dispose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '新建 Shell' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: '新 Shell' })).toHaveAttribute('aria-selected', 'true'));
    expect(daemon.request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST', body: JSON.stringify({ sessionId, projectId, startOnAttach: true }),
    }));
    fireEvent.click(screen.getByRole('button', { name: '关闭 新 Shell' }));
    await waitFor(() => expect(screen.queryByRole('tab', { name: '新 Shell' })).not.toBeInTheDocument());
    expect(daemon.request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'DELETE', url: `${baseUrl}/api/v1/shell-terminals/created%2Fhandle`,
    }));
    expect(daemon.sockets[0].frames.at(-1)).toMatchObject({ id: 'created/handle', type: 'close' });
    view.unmount();
    expect(daemon.sockets[0].close).toHaveBeenCalledTimes(1);
    expect(daemon.unsubscribeInsets).toHaveBeenCalledOnce();
    expect(xterm.dispose).toHaveBeenCalledTimes(3);
  });

  it('uses sticky Ctrl, haptics and clipboard on the connected active tab', async () => {
    const daemon = setupDaemon({ shells: [shell('main', '独立 Shell')] });
    renderRoute();
    const input = await screen.findByRole('textbox', { name: '终端输入' });
    act(() => {
      daemon.sockets[0].handlers.onOpen();
      daemon.terminalFrame('opened', 'main');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ctrl' }));
    expect(screen.getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'true');
    xterm.input.get(input)?.('c');
    expect(daemon.sockets[0].frames.at(-1)).toMatchObject({ type: 'data', data: 'Aw==' });
    fireEvent.click(screen.getByRole('button', { name: '粘贴' }));
    await waitFor(() => expect(daemon.sockets[0].frames.at(-1)).toMatchObject({ type: 'data', data: 'Yw==' }));
    expect(daemon.bridge.haptics.impact).toHaveBeenCalledWith('light');
  });

  it('recovers a missing Shell service while leaving the main terminal available', async () => {
    const daemon = setupDaemon({ main: true, unavailable: true });
    renderRoute('/sessions/test-session/terminal');
    expect(await screen.findByRole('alert')).toHaveTextContent('当前主机不支持独立 Shell');
    expect(await screen.findByRole('tab', { name: '会话主终端' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '新建 Shell' })).toBeDisabled();
    daemon.state.unavailable = false;
    fireEvent.click(screen.getByRole('button', { name: '重试列表' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '新建 Shell' })).toBeEnabled());
  });

  it('explains a missing main PTY and a failed xterm renderer', async () => {
    const daemon = setupDaemon({ shells: [shell('scoped', '会话 Shell', { sessionId })] });
    xterm.fail = true;
    renderRoute('/sessions/test-session/terminal');
    expect(await screen.findByText(/此会话没有可附加的主终端/)).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent('当前设备无法启动终端视图');
    expect(daemon.sockets).toHaveLength(0);
    xterm.fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试连接' }));
    expect(await screen.findByRole('textbox', { name: '终端输入' })).toBeVisible();
    expect(daemon.sockets).toHaveLength(1);
  });
});
