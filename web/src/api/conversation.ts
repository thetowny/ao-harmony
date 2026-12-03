import type { AOHttpClient } from './httpClient';
import type {
  AgentModelInfo,
  ConversationQuery,
  ConversationSettings,
  ConversationSnapshot,
  ResolveApprovalRequest,
  ResolveInputRequest,
  SendConversationMessageRequest,
  SendConversationMessageResponse,
  SessionHistoryResponse,
  StageAttachmentsRequest,
  StageAttachmentsResponse,
  SteerConversationRequest,
  SteerOrSendResponse,
} from './types';

/**
 * Reads conversation messages, activities (including approvals & user_input prompts),
 * turns, settings, and usage.
 * Verified in M0: GET /api/v1/sessions/{sessionId}/conversation
 */
export async function getConversation(
  client: AOHttpClient,
  sessionId: string,
  query: ConversationQuery = {},
): Promise<ConversationSnapshot> {
  const res = await client.request<ConversationSnapshot>({
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation`,
    query: {
      beforeSequence: query.beforeSequence,
      afterSequence: query.afterSequence,
      limit: query.limit,
      outputLimit: query.outputLimit,
    },
    timeoutMs: query.timeoutMs,
  });
  return {
    ...res,
    turns: Array.isArray(res?.turns) ? res.turns : [],
    messages: Array.isArray(res?.messages) ? res.messages : [],
    activities: Array.isArray(res?.activities) ? res.activities : [],
  };
}

/**
 * Cross Chat/TUI session turn history fallback.
 * Verified in M0: GET /api/v1/sessions/{sessionId}/history
 */
export async function getSessionHistory(
  client: AOHttpClient,
  sessionId: string,
  query: { offset?: number; limit?: number } = {},
): Promise<SessionHistoryResponse> {
  const res = await client.request<SessionHistoryResponse>({
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/history`,
    query: {
      offset: query.offset,
      limit: query.limit,
    },
  });
  return {
    turns: Array.isArray(res?.turns) ? res.turns : [],
    total: res?.total ?? 0,
    offset: res?.offset ?? 0,
  };
}

/**
 * Sends a user message to a Chat conversation (returns 202 Accepted).
 */
export async function sendConversationMessage(
  client: AOHttpClient,
  sessionId: string,
  body: SendConversationMessageRequest,
): Promise<SendConversationMessageResponse> {
  return client.request<SendConversationMessageResponse>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/messages`,
    body,
    timeoutMs: 30_000,
  });
}

export async function steerConversation(
  client: AOHttpClient,
  sessionId: string,
  body: SteerConversationRequest,
): Promise<{ providerTurnId?: string; activityId?: string }> {
  return client.request({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/steer`,
    body,
  });
}

export async function steerOrSendConversation(
  client: AOHttpClient,
  sessionId: string,
  body: SteerConversationRequest,
): Promise<SteerOrSendResponse> {
  return client.request<SteerOrSendResponse>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/steer-or-send`,
    body,
    timeoutMs: 30_000,
  });
}

export async function interruptConversation(
  client: AOHttpClient,
  sessionId: string,
  turnId?: string,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/interrupt`,
    body: turnId ? { turnId } : undefined,
    responseType: 'void',
  });
}

export async function compactConversation(
  client: AOHttpClient,
  sessionId: string,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/compact`,
    responseType: 'void',
  });
}

export async function updateConversationTitle(
  client: AOHttpClient,
  sessionId: string,
  title: string,
): Promise<void> {
  await client.request<void>({
    method: 'PUT',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/title`,
    body: { title },
    responseType: 'void',
  });
}

export async function getConversationModels(
  client: AOHttpClient,
  sessionId: string,
): Promise<{ models: AgentModelInfo[]; currentModel?: string }> {
  const res = await client.request<{ models?: AgentModelInfo[]; currentModel?: string }>({
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/models`,
  });
  return {
    models: Array.isArray(res?.models) ? res.models : [],
    currentModel: res?.currentModel,
  };
}

export async function updateConversationSettings(
  client: AOHttpClient,
  sessionId: string,
  settings: ConversationSettings,
): Promise<ConversationSettings> {
  return client.request<ConversationSettings>({
    method: 'PATCH',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/settings`,
    body: settings,
  });
}

/**
 * Stages image/document attachments for a session (POST /api/v1/sessions/{sessionId}/attachments).
 * Sends X-AO-Attachment-Upload: 1 and uses a generous timeout for mobile networks.
 */
export async function stageSessionAttachments(
  client: AOHttpClient,
  sessionId: string,
  body: StageAttachmentsRequest,
): Promise<StageAttachmentsResponse> {
  return client.request<StageAttachmentsResponse>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/attachments`,
    headers: { 'X-AO-Attachment-Upload': '1' },
    body,
    timeoutMs: 120_000,
  });
}

/**
 * Resolves a conversation-level tool permission approval (mobile primary approval path).
 * POST /api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve -> 204
 */
export async function resolveConversationApproval(
  client: AOHttpClient,
  sessionId: string,
  requestId: string,
  body: ResolveApprovalRequest,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/approvals/${encodeURIComponent(requestId)}/resolve`,
    body,
    responseType: 'void',
  });
}

/**
 * Resolves a conversation-level structured user input / elicitation prompt.
 * POST /api/v1/sessions/{sessionId}/conversation/inputs/{requestId}/resolve -> 204
 */
export async function resolveConversationInput(
  client: AOHttpClient,
  sessionId: string,
  requestId: string,
  body: ResolveInputRequest,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/inputs/${encodeURIComponent(requestId)}/resolve`,
    body,
    responseType: 'void',
  });
}
