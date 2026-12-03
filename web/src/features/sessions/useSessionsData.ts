import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  isRouteNotFoundError,
  type AOStreamEvent,
  type SessionListQuery,
  type SessionView,
  type SpawnSessionRequest,
} from '../../api';
import { useActiveApiClient, useEventsStore, useHostsStore } from '../../stores';

export const sessionsQueryKeys = {
  hostRoot: (hostId: string | null) => ['ao', hostId ?? 'none'] as const,
  projects: (hostId: string | null) => ['ao', hostId ?? 'none', 'projects'] as const,
  project: (hostId: string | null, projectId: string) =>
    ['ao', hostId ?? 'none', 'project', projectId] as const,
  sessionsRoot: (hostId: string | null) => ['ao', hostId ?? 'none', 'sessions'] as const,
  sessions: (hostId: string | null, query?: SessionListQuery) =>
    ['ao', hostId ?? 'none', 'sessions', query?.project ?? 'all'] as const,
  agents: (hostId: string | null) => ['ao', hostId ?? 'none', 'agents'] as const,
  agentModels: (hostId: string | null, agentId: string) =>
    ['ao', hostId ?? 'none', 'agent-models', agentId] as const,
};

function isSessionOrProjectEvent(event: AOStreamEvent): boolean {
  const name = (event.event || '').toLowerCase();
  if (!name || name === 'cursor' || name === 'ping' || name === 'heartbeat') {
    return false;
  }
  return (
    name.startsWith('session') ||
    name.startsWith('project') ||
    name.startsWith('orchestrator') ||
    name.startsWith('approval') ||
    name.startsWith('turn') ||
    name.startsWith('conversation') ||
    name === 'refresh' ||
    name === 'message'
  );
}

const LIFECYCLE_COALESCE_MS = 250;
const STREAM_THROTTLE_MS = 800;

function isHighFrequencyStreamEvent(name: string): boolean {
  return (
    name.includes('conversation') ||
    name.includes('delta') ||
    name.includes('chunk') ||
    name.includes('token') ||
    name.includes('output') ||
    name.includes('terminal') ||
    name.includes('activity') ||
    name.includes('stream') ||
    name.includes('message')
  );
}

function isImmediateLifecycleEvent(event: AOStreamEvent): boolean {
  const name = (event.event || '').toLowerCase();
  if (isHighFrequencyStreamEvent(name)) {
    return false;
  }
  return (
    name.startsWith('session') ||
    name.startsWith('project') ||
    name.startsWith('orchestrator') ||
    name.startsWith('approval') ||
    name === 'refresh'
  );
}

/**
 * Subscribes to `useEventsStore` SSE events and Quick Tunnel poll ticks,
 * automatically invalidating React Query project & session lists for the active host.
 */
export function useSessionsRealtimeSync(): void {
  const queryClient = useQueryClient();
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const subscribeEvents = useEventsStore((s) => s.subscribeEvents);
  const subscribePollTicks = useEventsStore((s) => s.subscribePollTicks);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledDelayRef = useRef<number | null>(null);
  const pendingProjectsRef = useRef(false);

  useEffect(() => {
    if (!activeHostId) return;

    const invalidateBoards = (includeProjects: boolean) => {
      void queryClient.invalidateQueries({
        queryKey: sessionsQueryKeys.sessionsRoot(activeHostId),
      });
      if (includeProjects) {
        void queryClient.invalidateQueries({
          queryKey: sessionsQueryKeys.projects(activeHostId),
        });
      }
    };

    const scheduleCoalescedInvalidation = (delayMs: number, includeProjects: boolean) => {
      if (includeProjects) {
        pendingProjectsRef.current = true;
      }
      if (throttleTimerRef.current) {
        if (scheduledDelayRef.current !== null && delayMs < scheduledDelayRef.current) {
          clearTimeout(throttleTimerRef.current);
          throttleTimerRef.current = null;
          scheduledDelayRef.current = null;
        } else {
          return;
        }
      }
      scheduledDelayRef.current = delayMs;
      throttleTimerRef.current = setTimeout(() => {
        const shouldIncludeProjects = pendingProjectsRef.current;
        throttleTimerRef.current = null;
        scheduledDelayRef.current = null;
        pendingProjectsRef.current = false;
        invalidateBoards(shouldIncludeProjects);
      }, delayMs);
    };

    const unsubEvents = subscribeEvents((ev) => {
      if (!isSessionOrProjectEvent(ev)) return;
      if (isImmediateLifecycleEvent(ev)) {
        scheduleCoalescedInvalidation(LIFECYCLE_COALESCE_MS, true);
      } else {
        scheduleCoalescedInvalidation(STREAM_THROTTLE_MS, false);
      }
    });

    const unsubPoll = subscribePollTicks(() => {
      invalidateBoards(true);
    });

    return () => {
      unsubEvents();
      unsubPoll();
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      scheduledDelayRef.current = null;
      pendingProjectsRef.current = false;
    };
  }, [activeHostId, queryClient, subscribeEvents, subscribePollTicks]);
}

