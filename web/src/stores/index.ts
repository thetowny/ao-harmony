import { useMemo } from 'react';
import { useHostsStore } from './hostsStore';

export * from './settingsStore';
export * from './hostsStore';
export * from './eventsStore';

/**
 * Convenience hook for M1-2A (Projects/Sessions) and M1-2B (Chat/Approvals)
 * to obtain a ready-to-use AOApiClient bound to the currently active host.
 */
export function useActiveApiClient() {
  const activeHostId = useHostsStore((s) => s.activeHostId);
  const hosts = useHostsStore((s) => s.hosts);
  const tokensByHostId = useHostsStore((s) => s.tokensByHostId);
  const connectionStates = useHostsStore((s) => s.connectionStates);
  const getApiClientForHost = useHostsStore((s) => s.getApiClientForHost);

  return useMemo(() => {
    if (!activeHostId) return null;
    return getApiClientForHost(activeHostId);
  }, [activeHostId, hosts, tokensByHostId, connectionStates, getApiClientForHost]);
}
