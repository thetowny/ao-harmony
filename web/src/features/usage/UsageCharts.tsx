import { useMemo, useState } from 'react';
import {
  formatCompactTokens,
  formatUsdFromNanos,
  type UsageBreakdownSlice,
  type UsageTrendBucket,
} from './usageApi';

export type UsageChartMetric = 'tokens' | 'cost';

interface UsageTrendBarChartProps {
  buckets: UsageTrendBucket[];
  metric: UsageChartMetric;
}

const SERIES_COLORS = [
  'var(--accent)',
  'var(--success)',
  'var(--warning)',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
];

/**
 * Pure React + SVG lightweight vertical bar chart tailored for 390px mobile viewports.
 * Zero external charting library dependencies.
 */
export function UsageTrendBarChart({ buckets, metric }: UsageTrendBarChartProps) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  const values = useMemo(
    () => buckets.map((b) => (metric === 'cost' ? b.costNanos : b.totalTokens)),
    [buckets, metric],
  );
  const maxVal = useMemo(() => Math.max(...values, 0), [values]);

  if (buckets.length === 0 || maxVal <= 0) {
    return (
      <div
        data-testid="usage-trend-empty"
        className="ao-card-elevated flex flex-col items-center justify-center py-8 text-center text-xs"
        style={{ color: 'var(--muted)' }}
      >
        当前时间范围内暂无可绘制的用量趋势数据
      </div>
    );
  }

  const width = 340;
  const height = 168;
  const padTop = 14;
  const padRight = 10;
  const padBottom = 28;
  const padLeft = 10;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const slotW = plotW / buckets.length;
  const barW = Math.max(4, Math.min(24, slotW * 0.64));
  const labelStep = buckets.length > 12 ? Math.ceil(buckets.length / 6) : buckets.length > 7 ? 2 : 1;

  const activeBucket =
    selectedIdx !== null && selectedIdx >= 0 && selectedIdx < buckets.length
      ? buckets[selectedIdx]
      : null;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
        <span>
          {activeBucket
            ? `${activeBucket.period} · ${formatCompactTokens(activeBucket.totalTokens)} Token · ${formatUsdFromNanos(activeBucket.costNanos)}`
            : '点击柱状条查看单时段明细'}
        </span>
        <span className="font-mono">
          峰值：{metric === 'cost' ? formatUsdFromNanos(maxVal) : formatCompactTokens(maxVal)}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={metric === 'cost' ? '费用趋势柱状图' : 'Token 用量趋势柱状图'}
        data-testid="usage-trend-svg"
        className="block h-auto w-full overflow-visible"
      >
        {/* Horizontal guide lines */}
        {[0, 0.5, 1].map((ratio) => {
          const y = padTop + plotH * (1 - ratio);
          return (
            <line
              key={ratio}
              x1={padLeft}
              y1={y}
              x2={width - padRight}
              y2={y}
              stroke="var(--border)"
              strokeWidth="1"
              strokeDasharray={ratio === 0 ? undefined : '3 3'}
            />
          );
        })}

        {/* Bars */}
        {buckets.map((bucket, idx) => {
          const val = values[idx];
          const barH = val > 0 ? Math.max(3, (val / maxVal) * plotH) : 1.5;
          const x = padLeft + idx * slotW + (slotW - barW) / 2;
          const y = padTop + plotH - barH;
          const isSelected = selectedIdx === idx;
          const showLabel = idx % labelStep === 0 || idx === buckets.length - 1;

          return (
            <g
              key={bucket.period}
              onClick={() => setSelectedIdx(isSelected ? null : idx)}
              style={{ cursor: 'pointer' }}
            >
              <rect
                x={x}
                y={y}
                width={barW}
                height={barH}
                rx={Math.min(4, barW / 2)}
                fill={
                  isSelected
                    ? 'var(--success)'
                    : val > 0
                      ? 'var(--accent)'
                      : 'var(--border-strong)'
                }
                opacity={selectedIdx !== null && !isSelected ? 0.45 : 0.95}
              >
                <title>
                  {`${bucket.period}: ${formatCompactTokens(bucket.totalTokens)} Token / ${formatUsdFromNanos(bucket.costNanos)}`}
                </title>
              </rect>
              {showLabel && (
                <text
                  x={x + barW / 2}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="9"
                  fill="var(--muted)"
                >
                  {bucket.shortLabel}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

interface UsageDistributionChartProps {
  slices: UsageBreakdownSlice[];
}

/**
 * Pure React + SVG proportional model distribution bar + legend list.
 */
export function UsageDistributionChart({ slices }: UsageDistributionChartProps) {
  const totalTokens = useMemo(
    () => slices.reduce((sum, s) => sum + s.tokens, 0),
    [slices],
  );

  if (slices.length === 0 || totalTokens <= 0) {
    return (
      <div
        className="ao-card-elevated py-6 text-center text-xs"
        style={{ color: 'var(--muted)' }}
      >
        暂无模型分布数据
      </div>
    );
  }

  let offsetX = 0;
  const segments = slices.map((slice, idx) => {
    const ratio = slice.tokens / totalTokens;
    const segW = Math.max(2, ratio * 340);
    const x = offsetX;
    offsetX += segW;
    return {
      ...slice,
      x,
      width: segW,
      color: SERIES_COLORS[idx % SERIES_COLORS.length],
    };
  });

  return (
    <div className="space-y-3">
      <svg
        viewBox="0 0 340 16"
        role="img"
        aria-label="模型 Token 占比分布图"
        data-testid="usage-distribution-svg"
        className="block h-4 w-full overflow-hidden rounded-full"
      >
        <rect x={0} y={0} width={340} height={16} rx={8} fill="var(--surface-elevated)" />
        {segments.map((seg) => (
          <rect
            key={seg.key}
            x={seg.x}
            y={0}
            width={Math.min(seg.width, 340 - seg.x)}
            height={16}
            fill={seg.color}
          >
            <title>{`${seg.label} (${seg.sharePercent}%)`}</title>
          </rect>
        ))}
      </svg>

      <div className="space-y-1.5">
        {segments.map((seg) => (
          <div
            key={seg.key}
            className="flex items-center justify-between gap-2 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-sm"
                style={{ backgroundColor: seg.color }}
              />
              <span className="truncate font-medium">{seg.label}</span>
              <span
                className="shrink-0 rounded px-1.5 py-0.2 font-mono text-[10px]"
                style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
              >
                {seg.harness}
              </span>
            </div>
            <div className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--fg-secondary)' }}>
              {formatCompactTokens(seg.tokens)} · {formatUsdFromNanos(seg.costNanos)} ({seg.sharePercent}%)
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
