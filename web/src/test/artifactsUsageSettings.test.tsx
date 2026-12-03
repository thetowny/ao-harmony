import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWebPlatformBridge,
  getPlatformBridge,
  resetPlatformBridge,
  setPlatformBridge,
  type BridgeHttpRequest,
  type BridgeHttpResponse,
  type BridgeStreamHandlers,
  type PlatformBridge,
} from '../bridge';
import { ArtifactPreviewer, ArtifactsFeatureEntry } from '../features/artifacts';
import { SettingsFeatureEntry } from '../features/settings';
import { UsageNotificationsEntry } from '../features/usage';
import { useHostsStore, useSettingsStore } from '../stores';

const origin = 'https://fixture.invalid';
const hostId = 'fixture-host';
const sessionPath = '/sessions/session-a';
const placeholder = 'vitest-only';
const unexpected: string[] = [];

function json(data: unknown, status = 200): BridgeHttpResponse {
  return { status, statusText: String(status), headers: {}, bodyText: JSON.stringify(data) };
}

type Handler = (req: BridgeHttpRequest, url: URL) => BridgeHttpResponse | Promise<BridgeHttpResponse>;

function connect(routes: Record<string, Handler>, platform: PlatformBridge['platform'] = 'web') {
  const web = createWebPlatformBridge();
  const request = vi.fn(async (req: BridgeHttpRequest) => {
    const url = new URL(req.url);
    const key = req.method + ' ' + url.pathname.slice('/api/v1'.length);
    if (url.origin !== origin || !url.pathname.startsWith('/api/v1/') || !routes[key]) {
      unexpected.push(req.method + ' ' + req.url);
      return json({}, 500);
    }
    return routes[key](req, url);
  });
  const close = vi.fn();
  const openEventStream = vi.fn<PlatformBridge['transport']['openEventStream']>(async (_, handlers) => {
    handlers.onOpen?.({ status: 200, headers: {} });
    return { close };
  });
  const writeText = vi.fn<PlatformBridge['clipboard']['writeText']>().mockResolvedValue(undefined);
  const saveOrShareFile = vi.fn<PlatformBridge['picker']['saveOrShareFile']>().mockResolvedValue(undefined);
  setPlatformBridge({
    ...web, platform,
    capabilities: { ...web.capabilities, nativeTransport: platform === 'harmony' },
    transport: { ...web.transport, request, openEventStream },
    clipboard: { ...web.clipboard, writeText },
    picker: { ...web.picker, saveOrShareFile },
  });
  useHostsStore.setState({
    activeHostId: hostId,
    hosts: [{
      id: hostId, name: 'Fixture', platform: 'win32', createdAt: 0, lastConnectedAt: 0,
      endpoints: [{ kind: 'lan', host: 'fixture.invalid', port: 443, secure: true }],
    }],
    tokensByHostId: { [hostId]: placeholder },
    connectionStates: {
      [hostId]: { status: 'connected', activeBaseUrl: origin, candidateBaseUrl: origin, lastError: null,
        activeEndpoint: null, apiVersion: 1, latencyMs: null, lastCheckedAt: 0, lockoutUntil: null },
    },
  });
  return { request, openEventStream, close, writeText, saveOrShareFile };
}

function openPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/artifacts" element={<ArtifactsFeatureEntry />} />
        <Route path="/sessions/:sessionId/artifacts" element={<ArtifactsFeatureEntry />} />
        <Route path="/settings" element={<SettingsFeatureEntry />} />
        <Route path="/sessions/:sessionId/settings" element={<SettingsFeatureEntry />} />
        <Route path="/usage" element={<UsageNotificationsEntry />} />
        <Route path="/notifications" element={<UsageNotificationsEntry />} />
        <Route path="/approvals" element={<h1>Approvals destination</h1>} />
        <Route path="/sessions/session-a" element={<h1>Session A destination</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

function artifact(name: string) {
  return { name, path: 'outputs/' + name, kind: 'file', size: 3, updatedAt: '2026-10-01T00:00:00Z' };
}

function mockObjectUrls() {
  const create = vi.fn((_blob: Blob) => 'blob:fixture/preview');
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  return { create, revoke };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

beforeEach(() => {
  unexpected.length = 0;
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  resetPlatformBridge();
  useHostsStore.getState().resetStoreForTesting();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.fontSize;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(unexpected).toEqual([]);
});

describe('protected artifact previews', () => {
  it.each([
    ['figure 1.png', 'image/png', 'artifact-image-preview', 'img', 'src'],
    ['report.pdf', 'application/pdf', 'artifact-pdf-preview', 'object', 'data'],
    ['clip.mp4', 'video/mp4', 'artifact-video-preview', 'video', 'src'],
  ])('loads %s through the authenticated transport and releases its Blob URL', async (name, mime, testId, tag, attr) => {
    const file = artifact(name);
    const { create, revoke } = mockObjectUrls();
    const path = sessionPath + '/artifact-files/outputs/' + encodeURIComponent(name);
    const { request, saveOrShareFile } = connect({
      ['GET ' + sessionPath]: () => json({ session: { artifactFiles: [file] } }),
      ['GET ' + path]: () => ({ ...json(null), bodyBase64: 'AQID' }),
    });
    const view = openPage(sessionPath + '/artifacts');
    fireEvent.click(await screen.findByText(name));
    const preview = await screen.findByTestId(testId);
    const media = preview.matches(tag) ? preview : preview.querySelector(tag);
    expect(media).toHaveAttribute(attr, 'blob:fixture/preview');
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: mime, size: 3 }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: origin + '/api/v1' + path, responseType: 'base64',
      headers: expect.objectContaining({ Authorization: 'Bearer ' + placeholder, 'X-AO-Expected-Host-ID': hostId }),
    }));
    if (tag === 'img') {
      fireEvent.click(screen.getByRole('button', { name: '放大图片' }));
      expect(screen.getByText('125%')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '全屏查看' }));
      expect(within(screen.getByRole('dialog')).getByRole('img')).toHaveAttribute('src', 'blob:fixture/preview');
    } else if (tag === 'object') {
      fireEvent.click(screen.getByRole('button', { name: '下载 PDF' }));
      expect(saveOrShareFile).toHaveBeenCalledWith({ filename: name, mimeType: mime, dataBase64: 'AQID' });
    } else {
      expect(media).toHaveAttribute('controls');
    }
    view.unmount();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture/preview');
  });

  it('does not allocate an object URL for requests completing after unmount in StrictMode', async () => {
    const file = artifact('late.png');
    const pending = deferred<BridgeHttpResponse>();
    const { request } = connect({ ['GET ' + sessionPath + '/artifact-files/' + file.path]: () => pending.promise });
    const { create } = mockObjectUrls();
    const api = useHostsStore.getState().getApiClientForHost(hostId)!;
    const view = render(<StrictMode><ArtifactPreviewer api={api} sessionId="session-a" artifact={file} /></StrictMode>);
    expect(request).toHaveBeenCalled();
    view.unmount();
    await act(async () => { pending.resolve({ ...json(null), bodyBase64: 'AQID' }); });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['notes.txt', '第一行\n第二行'],
    ['code.ts', 'const answer = 42;\nexport { answer };'],
    ['index.html', '<main>Fixture HTML</main>'],
    ['data.json', '{"count":2}'],
    ['summary.md', '# Summary'],
  ])('renders and copies authenticated %s from the global route', async (name, source) => {
    const file = artifact(name);
    const session = { id: 'session-a', displayName: 'Example session', artifactFiles: [file] };
    const { request, writeText } = connect({
      'GET /sessions': () => json({ sessions: [session] }),
      'GET /kept-artifacts': () => json({ sets: [] }),
      ['GET ' + sessionPath + '/artifact-files/' + file.path]: () => ({ ...json(null), bodyText: source }),
    });
    openPage('/artifacts');
    fireEvent.click(await screen.findByText(name));
    const copy = await screen.findByRole('button', { name: '复制内容' });
    if (name.endsWith('.html')) {
      const frame = screen.getByTitle(/HTML 沙箱预览/);
      expect(frame.tagName).toBe('IFRAME');
      const srcdoc = frame.getAttribute('srcdoc') ?? '';
      expect(srcdoc).toContain(source);
      expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
      expect(srcdoc).toContain("default-src 'none'");
      expect(srcdoc).toContain("connect-src 'none'");
      expect(srcdoc).toContain("form-action 'none'");
      expect(frame).toHaveAttribute('sandbox');
      expect(frame.getAttribute('sandbox')!.split(/\s+/)).not.toContain('allow-same-origin');
      expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(document.querySelector('main')).toBeNull();
    } else if (name.endsWith('.md')) {
      expect(screen.getByRole('heading', { name: 'Summary' })).toBeVisible();
    } else {
      const rows = within(screen.getByTestId('artifact-code-preview')).getAllByRole('row');
      expect(rows.length).toBe(name.endsWith('.json') ? 3 : 2);
      expect(within(rows[0]).getAllByRole('cell')[0]).toHaveTextContent('1');
      expect(within(rows[1]).getAllByRole('cell')[0]).toHaveTextContent('2');
    }
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: origin + '/api/v1' + sessionPath + '/artifact-files/' + file.path, responseType: 'text',
      headers: expect.objectContaining({ Authorization: 'Bearer ' + placeholder }),
    }));
    fireEvent.click(copy);
    await screen.findByRole('button', { name: '已复制' });
    expect(writeText).toHaveBeenCalledWith(name.endsWith('.json') ? JSON.stringify({ count: 2 }, null, 2) : source);
  });
});

const account = { id: 'work', provider: 'codex', name: 'Work account', signedIn: true };

