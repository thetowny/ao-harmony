import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bell,
  Coins,
  Cpu,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { UsageDistributionChart, UsageTrendBarChart, type UsageChartMetric } from './UsageCharts';
import {
  aggregateUsageReport,
  fetchCompactSessionUsage,
  fetchUsageLimitWindows,
  fetchUsageReport,
  formatCompactTokens,
  formatUsdFromNanos,
  type CompactSessionUsageItem,
  type UsageLimitWindowsResponse,
  type UsageRangeDays,
  type UsageReportResponse,
} from './usageApi';

const RANGE_OPTIONS: Array<{ days: UsageRangeDays; label: string }> = [
  { days: 1, label: '近 24 小时' },
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
];

export function UsagePage() {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());

  const [days, setDays] = useState<UsageRangeDays>(7);
  const [metric, setMetric] = useState<UsageChartMetric>('tokens');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [reportSupported, setReportSupported] = useState(true);
  const [report, setReport] = useState<UsageReportResponse | null>(null);
  const [compactSessions, setCompactSessions] = useState<CompactSessionUsageItem[]>([]);
  const [limitWindows, setLimitWindows] = useState<UsageLimitWindowsResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const loadUsage = useCallback(
    async (silent = false) => {
      const requestId = ++latestRequest.current;
      if (!api) {
        setLoading(false);
        return;
      }
      if (!silent) setRefreshing(true);
      setErrorMsg(null);
      try {
        const [reportRes, compactRes, limitsRes] = await Promise.allSettled([
          fetchUsageReport(api.http, { days }),
          fetchCompactSessionUsage(api.http),
          fetchUsageLimitWindows(api.http),
        ]);
        if (latestRequest.current !== requestId) return;

        if (reportRes.status === 'fulfilled') {
          setReportSupported(reportRes.value.supported);
          setReport(reportRes.value.report);
        } else {
          setReport(null);
          setErrorMsg(
            reportRes.reason instanceof Error ? reportRes.reason.message : '加载用量统计失败',
          );
        }

        if (compactRes.status === 'fulfilled') {
          setCompactSessions(compactRes.value);
        }
        if (limitsRes.status === 'fulfilled') {
          setLimitWindows(limitsRes.value);
        }
      } finally {
        if (latestRequest.current === requestId) {
          setLoading(false);
          if (!silent) setRefreshing(false);
        }
      }
    },
    [api, days],
  );

  useEffect(() => {
    setLoading(true);
    void loadUsage(false);
    return () => { latestRequest.current += 1; };
  }, [loadUsage]);

  const stats = useMemo(() => aggregateUsageReport(report), [report]);
  const fallbackSessionCount = report ? stats.sessionCount : compactSessions.length;

  if (!activeHost || !api) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <BarChart3 className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-bold">用量与费用统计</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            请先配对并连接一台 AO 主机，以查看 Token 消耗、估算费用和模型分布。
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary text-xs"
        >
          前往配对主机
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-lg font-bold">用量统计</h1>
          <p className="truncate text-xs" style={{ color: 'var(--muted)' }}>
            {activeHost.name} · Token、费用与会话消耗总览
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => navigate('/notifications')}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <Bell className="h-3.5 w-3.5" />
            <span>通知</span>
          </button>
          <button
            type="button"
            onClick={() => void loadUsage(false)}
            disabled={refreshing}
            aria-label="刷新用量统计"
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Time Range Switcher */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-1.5" role="tablist" aria-label="统计时间范围">
          {RANGE_OPTIONS.map((opt) => {
            const active = days === opt.days;
            return (
              <button
                key={opt.days}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setDays(opt.days)}
                className="rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="flex rounded-xl border p-0.5 text-xs" style={{ borderColor: 'var(--border)' }}>
          {(['tokens', 'cost'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMetric(m)}
              className="rounded-lg px-2 py-1 text-[11px] font-medium"
              style={
                metric === m
                  ? { backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }
                  : { color: 'var(--muted)' }
              }
            >
              {m === 'tokens' ? 'Token' : '费用'}
            </button>
          ))}
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {errorMsg}
        </div>
      )}

      {!loading && !reportSupported && (
        <div
          data-testid="usage-unsupported-notice"
          className="flex items-start gap-2 rounded-xl border px-3.5 py-3 text-xs"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            borderColor: 'var(--border)',
            color: 'var(--muted)',
          }}
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>
            当前主机守护进程暂未提供 <code className="font-mono">/api/v1/usage/report</code>{' '}
            聚合报表接口，已优雅降级为空态展示。升级主机后可查看完整趋势图表。
          </span>
        </div>
      )}

      {loading ? (
        <div
          className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在汇总主机用量数据...</span>
        </div>
      ) : (
        <div className="space-y-4">
          {/* KPI 2x2 Summary Cards */}
          <section className="grid grid-cols-2 gap-2.5" aria-label="用量汇总指标">
            <div className="ao-card space-y-1 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                <Cpu className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                <span>总 Token</span>
              </div>
              <div data-testid="usage-kpi-tokens" className="font-mono text-lg font-bold">
                {formatCompactTokens(stats.totalTokens)}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                入 {formatCompactTokens(stats.inputTokens)} · 出 {formatCompactTokens(stats.outputTokens)}
              </div>
            </div>

            <div className="ao-card space-y-1 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                <Coins className="h-3.5 w-3.5" style={{ color: 'var(--warning)' }} />
                <span>估算费用</span>
              </div>
              <div data-testid="usage-kpi-cost" className="font-mono text-lg font-bold">
                {formatUsdFromNanos(stats.totalCostNanos)}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--success)' }}>
                缓存节省 {formatUsdFromNanos(stats.cacheSavingsNanos)}
              </div>
            </div>

            <div className="ao-card space-y-1 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                <Layers className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                <span>活跃会话</span>
              </div>
              <div data-testid="usage-kpi-sessions" className="font-mono text-lg font-bold">
                {fallbackSessionCount}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                共 {stats.totalEvents} 次计费事件
              </div>
            </div>

            <div className="ao-card space-y-1 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                <Zap className="h-3.5 w-3.5" style={{ color: 'var(--success)' }} />
                <span>缓存命中率</span>
              </div>
              <div data-testid="usage-kpi-cache" className="font-mono text-lg font-bold">
                {stats.cacheHitPercent}%
              </div>
              <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                命中 {formatCompactTokens(stats.cacheReadTokens)}
              </div>
            </div>
          </section>

          {/* Trend SVG Bar Chart */}
          <section className="ao-card space-y-3 p-4" aria-label="用量趋势图">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Activity className="h-4 w-4" style={{ color: 'var(--accent)' }} />
                <span>{days === 1 ? '24 小时趋势' : `近 ${days} 天趋势`}</span>
              </div>
              <span className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                {metric === 'tokens' ? '按 Token 统计' : '按估算费用统计'}
              </span>
            </div>
            <UsageTrendBarChart buckets={stats.trend} metric={metric} />
          </section>

          {/* Model Distribution SVG Chart */}
          <section className="ao-card space-y-3 p-4" aria-label="模型分布图">
            <div className="text-sm font-semibold">模型与 Agent 消耗分布</div>
            <UsageDistributionChart slices={stats.byModel} />
          </section>

          {/* Account Limit Windows (if available) */}
          {limitWindows && limitWindows.logins.length > 0 && (
            <section className="ao-card space-y-3 p-4" aria-label="订阅额度窗口">
              <div className="text-sm font-semibold">订阅额度峰值窗口</div>
              <div className="space-y-2">
                {limitWindows.logins.map((login) => (
                  <div key={`${login.provider}-${login.accountId}`} className="ao-card-elevated space-y-1.5 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">
                        {login.email || login.accountId}
                      </span>
                      <span className="font-mono text-[10px] uppercase" style={{ color: 'var(--muted)' }}>
                        {login.provider}{login.plan ? ` · ${login.plan}` : ''}
                      </span>
                    </div>
                    {login.windows.map((w) => (
                      <div key={w.windowId} className="flex items-center justify-between text-[11px]" style={{ color: 'var(--muted)' }}>
                        <span>{w.label}</span>
                        <span className="font-mono">峰值 {Math.round(w.peakUsedPercent)}%</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Top Sessions Breakdown */}
          {stats.topSessions.length > 0 && (
            <section className="ao-card space-y-2.5 p-4" aria-label="会话消耗排行">
              <div className="text-sm font-semibold">会话消耗排行</div>
              <div className="space-y-2">
                {stats.topSessions.map((sess) => (
                  <button
                    key={sess.sessionId}
                    type="button"
                    onClick={() => navigate(`/sessions/${encodeURIComponent(sess.sessionId)}`)}
                    className="ao-card-elevated flex w-full items-center justify-between gap-2 p-3 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">
                        {sess.title || sess.sessionId}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                        {sess.harness} · {sess.events} 次事件
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-right">
                      <div>
                        <div className="font-mono text-xs font-semibold">
                          {formatCompactTokens(sess.tokens)}
                        </div>
                        <div className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                          {formatUsdFromNanos(sess.costNanos)}
                        </div>
                      </div>
                      <ArrowUpRight className="h-3.5 w-3.5" style={{ color: 'var(--muted)' }} />
                    </div>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
