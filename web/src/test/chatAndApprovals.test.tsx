import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setPlatformBridge,
  resetPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type PickedFile,
  type PlatformBridge,
} from '../bridge';
import { ApprovalsPlaceholderPage } from '../features/approvals/ApprovalsPlaceholderPage';
import { ChatPlaceholderPage } from '../features/chat/ChatPlaceholderPage';
import { buildTimelineGroups, buildTimelineItems } from '../features/chat/chatHelpers';
import { useHostsStore } from '../stores';

interface MockBridgeContext {
  bridge: PlatformBridge;
  requests: BridgeHttpRequest[];
  clipboardWriteSpy: ReturnType<typeof vi.fn>;
  hapticsImpactSpy: ReturnType<typeof vi.fn>;
  hapticsNotificationSpy: ReturnType<typeof vi.fn>;
  pickImagesSpy: ReturnType<typeof vi.fn>;
  pickDocumentsSpy: ReturnType<typeof vi.fn>;
}

function createTestBridge(
  handler: (req: BridgeHttpRequest) => Promise<BridgeHttpResponse> | BridgeHttpResponse,
  options?: { pickedImages?: PickedFile[]; pickedDocs?: PickedFile[] },
): MockBridgeContext {
  const requests: BridgeHttpRequest[] = [];
  const clipboardWriteSpy = vi.fn(async () => {});
  const hapticsImpactSpy = vi.fn();
  const hapticsNotificationSpy = vi.fn();
  const pickImagesSpy = vi.fn(async () => options?.pickedImages ?? []);
  const pickDocumentsSpy = vi.fn(async () => options?.pickedDocs ?? []);

  const bridge: PlatformBridge = {
    platform: 'web',
    capabilities: {
      nativeTransport: false,
      qrScanner: false,
      speechRecognition: false,
      haptics: true,
      hardwareSecureStore: false,
      localNotifications: false,
    },
    secureStorage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request: vi.fn(async (req) => {
        requests.push(req);
        return handler(req);
      }),
      openEventStream: vi.fn(async () => ({ close() {} })),
      openWebSocket: vi.fn(async () => ({ close() {}, sendText() {} })),
    },
    scanner: {
      scanQR: vi.fn(async () => ({ ok: false as const, reason: 'unsupported' as const })),
    },
    picker: {
      pickImages: pickImagesSpy,
      pickDocuments: pickDocumentsSpy,
      saveOrShareFile: vi.fn(async () => {}),
    },
    haptics: {
      impact: hapticsImpactSpy,
      notification: hapticsNotificationSpy,
    },
    voice: {
      start: vi.fn(async () => ({ close() {} })),
    },
    clipboard: {
      readText: vi.fn(async () => ''),
      writeText: clipboardWriteSpy,
    },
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

  return {
    bridge,
    requests,
    clipboardWriteSpy,
    hapticsImpactSpy,
    hapticsNotificationSpy,
    pickImagesSpy,
    pickDocumentsSpy,
  };
}

function seedConnectedHost() {
  useHostsStore.setState({
    hosts: [
      {
        id: 'h_demo_01',
        name: 'Office-LAN',
        platform: 'windows',
        endpoints: [{ kind: 'lan', host: '192.168.1.100', port: 3011, secure: false }],
        lastConnectedAt: Date.now(),
        createdAt: Date.now(),
      },
    ],
    activeHostId: 'h_demo_01',
    tokensByHostId: { h_demo_01: 'aod_test_token_12345' },
    connectionStates: {
      h_demo_01: {
        status: 'connected',
        activeEndpoint: { kind: 'lan', host: '192.168.1.100', port: 3011, secure: false },
        activeBaseUrl: 'http://192.168.1.100:3011',
        candidateBaseUrl: 'http://192.168.1.100:3011',
        latencyMs: 12,
        apiVersion: 1,
        lastCheckedAt: Date.now(),
        lastError: null,
        lockoutUntil: null,
      },
    },
    hydrated: true,
  });
}

function jsonResponse(body: unknown, status = 200): BridgeHttpResponse {
  return {
    status,
    statusText: status === 200 ? 'OK' : status === 202 ? 'Accepted' : 'Error',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(body),
  };
}

