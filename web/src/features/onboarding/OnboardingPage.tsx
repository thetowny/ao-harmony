import { ArrowRight, Globe, Lock, QrCode, Server, ShieldCheck, Wifi } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useSettingsStore } from '../../stores';

export function OnboardingPage() {
  const navigate = useNavigate();
  const completeOnboarding = useSettingsStore((s) => s.completeOnboarding);

  const go = (target: string) => {
    completeOnboarding();
    navigate(target);
  };

  return (
    <div
      className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-between px-5 py-8"
      style={{ backgroundColor: 'var(--bg)', color: 'var(--fg)' }}
    >
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-2xl text-lg font-bold shadow-sm"
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            AO
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">AO 鸿蒙客户端</h1>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              自托管多主机编排 · Web 静态内核 · M3 零重写进壳
            </p>
          </div>
        </div>

        <div className="ao-card space-y-4 p-5">
          <h2 className="text-base font-semibold">连接你的 Agent Orchestrator 主机</h2>
          <p className="text-sm leading-relaxed" style={{ color: 'var(--fg-secondary)' }}>
            在电脑端 Orchestrator 中开启 <strong>Connect Mobile</strong> 后，可通过局域网
            HTTP 移动监听端口（默认 <code className="font-mono">:3011</code>）或自定义 HTTPS
            域名完成安全配对。
          </p>

          <div className="space-y-3 pt-1">
            <div className="flex items-start gap-3">
              <div
                className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                <Wifi className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-medium">局域网直连（HTTP 明文）</div>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  例如 <code className="font-mono">http://192.168.x.x:3011</code>
                  ，低延迟且仅限可信内网使用。
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div
                className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
              >
                <Globe className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-medium">外网加密连接（HTTPS 域名 / 隧道）</div>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  支持 Cloudflare Tunnel、Tailscale 与任意自建 HTTPS 反代域名，自动发现并无损保留自定义端点。
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div
                className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                <ShieldCheck className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-medium">严格隔离无鉴权主监听</div>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  客户端硬性禁止连接无鉴权桌面端口 <code className="font-mono">127.0.0.1:3001</code>
                  ，并通过 <code className="font-mono">/api/v1/identity</code> 校验契约版本（v1）与
                  <code className="font-mono">aod_*</code> 设备令牌。
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="mt-8 space-y-3">
        <button
          type="button"
          onClick={() => go('/connect')}
          className="ao-btn-primary w-full py-3"
        >
          <Server className="h-4 w-4" />
          <span>手动输入地址配对</span>
          <ArrowRight className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => go('/pair')}
          className="ao-btn-secondary w-full py-3"
        >
          <QrCode className="h-4 w-4" />
          <span>粘贴 v2 配对码 / 链接</span>
        </button>

        <button
          type="button"
          onClick={() => go('/hosts')}
          className="flex w-full items-center justify-center gap-1.5 py-2 text-xs font-medium"
          style={{ color: 'var(--muted)' }}
        >
          <Lock className="h-3.5 w-3.5" />
          <span>先进入应用浏览</span>
        </button>
      </div>
    </div>
  );
}
