import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AOApiClient, type ConversationActivity } from '../api';
import App from '../App';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type PlatformBridge,
} from '../bridge';
import { ApprovalsCenterPage } from '../features/approvals/ApprovalsCenterPage';
import { ArtifactPreviewer } from '../features/artifacts/ArtifactPreviewer';
import { ArtifactsPage } from '../features/artifacts/ArtifactsPage';
import { ApprovalCard } from '../features/chat/ApprovalCard';
import { ChatPage } from '../features/chat/ChatPage';
import { MessageAttachments } from '../features/chat/MessageAttachments';
import { resetPendingPairingDeepLink } from '../features/pairing/pendingDeepLink';
import { SessionSettingsPanel } from '../features/settings/SessionSettingsPanel';
import { NotificationsPage } from '../features/usage/NotificationsPage';
import { useEventsStore, useHostsStore } from '../stores';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResp(body: unknown, status = 200): BridgeHttpResponse {
  return {
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'ERR',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(body),
  };
}

function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createBridgeMock(
  handler: (req: BridgeHttpRequest) => Promise<BridgeHttpResponse> | BridgeHttpResponse,
  options?: {
    pickImages?: ReturnType<typeof vi.fn>;
    onDeepLinkRef?: { emit?: (url: string) => void };
    bufferedDeepLink?: string;
  },
): {
  bridge: PlatformBridge;
  request: ReturnType<typeof vi.fn>;
  hapticsNotification: ReturnType<typeof vi.fn>;
} {
  const request = vi.fn(async (req: BridgeHttpRequest) => handler(req));
  const hapticsNotification = vi.fn();
  let buffered = options?.bufferedDeepLink ?? null;
  const deepLinkListeners = new Set<(url: string) => void>();
  if (options?.onDeepLinkRef) {
    options.onDeepLinkRef.emit = (url: string) => {
      if (deepLinkListeners.size === 0) {
        buffered = url;
        return;
      }
      for (const fn of deepLinkListeners) fn(url);
    };
  }

  const bridge: PlatformBridge = {
    platform: 'harmony',
    capabilities: {
      nativeTransport: true,
      qrScanner: true,
      speechRecognition: false,
      haptics: true,
      hardwareSecureStore: true,
      localNotifications: false,
    },
    secureStorage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request,
      openEventStream: vi.fn(async () => ({ close: vi.fn() })),
      openWebSocket: vi.fn(async () => ({ sendText: vi.fn(), sendBinary: vi.fn(), close: vi.fn() })),
    },
    scanner: { scanQR: vi.fn(async () => ({ ok: false as const, reason: 'cancelled' as const })) },
    picker: {
      pickImages: options?.pickImages ?? vi.fn(async () => []),
      pickDocuments: vi.fn(async () => []),
      saveOrShareFile: vi.fn(async () => {}),
    },
    haptics: { impact: vi.fn(), notification: hapticsNotification },
    voice: { start: vi.fn(async () => ({ close: vi.fn() })) },
    clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn(async () => {}) },
    openExternalUrl: vi.fn(async () => {}),
    system: {
      onBackPress: () => () => {},
      onInsetsChange: () => () => {},
      setSystemBars: vi.fn(),
      onNetworkChange: () => () => {},
      onAppLifecycle: () => () => {},
      onDeepLink(fn) {
        deepLinkListeners.add(fn);
        if (buffered) {
          const toDeliver = buffered;
          buffered = null;
          fn(toDeliver);
        }
        return () => deepLinkListeners.delete(fn);
      },
      showLocalNotification: vi.fn(async () => {}),
    },
  };
  return { bridge, request, hapticsNotification };
}