describe('settings routes', () => {
  it('submits distinct provider-switch, conversation settings, and account requests', async () => {
    const { request } = connect({
      ['GET ' + sessionPath]: () => json({ session: { id: 'session-a', harness: 'claude' } }),
      ['GET ' + sessionPath + '/conversation']: () => json({ harness: 'claude', settings: { model: 'claude-model' } }),
      'GET /agents': () => json({ authorized: [{ id: 'claude' }, { id: 'codex', label: 'Codex' }] }),
      'GET /agents/claude/models': () => json({ models: [{ id: 'claude-model' }] }),
      'GET /agents/codex/models': () => json({ models: [
        { id: 'small', label: 'Small', isDefault: true },
        { id: 'large', label: 'Large', efforts: ['low', 'high'], defaultEffort: 'low' },
      ] }),
      'GET /agents/chat/permission-modes': () => json({ agents: [{ agent: 'codex', modes: ['default', 'auto'] }] }),
      'GET /agents/accounts': () => json({ accounts: [account] }),
      'GET /agents/accounts/sessions/session-a': () => json({ codex: 'personal' }),
      'PUT /agents/accounts/sessions/session-a': () => json({}),
      ['POST ' + sessionPath + '/provider-switch']: () => json({ status: 'switched' }),
      ['PATCH ' + sessionPath + '/conversation/settings']: (req) => json(JSON.parse(req.body!)),
    });
    openPage(sessionPath + '/settings');
    fireEvent.click(await screen.findByRole('button', { name: /Codex/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Large/ }));
    fireEvent.click(screen.getByRole('button', { name: 'high' }));
    fireEvent.click(screen.getByRole('button', { name: /智能自动/ }));
    fireEvent.click(screen.getByRole('button', { name: /应用并切换 Agent/ }));
    expect(await screen.findByRole('status')).toHaveTextContent('codex');
    const switchRequest = request.mock.calls.map(([req]) => req).find((req) => req.method === 'POST');
    expect(switchRequest?.url).toBe(origin + '/api/v1' + sessionPath + '/provider-switch');
    expect(JSON.parse(switchRequest!.body!)).toEqual({
      targetHarness: 'codex', model: 'large', effort: 'high', permissionMode: 'auto', fastMode: false,
    });

    fireEvent.click(screen.getByRole('button', { name: 'low' }));
    fireEvent.click(screen.getByRole('button', { name: /默认询问/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存会话模型与权限配置' }));
    await screen.findByText('会话模型、推理强度与权限模式已保存');
    const patch = request.mock.calls.map(([req]) => req).find((req) => req.method === 'PATCH');
    expect(patch?.url).toBe(origin + '/api/v1' + sessionPath + '/conversation/settings');
    expect(JSON.parse(patch!.body!)).toEqual({
      model: 'large', reasoningEffort: 'low', approvalMode: 'default', fastMode: false, planMode: false,
    });
    fireEvent.click(screen.getByRole('button', { name: '切至此账号' }));
    expect(await screen.findByText('当前使用')).toBeVisible();
    const put = request.mock.calls.map(([req]) => req).find((req) => req.method === 'PUT');
    expect(put?.url).toBe(origin + '/api/v1/agents/accounts/sessions/session-a');
    expect(JSON.parse(put!.body!)).toEqual({ accountId: 'work', stopTurn: false });
  });

  it.each(['web', 'harmony'] as const)('shows %s capabilities and persists editable preferences', async (platform) => {
    const { request } = connect({
      'GET /settings': () => json({ defaultSessionMode: 'chat', accountHandoff: false }),
      'PATCH /settings/account-handoff': () => json({ defaultSessionMode: 'chat', accountHandoff: true }),
      'GET /agents/readiness': () => json({ agents: [{ id: 'codex', label: 'Codex', effectiveReadiness: 'ready' }] }),
      'GET /agents': () => json({}, 404),
      'GET /agents/accounts': () => json({ accounts: [account] }),
    }, platform);
    const first = openPage('/settings');
    expect(await screen.findByText('Work account')).toBeVisible();
    expect(within(screen.getByRole('region', { name: '已安装 Agent 就绪状态' })).getByText('就绪')).toBeVisible();
    const native = platform === 'harmony';
    expect(screen.getByTestId('runtime-platform-badge')).toHaveTextContent(native ? 'HarmonyOS HAP' : 'Web Browser');
    const row = screen.getByRole('row', { name: /原生网络通道/ });
    expect(row).toHaveTextContent(native ? '已启用' : '降级');
    expect(row).toHaveTextContent(native ? 'ArkTS' : '同源');
    fireEvent.click(screen.getByRole('switch', { name: '限额自动切换账号' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '限额自动切换账号' })).toBeChecked());
    const patch = request.mock.calls.map(([req]) => req).find((req) => req.method === 'PATCH');
    expect(JSON.parse(patch!.body!)).toEqual({ enabled: true });
    fireEvent.click(screen.getByRole('button', { name: '浅色' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: '深色' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: '跟随系统' }));
    expect(useSettingsStore.getState().theme).toBe('system');
    fireEvent.click(screen.getByRole('button', { name: /5 秒/ }));
    fireEvent.click(screen.getByRole('button', { name: /大号/ }));
    first.unmount();
    openPage('/settings');
    await screen.findByText('Work account');
    expect(screen.getByRole('button', { name: /5 秒/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /大号/ })).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.style.fontSize).toBe('16px');
  });

  it('merges /api/v1/agents readiness metadata, collapses uninstalled agents, and hides unsigned device placeholders', async () => {
    connect({
      'GET /settings': () => json({ defaultSessionMode: 'chat' }),
      'GET /agents/readiness': () =>
        json({
          agents: [
            { id: 'aider', label: 'Aider', effectiveReadiness: 'not_ready', usageCount: 0 },
            { id: 'unreal-agent', label: 'Unreal Agent', effectiveReadiness: 'not_ready', usageCount: 0 },
            { id: 'deepseek-harness', label: 'DeepSeek', effectiveReadiness: 'not_ready', usageCount: 12 },
            { id: 'claude', label: 'Claude Code', effectiveReadiness: 'not_ready', usageCount: 0 },
            { id: 'codex', label: 'Codex', effectiveReadiness: 'ready', usageCount: 8 },
            { id: 'agy', label: 'Agy', effectiveReadiness: 'ready', usageCount: 25 },
          ],
        }),
      'GET /agents': () =>
        json({
          supported: [
            { id: 'aider', label: 'Aider', authStatus: 'unauthorized' },
            { id: 'claude', label: 'Claude Code', authStatus: 'unauthorized' },
            { id: 'agy', label: 'Agy', authStatus: 'authorized' },
            { id: 'codex', label: 'Codex', authStatus: 'authorized' },
            { id: 'deepseek-harness', label: 'DeepSeek', authStatus: 'unknown' },
            { id: 'unreal-agent', label: 'Unreal Agent', authStatus: 'unauthorized' },
          ],
          installed: [
            { id: 'agy', label: 'Agy', authStatus: 'authorized' },
            { id: 'codex', label: 'Codex', authStatus: 'authorized' },
            { id: 'deepseek-harness', label: 'DeepSeek', authStatus: 'unknown' },
            { id: 'unreal-agent', label: 'Unreal Agent', authStatus: 'unauthorized' },
          ],
          authorized: [
            { id: 'agy', label: 'Agy', authStatus: 'authorized' },
            { id: 'codex', label: 'Codex', authStatus: 'authorized' },
          ],
        }),
      'GET /agents/accounts': () =>
        json({
          accounts: [
            {
              id: 'device-claude',
              provider: 'claude',
              device: true,
              kind: 'subscription',
              default: true,
              signedIn: false,
              loggedIn: false,
              name: 'device-claude',
            },
            {
              id: 'device-codex',
              provider: 'codex',
              device: true,
              kind: 'subscription',
              default: true,
              signedIn: true,
              loggedIn: true,
              name: 'Codex Pro',
            },
            {
              id: 'manual-claude',
              provider: 'claude',
              device: false,
              kind: 'subscription',
              default: false,
              signedIn: false,
              loggedIn: false,
              name: 'Manual Claude',
            },
          ],
        }),
    });

    openPage('/settings');

    const agentsSection = screen.getByRole('region', { name: '已安装 Agent 就绪状态' });
    expect(await within(agentsSection).findByText('DeepSeek')).toBeVisible();

    const visibleCards = within(agentsSection).getAllByTestId(/^agent-readiness-/);
    expect(visibleCards.map((el) => el.getAttribute('data-testid'))).toEqual([
      'agent-readiness-agy',
      'agent-readiness-codex',
      'agent-readiness-deepseek-harness',
      'agent-readiness-unreal-agent',
    ]);
    expect(within(screen.getByTestId('agent-readiness-agy')).getByText('就绪')).toBeVisible();
    expect(within(screen.getByTestId('agent-readiness-codex')).getByText('就绪')).toBeVisible();
    expect(
      within(screen.getByTestId('agent-readiness-deepseek-harness')).getByText('已安装 · 独立凭据'),
    ).toBeVisible();
    expect(
      within(screen.getByTestId('agent-readiness-unreal-agent')).getByText('已安装 · 需授权'),
    ).toBeVisible();

    expect(within(agentsSection).queryByText('Aider')).toBeNull();
    expect(within(agentsSection).queryByText('Claude Code')).toBeNull();

    const toggleUninstalled = within(agentsSection).getByRole('button', {
      name: '查看其余 2 个未安装 Agent',
    });
    expect(toggleUninstalled).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleUninstalled);

    expect(within(agentsSection).getByRole('button', { name: '收起未安装 Agent' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(screen.getByTestId('agent-readiness-aider')).getByText('未安装')).toBeVisible();
    expect(within(screen.getByTestId('agent-readiness-claude')).getByText('未安装')).toBeVisible();

    fireEvent.click(within(agentsSection).getByRole('button', { name: '收起未安装 Agent' }));
    expect(within(agentsSection).queryByText('Aider')).toBeNull();

    const accountsSection = screen.getByRole('region', { name: '多账号状态' });
    expect(
      within(accountsSection).getByText(
        '仅展示 Orchestrator 托管的 Claude / Codex 订阅配额账号；DeepSeek (DSH) 与 Agy 凭据由各自客户端独立管理。',
      ),
    ).toBeVisible();
    expect(within(screen.getByTestId('agent-account-device-codex')).getByText('默认 · 已登录')).toBeVisible();
    expect(within(screen.getByTestId('agent-account-manual-claude')).getByText('未登录')).toBeVisible();
    expect(within(accountsSection).queryByTestId('agent-account-device-claude')).toBeNull();

    const togglePlaceholder = within(accountsSection).getByRole('button', {
      name: /已隐藏 1 个未登录本机占位（CLAUDE），点击展开查看/,
    });
    fireEvent.click(togglePlaceholder);

    const claudePlaceholder = within(accountsSection).getByTestId('agent-account-device-claude');
    expect(within(claudePlaceholder).getByText('默认 · 未登录')).toBeVisible();
    expect(within(claudePlaceholder).queryByText('默认 · 已登录')).toBeNull();
  });

  it('preserves legacy effectiveReadiness semantics when /api/v1/agents is unavailable', async () => {
    connect({
      'GET /settings': () => json({ defaultSessionMode: 'chat' }),
      'GET /agents/readiness': () =>
        json({
          agents: [
            { id: 'codex', label: 'Codex', effectiveReadiness: 'ready', usageCount: 4 },
            { id: 'claude', label: 'Claude', effectiveReadiness: 'not_ready', usageCount: 0 },
            { id: 'custom', label: 'Custom', effectiveReadiness: 'unknown', usageCount: 1 },
          ],
        }),
      'GET /agents': () => json({}, 503),
      'GET /agents/accounts': () => json({ accounts: [] }),
    });

    openPage('/settings');

    const agentsSection = screen.getByRole('region', { name: '已安装 Agent 就绪状态' });
    expect(await within(agentsSection).findByText('Codex')).toBeVisible();
    expect(within(screen.getByTestId('agent-readiness-codex')).getByText('就绪')).toBeVisible();

    fireEvent.click(within(agentsSection).getByRole('button', { name: '查看其余 2 个未安装 Agent' }));
    expect(within(screen.getByTestId('agent-readiness-claude')).getByText('未就绪')).toBeVisible();
    expect(within(screen.getByTestId('agent-readiness-custom')).getByText('待检测')).toBeVisible();
  });

  it('M4-A: renders Push Kit diagnostic card, handles unconfigured 1000900010 guidance, permission request, and Push Token copy', async () => {
    connect(
      {
        'GET /settings': () => json({ defaultSessionMode: 'chat' }),
        'GET /agents/readiness': () => json({ agents: [] }),
        'GET /agents': () => json({}, 404),
        'GET /agents/accounts': () => json({ accounts: [] }),
      },
      'harmony',
    );

    const writeText = vi.fn(async () => {});
    const fullToken = 'IQAAAACy0b3b_REAL_HUAWEI_PUSH_TOKEN_0123456789_XYZ987';
    let notificationEnabled = false;
    let configured = false;
    let token: string | null = null;
    let tokenPreview: string | null = null;

    const currentBridge = getPlatformBridge();
    setPlatformBridge({
      ...currentBridge,
      clipboard: { ...currentBridge.clipboard, writeText },
      push: {
        getStatus: vi.fn(async () => ({
          supported: true,
          configured,
          notificationEnabled,
          bundleName: 'com.ao.harmony',
          token,
          tokenPreview,
          errorCode: configured ? null : 'AGC_NOT_CONFIGURED',
          message: configured
            ? '已获取 Huawei Push Token，可复制到 PC Sidecar 配置文件。'
            : '当前包名 com.ao.harmony 尚未配置 AGC client_id',
          updatedAt: token ? Date.now() : null,
        })),
        requestPermission: vi.fn(async () => {
          notificationEnabled = true;
          return {
            granted: true,
            notificationEnabled: true,
            errorCode: null,
            message: '系统通知权限已授予。',
          };
        }),
        getToken: vi.fn(async () => {
          if (!configured) {
            return {
              ok: false,
              supported: true,
              configured: false,
              notificationEnabled,
              token: null,
              tokenPreview: null,
              errorCode: '1000900010',
              message: '应用身份未通过 AGC 校验（1000900010）',
              updatedAt: null,
            };
          }
          token = fullToken;
          tokenPreview = 'IQAAAACy...XYZ987';
          return {
            ok: true,
            supported: true,
            configured: true,
            notificationEnabled,
            token,
            tokenPreview,
            errorCode: null,
            message: '已成功获取 Huawei Push Token，可复制填入 PC Sidecar。',
            updatedAt: Date.now(),
          };
        }),
      },
    });

    openPage('/settings');

    const pushSection = screen.getByRole('region', { name: '离线推送（Huawei Push Kit）' });
    expect(await within(pushSection).findByTestId('push-kit-status-badge')).toHaveTextContent('待配置 AGC');
    expect(within(pushSection).getByTestId('push-notification-permission')).toHaveTextContent('未开启');
    expect(within(pushSection).getByTestId('push-kit-config-state')).toHaveTextContent('com.ao.harmony');

    // Request notification permission
    fireEvent.click(within(pushSection).getByRole('button', { name: '申请通知权限' }));
    await waitFor(() => {
      expect(within(pushSection).getByTestId('push-notification-permission')).toHaveTextContent('已开启');
    });

    // Attempt getToken before AGC setup -> structured 1000900010 guidance, zero crash
    fireEvent.click(within(pushSection).getByRole('button', { name: '获取 Push Token' }));
    expect(await within(pushSection).findByTestId('push-kit-diagnostic-message')).toHaveTextContent('1000900010');
    expect(within(pushSection).queryByTestId('push-token-box')).toBeNull();

    // Once AGC is configured, getToken displays masked preview & copies real token
    configured = true;
    fireEvent.click(within(pushSection).getByRole('button', { name: '获取 Push Token' }));
    const tokenBox = await within(pushSection).findByTestId('push-token-box');
    expect(tokenBox).toHaveTextContent('IQAAAACy...XYZ987');
    expect(within(pushSection).getByTestId('push-kit-status-badge')).toHaveTextContent('已获取 Token');

    fireEvent.click(within(tokenBox).getByRole('button', { name: '复制 Push Token' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(fullToken);
    });
    expect(within(pushSection).getByTestId('push-kit-action-notice')).toHaveTextContent('已复制到剪贴板');
  });

  it('P2-05: clears stale Push Token copy button on deterministic failure (1000900010/empty) and shows unverified warning on transient network error (1000900011)', async () => {
    connect({
      'GET /settings': () => json({ defaultSessionMode: 'chat' }),
      'GET /agents/readiness': () => json({ agents: [] }),
      'GET /agents': () => json({ agents: [] }),
      'GET /agents/accounts': () => json({ accounts: [] }),
    });

    const writeText = vi.fn(async () => {});
    const fullToken = 'IQAAAACy0b3b_VALID_TOKEN_0123456789_ABC999';
    let mode: 'valid' | 'transient' | 'invalidated' = 'valid';
    const lastUpdatedAt = 1764700000000;

    const currentBridge = getPlatformBridge();
    setPlatformBridge({
      ...currentBridge,
      clipboard: { ...currentBridge.clipboard, writeText },
      push: {
        getStatus: vi.fn(async () => {
          if (mode === 'valid') {
            return {
              supported: true,
              configured: true,
              notificationEnabled: true,
              bundleName: 'com.ao.harmony',
              token: fullToken,
              tokenPreview: 'IQAAAACy...ABC999',
              needsVerification: false,
              errorCode: null,
              message: '已获取 Huawei Push Token',
              updatedAt: lastUpdatedAt,
            };
          }
          if (mode === 'transient') {
            return {
              supported: true,
              configured: true,
              notificationEnabled: true,
              bundleName: 'com.ao.harmony',
              token: null,
              tokenPreview: 'IQAAAACy...ABC999',
              needsVerification: true,
              errorCode: '1000900011',
              message: '当前网络不可用（1000900011），上次获取的 Token 待核验。',
              updatedAt: lastUpdatedAt,
            };
          }
          return {
            supported: true,
            configured: false,
            notificationEnabled: true,
            bundleName: 'com.ao.harmony',
            token: null,
            tokenPreview: null,
            needsVerification: false,
            errorCode: '1000900010',
            message: '应用身份未通过 AGC 校验（1000900010）',
            updatedAt: null,
          };
        }),
        requestPermission: vi.fn(async () => ({
          granted: true,
          notificationEnabled: true,
          errorCode: null,
          message: '系统通知权限已开启。',
        })),
        getToken: vi.fn(async () => {
          if (mode === 'transient') {
            return {
              ok: false,
              supported: true,
              configured: true,
              notificationEnabled: true,
              token: null,
              tokenPreview: 'IQAAAACy...ABC999',
              needsVerification: true,
              errorCode: '1000900011',
              message: '当前网络不可用（1000900011），上次获取的 Token 待核验。',
              updatedAt: lastUpdatedAt,
            };
          }
          return {
            ok: false,
            supported: true,
            configured: false,
            notificationEnabled: true,
            token: null,
            tokenPreview: null,
            needsVerification: false,
            errorCode: '1000900010',
            message: '应用身份未通过 AGC 校验（1000900010）',
            updatedAt: null,
          };
        }),
      },
    });

    openPage('/settings');
    const pushSection = await screen.findByLabelText('离线推送（Huawei Push Kit）');
    await within(pushSection).findByTestId('push-token-box');
    expect(within(pushSection).getByTestId('push-kit-status-badge')).toHaveTextContent('已获取 Token');

    // 1. Transient network error (1000900011) -> hides copy button, shows "待核验" badge & unverified warning box
    mode = 'transient';
    fireEvent.click(within(pushSection).getByRole('button', { name: '获取 Push Token' }));
    await within(pushSection).findByTestId('push-token-unverified-box');
    expect(within(pushSection).queryByTestId('push-token-box')).toBeNull();
    expect(within(pushSection).getByTestId('push-kit-status-badge')).toHaveTextContent('待核验');
    expect(within(pushSection).getByTestId('push-token-unverified-box')).toHaveTextContent('IQAAAACy...ABC999');

    // 2. Deterministic AGC identity error (1000900010) -> clears cache completely, status no longer reports configured=true
    mode = 'invalidated';
    fireEvent.click(within(pushSection).getByRole('button', { name: '获取 Push Token' }));
    await waitFor(() => {
      expect(within(pushSection).getByTestId('push-kit-status-badge')).toHaveTextContent('待配置 AGC');
    });
    expect(within(pushSection).queryByTestId('push-token-box')).toBeNull();
    expect(within(pushSection).queryByTestId('push-token-unverified-box')).toBeNull();
    expect(within(pushSection).getByTestId('push-kit-config-state')).toHaveTextContent('未配置');

    // Refreshing status afterwards must NOT restore the stale token
    fireEvent.click(within(pushSection).getByRole('button', { name: '刷新状态' }));
    await waitFor(() => {
      expect(within(pushSection).getByTestId('push-kit-status-badge')).toHaveTextContent('待配置 AGC');
    });
    expect(within(pushSection).queryByTestId('push-token-box')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });
});

const usageRoutes = {
  'GET /usage/sessions': () => json({ sessions: [{ sessionId: 'older-session' }] }),
  'GET /usage/limit-windows': () => json({ logins: [] }),
};

describe('usage reports', () => {
  it('draws trend and distribution from the selected window, including out-of-order replies', async () => {
    const days: string[] = [];
    const pending = deferred<BridgeHttpResponse>();
    const period = '2026-10-01';
    connect({
      ...usageRoutes,
      'GET /usage/report': (_, url) => {
        const range = url.searchParams.get('days')!;
        days.push(range);
        if (range === '1') return pending.promise;
        return json({
          periods: [period], resolution: 'day',
          rows: [{ period, harness: 'codex', model: 'small', events: 2, inputTokens: Number(range),
            outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 3, costNanos: 500_000_000 }],
          sessions: [{ sessionId: 'session-a', title: 'Example session', tokens: 25, events: 2 }],
        });
      },
    });
    openPage('/usage');
    const trend = await screen.findByRole('img', { name: 'Token 用量趋势柱状图' });
    expect(trend.tagName).toBe('svg');
    expect(trend.querySelectorAll('rect')).toHaveLength(1);
    const distribution = screen.getByRole('img', { name: '模型 Token 占比分布图' });
    expect(distribution.tagName).toBe('svg');
    expect(distribution.querySelectorAll('rect')).toHaveLength(2);
    expect(screen.getByTestId('usage-kpi-tokens')).toHaveTextContent(/^25$/);
    expect(screen.getByTestId('usage-kpi-cost')).toHaveTextContent('$0.50');
    expect(screen.getByTestId('usage-kpi-sessions')).toHaveTextContent(/^1$/);
    fireEvent.click(screen.getByRole('button', { name: '费用' }));
    expect(screen.getByRole('img', { name: '费用趋势柱状图' })).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: '近 24 小时' }));
    fireEvent.click(screen.getByRole('tab', { name: '近 30 天' }));
    expect(await screen.findByTestId('usage-kpi-tokens')).toHaveTextContent(/^48$/);
    await act(async () => { pending.resolve(json({ rows: [], periods: [], sessions: [] })); });
    expect(screen.getByTestId('usage-kpi-tokens')).toHaveTextContent(/^48$/);
    expect(days).toEqual(['7', '1', '30']);
  });

  it.each([200, 404])('handles empty periods or missing report (HTTP %i)', async (status) => {
    connect({
      ...usageRoutes,
      'GET /usage/report': () => json({ rows: [], periods: [], sessions: [] }, status),
    });
    openPage('/usage');
    expect(await screen.findByText('暂无模型分布数据')).toBeVisible();
    expect(screen.getByTestId('usage-trend-empty')).toBeVisible();
    expect(screen.queryByRole('img', { name: /趋势柱状图/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('usage-kpi-tokens')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('usage-kpi-sessions').textContent).toBe(status === 404 ? '1' : '0');
    expect(Boolean(screen.queryByTestId('usage-unsupported-notice'))).toBe(status === 404);
  });
});

function notice(id: string, status = 'unread') {
  return { id, title: 'Notice ' + id, type: 'needs_input', sessionId: 'session-a', status };
}

describe('notification center', () => {
  it('keeps the selected filter when an earlier list response arrives late', async () => {
    const all = deferred<BridgeHttpResponse>();
    connect({
      'GET /notifications': (_, url) => url.searchParams.get('status') === 'all'
        ? all.promise
        : json({ notifications: [notice('current')], unreadCount: 1 }),
    });
    openPage('/notifications');
    fireEvent.click(screen.getByRole('tab', { name: /仅看未读/ }));
    await screen.findByText('Notice current');
    await act(async () => { all.resolve(json({ notifications: [notice('previous', 'read')], unreadCount: 0 })); });
    expect(screen.getByText('Notice current')).toBeVisible();
    expect(screen.getByTestId('notifications-unread-badge')).toHaveTextContent('1 未读');
  });

  it('marks resolved needs_input notifications as history and hides the approvals CTA', async () => {
    connect({
      'GET /notifications': () =>
        json({
          notifications: [
            {
              ...notice('resolved', 'read'),
              resolvedAt: '2026-12-01T00:00:00Z',
            },
          ],
          unreadCount: 0,
          unresolvedCount: 0,
        }),
    });
    openPage('/notifications');

    const card = await screen.findByTestId('notification-card-resolved');
    expect(within(card).getByText('已解决')).toBeVisible();
    expect(within(card).getByText(/不再计入实时待处理/)).toBeVisible();
    expect(within(card).queryByRole('button', { name: '前往审批页' })).toBeNull();
  });

  it('filters server results, marks one and all read, then refreshes the current filter from a split SSE frame', async () => {
    const items = [notice('one'), notice('two'), notice('previous', 'read')];
    const filters: string[] = [];
    const { request, openEventStream, close } = connect({
      'GET /notifications': (_, url) => {
        const filter = url.searchParams.get('status')!;
        filters.push(filter);
        const unread = items.filter((item) => item.status === 'unread');
        return json({ notifications: filter === 'unread' ? unread : items, unreadCount: unread.length });
      },
      'PATCH /notifications/one': () => {
        items[0].status = 'read';
        return json({ notification: items[0] });
      },
      'POST /notifications/read-all': () => {
        items.forEach((item) => { item.status = 'read'; });
        return json({});
      },
    });
    openPage('/notifications');
    expect(await screen.findByText('Notice previous')).toBeVisible();
    expect(screen.getByTestId('notifications-unread-badge')).toHaveTextContent('2 未读');
    expect(screen.getByRole('tab', { name: '全部通知' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: /仅看未读/ }));
    await screen.findByText('Notice one');
    expect(screen.queryByText('Notice previous')).toBeNull();
    fireEvent.click(within(screen.getByTestId('notification-card-one')).getByRole('button', { name: '标为已读' }));
    await waitFor(() => expect(screen.queryByText('Notice one')).toBeNull());
    expect(screen.getByTestId('notifications-unread-badge')).toHaveTextContent('1 未读');
    const patch = request.mock.calls.map(([req]) => req).find((req) => req.method === 'PATCH');
    expect(JSON.parse(patch!.body!)).toEqual({ status: 'read' });
    fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
    await screen.findByText('没有未读通知');
    const post = request.mock.calls.map(([req]) => req).find((req) => req.method === 'POST');
    expect(JSON.parse(post!.body!)).toEqual({});
    expect(screen.queryByTestId('notifications-unread-badge')).toBeNull();

    const [streamRequest, handlers] = openEventStream.mock.calls[0];
    expect(streamRequest.url).toBe(origin + '/api/v1/notifications/stream');
    expect(streamRequest.headers).toMatchObject({ Authorization: 'Bearer ' + placeholder, 'X-AO-Expected-Host-ID': hostId });
    items.push(notice('live', 'read'));
    items.push(notice('new'));
    act(() => {
      handlers.onChunk('event: notification\nda');
      handlers.onChunk('ta: {"id":"new"}\n\n');
    });
    expect(await screen.findByText('Notice new')).toBeVisible();
    expect(screen.queryByText('Notice live')).toBeNull();
    expect(filters).toEqual(['all', 'unread', 'unread']);
    fireEvent.click(screen.getByRole('tab', { name: '全部通知' }));
    await screen.findByText('Notice one');
    fireEvent.click(within(screen.getByTestId('notification-card-one')).getByRole('button', { name: '前往审批页' }));
    expect(screen.getByRole('heading', { name: 'Approvals destination' })).toBeVisible();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reconnects a failed stream and polls at the saved interval after an unsupported stream response', async () => {
    const items = [notice('initial', 'read')];
    const { openEventStream, request } = connect({
      'GET /notifications': () => json({ notifications: items, unreadCount: 0 }),
    });
    localStorage.setItem('ao.harmony.app-prefs.v1', JSON.stringify({ quickTunnelPollMs: 3000 }));
    openPage('/notifications');
    await screen.findByText('Notice initial');
    vi.useFakeTimers();
    const handlers = (): BridgeStreamHandlers => openEventStream.mock.calls.at(-1)![1];
    act(() => { handlers().onError({ status: 503, message: 'unavailable' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(openEventStream).toHaveBeenCalledTimes(2);
    act(() => { handlers().onError({ status: 404, message: 'unsupported' }); });
    expect(screen.getByText(/轮询回退同步/)).toBeVisible();
    items.push(notice('polled', 'read'));
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('Notice polled')).toBeVisible();
    fireEvent.click(within(screen.getByTestId('notification-card-polled')).getByRole('button', { name: '查看会话' }));
    expect(screen.getByRole('heading', { name: 'Session A destination' })).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('closes a stream whose native handle arrives after navigation away', async () => {
    const { openEventStream, close } = connect({ 'GET /notifications': () => json({ notifications: [] }) });
    const pending = deferred<{ close(): void }>();
    openEventStream.mockReturnValueOnce(pending.promise);
    const page = openPage('/notifications');
    await screen.findByText('暂无应用内通知');
    page.unmount();
    await act(async () => { pending.resolve({ close }); });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
