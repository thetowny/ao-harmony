import type { ProjectDetail, ProjectSummary, SessionView } from '../../api';

export type SessionCategory = 'active' | 'waiting' | 'idle' | 'terminated';
export type SessionFilterStatus = 'all' | 'active' | 'idle' | 'terminated';

export interface SessionStatusBadgeMeta {
  category: SessionCategory;
  label: string;
  bg: string;
  color: string;
  dot: string;
  pulse?: boolean;
  isFailed?: boolean;
}

const TERMINATED_STATUSES = new Set([
  'terminated',
  'killed',
  'exited',
  'failed',
  'error',
  'errored',
  'crashed',
  'closed',
  'done',
  'completed',
  'archived',
  'stopped',
]);

const FAILED_STATUSES = new Set(['failed', 'error', 'errored', 'crashed']);

// Normalized tokens (lowercase, whitespace/underscore/hyphen removed). Keeping
// these exact avoids treating "Awaiting review" / "Waiting on base PR" as
// waiting-input states merely because they contain the substring "waiting".
const WAITING_STATUS_KEYS = new Set([
  'waitinginput',
  'needsinput',
  'needsapproval',
  'approval',
  'pendingapproval',
  'blocked',
]);

const WAITING_DISPLAY_KEYS = new Set([
  'needsinput',
  'blocked',
  'waitinginput',
  'approval',
  'pendingapproval',
]);

const ACTIVE_STATUS_KEYS = new Set([
  'active',
  'working',
  'running',
  'streaming',
  'busy',
  'spawning',
  'starting',
  'thinking',
  'inprogress',
]);

function normalize(value?: string | null): string {
  return (value ?? '').trim().toLowerCase();
}

function normalizeKey(value?: string | null): string {
  return normalize(value).replace(/[\s_-]+/g, '');
}

export function isSessionTerminated(session: SessionView): boolean {
  if (session.isTerminated) return true;
  const status = normalize(session.status);
  const display = normalize(session.displayStatus);
  const activity = normalize(session.activity?.state);
  return (
    TERMINATED_STATUSES.has(status) ||
    TERMINATED_STATUSES.has(display) ||
    activity === 'exited'
  );
}

export function isSessionFailed(session: SessionView): boolean {
  const status = normalize(session.status);
  const display = normalize(session.displayStatus);
  return (
    FAILED_STATUSES.has(status) ||
    display.includes('fail') ||
    display.includes('error') ||
    display.includes('失败')
  );
}

export function getSessionCategory(session: SessionView): SessionCategory {
  if (isSessionTerminated(session)) {
    return 'terminated';
  }

  const activity = normalizeKey(session.activity?.state);
  const status = normalizeKey(session.status);
  const display = normalize(session.displayStatus);
  const displayKey = normalizeKey(session.displayStatus);

  if (
    WAITING_STATUS_KEYS.has(activity) ||
    WAITING_STATUS_KEYS.has(status) ||
    WAITING_DISPLAY_KEYS.has(displayKey) ||
    display.includes('审批') ||
    display.includes('需要输入')
  ) {
    return 'waiting';
  }

  if (
    ACTIVE_STATUS_KEYS.has(activity) ||
    ACTIVE_STATUS_KEYS.has(status) ||
    display.includes('working') ||
    display.includes('running') ||
    display.includes('进行')
  ) {
    return 'active';
  }

  return 'idle';
}

export function getSessionStatusMeta(session: SessionView): SessionStatusBadgeMeta {
  const category = getSessionCategory(session);
  const failed = isSessionFailed(session);

  if (category === 'terminated') {
    if (failed) {
      return {
        category,
        label: '已失败',
        bg: 'var(--danger-soft)',
        color: 'var(--danger)',
        dot: 'var(--danger)',
        isFailed: true,
      };
    }
    return {
      category,
      label: '已终止',
      bg: 'var(--surface-elevated)',
      color: 'var(--muted)',
      dot: 'var(--muted)',
    };
  }

  if (category === 'waiting') {
    return {
      category,
      label: '待确认/审批',
      bg: 'var(--warning-soft)',
      color: 'var(--warning)',
      dot: 'var(--warning)',
      pulse: true,
    };
  }

  if (category === 'active') {
    return {
      category,
      label: '进行中',
      bg: 'var(--success-soft)',
      color: 'var(--success)',
      dot: 'var(--success)',
      pulse: true,
    };
  }

  return {
    category,
    label: '空闲',
    bg: 'var(--accent-soft)',
    color: 'var(--accent)',
    dot: 'var(--accent)',
  };
}

