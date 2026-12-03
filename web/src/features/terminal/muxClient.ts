import { buildApiUrl } from '../../api/httpClient';
import type { BridgeWsHandle, BridgeWsRequest, PlatformBridge } from '../../bridge';

export interface TerminalGrid {
  cols: number;
  rows: number;
}

export const DEFAULT_GRID: TerminalGrid = { cols: 80, rows: 24 };

type TerminalFrame = { ch: 'terminal'; id: string; projectId?: string };
export type ClientFrame =
  | { ch: 'system'; type: 'ping' | 'pong' }
  | (TerminalFrame & (
    | ({ type: 'open'; role: 'secondary' } & TerminalGrid)
    | ({ type: 'resize' } & TerminalGrid)
    | { type: 'data'; data: Uint8Array }
    | { type: 'close' }
  ));

type ServerFrame =
  | { ch: 'system'; type: 'ping' | 'pong' }
  | (TerminalFrame & (
    | { type: 'opened' }
    | { type: 'data'; data: Uint8Array }
    | ({ type: 'resize' } & TerminalGrid)
    | { type: 'error'; message: string }
    | { type: 'exited'; code: number }
  ));

export function encodeMuxFrame(frame: ClientFrame): string {
  if (frame.ch === 'terminal' && frame.type === 'data') {
    return JSON.stringify({ ...frame, data: btoa(String.fromCharCode(...frame.data)) });
  }
  return JSON.stringify(frame);
}

function isGrid(cols: unknown, rows: unknown): boolean {
  return [cols, rows].every((value) => typeof value === 'number'
    && Number.isInteger(value) && value > 0 && value <= 1000);
}

export function isTerminalGrid(grid: TerminalGrid | undefined): grid is TerminalGrid {
  return grid !== undefined && isGrid(grid.cols, grid.rows);
}

export function decodeMuxFrame(text: string): ServerFrame | null {
  try {
    const frame = JSON.parse(text);
    if (frame?.ch === 'system' && (frame.type === 'ping' || frame.type === 'pong')) {
      return { ch: 'system', type: frame.type };
    }
    if (frame?.ch !== 'terminal' || typeof frame.id !== 'string' || !frame.id) return null;
    const terminal = { ch: 'terminal' as const, id: frame.id };
    switch (frame.type) {
      case 'opened':
        return { ...terminal, type: 'opened' };
      case 'data':
        return typeof frame.data === 'string'
          ? { ...terminal, type: 'data', data: Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0)) }
          : null;
      case 'resize':
        return isGrid(frame.cols, frame.rows)
          ? { ...terminal, type: 'resize', cols: frame.cols, rows: frame.rows }
          : null;
      case 'error':
        return {
          ...terminal,
          type: 'error',
          message: [frame.error, frame.message].find((value) => typeof value === 'string' && value)
            ?? '主机无法附加该终端。',
        };
      case 'exited':
        return { ...terminal, type: 'exited', code: Number.isInteger(frame.code) ? frame.code : 0 };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function muxRequest(baseUrl: string, token: string, hostId: string): BridgeWsRequest {
  const url = new URL(buildApiUrl(baseUrl, '/mux'));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    url: url.toString(),
    headers: {
      Authorization: `Bearer ${token}`,
      'X-AO-Expected-Host-ID': hostId,
      Origin: 'http://localhost',
    },
  };
}

export type ChannelStatus =
  | { kind: 'connecting' | 'attaching' | 'ready' }
  | { kind: 'reconnecting' | 'error'; message: string }
  | { kind: 'exited'; code: number };

interface TerminalListener {
  onState: (state: ChannelStatus) => void;
  onData: (bytes: Uint8Array) => void;
  onResize: (grid: TerminalGrid) => void;
}

interface Channel extends TerminalListener {
  projectId?: string;
  grid: TerminalGrid;
  status: ChannelStatus['kind'];
  attachTimeout?: ReturnType<typeof setTimeout>;
}

interface Connection {
  handle?: BridgeWsHandle;
  opened: boolean;
  timeout?: ReturnType<typeof setTimeout>;
  heartbeat?: ReturnType<typeof setInterval>;
  lastFrameAt: number;
}

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const CONNECT_TIMEOUT_MS = 12_000;
const ATTACH_TIMEOUT_MS = 15_000;
const HEARTBEAT_MS = 20_000;
const INPUT_CHUNK_SIZE = 16_384;
const encoder = new TextEncoder();

export class MuxClient {
  private channels = new Map<string, Channel>();
  private connection?: Connection;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = RETRY_MIN_MS;
  private peerRespondsToPing = false;

  constructor(
    private readonly transport: Pick<PlatformBridge['transport'], 'openWebSocket'>,
    private readonly request: BridgeWsRequest,
  ) {}

  attach(id: string, projectId: string | undefined, grid: TerminalGrid, listener: TerminalListener) {
    const channel: Channel = { ...listener, projectId, grid: isTerminalGrid(grid) ? grid : DEFAULT_GRID, status: 'connecting' };
    this.channels.set(id, channel);
    if (this.connection?.opened && this.connection.handle) {
      this.openChannel(id, channel);
    } else if (this.retryTimer) {
      this.setState(channel, { kind: 'reconnecting', message: '终端连接已中断，正在重连。' });
    } else if (!this.connection) {
      void this.connect();
    }
    return () => {
      if (this.channels.get(id) !== channel) return;
      this.channels.delete(id);
      clearTimeout(channel.attachTimeout);
      this.send({ ch: 'terminal', id, projectId, type: 'close' });
      if (!this.channels.size) this.stop();
    };
  }

