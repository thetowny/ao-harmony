import type { HostConnectionStatus } from '../stores';

interface StatusPillProps {
  status: HostConnectionStatus;
  latencyMs?: number | null;
}

const STATUS_META: Record<
  HostConnectionStatus,
  { label: string; bg: string; color: string; dot: string }
> = {
  connected: {
    label: '已连通',
    bg: 'var(--success-soft)',
    color: 'var(--success)',
    dot: 'var(--success)',
  },
  probing: {
    label: '探测中',
    bg: 'var(--accent-soft)',
    color: 'var(--accent)',
    dot: 'var(--accent)',
  },
  incompatible: {
    label: '版本不兼容',
    bg: 'var(--danger-soft)',
    color: 'var(--danger)',
    dot: 'var(--danger)',
  },
  auth_error: {
    label: '鉴权失效',
    bg: 'var(--danger-soft)',
    color: 'var(--danger)',
    dot: 'var(--danger)',
  },
  locked_out: {
    label: '已触发锁定',
    bg: 'var(--warning-soft)',
    color: 'var(--warning)',
    dot: 'var(--warning)',
  },
  offline: {
    label: '不可达',
    bg: 'var(--danger-soft)',
    color: 'var(--danger)',
    dot: 'var(--danger)',
  },
  idle: {
    label: '未探测',
    bg: 'var(--surface-elevated)',
    color: 'var(--muted)',
    dot: 'var(--muted)',
  },
};

export function StatusPill({ status, latencyMs }: StatusPillProps) {
  const meta = STATUS_META[status] ?? STATUS_META.idle;
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
      style={{ backgroundColor: meta.bg, color: meta.color }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: meta.dot }}
      />
      <span>
        {meta.label}
        {status === 'connected' && typeof latencyMs === 'number' ? ` · ${latencyMs}ms` : ''}
      </span>
    </span>
  );
}