function seedTwoHosts(activeHostId: 'host-a' | 'host-b' = 'host-a') {
  useHostsStore.setState({
    hydrated: true,
    hosts: [
      {
        id: 'host-a',
        name: 'Host A',
        platform: 'win32',
        endpoints: [{ kind: 'lan', host: '192.168.1.10', port: 3011, secure: false }],
        pinnedEndpointKey: null,
        lastConnectedAt: 1,
        createdAt: 1,
      },
      {
        id: 'host-b',
        name: 'Host B',
        platform: 'win32',
        endpoints: [{ kind: 'lan', host: '192.168.1.20', port: 3011, secure: false }],
        pinnedEndpointKey: null,
        lastConnectedAt: 2,
        createdAt: 2,
      },
    ],
    activeHostId,
    tokensByHostId: {
      'host-a': 'aod_token_a',
      'host-b': 'aod_token_b',
    },
    connectionStates: {
      'host-a': {
        status: 'connected',
        activeEndpoint: { kind: 'lan', host: '192.168.1.10', port: 3011, secure: false },
        candidateBaseUrl: 'http://192.168.1.10:3011',
        activeBaseUrl: 'http://192.168.1.10:3011',
        latencyMs: 10,
        apiVersion: 1,
        lastError: null,
        lockoutUntil: null,
        lastCheckedAt: Date.now(),
      },
      'host-b': {
        status: 'connected',
        activeEndpoint: { kind: 'lan', host: '192.168.1.20', port: 3011, secure: false },
        candidateBaseUrl: 'http://192.168.1.20:3011',
        activeBaseUrl: 'http://192.168.1.20:3011',
        latencyMs: 12,
        apiVersion: 1,
        lastError: null,
        lockoutUntil: null,
        lastCheckedAt: Date.now(),
      },
    },
  });
}

