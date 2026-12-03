import type { AOHttpClient } from './httpClient';
import type {
  NotificationItem,
  NotificationListQuery,
  NotificationListResponse,
} from './types';

export async function listNotifications(
  client: AOHttpClient,
  query: NotificationListQuery = {},
): Promise<NotificationListResponse> {
  const res = await client.request<Partial<NotificationListResponse>>({
    method: 'GET',
    path: '/api/v1/notifications',
    query: {
      status: query.status,
      limit: query.limit,
      cursor: query.cursor,
    },
  });
  return {
    notifications: Array.isArray(res?.notifications) ? res.notifications : [],
    unreadCount: typeof res?.unreadCount === 'number' ? res.unreadCount : 0,
    unresolvedCount: typeof res?.unresolvedCount === 'number' ? res.unresolvedCount : 0,
    nextCursor: res?.nextCursor,
  };
}

export async function markNotificationRead(
  client: AOHttpClient,
  notificationId: string,
  status: 'read' | 'unread' = 'read',
): Promise<NotificationItem | undefined> {
  const res = await client.request<{ notification?: NotificationItem }>({
    method: 'PATCH',
    path: `/api/v1/notifications/${encodeURIComponent(notificationId)}`,
    body: { status },
  });
  return res?.notification;
}

export async function deleteNotification(
  client: AOHttpClient,
  notificationId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    path: `/api/v1/notifications/${encodeURIComponent(notificationId)}`,
    responseType: 'void',
  });
}

export async function markAllNotificationsRead(client: AOHttpClient): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: '/api/v1/notifications/read-all',
    responseType: 'void',
  });
}

export async function clearNotifications(client: AOHttpClient): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    path: '/api/v1/notifications',
    responseType: 'void',
  });
}
