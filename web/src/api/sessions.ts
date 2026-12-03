import type { AOHttpClient } from './httpClient';
import type {
  AgentModelsResponse,
  DelegateTaskRequest,
  DelegateTaskResponse,
  ListAgentsResponse,
  SessionListQuery,
  SessionListResponse,
  SessionView,
  SpawnSessionRequest,
  SpawnSessionResponse,
} from './types';

export async function listSessions(
  client: AOHttpClient,
  query: SessionListQuery = {},
): Promise<SessionListResponse> {
  const res = await client.request<SessionListResponse>({
    method: 'GET',
    path: '/api/v1/sessions',
    query: {
      project: query.project,
      active: query.active,
      orchestratorOnly: query.orchestratorOnly,
      fresh: query.fresh,
      kind: query.kind,
      limit: query.limit,
      cursor: query.cursor,
      prState: query.prState,
    },
  });
  return {
    ...res,
    sessions: Array.isArray(res?.sessions) ? res.sessions : [],
  };
}

export async function getSession(
  client: AOHttpClient,
  sessionId: string,
  options: { timeoutMs?: number } = {},
): Promise<SessionView> {
  const res = await client.request<{ session: SessionView }>({
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    timeoutMs: options.timeoutMs,
  });
  return res.session;
}

export async function spawnSession(
  client: AOHttpClient,
  input: SpawnSessionRequest,
): Promise<SpawnSessionResponse> {
  return client.request<SpawnSessionResponse>({
    method: 'POST',
    path: '/api/v1/sessions',
    body: input,
    timeoutMs: 30_000,
  });
}

export async function renameSession(
  client: AOHttpClient,
  sessionId: string,
  displayName: string,
): Promise<{ ok: boolean; sessionId: string; displayName: string }> {
  return client.request({
    method: 'PATCH',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    body: { displayName },
  });
}

export async function deleteSession(
  client: AOHttpClient,
  sessionId: string,
  options: { cleanup?: boolean; keepArtifacts?: boolean } = {},
): Promise<{ ok: boolean; sessionId: string }> {
  return client.request({
    method: 'DELETE',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    query: {
      cleanup: options.cleanup,
      keepArtifacts: options.keepArtifacts,
    },
  });
}

export async function killSession(client: AOHttpClient, sessionId: string): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
    responseType: 'void',
  });
}

export async function restoreSession(
  client: AOHttpClient,
  sessionId: string,
): Promise<SessionView | undefined> {
  const res = await client.request<{ session?: SessionView } | undefined>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/restore`,
  });
  return res?.session;
}

export async function pinSession(client: AOHttpClient, sessionId: string): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/pin`,
    responseType: 'void',
  });
}

export async function unpinSession(client: AOHttpClient, sessionId: string): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/pin`,
    responseType: 'void',
  });
}

export async function sendSessionInput(
  client: AOHttpClient,
  sessionId: string,
  input: { message: string; attachment?: string; userAuthored?: boolean },
): Promise<{ ok: boolean; sessionId: string; message: string }> {
  return client.request({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/send`,
    body: input,
  });
}

export async function stopSessionTurn(client: AOHttpClient, sessionId: string): Promise<void> {
  await client.request<void>({
    method: 'POST',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/stop-turn`,
    responseType: 'void',
  });
}

export async function listOrchestrators(
  client: AOHttpClient,
  projectId?: string,
): Promise<SessionListResponse> {
  const res = await client.request<SessionListResponse>({
    method: 'GET',
    path: '/api/v1/orchestrators',
    query: { project: projectId },
  });
  return {
    ...res,
    sessions: Array.isArray(res?.sessions) ? res.sessions : [],
  };
}

export async function spawnOrchestrator(
  client: AOHttpClient,
  input: { projectId: string; harness?: string; model?: string; effort?: string },
): Promise<{ session: SessionView }> {
  return client.request({
    method: 'POST',
    path: '/api/v1/orchestrators',
    body: input,
    timeoutMs: 30_000,
  });
}

export async function delegateTask(
  client: AOHttpClient,
  input: DelegateTaskRequest,
): Promise<DelegateTaskResponse> {
  return client.request<DelegateTaskResponse>({
    method: 'POST',
    path: '/api/v1/orchestrators/delegate',
    body: input,
    timeoutMs: 30_000,
  });
}

export async function listAgents(client: AOHttpClient): Promise<ListAgentsResponse> {
  const res = await client.request<Partial<ListAgentsResponse>>({
    method: 'GET',
    path: '/api/v1/agents',
  });
  return {
    supported: Array.isArray(res?.supported) ? res.supported : [],
    installed: Array.isArray(res?.installed) ? res.installed : [],
    authorized: Array.isArray(res?.authorized) ? res.authorized : [],
  };
}

export async function listAgentModels(
  client: AOHttpClient,
  agent: string,
): Promise<AgentModelsResponse> {
  const res = await client.request<AgentModelsResponse>({
    method: 'GET',
    path: `/api/v1/agents/${encodeURIComponent(agent)}/models`,
  });
  return {
    ...res,
    models: Array.isArray(res?.models) ? res.models : [],
  };
}
