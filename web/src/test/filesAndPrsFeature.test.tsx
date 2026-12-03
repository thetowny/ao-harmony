import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebPlatformBridge, resetPlatformBridge, setPlatformBridge, type BridgeHttpRequest } from '../bridge';
import { FilesFeatureEntry } from '../features/files';
import { parseUnifiedDiff } from '../features/files/unifiedDiff';
import { PrsReviewsFeatureEntry } from '../features/prs';
import { useHostsStore } from '../stores';

const workspace = '/api/v1/sessions/alpha-1/workspace';
const sessionPr = '/api/v1/sessions/alpha-1/pr';
const sessionReviews = '/api/v1/sessions/alpha-1/reviews';
const prUrl = 'https://example.test/alpha/pull/12';
const source = 'export const answer = 42;';
const changed = { path: 'src/main.ts', status: 'modified', size: 25, additions: 2, deletions: 1 };
const untracked = { path: 'draft.txt', status: 'added', size: 32, additions: 1, deletions: 0 };
const patch = ['diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts',
  '@@ -7,2 +7,3 @@', '---previous', '+++current', ' same', `+${'x'.repeat(2_000)}`, '\\ No newline at end of file'].join('\n');

const alphaPr = {
  number: 12, url: prUrl, htmlUrl: prUrl, title: '修复渲染问题', state: 'open', repo: 'org/alpha',
  sourceBranch: 'fix/render', targetBranch: 'main', mergeability: { state: 'mergeable' },
  ci: { state: 'passing', checks: [{ name: 'unit-tests', status: 'passed', url: 'https://example.test/checks/1' }] },
  review: { unresolvedThreadCount: 1, unresolvedBy: [{ reviewerId: 'ao', count: 1,
    links: [{ file: 'src/main.ts', line: 8, body: '建议提取常量', reviewId: 'provider-1' }] }] },
};
const betaPr = { number: 17, url: 'https://example.test/beta/pull/17', title: '升级项目文档', state: 'merged' };
const alphaSession = { id: 'alpha-1', projectId: 'alpha', displayName: 'Alpha 会话', branch: 'fix/render',
  prs: [{ number: 12, url: prUrl, state: 'open', mergeability: 'mergeable', ci: 'passing' }] };
const betaSession = { id: 'beta-1', projectId: 'beta', prs: [{ number: 17, url: betaPr.url, state: 'merged' }] };
const approved = { id: 'run-1', reviewId: 'review-1', prUrl, harness: 'codex', status: 'completed',
  verdict: 'approved', body: '审查通过', githubReviewId: 'provider-1', createdAt: '2026-11-20T08:00:00Z' };
const changes = { ...approved, id: 'run-0', reviewId: 'review-0', githubReviewId: '', verdict: 'changes_requested',
  body: '需要补充异常处理', createdAt: '2026-11-19T08:00:00Z' };
const running = { ...approved, id: 'run-2', reviewId: 'review-2', githubReviewId: '', verdict: '', status: 'running',
  body: '', createdAt: '2026-11-21T08:00:00Z' };

function reply(status: number, body?: unknown) {
  return { status, statusText: '', headers: {}, bodyText: body === undefined ? '' : JSON.stringify(body) };
}

