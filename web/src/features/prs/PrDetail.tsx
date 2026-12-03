import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { featureUnavailable, prMatches, prsApi, type PullRequest } from './prsApi';
import { Badge, BranchLabel, ExternalButton, PrBadges, RequestError, type PrFeatureProps } from './prsUi';

const CHECK_STATUS: Record<string, string> = {
  queued: '排队中', in_progress: '进行中', passed: '通过', failed: '失败',
  skipped: '已跳过', cancelled: '已取消', unknown: '状态未知',
};

function CiChecks({ pr }: { pr: PullRequest }) {
  const checks = new Map((pr.ci?.failingChecks ?? []).map((check) => [check.name, check]));
  for (const check of pr.ci?.checks ?? []) checks.set(check.name, check);

  return <section className="ao-card min-w-0 space-y-2 p-3">
    <h2 className="text-sm font-semibold">CI Checks</h2>
    {checks.size ? <ul className="divide-y divide-[var(--border)]">
      {[...checks.values()].map((check) => <li key={check.name} className="flex flex-wrap items-center gap-2 py-2">
        <span className="min-w-0 flex-1 text-sm wrap-anywhere">{check.name}</span>
        <Badge tone={check.status === 'passed' ? 'success' : check.status === 'failed' ? 'danger' : undefined}>
          {CHECK_STATUS[check.status] ?? check.status}
        </Badge>
        <ExternalButton url={check.url}>查看检查</ExternalButton>
      </li>)}
    </ul> : <p className="text-sm text-[var(--muted)]">暂无 CI 检查记录</p>}
  </section>;
}

function Comments({ comments }: { comments: NonNullable<PullRequest['conversation']> }) {
  return <ul className="divide-y divide-[var(--border)]">
    {comments.map((comment) => <li key={comment.id} className="space-y-1 py-2">
      <p className="text-xs font-semibold text-[var(--fg-secondary)] wrap-anywhere">{comment.author}</p>
      <p className="text-sm whitespace-pre-wrap wrap-anywhere">{comment.body}</p>
    </li>)}
  </ul>;
}

function PrComments({ pr }: { pr: PullRequest }) {
  return <section className="ao-card min-w-0 space-y-2 p-3">
    <h2 className="text-sm font-semibold">评论线程</h2>
    {pr.threads?.map((thread) => <details key={thread.id} className="ao-card-elevated min-w-0 px-3">
      <summary className="cursor-pointer py-2.5 text-sm wrap-anywhere">
        {thread.path ? <span className="font-mono">{thread.path}{thread.line ? `:${thread.line}` : ''}</span> : '讨论线程'}
        {' '}
        <Badge tone={thread.resolved ? 'success' : 'warning'}>{thread.resolved ? '已解决' : '未解决'}</Badge>
      </summary>
      <Comments comments={thread.comments} />
    </details>)}
    {Boolean(pr.conversation?.length) && <Comments comments={pr.conversation ?? []} />}
    {!pr.threads?.length && !pr.conversation?.length && <p className="text-sm text-[var(--muted)]">暂无评论</p>}
  </section>;
}

export function PrDetail({ client, scopeKey, sessionId, number, url }: PrFeatureProps & {
  sessionId: string;
  number: number;
  url?: string | null;
}) {
  const api = prsApi(client, sessionId);
  const list = useQuery({ queryKey: [...scopeKey, 'session-prs', sessionId], queryFn: api.list, retry: false });
  const matches = list.data?.filter((pr) => prMatches(pr, number, url)) ?? [];
  const summary = matches.length === 1 ? matches[0] : undefined;
  const needsDetails = summary && (summary.detailsObservedAt === null || (summary.detailsObservedAt === undefined
    && summary.description === undefined && summary.threads === undefined && summary.conversation === undefined));
  const details = useQuery({
    queryKey: [...scopeKey, 'details', sessionId, summary?.url],
    queryFn: async () => {
      if (!summary) return null;
      await api.loadDetails(summary);
      return (await api.list()).find((item) => prMatches(item, number, summary.url)) ?? null;
    },
    enabled: Boolean(needsDetails),
    retry: false,
  });
  const pr = needsDetails ? details.data ?? summary : summary;

  return <>
    <Link to="/prs" className="ao-btn-secondary self-start">返回 PR 看板</Link>
    {list.error ? <RequestError error={list.error} unavailable="PR 详情不可用（404 或当前主机未开放 PR 接口）。" onRetry={() => void list.refetch()} />
      : list.isPending ? <p role="status" className="text-sm text-[var(--muted)]">正在加载 PR…</p>
      : !pr ? <div className="ao-card space-y-2 p-3 text-sm text-[var(--muted)]" role="status">
        {matches.length > 1 ? <>
          <p>当前会话有多个同号 PR，请选择仓库。</p>
          {matches.map((item) => <Link key={item.url} className="block text-[var(--accent)] wrap-anywhere"
            to={`/prs/${number}?${new URLSearchParams({ sessionId, prUrl: item.url })}`}>{item.repo || item.url}</Link>)}
        </> : <p>此会话中未找到 PR #{number}。</p>}
      </div> : <>
        <section className="ao-card min-w-0 space-y-2 p-3">
          <p className="text-xs text-[var(--muted)] wrap-anywhere">{pr.repo ? `${pr.repo} ` : ''}#{pr.number}</p>
          <h2 className="font-semibold wrap-anywhere">{pr.title || `PR #${number}`}</h2>
          <BranchLabel pr={pr} />
          <PrBadges pr={pr} />
          <div className="flex flex-wrap gap-2">
            <ExternalButton url={pr.htmlUrl || pr.url}>在浏览器中打开 PR</ExternalButton>
            <Link className="ao-btn-secondary" to={`/sessions/${encodeURIComponent(sessionId)}/reviews`}>会话审查</Link>
          </div>
        </section>
        {needsDetails && details.isPending ? <p role="status" className="text-sm text-[var(--muted)]">正在从代码托管平台加载详情…</p>
          : details.error && <RequestError error={details.error} unavailable="当前主机未提供 PR 描述和评论详情（404）。"
            onRetry={() => void details.refetch()} />}
        <section className="ao-card min-w-0 space-y-2 p-3">
          <h2 className="text-sm font-semibold">描述</h2>
          {pr.description ? <p className="text-sm whitespace-pre-wrap wrap-anywhere">{pr.description}</p>
            : <p className="text-sm text-[var(--muted)]">{details.error && featureUnavailable(details.error) ? '描述不可用' : '暂无描述'}</p>}
          {pr.descriptionTruncated && <p className="text-sm text-[var(--warning)]">描述已截断</p>}
        </section>
        <CiChecks pr={pr} />
        <PrComments pr={pr} />
      </>}
  </>;
}
