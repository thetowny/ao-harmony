import { NavLink, useMatch, useParams } from 'react-router-dom';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from '../sessions/NoHostEmptyState';
import { SessionToastProvider } from '../sessions/SessionToast';
import { FileBrowser } from './FileBrowser';
import { GitDiffPage } from './GitDiffPage';
import { workspaceApi } from './workspaceApi';

export function FilesFeatureEntry() {
  const { sessionId } = useParams();
  const isDiff = useMatch('/sessions/:sessionId/diff') !== null;
  const hostId = useHostsStore((state) => state.activeHostId);
  const hydrated = useHostsStore((state) => state.hydrated);
  const client = useActiveApiClient();

  if (!sessionId) return <p role="alert">缺少会话 ID，无法打开工作区。</p>;
  const base = `/sessions/${encodeURIComponent(sessionId)}`;
  const tabClass = ({ isActive }: { isActive: boolean }) => isActive ? 'ao-btn-primary' : 'ao-btn-secondary';
  const props = client && hostId ? {
    api: workspaceApi(client.http, sessionId),
    scopeKey: ['ao', hostId, client.http.baseUrl, 'workspace', sessionId],
  } : null;

  return (
    <SessionToastProvider>
      <div className="min-w-0 space-y-3">
        <header>
          <h1 className="text-xl font-bold">工作区</h1>
          <p className="font-mono text-xs text-[var(--muted)] wrap-anywhere">{sessionId}</p>
        </header>
        <nav aria-label="工作区视图" className="flex flex-wrap gap-2">
          <NavLink to={`${base}/files`} end className={tabClass}>文件</NavLink>
          <NavLink to={`${base}/diff`} end className={tabClass}>Git 变更</NavLink>
        </nav>
        <HostConnectionBanner />
        {!hydrated ? <p role="status" className="text-sm text-[var(--muted)]">正在初始化主机…</p>
          : props && client ? (isDiff
            ? <GitDiffPage key={props.scopeKey.join('\n')} {...props} client={client} sessionId={sessionId} />
            : <FileBrowser key={props.scopeKey.join('\n')} {...props} />)
          : <NoHostEmptyState description="连接主机后即可查看会话工作区文件与 Git 变更。" />}
      </div>
    </SessionToastProvider>
  );
}
