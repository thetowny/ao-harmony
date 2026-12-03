import {
  isRouteNotFoundError,
  type AOApiClient,
  type ConversationActivity,
  type GlobalApprovalItem,
  type NotificationItem,
  type SessionView,
} from '../../api';
import {
  isActivityPending,
  isApprovalActivity,
  isUserInputActivity,
} from '../chat/chatHelpers';
import { isSessionTerminated } from '../sessions/sessionUtils';

export interface SessionPendingAction {
  key: string;
  session: SessionView;
  activity: ConversationActivity;
  kind: 'approval' | 'user_input';
  createdAtMs: number;
}

/**
 * A pending item derived from a session status or an unresolved `needs_input`
 * notification when the conversation has no structured approval/user_input
 * activity. TUI sessions and notification-only sessions use this path.
 */
export interface NotificationPendingAction {
  key: string;
  session: SessionView;
  notification?: NotificationItem;
  kind: 'needs_input';
  source: 'notification' | 'session';
  title: string;
  body?: string;
  mode: 'chat' | 'tui' | 'unknown';
  createdAtMs: number;
  unread: boolean;
}

export interface AggregatedApprovalsResult {
  /** Host whose API produced this snapshot; late results from another host are dropped. */
  hostId: string;
  globalSupported: boolean;
  globalPending: GlobalApprovalItem[];
  sessionActions: SessionPendingAction[];
  notificationActions: NotificationPendingAction[];
  scannedSessionCount: number;
  notifications: NotificationItem[];
  unreadNotifications: number;
  unresolvedNotifications: number;
  /** Human-readable per-source failures (network/auth/5xx). */
  errors: string[];
  /**
   * True only when every source answered successfully and pagination was
   * exhausted. The page may show "0 pending" only in that case (P1-11).
   */
  complete: boolean;
}

const MAX_CONCURRENT_CONVERSATION_FETCHES = 10;
const CONVERSATION_TIMEOUT_MS = 4_000;
const MAX_NOTIFICATION_PAGES = 10;
const MAX_SESSION_PAGES = 10;

interface NotificationsLoadResult {
  notifications: NotificationItem[];
  unreadCount: number;
  unresolvedCount: number;
  incomplete: boolean;
  error?: string;
}

interface SessionsLoadResult {
  sessions: SessionView[];
  incomplete: boolean;
  error?: string;
}

/**
 * Matches the notification center's working query (status=all, limit=50) and
 * retries unresolved/unread when the server reports pending counts but the
 * "all" page comes back empty. This keeps the approvals page aligned with
 * read-but-unresolved needs_input notifications.
 */
/**
 * P1-10: pending approvals are fetched from the dedicated `unresolved` view and
 * followed through every cursor page. A non-empty first page is no longer
 * mistaken for a complete scan, so an old unresolved item behind 50 history
 * rows still reaches the approvals center.
 */
async function loadNotificationsForApprovals(
  api: AOApiClient,
): Promise<NotificationsLoadResult> {
  const notifications: NotificationItem[] = [];
  const seen = new Set<string>();
  let unreadCount = 0;
  let unresolvedCount = 0;
  let error: string | undefined;

  const merge = (items: NotificationItem[]): void => {
    for (const item of items) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      notifications.push(item);
    }
  };

  // History for the notification tab: first "all" page only (display, not a
  // completeness source).
  try {
    const all = await api.listNotifications({ status: 'all', limit: 50 });
    merge(all.notifications);
    unreadCount = Math.max(unreadCount, all.unreadCount);
    unresolvedCount = Math.max(unresolvedCount, all.unresolvedCount);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  let cursor: string | undefined;
  let incomplete = false;
  for (let page = 0; page < MAX_NOTIFICATION_PAGES; page += 1) {
    try {
      const res = await api.listNotifications({
        status: 'unresolved',
        limit: 100,
        cursor,
      });
      merge(res.notifications);
      unreadCount = Math.max(unreadCount, res.unreadCount);
      unresolvedCount = Math.max(unresolvedCount, res.unresolvedCount);
      if (!res.nextCursor || res.nextCursor === cursor) {
        cursor = undefined;
        break;
      }
      cursor = res.nextCursor;
    } catch (err) {
      error = error ?? (err instanceof Error ? err.message : String(err));
      break;
    }
  }
  if (cursor) {
    incomplete = true;
  }
  const unresolvedSeen = notifications.filter(isNotificationUnresolved).length;
  if (unresolvedCount > unresolvedSeen) {
    // The server still reports more unresolved items than we could page in.
    incomplete = true;
  }

  return {
    notifications,
    unreadCount,
    unresolvedCount,
    incomplete,
    error,
  };
}

