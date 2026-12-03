import { useQuery } from '@tanstack/react-query';
import { workspaceUnavailable, type workspaceApi, type WorkspaceFileEntry } from './workspaceApi';

export interface WorkspaceViewProps {
  scopeKey: readonly string[];
  api: ReturnType<typeof workspaceApi>;
}

export function useManifest({ scopeKey, api }: WorkspaceViewProps) {
  return useQuery({ queryKey: [...scopeKey, 'manifest'], queryFn: api.manifest, retry: false });
}

export function WorkspaceError({ error, unavailable, retry }: {
  error: Error;
  unavailable: string;
  retry: () => void;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-[var(--fg-secondary)]">
      <p className="min-w-0 wrap-anywhere">{workspaceUnavailable(error) ? unavailable : error.message}</p>
      <button className="ao-btn-secondary" onClick={retry}>重试</button>
    </div>
  );
}

export function StatusMark({ status, untracked, hasChanges }: {
  status?: WorkspaceFileEntry['status'];
  untracked?: boolean;
  hasChanges?: boolean;
}) {
  const marker = untracked ? ['?', '未跟踪', 'warning']
    : status === 'added' ? ['A', '新增', 'success']
    : status === 'deleted' ? ['D', '删除', 'danger']
    : status === 'renamed' ? ['R', '重命名', 'accent']
    : status === 'modified' || hasChanges ? ['M', '有变更', 'warning'] : null;
  if (!marker) return null;
  const [letter, label, color] = marker;
  return <span className="rounded px-1.5 font-mono text-xs font-semibold" title={label} aria-label={label}
    style={{ color: `var(--${color})`, background: `var(--${color}-soft)` }}>{letter}</span>;
}

export function FileSize({ size }: { size?: number }) {
  if (size === undefined) return null;
  const label = size < 1024 ? `${size} B` : size < 1024 * 1024
    ? `${(size / 1024).toFixed(1)} KiB` : `${(size / (1024 * 1024)).toFixed(1)} MiB`;
  return <span className="shrink-0 text-xs tabular-nums text-[var(--muted)]">{label}</span>;
}