function connectMock(missing: string[] = []) {
  let detailLoaded = false;
  let runs = [approved, changes];
  const missingRoute = () => reply(404, { code: 'ROUTE_NOT_FOUND', message: 'Not found' });
  const request = vi.fn(async (req: BridgeHttpRequest) => {
    const url = new URL(req.url);
    const path = url.pathname;
    expect(url.hostname).toBe('fixture.example.test');
    if (missing.includes(path)) return missingRoute();

    switch (path) {
      case `${workspace}/manifest`:
        return reply(200, { workspaceVersion: 'v1', files: [changed, untracked], sections: { untracked: [untracked] } });
      case `${workspace}/tree`:
        return reply(200, { entries: url.searchParams.get('path') === 'src'
          ? [{ ...changed, name: 'main.ts', type: 'file' }]
          : [{ name: 'src', path: 'src', type: 'dir' }, { ...untracked, name: 'draft.txt', type: 'file' },
            { path: 'image.png', name: 'image.png', type: 'file', binary: true, size: 2000 },
            { path: 'large.log', name: 'large.log', type: 'file', size: 2_000_000 }] });
      case `${workspace}/search`:
        return reply(200, { results: url.searchParams.get('query') === 'main.ts' ? [changed] : [] });
      case `${workspace}/file`:
        return url.searchParams.get('path') === changed.path
          ? reply(200, { ...changed, content: source, contentTruncated: false }) : missingRoute();
      case `${workspace}/diffs`:
        return reply(200, { groups: [{ patch, truncated: false, deferred: [], errors: [] }], workspaceVersion: 'v1' });
      case '/api/v1/sessions/alpha-1':
        return reply(200, { session: alphaSession });
      case '/api/v1/sessions':
        return reply(200, { sessions: url.searchParams.get('active') === 'true' ? [alphaSession]
          : url.searchParams.get('prState') === 'merged' ? [betaSession] : [] });
      case '/api/v1/projects':
        return reply(200, { projects: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }] });
      case sessionPr:
        return reply(200, { prs: [{ ...alphaPr, ...(detailLoaded ? {
          detailsObservedAt: '2026-11-21T08:00:00Z', description: '优化移动端阅读体验',
          threads: [{ id: 'thread-1', path: 'src/main.ts', line: 8, resolved: false,
            comments: [{ id: 'comment-1', body: '这里需要边界检查', author: 'qa' }] }],
        } : { detailsObservedAt: null }) }] });
      case '/api/v1/sessions/beta-1/pr':
        return reply(200, { prs: [betaPr] });
      case '/api/v1/prs/12/details':
        detailLoaded = true;
        return reply(204);
      case sessionReviews:
        return reply(200, { runs, reviews: [{ prUrl, title: alphaPr.title }] });
      case `${sessionReviews}/trigger`:
        runs = [running, ...runs];
        return reply(201, { created: true, runs, reviews: [{ prUrl, title: alphaPr.title }] });
      default:
        return missingRoute();
    }
  });
  const bridge = createWebPlatformBridge();
  bridge.transport.request = request;
  bridge.clipboard.writeText = vi.fn(async () => {});
  bridge.openExternalUrl = vi.fn(async () => {});
  setPlatformBridge(bridge);
  useHostsStore.setState({
    hydrated: true,
    activeHostId: 'fixture-host',
    hosts: [{ id: 'fixture-host', name: 'Fixture', platform: 'win32', createdAt: 0, lastConnectedAt: 0,
      endpoints: [{ kind: 'custom', host: 'fixture.example.test', secure: true, port: 443 }] }],
    tokensByHostId: { 'fixture-host': 'fixture-credential' },
    // A verified connection: production only publishes activeBaseUrl after the
    // identity probe returned this hostId.
    connectionStates: {
      'fixture-host': {
        status: 'connected',
        activeEndpoint: { kind: 'custom', host: 'fixture.example.test', secure: true, port: 443 },
        candidateBaseUrl: 'https://fixture.example.test',
        activeBaseUrl: 'https://fixture.example.test',
        latencyMs: 1,
        apiVersion: 1,
        lastCheckedAt: 0,
        lastError: null,
        lockoutUntil: null,
      },
    },
  });
  return { bridge, request };
}

