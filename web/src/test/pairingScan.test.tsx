import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodePairingCode, type PairingOffer } from '../api';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type PlatformBridge,
  type ScanQrResult,
} from '../bridge';
import { PairHostPage } from '../features/pairing/PairHostPage';

const offer: PairingOffer = {
  v: 2,
  hostId: 'h_scan_1',
  name: 'Scan Workstation',
  platform: 'win32',
  endpoints: [{ kind: 'lan', host: '192.168.1.100', port: 3011, secure: false }],
  token: 'PAIR-SCAN-1234',
};

function createBridge(scanQR: PlatformBridge['scanner']['scanQR']): PlatformBridge {
  return {
    platform: 'harmony',
    capabilities: {
      nativeTransport: true,
      qrScanner: true,
      speechRecognition: true,
      haptics: true,
      hardwareSecureStore: true,
      localNotifications: true,
    },
    secureStorage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request: vi.fn(async () => ({ status: 200, statusText: 'OK', headers: {} })),
      openEventStream: vi.fn(async () => ({ close() {} })),
      openWebSocket: vi.fn(async () => ({ close() {}, sendText() {} })),
    },
    scanner: { scanQR },
    picker: {
      pickImages: vi.fn(async () => []),
      pickDocuments: vi.fn(async () => []),
      saveOrShareFile: vi.fn(async () => {}),
    },
    haptics: { impact: vi.fn(), notification: vi.fn() },
    voice: { start: vi.fn(async () => ({ close() {} })) },
    clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => {}) },
    openExternalUrl: vi.fn(async () => {}),
    system: {
      onBackPress: vi.fn(() => () => {}),
      onInsetsChange: vi.fn(() => () => {}),
      setSystemBars: vi.fn(),
      onNetworkChange: vi.fn(() => () => {}),
      onAppLifecycle: vi.fn(() => () => {}),
      onDeepLink: vi.fn(() => () => {}),
    },
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/pair']}>
      <PairHostPage initialMode="code" />
    </MemoryRouter>,
  );
}

function clickScan() {
  fireEvent.click(screen.getByRole('button', { name: '扫码' }));
}

afterEach(() => {
  cleanup();
  resetPlatformBridge();
});

describe('PairHostPage native QR scan', () => {
  it('auto-fills and previews a scanned v2 deep link', async () => {
    const raw = `aomobile://pair#${encodePairingCode(offer)}`;
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({ ok: true, raw }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    const textarea = await screen.findByLabelText('粘贴 v2 配对码或链接');
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(raw));
    expect(screen.getByText(/已识别配对码/)).toBeInTheDocument();
    expect(screen.getByText(offer.name)).toBeInTheDocument();
    expect(screen.getByText('http://192.168.1.100:3011')).toBeInTheDocument();
    expect(scanQR).toHaveBeenCalledTimes(1);
  });

  it('accepts a raw JSON offer returned by a QR code', async () => {
    const raw = JSON.stringify(offer);
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({ ok: true, raw }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    const textarea = await screen.findByLabelText('粘贴 v2 配对码或链接');
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(raw));
    expect(screen.getByText(/已识别配对码/)).toBeInTheDocument();
    expect(screen.getByText(offer.name)).toBeInTheDocument();
  });

  it('switches to manual mode when the QR only contains a host URL', async () => {
    const raw = 'http://192.168.1.100:3011';
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({ ok: true, raw }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    expect(await screen.findByDisplayValue(raw)).toBeInTheDocument();
    expect(screen.getByText(/已识别主机地址/)).toBeInTheDocument();
  });

  it('shows a visible notice when the user cancels the scanner', async () => {
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({
      ok: false,
      reason: 'cancelled',
    }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    expect(await screen.findByText(/扫码已取消/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '扫码' })).not.toBeDisabled();
  });

  it('shows a permission-denied message instead of failing silently', async () => {
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({
      ok: false,
      reason: 'permission_denied',
      message: 'camera denied',
    }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('相机权限');
  });

  it('surfaces native ScanKit errors', async () => {
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => ({
      ok: false,
      reason: 'error',
      message: 'ScanKit 错误 1000500001: internal',
    }));
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('ScanKit 错误 1000500001');
    expect(screen.getByRole('button', { name: '扫码' })).not.toBeDisabled();
  });

  it('surfaces rejected bridge calls', async () => {
    const scanQR = vi.fn(async (): Promise<ScanQrResult> => {
      throw new Error('bridge offline');
    });
    setPlatformBridge(createBridge(scanQR));
    renderPage();

    clickScan();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('扫码未完成');
    expect(alert).toHaveTextContent('bridge offline');
    expect(screen.getByRole('button', { name: '扫码' })).not.toBeDisabled();
  });
});
