import { useQuery } from '@tanstack/react-query';
import { GitBranch } from 'lucide-react';
import { useState } from 'react';
import { AOApiError, type AOApiClient } from '../../api';
import { UnifiedDiff } from './CodeViews';
import type { DiffScope } from './workspaceApi';
import { StatusMark, WorkspaceError, useManifest, type WorkspaceViewProps } from './workspaceUi';

const SCOPES: Record<DiffScope, string> = {
  combined: '全部变更', uncommitted: '未提交', staged: '已暂存', unstaged: '未暂存',
  untracked: '未跟踪', committed: '已提交',
};

const DEFERRED_REASONS: Record<string, string> = {
  binary: '二进制文件', oversized: '文件过大', generated: '生成文件',
  long_line: '行过长', budget_exceeded: '超出预览限制',
};

export function GitDiffPage({ sessionId, client, ...props }: WorkspaceViewProps & {
  sessionId: string;
  client: AOApiClient;
}) {
  const [scope, setScope] = useState<DiffScope>('combined');
  const [selectedPath, setSelectedPath] = useState('');
  const manifest = useManifest(props);
  const session = useQuery({
    queryKey: [...props.scopeKey, 'session'],
    queryFn: () => client.getSession(sessionId),
    retry: false,
  });
  const data = manifest.data;
  const files = (scope === 'combined' ? data?.files : data?.sections?.[scope]) ?? [];
  const selected = files.find((file) => file.path === selectedPath);
  const untracked = new Set(data?.sections?.untracked?.map((file) => file.path));
  const patch = useQuery({
    queryKey: [...props.scopeKey, 'diff', scope, selectedPath, data?.workspaceVersion],
    queryFn: () => props.api.diff(selectedPath, scope, data?.workspaceVersion ?? ''),
    enabled: Boolean(data && selected && !selected.binary && !manifest.error),
    retry: false,
  });

  async function refresh() {
    const result = await manifest.refetch();
    if (selected && !selected.binary && result.isSuccess && result.data.workspaceVersion === data?.workspaceVersion) {
      await patch.refetch();
    }
  }

  return (
    <section aria-label="Git 变更" className="ao-card min-w-0 space-y-3 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <GitBranch size={16} aria-hidden="true" className="shrink-0 text-[var(--accent)]" />
          <span className="font-mono wrap-anywhere">{session.data?.branch || (session.isPending ? '正在读取分支…' : '分支未知')}</span>
        </p>
        <button className="ao-btn-secondary" disabled={manifest.isFetching || patch.isFetching}
          onClick={() => void refresh()}>刷新变更</button>
      </div>
      {manifest.error ? <WorkspaceError error={manifest.error} unavailable="Git 变更不可用（404 或当前主机未开放工作区变更）。"
        retry={() => void manifest.refetch()} /> : manifest.isPending ? (
        <p role="status" className="text-sm text-[var(--muted)]">正在加载变更…</p>
      ) : (
        <>
          <label className="block space-y-1 text-sm">
            <span className="text-[var(--muted)]">变更范围</span>
            <select className="ao-input" value={scope} onChange={(event) => {
              setScope(event.target.value as DiffScope);
              setSelectedPath('');
            }}>
              {Object.entries(SCOPES).filter(([key]) => key === 'combined' || data?.sections?.[key as Exclude<DiffScope, 'combined'>])
                .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          {(data?.truncated || data?.degraded || data?.stale) && (
            <p className="text-sm text-[var(--warning)]">变更清单可能不完整或已过期。</p>
          )}
          {files.length === 0 && <p className="text-sm text-[var(--muted)]">此范围没有变更</p>}
          <ul className="min-w-0 divide-y divide-[var(--border)]">
            {files.map((file) => (
              <li key={file.path} className="min-w-0">
                <button className="flex min-h-11 w-full items-start gap-2 rounded-lg px-2 py-2.5 text-left text-sm hover:bg-[var(--accent-soft)]"
                  aria-expanded={file.path === selectedPath} onClick={() => setSelectedPath(file.path === selectedPath ? '' : file.path)}>
                  <StatusMark status={file.status} untracked={scope === 'untracked' || (scope === 'combined' && untracked.has(file.path))} />
                  <span className="min-w-0 flex-1 font-mono wrap-anywhere">
                    {file.previousPath && <span className="text-[var(--muted)]">{file.previousPath} → </span>}{file.path}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums">
                    <span className="text-[var(--success)]">+{file.additions}</span>{' / '}
                    <span className="text-[var(--danger)]">-{file.deletions}</span>
                  </span>
                </button>
                {file.path === selectedPath && <div className="min-w-0 space-y-2 pb-3">
                  {file.binary ? <p className="text-sm text-[var(--muted)]">二进制文件没有文本差异。</p>
                    : patch.error ? <WorkspaceError error={patch.error} unavailable="当前文件的差异不可用（404）。"
                      retry={() => void (patch.error instanceof AOApiError && patch.error.status === 409 ? refresh() : patch.refetch())} />
                    : patch.isPending ? <p role="status" className="text-sm text-[var(--muted)]">正在加载差异…</p>
                    : patch.data?.groups.map((group, index) => (
                      <div className="min-w-0 space-y-2" key={`${group.repository ?? ''}-${index}`}>
                        {group.errors?.map((error, i) => <p role="alert" key={`${error.code}-${i}`} className="text-sm text-[var(--warning)] wrap-anywhere">{error.message}</p>)}
                        {group.deferred?.map((entry) => <p key={entry.path} className="text-sm text-[var(--muted)]">无法预览差异 · {DEFERRED_REASONS[entry.reason] ?? entry.reason}</p>)}
                        {(group.patch || !group.deferred?.length && !group.errors?.length) && <UnifiedDiff patch={group.patch} truncated={group.truncated} />}
                      </div>
                    ))}
                  {patch.isSuccess && !patch.data.groups.length && <p className="text-sm text-[var(--muted)]">没有文本差异</p>}
                </div>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
