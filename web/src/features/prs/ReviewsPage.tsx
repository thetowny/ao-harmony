import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSessionToast } from '../sessions/SessionToast';
import { featureUnavailable, prsApi, type PullRequest, type ReviewRun } from './prsApi';
import { Badge, ExternalButton, RequestError, type PrFeatureProps } from './prsUi';

const RUN_STATES: Record<string, string> = {
  queued: 'Queued', launching: 'Launching', running: 'Running', cancelling: 'Cancelling',
  completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', superseded: 'Superseded',
};
const ACTIVE_RUNS = new Set(['queued', 'launching', 'running', 'cancelling']);

function reviewBadge(run: ReviewRun) {
  if (run.status === 'completed' && run.verdict === 'approved') return <Badge tone="success">Approved</Badge>;
  if (run.status === 'completed' && run.verdict === 'changes_requested') return <Badge tone="danger">Changes Requested</Badge>;
  const tone = ACTIVE_RUNS.has(run.status) ? 'accent' : run.status === 'failed' ? 'danger' : undefined;
  return <Badge tone={tone}>{RUN_STATES[run.status] ?? run.status}</Badge>;
}

function ReviewCard({ run, title, pr }: { run: ReviewRun; title?: string; pr?: PullRequest }) {
  const inline = [...(pr?.review?.unresolvedBy ?? []), ...(pr?.review?.resolvedBy ?? [])]
    .flatMap((reviewer) => reviewer.links ?? [])
    .filter((comment) => comment.reviewId && (comment.reviewId === run.githubReviewId || comment.reviewId === run.reviewId));
  const date = new Date(run.createdAt);

  return <details className="ao-card min-w-0 px-3">
    <summary className="cursor-pointer py-3 text-sm font-medium wrap-anywhere">
      {title || pr?.title || run.harness || run.id}{' '}{reviewBadge(run)}
      {!Number.isNaN(date.getTime()) && <time dateTime={run.createdAt} className="mt-1 block text-xs font-normal text-[var(--muted)]">
        {date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}
      </time>}
    </summary>
    <div className="min-w-0 space-y-2 pb-3">
      {run.body && <p className="text-sm whitespace-pre-wrap wrap-anywhere">{run.body}</p>}
      {run.failureReason && <p className="text-sm text-[var(--warning)] wrap-anywhere">运行失败 · {run.failureReason}</p>}
      {inline.length ? <ul aria-label="内联评审意见" className="space-y-2">
        {inline.map((comment, index) => <li key={`${comment.url ?? ''}-${index}`} className="ao-card-elevated space-y-2 p-2">
          {comment.file && <p className="font-mono text-xs wrap-anywhere">{comment.file}{comment.line ? `:${comment.line}` : ''}</p>}
          {comment.body && <p className="text-sm whitespace-pre-wrap wrap-anywhere">{comment.body}</p>}
          <ExternalButton url={comment.url}>查看原始评论</ExternalButton>
        </li>)}
      </ul> : <p className="text-sm text-[var(--muted)]">此记录暂无内联评审意见</p>}
    </div>
  </details>;
}