export function useProjectsQuery() {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  return useQuery({
    queryKey: sessionsQueryKeys.projects(activeHostId),
    queryFn: async () => {
      if (!client) return [];
      return client.listProjects();
    },
    enabled: Boolean(activeHostId && client),
  });
}

export function useProjectDetailQuery(projectId?: string) {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  return useQuery({
    queryKey: sessionsQueryKeys.project(activeHostId, projectId ?? ''),
    queryFn: async () => {
      if (!client || !projectId) return null;
      try {
        return await client.getProject(projectId);
      } catch (err) {
        if (isRouteNotFoundError(err)) return null;
        throw err;
      }
    },
    enabled: Boolean(activeHostId && client && projectId),
  });
}

export function useSessionsQuery(projectId?: string) {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  return useQuery({
    queryKey: sessionsQueryKeys.sessions(activeHostId, projectId ? { project: projectId } : undefined),
    queryFn: async () => {
      if (!client) return [];
      const res = await client.listSessions(projectId ? { project: projectId } : {});
      return res.sessions;
    },
    enabled: Boolean(activeHostId && client),
  });
}

export function useAgentsQuery(enabled = true) {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  return useQuery({
    queryKey: sessionsQueryKeys.agents(activeHostId),
    queryFn: async () => {
      if (!client) return { supported: [], installed: [], authorized: [] };
      try {
        return await client.listAgents();
      } catch (err) {
        if (isRouteNotFoundError(err)) {
          return { supported: [], installed: [], authorized: [] };
        }
        throw err;
      }
    },
    enabled: Boolean(enabled && activeHostId && client),
    staleTime: 60_000,
  });
}

export function useAgentModelsQuery(agentId: string) {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  return useQuery({
    queryKey: sessionsQueryKeys.agentModels(activeHostId, agentId),
    queryFn: async () => {
      if (!client || !agentId) return null;
      try {
        return await client.listAgentModels(agentId);
      } catch (err) {
        if (isRouteNotFoundError(err)) return null;
        throw err;
      }
    },
    enabled: Boolean(activeHostId && client && agentId),
    staleTime: 60_000,
  });
}

export function useSessionLifecycleMutations() {
  const queryClient = useQueryClient();
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const client = useActiveApiClient();

  const invalidateAll = async () => {
    if (!activeHostId) return;
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: sessionsQueryKeys.sessionsRoot(activeHostId),
      }),
      queryClient.invalidateQueries({
        queryKey: sessionsQueryKeys.projects(activeHostId),
      }),
    ]);
  };

  const interruptMutation = useMutation({
    mutationFn: async (session: SessionView) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      if (session.mode === 'tui') {
        await client.stopSessionTurn(session.id);
        return;
      }
      try {
        await client.interruptConversation(session.id);
      } catch (err) {
        if (isRouteNotFoundError(err)) {
          await client.stopSessionTurn(session.id);
          return;
        }
        throw err;
      }
    },
    onSuccess: invalidateAll,
  });

  const renameMutation = useMutation({
    mutationFn: async ({ sessionId, displayName }: { sessionId: string; displayName: string }) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      return client.renameSession(sessionId, displayName.trim());
    },
    onSuccess: invalidateAll,
  });

  const killMutation = useMutation({
    mutationFn: async (sessionId: string) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      await client.killSession(sessionId);
    },
    onSuccess: invalidateAll,
  });

  const restoreMutation = useMutation({
    mutationFn: async (sessionId: string) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      return client.restoreSession(sessionId);
    },
    onSuccess: invalidateAll,
  });

  const pinMutation = useMutation({
    mutationFn: async ({ sessionId, pinned }: { sessionId: string; pinned: boolean }) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      if (pinned) {
        await client.pinSession(sessionId);
      } else {
        await client.unpinSession(sessionId);
      }
    },
    onSuccess: invalidateAll,
  });

  const deleteMutation = useMutation({
    mutationFn: async ({
      sessionId,
      cleanup = true,
    }: {
      sessionId: string;
      cleanup?: boolean;
    }) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      return client.deleteSession(sessionId, { cleanup });
    },
    onSuccess: invalidateAll,
  });

  const spawnMutation = useMutation({
    mutationFn: async (payload: SpawnSessionRequest) => {
      if (!client) throw new Error('尚未连接到活跃主机');
      return client.spawnSession(payload);
    },
    onSuccess: invalidateAll,
  });

  return {
    interruptMutation,
    renameMutation,
    killMutation,
    restoreMutation,
    pinMutation,
    deleteMutation,
    spawnMutation,
  };
}