function openRoute(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/sessions/:sessionId/files" element={<FilesFeatureEntry />} />
          <Route path="/sessions/:sessionId/diff" element={<FilesFeatureEntry />} />
          <Route path="/prs" element={<PrsReviewsFeatureEntry />} />
          <Route path="/prs/:prNumber" element={<PrsReviewsFeatureEntry />} />
          <Route path="/reviews" element={<PrsReviewsFeatureEntry />} />
          <Route path="/sessions/:sessionId/reviews" element={<PrsReviewsFeatureEntry />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('M2-B workspace, PR and code reviews', () => {
  beforeEach(() => {
    useHostsStore.getState().resetStoreForTesting();
    useHostsStore.setState({ hydrated: true });
  });

  afterEach(() => {
    cleanup();
    resetPlatformBridge();
  });

  it('expands and enters folders, reads highlighted source, wraps and copies through the bridge', async () => {
    const { bridge } = connectMock();
    openRoute('/sessions/alpha-1/files');
    const expand = await screen.findByRole('button', { name: '展开 src' });
    fireEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('button', { name: /main.ts.*25 B/ })).toBeInTheDocument();
    expect(await screen.findByLabelText('未跟踪')).toHaveTextContent('?');

    fireEvent.click(screen.getByRole('button', { name: 'src' }));
    expect(within(screen.getByRole('navigation', { name: '目录面包屑' })).getByRole('button', { name: 'src' })).toHaveAttribute('aria-current', 'location');
    fireEvent.click(await screen.findByRole('button', { name: /main.ts.*25 B/ }));
    const code = await screen.findByRole('region', { name: '源码' });
    expect(code.querySelector('code')).toHaveTextContent(source);
    expect(code.querySelector('code span')).toHaveTextContent('export');
    expect(code.querySelector('.m2-line-number')).toHaveTextContent('1');
    fireEvent.click(screen.getByLabelText('自动换行'));
    expect(code.querySelector('.m2-code-wrap')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
    fireEvent.click(screen.getByRole('button', { name: '复制内容' }));
    expect(bridge.clipboard.writeText).toHaveBeenNthCalledWith(1, 'src/main.ts');
    expect(bridge.clipboard.writeText).toHaveBeenNthCalledWith(2, source);
    await screen.findByText('已复制内容');

    fireEvent.click(screen.getByRole('button', { name: '关闭文件' }));
    fireEvent.click(screen.getByRole('button', { name: '工作区根目录' }));
    expect(await screen.findByRole('button', { name: /draft.txt/ })).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'main.ts' } });
    expect(await screen.findByRole('button', { name: /src\/main.ts/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /draft.txt/ })).not.toBeInTheDocument();
  });

  it('uses file metadata to skip oversized and binary downloads', async () => {
    const { request } = connectMock();
    openRoute('/sessions/alpha-1/files');
    fireEvent.click(await screen.findByRole('button', { name: /image.png/ }));
    expect(screen.getByText(/是二进制文件/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '关闭文件' }));
    fireEvent.click(screen.getByRole('button', { name: /large.log/ }));
    expect(screen.getByText(/超过 1 MiB/)).toBeVisible();
    expect(request.mock.calls.some(([req]) => new URL(req.url).pathname === `${workspace}/file`)).toBe(false);
  });

  it('parses hunk counts and treats header-like source lines as changes', () => {
    const { lines, truncated } = parseUnifiedDiff(patch);
    expect(truncated).toBe(false);
    expect(lines.map(({ kind }) => kind)).toEqual(['meta', 'meta', 'meta', 'hunk', 'delete', 'add', 'context', 'add', 'meta']);
    expect(lines[4]).toMatchObject({ oldLine: 7 });
    expect(lines[5]).toMatchObject({ newLine: 7 });
    expect(lines[6]).toMatchObject({ oldLine: 8, newLine: 8 });
    expect(parseUnifiedDiff('@@ -0,0 +4 @@\n+created\n').lines[1]).toMatchObject({ kind: 'add', newLine: 4 });
    expect(parseUnifiedDiff(' line\n'.repeat(1500)).truncated).toBe(false);
    expect(parseUnifiedDiff(' line\n'.repeat(2000)).truncated).toBe(true);
  });

  it('navigates to Git changes and renders a bounded scrollable Unified Diff', async () => {
    const { request } = connectMock();
    openRoute('/sessions/alpha-1/files');
    fireEvent.click(screen.getByRole('link', { name: 'Git 变更' }));
    expect(await screen.findByText('fix/render')).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: /src\/main.ts.*\+2.*-1/ }));
    const diff = await screen.findByRole('region', { name: 'Unified Diff' });
    expect(diff).toHaveClass('m2-code-scroll');
    expect(diff.querySelector('[data-kind="hunk"]')).toHaveTextContent('@@ -7,2 +7,3 @@');
    expect(diff.querySelector('[data-kind="delete"]')).toHaveTextContent('---previous');
    expect(diff.querySelector('[data-kind="add"]')).toHaveTextContent('+++current');
    const call = request.mock.calls.find(([req]) => new URL(req.url).pathname === `${workspace}/diffs`)?.[0];
    expect(call?.method).toBe('POST');
    expect(JSON.parse(call?.body ?? '{}')).toEqual({ scope: 'combined', paths: [changed.path],
      contextLines: 3, ignoreWhitespace: false, workspaceVersion: 'v1' });
    fireEvent.change(screen.getByLabelText('变更范围'), { target: { value: 'untracked' } });
    expect(screen.queryByRole('button', { name: /src\/main.ts/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /draft.txt/ })).toBeVisible();
  });

  it('filters PRs by project and state, loads provider details and opens an external link', async () => {
    const { request, bridge } = connectMock();
    openRoute('/prs');
    expect(await screen.findByText(alphaPr.title)).toBeVisible();
    expect(screen.getByText('CI 通过')).toBeVisible();
    expect(screen.getByText('1 条未解决评论')).toBeVisible();
    expect(screen.getByText('可合并')).toBeVisible();
    fireEvent.change(screen.getByLabelText('项目'), { target: { value: 'beta' } });
    expect(screen.getByText(betaPr.title)).toBeVisible();
    expect(screen.queryByText(alphaPr.title)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('PR 状态'), { target: { value: 'open' } });
    expect(screen.getByText('没有符合筛选条件的 PR。')).toBeVisible();
    fireEvent.change(screen.getByLabelText('项目'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('link', { name: /修复渲染问题/ }));
    expect(await screen.findByText('优化移动端阅读体验')).toBeVisible();
    expect(screen.getByText('unit-tests')).toBeVisible();
    fireEvent.click(screen.getByText('src/main.ts:8'));
    expect(screen.getByText('这里需要边界检查').closest('details')).toHaveAttribute('open');
    fireEvent.click(screen.getByRole('button', { name: '在浏览器中打开 PR' }));
    expect(bridge.openExternalUrl).toHaveBeenCalledWith(prUrl);
    const load = request.mock.calls.find(([req]) => new URL(req.url).pathname === '/api/v1/prs/12/details')?.[0];
    expect(load?.method).toBe('POST');
    expect(JSON.parse(load?.body ?? '{}')).toEqual({ prUrl });
  });

  it('opens a bare PR number deep link via the board', async () => {
    connectMock();
    openRoute('/prs/12');
    expect(await screen.findByText('优化移动端阅读体验')).toBeVisible();
  });

  it('shows native review verdicts and inline comments, and confirms before triggering a new pass', async () => {
    const { request } = connectMock();
    openRoute('/reviews');
    expect(await screen.findByRole('combobox', { name: '审查会话' })).toHaveValue('alpha-1');
    const verdict = await screen.findByText('Approved');
    fireEvent.click(verdict.closest('summary')!);
    expect(await screen.findByText('建议提取常量')).toBeVisible();
    expect(screen.getByText('src/main.ts:8')).toBeVisible();
    expect(screen.getByText('Changes Requested')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '触发新一轮审查' }));
    expect(request.mock.calls.some(([req]) => req.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '触发新一轮审查' }));
    fireEvent.click(screen.getByRole('button', { name: '确认触发' }));
    expect(await screen.findByText('已触发新一轮审查')).toBeVisible();
    expect(await screen.findByText('Running')).toBeVisible();
    const trigger = request.mock.calls.find(([req]) => req.method === 'POST')?.[0];
    expect(new URL(trigger!.url).pathname).toBe(`${sessionReviews}/trigger`);
    expect(JSON.parse(trigger?.body ?? '{}')).toEqual({ source: 'manual', rerun: true });
  });

  it('shows failure feedback and leaves review records readable when triggering returns 404', async () => {
    connectMock([`${sessionReviews}/trigger`]);
    openRoute('/sessions/alpha-1/reviews');
    fireEvent.click(await screen.findByRole('button', { name: '触发新一轮审查' }));
    fireEvent.click(screen.getByRole('button', { name: '确认触发' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('当前会话无法触发审查');
    expect(screen.getByText('Approved')).toBeVisible();
  });

  it.each(['/sessions/alpha-1/files', '/prs', '/reviews'])('shows host actions when disconnected at %s', (path) => {
    openRoute(path);
    expect(screen.getByText('尚未连接 AO 主机')).toBeVisible();
    expect(screen.getByRole('button', { name: '配对新主机' })).toBeEnabled();
  });

  it.each([
    ['/sessions/alpha-1/files', `${workspace}/tree`, '目录不可用'],
    ['/sessions/alpha-1/diff', `${workspace}/manifest`, 'Git 变更不可用'],
    ['/prs/12?sessionId=alpha-1', sessionPr, 'PR 详情不可用'],
    ['/sessions/alpha-1/reviews', sessionReviews, '审查记录不可用'],
  ])('degrades to a retryable state when %s returns 404', async (route, endpoint, message) => {
    const { request } = connectMock([endpoint]);
    openRoute(route);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(request.mock.calls.filter(([req]) => new URL(req.url).pathname === endpoint)).toHaveLength(2));
  });
});