export function SessionReviews({ client, scopeKey, sessionId }: PrFeatureProps & { sessionId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useSessionToast();
  const [confirm, setConfirm] = useState(false);
  const api = prsApi(client, sessionId);
  const key = [...scopeKey, 'reviews', sessionId];
  const reviews = useQuery({
    queryKey: key,
    queryFn: api.reviews,
    retry: false,
    refetchInterval: (query) => query.state.data?.runs?.some((run) => ACTIVE_RUNS.has(run.status)) ? 5_000 : false,
  });
  const prs = useQuery({
    queryKey: [...scopeKey, 'session-prs', sessionId], queryFn: api.list, retry: false,
    enabled: Boolean(reviews.data?.runs?.some((run) => run.status === 'completed' && (run.githubReviewId || run.reviewId))),
  });
  const trigger = useMutation({
    mutationFn: api.trigger,
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      void queryClient.invalidateQueries({ queryKey: key });
      void queryClient.invalidateQueries({ queryKey: [...scopeKey, 'session-prs', sessionId] });
    },
  });

  function startReview() {
    if (trigger.isPending) return;
    trigger.mutate(undefined, {
      onSuccess: (result) => {
        setConfirm(false);
        pushToast('success', result.created ? '已触发新一轮审查' : '已复用进行中的审查');
      },
      onError: (error) => pushToast('error', featureUnavailable(error) ? '当前会话无法触发审查（404 或功能不可用）' : `触发审查失败：${error.message}`),
    });
  }

  if (reviews.error && !reviews.data) return <RequestError error={reviews.error} unavailable="审查记录不可用（404 或当前主机未开放原生代码审查）。"
    onRetry={() => void reviews.refetch()} />;
  if (reviews.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在加载审查记录…</p>;

  const runs = [...(reviews.data?.runs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const states = new Map(reviews.data?.reviews?.map((review) => [review.prUrl, review]));

  return <section aria-label="会话审查记录" className="min-w-0 space-y-2">
    <div className="ao-card flex flex-wrap items-center justify-between gap-2 p-3">
      <p className="min-w-0 font-mono text-xs text-[var(--muted)] wrap-anywhere">{sessionId}</p>
      <button type="button" className="ao-btn-primary" aria-expanded={confirm} disabled={confirm}
        onClick={() => setConfirm(true)}>触发新一轮审查</button>
    </div>
    {confirm && <div role="group" aria-label="确认触发审查" className="ao-card space-y-2 p-3">
      <p className="text-sm">为此会话中符合条件的 PR 触发新一轮审查？</p>
      <div className="flex flex-wrap gap-2">
        <button className="ao-btn-primary" disabled={trigger.isPending} onClick={startReview}>
          {trigger.isPending ? '正在触发…' : '确认触发'}
        </button>
        <button className="ao-btn-secondary" disabled={trigger.isPending} onClick={() => setConfirm(false)}>取消</button>
      </div>
    </div>}
    {reviews.error && <RequestError error={reviews.error} unavailable="审查记录暂时无法刷新（404）。" onRetry={() => void reviews.refetch()} />}
    {prs.error && <p role="status" className="text-sm text-[var(--muted)]">暂时无法加载关联 PR 的内联意见。</p>}
    {runs.length ? <ul className="space-y-2">
      {runs.map((run) => <li key={run.id}>
        <ReviewCard run={run} title={states.get(run.prUrl)?.title}
          pr={prs.data?.find((pr) => pr.url === run.prUrl || pr.htmlUrl === run.prUrl)} />
      </li>)}
    </ul> : <p className="ao-card p-3 text-sm text-[var(--muted)]">此会话暂无审查记录</p>}
  </section>;
}

export function ReviewsOverview(props: PrFeatureProps) {
  const navigate = useNavigate();
  const workers = useQuery({
    queryKey: [...props.scopeKey, 'workers'],
    queryFn: () => props.client.listSessions({ active: true, kind: 'worker' }),
    retry: false,
  });
  if (workers.error) return <RequestError error={workers.error} unavailable="当前主机未开放会话列表（404）。"
    onRetry={() => void workers.refetch()} />;
  if (workers.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在加载可审查会话…</p>;

  const sessions = workers.data.sessions;
  const current = sessions.find((session) => session.prs?.length) ?? sessions[0];
  if (!current) return <p className="ao-card p-3 text-sm text-[var(--muted)]">此主机暂无活跃工作会话</p>;

  return <>
    <label className="block space-y-1 text-sm">
      <span className="text-[var(--muted)]">审查会话</span>
      <select className="ao-input" value={current.id} onChange={(event) => navigate(`/sessions/${encodeURIComponent(event.target.value)}/reviews`)}>
        {sessions.map((session) => <option key={session.id} value={session.id}>{session.displayName || session.id}</option>)}
      </select>
    </label>
    <SessionReviews {...props} key={current.id} sessionId={current.id} />
  </>;
}
