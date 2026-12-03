import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileEdit,
  ListChecks,
  Loader2,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import type { ConversationActivity } from '../../api';
import { formatShortTime } from './chatHelpers';

interface ActivityBlockProps {
  activity: ConversationActivity;
  compact?: boolean;
}

interface ActivityGroupBlockProps {
  activities: ConversationActivity[];
}

function getGroupKindLabel(kind?: string): string {
  switch ((kind || '').toLowerCase()) {
    case 'command':
      return '命令';
    case 'mcp_tool':
    case 'ao_action':
      return '工具';
    case 'file_change':
      return '文件';
    case 'reasoning':
      return '思考';
    case 'plan':
      return '计划';
    case 'usage':
      return '用量';
    case 'error':
      return '异常';
    case 'system':
      return '系统';
    default:
      return '活动';
  }
}

function getKindMeta(kind?: string): { label: string; icon: typeof Wrench } {
  switch ((kind || '').toLowerCase()) {
    case 'command':
      return { label: '命令执行', icon: Terminal };
    case 'file_change':
      return { label: '文件变更', icon: FileEdit };
    case 'reasoning':
      return { label: '思考过程', icon: Brain };
    case 'plan':
      return { label: '执行计划', icon: ListChecks };
    case 'mcp_tool':
    case 'ao_action':
      return { label: '工具调用', icon: Wrench };
    case 'error':
      return { label: '运行异常', icon: AlertCircle };
    case 'usage':
      return { label: '用量统计', icon: Cpu };
    case 'approval':
      return { label: '权限审批', icon: CheckCircle2 };
    case 'user_input':
      return { label: '用户答复', icon: CheckCircle2 };
    default:
      return { label: kind || '活动', icon: Wrench };
  }
}

function getStatusVisual(status?: string): {
  label: string;
  color: string;
  spinning?: boolean;
  icon: typeof CheckCircle2;
} {
  switch ((status || '').toLowerCase()) {
    case 'running':
    case 'pending':
      return { label: '执行中', color: 'var(--accent)', spinning: true, icon: Loader2 };
    case 'failed':
      return { label: '失败', color: 'var(--danger)', icon: XCircle };
    case 'cancelled':
      return { label: '已取消', color: 'var(--muted)', icon: XCircle };
    default:
      return { label: '已完成', color: 'var(--success)', icon: CheckCircle2 };
  }
}

export function ActivityBlock({ activity, compact = false }: ActivityBlockProps) {
  const isError = activity.activityKind === 'error' || activity.status === 'failed';
  const [expanded, setExpanded] = useState(isError);

  const kindMeta = getKindMeta(activity.activityKind);
  const statusVis = getStatusVisual(activity.status);
  const KindIcon = kindMeta.icon;
  const StatusIcon = statusVis.icon;

  const detailObj =
    activity.detail && typeof activity.detail === 'object' ? activity.detail : null;
  const hasDetail = Boolean(detailObj && Object.keys(detailObj).length > 0);

  let detailText = '';
  if (detailObj) {
    const primaryText =
      (typeof detailObj.output === 'string' && detailObj.output) ||
      (typeof detailObj.text === 'string' && detailObj.text) ||
      (typeof detailObj.command === 'string' && detailObj.command) ||
      (typeof detailObj.error === 'string' && detailObj.error) ||
      '';
    if (primaryText && Object.keys(detailObj).length === 1) {
      detailText = primaryText;
    } else {
      try {
        detailText = JSON.stringify(detailObj, null, 2);
      } catch {
        detailText = primaryText;
      }
    }
  }

  return (
    <div
      data-testid={`activity-block-${activity.id}`}
      className={compact ? 'rounded-lg text-xs' : 'rounded-xl border text-xs transition-colors'}
      style={
        compact
          ? { backgroundColor: 'transparent' }
          : {
              backgroundColor: isError ? 'var(--danger-soft)' : 'var(--surface-elevated)',
              borderColor: isError ? 'rgba(239, 68, 68, 0.3)' : 'var(--border)',
            }
      }
    >
      <button
        type="button"
        onClick={() => hasDetail && setExpanded((prev) => !prev)}
        disabled={!hasDetail}
        aria-expanded={hasDetail ? expanded : undefined}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left disabled:cursor-default"
      >
        <KindIcon
          className="h-3.5 w-3.5 shrink-0"
          style={{ color: isError ? 'var(--danger)' : 'var(--muted)' }}
        />
        <span
          className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium"
          style={{
            backgroundColor: 'var(--surface)',
            color: isError ? 'var(--danger)' : 'var(--fg-secondary)',
          }}
        >
          {kindMeta.label}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-medium"
          style={{ color: isError ? 'var(--danger)' : 'var(--fg-secondary)' }}
        >
          {activity.summary || kindMeta.label}
        </span>
        <StatusIcon
          className={`h-3.5 w-3.5 shrink-0 ${statusVis.spinning ? 'animate-spin' : ''}`}
          style={{ color: statusVis.color }}
        />
        {activity.createdAt && (
          <span className="hidden shrink-0 text-[10px] sm:inline" style={{ color: 'var(--muted)' }}>
            {formatShortTime(activity.createdAt)}
          </span>
        )}
        {hasDetail && (
          <span className="shrink-0" style={{ color: 'var(--muted)' }}>
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        )}
      </button>

      {expanded && hasDetail && (
        <div
          className="border-t px-2.5 py-1.5"
          style={{ borderColor: 'var(--border)' }}
        >
          <pre
            className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed"
            style={{ color: 'var(--fg-secondary)' }}
          >
            {detailText}
          </pre>
        </div>
      )}
    </div>
  );
}