/** P1-10: consume the session-list cursor so later pages are scanned too. */
async function loadAllSessionsForApprovals(api: AOApiClient): Promise<SessionsLoadResult> {
  const sessions: SessionView[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let error: string | undefined;
  let incomplete = false;

  for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
    try {
      const res = await api.listSessions({ limit: 100, cursor });
      for (const session of res.sessions) {
        if (session?.id && !seen.has(session.id)) {
          seen.add(session.id);
          sessions.push(session);
        }
      }
      if (!res.nextCursor || res.nextCursor === cursor) {
        cursor = undefined;
        break;
      }
      cursor = res.nextCursor;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      break;
    }
  }
  if (cursor) {
    incomplete = true;
  }
  return { sessions, incomplete, error };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function normalizeStatus(value?: string | null): string {
  return (value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * Session needs an approval/input according to the OpenAPI SessionView status
 * (`needs_input`) or the session activity state (`waiting_input` / `blocked`).
 * `displayStatus` is the human label ("Needs input"/"Blocked").
 */
export function isSessionNeedsInput(session: SessionView): boolean {
  const status = normalizeStatus(session.status);
  const display = normalizeStatus(session.displayStatus);
  const activityState = normalizeStatus(session.activity?.state);
  return (
    status === 'needsinput' ||
    status === 'waitinginput' ||
    status === 'needsapproval' ||
    status === 'pendingapproval' ||
    status === 'approval' ||
    status === 'blocked' ||
    display === 'needsinput' ||
    display === 'waitinginput' ||
    display === 'needsapproval' ||
    display === 'pendingapproval' ||
    display === 'approval' ||
    display === 'blocked' ||
    activityState === 'waitinginput' ||
    activityState === 'needsapproval' ||
    activityState === 'pendingapproval' ||
    activityState === 'blocked'
  );
}

function notificationSessionId(notification: NotificationItem): string | undefined {
  if (notification.sessionId && notification.sessionId.trim()) {
    return notification.sessionId.trim();
  }
  const target = notification.target;
  if (target && typeof target === 'object' && typeof target.sessionId === 'string') {
    return target.sessionId.trim() || undefined;
  }
  return undefined;
}

function isNotificationUnresolved(notification: NotificationItem): boolean {
  return !notification.resolvedAt;
}

function isNeedsInputNotification(notification: NotificationItem): boolean {
  return notification.type === 'needs_input';
}

function isNotificationPendingForScan(notification: NotificationItem): boolean {
  return notification.status === 'unread' || isNotificationUnresolved(notification);
}

function notificationCreatedAtMs(notification: NotificationItem): number {
  return Date.parse(notification.createdAt || '') || 0;
}

function sessionActivityAtMs(session: SessionView): number {
  return (
    Date.parse(session.updatedAt || '') ||
    Date.parse(session.lastEventAt || '') ||
    Date.parse(session.activity?.lastActivityAt || '') ||
    0
  );
}

function buildNotificationAction(
  session: SessionView,
  notification?: NotificationItem,
): NotificationPendingAction {
  const mode: NotificationPendingAction['mode'] =
    session.mode === 'tui' ? 'tui' : session.mode === 'chat' ? 'chat' : 'unknown';
  const name = session.displayName?.trim() || session.id;
  const fallbackTitle = isSessionNeedsInput(session)
    ? `${name} 等待你的输入`
    : `${name} 有待处理审批`;
  const title = notification?.title?.trim() || fallbackTitle;
  const body =
    notification?.body?.trim() ||
    (isSessionNeedsInput(session)
      ? `会话状态：${session.displayStatus || session.status || 'needs_input'}`
      : '通知中心显示该会话仍在等待处理，但会话内暂无可操作的结构化审批卡片。');

  return {
    key: `notif:${session.id}:${notification?.id || 'session'}`,
    session,
    notification,
    kind: 'needs_input',
    source: notification ? 'notification' : 'session',
    title,
    body,
    mode,
    createdAtMs: notification ? notificationCreatedAtMs(notification) : sessionActivityAtMs(session),
    unread: notification?.status === 'unread',
  };
}

/**
 * Aggregates pending approvals across:
 * 1. Conversation-level approvals & structured user_input requests from
 *    non-terminated host sessions (chat and TUI).
 * 2. Unresolved `needs_input` notifications and `needs_input` session statuses
 *    that have no structured conversation activity (TUI/notification-only).
 * 3. Desktop/site-level global approvals (404-safe silent degradation).
 * 4. Host notifications (best-effort; status=all so history is distinguishable).
 */
export async function fetchAggregatedApprovals(
  api: AOApiClient,
  options: { hostId?: string } = {},
): Promise<AggregatedApprovalsResult> {
  const hostId = options.hostId ?? '';
  const errors: string[] = [];

  const globalPromise: Promise<{
    supported: boolean;
    pending: GlobalApprovalItem[];
    error?: string;
  }> = api
    .listGlobalApprovals()
    .then((res) => ({
      supported: res.supported,
      pending: res.pending,
      error: undefined,
    }))
    .catch((err) => {
      if (isRouteNotFoundError(err)) {
        // The only expected "unsupported" signal: the mobile listener has no
        // global approvals route. Everything else is a real failure (P1-11).
        return { supported: false, pending: [] as GlobalApprovalItem[], error: undefined };
      }
      return {
        supported: false,
        pending: [] as GlobalApprovalItem[],
        error: err instanceof Error ? err.message : String(err),
      };
    });

  // P1-10: scan every session page, not only the first 100.
  const sessionsPromise = loadAllSessionsForApprovals(api);

  const notificationsPromise = loadNotificationsForApprovals(api);

  const [globalResult, sessionsResult, notifResult] = await Promise.all([
    globalPromise,
    sessionsPromise,
    notificationsPromise,
  ]);

  if (globalResult.error) {
    errors.push(`全局审批加载失败：${globalResult.error}`);
  }
  if (sessionsResult.error) {
    errors.push(`会话列表加载失败：${sessionsResult.error}`);
  }
  if (notifResult.error) {
    errors.push(`通知加载失败：${notifResult.error}`);
  }
  let incomplete = sessionsResult.incomplete || notifResult.incomplete;

  const listedSessions = sessionsResult.sessions;

  const notifications = notifResult.notifications;
  const unreadNotifications = Math.max(
    typeof notifResult.unreadCount === 'number' ? notifResult.unreadCount : 0,
    notifications.filter((n) => n.status === 'unread').length,
  );
  const unresolvedNotifications = Math.max(
    typeof notifResult.unresolvedCount === 'number' ? notifResult.unresolvedCount : 0,
    notifications.filter(isNotificationUnresolved).length,
  );

  // P1-19: classify terminated sessions FIRST using the shared predicate so
  // residual needs_input notifications never resurrect a closed/failed session.
  const terminatedSessionIds = new Set<string>();
  const sessionMap = new Map<string, SessionView>();
  for (const session of listedSessions) {
    if (!session?.id) continue;
    if (isSessionTerminated(session)) {
      terminatedSessionIds.add(session.id);
    } else {
      sessionMap.set(session.id, session);
    }
  }

  // Newest unresolved needs_input notification per session, used both for
  // priority scanning and for the fallback card title/body/mark-read action.
  const primaryNeedsInputBySession = new Map<string, NotificationItem>();
  for (const notification of notifications) {
    if (!isNeedsInputNotification(notification) || !isNotificationUnresolved(notification)) {
      continue;
    }
    const sessionId = notificationSessionId(notification);
    if (!sessionId || terminatedSessionIds.has(sessionId)) continue;
    const previous = primaryNeedsInputBySession.get(sessionId);
    if (!previous || notificationCreatedAtMs(notification) >= notificationCreatedAtMs(previous)) {
      primaryNeedsInputBySession.set(sessionId, notification);
    }
  }

  // Notification-only sessions may be absent from the session pages; skip any
  // session already known to be terminated.
  const missingSessionIds = new Set<string>();
  for (const notification of notifications) {
    if (!isNotificationPendingForScan(notification)) continue;
    const sessionId = notificationSessionId(notification);
    if (sessionId && !sessionMap.has(sessionId) && !terminatedSessionIds.has(sessionId)) {
      missingSessionIds.add(sessionId);
    }
  }

  const sessionLookupErrors: string[] = [];
  const fetchedSessions = await mapWithConcurrency(
    Array.from(missingSessionIds),
    MAX_CONCURRENT_CONVERSATION_FETCHES,
    async (sessionId): Promise<SessionView | null> => {
      try {
        // P1-09: the deadline is passed to the transport so the underlying
        // request is really aborted, not merely abandoned by Promise.race.
        return await api.getSession(sessionId, { timeoutMs: CONVERSATION_TIMEOUT_MS });
      } catch (err) {
        if (!isRouteNotFoundError(err)) {
          sessionLookupErrors.push(err instanceof Error ? err.message : String(err));
        }
        const notification =
          primaryNeedsInputBySession.get(sessionId) ||
          notifications.find((n) => notificationSessionId(n) === sessionId);
        // Keep a navigable stub if the session endpoint is unavailable.
        return {
          id: sessionId,
          projectId: notification?.projectId || 'unknown',
          displayName: notification?.title || sessionId,
          mode: 'unknown',
        };
      }
    },
  );
  if (sessionLookupErrors.length > 0) {
    incomplete = true;
    errors.push(
      `有 ${sessionLookupErrors.length} 个通知关联会话详情读取失败：${sessionLookupErrors[0]}`,
    );
  }

  for (const session of fetchedSessions) {
    if (!session?.id) continue;
    if (isSessionTerminated(session)) {
      terminatedSessionIds.add(session.id);
      primaryNeedsInputBySession.delete(session.id);
    } else {
      sessionMap.set(session.id, session);
    }
  }

  const allSessions = Array.from(sessionMap.values()).filter((s) => !isSessionTerminated(s));

  // TUI sessions cannot expose conversation activities (the endpoint 404s), so
  // only fetch them when they already have a needs_input status/notification.
  // This keeps the full non-terminated session list visible without issuing a
  // doomed conversation request for every terminal session on a large host.
  const conversationTargets = allSessions.filter((session) => {
    if (session.mode === 'tui') {
      return isSessionNeedsInput(session) || primaryNeedsInputBySession.has(session.id);
    }
    return true;
  });

  const conversationErrors: string[] = [];
  const perSessionResults = await mapWithConcurrency(
    conversationTargets,
    MAX_CONCURRENT_CONVERSATION_FETCHES,
    async (session): Promise<SessionPendingAction[]> => {
      try {
        const snapshot = await api.getConversation(session.id, {
          limit: 100,
          timeoutMs: CONVERSATION_TIMEOUT_MS,
        });
        const pending: SessionPendingAction[] = [];
        for (const activity of snapshot.activities) {
          if (!isActivityPending(activity)) continue;
          if (!isApprovalActivity(activity) && !isUserInputActivity(activity)) continue;
          const kind = isApprovalActivity(activity) ? 'approval' : 'user_input';
          pending.push({
            key: `${session.id}:${activity.id}:${activity.requestId || activity.sequence}`,
            session,
            activity,
            kind,
            createdAtMs: Date.parse(activity.createdAt || '') || 0,
          });
        }
        return pending;
      } catch (err) {
        // TUI/non-chat sessions legitimately 404 on the conversation endpoint.
        // Any other failure means this scan is incomplete, not "no pending".
        if (!isRouteNotFoundError(err)) {
          conversationErrors.push(err instanceof Error ? err.message : String(err));
        }
        return [];
      }
    },
  );

  if (conversationErrors.length > 0) {
    incomplete = true;
    errors.push(
      `有 ${conversationErrors.length} 个会话的待处理项读取失败：${conversationErrors[0]}`,
    );
  }

  const sessionActions = perSessionResults
    .flat()
    .sort((a, b) => {
      if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
      return b.activity.sequence - a.activity.sequence;
    });

  const sessionsWithStructured = new Set(
    perSessionResults.filter((actions) => actions.length > 0).map((actions) => actions[0].session.id),
  );

  const notificationActions: NotificationPendingAction[] = [];
  for (const session of allSessions) {
    if (sessionsWithStructured.has(session.id)) continue;
    const notification = primaryNeedsInputBySession.get(session.id);
    if (!notification && !isSessionNeedsInput(session)) continue;
    notificationActions.push(buildNotificationAction(session, notification));
  }
  notificationActions.sort((a, b) => b.createdAtMs - a.createdAtMs);

  return {
    hostId,
    globalSupported: globalResult.supported,
    globalPending: globalResult.pending,
    sessionActions,
    notificationActions,
    scannedSessionCount: allSessions.length,
    notifications,
    unreadNotifications,
    unresolvedNotifications,
    errors,
    complete: errors.length === 0 && !incomplete,
  };
}