describe('P1 UI race conditions, structured input, settings, artifacts, and deep links', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPlatformBridge();
    resetPendingPairingDeepLink();
    useEventsStore.getState().disconnectStream();
    useHostsStore.setState({
      hydrated: false,
      hosts: [],
      activeHostId: null,
      tokensByHostId: {},
      connectionStates: {},
    });
    window.location.hash = '#/';
  });

  afterEach(() => {
    cleanup();
    useEventsStore.getState().disconnectStream();
    resetPlatformBridge();
    resetPendingPairingDeepLink();
    vi.restoreAllMocks();
  });

  it('P1-08 / P1-27: discards stale host approval scans on host switch and reports error when global decision returns 404 unsupported', async () => {
    const hostAGlobal = deferred<BridgeHttpResponse>();
    const { bridge, hapticsNotification } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (url.hostname === '192.168.1.10') {
        if (url.pathname === '/api/v1/approvals') return hostAGlobal.promise;
        if (url.pathname === '/api/v1/sessions') return jsonResp({ sessions: [] });
        if (url.pathname === '/api/v1/notifications') {
          return jsonResp({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
        }
      }
      if (url.hostname === '192.168.1.20') {
        if (url.pathname === '/api/v1/approvals' && req.method === 'GET') {
          return jsonResp({
            pending: [
              {
                id: 'appr-b-1',
                action: 'Host B Approval',
                summary: 'Allow write on Host B',
                createdAt: new Date().toISOString(),
              },
            ],
          });
        }
        if (url.pathname === '/api/v1/approvals/appr-b-1/decision' && req.method === 'POST') {
          return jsonResp({ code: 'ROUTE_NOT_FOUND', error: 'not found' }, 404);
        }
        if (url.pathname === '/api/v1/sessions') return jsonResp({ sessions: [] });
        if (url.pathname === '/api/v1/notifications') {
          return jsonResp({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
        }
      }
      return jsonResp({});
    });
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <ApprovalsCenterPage />
      </MemoryRouter>,
    );

    // Switch to Host B while Host A's global approvals scan is still in flight.
    await act(async () => {
      useHostsStore.setState({ activeHostId: 'host-b' });
    });

    expect(await screen.findByText('Host B Approval')).toBeVisible();

    // Now Host A resolves late with its own approval item -> must be dropped.
    await act(async () => {
      hostAGlobal.resolve(
        jsonResp({
          pending: [
            {
              id: 'appr-a-stale',
              action: 'Stale Host A Approval',
              summary: 'Should never render under Host B',
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      );
    });

    expect(screen.queryByText('Stale Host A Approval')).toBeNull();
    expect(screen.getByText('Host B Approval')).toBeVisible();

    // Clicking Allow on Host B when POST /decision returns 404 ROUTE_NOT_FOUND must show an error, NOT success.
    fireEvent.click(screen.getByRole('button', { name: '允许本次' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/全局审批决策接口不可用/);
    expect(hapticsNotification).toHaveBeenCalledWith('error');
    expect(hapticsNotification).not.toHaveBeenCalledWith('success');
  });

  it('P1-11: renders incomplete-scan state instead of "0 pending" when all approval sources fail', async () => {
    const { bridge } = createBridgeMock(async () => jsonResp({ error: 'Server Error' }, 500));
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <ApprovalsCenterPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('approvals-incomplete-state')).toBeVisible();
    expect(screen.queryByText('当前没有待处理的审批或提问')).toBeNull();
  });

  it('P1-08 / REG-P1-01: queued SSE/poll refresh during an in-flight scan does not deadlock; renders round 1 and runs pending round 2', async () => {
    const round1Approvals = deferred<BridgeHttpResponse>();
    let approvalsCall = 0;
    let pollHandler: (() => void) | null = null;

    const { bridge } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/approvals') {
        approvalsCall += 1;
        if (approvalsCall === 1) return round1Approvals.promise;
        return jsonResp({
          pending: [
            {
              id: 'appr-round-2',
              action: 'Round 2 Refreshed Approval',
              summary: 'Arrived via queued pending refresh',
              createdAt: new Date().toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/api/v1/sessions') return jsonResp({ sessions: [] });
      if (url.pathname === '/api/v1/notifications') {
        return jsonResp({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
      }
      return jsonResp({});
    });
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    const origSubscribePoll = useEventsStore.getState().subscribePollTicks;
    vi.spyOn(useEventsStore.getState(), 'subscribePollTicks').mockImplementation((fn) => {
      pollHandler = fn;
      return origSubscribePoll(fn);
    });

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <ApprovalsCenterPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(approvalsCall).toBe(1));

    // Trigger concurrent refresh while round 1 is still in flight (both poll tick and manual click).
    await act(async () => {
      pollHandler?.();
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新审批列表' }));

    // Resolve round 1: must NOT be discarded or deadlocked; must render round 1 and then automatically fetch round 2.
    await act(async () => {
      round1Approvals.resolve(
        jsonResp({
          pending: [
            {
              id: 'appr-round-1',
              action: 'Round 1 Initial Approval',
              summary: 'Initial scan completed',
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      );
    });

    // Pending refresh runs right after round 1 and surfaces round 2 cleanly, with refresh button re-enabled.
    expect(await screen.findByText('Round 2 Refreshed Approval')).toBeVisible();
    expect(approvalsCall).toBe(2);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '刷新审批列表' })).not.toBeDisabled();
    });
  });

  it('P1-12: notification deletion invalidates an earlier in-flight list read so deleted items never reappear', async () => {
    const staleListRead = deferred<BridgeHttpResponse>();
    let listCall = 0;

    const { bridge } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/notifications' && req.method === 'GET') {
        listCall += 1;
        if (listCall === 1) {
          return jsonResp({
            notifications: [
              { id: 'n-del', title: 'Delete Me', type: 'info', status: 'unread' },
              { id: 'n-keep', title: 'Keep Me', type: 'info', status: 'read' },
            ],
            unreadCount: 1,
          });
        }
        return staleListRead.promise;
      }
      if (url.pathname === '/api/v1/notifications/n-del' && req.method === 'DELETE') {
        return jsonResp({}, 204);
      }
      return jsonResp({});
    });
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    render(
      <MemoryRouter initialEntries={['/notifications']}>
        <NotificationsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Delete Me')).toBeVisible();

    // Start a list refresh that hangs, then delete n-del while that read is in flight.
    const refreshBtn = screen.getByRole('button', { name: '刷新通知' });
    fireEvent.click(refreshBtn);
    expect(refreshBtn).toBeDisabled();
    const deleteCard = screen.getByTestId('notification-card-n-del');
    fireEvent.click(within(deleteCard).getByRole('button', { name: /删除通知/ }));

    await waitFor(() => expect(screen.queryByText('Delete Me')).toBeNull());
    // REG-P2-04: invalidating the in-flight refresh on mutation must reset refreshing instead of leaving the button spinning forever.
    expect(refreshBtn).not.toBeDisabled();

    // Now the earlier stale list read resolves with n-del still present -> must be ignored.
    await act(async () => {
      staleListRead.resolve(
        jsonResp({
          notifications: [
            { id: 'n-del', title: 'Delete Me', type: 'info', status: 'unread' },
            { id: 'n-keep', title: 'Keep Me', type: 'info', status: 'read' },
          ],
          unreadCount: 1,
        }),
      );
    });

    expect(screen.queryByText('Delete Me')).toBeNull();
    expect(screen.getByText('Keep Me')).toBeVisible();
  });

  it('P1-13 / P1-14: isolates session responses and drafts across switches, and stages or blocks images honestly in TUI history mode', async () => {
    const convA = deferred<BridgeHttpResponse>();
    let failStage = true;
    const sentInputs: string[] = [];

    const pickImages = vi.fn(async () => [
      {
        name: 'shot.png',
        mimeType: 'image/png',
        size: 16,
        dataBase64: 'iVBORw0KGgo=',
        previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    ]);

    const { bridge } = createBridgeMock(
      async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/sessions/sess-a') {
          return jsonResp({ session: { id: 'sess-a', projectId: 'p1', displayName: 'Session A', mode: 'chat' } });
        }
        if (url.pathname === '/api/v1/sessions/sess-a/conversation') {
          return convA.promise;
        }
        if (url.pathname === '/api/v1/sessions/sess-b') {
          return jsonResp({ session: { id: 'sess-b', projectId: 'p1', displayName: 'Session B', mode: 'tui' } });
        }
        if (url.pathname === '/api/v1/sessions/sess-b/conversation') {
          return jsonResp({ code: 'ROUTE_NOT_FOUND' }, 404);
        }
        if (url.pathname === '/api/v1/sessions/sess-b/history') {
          return jsonResp({ turns: [], total: 0 });
        }
        if (url.pathname === '/api/v1/sessions/sess-b/attachments') {
          if (failStage) return jsonResp({ error: 'stage unavailable' }, 503);
          return jsonResp({ paths: ['/tmp/staged/shot.png'] });
        }
        if (url.pathname === '/api/v1/sessions/sess-b/send') {
          const parsed = JSON.parse(req.body || '{}') as { message?: string };
          if (parsed.message) sentInputs.push(parsed.message);
          return jsonResp({ ok: true, sessionId: 'sess-b', message: parsed.message ?? '' });
        }
        return jsonResp({});
      },
      { pickImages },
    );
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    const { rerender } = render(
      <MemoryRouter initialEntries={['/sessions/sess-a']}>
        <ChatPage sessionId="sess-a" />
      </MemoryRouter>,
    );

    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'Draft belonging only to A' } });

    // Switch to session B before session A's conversation loads.
    rerender(
      <MemoryRouter initialEntries={['/sessions/sess-b']}>
        <ChatPage sessionId="sess-b" />
      </MemoryRouter>,
    );

    // Session B starts with empty draft and falls back to TUI history mode.
    expect(await screen.findByText(/不是 Chat 控制器模式/)).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('');

    // Session A's conversation resolves late -> must NOT overwrite session B.
    await act(async () => {
      convA.resolve(
        jsonResp({
          messages: [{ id: 'm-a1', sequence: 1, role: 'assistant', text: 'Leaked from A' }],
          activities: [],
          latestSequence: 1,
        }),
      );
    });
    expect(screen.queryByText('Leaked from A')).toBeNull();

    // P1-14: Pick an image in TUI history mode when staging fails -> must NOT send placeholder or clear draft.
    fireEvent.click(screen.getByRole('button', { name: /图片/ }));
    expect(await screen.findByText('shot.png')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText(/TUI 历史模式无法暂存附件/)).toBeVisible();
    expect(sentInputs).toEqual([]);
    expect(screen.getByText('shot.png')).toBeVisible();

    // Now staging succeeds -> sends real staged path via sendSessionInput.
    failStage = false;
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(sentInputs).toEqual(['[附件: /tmp/staged/shot.png]']));

    // Switching back to Session A restores A's isolated draft.
    rerender(
      <MemoryRouter initialEntries={['/sessions/sess-a']}>
        <ChatPage sessionId="sess-a" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('textbox')).toHaveValue('Draft belonging only to A');
  });

  it('REG-P2-04: suppresses stale attachment staging error notices after switching to another session', async () => {
    const delayedStage = deferred<BridgeHttpResponse>();
    const pickImages = vi.fn(async () => [
      {
        name: 'late.png',
        mimeType: 'image/png',
        size: 16,
        dataBase64: 'iVBORw0KGgo=',
        previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    ]);

    const { bridge } = createBridgeMock(
      async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/sessions/sess-tui') {
          return jsonResp({ session: { id: 'sess-tui', projectId: 'p1', displayName: 'TUI Session', mode: 'tui' } });
        }
        if (url.pathname === '/api/v1/sessions/sess-tui/conversation') {
          return jsonResp({ code: 'ROUTE_NOT_FOUND' }, 404);
        }
        if (url.pathname === '/api/v1/sessions/sess-tui/history') {
          return jsonResp({ turns: [], total: 0 });
        }
        if (url.pathname === '/api/v1/sessions/sess-tui/attachments') {
          return delayedStage.promise;
        }
        if (url.pathname === '/api/v1/sessions/sess-other') {
          return jsonResp({ session: { id: 'sess-other', projectId: 'p1', displayName: 'Other Session', mode: 'chat' } });
        }
        if (url.pathname === '/api/v1/sessions/sess-other/conversation') {
          return jsonResp({ messages: [], activities: [], latestSequence: 0 });
        }
        return jsonResp({});
      },
      { pickImages },
    );
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    const { rerender } = render(
      <MemoryRouter initialEntries={['/sessions/sess-tui']}>
        <ChatPage sessionId="sess-tui" />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/不是 Chat 控制器模式/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /图片/ }));
    expect(await screen.findByText('late.png')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    // Switch away to sess-other before staging rejects.
    rerender(
      <MemoryRouter initialEntries={['/sessions/sess-other']}>
        <ChatPage sessionId="sess-other" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByText(/不是 Chat 控制器模式/)).toBeNull());

    await act(async () => {
      delayedStage.resolve(jsonResp({ error: 'stage unavailable' }, 503));
    });

    expect(screen.queryByText(/TUI 历史模式无法暂存附件/)).toBeNull();
  });

  it('P1-15: MessageAttachments prefers authoritative server image data over cached preview', async () => {
    render(
      <MessageAttachments
        api={null}
        idPrefix="m1"
        tone="user"
        content={[{ type: 'image', name: 'pic.png', mimeType: 'image/png', data: 'data:image/png;base64,SERVERIMG' }]}
        cached={[{ name: 'pic.png', mimeType: 'image/png', previewUrl: 'data:image/png;base64,STALECACHE', isImage: true }]}
      />,
    );

    const img = await screen.findByAltText('pic.png');
    expect(img).toHaveAttribute('src', 'data:image/png;base64,SERVERIMG');
  });

  it('P1-17 / P1-26 / REG-P2-02 / REG-P2-03: preserves typed defaults & scalars, hides only first bound custom sibling, keeps orphan & duplicate siblings visible, and blocks unsupported object fields', async () => {
    const submittedPayloads: Array<Record<string, unknown>> = [];
    const { bridge } = createBridgeMock(async (req) => {
      if (req.url.includes('/conversation/inputs/')) {
        submittedPayloads.push(JSON.parse(req.body || '{}') as Record<string, unknown>);
      }
      return jsonResp({ ok: true });
    });
    const api = new AOApiClient({ baseUrl: 'http://192.168.1.10:3011', token: 'aod_token', bridge });

    const mixedAndUnboundActivity: ConversationActivity = {
      id: 'act-1',
      sequence: 10,
      kind: 'user_input',
      status: 'pending',
      requestId: 'req-p1-17',
      summary: 'Config Question',
      detail: {
        requestedSchema: {
          type: 'object',
          required: ['retries', 'confirm', 'ports', 'orphanOther', 'dupOther'],
          properties: {
            retries: {
              title: 'Retries',
              default: 1,
              oneOf: [
                { const: 1, title: 'One (number)' },
                { const: '1', title: 'One (string)' },
                { const: 3, title: 'Three' },
              ],
            },
            // First valid sibling bound to `retries` -> SHOULD be hidden as standalone field.
            boundOther: {
              title: 'Custom retries',
              type: 'string',
              _meta: {
                _askUserQuestionCustomAnswer: {
                  isCustomAnswer: true,
                  questionId: 'retries',
                },
              },
            },
            // Duplicate sibling targeting the same parent `retries` -> MUST stay visible (P1-26 / REG-P2-03).
            dupOther: {
              title: 'Duplicate custom retries',
              type: 'string',
              _meta: {
                _askUserQuestionCustomAnswer: {
                  isCustomAnswer: true,
                  questionId: 'retries',
                },
              },
            },
            confirm: {
              title: 'Confirm flag',
              default: true,
              enum: [true, false],
            },
            ports: {
              title: 'Ports',
              type: 'array',
              items: { type: 'integer' },
            },
            // Unbound isCustomAnswer referencing missing parent -> MUST remain visible (P1-26 / REG-P2-03).
            orphanOther: {
              title: 'Orphan custom reason',
              type: 'string',
              _meta: {
                _askUserQuestionCustomAnswer: {
                  isCustomAnswer: true,
                  questionId: 'nonexistent_parent',
                },
              },
            },
          },
        },
      },
    };

    const { unmount } = render(
      <ApprovalCard api={api} sessionId="sess-1" activity={mixedAndUnboundActivity} />,
    );

    // Distinct numeric `1` and string `"1"` options both exist without collision.
    const numOneBtn = screen.getByTestId('input-option-retries-n:1');
    const strOneBtn = screen.getByTestId('input-option-retries-1');
    const boolTrueBtn = screen.getByTestId('input-option-confirm-b:true');
    expect(numOneBtn).toBeVisible();
    expect(strOneBtn).toBeVisible();
    // REG-P2-02: numeric & boolean defaults map to `n:1` and `b:true` and are selected immediately.
    expect(numOneBtn).toHaveAttribute('aria-pressed', 'true');
    expect(strOneBtn).toHaveAttribute('aria-pressed', 'false');
    expect(boolTrueBtn).toHaveAttribute('aria-pressed', 'true');

    // First valid sibling is bound (hidden standalone); orphan and duplicate siblings stay visible.
    expect(screen.queryByTestId('input-field-boundOther')).toBeNull();
    expect(screen.getByTestId('input-field-orphanOther')).toBeVisible();
    expect(screen.getByTestId('input-field-dupOther')).toBeVisible();

    // Do NOT re-click retries or confirm — submit directly to verify defaultValue preserves typed scalars!
    fireEvent.change(screen.getByLabelText(/Ports/), { target: { value: '8080, 9090' } });
    fireEvent.change(screen.getByLabelText(/Orphan custom reason/), { target: { value: 'manual note' } });
    fireEvent.change(screen.getByLabelText(/Duplicate custom retries/), { target: { value: 'dup note' } });

    fireEvent.click(screen.getByRole('button', { name: '提交回复' }));
    await waitFor(() => expect(submittedPayloads).toHaveLength(1));

    expect(submittedPayloads[0]).toEqual({
      action: 'accept',
      content: {
        retries: 1,
        confirm: true,
        ports: [8080, 9090],
        orphanOther: 'manual note',
        dupOther: 'dup note',
      },
    });
    expect(typeof (submittedPayloads[0].content as Record<string, unknown>).retries).toBe('number');
    expect(typeof (submittedPayloads[0].content as Record<string, unknown>).confirm).toBe('boolean');

    unmount();

    // Unsupported object field must block accept and explain why.
    const unsupportedActivity: ConversationActivity = {
      id: 'act-2',
      sequence: 11,
      kind: 'user_input',
      status: 'pending',
      requestId: 'req-unsupported',
      summary: 'Complex Object Input',
      detail: {
        requestedSchema: {
          type: 'object',
          required: ['nested'],
          properties: {
            nested: { title: 'Nested Config', type: 'object' },
          },
        },
      },
    };
    render(<ApprovalCard api={api} sessionId="sess-1" activity={unsupportedActivity} />);
    fireEvent.click(screen.getByRole('button', { name: '提交回复' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/暂不支持 object 类型字段/);
    expect(submittedPayloads).toHaveLength(1);
  });

  it('P1-18: drops late artifact list and version history responses across session/path switches', async () => {
    const sessionAList = deferred<BridgeHttpResponse>();
    const { bridge } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/sessions/sess-a') {
        return sessionAList.promise;
      }
      if (url.pathname === '/api/v1/sessions/sess-b') {
        return jsonResp({
          session: {
            id: 'sess-b',
            displayName: 'Session B',
            artifactFiles: [{ name: 'b.md', path: 'b.md', kind: 'markdown', size: 10, updatedAt: '2026-12-02T00:00:00Z' }],
          },
        });
      }
      return jsonResp({});
    });
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    const { rerender } = render(
      <MemoryRouter initialEntries={['/sessions/sess-a/artifacts']}>
        <ArtifactsPage sessionId="sess-a" />
      </MemoryRouter>,
    );

    rerender(
      <MemoryRouter initialEntries={['/sessions/sess-b/artifacts']}>
        <ArtifactsPage sessionId="sess-b" />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('artifact-row-b.md')).toBeVisible();

    await act(async () => {
      sessionAList.resolve(
        jsonResp({
          session: {
            id: 'sess-a',
            displayName: 'Session A',
            artifactFiles: [{ name: 'a-stale.md', path: 'a-stale.md', kind: 'markdown', size: 10, updatedAt: '2026-12-02T00:00:00Z' }],
          },
        }),
      );
    });

    expect(screen.queryByTestId('artifact-row-a-stale.md')).toBeNull();
    expect(screen.getByTestId('artifact-row-b.md')).toBeVisible();

    // Now test ArtifactPreviewer version history race when switching a.md -> b.md.
    const versionsA = deferred<BridgeHttpResponse>();
    const { bridge: previewBridge } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/artifact-files/a.md') || url.pathname.endsWith('/artifact-files/b.md')) {
        return { status: 200, statusText: 'OK', headers: { 'content-type': 'text/markdown' }, bodyText: '# doc' };
      }
      if (url.pathname.endsWith('/artifact-versions')) {
        const p = url.searchParams.get('path');
        if (p === 'a.md') return versionsA.promise;
        return jsonResp({
          versions: [{ version: 2, source: 'agent', harness: 'codex', size: 20, createdAt: '2026-12-02T00:00:00Z' }],
        });
      }
      return jsonResp({});
    });
    const previewApi = new AOApiClient({
      baseUrl: 'http://192.168.1.10:3011',
      token: 'aod_token',
      bridge: previewBridge,
    });
    const artA = { name: 'a.md', path: 'a.md', kind: 'file' as const, size: 10, updatedAt: '2026-12-02T00:00:00Z' };
    const artB = { name: 'b.md', path: 'b.md', kind: 'file' as const, size: 20, updatedAt: '2026-12-02T00:00:00Z' };

    const view = render(<ArtifactPreviewer api={previewApi} hostId="host-a" sessionId="sess-1" artifact={artA} />);
    fireEvent.click(screen.getByRole('button', { name: '版本历史' }));

    view.rerender(<ArtifactPreviewer api={previewApi} hostId="host-a" sessionId="sess-1" artifact={artB} />);
    expect(await screen.findByText(/v2 · codex/)).toBeVisible();

    await act(async () => {
      versionsA.resolve(
        jsonResp({
          versions: [{ version: 99, source: 'user', size: 99, createdAt: '2026-12-02T00:00:00Z' }],
        }),
      );
    });

    expect(screen.queryByText(/v99/)).toBeNull();
    expect(screen.getByText(/v2 · codex/)).toBeVisible();
  });

  it('P1-20: preserves Plan toggle when switching Agent in the same save and surfaces partial failure', async () => {
    let failPlanPatch = false;
    const calls: Array<{ method: string; path: string; body: unknown }> = [];

    const { bridge } = createBridgeMock(async (req) => {
      const url = new URL(req.url);
      if (req.method === 'POST' || req.method === 'PATCH') {
        calls.push({ method: req.method, path: url.pathname, body: JSON.parse(req.body || '{}') });
      }
      if (url.pathname === '/api/v1/sessions/sess-1') {
        return jsonResp({ session: { id: 'sess-1', harness: 'claude' } });
      }
      if (url.pathname === '/api/v1/sessions/sess-1/conversation') {
        return jsonResp({ harness: 'claude', settings: { model: 'claude-1', planMode: false } });
      }
      if (url.pathname === '/api/v1/agents') {
        return jsonResp({ authorized: [{ id: 'claude' }, { id: 'codex', label: 'Codex' }] });
      }
      if (url.pathname === '/api/v1/agents/claude/models') {
        return jsonResp({ models: [{ id: 'claude-1', isDefault: true }] });
      }
      if (url.pathname === '/api/v1/agents/codex/models') {
        return jsonResp({ models: [{ id: 'codex-1', isDefault: true }] });
      }
      if (url.pathname === '/api/v1/agents/chat/permission-modes') {
        return jsonResp({ agents: [] });
      }
      if (url.pathname === '/api/v1/agents/accounts') {
        return jsonResp({ accounts: [] });
      }
      if (url.pathname === '/api/v1/agents/accounts/sessions/sess-1') {
        return jsonResp({});
      }
      if (url.pathname === '/api/v1/sessions/sess-1/provider-switch') {
        return jsonResp({ status: 'switched' });
      }
      if (url.pathname === '/api/v1/sessions/sess-1/conversation/settings') {
        if (failPlanPatch) return jsonResp({ error: 'plan unsupported' }, 500);
        return jsonResp(JSON.parse(req.body || '{}'));
      }
      return jsonResp({});
    });
    setPlatformBridge(bridge);
    seedTwoHosts('host-a');

    render(
      <MemoryRouter initialEntries={['/sessions/sess-1/settings']}>
        <Routes>
          <Route path="/sessions/:sessionId/settings" element={<SessionSettingsPanel sessionId="sess-1" />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Codex/ }));
    await screen.findByRole('button', { name: /codex-1/ });
    const planCheckbox = screen.getByRole('checkbox', { name: /Plan/i });
    fireEvent.click(planCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /应用并切换 Agent/ }));

    expect(await screen.findByRole('status')).toHaveTextContent(/Plan 模式/);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/v1/sessions/sess-1/provider-switch',
        body: { targetHarness: 'codex', model: 'codex-1', effort: 'medium', permissionMode: 'default', fastMode: false },
      },
      {
        method: 'PATCH',
        path: '/api/v1/sessions/sess-1/conversation/settings',
        body: { planMode: true },
      },
    ]);

    // Switch back to claude while toggling Plan off, with PATCH failing -> partial failure surfaced.
    failPlanPatch = true;
    fireEvent.click(screen.getByRole('button', { name: /claude/i }));
    await screen.findByRole('button', { name: /claude-1/ });
    fireEvent.click(planCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /应用并切换 Agent/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Plan 模式同步失败/);
  });

  it('P1-23: cold-start pairing deep link navigates to /pair, auto-fills v2 offer, runs /identity preflight once, and requires confirmation', async () => {
    const offerPayload = {
      v: 2,
      hostId: 'host-dl-1',
      name: 'DeepLink Mac',
      platform: 'darwin',
      endpoints: [{ kind: 'lan', host: '192.168.1.88', port: 3011, secure: false }],
      token: 'aop_one_time_secret',
    };
    const deepLinkUrl = `aomobile://pair#${toBase64Url(JSON.stringify(offerPayload))}`;

    const requestedPaths: string[] = [];
    const { bridge } = createBridgeMock(
      async (req) => {
        const url = new URL(req.url);
        requestedPaths.push(`${req.method} ${url.pathname}`);
        if (url.pathname === '/api/v1/identity') {
          return jsonResp({ hostId: 'host-dl-1', apiVersion: 1, platform: 'darwin' });
        }
        return jsonResp({});
      },
      { bufferedDeepLink: deepLinkUrl },
    );
    setPlatformBridge(bridge);

    render(<App />);

    // Deep link should open PairHostPage in code mode with the offer auto-filled.
    const textarea = await screen.findByLabelText(/粘贴 v2 配对码或链接/);
    expect(textarea).toHaveValue(deepLinkUrl);
    expect(screen.getByText('DeepLink Mac')).toBeVisible();

    // Preflight /identity ran automatically, and POST /devices was NOT auto-submitted.
    expect(await screen.findByTestId('pairing-code-preflight')).toHaveTextContent(/预检通过 · apiVersion: 1/);
    expect(requestedPaths).toContain('GET /api/v1/identity');
    expect(requestedPaths.some((p) => p.includes('/remote-host/devices'))).toBe(false);
  });
});
