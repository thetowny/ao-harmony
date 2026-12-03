import { AOApiError, isRouteNotFoundError, type AOApiClient, type SessionView } from '../../api';

export type PrState = 'draft' | 'open' | 'merged' | 'closed';
type CiState = 'unknown' | 'pending' | 'passing' | 'failing';

interface PrCheck {
  name: string;
  status: string;
  url?: string;
}

interface PrComment {
  id: string;
  author: string;
  body: string;
}

export interface ReviewCommentLink {
  body?: string;
  file?: string;
  line?: number;
  reviewId?: string;
  url?: string;
}

interface ReviewerSummary {
  reviewerId: string;
  count: number;
  links: ReviewCommentLink[];
}

export interface PullRequest {
  number: number;
  url: string;
  state: PrState;
  title?: string;
  repo?: string;
  htmlUrl?: string;
  sourceBranch?: string;
  targetBranch?: string;
  description?: string;
  descriptionTruncated?: boolean;
  detailsObservedAt?: string | null;
  updatedAt?: string;
  ci?: { state: CiState; checks?: PrCheck[]; failingChecks?: PrCheck[] };
  mergeability?: { state: string };
  review?: {
    unresolvedThreadCount?: number | null;
    unresolvedBy?: ReviewerSummary[];
    resolvedBy?: ReviewerSummary[];
  };
  threads?: { id: string; path?: string; line?: number; resolved: boolean; comments: PrComment[] }[];
  conversation?: PrComment[];
}

type PrFact = {
  number?: number;
  url?: string;
  state?: string;
  isDraft?: boolean;
  title?: string;
  ci?: CiState;
  mergeability?: string;
  updatedAt?: string;
};

export interface PrCardData {
  session: SessionView;
  pr: PullRequest;
}

export interface ReviewRun {
  id: string;
  reviewId: string;
  prUrl: string;
  status: string;
  verdict: string;
  body: string;
  githubReviewId: string;
  harness: string;
  failureReason?: string;
  createdAt: string;
}

interface ReviewList {
  runs: ReviewRun[];
  reviews: { prUrl: string; title: string; latestRun?: ReviewRun; previousRun?: ReviewRun }[];
}

interface TriggerResult extends ReviewList {
  created: boolean;
}

export function featureUnavailable(error: unknown) {
  return isRouteNotFoundError(error) || (error instanceof AOApiError && error.status === 501);
}

export function prsApi(client: AOApiClient, sessionId: string) {
  const root = `/api/v1/sessions/${encodeURIComponent(sessionId)}`;
  const { http } = client;
  return {
    list: async () => (await http.request<{ prs: PullRequest[] }>({ path: `${root}/pr` })).prs,
    loadDetails: (pr: PullRequest) => http.request<void>({
      method: 'POST', path: `/api/v1/prs/${pr.number}/details`, body: { prUrl: pr.url }, responseType: 'void',
    }),
    reviews: () => http.request<ReviewList>({ path: `${root}/reviews` }),
    trigger: () => http.request<TriggerResult>({
      method: 'POST', path: `${root}/reviews/trigger`, body: { source: 'manual', rerun: true },
    }),
  };
}

export function isPrState(state: string | undefined): state is PrState {
  return state === 'open' || state === 'draft' || state === 'merged' || state === 'closed';
}

function sessionPrs(session: SessionView): PullRequest[] {
  return (session.prs ?? []).flatMap((fact: PrFact) => {
    if (!fact.number || !fact.url || !isPrState(fact.state)) return [];
    return [{
      number: fact.number, url: fact.url, state: fact.isDraft ? 'draft' : fact.state,
      title: fact.title, sourceBranch: session.branch, updatedAt: fact.updatedAt,
      ci: fact.ci ? { state: fact.ci } : undefined,
      mergeability: fact.mergeability ? { state: fact.mergeability } : undefined,
    }];
  });
}

export async function loadPrBoard(client: AOApiClient) {
  const lists = await Promise.all([
    client.listSessions({ active: true, kind: 'worker' }),
    client.listSessions({ active: false, kind: 'worker', prState: 'merged' }),
    client.listSessions({ active: false, kind: 'worker', prState: 'closed' }),
  ]);
  const sessions = [...new Map(lists.flatMap(({ sessions }) => sessions).map((session) => [session.id, session])).values()];
  const candidates = sessions.filter((session) => session.prs?.length);
  const cards: PrCardData[] = [];
  let unavailable = 0;

  // Bound provider summary requests when many sessions own PRs.
  for (let start = 0; start < candidates.length; start += 6) {
    const batch = candidates.slice(start, start + 6);
    const summaries = await Promise.allSettled(batch.map((session) => prsApi(client, session.id).list()));
    summaries.forEach((result, index) => {
      const session = batch[index];
      const fallback = sessionPrs(session);
      if (result.status === 'rejected') unavailable++;
      const prs = result.status === 'fulfilled' ? result.value : fallback;
      cards.push(...prs.map((pr) => ({ session, pr })));
    });
  }

  cards.sort((a, b) => (b.pr.updatedAt ?? '').localeCompare(a.pr.updatedAt ?? ''));
  return { cards, unavailable };
}

export function prCardPath({ session, pr }: PrCardData) {
  return `/prs/${pr.number}?${new URLSearchParams({ sessionId: session.id, prUrl: pr.url })}`;
}

export function prMatches(pr: PullRequest, number: number, url?: string | null) {
  return pr.number === number && (!url || pr.url === url || pr.htmlUrl === url);
}
