import { isRouteNotFoundError } from './errors';
import type { AOHttpClient } from './httpClient';
import type { GlobalApprovalItem, GlobalApprovalsResult } from './types';

/**
 * Fetches desktop/site-level pending approvals (GET /api/v1/approvals).
 * Per M0 verification (docs/07), the mobile listener (:3011) returns 404 ROUTE_NOT_FOUND
 * for /api/v1/approvals*; this method degrades silently to { supported: false, pending: [] }.
 */
export async function listGlobalApprovals(
  client: AOHttpClient,
): Promise<GlobalApprovalsResult> {
  try {
    const res = await client.request<{ pending?: GlobalApprovalItem[] }>({
      method: 'GET',
      path: '/api/v1/approvals',
    });
    return {
      supported: true,
      pending: Array.isArray(res?.pending) ? res.pending : [],
    };
  } catch (err) {
    if (isRouteNotFoundError(err)) {
      return { supported: false, pending: [] };
    }
    throw err;
  }
}

export async function submitGlobalApprovalDecision(
  client: AOHttpClient,
  approvalId: string,
  decision: 'allow-once' | 'allow-site' | 'deny',
): Promise<{ supported: boolean; id?: string; decision?: string }> {
  try {
    const res = await client.request<{ id: string; decision: string }>({
      method: 'POST',
      path: `/api/v1/approvals/${encodeURIComponent(approvalId)}/decision`,
      body: { decision },
    });
    return { supported: true, ...res };
  } catch (err) {
    if (isRouteNotFoundError(err)) {
      return { supported: false };
    }
    throw err;
  }
}
