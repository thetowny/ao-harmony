import { ShieldAlert, ShieldBan, ShieldCheck } from 'lucide-react';
import type { ConnectionSecurityLevel } from '../api';

interface SecurityBadgeProps {
  level: ConnectionSecurityLevel;
  compact?: boolean;
}

export function SecurityBadge({ level, compact = false }: SecurityBadgeProps) {
  if (level === 'https-tls') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
        style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
      >
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
        <span>{compact ? 'HTTPS 加密' : 'HTTPS 加密连接'}</span>
      </span>
    );
  }

  if (level === 'lan-http') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
        style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
      >
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        <span>{compact ? '局域网明文' : '局域网明文连接 (HTTP)'}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
      style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
    >
      <ShieldBan className="h-3.5 w-3.5 shrink-0" />
      <span>{compact ? '安全拦截' : '禁止访问无鉴权桌面主监听'}</span>
    </span>
  );
}
