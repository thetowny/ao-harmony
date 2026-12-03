import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { assertSafeBaseUrl, type AOApiClient } from '../../api';
import { getPlatformBridge } from '../../bridge';
import { useSessionToast } from '../sessions/SessionToast';
import { featureUnavailable, type PullRequest, type PrState } from './prsApi';

export interface PrFeatureProps {
  client: AOApiClient;
  scopeKey: readonly string[];
}

export const PR_STATES: Record<PrState, string> = {
  open: '开放', draft: '草稿', merged: '已合并', closed: '已关闭',
};

const MERGE_STATES: Record<string, string> = {
  mergeable: '可合并', conflicting: '有冲突', blocked: '合并受阻', unstable: '合并状态不稳定',
};

const CI_STATES = { unknown: '状态未知', pending: '进行中', passing: '通过', failing: '失败' };

type Tone = 'accent' | 'success' | 'warning' | 'danger';

export function Badge({ children, tone }: { children: ReactNode; tone?: Tone }) {
  return <span className="inline-block rounded-md px-2 py-1 text-xs font-medium wrap-anywhere"
    style={{ color: tone ? `var(--${tone})` : 'var(--fg-secondary)', background: tone ? `var(--${tone}-soft)` : 'var(--surface-elevated)' }}>
    {children}
  </span>;
}

export function PrBadges({ pr }: { pr: PullRequest }) {
  const count = pr.review?.unresolvedThreadCount ?? (pr.threads ? pr.threads.filter((thread) => !thread.resolved).length : undefined);
  const ci = pr.ci?.state ?? 'unknown';
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge tone={pr.state === 'merged' ? 'success' : pr.state === 'open' ? 'accent' : undefined}>{PR_STATES[pr.state]}</Badge>
      <Badge tone={ci === 'passing' ? 'success' : ci === 'failing' ? 'danger' : ci === 'pending' ? 'warning' : undefined}>CI {CI_STATES[ci]}</Badge>
      {pr.state === 'open' && <Badge>{MERGE_STATES[pr.mergeability?.state ?? ''] ?? '合并状态未知'}</Badge>}
      <span className="text-xs text-[var(--muted)]">{count == null ? '未解决评论数未知' : `${count} 条未解决评论`}</span>
    </div>
  );
}

export function BranchLabel({ pr }: { pr: PullRequest }) {
  if (!pr.sourceBranch && !pr.targetBranch) return null;
  return <p className="font-mono text-xs text-[var(--fg-secondary)] wrap-anywhere">
    {pr.sourceBranch}{pr.sourceBranch && pr.targetBranch && ' → '}{pr.targetBranch}
  </p>;
}

export function RequestError({ error, unavailable, onRetry }: {
  error: Error;
  unavailable: string;
  onRetry: () => void;
}) {
  return <div role="alert" className="ao-card flex flex-wrap items-center justify-between gap-2 p-3 text-sm text-[var(--fg-secondary)]">
    <p className="min-w-0 wrap-anywhere">{featureUnavailable(error) ? unavailable : error.message}</p>
    <button className="ao-btn-secondary" onClick={onRetry}>重试</button>
  </div>;
}

function safeExternalUrl(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    assertSafeBaseUrl(url.href);
    return url.href;
  } catch {
    return null;
  }
}

export function ExternalButton({ url, children }: { url?: string; children: ReactNode }) {
  const { pushToast } = useSessionToast();
  const safeUrl = safeExternalUrl(url);
  if (!safeUrl) return null;
  return <button className="ao-btn-secondary max-w-full text-left wrap-anywhere" onClick={() => {
    void getPlatformBridge().openExternalUrl(safeUrl).catch(() => pushToast('error', '无法打开外部浏览器'));
  }}><ExternalLink size={14} aria-hidden="true" className="shrink-0" />{children}</button>;
}