describe('Chat timeline, Markdown/code copy, attachments, and Approvals center', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useHostsStore.getState().resetStoreForTesting();
    seedConnectedHost();
  });

  afterEach(() => {
    cleanup();
    resetPlatformBridge();
    vi.restoreAllMocks();
  });

  it('renders Markdown, tables, neutralizes XSS, copies fenced code via PlatformBridge, expands activities, and paginates earlier messages', async () => {
    const mdMessage = [
      '# 发布检查报告',
      '',
      '> 仅访问局域网移动监听端口',
      '',
      '- **检查项**：`apiVersion === 1`',
      '- [x] 鉴权通过',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| Chat | Ready |',
      '',
      '安全测试：<script>alert("xss")</script> [危险链接](javascript:alert(1))',
      '',
      '```ts',
      'const greeting = "hello ao";',
      'console.log(greeting);',
      '```',
    ].join('\n');

    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-1/conversation?beforeSequence=10')) {
        return jsonResponse({
          conversationId: 'conv-1',
          sessionId: 'sess-1',
          controller: 'ready',
          latestSequence: 20,
          oldestSequence: 5,
          hasMoreBefore: false,
          turns: [],
          messages: [
            {
              id: 'm-old',
              sequence: 5,
              role: 'user',
              text: '这是更早的历史消息',
              createdAt: '2026-11-30T10:00:00Z',
            },
          ],
          activities: [],
        });
      }

      if (req.url.includes('/api/v1/sessions/sess-1/conversation')) {
        return jsonResponse({
          conversationId: 'conv-1',
          sessionId: 'sess-1',
          title: 'M1-2B 对话验证',
          controller: 'ready',
          latestSequence: 20,
          oldestSequence: 10,
          hasMoreBefore: true,
          turns: [],
          messages: [
            {
              id: 'm-1',
              sequence: 10,
              role: 'user',
              text: '请输出发布检查报告',
              createdAt: '2026-11-30T10:05:00Z',
            },
            {
              id: 'm-2',
              sequence: 12,
              role: 'assistant',
              text: mdMessage,
              createdAt: '2026-11-30T10:05:30Z',
            },
          ],
          activities: [
            {
              id: 'act-cmd-1',
              sequence: 11,
              activityKind: 'command',
              status: 'completed',
              summary: '运行 npm test',
              detail: { command: 'npm test', output: '36 passed' },
              createdAt: '2026-11-30T10:05:10Z',
            },
          ],
        });
      }

      if (req.url.endsWith('/api/v1/sessions/sess-1')) {
        return jsonResponse({
          session: {
            id: 'sess-1',
            projectId: 'ao-harmony',
            displayName: 'M1-2B 对话验证',
            mode: 'chat',
            status: 'idle',
          },
        });
      }

      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    const { container } = render(
      <MemoryRouter initialEntries={['/sessions/sess-1']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    // Wait for Markdown content to render
    await waitFor(() => {
      expect(screen.getByText('发布检查报告')).toBeInTheDocument();
    });

    expect(screen.getByText('仅访问局域网移动监听端口')).toBeInTheDocument();
    expect(screen.getByText('Ready')).toBeInTheDocument();

    // XSS safety: no <script> tag and no javascript: href
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(screen.getByText('危险链接')).toBeInTheDocument();

    // Copy fenced code block via PlatformBridge.clipboard
    const copyBtn = screen.getByRole('button', { name: /复制 ts 代码/i });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(ctx.clipboardWriteSpy).toHaveBeenCalledWith(
        'const greeting = "hello ao";\nconsole.log(greeting);',
      );
    });
    expect(ctx.hapticsImpactSpy).toHaveBeenCalledWith('light');

    // Expand collapsible activity
    const activityBtn = screen.getByRole('button', { name: /运行 npm test/i });
    expect(activityBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(activityBtn);
    expect(activityBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/36 passed/)).toBeInTheDocument();

    // Paginate earlier messages via beforeSequence
    const loadEarlierBtn = screen.getByRole('button', { name: /加载更早消息/i });
    fireEvent.click(loadEarlierBtn);
    await waitFor(() => {
      expect(screen.getByText('这是更早的历史消息')).toBeInTheDocument();
    });
    expect(
      ctx.requests.some((r) =>
        r.url.includes('/api/v1/sessions/sess-1/conversation?beforeSequence=10'),
      ),
    ).toBe(true);
  });

  it('sends messages with 202 queued feedback, supports image attachments, and interrupts a busy turn', async () => {
    const ctx = createTestBridge(
      (req) => {
        if (req.method === 'POST' && req.url.endsWith('/api/v1/sessions/sess-busy/conversation/messages')) {
          return jsonResponse(
            {
              duplicate: false,
              turnId: 'turn-2',
              state: 'queued',
            },
            202,
          );
        }
        if (req.method === 'POST' && req.url.endsWith('/api/v1/sessions/sess-busy/conversation/interrupt')) {
          return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
        }
        if (req.url.includes('/api/v1/sessions/sess-busy/conversation')) {
          return jsonResponse({
            conversationId: 'conv-busy',
            sessionId: 'sess-busy',
            title: '运行中的会话',
            controller: 'busy',
            latestSequence: 2,
            hasMoreBefore: false,
            turns: [{ id: 'turn-1', state: 'running' }],
            messages: [
              { id: 'm-1', sequence: 1, role: 'user', text: '正在跑构建' },
              { id: 'm-2', sequence: 2, role: 'assistant', text: '构建中...', streaming: true },
            ],
            activities: [],
          });
        }
        if (req.url.endsWith('/api/v1/sessions/sess-busy')) {
          return jsonResponse({
            session: {
              id: 'sess-busy',
              projectId: 'ao-harmony',
              displayName: '运行中的会话',
              mode: 'chat',
              status: 'working',
            },
          });
        }
        return jsonResponse({}, 404);
      },
      {
        pickedImages: [
          {
            name: 'screenshot.png',
            mimeType: 'image/png',
            size: 2048,
            dataBase64: 'iVBORw0KGgo=',
          },
        ],
      },
    );
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-busy']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('正在生成回复...')).toBeInTheDocument();
    });

    // Pick image attachment via PlatformBridge
    fireEvent.click(screen.getByRole('button', { name: '选择图片' }));
    await waitFor(() => {
      expect(screen.getByText('screenshot.png')).toBeInTheDocument();
    });

    // Type and send message
    const textarea = screen.getByLabelText('对话消息输入框');
    fireEvent.change(textarea, { target: { value: '顺便看下这个截图' } });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    await waitFor(() => {
      expect(screen.getByText(/消息已加入队列等待执行/)).toBeInTheDocument();
    });

    const postMsgReq = ctx.requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/conversation/messages'),
    );
    expect(postMsgReq).toBeDefined();
    const sentBody = JSON.parse(postMsgReq!.body || '{}');
    expect(sentBody.text).toBe('顺便看下这个截图');
    expect(sentBody.attachments).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);

    const optimisticBubble = document.querySelector(
      '[data-testid^="optimistic-message-"]',
    ) as HTMLElement | null;
    expect(optimisticBubble).not.toBeNull();
    expect(
      await within(optimisticBubble!).findByRole('button', {
        name: '查看图片 screenshot.png',
      }),
    ).toBeInTheDocument();

    // Interrupt running turn
    fireEvent.click(screen.getByRole('button', { name: /中断当前轮次/i }));
    await waitFor(() => {
      expect(
        ctx.requests.some(
          (r) => r.method === 'POST' && r.url.endsWith('/conversation/interrupt'),
        ),
      ).toBe(true);
    });
    const interruptReq = ctx.requests.find((r) => r.url.endsWith('/conversation/interrupt'));
    expect(JSON.parse(interruptReq!.body || '{}')).toEqual({ turnId: 'turn-1' });
    expect(ctx.hapticsImpactSpy).toHaveBeenCalledWith('heavy');
  });

  it('renders content image thumbnails in user bubbles, opens a lightbox, falls back to a badge, and fetches authenticated URIs', async () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:chat-image'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      const ctx = createTestBridge((req) => {
        if (req.url.endsWith('/api/v1/sessions/sess-image/content/remote')) {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'image/png' },
            bodyText: '',
            bodyBase64: 'iVBORw0KGgo=',
          };
        }
        if (req.url.includes('/api/v1/sessions/sess-image/conversation')) {
          return jsonResponse({
            conversationId: 'conv-image',
            sessionId: 'sess-image',
            title: '图片消息测试',
            controller: 'ready',
            latestSequence: 3,
            hasMoreBefore: false,
            turns: [],
            messages: [
              {
                id: 'm-img-data',
                sequence: 1,
                role: 'user',
                text: '看这个截图',
                content: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'shot.png',
                    data: 'iVBORw0KGgo=',
                  },
                ],
              },
              {
                id: 'm-img-meta',
                sequence: 2,
                role: 'user',
                text: '只有元数据',
                content: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'meta-only.png',
                  },
                ],
              },
              {
                id: 'm-img-remote',
                sequence: 3,
                role: 'user',
                text: '远程图片',
                content: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'remote.png',
                    uri: '/api/v1/sessions/sess-image/content/remote',
                  },
                ],
              },
              {
                id: 'm-img-cross-origin',
                sequence: 4,
                role: 'user',
                text: '跨源与非法图片',
                content: [
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'evil-cross.png',
                    uri: 'https://evil.example/steal.png',
                  },
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'evil-proto-rel.png',
                    uri: '//evil.example/proto-rel.png',
                  },
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    name: 'evil-3001.png',
                    uri: 'http://192.168.1.100:3001/api/v1/identity',
                  },
                ],
              },
            ],
            activities: [],
          });
        }
        if (req.url.endsWith('/api/v1/sessions/sess-image')) {
          return jsonResponse({
            session: {
              id: 'sess-image',
              projectId: 'ao-harmony',
              displayName: '图片消息测试',
              mode: 'chat',
              status: 'idle',
            },
          });
        }
        return jsonResponse({}, 404);
      });
      setPlatformBridge(ctx.bridge);

      render(
        <MemoryRouter initialEntries={['/sessions/sess-image']}>
          <Routes>
            <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
          </Routes>
        </MemoryRouter>,
      );

      const dataBubble = await screen.findByTestId('user-message-m-img-data');
      const dataImage = await within(dataBubble).findByRole('button', {
        name: '查看图片 shot.png',
      });
      fireEvent.click(dataImage);
      const lightbox = screen.getByTestId('image-lightbox');
      expect(within(lightbox).getByRole('img', { name: 'shot.png' })).toBeInTheDocument();
      fireEvent.click(within(lightbox).getByRole('button', { name: '关闭图片预览' }));
      expect(screen.queryByTestId('image-lightbox')).toBeNull();

      const metaBubble = screen.getByTestId('user-message-m-img-meta');
      await within(metaBubble).findByTestId('image-badge-m-img-meta-0');
      expect(within(metaBubble).getByText('meta-only.png')).toBeInTheDocument();
      expect(within(metaBubble).getByText('image/png')).toBeInTheDocument();

      const remoteBubble = screen.getByTestId('user-message-m-img-remote');
      expect(
        await within(remoteBubble).findByRole('button', { name: '查看图片 remote.png' }),
      ).toBeInTheDocument();
      const imageRequest = ctx.requests.find((r) =>
        r.url.endsWith('/api/v1/sessions/sess-image/content/remote'),
      );
      expect(imageRequest?.headers?.Authorization).toBe('Bearer aod_test_token_12345');

      // P2-05: cross-origin, protocol-relative, and :3001 image URIs must
      // downgrade to static badges and never dispatch an authenticated request.
      const crossOriginBubble = screen.getByTestId('user-message-m-img-cross-origin');
      await within(crossOriginBubble).findByTestId('image-badge-m-img-cross-origin-0');
      expect(
        within(crossOriginBubble).getByTestId('image-badge-m-img-cross-origin-1'),
      ).toBeInTheDocument();
      expect(
        within(crossOriginBubble).getByTestId('image-badge-m-img-cross-origin-2'),
      ).toBeInTheDocument();
      const leakedRequests = ctx.requests.filter(
        (r) => r.url.includes('evil.example') || r.url.includes(':3001'),
      );
      expect(leakedRequests).toEqual([]);
      for (const req of ctx.requests) {
        if (req.headers?.Authorization) {
          expect(new URL(req.url).origin).toBe('http://192.168.1.100:3011');
        }
      }
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  it('hides automation report messages by default, shows them on demand as gray reports, and keeps child-session dispatches visible', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-reports/conversation')) {
        return jsonResponse({
          conversationId: 'conv-reports',
          sessionId: 'sess-reports',
          title: '汇报过滤测试',
          controller: 'ready',
          latestSequence: 4,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [
            {
              id: 'm-normal',
              sequence: 1,
              role: 'user',
              text: '这是我真正发的消息',
              authoredByUser: true,
            },
            {
              id: 'm-auto',
              sequence: 2,
              role: 'user',
              text: 'Reports since your previous turn:\n- child agent completed the task',
              origin: 'automation',
              authoredByUser: false,
            },
            {
              id: 'm-cross',
              sequence: 3,
              role: 'user',
              text: '[from ao-child-1] 子会话任务完成',
              senderSessionId: 'ao-child-1',
              senderDisplayName: 'Child Agent',
              authoredByUser: false,
            },
            {
              id: 'm-reply',
              sequence: 4,
              role: 'assistant',
              text: '收到子会话汇报',
            },
          ],
          activities: [],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-reports')) {
        return jsonResponse({
          session: {
            id: 'sess-reports',
            projectId: 'ao-harmony',
            displayName: '汇报过滤测试',
            mode: 'chat',
            status: 'idle',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-reports']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('这是我真正发的消息')).toBeInTheDocument();
    expect(screen.getByTestId('user-message-m-normal')).toBeInTheDocument();
    expect(screen.queryByText(/Reports since your previous turn/)).toBeNull();
    expect(screen.queryByTestId('report-message-m-auto')).toBeNull();

    const crossReport = screen.getByTestId('report-message-m-cross');
    expect(crossReport).toHaveAttribute('data-variant', 'cross_session');
    expect(within(crossReport).getByText(/来自子会话/)).toBeInTheDocument();
    expect(within(crossReport).getByText(/Child Agent/)).toBeInTheDocument();
    expect(screen.queryByTestId('user-message-m-cross')).toBeNull();

    const toggle = screen.getByTestId('automation-report-toggle');
    expect(toggle).toHaveTextContent('隐藏了 1 条系统回报');
    fireEvent.click(toggle);

    const automationReport = await screen.findByTestId('report-message-m-auto');
    expect(automationReport).toHaveAttribute('data-variant', 'automation');
    expect(within(automationReport).getByText(/Reports since your previous turn/)).toBeInTheDocument();
    expect(screen.queryByTestId('user-message-m-auto')).toBeNull();
    expect(screen.getByTestId('automation-report-toggle')).toHaveTextContent(
      '已显示 1 条系统回报',
    );

    fireEvent.click(screen.getByTestId('automation-report-toggle'));
    await waitFor(() => {
      expect(screen.queryByTestId('report-message-m-auto')).toBeNull();
    });
  });

  /**
   * Simulates real browser scroll container geometry: `scrollTop` is clamped to
   * `[0, Math.max(0, scrollHeight - clientHeight)]` so tests cannot pass at an
   * unreachable scroll position such as `scrollTop === scrollHeight`.
   */
  function installBrowserScrollGeometry(
    el: HTMLElement,
    initial: { scrollHeight: number; clientHeight: number },
  ) {
    let scrollHeight = initial.scrollHeight;
    let clientHeight = initial.clientHeight;
    let currentScrollTop = 0;

    const clamp = (value: number) =>
      Math.max(0, Math.min(Number.isFinite(value) ? value : 0, Math.max(0, scrollHeight - clientHeight)));

    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(el, 'clientHeight', {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = clamp(value);
      },
    });
    el.scrollTo = ((arg?: ScrollToOptions | number, y?: number) => {
      const top = typeof arg === 'number' ? y ?? 0 : arg?.top ?? 0;
      currentScrollTop = clamp(top);
    }) as typeof el.scrollTo;

    return {
      setScrollHeight(nextHeight: number) {
        scrollHeight = nextHeight;
        currentScrollTop = clamp(currentScrollTop);
      },
      setClientHeight(nextHeight: number) {
        clientHeight = nextHeight;
        currentScrollTop = clamp(currentScrollTop);
      },
      getMaxScrollTop() {
        return Math.max(0, scrollHeight - clientHeight);
      },
    };
  }

  it('P2-01: scrolls to the reachable bottom and tracks late scrollHeight growth on initial load', async () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: `m-scroll-${index + 1}`,
      sequence: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `消息 ${index + 1}`,
      authoredByUser: true,
    }));
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-scroll/conversation')) {
        return jsonResponse({
          conversationId: 'conv-scroll',
          sessionId: 'sess-scroll',
          title: '滚动测试',
          controller: 'ready',
          latestSequence: 30,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages,
          activities: [],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-scroll')) {
        return jsonResponse({
          session: {
            id: 'sess-scroll',
            projectId: 'ao-harmony',
            displayName: '滚动测试',
            mode: 'chat',
            status: 'idle',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-scroll']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const timeline = screen.getByTestId('chat-timeline');
    const geom = installBrowserScrollGeometry(timeline, {
      scrollHeight: 2400,
      clientHeight: 600,
    });

    expect(await screen.findByText('消息 30')).toBeInTheDocument();

    // First paint reaches the real browser bottom (2400 - 600 = 1800, never 2400).
    await waitFor(() => {
      const expectedBottom = timeline.scrollHeight - timeline.clientHeight;
      expect(timeline.scrollTop).toBeGreaterThanOrEqual(expectedBottom - 2);
      expect(timeline.scrollTop).toBeLessThanOrEqual(expectedBottom);
    });
    expect(timeline.scrollTop).toBe(1800);

    // Late Markdown/image expansion grows scrollHeight before the 180ms pass.
    geom.setScrollHeight(3200);
    await waitFor(
      () => {
        const expectedBottom = timeline.scrollHeight - timeline.clientHeight;
        expect(timeline.scrollTop).toBeGreaterThanOrEqual(expectedBottom - 2);
        expect(timeline.scrollTop).toBeLessThanOrEqual(expectedBottom);
      },
      { timeout: 1000 },
    );
    expect(timeline.scrollTop).toBe(2600);
  });

  it('P2-01: respects user scroll intent and cancels the late initial-scroll correction', async () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({
      id: `m-intent-${index + 1}`,
      sequence: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `意图消息 ${index + 1}`,
      authoredByUser: true,
    }));
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-scroll-intent/conversation')) {
        return jsonResponse({
          conversationId: 'conv-scroll-intent',
          sessionId: 'sess-scroll-intent',
          title: '用户滚动意图测试',
          controller: 'ready',
          latestSequence: 20,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages,
          activities: [],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-scroll-intent')) {
        return jsonResponse({
          session: {
            id: 'sess-scroll-intent',
            projectId: 'ao-harmony',
            displayName: '用户滚动意图测试',
            mode: 'chat',
            status: 'idle',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-scroll-intent']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const timeline = screen.getByTestId('chat-timeline');
    const geom = installBrowserScrollGeometry(timeline, {
      scrollHeight: 2400,
      clientHeight: 600,
    });

    expect(await screen.findByText('意图消息 20')).toBeInTheDocument();
    await waitFor(() => {
      expect(timeline.scrollTop).toBe(1800);
    });

    // User scrolls up to read history before the 180ms late correction fires.
    fireEvent.wheel(timeline, { deltaY: -400 });
    timeline.scrollTop = 420;
    geom.setScrollHeight(3200);

    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(timeline.scrollTop).toBe(420);
  });

  it('collapses consecutive tool activities by default and toggles them open/closed', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-tools/conversation')) {
        return jsonResponse({
          conversationId: 'conv-tools',
          sessionId: 'sess-tools',
          title: '工具折叠测试',
          controller: 'ready',
          latestSequence: 3,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-cmd-1',
              sequence: 1,
              activityKind: 'command',
              status: 'completed',
              summary: '运行 npm test',
              detail: { command: 'npm test', output: '36 passed' },
            },
            {
              id: 'act-tool-1',
              sequence: 2,
              activityKind: 'mcp_tool',
              status: 'completed',
              summary: '读取文件',
              detail: { tool: 'read_file', output: 'ok' },
            },
            {
              id: 'act-reason-1',
              sequence: 3,
              activityKind: 'reasoning',
              status: 'completed',
              summary: '分析结果',
              detail: { text: 'done' },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-tools')) {
        return jsonResponse({
          session: {
            id: 'sess-tools',
            projectId: 'ao-harmony',
            displayName: '工具折叠测试',
            mode: 'chat',
            status: 'idle',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-tools']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const toggle = await screen.findByTestId('activity-group-toggle-act-cmd-1');
    expect(within(toggle).getByText(/已执行 3 项工具调用/)).toBeInTheDocument();
    expect(within(toggle).getByText(/命令×1、工具×1、思考×1/)).toBeInTheDocument();
    expect(screen.queryByText('运行 npm test')).toBeNull();

    fireEvent.click(toggle);
    expect(await screen.findByText('运行 npm test')).toBeInTheDocument();
    expect(screen.getByText('读取文件')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('activity-group-toggle-act-cmd-1'));
    await waitFor(() => {
      expect(screen.queryByText('运行 npm test')).toBeNull();
    });
  });

  it('P2-02: keeps an expanded activity group open when new trailing activities stream in', async () => {
    const baseActivities = [
      {
        id: 'act-stream-1',
        sequence: 1,
        activityKind: 'command',
        status: 'completed',
        summary: '检查工作树状态',
        detail: { command: 'git status' },
      },
      {
        id: 'act-stream-2',
        sequence: 2,
        activityKind: 'mcp_tool',
        status: 'running',
        summary: '读取配置文件',
        detail: { tool: 'read_file' },
      },
    ];
    const appendedActivity = {
      id: 'act-stream-3',
      sequence: 3,
      activityKind: 'reasoning',
      status: 'completed',
      summary: '新增尾部工具调用',
      detail: { text: 'streamed tail activity' },
    };

    // Pure helper contract: group key depends only on the leading activity ID.
    const groupsBefore = buildTimelineGroups(
      buildTimelineItems({
        conversationId: 'conv-stream',
        sessionId: 'sess-stream',
        latestSequence: 2,
        hasMoreBefore: false,
        turns: [],
        messages: [],
        activities: baseActivities,
      }),
    );
    const groupsAfter = buildTimelineGroups(
      buildTimelineItems({
        conversationId: 'conv-stream',
        sessionId: 'sess-stream',
        latestSequence: 3,
        hasMoreBefore: false,
        turns: [],
        messages: [],
        activities: [...baseActivities, appendedActivity],
      }),
    );
    expect(groupsBefore).toHaveLength(1);
    expect(groupsAfter).toHaveLength(1);
    expect(groupsBefore[0].kind).toBe('activity_group');
    expect(groupsAfter[0].kind).toBe('activity_group');
    expect(groupsBefore[0].key).toBe('group:act-stream-1');
    expect(groupsAfter[0].key).toBe(groupsBefore[0].key);

    let fetchCount = 0;
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-stream/conversation')) {
        fetchCount += 1;
        const activities =
          fetchCount === 1
            ? baseActivities
            : [
                baseActivities[0],
                { ...baseActivities[1], status: 'completed' },
                appendedActivity,
              ];
        return jsonResponse({
          conversationId: 'conv-stream',
          sessionId: 'sess-stream',
          title: '流式活动组展开保持测试',
          controller: 'ready',
          latestSequence: activities.length,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities,
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-stream')) {
        return jsonResponse({
          session: {
            id: 'sess-stream',
            projectId: 'ao-harmony',
            displayName: '流式活动组展开保持测试',
            mode: 'chat',
            status: 'running',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-stream']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const toggle = await screen.findByTestId('activity-group-toggle-act-stream-1');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);

    expect(await screen.findByText('检查工作树状态')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    // Trigger a live refresh that appends a new trailing activity to the same group.
    fireEvent.click(screen.getByRole('button', { name: '刷新对话' }));

    expect(await screen.findByText('新增尾部工具调用')).toBeInTheDocument();
    expect(screen.getByText('检查工作树状态')).toBeInTheDocument();
    expect(screen.getByTestId('activity-group-toggle-act-stream-1')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('keeps pending ApprovalCard out of the fold and splits activity groups around it', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-split/conversation')) {
        return jsonResponse({
          conversationId: 'conv-split',
          sessionId: 'sess-split',
          title: '分段测试',
          controller: 'ready',
          latestSequence: 5,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-a1',
              sequence: 1,
              activityKind: 'command',
              status: 'completed',
              summary: '命令 A1',
              detail: { command: 'a1' },
            },
            {
              id: 'act-a2',
              sequence: 2,
              activityKind: 'command',
              status: 'completed',
              summary: '命令 A2',
              detail: { command: 'a2' },
            },
            {
              id: 'act-apr-split',
              sequence: 3,
              activityKind: 'approval',
              requestId: 'req-split',
              status: 'pending',
              summary: '申请执行命令',
              detail: {
                toolName: 'run_shell',
                command: 'npm run build',
                decisions: [
                  { id: 'approve_once', label: '批准本次' },
                  { id: 'deny', label: '拒绝' },
                ],
              },
            },
            {
              id: 'act-b1',
              sequence: 4,
              activityKind: 'command',
              status: 'completed',
              summary: '命令 B1',
              detail: { command: 'b1' },
            },
            {
              id: 'act-b2',
              sequence: 5,
              activityKind: 'command',
              status: 'completed',
              summary: '命令 B2',
              detail: { command: 'b2' },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-split')) {
        return jsonResponse({
          session: {
            id: 'sess-split',
            projectId: 'ao-harmony',
            displayName: '分段测试',
            mode: 'chat',
            status: 'idle',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-split']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByTestId('approval-card-req-split');
    expect(screen.getByTestId('activity-group-toggle-act-a1')).toBeInTheDocument();
    expect(screen.getByTestId('activity-group-toggle-act-b1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('activity-group-toggle-act-a1'));
    const groupA = screen.getByTestId('activity-group-act-a1');
    expect(within(groupA).getByText('命令 A1')).toBeInTheDocument();
    expect(within(groupA).getByText('命令 A2')).toBeInTheDocument();
    expect(within(groupA).queryByText('命令 B1')).toBeNull();
  });

  it('shows failed and running summaries while keeping narrow-screen action buttons on one line', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/sess-status/conversation')) {
        return jsonResponse({
          conversationId: 'conv-status',
          sessionId: 'sess-status',
          title: '状态折叠测试',
          controller: 'busy',
          latestSequence: 5,
          oldestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [
            {
              id: 'm-status',
              sequence: 3,
              role: 'assistant',
              text: '继续',
              createdAt: '2026-11-30T10:00:00Z',
            },
          ],
          activities: [
            {
              id: 'act-fail-1',
              sequence: 1,
              activityKind: 'command',
              status: 'completed',
              summary: '检查环境',
              detail: { command: 'check' },
            },
            {
              id: 'act-fail-2',
              sequence: 2,
              activityKind: 'command',
              status: 'failed',
              summary: '构建失败',
              detail: { command: 'build', error: 'exit 1' },
            },
            {
              id: 'act-run-1',
              sequence: 4,
              activityKind: 'command',
              status: 'completed',
              summary: '读取配置',
              detail: { command: 'cat config' },
            },
            {
              id: 'act-run-2',
              sequence: 5,
              activityKind: 'mcp_tool',
              status: 'running',
              summary: '正在读取文件',
              detail: { tool: 'read_file' },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-status')) {
        return jsonResponse({
          session: {
            id: 'sess-status',
            projectId: 'ao-harmony',
            displayName: '状态折叠测试',
            mode: 'chat',
            status: 'working',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-status']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const failedGroup = await screen.findByTestId('activity-group-act-fail-1');
    expect(within(failedGroup).getByText('失败 1')).toBeInTheDocument();
    expect(within(failedGroup).getByText(/已执行 2 项工具调用/)).toBeInTheDocument();

    const runningGroup = screen.getByTestId('activity-group-act-run-1');
    expect(within(runningGroup).getByText('执行中')).toBeInTheDocument();
    expect(within(runningGroup).getByText('正在读取文件')).toBeInTheDocument();
    expect(within(runningGroup).getByText('2 项')).toBeInTheDocument();

    const interrupt = screen.getByRole('button', { name: /中断当前轮次/ });
    const send = screen.getByLabelText('发送消息');
    expect(interrupt.className).toContain('whitespace-nowrap');
    expect(send.className).toContain('whitespace-nowrap');
    expect(interrupt.className).toContain('shrink-0');
    expect(send.className).toContain('shrink-0');
  });

  it('resolves inline conversation approval and structured user_input prompts with haptics feedback', async () => {
    let approvalResolved = false;
    let inputResolved = false;

    const ctx = createTestBridge((req) => {
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/sess-2/conversation/approvals/req-apr-1/resolve')
      ) {
        approvalResolved = true;
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/sess-2/conversation/inputs/req-inp-1/resolve')
      ) {
        inputResolved = true;
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      if (req.url.includes('/api/v1/sessions/sess-2/conversation')) {
        return jsonResponse({
          conversationId: 'conv-2',
          sessionId: 'sess-2',
          title: '审批测试会话',
          controller: 'ready',
          latestSequence: 4,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-apr',
              sequence: 3,
              activityKind: 'approval',
              requestId: 'req-apr-1',
              status: approvalResolved ? 'resolved' : 'pending',
              summary: '申请执行构建命令',
              detail: {
                toolName: 'run_shell',
                command: 'npm run build',
                decisions: [
                  { id: 'approve_once', label: '批准本次' },
                  { id: 'deny', label: '拒绝' },
                ],
              },
            },
            {
              id: 'act-inp',
              sequence: 4,
              activityKind: 'user_input',
              requestId: 'req-inp-1',
              status: inputResolved ? 'resolved' : 'pending',
              summary: '请选择目标部署环境',
              detail: {
                question: '请选择目标部署环境',
                options: [
                  { value: 'staging', label: '预发环境' },
                  { value: 'prod', label: '生产环境' },
                ],
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-2')) {
        return jsonResponse({
          session: { id: 'sess-2', projectId: 'ao-harmony', displayName: '审批测试会话' },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-2']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const approvalCard = await screen.findByTestId('approval-card-req-apr-1');
    expect(within(approvalCard).getByText('run_shell')).toBeInTheDocument();
    expect(within(approvalCard).getByText('npm run build')).toBeInTheDocument();

    fireEvent.click(within(approvalCard).getByRole('button', { name: '批准本次' }));
    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith('/api/v1/sessions/sess-2/conversation/approvals/req-apr-1/resolve'),
        ),
      ).toBe(true);
    });
    const aprReq = ctx.requests.find((r) => r.url.includes('/approvals/req-apr-1/resolve'));
    expect(JSON.parse(aprReq!.body || '{}')).toEqual({ decisionId: 'approve_once' });
    expect(ctx.hapticsImpactSpy).toHaveBeenCalledWith('medium');
    expect(ctx.hapticsNotificationSpy).toHaveBeenCalledWith('success');

    // Structured user input card
    const inputCard = await screen.findByTestId('input-card-req-inp-1');
    fireEvent.click(within(inputCard).getByRole('button', { name: '生产环境' }));
    fireEvent.click(within(inputCard).getByRole('button', { name: '提交回复' }));

    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith('/api/v1/sessions/sess-2/conversation/inputs/req-inp-1/resolve'),
        ),
      ).toBe(true);
    });
    const inpReq = ctx.requests.find((r) => r.url.includes('/inputs/req-inp-1/resolve'));
    expect(JSON.parse(inpReq!.body || '{}')).toEqual({
      action: 'accept',
      content: { answer: 'prod' },
    });
  });

  it('renders oneOf radio cards and array anyOf checkbox cards, submitting multiselect as string[]', async () => {
    const ctx = createTestBridge((req) => {
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/sess-schema/conversation/inputs/req-schema-1/resolve')
      ) {
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      if (req.url.includes('/api/v1/sessions/sess-schema/conversation')) {
        return jsonResponse({
          conversationId: 'conv-schema',
          sessionId: 'sess-schema',
          title: '结构化提问测试',
          controller: 'ready',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-schema',
              sequence: 1,
              activityKind: 'user_input',
              requestId: 'req-schema-1',
              status: 'pending',
              summary: '请选择发布环境与目标',
              detail: {
                requestedSchema: {
                  type: 'object',
                  properties: {
                    environment: {
                      type: 'string',
                      title: '目标环境',
                      oneOf: [
                        { const: 'staging', title: '预发环境', description: '预发验证' },
                        { const: 'prod', title: '生产环境', description: '正式发布' },
                      ],
                    },
                    targets: {
                      type: 'array',
                      title: '发布目标',
                      items: {
                        anyOf: [
                          { const: 'web', title: 'Web' },
                          { const: 'mobile', title: 'Mobile' },
                        ],
                      },
                    },
                  },
                  required: ['environment', 'targets'],
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-schema')) {
        return jsonResponse({
          session: {
            id: 'sess-schema',
            projectId: 'ao-harmony',
            displayName: '结构化提问测试',
            mode: 'chat',
            status: 'waiting_input',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-schema']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('input-card-req-schema-1');
    expect(within(card).getByText('预发验证')).toBeInTheDocument();
    expect(within(card).getByText('正式发布')).toBeInTheDocument();
    expect(within(card).getByTestId('input-option-environment-staging')).toBeInTheDocument();
    expect(within(card).getByTestId('input-option-environment-prod')).toBeInTheDocument();
    expect(within(card).getByTestId('input-option-targets-web')).toBeInTheDocument();
    expect(within(card).getByTestId('input-option-targets-mobile')).toBeInTheDocument();

    fireEvent.click(within(card).getByTestId('input-option-environment-prod'));
    fireEvent.click(within(card).getByTestId('input-option-targets-web'));
    fireEvent.click(within(card).getByTestId('input-option-targets-mobile'));
    fireEvent.click(within(card).getByRole('button', { name: '提交回复' }));

    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith('/api/v1/sessions/sess-schema/conversation/inputs/req-schema-1/resolve'),
        ),
      ).toBe(true);
    });
    const resolveReq = ctx.requests.find((r) => r.url.includes('/inputs/req-schema-1/resolve'));
    expect(JSON.parse(resolveReq!.body || '{}')).toEqual({
      action: 'accept',
      content: {
        environment: 'prod',
        targets: ['web', 'mobile'],
      },
    });
  });

  it('folds _askUserQuestionCustomAnswer fields into an Other option and submits the custom field key', async () => {
    const ctx = createTestBridge((req) => {
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/sess-custom/conversation/inputs/req-custom-1/resolve')
      ) {
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      if (req.url.includes('/api/v1/sessions/sess-custom/conversation')) {
        return jsonResponse({
          conversationId: 'conv-custom',
          sessionId: 'sess-custom',
          title: '自定义回答测试',
          controller: 'ready',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-custom',
              sequence: 1,
              activityKind: 'user_input',
              requestId: 'req-custom-1',
              status: 'pending',
              summary: '请选择环境与目标',
              detail: {
                requestedSchema: {
                  type: 'object',
                  properties: {
                    environment: {
                      type: 'string',
                      title: '目标环境',
                      oneOf: [
                        { const: 'staging', title: '预发环境' },
                        { const: 'prod', title: '生产环境' },
                      ],
                    },
                    targets: {
                      type: 'array',
                      title: '发布目标',
                      items: {
                        anyOf: [
                          { const: 'web', title: 'Web' },
                          { const: 'mobile', title: 'Mobile' },
                        ],
                      },
                    },
                    environment_other: {
                      type: 'string',
                      title: 'Other',
                      _meta: {
                        _askUserQuestionCustomAnswer: {
                          questionId: 'environment',
                          isCustomAnswer: true,
                        },
                      },
                    },
                    targets_other: {
                      type: 'string',
                      title: 'Other',
                      _meta: {
                        _askUserQuestionCustomAnswer: {
                          questionId: 'targets',
                          isCustomAnswer: true,
                        },
                      },
                    },
                  },
                  required: ['environment', 'targets'],
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-custom')) {
        return jsonResponse({
          session: {
            id: 'sess-custom',
            projectId: 'ao-harmony',
            displayName: '自定义回答测试',
            mode: 'chat',
            status: 'waiting_input',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-custom']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('input-card-req-custom-1');
    // Only the two real questions exist; the two marked Other fields are not
    // rendered as standalone text inputs.
    expect(within(card).getByTestId('input-field-environment')).toBeInTheDocument();
    expect(within(card).getByTestId('input-field-targets')).toBeInTheDocument();
    expect(within(card).queryByTestId('input-field-environment_other')).toBeNull();
    expect(within(card).queryByTestId('input-field-targets_other')).toBeNull();
    expect(within(card).queryByTestId('custom-input-environment')).toBeNull();
    expect(within(card).queryByTestId('custom-input-targets')).toBeNull();

    fireEvent.click(within(card).getByTestId('input-option-other-environment'));
    const environmentCustom = await within(card).findByTestId('custom-input-environment');
    fireEvent.change(environmentCustom, { target: { value: '自定义环境' } });

    fireEvent.click(within(card).getByTestId('input-option-targets-web'));
    fireEvent.click(within(card).getByTestId('input-option-other-targets'));
    const targetsCustom = await within(card).findByTestId('custom-input-targets');
    fireEvent.change(targetsCustom, { target: { value: '自定义目标' } });

    fireEvent.click(within(card).getByRole('button', { name: '提交回复' }));

    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith('/api/v1/sessions/sess-custom/conversation/inputs/req-custom-1/resolve'),
        ),
      ).toBe(true);
    });
    const resolveReq = ctx.requests.find((r) => r.url.includes('/inputs/req-custom-1/resolve'));
    expect(JSON.parse(resolveReq!.body || '{}')).toEqual({
      action: 'accept',
      content: {
        environment_other: '自定义环境',
        targets: ['web'],
        targets_other: '自定义目标',
      },
    });
  });

  it('declines a structured question without submitting field content', async () => {
    const ctx = createTestBridge((req) => {
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/sess-skip/conversation/inputs/req-skip-1/resolve')
      ) {
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      if (req.url.includes('/api/v1/sessions/sess-skip/conversation')) {
        return jsonResponse({
          conversationId: 'conv-skip',
          sessionId: 'sess-skip',
          title: '跳过测试',
          controller: 'ready',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-skip',
              sequence: 1,
              activityKind: 'user_input',
              requestId: 'req-skip-1',
              status: 'pending',
              summary: '是否继续？',
              detail: {
                requestedSchema: {
                  type: 'object',
                  properties: {
                    choice: {
                      type: 'string',
                      title: '选择',
                      oneOf: [
                        { const: 'yes', title: '继续' },
                        { const: 'no', title: '停止' },
                      ],
                    },
                  },
                  required: ['choice'],
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-skip')) {
        return jsonResponse({
          session: {
            id: 'sess-skip',
            projectId: 'ao-harmony',
            displayName: '跳过测试',
            mode: 'chat',
            status: 'waiting_input',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-skip']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('input-card-req-skip-1');
    fireEvent.click(within(card).getByRole('button', { name: '跳过/拒绝' }));

    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith('/api/v1/sessions/sess-skip/conversation/inputs/req-skip-1/resolve'),
        ),
      ).toBe(true);
    });
    const resolveReq = ctx.requests.find((r) => r.url.includes('/inputs/req-skip-1/resolve'));
    expect(JSON.parse(resolveReq!.body || '{}')).toEqual({ action: 'decline' });
  });

  it('smoothly falls back to GET .../history for non-Chat (TUI) sessions', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions/tui-1/conversation')) {
        return jsonResponse(
          { error: 'not_found', code: 'ROUTE_NOT_FOUND', message: 'not a chat session' },
          404,
        );
      }
      if (req.url.includes('/api/v1/sessions/tui-1/history')) {
        return jsonResponse({
          total: 1,
          offset: 0,
          turns: [
            {
              userRequest: '运行单元测试',
              agentResponse: '全部 36 项测试通过',
              at: '2026-11-30T11:00:00Z',
              harness: 'codex',
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-1')) {
        return jsonResponse({
          session: { id: 'tui-1', projectId: 'ao-harmony', displayName: 'TUI 会话', mode: 'tui' },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/tui-1']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('全部 36 项测试通过')).toBeInTheDocument();
    });
    expect(screen.getByText(/已自动切换为历史轮次视图/)).toBeInTheDocument();
  });

  it('/approvals silently degrades on 404 ROUTE_NOT_FOUND from /api/v1/approvals and aggregates pending session approvals & inputs', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse(
          {
            error: 'not_found',
            code: 'ROUTE_NOT_FOUND',
            message: 'GET /api/v1/approvals has no handler',
          },
          404,
        );
      }
      if (req.url.includes('/api/v1/notifications')) {
        return jsonResponse({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
      }
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({
          sessions: [
            {
              id: 'ao-harmony-6',
              projectId: 'ao-harmony',
              displayName: 'M1-2B 聊天审批',
              mode: 'chat',
              status: 'waiting_input',
            },
            {
              id: 'ao-tui-2',
              projectId: 'ao-harmony',
              displayName: '纯终端会话',
              mode: 'tui',
              status: 'working',
            },
          ],
        });
      }
      if (req.url.includes('/api/v1/sessions/ao-harmony-6/conversation')) {
        return jsonResponse({
          conversationId: 'conv-6',
          sessionId: 'ao-harmony-6',
          latestSequence: 5,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [
            {
              id: 'act-1',
              sequence: 4,
              activityKind: 'approval',
              requestId: 'req-global-agg-1',
              status: 'pending',
              summary: '申请写入发布脚本',
              detail: { toolName: 'write_file', command: 'scripts/release.mjs' },
              createdAt: '2026-11-30T12:00:00Z',
            },
            {
              id: 'act-2',
              sequence: 5,
              activityKind: 'user_input',
              requestId: 'req-global-agg-2',
              status: 'pending',
              summary: '是否同时清理旧缓存？',
              detail: {
                question: '是否同时清理旧缓存？',
                options: ['是', '否'],
              },
              createdAt: '2026-11-30T12:01:00Z',
            },
          ],
        });
      }
      if (req.url.includes('/api/v1/sessions/ao-tui-2/conversation')) {
        return jsonResponse({ code: 'ROUTE_NOT_FOUND', message: 'not chat' }, 404);
      }
      if (
        req.method === 'POST' &&
        req.url.endsWith('/api/v1/sessions/ao-harmony-6/conversation/approvals/req-global-agg-1/resolve')
      ) {
        return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
          <Route path="/sessions/:sessionId" element={<div>Session Context Page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    // Must render aggregated session approvals and inputs
    const card1 = await screen.findByTestId('approval-card-req-global-agg-1');
    expect(within(card1).getByText('write_file')).toBeInTheDocument();
    expect(within(card1).getByText('申请写入发布脚本')).toBeInTheDocument();

    const card2 = await screen.findByTestId('input-card-req-global-agg-2');
    expect(within(card2).getByText('是否同时清理旧缓存？')).toBeInTheDocument();

    // Must NOT show any red error alert on /api/v1/approvals 404
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('mobile-approvals-mode-note')).toBeInTheDocument();

    // Resolve directly from /approvals center
    fireEvent.click(within(card1).getByRole('button', { name: '批准' }));
    await waitFor(() => {
      expect(
        ctx.requests.some((r) =>
          r.url.endsWith(
            '/api/v1/sessions/ao-harmony-6/conversation/approvals/req-global-agg-1/resolve',
          ),
        ),
      ).toBe(true);
    });

    // Jump to session context
    fireEvent.click(within(card2).getByRole('button', { name: /会话/ }));
    await waitFor(() => {
      expect(screen.getByText('Session Context Page')).toBeInTheDocument();
    });
  });

  it('scans non-active needs_input sessions into a visible fallback approval card', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse({ pending: [] });
      }
      if (req.url.includes('/api/v1/notifications')) {
        return jsonResponse({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
      }
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({
          sessions: [
            {
              id: 'sess-needs-input',
              projectId: 'ao-harmony',
              displayName: '等待输入的会话',
              mode: 'chat',
              status: 'needs_input',
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-needs-input/conversation')) {
        return jsonResponse({
          conversationId: 'conv-needs-input',
          sessionId: 'sess-needs-input',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/sess-needs-input')) {
        return jsonResponse({
          session: {
            id: 'sess-needs-input',
            projectId: 'ao-harmony',
            displayName: '等待输入的会话',
            mode: 'chat',
            status: 'needs_input',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
          <Route path="/sessions/:sessionId" element={<div>Session Context Page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('approval-fallback-sess-needs-input');
    expect(within(card).getByText(/等待你的输入/)).toBeInTheDocument();
    expect(within(card).getByText('Chat')).toBeInTheDocument();
    expect(
      ctx.requests.some(
        (r) =>
          r.url.includes('/api/v1/sessions?') &&
          r.url.includes('limit=100') &&
          !r.url.includes('active=true'),
      ),
    ).toBe(true);

    fireEvent.click(within(card).getByRole('button', { name: /进入会话/ }));
    await waitFor(() => {
      expect(screen.getByText('Session Context Page')).toBeInTheDocument();
    });
  });

  it('renders a TUI notification-only approval in the main list and lets the user mark it read and jump to the terminal', async () => {
    let notificationRead = false;
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse({ pending: [] });
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/notifications/notif-tui-1')) {
        notificationRead = true;
        return jsonResponse({
          notification: {
            id: 'notif-tui-1',
            type: 'needs_input',
            title: 'TUI 会话等待审批',
            body: '请在终端确认操作',
            status: 'read',
            sessionId: 'tui-1',
            projectId: 'ao-harmony',
            resolvedAt: null,
            createdAt: '2026-11-30T12:00:00Z',
          },
        });
      }
      if (req.url.includes('/api/v1/notifications')) {
        return jsonResponse({
          notifications: [
            {
              id: 'notif-tui-1',
              type: 'needs_input',
              title: 'TUI 会话等待审批',
              body: '请在终端确认操作',
              status: notificationRead ? 'read' : 'unread',
              sessionId: 'tui-1',
              projectId: 'ao-harmony',
              resolvedAt: null,
              createdAt: '2026-11-30T12:00:00Z',
            },
          ],
          unreadCount: notificationRead ? 0 : 1,
          unresolvedCount: 1,
        });
      }
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({ sessions: [] });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-1')) {
        return jsonResponse({
          session: {
            id: 'tui-1',
            projectId: 'ao-harmony',
            displayName: '纯终端会话',
            mode: 'tui',
            status: 'working',
          },
        });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-1/conversation')) {
        return jsonResponse({ code: 'ROUTE_NOT_FOUND', message: 'not chat' }, 404);
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
          <Route path="/sessions/:sessionId" element={<div>Session Context Page</div>} />
          <Route path="/sessions/:sessionId/terminal" element={<div>TUI Terminal Context</div>} />
        </Routes>
      </MemoryRouter>,
    );

    // The fallback must be visible in the main "审批待办" tab, not only in notifications.
    fireEvent.click(screen.getByRole('tab', { name: /审批待办/ }));
    const card = await screen.findByTestId('approval-fallback-tui-1');
    expect(within(card).getByText('TUI 会话等待审批')).toBeInTheDocument();
    expect(within(card).getByText('TUI')).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: /标记已读/ }));
    await waitFor(() => {
      expect(
        ctx.requests.some(
          (r) => r.method === 'PATCH' && r.url.endsWith('/api/v1/notifications/notif-tui-1'),
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId('approval-fallback-tui-1')).queryByRole('button', {
          name: /标记已读/,
        }),
      ).toBeNull();
    });

    fireEvent.click(
      within(screen.getByTestId('approval-fallback-tui-1')).getByRole('button', {
        name: /打开终端/,
      }),
    );
    await waitFor(() => {
      expect(screen.getByText('TUI Terminal Context')).toBeInTheDocument();
    });
  });

  it('retries unresolved notifications when status=all is empty but unresolvedCount reports pending items', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse({ pending: [] });
      }
      if (req.url.includes('/api/v1/notifications')) {
        if (req.url.includes('status=unresolved')) {
          return jsonResponse({
            notifications: [
              {
                id: 'notif-unresolved-1',
                type: 'needs_input',
                title: '未解决的通知审批',
                body: '通知中心可见但 all 分页为空',
                status: 'read',
                sessionId: 'tui-3',
                projectId: 'ao-harmony',
                resolvedAt: null,
                createdAt: '2026-11-30T12:00:00Z',
              },
            ],
            unreadCount: 0,
            unresolvedCount: 1,
          });
        }
        return jsonResponse({ notifications: [], unreadCount: 0, unresolvedCount: 1 });
      }
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({ sessions: [] });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-3')) {
        return jsonResponse({
          session: {
            id: 'tui-3',
            projectId: 'ao-harmony',
            displayName: '未解决通知 TUI 会话',
            mode: 'tui',
            status: 'working',
          },
        });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-3/conversation')) {
        return jsonResponse({ code: 'ROUTE_NOT_FOUND', message: 'not chat' }, 404);
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('approval-fallback-tui-3');
    expect(within(card).getByText('未解决的通知审批')).toBeInTheDocument();
    expect(
      ctx.requests.some(
        (r) => r.url.includes('/api/v1/notifications') && r.url.includes('status=unresolved'),
      ),
    ).toBe(true);
  });

  it('keeps historical resolved notifications out of real-time pending approvals', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse({ pending: [] });
      }
      if (req.url.includes('/api/v1/notifications')) {
        return jsonResponse({
          notifications: [
            {
              id: 'notif-resolved-1',
              type: 'needs_input',
              title: '已处理的审批',
              body: '这次审批已经结束',
              status: 'read',
              sessionId: 'tui-2',
              projectId: 'ao-harmony',
              resolvedAt: '2026-11-30T12:05:00Z',
              createdAt: '2026-11-30T12:00:00Z',
            },
          ],
          unreadCount: 0,
          unresolvedCount: 0,
        });
      }
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({
          sessions: [
            {
              id: 'tui-2',
              projectId: 'ao-harmony',
              displayName: '历史 TUI 会话',
              mode: 'tui',
              status: 'working',
            },
          ],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/tui-2/conversation')) {
        return jsonResponse({
          conversationId: 'conv-tui-2',
          sessionId: 'tui-2',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [],
          activities: [],
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('当前没有待处理的审批或提问')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-fallback-tui-2')).toBeNull();

    // The resolved notification remains visible in notification history only.
    fireEvent.click(screen.getByRole('tab', { name: /通知动态/ }));
    expect(await screen.findByText('已处理的审批')).toBeInTheDocument();
    expect(screen.getByText('已解决')).toBeInTheDocument();
  });

  it('/chat lists recent active sessions and navigates into a selected session', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.includes('/api/v1/sessions?')) {
        return jsonResponse({
          sessions: [
            {
              id: 'ao-harmony-1',
              projectId: 'ao-harmony',
              displayName: '主协调会话',
              mode: 'chat',
              status: 'working',
              branch: 'main',
            },
          ],
        });
      }
      if (req.url.includes('/api/v1/sessions/ao-harmony-1/conversation')) {
        return jsonResponse({
          conversationId: 'conv-main',
          sessionId: 'ao-harmony-1',
          title: '主协调会话',
          controller: 'ready',
          latestSequence: 1,
          hasMoreBefore: false,
          turns: [],
          messages: [{ id: 'm-1', sequence: 1, role: 'assistant', text: '欢迎进入对话' }],
          activities: [],
        });
      }
      if (req.url.endsWith('/api/v1/sessions/ao-harmony-1')) {
        return jsonResponse({
          session: { id: 'ao-harmony-1', projectId: 'ao-harmony', displayName: '主协调会话' },
        });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <Routes>
          <Route path="/chat" element={<ChatPlaceholderPage />} />
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const sessionBtn = await screen.findByRole('button', { name: /主协调会话/i });
    fireEvent.click(sessionBtn);

    await waitFor(() => {
      expect(screen.getByText('欢迎进入对话')).toBeInTheDocument();
    });
  });

  it('merges global approvals when /api/v1/approvals returns 200 and submits global decisions', async () => {
    const ctx = createTestBridge((req) => {
      if (req.url.endsWith('/api/v1/approvals')) {
        return jsonResponse({
          pending: [
            {
              id: 'glob-1',
              sessionId: 'ao-harmony-1',
              action: '浏览器提交表单',
              site: 'github.com',
              summary: '申请在 github.com 发布评论',
            },
          ],
        });
      }
      if (req.method === 'POST' && req.url.endsWith('/api/v1/approvals/glob-1/decision')) {
        return jsonResponse({ id: 'glob-1', decision: 'allow-once' });
      }
      if (req.url.includes('/api/v1/notifications')) {
        return jsonResponse({ notifications: [], unreadCount: 0, unresolvedCount: 0 });
      }
      if (req.url.includes('/api/v1/sessions')) {
        return jsonResponse({ sessions: [] });
      }
      return jsonResponse({}, 404);
    });
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <Routes>
          <Route path="/approvals" element={<ApprovalsPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const globalCard = await screen.findByTestId('global-approval-glob-1');
    expect(within(globalCard).getByText('浏览器提交表单')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-approvals-mode-note')).toBeNull();

    fireEvent.click(within(globalCard).getByRole('button', { name: '允许本次' }));
    await waitFor(() => {
      expect(
        ctx.requests.some(
          (r) => r.method === 'POST' && r.url.endsWith('/api/v1/approvals/glob-1/decision'),
        ),
      ).toBe(true);
    });
    const decisionReq = ctx.requests.find((r) => r.url.endsWith('/api/v1/approvals/glob-1/decision'));
    expect(JSON.parse(decisionReq!.body || '{}')).toEqual({ decision: 'allow-once' });
  });

  it('shows clear degradation notice when document attachment staging endpoint is unavailable', async () => {
    const ctx = createTestBridge(
      (req) => {
        if (req.method === 'POST' && req.url.endsWith('/api/v1/sessions/sess-att/attachments')) {
          return jsonResponse({ code: 'ROUTE_NOT_FOUND', message: 'staging disabled' }, 404);
        }
        if (req.method === 'POST' && req.url.endsWith('/api/v1/sessions/sess-att/conversation/messages')) {
          return jsonResponse({ duplicate: false, turnId: 'turn-att', state: 'running' }, 202);
        }
        if (req.url.includes('/api/v1/sessions/sess-att/conversation')) {
          return jsonResponse({
            conversationId: 'conv-att',
            sessionId: 'sess-att',
            title: '附件降级测试',
            controller: 'ready',
            latestSequence: 1,
            hasMoreBefore: false,
            turns: [],
            messages: [],
            activities: [],
          });
        }
        if (req.url.endsWith('/api/v1/sessions/sess-att')) {
          return jsonResponse({
            session: { id: 'sess-att', projectId: 'ao-harmony', displayName: '附件降级测试' },
          });
        }
        return jsonResponse({}, 404);
      },
      {
        pickedDocs: [
          {
            name: 'design.pdf',
            mimeType: 'application/pdf',
            size: 4096,
            dataBase64: 'JVBERi0xLjQ=',
          },
        ],
      },
    );
    setPlatformBridge(ctx.bridge);

    render(
      <MemoryRouter initialEntries={['/sessions/sess-att']}>
        <Routes>
          <Route path="/sessions/:sessionId" element={<ChatPlaceholderPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('附件降级测试')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() => {
      expect(screen.getByText('design.pdf')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('对话消息输入框'), {
      target: { value: '请看这份文档' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    await waitFor(() => {
      expect(screen.getByText(/附件上传端点暂不可用/)).toBeInTheDocument();
    });
    expect(
      ctx.requests.some(
        (r) => r.method === 'POST' && r.url.endsWith('/api/v1/sessions/sess-att/conversation/messages'),
      ),
    ).toBe(true);
  });
});
