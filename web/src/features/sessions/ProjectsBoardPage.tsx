import {
  AlertCircle,
  AlertTriangle,
  ChevronRight,
  FolderGit2,
  FolderKanban,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectSummary, SessionView } from '../../api';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from './NoHostEmptyState';
import { useSessionToast } from './SessionToast';
import {
  formatProjectKind,
  getErrorMessage,
  summarizeProjectSessions,
} from './sessionUtils';
import {
  useProjectsQuery,
  useSessionsQuery,
  useSessionsRealtimeSync,
} from './useSessionsData';

export function ProjectsBoardPage() {
  const navigate = useNavigate();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const apiClient = useActiveApiClient();
  const { pushToast } = useSessionToast();

  useSessionsRealtimeSync();

  const projectsQuery = useProjectsQuery();
  const sessionsQuery = useSessionsQuery();
  const [searchQuery, setSearchQuery] = useState('');

  const projects = projectsQuery.data ?? [];
  const sessions = sessionsQuery.data ?? [];

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, SessionView[]>();
    for (const s of sessions) {
      const pid = s.projectId || 'scratch';
      const arr = map.get(pid) ?? [];
      arr.push(s);
      map.set(pid, arr);
    }
    return map;
  }, [sessions]);

  // Include virtual project entries if sessions reference a projectId not listed in projects
  const allProjects = useMemo(() => {
    const list: ProjectSummary[] = [...projects];
    const knownIds = new Set(projects.map((p) => p.id));
    for (const pid of sessionsByProject.keys()) {
      if (!knownIds.has(pid)) {
        list.push({
          id: pid,
          name: pid === 'scratch' ? '独立会话' : pid,
          path: '',
          kind: pid === 'scratch' ? 'scratch' : 'single_repo',
          sessionPrefix: pid,
        });
      }
    }
    return list;
  }, [projects, sessionsByProject]);

  const filteredProjects = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return allProjects;
    return allProjects.filter((p) =>
      [p.name, p.id, p.path, p.sessionPrefix, p.kind, p.orchestratorAgent].some(
        (field) => field && field.toLowerCase().includes(needle),
      ),
    );
  }, [allProjects, searchQuery]);

  const isRefreshing = projectsQuery.isFetching || sessionsQuery.isFetching;

  const handleManualRefresh = async () => {
    try {
      await Promise.all([projectsQuery.refetch(), sessionsQuery.refetch()]);
      pushToast('info', '已刷新项目列表');
    } catch (err) {
      pushToast('error', getErrorMessage(err, '刷新项目失败'));
    }
  };

  if (!activeHost || !apiClient) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-lg font-bold">项目看板</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            按项目维度查看工作区状态与关联会话摘要
          </p>
        </div>
        <NoHostEmptyState />
      </div>
    );
  }

  return (
    <div className="space-y-3.5">
      {/* Top Switcher & Quick Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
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
            aria-selected="false"
            onClick={() => navigate('/sessions')}
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
            style={{ color: 'var(--fg-secondary)' }}
          >
            会话看板
          </button>
          <button
            type="button"
            role="tab"
            aria-selected="true"
            onClick={() => navigate('/projects')}
            className="rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--accent-fg)',
            }}
          >
            项目看板
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isRefreshing}
            aria-label="刷新项目列表"
            className="ao-btn-secondary h-9 w-9 p-0"
          >
            <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => navigate('/spawn')}
            className="ao-btn-primary h-9 px-3 text-xs"
          >
            <Plus className="h-4 w-4" />
            <span>新建会话</span>
          </button>
        </div>
      </div>

      <HostConnectionBanner />

      {/* Search Projects */}
      <div className="relative">
        <Search
          className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
          style={{ color: 'var(--muted)' }}
        />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索项目名称、路径或前缀..."
          aria-label="搜索项目"
          className="ao-input py-2 pr-8 pl-9 text-xs"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            aria-label="清空项目搜索"
            className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-full p-0.5"
            style={{ color: 'var(--muted)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Error State */}
      {projectsQuery.isError && (
        <div
          role="alert"
          className="ao-card flex items-start justify-between gap-3 p-4 text-xs"
          style={{ borderColor: 'var(--danger)' }}
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--danger)' }} />
            <div>
              <div className="font-semibold" style={{ color: 'var(--danger)' }}>
                加载项目列表失败
              </div>
              <p className="mt-0.5" style={{ color: 'var(--fg-secondary)' }}>
                {getErrorMessage(projectsQuery.error)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void projectsQuery.refetch()}
            className="ao-btn-secondary shrink-0 px-2.5 py-1 text-xs"
          >
            重试
          </button>
        </div>
      )}

      {/* Loading Skeleton */}
      {projectsQuery.isLoading && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {[1, 2].map((i) => (
            <div key={i} className="ao-card animate-pulse space-y-2.5 p-4">
              <div
                className="h-4 w-1/2 rounded-lg"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              />
              <div
                className="h-3 w-3/4 rounded-lg"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!projectsQuery.isLoading && !projectsQuery.isError && filteredProjects.length === 0 && (
        <div className="ao-card flex flex-col items-center gap-3 px-5 py-8 text-center">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-2xl"
            style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
          >
            <FolderKanban className="h-6 w-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">
              {allProjects.length === 0 ? '主机暂无已配置项目' : '未找到匹配的项目'}
            </h2>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              {allProjects.length === 0
                ? '可先在 AO 主机端添加项目，或直接发起独立会话。'
                : '请调整搜索关键词重试。'}
            </p>
          </div>
          {allProjects.length === 0 ? (
            <button
              type="button"
              onClick={() => navigate('/spawn')}
              className="ao-btn-primary text-xs"
            >
              <Plus className="h-4 w-4" />
              <span>新建独立会话</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="ao-btn-secondary text-xs"
            >
              清空搜索
            </button>
          )}
        </div>
      )}

      {/* Project Cards */}
      {!projectsQuery.isLoading && filteredProjects.length > 0 && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filteredProjects.map((project) => {
            const projectSessions = sessionsByProject.get(project.id) ?? [];
            const stats = summarizeProjectSessions(projectSessions);
            const hasWarning = Boolean(project.folderMissing || project.resolveError);

            return (
              <article
                key={project.id}
                className="ao-card flex flex-col justify-between gap-3 p-4"
                data-testid={`project-card-${project.id}`}
              >
                <button
                  type="button"
                  onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}`)}
                  className="space-y-2.5 text-left"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <FolderGit2
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--accent)' }}
                        />
                        <span className="truncate text-sm font-bold">{project.name}</span>
                        <span
                          className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: 'var(--surface-elevated)',
                            color: 'var(--fg-secondary)',
                          }}
                        >
                          {formatProjectKind(project.kind)}
                        </span>
                      </div>
                      {project.path && (
                        <p
                          className="truncate font-mono text-[11px]"
                          style={{ color: 'var(--muted)' }}
                        >
                          {project.path}
                        </p>
                      )}
                    </div>
                    <ChevronRight className="h-4 w-4 shrink-0" style={{ color: 'var(--muted)' }} />
                  </div>

                  {hasWarning && (
                    <div
                      className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px]"
                      style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                    >
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        {project.resolveError || '项目目录缺失，请检查主机路径'}
                      </span>
                    </div>
                  )}

                  {/* Session Summary Pills */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span
                      className="rounded-full px-2 py-0.5 font-medium"
                      style={{
                        backgroundColor: 'var(--surface-elevated)',
                        color: 'var(--fg-secondary)',
                      }}
                    >
                      {stats.total} 个会话
                    </span>
                    {stats.active > 0 && (
                      <span
                        className="rounded-full px-2 py-0.5 font-medium"
                        style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                      >
                        进行中 {stats.active}
                      </span>
                    )}
                    {stats.waiting > 0 && (
                      <span
                        className="rounded-full px-2 py-0.5 font-medium"
                        style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
                      >
                        待审批 {stats.waiting}
                      </span>
                    )}
                    {stats.idle > 0 && (
                      <span
                        className="rounded-full px-2 py-0.5 font-medium"
                        style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        空闲 {stats.idle}
                      </span>
                    )}
                    {stats.terminated > 0 && (
                      <span
                        className="rounded-full px-2 py-0.5 font-medium"
                        style={{
                          backgroundColor: 'var(--surface-elevated)',
                          color: 'var(--muted)',
                        }}
                      >
                        已终止 {stats.terminated}
                      </span>
                    )}
                  </div>

                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px]"
                    style={{ color: 'var(--muted)' }}
                  >
                    <span>前缀: {project.sessionPrefix || project.id}</span>
                    {project.orchestratorAgent && (
                      <span>代理: {project.orchestratorAgent}</span>
                    )}
                  </div>
                </button>

                <div
                  className="flex items-center gap-2 border-t pt-2.5"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <button
                    type="button"
                    onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}`)}
                    className="ao-btn-secondary flex-1 py-1.5 text-xs"
                  >
                    查看会话
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate(`/spawn?projectId=${encodeURIComponent(project.id)}`)}
                    className="ao-btn-primary flex-1 py-1.5 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>新建会话</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
