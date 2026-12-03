import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { endpointKey, endpointToBaseUrl, inspectConnectionSecurity } from '../../api';
import { SecurityBadge } from '../../components/SecurityBadge';
import { StatusPill } from '../../components/StatusPill';
import { useHostsStore } from '../../stores';

export function HostDetailPage() {
  const { hostId } = useParams();
  const navigate = useNavigate();

  const host = useHostsStore((s) => s.hosts.find((h) => h.id === hostId) ?? null);
  const conn = useHostsStore((s) => (hostId ? s.connectionStates[hostId] : undefined));
  const probeHost = useHostsStore((s) => s.probeHost);
  const refreshHostEndpoints = useHostsStore((s) => s.refreshHostEndpoints);
  const pinEndpoint = useHostsStore((s) => s.pinEndpoint);
  const addCustomEndpoint = useHostsStore((s) => s.addCustomEndpoint);
  const removeEndpoint = useHostsStore((s) => s.removeEndpoint);
  const renameHost = useHostsStore((s) => s.renameHost);
  const removeHost = useHostsStore((s) => s.removeHost);

  const [nameDraft, setNameDraft] = useState(host?.name ?? '');
  const [customUrl, setCustomUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  if (!host) {
    return (
      <div className="ao-card space-y-3 p-5 text-center">
        <p className="text-sm font-medium">未找到该主机配置</p>
        <button type="button" onClick={() => navigate('/hosts')} className="ao-btn-secondary text-xs">
          返回主机列表
        </button>
      </div>
    );
  }

  const customCheck = customUrl.trim() ? inspectConnectionSecurity(customUrl) : null;

  const handleRename = (e: FormEvent) => {
    e.preventDefault();
    if (!nameDraft.trim()) return;
    renameHost(host.id, nameDraft);
    setMessage({ kind: 'ok', text: '主机名称已更新' });
  };

  const handleRefreshEndpoints = async () => {
    setBusy('refresh');
    setMessage(null);
    try {
      const updated = await refreshHostEndpoints(host.id);
      setMessage({ kind: 'ok', text: `已同步 ${updated.length} 个端点（保留自定义域名）` });
    } catch (err) {
      setMessage({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleAddEndpoint = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    if (!customCheck?.valid) {
      setMessage({ kind: 'err', text: customCheck?.reason || '请输入有效的地址' });
      return;
    }
    setBusy('add');
    try {
      await addCustomEndpoint(host.id, customUrl);
      setCustomUrl('');
      setMessage({ kind: 'ok', text: '已添加自定义端点' });
    } catch (err) {
      setMessage({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteHost = async () => {
    if (!window.confirm(`确定删除本地主机「${host.name}」配置及安全存储中的设备令牌吗？`)) {
      return;
    }
    setBusy('delete');
    setMessage(null);
    try {
      await removeHost(host.id);
      navigate('/hosts');
    } catch (err) {
      setMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : '删除主机凭据失败，请重试。',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => navigate('/hosts')}
          className="inline-flex items-center gap-1.5 text-sm font-medium"
          style={{ color: 'var(--fg-secondary)' }}
        >
          <ArrowLeft className="h-4 w-4" />
          <span>返回主机</span>
        </button>
        <StatusPill status={conn?.status ?? 'idle'} latencyMs={conn?.latencyMs} />
      </div>

      {/* Host Overview & Rename */}
      <form onSubmit={handleRename} className="ao-card space-y-3 p-4">
        <div className="space-y-1">
          <label htmlFor="rename-host" className="text-xs font-semibold">
            主机名称
          </label>
          <div className="flex gap-2">
            <input
              id="rename-host"
              className="ao-input"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
            />
            <button type="submit" className="ao-btn-secondary shrink-0 px-3 text-xs">
              保存
            </button>
          </div>
        </div>
        <div className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
          hostId: {host.id}
          {host.deviceId ? ` · deviceId: ${host.deviceId}` : ''}
        </div>
      </form>

      {message && (
        <div
          className="flex items-center gap-2 rounded-xl px-3 py-2.5 text-xs"
          style={
            message.kind === 'ok'
              ? { backgroundColor: 'var(--success-soft)', color: 'var(--success)' }
              : { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
          }
        >
          {message.kind === 'ok' ? (
            <Check className="h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      {/* Endpoints List */}
      <section className="ao-card space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">可用端点（自动竞速 / 手动锁定）</h2>
            <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
              局域网优先；锁定端点不可达时将自动回退至其他健康端点，避免 5G 断联
            </p>
          </div>
          <div className="flex shrink-0 gap-1.5">
            <button
              type="button"
              disabled={busy !== null}
              onClick={handleRefreshEndpoints}
              className="ao-btn-secondary whitespace-nowrap shrink-0 px-2.5 py-1.5 text-xs"
              title="从 GET /api/v1/endpoints 拉取最新局域网与隧道地址"
            >
              <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${busy === 'refresh' ? 'animate-spin' : ''}`} />
              <span>同步</span>
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void probeHost(host.id)}
              className="ao-btn-primary whitespace-nowrap shrink-0 px-2.5 py-1.5 text-xs"
            >
              测活
            </button>
          </div>
        </div>

        {((conn?.status === 'connected' && conn.fallbackFromPinned) ||
          (Boolean(host.pinnedEndpointKey) &&
            !host.endpoints.some((ep) => endpointKey(ep) === host.pinnedEndpointKey))) && (
          <div
            role="status"
            data-testid="pinned-fallback-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs"
            style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold">
                  {conn?.activeBaseUrl
                    ? `已锁定端点当前不可达，已自动故障转移至 ${conn.activeBaseUrl}`
                    : '已锁定端点已从主机最新发现列表中消失'}
                </div>
                {(conn?.pinnedFailureReason ||
                  !host.endpoints.some((ep) => endpointKey(ep) === host.pinnedEndpointKey)) && (
                  <div className="truncate text-[11px] opacity-85">
                    锁定端点失败原因：
                    {conn?.pinnedFailureReason ||
                      '已锁定端点不在最新服务端端点列表中，请解除锁定或重新选择端点'}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void pinEndpoint(host.id, null)}
              className="ao-btn-secondary shrink-0 px-2.5 py-1 text-[11px]"
            >
              <PinOff className="h-3.5 w-3.5" />
              <span>解除锁定</span>
            </button>
          </div>
        )}

        <div className="space-y-2">
          {host.endpoints.map((ep) => {
            const key = endpointKey(ep);
            const isPinned = host.pinnedEndpointKey === key;
            const isActiveEp =
              conn?.activeEndpoint && endpointKey(conn.activeEndpoint) === key;
            let url = `${ep.secure ? 'https' : 'http'}://${ep.host}:${ep.port}`;
            try {
              url = endpointToBaseUrl(ep);
            } catch {
              // ignore
            }

            return (
              <div
                key={key}
                className="ao-card-elevated flex flex-wrap items-center justify-between gap-2 p-3"
                style={isActiveEp ? { borderColor: 'var(--accent)' } : undefined}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-black/20 px-1.5 py-0.5 font-mono text-[10px] uppercase">
                      {ep.kind}
                    </span>
                    <SecurityBadge level={ep.secure ? 'https-tls' : 'lan-http'} compact />
                    {isPinned && (
                      <span
                        className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={
                          conn?.fallbackFromPinned
                            ? { backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }
                            : { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                        }
                      >
                        {conn?.fallbackFromPinned ? '已锁定（不可达）' : '已手动锁定'}
                      </span>
                    )}
                    {isActiveEp && conn?.fallbackFromPinned && (
                      <span
                        className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                      >
                        自动回退连接中
                      </span>
                    )}
                  </div>
                  <div className="truncate font-mono text-xs">{url}</div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void pinEndpoint(host.id, isPinned ? null : key)}
                    className="ao-btn-secondary px-2.5 py-1 text-xs"
                  >
                    {isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                    <span>{isPinned ? '取消锁定' : '切换并锁定'}</span>
                  </button>
                  {host.endpoints.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeEndpoint(host.id, key)}
                      aria-label="移除端点"
                      className="rounded-xl p-1.5"
                      style={{ color: 'var(--muted)' }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Add Custom Endpoint */}
        <form onSubmit={handleAddEndpoint} className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
          <label htmlFor="add-custom-ep" className="text-xs font-semibold">
            追加自定义 HTTPS 域名或局域网地址
          </label>
          <div className="flex gap-2">
            <input
              id="add-custom-ep"
              className="ao-input font-mono text-xs"
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              placeholder="https://ao.my-domain.com 或 http://192.168.x.x:3011"
            />
            <button
              type="submit"
              disabled={!customCheck?.valid || busy !== null}
              className="ao-btn-secondary shrink-0 px-3 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加</span>
            </button>
          </div>
          {customCheck && !customCheck.valid && (
            <p className="text-[11px]" style={{ color: 'var(--danger)' }}>
              {customCheck.reason}
            </p>
          )}
        </form>
      </section>

      {/* Danger Zone */}
      <section className="ao-card flex items-center justify-between gap-3 p-4">
        <div>
          <div className="text-sm font-semibold" style={{ color: 'var(--danger)' }}>
            删除本地主机配置
          </div>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            移除本地主机记录并清空安全存储中的设备令牌
          </p>
        </div>
        <button type="button" onClick={handleDeleteHost} className="ao-btn-danger shrink-0 text-xs">
          <Trash2 className="h-4 w-4" />
          <span>删除主机</span>
        </button>
      </section>
    </div>
  );
}
