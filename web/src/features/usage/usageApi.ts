import type { AOHttpClient } from '../../api';
import { AOApiError, isRouteNotFoundError } from '../../api';

export type UsageRangeDays = 1 | 7 | 30;

export interface UsageReportRow {
  period: string;
  harness: string;
  model: string;
  speed: string;
  events: number;
  pricedEvents: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  inputCostNanos: number;
  cacheReadCostNanos: number;
  cacheWriteCostNanos: number;
  outputCostNanos: number;
  costNanos: number;
  premiumNanos: number;
  cacheSavingsNanos: number;
}

export interface UsageReportSession {
  sessionId: string;
  projectId?: string;
  harness: string;
  title: string;
  events: number;
  pricedEvents: number;
  tokens: number;
  costNanos: number;
  lastUsedAt: string;
}

export interface UsageReportResponse {
  days: number;
  timeZone: string;
  resolution: 'day' | 'hour' | string;
  since: string;
  until: string;
  periods: string[];
  rows: UsageReportRow[];
  sessions: UsageReportSession[];
}

export interface CompactSessionUsageItem {
  sessionId: string;
  processedTokens: number | null;
  totalTokens: number;
  incomplete: boolean;
  estimatedCost: {
    totalNanos: number;
    coverage: string;
  } | null;
}

export interface UsageLimitSpan {
  windowId: string;
  label: string;
  resetsAt: string;
  peakUsedPercent: number;
  state: 'final' | 'partial' | 'open' | string;
}

export interface UsageLimitLogin {
  provider: string;
  accountId: string;
  email?: string;
  plan?: string;
  windows: UsageLimitSpan[];
}

export interface UsageLimitWindowsResponse {
  since: string;
  until: string;
  logins: UsageLimitLogin[];
}

export interface UsageTrendBucket {
  period: string;
  shortLabel: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costNanos: number;
  events: number;
}

export interface UsageBreakdownSlice {
  key: string;
  label: string;
  harness: string;
  tokens: number;
  costNanos: number;
  sharePercent: number;
}

