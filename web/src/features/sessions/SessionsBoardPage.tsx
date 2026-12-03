import {
  AlertCircle,
  ArrowLeft,
  FolderGit2,
  FolderKanban,
  GitBranch,
  Layers,
  List,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState, type TouchEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectSummary, SessionView } from '../../api';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from './NoHostEmptyState';
import { SessionActionSheet } from './SessionActionSheet';
import { SessionCard } from './SessionCard';
import { useSessionToast } from './SessionToast';
import {
  extractProjectDefaultBranch,
  formatProjectKind,
  getErrorMessage,
  matchesSearchQuery,
  matchesStatusFilter,
  sortSessions,
  summarizeProjectSessions,
  type SessionFilterStatus,
} from './sessionUtils';
import {
  useProjectDetailQuery,
  useProjectsQuery,
  useSessionsQuery,
  useSessionsRealtimeSync,
} from './useSessionsData';

interface SessionsBoardPageProps {
  lockedProjectId?: string;
}

const STATUS_TABS: { value: SessionFilterStatus; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'idle', label: '空闲' },
  { value: 'terminated', label: '已终止' },
];

export function SessionsBoardPage({ lockedProjectId }: SessionsBoardPageProps) {
  const navigate = useNavigate();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const apiClient = useActiveApiClient();
  const { pushToast } = useSessionToast();

  useSessionsRealtimeSync();

  const projectsQuery = useProjectsQuery();
  const projectDetailQuery = useProjectDetailQuery(lockedProjectId);
  const sessionsQuery = useSessionsQuery(lockedProjectId);

  const [selectedProjectId, setSelectedProjectId] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<SessionFilterStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [groupByProject, setGroupByProject] = useState(true);
  const [actionSession, setActionSession] = useState<SessionView | null>(null);
  const [pullDistance, setPullDistance] = useState(0);
  const touchStartYRef = useRef<number | null>(null);

  const projects = projectsQuery.data ?? [];
  const sessions = sessionsQuery.data ?? [];

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    return map;
  }, [projects]);

  const effectiveProjectId = lockedProjectId ?? selectedProjectId;
  const lockedProject = lockedProjectId
    ? projectDetailQuery.data ?? projectMap.get(lockedProjectId) ?? null
    : null;
  const lockedDefaultBranch = extractProjectDefaultBranch(projectDetailQuery.data);

  // Filter by project + search first so status counts reflect current project/search slice
  const baseFiltered = useMemo(() => {
    return sessions.filter((session) => {
      if (effectiveProjectId !== 'all' && session.projectId !== effectiveProjectId) {
        return false;
      }
      const projectName = projectMap.get(session.projectId)?.name;
      return matchesSearchQuery(session, searchQuery, projectName);
    });
  }, [sessions, effectiveProjectId, searchQuery, projectMap]);

  const statusCounts = useMemo(() => {
    const stats = summarizeProjectSessions(baseFiltered);
    return {
      all: stats.total,
      active: stats.active + stats.waiting,
      idle: stats.idle,
      terminated: stats.terminated,
    };
  }, [baseFiltered]);

  const visibleSessions = useMemo(() => {
    return sortSessions(baseFiltered.filter((s) => matchesStatusFilter(s, statusFilter)));
  }, [baseFiltered, statusFilter]);

  const groupedSessions = useMemo(() => {
    const groups = new Map<string, { projectId: string; projectName: string; items: SessionView[] }>();
    for (const session of visibleSessions) {
      const pid = session.projectId || 'scratch';
      let group = groups.get(pid);
      if (!group) {
        group = {
          projectId: pid,
          projectName: projectMap.get(pid)?.name || (pid === 'scratch' ? '独立会话' : pid),
          items: [],
        };
        groups.set(pid, group);
      }
      group.items.push(session);
    }
    return Array.from(groups.values());
  }, [visibleSessions, projectMap]);

  const isRefreshing = projectsQuery.isFetching || sessionsQuery.isFetching;

  const handleManualRefresh = async () => {
    try {
      await Promise.all([
        projectsQuery.refetch(),
        sessionsQuery.refetch(),
        lockedProjectId ? projectDetailQuery.refetch() : Promise.resolve(),
      ]);
      pushToast('info', '已刷新项目与会话状态');
    } catch (err) {
      pushToast('error', getErrorMessage(err, '刷新失败'));
    }
  };

  // Lightweight mobile pull-to-refresh gesture
  const handleTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (window.scrollY <= 0 && e.touches.length === 1) {
      touchStartYRef.current = e.touches[0].clientY;
    } else {
      touchStartYRef.current = null;
    }
  };

  const handleTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    if (touchStartYRef.current === null || e.touches.length !== 1) return;
    const delta = e.touches[0].clientY - touchStartYRef.current;
    if (delta > 0) {
      setPullDistance(Math.min(delta, 72));
    }
  };

  const handleTouchEnd = () => {
    if (pullDistance >= 52 && !isRefreshing) {
      void handleManualRefresh();
    }
    touchStartYRef.current = null;
    setPullDistance(0);
  };

  const handleOpenSession = (session: SessionView) => {
    navigate(`/sessions/${encodeURIComponent(session.id)}`);
  };

  const goToSpawn = () => {
    const targetProject =
      effectiveProjectId && effectiveProjectId !== 'all'
        ? `?projectId=${encodeURIComponent(effectiveProjectId)}`
        : '';
    navigate(`/spawn${targetProject}`);
  };

  if (!activeHost || !apiClient) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-bold">项目与会话</h1>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              统一管理 AO 项目看板与 Agent 会话生命周期
            </p>
          </div>
        </div>
        <NoHostEmptyState />
      </div>
    );
  }

  const projectSummaryStats = lockedProjectId ? summarizeProjectSessions(sessions) : null;
  const shouldShowGrouped =
    !lockedProjectId && effectiveProjectId === 'all' && groupByProject && groupedSessions.length > 0;

  return (
    <div
      className="space-y-3.5"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Pull-to-refresh hint */}
      {pullDistance > 16 && (
        <div
          className="flex items-center justify-center gap-1.5 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${pullDistance >= 52 ? 'animate-spin' : ''}`} />
          <span>{pullDistance >= 52 ? '松开立即刷新' : '下拉刷新会话列表'}</span>
        </div>
      )}

      {/* Top Navigation / Project Header */}
      {lockedProjectId ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => navigate('/projects')}
              className="inline-flex items-center gap-1.5 text-xs font-medium"
              style={{ color: 'var(--fg-secondary)' }}
            >
              <ArrowLeft className="h-4 w-4" />
              <span>返回项目看板</span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleManualRefresh}
                disabled={isRefreshing}
                aria-label="刷新列表"
                className="ao-btn-secondary h-8 w-8 p-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={goToSpawn}
                className="ao-btn-primary h-8 px-3 text-xs"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新建会话</span>
              </button>
            </div>
          </div>

          <section className="ao-card space-y-2.5 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="truncate text-base font-bold">
                    {lockedProject?.name || lockedProjectId}
                  </h1>
                  {lockedProject?.kind && (
                    <span
                      className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                    >
                      {formatProjectKind(lockedProject.kind)}
                    </span>
                  )}
                </div>
                {lockedProject?.path && (
                  <p className="truncate font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                    {lockedProject.path}
                  </p>
                )}
              </div>
              <FolderGit2 className="h-5 w-5 shrink-0" style={{ color: 'var(--accent)' }} />
            </div>

            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]"
              style={{ color: 'var(--fg-secondary)' }}
            >
              {lockedDefaultBranch && (
                <span className="inline-flex items-center gap-1 font-mono">
                  <GitBranch className="h-3 w-3" style={{ color: 'var(--muted)' }} />
                  <span>默认分支：{lockedDefaultBranch}</span>
                </span>
              )}
              {lockedProject?.sessionPrefix && (
                <span className="font-mono" style={{ color: 'var(--muted)' }}>
                  前缀：{lockedProject.sessionPrefix}
                </span>
              )}
              {lockedProject?.orchestratorAgent && (
                <span style={{ color: 'var(--muted)' }}>
                  协调代理：{lockedProject.orchestratorAgent}
                </span>
              )}
            </div>

            {projectSummaryStats && (
              <div className="flex flex-wrap gap-1.5 pt-0.5 text-[11px]">
                <span
                  className="rounded-full px-2.5 py-0.5 font-medium"
                  style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--fg-secondary)' }}
                >
                  共 {projectSummaryStats.total} 个会话
                </span>
                <span
                  className="rounded-full px-2.5 py-0.5 font-medium"
                  style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                >
                  进行中 {projectSummaryStats.active + projectSummaryStats.waiting}
                </span>
                <span
                  className="rounded-full px-2.5 py-0.5 font-medium"
                  style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  空闲 {projectSummaryStats.idle}
                </span>
                {projectSummaryStats.terminated > 0 && (
                  <span
                    className="rounded-full px-2.5 py-0.5 font-medium"
                    style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
                  >
                    已终止 {projectSummaryStats.terminated}
                  </span>
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* View Switcher: Sessions vs Projects */}
          <div
            className="inline-flex rounded-xl border p-0.5"
            style={{
              backgroundColor: 'var(--surface)',
              borderColor: 'var(--border)',
            }}
            role="tablist"
            aria-label="视图切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected="true"
              onClick={() => navigate('/sessions')}
              className="rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-fg)',
              }}
            >
              会话看板
            </button>
            <button
              type="button"
              role="tab"
              aria-selected="false"
              onClick={() => navigate('/projects')}
              className="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
              style={{ color: 'var(--fg-secondary)' }}
            >
              项目看板
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={isRefreshing}
              aria-label="刷新列表"
              title="刷新项目与会话"
              className="ao-btn-secondary h-9 w-9 p-0"
            >
              <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={goToSpawn}
              className="ao-btn-primary h-9 px-3 text-xs"
            >
              <Plus className="h-4 w-4" />
              <span>新建会话</span>
            </button>
          </div>
        </div>
      )}

      <HostConnectionBanner />

      {/* Search & Filters */}
      <section className="space-y-2.5">
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* Search Input */}
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
              style={{ color: 'var(--muted)' }}
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索会话名、分支、ID 或模型..."
              aria-label="搜索会话"
              className="ao-input py-2 pr-8 pl-9 text-xs"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-full p-0.5"
                style={{ color: 'var(--muted)' }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Project Selector (only on global /sessions board) */}
          {!lockedProjectId && (
            <div className="flex items-center gap-2">
              <select
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                aria-label="按项目筛选"
                className="ao-input py-2 text-xs sm:w-44"
              >
                <option value="all">全部项目（{projects.length}）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              {selectedProjectId === 'all' && (
                <button
                  type="button"
                  onClick={() => setGroupByProject((prev) => !prev)}
                  aria-label={groupByProject ? '切换为平铺列表' : '切换为按项目分组'}
                  title={groupByProject ? '当前：按项目分组' : '当前：平铺列表'}
                  className="ao-btn-secondary h-[38px] shrink-0 px-2.5 text-xs"
                >
                  {groupByProject ? (
                    <Layers className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                  ) : (
                    <List className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Status Filter Pills */}
        <div
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
          role="group"
          aria-label="按状态筛选"
        >
          {STATUS_TABS.map((tab) => {
            const active = statusFilter === tab.value;
            const count = statusCounts[tab.value];
            return (
              <button
                key={tab.value}
                type="button"
                onClick={() => setStatusFilter(tab.value)}
                aria-pressed={active}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[10px] opacity-80">{count}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Error State */}
      {sessionsQuery.isError && (
        <div
          role="alert"
          className="ao-card flex items-start justify-between gap-3 p-4 text-xs"
          style={{ borderColor: 'var(--danger)' }}
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--danger)' }} />
            <div>
              <div className="font-semibold" style={{ color: 'var(--danger)' }}>
                加载会话列表失败
              </div>
              <p className="mt-0.5" style={{ color: 'var(--fg-secondary)' }}>
                {getErrorMessage(sessionsQuery.error)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void sessionsQuery.refetch()}
            className="ao-btn-secondary shrink-0 px-2.5 py-1 text-xs"
          >
            重试
          </button>
        </div>
      )}

      {/* Initial Loading Skeleton */}
      {sessionsQuery.isLoading && (
        <div className="space-y-3" aria-label="正在加载会话">
          {[1, 2, 3].map((i) => (
            <div key={i} className="ao-card animate-pulse space-y-2.5 p-4">
              <div
                className="h-4 w-1/2 rounded-lg"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              />
              <div
                className="h-3 w-2/3 rounded-lg"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              />
            </div>
          ))}
        </div>
      )}

      {/* Empty States */}
      {!sessionsQuery.isLoading && !sessionsQuery.isError && visibleSessions.length === 0 && (
        <div className="ao-card flex flex-col items-center gap-3 px-5 py-8 text-center">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-2xl"
            style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
          >
            <FolderKanban className="h-6 w-6" />
          </div>
          {sessions.length === 0 ? (
            <>
              <div className="space-y-1">
                <h2 className="text-sm font-semibold">暂无会话</h2>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  点击下方按钮快速创建一个 Chat 或 Terminal UI 会话。
                </p>
              </div>
              <button type="button" onClick={goToSpawn} className="ao-btn-primary text-xs">
                <Plus className="h-4 w-4" />
                <span>新建会话</span>
              </button>
            </>
          ) : (
            <>
              <div className="space-y-1">
                <h2 className="text-sm font-semibold">没有匹配的会话</h2>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  尝试切换状态筛选或清空搜索关键词。
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  setSearchQuery('');
                  if (!lockedProjectId) setSelectedProjectId('all');
                }}
                className="ao-btn-secondary text-xs"
              >
                重置筛选条件
              </button>
            </>
          )}
        </div>
      )}

      {/* Grouped Session List */}
      {!sessionsQuery.isLoading && shouldShowGrouped && (
        <div className="space-y-4">
          {groupedSessions.map((group) => (
            <section key={group.projectId} className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <button
                  type="button"
                  onClick={() => navigate(`/projects/${encodeURIComponent(group.projectId)}`)}
                  className="inline-flex min-w-0 items-center gap-1.5 text-left text-xs font-semibold"
                  style={{ color: 'var(--fg-secondary)' }}
                >
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="truncate">{group.projectName}</span>
                  <span
                    className="rounded-full px-1.5 py-0.5 font-mono text-[10px]"
                    style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
                  >
                    {group.items.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    navigate(`/spawn?projectId=${encodeURIComponent(group.projectId)}`)
                  }
                  className="inline-flex items-center gap-1 text-[11px] font-medium"
                  style={{ color: 'var(--accent)' }}
                >
                  <Plus className="h-3 w-3" />
                  <span>新建</span>
                </button>
              </div>

              <div className="space-y-2.5">
                {group.items.map((session) => (
                  <SessionCard
                    key={session.id}
                    session={session}
                    projectName={group.projectName}
                    showProjectBadge={false}
                    onOpenSession={handleOpenSession}
                    onOpenActions={setActionSession}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Flat Session List */}
      {!sessionsQuery.isLoading && !shouldShowGrouped && visibleSessions.length > 0 && (
        <div className="space-y-2.5">
          {visibleSessions.map((session) => (
            <SessionCard
              key={session.id}
              session={session}
              projectName={projectMap.get(session.projectId)?.name}
              showProjectBadge={!lockedProjectId}
              onOpenSession={handleOpenSession}
              onOpenActions={setActionSession}
            />
          ))}
        </div>
      )}

      {/* Session Lifecycle Action Sheet */}
      <SessionActionSheet
        session={actionSession}
        onClose={() => setActionSession(null)}
        onOpenSession={handleOpenSession}
      />
    </div>
  );
}
