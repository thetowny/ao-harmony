import {
  ArrowLeft,
  ArrowUpDown,
  Code2,
  FileArchive,
  FileCode,
  FileImage,
  FileJson,
  FileText,
  Film,
  Globe,
  Link2,
  Loader2,
  Music,
  Package,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { getPlatformBridge } from '../../bridge';
import { useActiveApiClient, useHostsStore } from '../../stores';
import { ArtifactPreviewer } from './ArtifactPreviewer';
import {
  deleteSessionArtifact,
  detectArtifactFormat,
  fetchGlobalArtifactSets,
  fetchSessionArtifacts,
  formatArtifactSize,
  formatArtifactTime,
  type ArtifactPreviewCategory,
  type KeptArtifactsSet,
  type SessionArtifactItem,
} from './artifactsApi';

type KindFilter = 'all' | 'image' | 'doc' | 'html' | 'code' | 'media';
type SortMode = 'updated' | 'name' | 'size';

export interface ArtifactsPageProps {
  sessionId?: string;
}

function getArtifactIcon(category: ArtifactPreviewCategory) {
  switch (category) {
    case 'image':
      return FileImage;
    case 'html':
      return Globe;
    case 'json':
      return FileJson;
    case 'code':
      return FileCode;
    case 'video':
      return Film;
    case 'audio':
      return Music;
    case 'markdown':
    case 'text':
    case 'pdf':
      return FileText;
    default:
      return FileArchive;
  }
}

function matchesKindFilter(category: ArtifactPreviewCategory, filter: KindFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'image') return category === 'image';
  if (filter === 'html') return category === 'html';
  if (filter === 'code') return category === 'code' || category === 'json' || category === 'text';
  if (filter === 'doc') return category === 'markdown' || category === 'pdf';
  if (filter === 'media') return category === 'video' || category === 'audio';
  return true;
}

