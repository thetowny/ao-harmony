import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllLockouts,
  type ProjectDetail,
  type ProjectSummary,
  type SessionView,
} from '../api';
import {
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type BridgeStreamHandlers,
  type PlatformBridge,
} from '../bridge';
import { SessionsPlaceholderPage } from '../features/sessions/SessionsPlaceholderPage';
import { useEventsStore, useHostsStore } from '../stores';

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{`${loc.pathname}${loc.search}`}</div>;
}

interface MockServerState {
  projects: ProjectSummary[];
  projectDetails: Record<string, ProjectDetail>;
  sessions: SessionView[];
  failNextKill?: boolean;
  requests: { method: string; url: string; body?: unknown }[];
  streamHandlers: BridgeStreamHandlers | null;
}

function createMockDaemon(initial?: Partial<MockServerState>) {
  const state: MockServerState = {
    projects: initial?.projects ?? [
      {
        id: 'proj-alpha',
        name: 'AO Harmony',
        path: '/workspace/ao-harmony',
        kind: 'single_repo',
        sessionPrefix: 'ao-harmony',
        orchestratorAgent: 'claude-code',
      },
      {
        id: 'proj-beta',
        name: 'Mobile Core',
        path: '/workspace/mobile-core',
        kind: 'workspace',
        sessionPrefix: 'mcore',
      },
    ],
    projectDetails: initial?.projectDetails ?? {
      'proj-alpha': {
        id: 'proj-alpha',
        name: 'AO Harmony',
        path: '/workspace/ao-harmony',
        kind: 'single_repo',
        sessionPrefix: 'ao-harmony',
        orchestratorAgent: 'claude-code',
        config: { defaultBranch: 'main' },
      },
    },
    sessions: initial?.sessions ?? [
      {
        id: 'ao-harmony-1',
        projectId: 'proj-alpha',
        displayName: '主协调器',
        kind: 'orchestrator',
        mode: 'chat',
        status: 'active',
        activity: { state: 'active', lastActivityAt: new Date().toISOString() },
        branch: 'main',
        model: 'claude-sonnet-4',
        isPinned: true,
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'ao-harmony-5',
        projectId: 'proj-alpha',
        displayName: '会话看板开发',
        kind: 'worker',
        mode: 'chat',
        status: 'waiting_input',
        activity: { state: 'waiting_input', lastActivityAt: new Date().toISOString() },
        branch: 'ao/session-lifecycle/root',
        model: 'gemini-2.5-pro',
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'mcore-2',
        projectId: 'proj-beta',
        displayName: '空闲调试任务',
        kind: 'worker',
        mode: 'tui',
        status: 'idle',
        activity: { state: 'idle' },
        branch: 'feat/debug',
        updatedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
      },
      {
        id: 'mcore-3',
        projectId: 'proj-beta',
        displayName: '历史归档任务',
        kind: 'worker',
        mode: 'chat',
        status: 'terminated',
        isTerminated: true,
        branch: 'fix/old-bug',
        updatedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      },
    ],
    failNextKill: false,
    requests: [],
    streamHandlers: null,
  };

  const json = (status: number, data: unknown): BridgeHttpResponse => ({
    status,
    statusText: status >= 400 ? 'Error' : 'OK',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(data),
  });

  const handler = (req: BridgeHttpRequest): BridgeHttpResponse => {
    const parsedBody = req.body ? JSON.parse(req.body) : undefined;
    state.requests.push({ method: req.method, url: req.url, body: parsedBody });
    const urlObj = new URL(req.url);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/v1/projects') {
      return json(200, { projects: state.projects });
    }

    const projectDetailMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
    if (req.method === 'GET' && projectDetailMatch) {
      const pid = decodeURIComponent(projectDetailMatch[1]);
      const detail = state.projectDetails[pid] ?? state.projects.find((p) => p.id === pid);
      if (!detail) return json(404, { code: 'ROUTE_NOT_FOUND', message: 'Project not found' });
      return json(200, { project: detail });
    }

    if (req.method === 'GET' && pathname === '/api/v1/sessions') {
      const filterProject = urlObj.searchParams.get('project');
      const filtered = filterProject
        ? state.sessions.filter((s) => s.projectId === filterProject)
        : state.sessions;
      return json(200, { sessions: filtered, total: filtered.length });
    }

    if (req.method === 'POST' && pathname === '/api/v1/sessions') {
      const created: SessionView = {
        id: `session-new-${state.sessions.length + 1}`,
        projectId: parsedBody.projectId,
        displayName: parsedBody.displayName || '新会话',
        kind: parsedBody.kind || 'worker',
        mode: parsedBody.mode || 'chat',
        status: 'active',
        activity: { state: 'active' },
        branch: parsedBody.branch,
        model: parsedBody.model,
        updatedAt: new Date().toISOString(),
      };
      state.sessions = [created, ...state.sessions];
      return json(201, { session: created });
    }

    if (req.method === 'GET' && pathname === '/api/v1/agents') {
      return json(200, {
        supported: [{ id: 'claude-code', label: 'Claude Code' }],
        installed: [{ id: 'claude-code', label: 'Claude Code' }],
        authorized: [{ id: 'claude-code', label: 'Claude Code' }],
      });
    }

    const agentModelsMatch = pathname.match(/^\/api\/v1\/agents\/([^/]+)\/models$/);
    if (req.method === 'GET' && agentModelsMatch) {
      return json(200, {
        agentId: decodeURIComponent(agentModelsMatch[1]),
        models: [
          { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', isDefault: true },
          { id: 'claude-opus-4', label: 'Claude Opus 4' },
        ],
      });
    }

    const patchSessionMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (req.method === 'PATCH' && patchSessionMatch) {
      const sid = decodeURIComponent(patchSessionMatch[1]);
      state.sessions = state.sessions.map((s) =>
        s.id === sid ? { ...s, displayName: parsedBody.displayName } : s,
      );
      return json(200, { ok: true, sessionId: sid, displayName: parsedBody.displayName });
    }

    const interruptMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/conversation\/interrupt$/);
    if (req.method === 'POST' && interruptMatch) {
      return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
    }

    const stopTurnMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/stop-turn$/);
    if (req.method === 'POST' && stopTurnMatch) {
      return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
    }

    const killMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/kill$/);
    if (req.method === 'POST' && killMatch) {
      if (state.failNextKill) {
        state.failNextKill = false;
        return json(500, { code: 'KILL_FAILED', message: '后台进程拒绝终止' });
      }
      const sid = decodeURIComponent(killMatch[1]);
      state.sessions = state.sessions.map((s) =>
        s.id === sid
          ? { ...s, status: 'terminated', isTerminated: true, activity: { state: 'exited' } }
          : s,
      );
      return { status: 204, statusText: 'No Content', headers: {}, bodyText: '' };
    }

    const restoreMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/restore$/);
    if (req.method === 'POST' && restoreMatch) {
      const sid = decodeURIComponent(restoreMatch[1]);
      let restored: SessionView | undefined;
      state.sessions = state.sessions.map((s) => {
        if (s.id !== sid) return s;
        restored = { ...s, status: 'idle', isTerminated: false, activity: { state: 'idle' } };
        return restored;
      });
      return json(200, { session: restored });
    }

    return json(404, { code: 'ROUTE_NOT_FOUND', message: `Unhandled ${req.method} ${pathname}` });
  };

  const bridge: PlatformBridge = {
    platform: 'web',
    capabilities: {
      nativeTransport: false,
      qrScanner: false,
      speechRecognition: false,
      haptics: false,
      hardwareSecureStore: false,
      localNotifications: false,
    },
    secureStorage: {
      get: vi.fn(async () => 'aod_test_token'),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    transport: {
      request: vi.fn(async (req) => handler(req)),
      openEventStream: vi.fn(async (_req, handlers) => {
        state.streamHandlers = handlers;
        handlers.onOpen?.({ status: 200, headers: {} });
        return { close: vi.fn() };
      }),
      openWebSocket: vi.fn(async () => ({ close() {}, sendText() {} })),
    },
    scanner: { scanQR: vi.fn(async () => ({ ok: false as const, reason: 'unsupported' as const })) },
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

  return { bridge, state };
}

function seedConnectedHost() {
  const endpoint = { kind: 'lan' as const, host: '192.168.1.100', port: 3011, secure: false };
  useHostsStore.setState({
    hydrated: true,
    activeHostId: 'host-1',
    hosts: [
      {
        id: 'host-1',
        name: 'Office Workstation',
        platform: 'win32',
        endpoints: [endpoint],
        lastConnectedAt: Date.now(),
        createdAt: Date.now(),
      },
    ],
    tokensByHostId: { 'host-1': 'aod_test_token' },
    connectionStates: {
      'host-1': {
        status: 'connected',
        activeEndpoint: endpoint,
        activeBaseUrl: 'http://192.168.1.100:3011',
        candidateBaseUrl: 'http://192.168.1.100:3011',
        latencyMs: 12,
        apiVersion: 1,
        lastCheckedAt: Date.now(),
        lastError: null,
        lockoutUntil: null,
      },
    },
  });
}

function renderSessionsApp(initialEntries: string[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={initialEntries}>
        <LocationProbe />
        <Routes>
          <Route path="/sessions" element={<SessionsPlaceholderPage />} />
          <Route path="/projects" element={<SessionsPlaceholderPage />} />
          <Route path="/projects/:projectId" element={<SessionsPlaceholderPage />} />
          <Route path="/spawn" element={<SessionsPlaceholderPage />} />
          <Route path="/sessions/:sessionId" element={<div data-testid="chat-route">Chat View</div>} />
          <Route path="/pair" element={<div data-testid="pair-route">Pair View</div>} />
          <Route path="/hosts" element={<div data-testid="hosts-route">Hosts View</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('M1-2A Projects board & session lifecycle management', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLockouts();
    resetPlatformBridge();
    useEventsStore.getState().disconnectStream();
    useHostsStore.getState().resetStoreForTesting();
  });

  afterEach(() => {
    cleanup();
    useEventsStore.getState().disconnectStream();
    resetPlatformBridge();
  });

  it('shows empty state with navigation to /pair and /hosts when no active host is configured', () => {
    renderSessionsApp(['/sessions']);

    expect(screen.getByText('尚未连接 AO 主机')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '配对新主机' }));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/pair');
  });

  it('renders sessions grouped by project with role/status badges, supports project/status/search filters and opens chat route', async () => {
    const { bridge } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    renderSessionsApp(['/sessions']);

    await waitFor(() => {
      expect(screen.getByText('主协调器')).toBeInTheDocument();
      expect(screen.getByText('会话看板开发')).toBeInTheDocument();
      expect(screen.getByText('空闲调试任务')).toBeInTheDocument();
      expect(screen.getByText('历史归档任务')).toBeInTheDocument();
    });

    // Role & status badges
    const orchestratorCard = screen.getByTestId('session-card-ao-harmony-1');
    expect(within(orchestratorCard).getByText('协调者')).toBeInTheDocument();
    expect(within(orchestratorCard).getByText('进行中')).toBeInTheDocument();

    const workerCard = screen.getByTestId('session-card-ao-harmony-5');
    expect(within(workerCard).getByText('执行者')).toBeInTheDocument();
    expect(within(workerCard).getByText('待确认/审批')).toBeInTheDocument();
    expect(within(workerCard).getByText('ao/session-lifecycle/root')).toBeInTheDocument();

    const statusGroup = screen.getByRole('group', { name: '按状态筛选' });

    // Status filter: 空闲
    fireEvent.click(within(statusGroup).getByRole('button', { name: /空闲/ }));
    expect(screen.getByText('空闲调试任务')).toBeInTheDocument();
    expect(screen.queryByText('主协调器')).not.toBeInTheDocument();

    // Status filter: 已终止
    fireEvent.click(within(statusGroup).getByRole('button', { name: /已终止/ }));
    expect(screen.getByText('历史归档任务')).toBeInTheDocument();
    expect(screen.queryByText('空闲调试任务')).not.toBeInTheDocument();

    // Reset to all & filter by project
    fireEvent.click(within(statusGroup).getByRole('button', { name: /全部/ }));
    fireEvent.change(screen.getByLabelText('按项目筛选'), { target: { value: 'proj-alpha' } });
    expect(screen.getByText('主协调器')).toBeInTheDocument();
    expect(screen.queryByText('空闲调试任务')).not.toBeInTheDocument();

    // Search filter
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: 'session-lifecycle' } });
    expect(screen.getByText('会话看板开发')).toBeInTheDocument();
    expect(screen.queryByText('主协调器')).not.toBeInTheDocument();

    // Clicking card opens /sessions/:sessionId
    fireEvent.click(screen.getByRole('button', { name: '进入会话 会话看板开发' }));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/sessions/ao-harmony-5');
  });

  it('keeps idle artifact/base-PR workers out of waiting while real needs-input states stay waiting', async () => {
    const sessions: SessionView[] = [
      {
        id: 'active-1',
        projectId: 'proj-beta',
        displayName: '正在执行的任务',
        kind: 'worker',
        mode: 'chat',
        status: 'working',
        activity: { state: 'active' },
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'idle-artifact',
        projectId: 'proj-beta',
        displayName: '已完成产物任务',
        kind: 'worker',
        mode: 'chat',
        status: 'idle',
        activity: { state: 'idle' },
        displayStatus: 'Awaiting review',
        branch: 'ao/artifacts/root',
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      },
      {
        id: 'idle-base-pr',
        projectId: 'proj-beta',
        displayName: '等待基础 PR 任务',
        kind: 'worker',
        mode: 'chat',
        status: 'idle',
        activity: { state: 'idle' },
        displayStatus: 'Waiting on base PR',
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        id: 'needs-input',
        projectId: 'proj-beta',
        displayName: '需要输入的任务',
        kind: 'worker',
        mode: 'chat',
        status: 'idle',
        activity: { state: 'idle' },
        displayStatus: 'Needs input',
        updatedAt: new Date(Date.now() - 180_000).toISOString(),
      },
      {
        id: 'waiting-input',
        projectId: 'proj-beta',
        displayName: '等待输入的任务',
        kind: 'worker',
        mode: 'chat',
        status: 'waiting_input',
        activity: { state: 'waiting_input' },
        updatedAt: new Date(Date.now() - 240_000).toISOString(),
      },
      {
        id: 'blocked',
        projectId: 'proj-beta',
        displayName: '阻塞的任务',
        kind: 'worker',
        mode: 'chat',
        status: 'blocked',
        activity: { state: 'blocked' },
        updatedAt: new Date(Date.now() - 300_000).toISOString(),
      },
    ];
    const { bridge } = createMockDaemon({ sessions });
    setPlatformBridge(bridge);
    seedConnectedHost();

    renderSessionsApp(['/sessions']);

    await waitFor(() => {
      expect(screen.getByText('已完成产物任务')).toBeInTheDocument();
      expect(screen.getByText('等待基础 PR 任务')).toBeInTheDocument();
      expect(screen.getByText('需要输入的任务')).toBeInTheDocument();
    });

    const idleArtifact = screen.getByTestId('session-card-idle-artifact');
    expect(within(idleArtifact).getByText('空闲')).toBeInTheDocument();
    expect(within(idleArtifact).queryByText('待确认/审批')).toBeNull();
    expect(within(idleArtifact).queryByText('进行中')).toBeNull();

    const idleBasePr = screen.getByTestId('session-card-idle-base-pr');
    expect(within(idleBasePr).getByText('空闲')).toBeInTheDocument();
    expect(within(idleBasePr).queryByText('待确认/审批')).toBeNull();

    for (const id of ['needs-input', 'waiting-input', 'blocked']) {
      expect(within(screen.getByTestId(`session-card-${id}`)).getByText('待确认/审批')).toBeInTheDocument();
    }
    expect(screen.getAllByText('待确认/审批')).toHaveLength(3);

    // Real waiting sessions sort above active/idle, and idle artifact workers
    // must not be pinned above genuinely active work.
    const cardOrder = Array.from(
      document.querySelectorAll('[data-testid^="session-card-"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(cardOrder.indexOf('session-card-needs-input')).toBeLessThan(
      cardOrder.indexOf('session-card-active-1'),
    );
    expect(cardOrder.indexOf('session-card-active-1')).toBeLessThan(
      cardOrder.indexOf('session-card-idle-artifact'),
    );

    // 1 active + 3 real waiting; the two idle artifact/base-PR workers are not counted.
    expect(screen.getByRole('button', { name: /进行中\s*4/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /空闲\s*2/ })).toBeInTheDocument();
  });

  it('renders projects board and navigates into /projects/:projectId filtered view', async () => {
    const { bridge } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    renderSessionsApp(['/projects']);

    await waitFor(() => {
      expect(screen.getByTestId('project-card-proj-alpha')).toBeInTheDocument();
      expect(screen.getByTestId('project-card-proj-beta')).toBeInTheDocument();
    });

    const alphaCard = screen.getByTestId('project-card-proj-alpha');
    expect(within(alphaCard).getByText('AO Harmony')).toBeInTheDocument();
    expect(within(alphaCard).getByText('2 个会话')).toBeInTheDocument();

    fireEvent.click(within(alphaCard).getByRole('button', { name: '查看会话' }));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/projects/proj-alpha');

    await waitFor(() => {
      expect(screen.getByText('默认分支：main')).toBeInTheDocument();
      expect(screen.getByText('主协调器')).toBeInTheDocument();
    });
    expect(screen.queryByText('空闲调试任务')).not.toBeInTheDocument();
  });

  it('spawns a new session from /spawn and redirects to /sessions/:sessionId', async () => {
    const { bridge, state } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    renderSessionsApp(['/spawn?projectId=proj-alpha']);

    await waitFor(() => {
      expect(screen.getByLabelText('所属项目')).toHaveValue('proj-alpha');
    });

    // Chat mode is selected by default
    expect(screen.getByRole('radio', { name: /Chat 对话/ })).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByLabelText('会话名称（可选）'), {
      target: { value: '修复推送重试' },
    });
    fireEvent.change(screen.getByLabelText('初始提示词（可选）'), {
      target: { value: '请检查并修复断网重连逻辑' },
    });

    // Expand advanced parameters and fill branch & model
    fireEvent.click(screen.getByRole('button', { name: /可选参数/ }));
    fireEvent.change(screen.getByLabelText('目标分支（branch）'), {
      target: { value: 'fix/retry-logic' },
    });
    fireEvent.change(screen.getByLabelText('代理引擎（harness）'), {
      target: { value: 'claude-code' },
    });

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Claude Opus 4' })).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('模型（model）'), {
      target: { value: 'claude-opus-4' },
    });

    fireEvent.click(screen.getByRole('button', { name: '创建并进入会话' }));

    await waitFor(() => {
      expect(screen.getByTestId('location-probe')).toHaveTextContent('/sessions/session-new-5');
    });

    const spawnCall = state.requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/api/v1/sessions'),
    );
    expect(spawnCall?.body).toMatchObject({
      projectId: 'proj-alpha',
      mode: 'chat',
      kind: 'worker',
      displayName: '修复推送重试',
      displayNameExplicit: true,
      prompt: '请检查并修复断网重连逻辑',
      branch: 'fix/retry-logic',
      harness: 'claude-code',
      model: 'claude-opus-4',
    });
  });

  it('executes rename, interrupt, kill (with confirmation & error toast), and restore lifecycle actions', async () => {
    const { bridge, state } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    renderSessionsApp(['/sessions']);

    await waitFor(() => {
      expect(screen.getByText('会话看板开发')).toBeInTheDocument();
    });

    // 1. Rename
    fireEvent.click(screen.getByRole('button', { name: '操作会话 会话看板开发' }));
    fireEvent.click(screen.getByRole('button', { name: '重命名会话' }));
    const renameInput = screen.getByLabelText('新的会话名称');
    fireEvent.change(renameInput, { target: { value: '会话看板 M1-2A' } });
    fireEvent.click(screen.getByRole('button', { name: '保存名称' }));

    await waitFor(() => {
      expect(screen.getByText('会话看板 M1-2A')).toBeInTheDocument();
    });
    expect(
      state.requests.some(
        (r) => r.method === 'PATCH' && r.url.endsWith('/api/v1/sessions/ao-harmony-5'),
      ),
    ).toBe(true);

    // 2. Interrupt (with two-step confirmation)
    fireEvent.click(screen.getByRole('button', { name: '操作会话 会话看板 M1-2A' }));
    fireEvent.click(screen.getByRole('button', { name: '中断当前轮次' }));
    expect(screen.getByText('确认中断当前轮次？')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认中断' }));

    await waitFor(() => {
      expect(
        state.requests.some(
          (r) =>
            r.method === 'POST' &&
            r.url.endsWith('/api/v1/sessions/ao-harmony-5/conversation/interrupt'),
        ),
      ).toBe(true);
    });

    // 3. Kill failure shows error toast, then retry succeeds
    state.failNextKill = true;
    fireEvent.click(screen.getByRole('button', { name: '操作会话 会话看板 M1-2A' }));
    fireEvent.click(screen.getByRole('button', { name: '终止会话' }));
    expect(screen.getByText('确认终止会话？')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认终止' }));

    await waitFor(() => {
      expect(screen.getByText('后台进程拒绝终止')).toBeInTheDocument();
    });

    // Retry kill now succeeds
    fireEvent.click(screen.getByRole('button', { name: '确认终止' }));
    await waitFor(() => {
      const card = screen.getByTestId('session-card-ao-harmony-5');
      expect(within(card).getByText('已终止')).toBeInTheDocument();
    });

    // 4. Restore terminated session
    fireEvent.click(screen.getByRole('button', { name: '操作会话 历史归档任务' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复会话' }));

    await waitFor(() => {
      const restoredCard = screen.getByTestId('session-card-mcore-3');
      expect(within(restoredCard).getByText('空闲')).toBeInTheDocument();
    });
    expect(
      state.requests.some(
        (r) => r.method === 'POST' && r.url.endsWith('/api/v1/sessions/mcore-3/restore'),
      ),
    ).toBe(true);
  });

  it('refreshes project and session lists automatically when an SSE session event arrives', async () => {
    const { bridge, state } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    // Connect live SSE stream in eventsStore
    useEventsStore.getState().connectHostStream({
      hostId: 'host-1',
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_test_token',
    });

    renderSessionsApp(['/sessions']);

    await waitFor(() => {
      expect(screen.getByText('会话看板开发')).toBeInTheDocument();
      expect(state.streamHandlers).not.toBeNull();
    });

    // Mutate backend state and push an SSE `session.created` frame
    state.sessions = [
      {
        id: 'ao-harmony-99',
        projectId: 'proj-alpha',
        displayName: 'SSE 实时推送的新会话',
        kind: 'worker',
        mode: 'chat',
        status: 'active',
        activity: { state: 'active' },
        branch: 'feat/sse-push',
        updatedAt: new Date().toISOString(),
      },
      ...state.sessions,
    ];

    act(() => {
      state.streamHandlers?.onChunk(
        'event: session.created\nid: 7001\ndata: {"sessionId":"ao-harmony-99"}\n\n',
      );
    });

    await waitFor(() => {
      expect(screen.getByText('SSE 实时推送的新会话')).toBeInTheDocument();
    });
  });

  it('coalesces a burst of replayed SSE session events into a single board refetch instead of flooding RCP', async () => {
    const { bridge, state } = createMockDaemon();
    setPlatformBridge(bridge);
    seedConnectedHost();

    useEventsStore.getState().connectHostStream({
      hostId: 'host-1',
      baseUrl: 'http://192.168.1.100:3011',
      token: 'aod_test_token',
    });

    renderSessionsApp(['/sessions']);

    await waitFor(() => {
      expect(screen.getByText('会话看板开发')).toBeInTheDocument();
      expect(state.streamHandlers).not.toBeNull();
    });

    const sessionsReqsBefore = state.requests.filter((r) => r.url.includes('/api/v1/sessions')).length;
    const projectsReqsBefore = state.requests.filter((r) => r.url.includes('/api/v1/projects')).length;

    // Simulate a 40-frame SSE cursor-replay burst mixing lifecycle and high-frequency events.
    const burst = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? `event: session.updated\nid: ${8000 + i}\ndata: {"sessionId":"ao-harmony-5"}\n\n`
        : `event: session.activity\nid: ${8000 + i}\ndata: {"sessionId":"ao-harmony-5"}\n\n`,
    ).join('');

    act(() => {
      state.streamHandlers?.onChunk(burst);
    });

    await waitFor(() => {
      const sessionsReqsAfter = state.requests.filter((r) => r.url.includes('/api/v1/sessions')).length;
      expect(sessionsReqsAfter).toBeGreaterThan(sessionsReqsBefore);
    });

    // Wait past both coalescing windows and confirm the 40-event burst triggered at most 2 refetches total (not 40).
    await new Promise((r) => setTimeout(r, 950));
    const sessionsDelta =
      state.requests.filter((r) => r.url.includes('/api/v1/sessions')).length - sessionsReqsBefore;
    const projectsDelta =
      state.requests.filter((r) => r.url.includes('/api/v1/projects')).length - projectsReqsBefore;

    expect(sessionsDelta).toBeLessThanOrEqual(2);
    expect(projectsDelta).toBeLessThanOrEqual(2);
  });
});