/**
 * Collapsible compact row for a run of adjacent non-interactive activities.
 * Closed by default: running shows the latest tool summary + spinner; failures
 * show a red count; successful runs show the count and type breakdown.
 */
export function ActivityGroupBlock({ activities }: ActivityGroupBlockProps) {
  const [expanded, setExpanded] = useState(false);
  if (activities.length === 0) {
    return null;
  }

  const running = activities.some((activity) => {
    const status = (activity.status || '').toLowerCase();
    return status === 'running' || status === 'pending';
  });
  const failedCount = activities.filter((activity) => {
    const status = (activity.status || '').toLowerCase();
    return status === 'failed' || (activity.activityKind || '').toLowerCase() === 'error';
  }).length;
  const latest = activities[activities.length - 1];
  const latestSummary = latest.summary || getKindMeta(latest.activityKind).label;

  const typeCounts = new Map<string, number>();
  for (const activity of activities) {
    const label = getGroupKindLabel(activity.activityKind);
    typeCounts.set(label, (typeCounts.get(label) || 0) + 1);
  }
  const typeSummary = Array.from(typeCounts.entries())
    .map(([label, count]) => `${label}×${count}`)
    .join('、');

  const firstId = activities[0].id || String(activities[0].sequence);
  const outerBorder = failedCount > 0 ? 'rgba(239, 68, 68, 0.3)' : 'var(--border)';
  const statusColor = running
    ? 'var(--accent)'
    : failedCount > 0
      ? 'var(--danger)'
      : 'var(--success)';
  const statusBg = running
    ? 'var(--accent-soft)'
    : failedCount > 0
      ? 'var(--danger-soft)'
      : 'var(--success-soft)';
  const statusLabel = running ? '执行中' : failedCount > 0 ? `失败 ${failedCount}` : '已完成';
  const summary = running
    ? latestSummary
    : `已执行 ${activities.length} 项工具调用 · ${typeSummary}`;
  const StatusIcon = running ? Loader2 : failedCount > 0 ? XCircle : CheckCircle2;

  return (
    <div
      data-testid={`activity-group-${firstId}`}
      className="rounded-xl border text-xs"
      style={{ backgroundColor: 'var(--surface-elevated)', borderColor: outerBorder }}
    >
      <button
        type="button"
        data-testid={`activity-group-toggle-${firstId}`}
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-label={expanded ? '收起工具调用' : '展开工具调用'}
        className="flex min-h-[36px] w-full items-center gap-2 px-2.5 py-1.5 text-left"
      >
        <StatusIcon
          className={`h-3.5 w-3.5 shrink-0 ${running ? 'animate-spin' : ''}`}
          style={{ color: statusColor }}
        />
        <span
          className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium"
          style={{ backgroundColor: statusBg, color: statusColor }}
        >
          {statusLabel}
        </span>
        {failedCount > 0 && running && (
          <span
            data-testid={`activity-group-failed-${firstId}`}
            className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
            style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
          >
            失败 {failedCount}
          </span>
        )}
        <span
          className="min-w-0 flex-1 truncate font-medium"
          style={{ color: failedCount > 0 ? 'var(--danger)' : 'var(--fg-secondary)' }}
          title={summary}
        >
          {summary}
        </span>
        {running && (
          <span className="shrink-0 text-[10px]" style={{ color: 'var(--muted)' }}>
            {activities.length} 项
          </span>
        )}
        <span className="shrink-0" style={{ color: 'var(--muted)' }}>
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>

      {expanded && (
        <div
          className="space-y-1.5 border-t px-2 py-1.5"
          style={{ borderColor: 'var(--border)' }}
        >
          {activities.map((activity) => (
            <ActivityBlock key={activity.id || activity.sequence} activity={activity} compact />
          ))}
        </div>
      )}
    </div>
  );
}
