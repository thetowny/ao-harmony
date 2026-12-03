import type { AOApiClient } from '../../api/client';
import type { AOHttpClient } from '../../api/httpClient';

const SHELL_TERMINALS = '/api/v1/shell-terminals';

export interface ShellTerminal {
  handleId: string;
  title: string;
  workingDir: string;
  createdAt: string;
  projectId?: string;
  sessionId?: string;
  terminalTitle?: string;
  endedAt?: string | null;
}

export interface TerminalTarget {
  id: string;
  projectId?: string;
  title: string;
}

export async function listShellTerminals(client: AOHttpClient): Promise<ShellTerminal[]> {
  const response = await client.request<{ shellTerminals: ShellTerminal[] | null }>({
    path: SHELL_TERMINALS,
  });
  return response.shellTerminals ?? [];
}

export async function createShellTerminal(
  client: AOHttpClient,
  scope: { sessionId?: string; projectId?: string },
): Promise<ShellTerminal> {
  const response = await client.request<{ shellTerminal: ShellTerminal }>({
    method: 'POST',
    path: SHELL_TERMINALS,
    body: { ...scope, startOnAttach: true },
  });
  return response.shellTerminal;
}

export function closeShellTerminal(client: AOHttpClient, handleId: string): Promise<void> {
  return client.request({
    method: 'DELETE',
    path: `${SHELL_TERMINALS}/${encodeURIComponent(handleId)}`,
    responseType: 'void',
  });
}

export async function getSessionTerminal(client: AOApiClient, sessionId: string) {
  const session = await client.getSession(sessionId);
  // Older TUI sessions can be resolved by session ID if they omit the PTY handle.
  const id = session.terminalHandleId || (session.mode === 'tui' ? session.id : undefined);
  const target: TerminalTarget | null = id ? {
    id,
    projectId: session.projectId,
    title: '会话主终端',
  } : null;
  return { target, projectId: session.projectId };
}