export interface AggregatedUsageStats {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalCostNanos: number;
  cacheSavingsNanos: number;
  cacheHitPercent: number;
  totalEvents: number;
  sessionCount: number;
  trend: UsageTrendBucket[];
  byModel: UsageBreakdownSlice[];
  topSessions: UsageReportSession[];
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function nanosToUsd(nanos: number): number {
  if (!Number.isFinite(nanos) || nanos <= 0) return 0;
  return nanos / 1_000_000_000;
}

export function formatUsdFromNanos(nanos: number): string {
  const usd = nanosToUsd(nanos);
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  if (usd < 10) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(1)}`;
}

export function formatPeriodLabel(period: string, resolution: string): string {
  if (resolution === 'hour') {
    const tIdx = period.indexOf('T');
    return tIdx >= 0 ? period.slice(tIdx + 1, tIdx + 6) : period;
  }
  // YYYY-MM-DD -> MM/DD
  if (period.length >= 10 && period[4] === '-' && period[7] === '-') {
    return `${period.slice(5, 7)}/${period.slice(8, 10)}`;
  }
  return period;
}

export function aggregateUsageReport(report: UsageReportResponse | null): AggregatedUsageStats {
  if (!report) {
    return {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalCostNanos: 0,
      cacheSavingsNanos: 0,
      cacheHitPercent: 0,
      totalEvents: 0,
      sessionCount: 0,
      trend: [],
      byModel: [],
      topSessions: [],
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalCostNanos = 0;
  let cacheSavingsNanos = 0;
  let totalEvents = 0;

  const bucketMap = new Map<string, UsageTrendBucket>();
  for (const period of report.periods ?? []) {
    bucketMap.set(period, {
      period,
      shortLabel: formatPeriodLabel(period, report.resolution),
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costNanos: 0,
      events: 0,
    });
  }

  const modelMap = new Map<
    string,
    { key: string; label: string; harness: string; tokens: number; costNanos: number }
  >();

  for (const row of report.rows ?? []) {
    const rowInput = Math.max(0, row.inputTokens || 0);
    const rowOutput = Math.max(0, row.outputTokens || 0);
    const rowCacheRead = Math.max(0, row.cacheReadTokens || 0);
    const rowCacheWrite = Math.max(0, row.cacheWriteTokens || 0);
    const rowTotalTokens = rowInput + rowOutput + rowCacheRead + rowCacheWrite;
    const rowCost = Math.max(0, row.costNanos || 0);

    inputTokens += rowInput;
    outputTokens += rowOutput;
    cacheReadTokens += rowCacheRead;
    cacheWriteTokens += rowCacheWrite;
    totalCostNanos += rowCost;
    cacheSavingsNanos += Math.max(0, row.cacheSavingsNanos || 0);
    totalEvents += Math.max(0, row.events || 0);

    const existingBucket = bucketMap.get(row.period) ?? {
      period: row.period,
      shortLabel: formatPeriodLabel(row.period, report.resolution),
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costNanos: 0,
      events: 0,
    };
    existingBucket.totalTokens += rowTotalTokens;
    existingBucket.inputTokens += rowInput;
    existingBucket.outputTokens += rowOutput;
    existingBucket.cacheReadTokens += rowCacheRead;
    existingBucket.costNanos += rowCost;
    existingBucket.events += Math.max(0, row.events || 0);
    bucketMap.set(row.period, existingBucket);

    const modelKey = `${row.harness || 'unknown'}::${row.model || 'unknown'}`;
    const existingModel = modelMap.get(modelKey) ?? {
      key: modelKey,
      label: row.model || row.harness || '未知模型',
      harness: row.harness || 'agent',
      tokens: 0,
      costNanos: 0,
    };
    existingModel.tokens += rowTotalTokens;
    existingModel.costNanos += rowCost;
    modelMap.set(modelKey, existingModel);
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const inputUniverse = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitPercent =
    inputUniverse > 0 ? Math.round((cacheReadTokens / inputUniverse) * 100) : 0;

  const byModel: UsageBreakdownSlice[] = Array.from(modelMap.values())
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 6)
    .map((m) => ({
      ...m,
      sharePercent: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 100) : 0,
    }));

  const topSessions = [...(report.sessions ?? [])]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalCostNanos,
    cacheSavingsNanos,
    cacheHitPercent,
    totalEvents,
    sessionCount: (report.sessions ?? []).length,
    trend: Array.from(bucketMap.values()),
    byModel,
    topSessions,
  };
}

export async function fetchUsageReport(
  http: AOHttpClient,
  options: { days: UsageRangeDays; offset?: number; tz?: string; projectId?: string },
): Promise<{ supported: boolean; report: UsageReportResponse | null }> {
  const tz =
    options.tz ||
    (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC') ||
    'UTC';
  try {
    const res = await http.request<UsageReportResponse>({
      method: 'GET',
      path: '/api/v1/usage/report',
      query: {
        days: options.days,
        offset: options.offset ?? 0,
        tz,
        projectId: options.projectId,
      },
    });
    return { supported: true, report: res ?? null };
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && err.status === 501)) {
      return { supported: false, report: null };
    }
    throw err;
  }
}

export async function fetchCompactSessionUsage(
  http: AOHttpClient,
  projectId?: string,
): Promise<CompactSessionUsageItem[]> {
  try {
    const res = await http.request<{ sessions?: CompactSessionUsageItem[] }>({
      method: 'GET',
      path: '/api/v1/usage/sessions',
      query: { projectId },
    });
    return Array.isArray(res?.sessions) ? res.sessions : [];
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && err.status === 501)) {
      return [];
    }
    throw err;
  }
}

export async function fetchUsageLimitWindows(
  http: AOHttpClient,
): Promise<UsageLimitWindowsResponse | null> {
  try {
    const res = await http.request<UsageLimitWindowsResponse>({
      method: 'GET',
      path: '/api/v1/usage/limit-windows',
    });
    return res ?? null;
  } catch (err) {
    if (isRouteNotFoundError(err) || (err instanceof AOApiError && err.status === 501)) {
      return null;
    }
    throw err;
  }
}