export function ArtifactsPage({ sessionId: propSessionId }: ArtifactsPageProps = {}) {
  const params = useParams<{ sessionId?: string }>();
  const navigate = useNavigate();
  const routeSessionId = propSessionId || params.sessionId || null;

  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Single-session mode data
  const [sessionTitle, setSessionTitle] = useState<string>('');
  const [artifacts, setArtifacts] = useState<SessionArtifactItem[]>([]);

  // Global (/artifacts) mode data
  const [globalSets, setGlobalSets] = useState<KeptArtifactsSet[]>([]);
  const [selectedGlobalSessionId, setSelectedGlobalSessionId] = useState<string | null>(null);

  // Filters & selection
  const [searchQuery, setSearchQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [sortMode, setSortMode] = useState<SortMode>('updated');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const effectiveSessionId = routeSessionId || selectedGlobalSessionId;
  const hostId = activeHost?.id ?? '';
  const dataIdentity = `${hostId}|${routeSessionId ?? 'global'}`;
  const loadSeqRef = useRef(0);
  const identityRef = useRef(dataIdentity);
  identityRef.current = dataIdentity;
  const selectedGlobalSessionIdRef = useRef(selectedGlobalSessionId);
  selectedGlobalSessionIdRef.current = selectedGlobalSessionId;
  /**
   * P1-18: records which host/session actually owns the currently rendered
   * artifact list. Destructive actions (delete) are blocked unless this matches
   * the active host & session, and late responses from an earlier identity are
   * discarded.
   */
  const [loadedOwner, setLoadedOwner] = useState<{
    hostId: string;
    sessionId: string | null;
    identity: string;
  } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((prev) => (prev === msg ? null : prev));
    }, 2000);
  }, []);

  const loadData = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      const reqIdentity = dataIdentity;
      const reqHostId = hostId;
      const reqRouteSessionId = routeSessionId;
      if (!api) {
        setLoading(false);
        return;
      }
      if (!silent) setRefreshing(true);
      setErrorMsg(null);
      try {
        if (reqRouteSessionId) {
          const data = await fetchSessionArtifacts(api.http, reqRouteSessionId);
          if (seq !== loadSeqRef.current || reqIdentity !== identityRef.current) return;
          setSessionTitle(data.sessionTitle);
          setArtifacts(data.artifacts);
          setLoadedOwner({
            hostId: reqHostId,
            sessionId: reqRouteSessionId,
            identity: reqIdentity,
          });
        } else {
          const sets = await fetchGlobalArtifactSets(api.http);
          if (seq !== loadSeqRef.current || reqIdentity !== identityRef.current) return;
          setGlobalSets(sets);
          const currentSelected = selectedGlobalSessionIdRef.current;
          const nextSid =
            currentSelected && sets.some((s) => s.sessionId === currentSelected)
              ? currentSelected
              : sets[0]?.sessionId ?? null;
          setSelectedGlobalSessionId(nextSid);
          const chosen = sets.find((s) => s.sessionId === nextSid);
          setSessionTitle(chosen?.title || '');
          setArtifacts(chosen?.artifactFiles ?? []);
          setLoadedOwner({
            hostId: reqHostId,
            sessionId: nextSid,
            identity: reqIdentity,
          });
        }
      } catch (err) {
        if (seq === loadSeqRef.current && reqIdentity === identityRef.current) {
          setErrorMsg(err instanceof Error ? err.message : '加载产物列表失败');
        }
      } finally {
        if (seq === loadSeqRef.current && reqIdentity === identityRef.current) {
          setLoading(false);
          if (!silent) setRefreshing(false);
        }
      }
    },
    [api, dataIdentity, hostId, routeSessionId],
  );

  useEffect(() => {
    // P1-18: immediately invalidate in-flight loads and clear stale rows on
    // any host or session switch before starting the new load.
    loadSeqRef.current += 1;
    setLoadedOwner(null);
    setArtifacts([]);
    setGlobalSets([]);
    setSelectedGlobalSessionId(null);
    setSelectedPath(null);
    setSessionTitle('');
    setDeletingPath(null);
    setErrorMsg(null);
    setLoading(true);
    void loadData(false);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [api, hostId, routeSessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync displayed artifacts when switching sessions in global /artifacts view
  useEffect(() => {
    if (routeSessionId) return;
    if (!loadedOwner || loadedOwner.identity !== dataIdentity) return;
    const chosen = globalSets.find((s) => s.sessionId === selectedGlobalSessionId);
    setSessionTitle(chosen?.title || '');
    setArtifacts(chosen?.artifactFiles ?? []);
    setSelectedPath(null);
    setLoadedOwner({
      hostId,
      sessionId: chosen?.sessionId ?? null,
      identity: dataIdentity,
    });
  }, [dataIdentity, globalSets, hostId, routeSessionId, selectedGlobalSessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredArtifacts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = artifacts.filter((item) => {
      const fmt = detectArtifactFormat(item);
      if (!matchesKindFilter(fmt.category, kindFilter)) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q) ||
        fmt.extension.includes(q)
      );
    });

    return [...list].sort((a, b) => {
      if (sortMode === 'name') return a.name.localeCompare(b.name);
      if (sortMode === 'size') return b.size - a.size;
      return Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || '');
    });
  }, [artifacts, kindFilter, searchQuery, sortMode]);

  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1;
    return filteredArtifacts.findIndex((item) => item.path === selectedPath);
  }, [filteredArtifacts, selectedPath]);

  const selectedArtifact = selectedIndex >= 0 ? filteredArtifacts[selectedIndex] : null;

  const handleCopyShareLink = async (artifact: SessionArtifactItem) => {
    if (!artifact.shareUrl) return;
    const bridge = getPlatformBridge();
    await bridge.clipboard.writeText(artifact.shareUrl);
    bridge.haptics.impact('light');
    showToast(`已复制 ${artifact.name} 的分享链接`);
  };

  const isOwnerSynced = Boolean(
    !loading &&
      loadedOwner &&
      loadedOwner.identity === dataIdentity &&
      loadedOwner.hostId === hostId &&
      loadedOwner.sessionId &&
      loadedOwner.sessionId === effectiveSessionId,
  );

  const handleDeleteArtifact = async (artifact: SessionArtifactItem) => {
    if (!api || !isOwnerSynced || !loadedOwner?.sessionId || deletingPath) return;
    const targetSessionId = loadedOwner.sessionId;
    const targetIdentity = loadedOwner.identity;
    if (!window.confirm(`确定删除产物「${artifact.name}」吗？此操作不可撤销。`)) {
      return;
    }
    // Re-verify identity after confirmation dialog in case the user switched target.
    if (identityRef.current !== targetIdentity) return;
    setDeletingPath(artifact.path);
    try {
      await deleteSessionArtifact(api.http, targetSessionId, artifact.path);
      if (identityRef.current !== targetIdentity) return;
      getPlatformBridge().haptics.notification('success');
      if (selectedPath === artifact.path) setSelectedPath(null);
      showToast(`已删除 ${artifact.name}`);
      await loadData(true);
    } catch (err) {
      if (identityRef.current === targetIdentity) {
        setErrorMsg(err instanceof Error ? err.message : '删除产物失败');
      }
    } finally {
      if (identityRef.current === targetIdentity) setDeletingPath(null);
    }
  };

  const cycleSortMode = () => {
    setSortMode((prev) => (prev === 'updated' ? 'name' : prev === 'name' ? 'size' : 'updated'));
  };

  if (!activeHost || !api) {
    return (
      <div className="ao-card flex flex-col items-center gap-3 p-6 text-center">
        <div
          className="flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <Package className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-bold">产物与媒体预览</h1>
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            请先配对并连接一台 AO 主机，以浏览和预览会话交付物。
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary text-xs"
        >
          前往配对主机
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {routeSessionId && (
            <button
              type="button"
              onClick={() => navigate(`/sessions/${encodeURIComponent(routeSessionId)}`)}
              aria-label="返回会话"
              className="ao-btn-secondary shrink-0 p-2"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          <div className="min-w-0">
            <h1 className="truncate text-lg font-bold">
              {routeSessionId ? '会话产物' : '产物中心'}
            </h1>
            <p className="truncate text-xs" style={{ color: 'var(--muted)' }}>
              {sessionTitle
                ? `${sessionTitle} · ${artifacts.length} 个交付物`
                : `${activeHost.name} · 安全鉴权预览`}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadData(false)}
          disabled={refreshing}
          aria-label="刷新产物列表"
          className="ao-btn-secondary px-3 py-1.5 text-xs"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </div>

      {/* Global session selector when at /artifacts */}
      {!routeSessionId && globalSets.length > 0 && (
        <div className="flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="选择产物所属会话">
          {globalSets.map((set) => {
            const active = set.sessionId === selectedGlobalSessionId;
            return (
              <button
                key={set.sessionId}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelectedGlobalSessionId(set.sessionId)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                <span className="max-w-[140px] truncate">{set.title}</span>
                <span className="font-mono text-[10px] opacity-80">
                  ({set.artifactFiles.length})
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Search & Filter Controls */}
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2"
              style={{ color: 'var(--muted)' }}
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索产物文件名或路径..."
              aria-label="搜索产物"
              className="ao-input py-2 pl-9 text-xs"
            />
          </div>
          <button
            type="button"
            onClick={cycleSortMode}
            className="ao-btn-secondary shrink-0 px-2.5 py-2 text-xs"
            aria-label="切换排序方式"
          >
            <ArrowUpDown className="h-3.5 w-3.5" />
            <span>
              {sortMode === 'updated' ? '按时间' : sortMode === 'name' ? '按名称' : '按大小'}
            </span>
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="按类型筛选产物">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'image', label: '图片' },
              { id: 'doc', label: 'Markdown / PDF' },
              { id: 'html', label: 'HTML' },
              { id: 'code', label: '代码 / JSON' },
              { id: 'media', label: '音视频' },
            ] as const
          ).map((chip) => {
            const active = kindFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setKindFilter(chip.id)}
                className="rounded-xl border px-2.5 py-1 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-secondary)',
                      }
                }
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      </div>

      {toastMsg && (
        <div
          role="status"
          className="rounded-xl px-3.5 py-2 text-xs font-medium"
          style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
        >
          {toastMsg}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {errorMsg}
        </div>
      )}

      {/* Active Previewer */}
      {selectedArtifact && effectiveSessionId && isOwnerSynced && (
        <ArtifactPreviewer
          key={`${hostId}|${effectiveSessionId}|${selectedArtifact.path}`}
          api={api}
          hostId={hostId}
          sessionId={effectiveSessionId}
          artifact={selectedArtifact}
          onClose={() => setSelectedPath(null)}
          hasPrev={selectedIndex > 0}
          hasNext={selectedIndex >= 0 && selectedIndex < filteredArtifacts.length - 1}
          onPrev={() => {
            if (selectedIndex > 0) {
              setSelectedPath(filteredArtifacts[selectedIndex - 1].path);
            }
          }}
          onNext={() => {
            if (selectedIndex >= 0 && selectedIndex < filteredArtifacts.length - 1) {
              setSelectedPath(filteredArtifacts[selectedIndex + 1].path);
            }
          }}
          onRestored={() => void loadData(true)}
        />
      )}

      {/* Artifact List */}
      {loading ? (
        <div
          className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在获取产物清单...</span>
        </div>
      ) : filteredArtifacts.length === 0 ? (
        <div className="ao-card flex flex-col items-center gap-2.5 p-8 text-center">
          <div
            className="flex h-11 w-11 items-center justify-center rounded-2xl"
            style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
          >
            <Code2 className="h-5 w-5" />
          </div>
          <div className="text-sm font-semibold">
            {artifacts.length === 0 ? '暂无会话产物' : '没有符合筛选条件的产物'}
          </div>
          <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
            {artifacts.length === 0
              ? '当会话生成报告、图表、截图或 HTML 页面并注册为交付物后，将自动出现在这里。'
              : '可清空搜索词或切换类型筛选查看全部交付物。'}
          </p>
        </div>
      ) : (
        <section className="space-y-2" aria-label="产物文件列表">
          {filteredArtifacts.map((item) => {
            const fmt = detectArtifactFormat(item);
            const Icon = getArtifactIcon(fmt.category);
            const isSelected = item.path === selectedPath;
            return (
              <div
                key={item.path}
                data-testid={`artifact-row-${item.name}`}
                className="ao-card flex items-center gap-3 p-3 transition-colors"
                style={
                  isSelected
                    ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent-soft)' }
                    : undefined
                }
              >
                <button
                  type="button"
                  onClick={() => setSelectedPath(item.path)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <div
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{
                      backgroundColor: isSelected ? 'var(--accent-soft)' : 'var(--surface-elevated)',
                      color: isSelected ? 'var(--accent)' : 'var(--fg-secondary)',
                    }}
                  >
                    <Icon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold">{item.name}</span>
                      {item.shareUrl && (
                        <span
                          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                          style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
                        >
                          已发布
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]" style={{ color: 'var(--muted)' }}>
                      <span>{formatArtifactSize(item.size)}</span>
                      <span>·</span>
                      <span>{formatArtifactTime(item.updatedAt)}</span>
                      <span className="truncate font-mono">{item.path}</span>
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  {item.shareUrl && (
                    <button
                      type="button"
                      onClick={() => void handleCopyShareLink(item)}
                      aria-label={`复制 ${item.name} 分享链接`}
                      className="ao-btn-secondary p-2"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleDeleteArtifact(item)}
                    disabled={!isOwnerSynced || refreshing || deletingPath === item.path}
                    aria-label={`删除 ${item.name}`}
                    className="ao-btn-danger p-2"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
