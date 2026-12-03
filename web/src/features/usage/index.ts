import { createElement } from 'react';
import { useLocation } from 'react-router-dom';
import { NotificationsPage } from './NotificationsPage';
import { UsagePage } from './UsagePage';

export interface UsageNotificationsEntryProps {
  /** Optional explicit view mode; when omitted, automatically resolves from route pathname (/usage vs /notifications). */
  mode?: 'usage' | 'notifications';
}

/**
 * M2-C Usage Statistics & In-App Notifications Center entry point.
 * Compatible with both `/usage` and `/notifications`.
 */
export function UsageNotificationsEntry({ mode }: UsageNotificationsEntryProps = {}) {
  const location = useLocation();
  const effectiveMode =
    mode ?? (location.pathname.startsWith('/notifications') ? 'notifications' : 'usage');

  if (effectiveMode === 'notifications') {
    return createElement(NotificationsPage);
  }
  return createElement(UsagePage);
}

export { UsagePage } from './UsagePage';
export { NotificationsPage } from './NotificationsPage';
export { UsageTrendBarChart, UsageDistributionChart, type UsageChartMetric } from './UsageCharts';
export {
  aggregateUsageReport,
  formatCompactTokens,
  formatUsdFromNanos,
  nanosToUsd,
  type AggregatedUsageStats,
  type UsageBreakdownSlice,
  type UsageRangeDays,
  type UsageReportResponse,
  type UsageTrendBucket,
} from './usageApi';