export function matchesStatusFilter(
  session: SessionView,
  filter: SessionFilterStatus,
): boolean {
  if (filter === 'all') return true;
  const cat = getSessionCategory(session);
  if (filter === 'active') {
    return cat === 'active' || cat === 'waiting';
  }
  return cat === filter;
}

export function isOrchestratorSession(session: SessionView): boolean {
  return normalize(session.kind) === 'orchestrator';
}

export function getSessionDisplayTitle(session: SessionView): string {
  const name = session.displayName?.trim();
  if (name) return name;
  return session.id;
}

export function getSessionTimestamp(session: SessionView): number {
  const candidates = [
    session.updatedAt,
    session.lastInteractionAt,
    session.lastEventAt,
    session.activity?.lastActivityAt,
    session.createdAt,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function formatRelativeTime(iso?: string | null, now = Date.now()): string {
  if (!iso) return '未知时间';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '未知时间';

  const diffSec = Math.floor((now - ms) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;

  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function getSessionLastUpdatedLabel(session: SessionView): string {
  const iso =
    session.updatedAt ??
    session.lastInteractionAt ??
    session.lastEventAt ??
    session.activity?.lastActivityAt ??
    session.createdAt;
  return formatRelativeTime(iso);
}

const CATEGORY_ORDER: Record<SessionCategory, number> = {
  waiting: 0,
  active: 1,
  idle: 2,
  terminated: 3,
};

export function sortSessions(sessions: SessionView[]): SessionView[] {
  return [...sessions].sort((a, b) => {
    const pinDiff = Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned));
    if (pinDiff !== 0) return pinDiff;

    const catDiff = CATEGORY_ORDER[getSessionCategory(a)] - CATEGORY_ORDER[getSessionCategory(b)];
    if (catDiff !== 0) return catDiff;

    return getSessionTimestamp(b) - getSessionTimestamp(a);
  });
}

export function matchesSearchQuery(
  session: SessionView,
  query: string,
  projectName?: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const fields = [
    session.displayName,
    session.id,
    session.projectId,
    projectName,
    session.branch,
    session.issueId,
    session.model,
    session.harness,
    session.kind,
    session.mode,
  ];
  return fields.some((field) => field && field.toLowerCase().includes(needle));
}

export function formatProjectKind(kind?: string): string {
  switch (kind) {
    case 'single_repo':
      return '单仓项目';
    case 'workspace':
      return '多仓工作区';
    case 'scratch':
      return '独立会话';
    default:
      return kind || '项目';
  }
}

export function extractProjectDefaultBranch(
  project?: ProjectSummary | ProjectDetail | null,
): string | null {
  if (!project || !('config' in project) || !project.config) return null;
  const cfg = project.config;
  if (typeof cfg.defaultBranch === 'string' && cfg.defaultBranch.trim()) {
    return cfg.defaultBranch.trim();
  }
  if (typeof cfg.branch === 'string' && cfg.branch.trim()) {
    return cfg.branch.trim();
  }
  const git = cfg.git;
  if (git && typeof git === 'object') {
    const gitObj = git as Record<string, unknown>;
    if (typeof gitObj.defaultBranch === 'string' && gitObj.defaultBranch.trim()) {
      return gitObj.defaultBranch.trim();
    }
  }
  return null;
}

export interface ProjectSessionStats {
  total: number;
  active: number;
  waiting: number;
  idle: number;
  terminated: number;
  orchestrators: number;
  workers: number;
}

export function summarizeProjectSessions(sessions: SessionView[]): ProjectSessionStats {
  const stats: ProjectSessionStats = {
    total: sessions.length,
    active: 0,
    waiting: 0,
    idle: 0,
    terminated: 0,
    orchestrators: 0,
    workers: 0,
  };

  for (const s of sessions) {
    const cat = getSessionCategory(s);
    stats[cat] += 1;
    if (isOrchestratorSession(s)) {
      stats.orchestrators += 1;
    } else {
      stats.workers += 1;
    }
  }

  return stats;
}

export function getErrorMessage(err: unknown, fallback = '操作失败，请稍后重试'): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err;
  }
  return fallback;
}
