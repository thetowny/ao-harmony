import {
  ChevronRight,
  Clock,
  Cpu,
  Crown,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  MoreVertical,
  Pin,
  RotateCcw,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { SessionView } from '../../api';
import {
  getSessionDisplayTitle,
  getSessionLastUpdatedLabel,
  getSessionStatusMeta,
  isOrchestratorSession,
} from './sessionUtils';

interface SessionCardProps {
  session: SessionView;
  projectName?: string;
  showProjectBadge?: boolean;
  onOpenSession: (session: SessionView) => void;
  onOpenActions: (session: SessionView) => void;
}

export function SessionCard({
  session,
  projectName,
  showProjectBadge = false,
  onOpenSession,
  onOpenActions,
}: SessionCardProps) {
  const title = getSessionDisplayTitle(session);
  const statusMeta = getSessionStatusMeta(session);
  const orchestrator = isOrchestratorSession(session);
  const isTui = session.mode === 'tui';
  const updatedLabel = getSessionLastUpdatedLabel(session);
  const prCount = session.prs?.length ?? 0;
  const firstPr = session.prs?.[0];

  return (
    <article
      className="ao-card relative overflow-hidden transition-colors"
      style={
        session.isPinned
          ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent-soft)' }
          : undefined
      }
      data-testid={`session-card-${session.id}`}
    >
      <div className="flex items-start gap-2 p-3.5">
        <button
          type="button"
          onClick={() => onOpenSession(session)}
          className="min-w-0 flex-1 space-y-2 text-left"
          aria-label={`进入会话 ${title}`}
        >
          {/* Row 1: Title + Role + Status */}
          <div className="flex flex-wrap items-center gap-1.5">
            {session.isPinned && (
              <span
                className="inline-flex items-center"
                style={{ color: 'var(--accent)' }}
                title="已置顶"
              >
                <Pin className="h-3.5 w-3.5" />
              </span>
            )}
            <span className="truncate text-sm font-semibold">{title}</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Role badge */}
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
              style={
                orchestrator
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                  : {
                      backgroundColor: 'var(--surface-elevated)',
                      color: 'var(--fg-secondary)',
                      border: '1px solid var(--border)',
                    }
              }
            >
              {orchestrator ? (
                <Crown className="h-2.5 w-2.5" />
              ) : (
                <Cpu className="h-2.5 w-2.5" />
              )}
              <span>{orchestrator ? '协调者' : '执行者'}</span>
            </span>

            {/* Activity status pill */}
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${statusMeta.pulse ? 'animate-pulse' : ''}`}
                style={{ backgroundColor: statusMeta.dot }}
              />
              <span>{statusMeta.label}</span>
            </span>

            {/* Mode pill */}
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
              style={{
                backgroundColor: 'var(--surface-elevated)',
                color: 'var(--muted)',
              }}
            >
              {isTui ? <Terminal className="h-2.5 w-2.5" /> : <MessageSquare className="h-2.5 w-2.5" />}
              <span>{isTui ? 'TUI' : 'Chat'}</span>
            </span>

            {session.needsResume && (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>待恢复</span>
              </span>
            )}
          </div>

          {/* Row 2: Metadata chips (project, branch, model, PR) */}
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]"
            style={{ color: 'var(--muted)' }}
          >
            {showProjectBadge && (projectName || session.projectId) && (
              <span className="truncate font-medium" style={{ color: 'var(--fg-secondary)' }}>
                {projectName || session.projectId}
              </span>
            )}

            {session.branch && (
              <span className="inline-flex max-w-[180px] items-center gap-1 truncate font-mono">
                <GitBranch className="h-3 w-3 shrink-0" />
                <span className="truncate">{session.branch}</span>
              </span>
            )}

            {(session.model || session.harness) && (
              <span className="inline-flex max-w-[160px] items-center gap-1 truncate">
                <Sparkles className="h-3 w-3 shrink-0" />
                <span className="truncate">{session.model || session.harness}</span>
              </span>
            )}

            {prCount > 0 && (
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: 'var(--accent)' }}
              >
                <GitPullRequest className="h-3 w-3 shrink-0" />
                <span>
                  {prCount === 1 && firstPr?.number ? `PR #${firstPr.number}` : `${prCount} 个 PR`}
                </span>
              </span>
            )}
          </div>

          {/* Row 3: ID & Updated time */}
          <div
            className="flex items-center justify-between gap-2 pt-0.5 text-[11px]"
            style={{ color: 'var(--muted)' }}
          >
            <span className="truncate font-mono text-[10px]">
              {title !== session.id ? session.id : session.issueId ? `#${session.issueId}` : ''}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1">
              <Clock className="h-3 w-3" />
              <span>{updatedLabel}</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </button>

        {/* Actions Menu Trigger */}
        <button
          type="button"
          onClick={() => onOpenActions(session)}
          aria-label={`操作会话 ${title}`}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border transition-colors"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            borderColor: 'var(--border)',
            color: 'var(--fg-secondary)',
          }}
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </div>
    </article>
  );
}
