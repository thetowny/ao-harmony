import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, TerminalSquare, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { AOApiClient } from '../../api/client';
import { AOApiError, isRouteNotFoundError } from '../../api/errors';
import { getPlatformBridge } from '../../bridge';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { HostConnectionBanner, NoHostEmptyState } from '../sessions/NoHostEmptyState';
import { MuxClient, muxRequest } from './muxClient';
import {
  closeShellTerminal, createShellTerminal, getSessionTerminal, listShellTerminals,
  type ShellTerminal, type TerminalTarget,
} from './terminalApi';
import './terminal.css';

const TerminalViewport = lazy(() => import('./TerminalViewport'));

function shellUnavailable(error: unknown): boolean {
  return isRouteNotFoundError(error) || (error instanceof AOApiError && error.status === 501);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '请检查主机连接后重试。';
}

interface TerminalTab extends TerminalTarget {
  shell?: ShellTerminal;
}

function TerminalWorkspace({ client, hostId, token, sessionId }: {
  client: AOApiClient;
  hostId: string;
  token: string;
  sessionId?: string;
}) {
  const { baseUrl } = client.http;
  const bridge = getPlatformBridge();
  const mux = useMemo(() => new MuxClient(bridge.transport, muxRequest(baseUrl, token!, hostId)), [bridge, baseUrl, token, hostId]);
  const queryClient = useQueryClient();
  const shellKey = ['terminal', 'shells', hostId, baseUrl] as const;
  const shellList = useQuery({ queryKey: shellKey, queryFn: () => listShellTerminals(client.http), retry: false });
  const session = useQuery({
    queryKey: ['terminal', 'session', hostId, baseUrl, sessionId],
    queryFn: () => getSessionTerminal(client, sessionId!),
    enabled: Boolean(sessionId),
    retry: false,
  });
  const [selectedId, setSelectedId] = useState<string>();
  const [visitedIds, setVisitedIds] = useState<string[]>([]);
  const [keyboardViewport, setKeyboardViewport] = useState<number>();
  const tabPrefix = useId();

  useEffect(() => bridge.system.onInsetsChange(({ keyboardHeight }) => {
    if (keyboardHeight <= 0) {
      setKeyboardViewport(undefined);
      return;
    }
    const availableHeight = Math.min(window.visualViewport?.height ?? Infinity, window.innerHeight - keyboardHeight);
    setKeyboardViewport(Math.round(Math.max(0, availableHeight)));
  }), [bridge]);

  const createShell = useMutation({
    mutationFn: () => createShellTerminal(client.http, { sessionId, projectId: session.data?.projectId }),
    async onSuccess(shell) {
      await queryClient.cancelQueries({ queryKey: shellKey, exact: true });
      queryClient.setQueryData<ShellTerminal[]>(shellKey, (current) => [
        ...(current ?? []).filter((item) => item.handleId !== shell.handleId), shell,
      ]);
      setSelectedId(shell.handleId);
    },
  });
  const closeShell = useMutation({
    async mutationFn(handleId: string) {
      try {
        await closeShellTerminal(client.http, handleId);
      } catch (error) {
        // A stale tab may already have been closed by another device.
        if (!(error instanceof AOApiError && error.status === 404 && error.code !== 'ROUTE_NOT_FOUND')) throw error;
      }
    },
    async onSuccess(_result, handleId) {
      await queryClient.cancelQueries({ queryKey: shellKey, exact: true });
      queryClient.setQueryData<ShellTerminal[]>(shellKey, (current) => current?.filter((item) => item.handleId !== handleId));
      setVisitedIds((ids) => ids.filter((id) => id !== handleId));
      setSelectedId((id) => id === handleId ? undefined : id);
    },
  });

  const tabs: TerminalTab[] = [];
  if (session.data?.target) tabs.push(session.data.target);
  for (const shell of shellList.data ?? []) {
    if ((shell.sessionId || undefined) !== sessionId || tabs.some((tab) => tab.id === shell.handleId)) continue;
    tabs.push({ id: shell.handleId, title: shell.title || shell.terminalTitle || 'Shell', projectId: shell.projectId, shell });
  }
  const activeTab = tabs.find((tab) => tab.id === selectedId) ?? tabs[0];
  const activeId = activeTab?.id;
  useEffect(() => {
    if (activeId) setVisitedIds((ids) => ids.includes(activeId) ? ids : [...ids, activeId]);
  }, [activeId]);

  const busy = createShell.isPending || closeShell.isPending;
  const canCreate = shellList.isSuccess && (!sessionId || session.isSuccess) && !busy;
  const mutationError = createShell.error ?? closeShell.error;
  const tabId = (id: string) => `${tabPrefix}-tab-${encodeURIComponent(id)}`;
  const panelId = (id: string) => `${tabPrefix}-panel-${encodeURIComponent(id)}`;

  function refresh() {
    void shellList.refetch();
    if (sessionId) void session.refetch();
  }

  return (
    <section
      className={`terminal-workspace${activeTab ? ' terminal-workspace-filled' : ''}${keyboardViewport === undefined ? '' : ' terminal-keyboard-open'}`}
      style={keyboardViewport === undefined ? undefined : { '--terminal-viewport-height': `${keyboardViewport}px` } as CSSProperties}
    >
      <header className="terminal-heading">
        <div>
          {sessionId && <Link className="terminal-text-button" to={`/sessions/${encodeURIComponent(sessionId)}`}>返回会话</Link>}
          <h1>{sessionId ? '会话终端' : '终端'}</h1>
        </div>
        <div className="terminal-heading-actions">
          <button type="button" className="terminal-icon" aria-label="刷新终端列表" disabled={busy || shellList.isFetching || session.isFetching} onClick={refresh}><RefreshCw size={17} /></button>
          <button type="button" className="ao-btn-primary terminal-create" disabled={!canCreate} onClick={() => {
            closeShell.reset();
            createShell.mutate();
          }}><Plus size={16} />{createShell.isPending ? '创建中…' : '新建 Shell'}</button>
        </div>
      </header>

      {shellList.isError && (
        <div className="terminal-notice" role="alert">
          <span>{shellUnavailable(shellList.error) ? '当前主机不支持独立 Shell。' : `无法读取终端列表。${errorMessage(shellList.error)}`}</span>
          <button type="button" className="terminal-text-button" onClick={refresh}>重试列表</button>
        </div>
      )}
      {session.isError && (
        <div className="terminal-notice" role="alert">
          <span>无法读取会话终端。{errorMessage(session.error)}</span>
          <button type="button" className="terminal-text-button" onClick={() => void session.refetch()}>重试会话</button>
        </div>
      )}
      {sessionId && session.isSuccess && !session.data.target && (
        <p className="terminal-notice" role="status">此会话没有可附加的主终端。{canCreate && '可以新建会话 Shell。'}</p>
      )}
      {mutationError && <p className="terminal-notice" role="alert">{createShell.error ? '新建 Shell 失败。' : '关闭 Shell 失败。'}{errorMessage(mutationError)}</p>}

      {activeTab ? (
        <>
          <div className="terminal-tabs-row">
            <div className="terminal-tabs" role="tablist" aria-label="终端标签">
              {tabs.map((tab, index) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  id={tabId(tab.id)}
                  aria-controls={panelId(tab.id)}
                  aria-selected={activeId === tab.id}
                  tabIndex={activeId === tab.id ? 0 : -1}
                  title={tab.title}
                  onClick={() => setSelectedId(tab.id)}
                  onKeyDown={(event) => {
                    const nextIndex = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                      : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined;
                    if (nextIndex === undefined) return;
                    event.preventDefault();
                    setSelectedId(tabs[nextIndex].id);
                    document.getElementById(tabId(tabs[nextIndex].id))?.focus();
                  }}
                >{tab.title}</button>
              ))}
            </div>
            {activeTab.shell && (
              <button type="button" className="terminal-icon" aria-label={`关闭 ${activeTab.title}`} disabled={busy} onClick={() => {
                createShell.reset();
                closeShell.mutate(activeTab.id);
              }}><X size={17} /></button>
            )}
          </div>
          {tabs.map((tab) => (
            <div key={tab.id} className="terminal-panel" role="tabpanel" id={panelId(tab.id)} aria-labelledby={tabId(tab.id)} hidden={activeId !== tab.id}>
              {tab.shell?.endedAt ? (
                <p className="terminal-notice" role="status">Shell 已退出。可关闭此标签或新建 Shell。</p>
              ) : (tab.id === activeId || visitedIds.includes(tab.id)) && (
                <Suspense fallback={<p className="terminal-notice" role="status">正在加载终端视图…</p>}>
                  <TerminalViewport target={tab} mux={mux} bridge={bridge} visible={activeId === tab.id} />
                </Suspense>
              )}
            </div>
          ))}
        </>
      ) : shellList.isPending || session.isLoading ? (
        <p className="terminal-notice" role="status">正在加载终端列表…</p>
      ) : !shellList.isError && !session.isError && (
        <div className="ao-card terminal-empty">
          <TerminalSquare size={24} />
          <div><h2>暂无 Shell 终端</h2><p>新建 Shell 后即可输入命令。</p></div>
        </div>
      )}
    </section>
  );
}

export function TerminalPage({ sessionId }: { sessionId?: string }) {
  const hydrated = useHostsStore((state) => state.hydrated);
  const hostId = useHostsStore((state) => state.activeHostId);
  const connection = useHostsStore((state) => hostId ? state.connectionStates[hostId] : undefined);
  const client = useActiveApiClient();

  if (!hydrated) return <p role="status">正在读取主机配置…</p>;
  if (!hostId) return <NoHostEmptyState description="配对一台 AO 主机后，即可打开会话终端和 Shell。" />;
  if (connection && !['connected', 'probing', 'idle'].includes(connection.status)) return <HostConnectionBanner />;
  if (!client?.http.token) {
    return <NoHostEmptyState title="主机配置不完整" description="请在主机管理中检查连接地址或重新配对。" />;
  }
  if (connection?.status !== 'connected') return <p role="status">正在连接 AO 主机…</p>;
  return <TerminalWorkspace key={JSON.stringify([hostId, client.http.baseUrl, sessionId])} client={client} hostId={hostId} token={client.http.token} sessionId={sessionId} />;
}
