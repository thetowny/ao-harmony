import { NavLink, useMatch, useParams, useSearchParams } from 'react-router-dom';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from '../sessions/NoHostEmptyState';
import { SessionToastProvider } from '../sessions/SessionToast';
import { PrBoard, PrLookup } from './PrBoard';
import { PrDetail } from './PrDetail';
import { ReviewsOverview, SessionReviews } from './ReviewsPage';
import type { PrFeatureProps } from './prsUi';

export function PrsReviewsFeatureEntry() {
  const { sessionId, prNumber } = useParams();
  const globalReviews = useMatch('/reviews') !== null;
  const sessionReviews = useMatch('/sessions/:sessionId/reviews') !== null;
  const isReviews = globalReviews || sessionReviews;
  const [params] = useSearchParams();
  const hostId = useHostsStore((state) => state.activeHostId);
  const hydrated = useHostsStore((state) => state.hydrated);
  const client = useActiveApiClient();
  const scopeKey = ['ao', hostId ?? '', client?.http.baseUrl ?? '', 'prs-reviews'];

  function renderPage(props: PrFeatureProps) {
    if (sessionReviews && sessionId) return <SessionReviews {...props} key={sessionId} sessionId={sessionId} />;
    if (globalReviews) return <ReviewsOverview {...props} />;
    if (!prNumber) return <PrBoard {...props} />;

    const number = Number(prNumber);
    if (!/^\d+$/.test(prNumber) || !Number.isSafeInteger(number) || number < 1) return <p role="alert">PR 编号无效。</p>;
    const owner = params.get('sessionId');
    const url = params.get('prUrl');
    return owner ? <PrDetail {...props} sessionId={owner} number={number} url={url} />
      : <PrLookup {...props} number={number} url={url} onSelect={({ session, pr }) => (
        <PrDetail {...props} sessionId={session.id} number={number} url={pr.url} />
      )} />;
  }

  return (
    <SessionToastProvider>
      <div className="min-w-0 space-y-3" key={scopeKey.join('\n')}>
        <h1 className="text-xl font-bold">{isReviews ? 'AO 原生代码审查' : '拉取请求'}</h1>
        <nav aria-label="PR 与审查视图" className="flex flex-wrap gap-2">
          <NavLink to="/prs" className={!isReviews ? 'ao-btn-primary' : 'ao-btn-secondary'}>PR 看板</NavLink>
          <NavLink to="/reviews" className={isReviews ? 'ao-btn-primary' : 'ao-btn-secondary'}>代码审查</NavLink>
        </nav>
        <HostConnectionBanner />
        {!hydrated ? <p role="status" className="text-sm text-[var(--muted)]">正在初始化主机…</p>
          : client && hostId ? renderPage({ client, scopeKey })
          : <NoHostEmptyState description="连接主机后即可查看拉取请求和 AO 原生代码审查。" />}
      </div>
    </SessionToastProvider>
  );
}
