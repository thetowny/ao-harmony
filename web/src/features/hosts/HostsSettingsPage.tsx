import {
  Check,
  ChevronRight,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Sun,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { endpointToBaseUrl } from '../../api';
import { getPlatformBridge } from '../../bridge';
import { SecurityBadge } from '../../components/SecurityBadge';
import { StatusPill } from '../../components/StatusPill';
import {
  useEventsStore,
  useHostsStore,
  useSettingsStore,
  type ThemeMode,
} from '../../stores';

export function HostsSettingsPage() {
  const navigate = useNavigate();
  const hosts = useHostsStore((s) => s.hosts);
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const selectActiveHost = useHostsStore((s) => s.selectActiveHost);
  const probeHost = useHostsStore((s) => s.probeHost);
  const removeHost = useHostsStore((s) => s.removeHost);

  const theme = useSettingsStore((s) => s.theme);
  const setTheme = useSettingsStore((s) => s.setTheme);

  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);

  const [probingId, setProbingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const bridge = getPlatformBridge();

  const handleProbe = async (hostId: string) => {
    setProbingId(hostId);
    try {
      await probeHost(hostId);
    } finally {
      setProbingId(null);
    }
  };

  const handleRemove = async (hostId: string, hostName: string) => {
    if (!window.confirm(`确定删除本地主机「${hostName}」及其保存的设备令牌吗？`)) {
      return;
    }
    setRemoveError(null);
    try {
      await removeHost(hostId);
    } catch (err) {
      setRemoveError(err instanceof Error ? err.message : '删除主机凭据失败，请重试。');
    }
  };

  const themeOptions: { value: ThemeMode; label: string; icon: typeof Monitor }[] = [
    { value: 'system', label: '跟随系统', icon: Monitor },
    { value: 'light', label: '浅色', icon: Sun },
    { value: 'dark', label: '深色', icon: Moon },
  ];

  return (
    <div className="space-y-5">
      {/* Hosts Section Header */}
      <div className="flex items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold">主机与设置</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            管理多台自托管 AO 主机、切换连接端点与主题偏好
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary px-3 py-2 text-xs"
        >
          <Plus className="h-4 w-4" />
          <span>添加主机</span>
        </button>
      </div>

      {/* Host List */}
      {removeError && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {removeError}
        </div>
      )}
      <section className="space-y-3" aria-label="已保存的主机">
        {hosts.length === 0 ? (
          <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
            <div
              className="flex h-12 w-12 items-center justify-center rounded-2xl"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Server className="h-6 w-6" />
            </div>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold">尚未配对任何主机</h2>
              <p className="text-xs" style={{ color: 'var(--muted)' }}>
                支持局域网 HTTP 移动监听（如 192.168.x.x:3011）或任意自定义 HTTPS 域名。
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => navigate('/connect')}
                className="ao-btn-primary text-xs"
              >
                手动输入地址配对
              </button>
              <button
                type="button"
                onClick={() => navigate('/pair')}
                className="ao-btn-secondary text-xs"
              >
                粘贴 v2 配对码
              </button>
            </div>
          </div>
        ) : (
          hosts.map((host) => {
            const isActive = host.id === activeHostId;
            const conn = connectionStates[host.id];
            const activeEp = conn?.activeEndpoint ?? host.endpoints[0] ?? null;
            let displayUrl = conn?.activeBaseUrl ?? '';
            if (!displayUrl && activeEp) {
              try {
                displayUrl = endpointToBaseUrl(activeEp);
              } catch {
                displayUrl = `${activeEp.host}:${activeEp.port}`;
              }
            }

            return (
              <div
                key={host.id}
                className="ao-card space-y-3 p-4"
                style={
                  isActive
                    ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent-soft)' }
                    : undefined
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold">{host.name}</span>
                      {isActive && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          <Check className="h-3 w-3" />
                          当前活跃
                        </span>
                      )}
                      <StatusPill
                        status={conn?.status ?? 'idle'}
                        latencyMs={conn?.latencyMs}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className="truncate font-mono text-[11px]"
                        style={{ color: 'var(--muted)' }}
                      >
                        {displayUrl || '无端点'}
                      </span>
                      {activeEp && (
                        <SecurityBadge
                          level={activeEp.secure ? 'https-tls' : 'lan-http'}
                          compact
                        />
                      )}
                    </div>

                    <div className="font-mono text-[10px]" style={{ color: 'var(--muted)' }}>
                      hostId: {host.id} · {host.endpoints.length} 个端点
                      {conn?.apiVersion ? ` · 契约 v${conn.apiVersion}` : ''}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => navigate(`/hosts/${encodeURIComponent(host.id)}`)}
                    aria-label={`查看 ${host.name} 详情`}
                    className="rounded-xl p-1.5"
                    style={{ color: 'var(--muted)' }}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>

                {conn?.lastError && (
                  <div
                    className="rounded-xl px-3 py-2 text-xs"
                    style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
                  >
                    {conn.lastError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {!isActive && (
                    <button
                      type="button"
                      onClick={() => selectActiveHost(host.id)}
                      className="ao-btn-primary px-3 py-1.5 text-xs"
                    >
                      设为活跃主机
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => handleProbe(host.id)}
                    disabled={probingId === host.id}
                    className="ao-btn-secondary px-3 py-1.5 text-xs"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${probingId === host.id ? 'animate-spin' : ''}`}
                    />
                    <span>探测连通性</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigate(`/hosts/${encodeURIComponent(host.id)}`)}
                    className="ao-btn-secondary px-3 py-1.5 text-xs"
                  >
                    端点与管理
                  </button>

                  <button
                    type="button"
                    onClick={() => handleRemove(host.id, host.name)}
                    aria-label={`删除 ${host.name}`}
                    className="ao-btn-danger ml-auto px-2.5 py-1.5 text-xs"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* Theme Settings */}
      <section className="ao-card space-y-3 p-4">
        <div className="text-sm font-semibold">外观主题</div>
        <div className="grid grid-cols-3 gap-2">
          {themeOptions.map(({ value, label, icon: Icon }) => {
            const active = theme === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setTheme(value)}
                className="flex flex-col items-center gap-1.5 rounded-xl border py-2.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Runtime & Security Diagnostics */}
      <section className="ao-card space-y-2.5 p-4 text-xs">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck className="h-4 w-4" style={{ color: 'var(--success)' }} />
          <span>运行时与安全边界状态</span>
        </div>
        <div className="grid grid-cols-2 gap-2 pt-1">
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>PlatformBridge</div>
            <div className="mt-0.5 font-mono font-semibold">
              {bridge.platform === 'harmony' ? 'HarmonyOS Native' : 'Web (Proxy Mode)'}
            </div>
          </div>
          <div className="ao-card-elevated p-2.5">
            <div style={{ color: 'var(--muted)' }}>实时同步通道</div>
            <div className="mt-0.5 font-mono font-semibold">
              {streamStatus} ({streamMode === 'polling' ? '2s 轮询' : 'SSE'})
            </div>
          </div>
        </div>
        <p className="pt-1 leading-relaxed" style={{ color: 'var(--muted)' }}>
          安全红线已启用：代理与 API 层均硬性拦截 <code className="font-mono">127.0.0.1:3001</code>{' '}
          / <code className="font-mono">localhost:3001</code> /{' '}
          <code className="font-mono">[::1]:3001</code>，仅允许访问带鉴权的移动监听与 HTTPS 域名。
        </p>
      </section>
    </div>
  );
}
