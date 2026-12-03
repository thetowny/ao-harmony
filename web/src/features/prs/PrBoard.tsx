import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { loadPrBoard, prCardPath, prMatches, type PrCardData } from './prsApi';
import { BranchLabel, PrBadges, PR_STATES, RequestError, type PrFeatureProps } from './prsUi';

function usePrBoard({ client, scopeKey }: PrFeatureProps) {
  return useQuery({ queryKey: [...scopeKey, 'board'], queryFn: () => loadPrBoard(client), retry: false });
}

function Cards({ entries, projects }: { entries: PrCardData[]; projects?: ReadonlyMap<string, string> }) {
  return (
    <ul className="space-y-2">
      {entries.map((entry) => {
        const { pr, session } = entry;
        return <li key={`${session.id}:${pr.url}`} className="ao-card p-3">
          <Link to={prCardPath(entry)} className="block min-w-0 space-y-2 rounded-md">
            <p className="text-xs text-[var(--muted)] wrap-anywhere">
              {projects?.get(session.projectId) ?? session.projectId} · {pr.repo ? `${pr.repo} ` : ''}#{pr.number}
            </p>
            <h2 className="text-sm font-semibold wrap-anywhere">{pr.title || `PR #${pr.number}`}</h2>
            <BranchLabel pr={pr} />
            <PrBadges pr={pr} />
          </Link>
        </li>;
      })}
    </ul>
  );
}

export function PrBoard(props: PrFeatureProps) {
  const [project, setProject] = useState('');
  const [state, setState] = useState('');
  const board = usePrBoard(props);
  const projects = useQuery({
    queryKey: [...props.scopeKey, 'projects'], queryFn: props.client.listProjects, retry: false,
  });
  const cards = board.data?.cards ?? [];
  const names = new Map(projects.data?.map((entry) => [entry.id, entry.name]));
  const projectIds = [...new Set(cards.map(({ session }) => session.projectId))].sort((a, b) =>
    (names.get(a) ?? a).localeCompare(names.get(b) ?? b));
  const filtered = cards.filter((entry) => (!project || entry.session.projectId === project) && (!state || entry.pr.state === state));

  if (board.error) return <RequestError error={board.error} unavailable="当前主机未开放 PR 看板（404）。" onRetry={() => void board.refetch()} />;
  if (board.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在加载 PR…</p>;

  return <>
    <div className="grid min-w-0 grid-cols-2 gap-2">
      <label className="block min-w-0 space-y-1 text-sm">
        <span className="text-[var(--muted)]">项目</span>
        <select className="ao-input" value={project} onChange={(event) => setProject(event.target.value)}>
          <option value="">所有项目</option>
          {projectIds.map((id) => <option key={id} value={id}>{names.get(id) ?? id}</option>)}
        </select>
      </label>
      <label className="block min-w-0 space-y-1 text-sm">
        <span className="text-[var(--muted)]">PR 状态</span>
        <select className="ao-input" value={state} onChange={(event) => setState(event.target.value)}>
          <option value="">全部状态</option>
          {Object.entries(PR_STATES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {Boolean(board.data?.unavailable) && <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-[var(--warning)]" role="status">
      <span>部分 PR 摘要不可用，已显示会话中记录的信息。</span>
      <button className="ao-btn-secondary" onClick={() => void board.refetch()} disabled={board.isFetching}>重试加载摘要</button>
    </div>}
    {filtered.length ? <Cards entries={filtered} projects={names} /> : <p className="ao-card p-3 text-sm text-[var(--muted)]">没有符合筛选条件的 PR。</p>}
  </>;
}

export function PrLookup({ number, url, onSelect, ...props }: PrFeatureProps & {
  number: number;
  url?: string | null;
  onSelect: (entry: PrCardData) => React.ReactNode;
}) {
  const board = usePrBoard(props);
  if (board.error) return <RequestError error={board.error} unavailable="当前主机未开放 PR 查找（404）。" onRetry={() => void board.refetch()} />;
  if (board.isPending) return <p role="status" className="text-sm text-[var(--muted)]">正在查找 PR…</p>;

  const entries = board.data.cards.filter(({ pr }) => prMatches(pr, number, url));
  if (!entries.length) return <p role="status" className="ao-card p-3 text-sm text-[var(--muted)]">当前主机上未找到 PR #{number}。</p>;
  if (entries.length === 1) return onSelect(entries[0]);
  return <>
    <p className="text-sm text-[var(--muted)]">多个仓库或会话拥有 PR #{number}，请选择要查看的条目。</p>
    <Cards entries={entries} />
  </>;
}
