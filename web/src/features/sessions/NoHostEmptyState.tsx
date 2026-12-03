import { AlertTriangle, FolderKanban, Link2, RefreshCw, Server } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHostsStore } from '../../stores';

interface NoHostEmptyStateProps {
  title?: string;
  description?: string;
}

export function NoHostEmptyState({
  title = '尚未连接 AO 主机',
  description = '配对并连接一台运行中的 AO 守护进程主机后，即可管理项目看板、启动会话并实时同步任务状态。',
}: NoHostEmptyStateProps) {
  const navigate = useNavigate();

  return (
    <div className="ao-card flex flex-col items-center gap-4 px-5 py-8 text-center">
      <div
        className="flex h-14 w-14 items-center justify-center rounded-2xl"
        style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
      >
        <FolderKanban className="h-7 w-7" />
      </div>
      <div className="max-w-xs space-y-1.5">
        <h2 className="text-base font-bold">{title}</h2>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--muted)' }}>
          {description}
        </p>
      </div>
      <div className="flex w-full max-w-xs flex-col gap-2 sm:flex-row">
        <button
          type="button"
          onClick={() => navigate('/pair')}
          className="ao-btn-primary flex-1 text-xs"
        >
          <Link2 className="h-4 w-4" />
          <span>配对新主机</span>
        </button>
        <button
          type="button"
          onClick={() => navigate('/hosts')}
          className="ao-btn-secondary flex-1 text-xs"
        >
          <Server className="h-4 w-4" />
          <span>主机管理</span>
        </button>
      </div>
    </div>
  );
}

export function HostConnectionBanner() {
  const navigate = useNavigate();
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const probeHost = useHostsStore((s) => s.probeHost);
  const [probing, setProbing] = useState(false);

  if (!activeHostId) return null;
  const conn = connectionStates[activeHostId];
  if (!conn || conn.status === 'connected' || conn.status === 'idle' || conn.status === 'probing') {
    return null;
  }

  const labelMap: Record<string, string> = {
    offline: '当前主机不可达',
    auth_error: '设备令牌已失效，请重新配对',
    locked_out: '请求频繁已触发主机保护锁定',
    incompatible: '主机契约版本不兼容',
  };

  const handleRetry = async () => {
    setProbing(true);
    try {
      await probeHost(activeHostId);
    } finally {
      setProbing(false);
    }
  };

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 text-xs"
      style={{
        backgroundColor: 'var(--warning-soft)',
        borderColor: 'var(--warning)',
        color: 'var(--fg)',
      }}
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--warning)' }} />
        <div className="min-w-0">
          <div className="font-semibold">{labelMap[conn.status] ?? '主机连接异常'}</div>
          {conn.lastError && (
            <div className="truncate text-[11px]" style={{ color: 'var(--fg-secondary)' }}>
              {conn.lastError}
            </div>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={handleRetry}
          disabled={probing}
          className="ao-btn-secondary px-2.5 py-1 text-[11px]"
        >
          <RefreshCw className={`h-3 w-3 ${probing ? 'animate-spin' : ''}`} />
          <span>重试探测</span>
        </button>
        <button
          type="button"
          onClick={() => navigate('/hosts')}
          className="ao-btn-secondary px-2.5 py-1 text-[11px]"
        >
          切换主机
        </button>
      </div>
    </div>
  );
}