  sendInput(id: string, input: string | Uint8Array): boolean {
    const channel = this.channels.get(id);
    if (channel?.status !== 'ready') return false;
    const bytes = typeof input === 'string' ? encoder.encode(input) : input;
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK_SIZE) {
      if (!this.send({
        ch: 'terminal', id, projectId: channel.projectId, type: 'data',
        data: bytes.subarray(offset, offset + INPUT_CHUNK_SIZE),
      })) return false;
    }
    return true;
  }

  resize(id: string, grid: TerminalGrid): void {
    const channel = this.channels.get(id);
    if (!channel || !isTerminalGrid(grid)) return;
    if (channel.grid.cols === grid.cols && channel.grid.rows === grid.rows) return;
    channel.grid = grid;
    if (channel.status === 'ready' || channel.status === 'attaching') {
      this.send({ ch: 'terminal', id, projectId: channel.projectId, type: 'resize', ...grid });
    }
  }

  retry(id: string): void {
    const channel = this.channels.get(id);
    if (!channel) return;
    if (this.connection?.opened && this.connection.handle) {
      if (channel.status === 'error' || channel.status === 'exited') {
        this.send({ ch: 'terminal', id, projectId: channel.projectId, type: 'close' });
        this.openChannel(id, channel);
      }
      return;
    }
    this.stop();
    void this.connect();
  }

  private async connect(): Promise<void> {
    const connection: Connection = { opened: false, lastFrameAt: Date.now() };
    this.connection = connection;
    for (const channel of this.channels.values()) this.setState(channel, { kind: 'connecting' });
    connection.timeout = setTimeout(
      () => this.reconnect(connection, '连接终端超时，正在重连。'), CONNECT_TIMEOUT_MS,
    );
    try {
      const handle = await this.transport.openWebSocket(this.request, {
        onOpen: () => {
          connection.opened = true;
          this.onConnected(connection);
        },
        onMessageText: (text) => this.receive(connection, text),
        onError: () => this.reconnect(connection, '无法连接终端服务，正在重连。'),
        onClose: () => this.reconnect(connection, '终端连接已中断，正在重连。'),
      });
      if (this.connection !== connection) {
        handle.close();
        return;
      }
      connection.handle = handle;
      this.onConnected(connection);
    } catch {
      this.reconnect(connection, '无法连接终端服务，正在重连。');
    }
  }

  private onConnected(connection: Connection): void {
    if (this.connection !== connection || !connection.opened || !connection.handle || connection.heartbeat) return;
    clearTimeout(connection.timeout);
    connection.lastFrameAt = Date.now();
    connection.heartbeat = setInterval(() => {
      // Some daemon versions only use WebSocket control-frame pings.
      if (this.peerRespondsToPing && Date.now() - connection.lastFrameAt > 3 * HEARTBEAT_MS) {
        this.reconnect(connection, '终端心跳超时，正在重连。');
      } else {
        this.send({ ch: 'system', type: 'ping' });
      }
    }, HEARTBEAT_MS);
    for (const [id, channel] of this.channels) this.openChannel(id, channel);
  }

  private openChannel(id: string, channel: Channel): void {
    if (!this.connection?.handle || !this.connection.opened) return;
    this.setState(channel, { kind: 'attaching' });
    channel.attachTimeout = setTimeout(() => this.setState(channel, {
      kind: 'error', message: '附加终端超时，请重试。',
    }), ATTACH_TIMEOUT_MS);
    this.send({ ch: 'terminal', id, projectId: channel.projectId, type: 'open', role: 'secondary', ...channel.grid });
  }

  private receive(connection: Connection, text: string): void {
    if (this.connection !== connection) return;
    const frame = decodeMuxFrame(text);
    if (!frame) return;
    connection.lastFrameAt = Date.now();
    this.retryDelay = RETRY_MIN_MS;
    if (frame.ch === 'system') {
      if (frame.type === 'pong') this.peerRespondsToPing = true;
      else this.send({ ch: 'system', type: 'pong' });
      return;
    }
    const channel = this.channels.get(frame.id);
    if (!channel || (channel.status !== 'attaching' && channel.status !== 'ready')) return;
    switch (frame.type) {
      case 'data':
        channel.onData(frame.data);
        break;
      case 'resize':
        channel.onResize({ cols: frame.cols, rows: frame.rows });
        break;
      case 'opened':
        this.setState(channel, { kind: 'ready' });
        break;
      case 'error':
        this.setState(channel, { kind: 'error', message: frame.message });
        break;
      case 'exited':
        this.setState(channel, { kind: 'exited', code: frame.code });
        break;
    }
  }

  private setState(channel: Channel, state: ChannelStatus): void {
    clearTimeout(channel.attachTimeout);
    channel.status = state.kind;
    channel.onState(state);
  }

  private send(frame: ClientFrame): boolean {
    const connection = this.connection;
    if (!connection?.opened || !connection.handle) return false;
    try {
      connection.handle.sendText(encodeMuxFrame(frame));
      return true;
    } catch {
      this.reconnect(connection, '终端发送失败，正在重连。');
      return false;
    }
  }

  private reconnect(connection: Connection, message: string): void {
    if (this.connection !== connection) return;
    this.closeConnection();
    if (!this.channels.size) return;
    for (const channel of this.channels.values()) this.setState(channel, { kind: 'reconnecting', message });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, this.retryDelay);
    this.retryDelay = Math.min(RETRY_MAX_MS, this.retryDelay * 2);
  }

  private closeConnection(): void {
    const connection = this.connection;
    this.connection = undefined;
    clearTimeout(connection?.timeout);
    clearInterval(connection?.heartbeat);
    try {
      connection?.handle?.close();
    } catch {
      // The native bridge can lose its socket before acknowledging close.
    }
  }

  private stop(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = RETRY_MIN_MS;
    this.peerRespondsToPing = false;
    this.closeConnection();
  }
}
