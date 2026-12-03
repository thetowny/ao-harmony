import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  History,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AOApiClient } from '../../api';
import { getPlatformBridge } from '../../bridge';
import { MarkdownContent } from '../chat/MarkdownContent';
import {
  base64ToBlobUrl,
  detectArtifactFormat,
  fetchArtifactBinaryBase64,
  fetchArtifactText,
  formatArtifactSize,
  formatArtifactTime,
  listArtifactVersions,
  restoreArtifactVersion,
  syncArtifactVersions,
  utf8ToBase64,
  type ArtifactVersionSummary,
  type SessionArtifactItem,
} from './artifactsApi';

export interface ArtifactPreviewerProps {
  api: AOApiClient;
  hostId?: string;
  sessionId: string;
  artifact: SessionArtifactItem;
  onClose?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  onRestored?: () => void;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;

const ARTIFACT_HTML_CSP = [
  "default-src 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data: blob:",
  "style-src 'unsafe-inline' data:",
  "script-src 'unsafe-inline' 'unsafe-eval' blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * Injects a strict CSP into a script-enabled HTML artifact preview.
 *
 * The iframe is sandboxed without `allow-same-origin`, so the artifact gets an
 * opaque origin and cannot read the app's localStorage. The CSP forbids every
 * network origin (including http:/https:/ws: to 127.0.0.1:3001) and restricts
 * media/image/font sub-resources to inline `data:` / `blob:` URIs only.
 *
 * P0-14 / REG-P0-01: never search untrusted HTML for `<head>`/`<html>` via
 * regex (which comments like `<!-- <head> -->` or leading elements can spoof).
 * Skip only an optional leading BOM, whitespace, and `<!DOCTYPE ...>` so the
 * HTML5 parser always places the `<meta>` CSP first inside `<head>`.
 */
export function withArtifactSandboxCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`;
  const preambleMatch = /^(\uFEFF?\s*(?:<!doctype\b[^>]*>\s*)?)/i.exec(html);
  const prefixLength = preambleMatch ? preambleMatch[0].length : 0;
  return `${html.slice(0, prefixLength)}${meta}${html.slice(prefixLength)}`;
}


export function ArtifactPreviewer({
  api,
  hostId = '',
  sessionId,
  artifact,
  onClose,
  onPrev,
  onNext,
  hasPrev = false,
  hasNext = false,
  onRestored,
}: ArtifactPreviewerProps) {
  const format = useMemo(() => detectArtifactFormat(artifact), [artifact]);
  const isTextKind =
    format.category === 'markdown' ||
    format.category === 'json' ||
    format.category === 'code' ||
    format.category === 'text' ||
    format.category === 'html';
  const isMediaBlobKind =
    format.category === 'image' ||
    format.category === 'pdf' ||
    format.category === 'video' ||
    format.category === 'audio';

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [binaryBase64, setBinaryBase64] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [contentRevision, setContentRevision] = useState(0);

  const [zoom, setZoom] = useState(1);
  const [fullscreenImage, setFullscreenImage] = useState(false);
  const [showRawSource, setShowRawSource] = useState(false);
  const [prettyJson, setPrettyJson] = useState(true);
  const [copiedKey, setCopiedKey] = useState<'content' | 'share' | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [actionToast, setActionToast] = useState<string | null>(null);

  // Version history state (P1-18: scoped to host + session + path)
  const targetKey = `${hostId}|${sessionId}|${artifact.path}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const versionSeqRef = useRef(0);
  const [showHistory, setShowHistory] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySupported, setHistorySupported] = useState(true);
  const [versions, setVersions] = useState<ArtifactVersionSummary[]>([]);
  const [versionsOwnerKey, setVersionsOwnerKey] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  const showTempToast = useCallback((msg: string) => {
    setActionToast(msg);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setActionToast((prev) => (prev === msg ? null : prev));
    }, 2200);
  }, []);

  useEffect(() => {
    setLoading(true);
    setErrorMsg(null);
    setTextContent(null);
    setBinaryBase64(null);
    setBlobUrl(null);
    setZoom(1);
    setFullscreenImage(false);
    setShowRawSource(false);

    let cancelled = false;
    let objectUrl: string | undefined;
    const run = async () => {
      try {
        if (isTextKind) {
          const text = await fetchArtifactText(api.http, sessionId, artifact);
          if (!cancelled) {
            setTextContent(text);
          }
        } else if (isMediaBlobKind) {
          const b64 = await fetchArtifactBinaryBase64(api.http, sessionId, artifact);
          if (cancelled) return;
          setBinaryBase64(b64);
          objectUrl = base64ToBlobUrl(b64, format.mimeType);
          setBlobUrl(objectUrl);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : '加载产物内容失败');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api.http, artifact, contentRevision, format.mimeType, isMediaBlobKind, isTextKind, sessionId]);

  // Immediately invalidate stale version history when switching artifacts/sessions/hosts (P1-18).
  useEffect(() => {
    versionSeqRef.current += 1;
    setVersions([]);
    setVersionsOwnerKey(null);
    setHistorySupported(true);
    setHistoryLoading(false);
    setRestoringVersion(null);
  }, [api.http, targetKey]);

  const loadVersions = useCallback(async () => {
    const seq = ++versionSeqRef.current;
    const reqKey = targetKey;
    const reqSessionId = sessionId;
    const reqPath = artifact.path;
    setHistoryLoading(true);
    try {
      const res = await listArtifactVersions(api.http, reqSessionId, reqPath);
      if (seq !== versionSeqRef.current || reqKey !== targetKeyRef.current) return;
      setHistorySupported(res.supported);
      setVersions(res.versions);
      setVersionsOwnerKey(reqKey);
    } catch (err) {
      if (seq === versionSeqRef.current && reqKey === targetKeyRef.current) {
        showTempToast(err instanceof Error ? err.message : '读取版本历史失败');
      }
    } finally {
      if (seq === versionSeqRef.current && reqKey === targetKeyRef.current) {
        setHistoryLoading(false);
      }
    }
  }, [api.http, artifact.path, sessionId, showTempToast, targetKey]);

  useEffect(() => {
    if (showHistory) {
      void loadVersions();
    }
  }, [showHistory, loadVersions]);

  const formattedText = useMemo(() => {
    if (textContent === null) return '';
    if (format.category === 'json' && prettyJson) {
      try {
        return JSON.stringify(JSON.parse(textContent), null, 2);
      } catch {
        return textContent;
      }
    }
    return textContent;
  }, [format.category, prettyJson, textContent]);

  const numberedLines = useMemo(() => {
    if (!formattedText) return [];
    return formattedText.split('\n');
  }, [formattedText]);

  const handleCopyContent = async () => {
    if (textContent === null) return;
    const bridge = getPlatformBridge();
    await bridge.clipboard.writeText(formattedText);
    bridge.haptics.impact('light');
    setCopiedKey('content');
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedKey((prev) => (prev === 'content' ? null : prev));
    }, 1800);
  };

  const handleCopyShareUrl = async () => {
    if (!artifact.shareUrl) return;
    const bridge = getPlatformBridge();
    await bridge.clipboard.writeText(artifact.shareUrl);
    bridge.haptics.impact('light');
    setCopiedKey('share');
    showTempToast('已复制公开分享链接');
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedKey((prev) => (prev === 'share' ? null : prev));
    }, 1800);
  };

  const handleDownload = async () => {
    if (downloading) return;
    const reqKey = targetKey;
    const reqSessionId = sessionId;
    const reqArtifact = artifact;
    const reqMime = format.mimeType;
    setDownloading(true);
    try {
      const bridge = getPlatformBridge();
      let dataBase64 = binaryBase64;
      if (dataBase64 === null) {
        if (textContent !== null) {
          dataBase64 = utf8ToBase64(textContent);
        } else {
          dataBase64 = await fetchArtifactBinaryBase64(api.http, reqSessionId, reqArtifact);
          if (reqKey === targetKeyRef.current) {
            setBinaryBase64(dataBase64);
          }
        }
      }
      await bridge.picker.saveOrShareFile({
        filename: reqArtifact.name,
        mimeType: reqMime,
        dataBase64,
      });
      bridge.haptics.notification('success');
      if (reqKey === targetKeyRef.current) {
        showTempToast(`已触发下载：${reqArtifact.name}`);
      }
    } catch (err) {
      if (reqKey === targetKeyRef.current) {
        showTempToast(err instanceof Error ? err.message : '下载产物失败');
      }
    } finally {
      if (reqKey === targetKeyRef.current) {
        setDownloading(false);
      }
    }
  };

  const handleSyncVersions = async () => {
    const seq = ++versionSeqRef.current;
    const reqKey = targetKey;
    const reqSessionId = sessionId;
    const reqPath = artifact.path;
    setHistoryLoading(true);
    try {
      const res = await syncArtifactVersions(api.http, reqSessionId, reqPath);
      if (seq !== versionSeqRef.current || reqKey !== targetKeyRef.current) return;
      setVersions(res.versions);
      setVersionsOwnerKey(reqKey);
      showTempToast('已同步最新版本快照');
    } catch (err) {
      if (seq === versionSeqRef.current && reqKey === targetKeyRef.current) {
        showTempToast(err instanceof Error ? err.message : '同步版本失败');
      }
    } finally {
      if (seq === versionSeqRef.current && reqKey === targetKeyRef.current) {
        setHistoryLoading(false);
      }
    }
  };

  const versionsSynced = !historyLoading && versionsOwnerKey === targetKey;

  const handleRestoreVersion = async (ver: number) => {
    if (!versionsSynced || restoringVersion !== null) return;
    const reqKey = targetKey;
    const reqSessionId = sessionId;
    const reqPath = artifact.path;
    setRestoringVersion(ver);
    try {
      await restoreArtifactVersion(api.http, reqSessionId, reqPath, ver);
      if (reqKey !== targetKeyRef.current) return;
      getPlatformBridge().haptics.notification('success');
      showTempToast(`已恢复至版本 v${ver}`);
      setContentRevision((revision) => revision + 1);
      await loadVersions();
      onRestored?.();
    } catch (err) {
      if (reqKey === targetKeyRef.current) {
        showTempToast(err instanceof Error ? err.message : '恢复版本失败');
      }
    } finally {
      if (reqKey === targetKeyRef.current) {
        setRestoringVersion(null);
      }
    }
  };

  return (
    <section
      aria-label={`产物预览：${artifact.name}`}
      data-testid="artifact-previewer"
      className="ao-card space-y-3 p-3.5 sm:p-4"
    >
      {/* Top Bar */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-bold">{artifact.name}</h2>
            <span
              className="shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] uppercase"
              style={{ backgroundColor: 'var(--surface-elevated)', color: 'var(--muted)' }}
            >
              {format.extension || format.category}
            </span>
          </div>
          <p className="mt-0.5 truncate font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
            {artifact.path} · {formatArtifactSize(artifact.size)} · {formatArtifactTime(artifact.updatedAt)}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {(hasPrev || hasNext) && (
            <>
              <button
                type="button"
                onClick={onPrev}
                disabled={!hasPrev}
                aria-label="上一个产物"
                className="ao-btn-secondary p-1.5"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={onNext}
                disabled={!hasNext}
                aria-label="下一个产物"
                className="ao-btn-secondary p-1.5"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭预览"
              className="ao-btn-secondary p-1.5"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Action Toolbar */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={downloading}
          className="ao-btn-primary px-2.5 py-1.5 text-xs"
        >
          {downloading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>下载 / 保存</span>
        </button>

        {isTextKind && textContent !== null && (
          <button
            type="button"
            onClick={() => void handleCopyContent()}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            {copiedKey === 'content' ? (
              <Check className="h-3.5 w-3.5" style={{ color: 'var(--success)' }} />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copiedKey === 'content' ? '已复制' : '复制内容'}</span>
          </button>
        )}

        {(format.category === 'markdown' || format.category === 'html') && (
          <button
            type="button"
            onClick={() => setShowRawSource((v) => !v)}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            {showRawSource ? <Eye className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
            <span>{showRawSource ? '视图预览' : '查看源码'}</span>
          </button>
        )}

        {format.category === 'json' && (
          <button
            type="button"
            onClick={() => setPrettyJson((v) => !v)}
            className="ao-btn-secondary px-2.5 py-1.5 text-xs"
          >
            <span>{prettyJson ? '原始 JSON' : '格式化 JSON'}</span>
          </button>
        )}

        {artifact.shareUrl && (
          <>
            <button
              type="button"
              onClick={() => void handleCopyShareUrl()}
              className="ao-btn-secondary px-2.5 py-1.5 text-xs"
            >
              {copiedKey === 'share' ? (
                <Check className="h-3.5 w-3.5" style={{ color: 'var(--success)' }} />
              ) : (
                <Link2 className="h-3.5 w-3.5" />
              )}
              <span>复制分享链接</span>
            </button>
            <button
              type="button"
              onClick={() =>
                void getPlatformBridge()
                  .openExternalUrl(artifact.shareUrl!)
                  .catch(() => {
                    // Blocked by the :3001/external-link policy.
                  })
              }
              className="ao-btn-secondary px-2.5 py-1.5 text-xs"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>打开链接</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => setShowHistory((v) => !v)}
          className="ao-btn-secondary ml-auto px-2.5 py-1.5 text-xs"
          aria-expanded={showHistory}
        >
          <History className="h-3.5 w-3.5" />
          <span>版本历史</span>
        </button>
      </div>

      {actionToast && (
        <div
          role="status"
          className="rounded-xl px-3 py-2 text-xs font-medium"
          style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          {actionToast}
        </div>
      )}

      {/* Optional Version History Drawer */}
      {showHistory && (
        <div
          data-testid="artifact-version-history"
          className="ao-card-elevated space-y-2 p-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">版本快照历史</span>
            {historySupported && (
              <button
                type="button"
                onClick={() => void handleSyncVersions()}
                disabled={historyLoading}
                className="ao-btn-secondary px-2 py-1 text-[11px]"
              >
                <RefreshCw className={`h-3 w-3 ${historyLoading ? 'animate-spin' : ''}`} />
                <span>同步快照</span>
              </button>
            )}
          </div>
          {historyLoading ? (
            <div className="flex items-center gap-2 py-2" style={{ color: 'var(--muted)' }}>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在加载版本历史...</span>
            </div>
          ) : !historySupported ? (
            <p className="m-0" style={{ color: 'var(--muted)' }}>
              当前守护进程版本未启用产物版本历史接口。
            </p>
          ) : versions.length === 0 ? (
            <p className="m-0" style={{ color: 'var(--muted)' }}>
              暂无历史版本记录，点击“同步快照”可捕获当前内容。
            </p>
          ) : (
            <div className="space-y-1.5">
              {versions.map((ver) => (
                <div
                  key={ver.version}
                  className="flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
                >
                  <div className="min-w-0">
                    <div className="font-mono font-semibold">
                      v{ver.version} · {ver.source === 'user' ? '手动' : ver.harness || 'Agent'}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      {formatArtifactSize(ver.size)} · {formatArtifactTime(ver.createdAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!versionsSynced || restoringVersion !== null}
                    onClick={() => void handleRestoreVersion(ver.version)}
                    className="ao-btn-secondary px-2 py-1 text-[11px]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{restoringVersion === ver.version ? '恢复中...' : '恢复'}</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Preview Body */}
      {loading ? (
        <div
          className="ao-card-elevated flex flex-col items-center justify-center gap-2 py-12 text-xs"
          style={{ color: 'var(--muted)' }}
        >
          <Loader2 className="h-5 w-5 animate-spin" />
          <span>正在携带鉴权凭据安全加载产物...</span>
        </div>
      ) : errorMsg ? (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 rounded-xl p-3.5 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>预览加载失败</span>
          </div>
          <p className="m-0">{errorMsg}</p>
          <button
            type="button"
            onClick={() => setContentRevision((revision) => revision + 1)}
            className="ao-btn-secondary px-2.5 py-1 text-xs"
          >
            重试加载
          </button>
        </div>
      ) : format.category === 'image' && blobUrl ? (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="缩小图片"
                onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Number((z - 0.25).toFixed(2))))}
                disabled={zoom <= MIN_ZOOM}
                className="ao-btn-secondary p-1.5"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="min-w-[46px] text-center font-mono text-xs">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                aria-label="放大图片"
                onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Number((z + 0.25).toFixed(2))))}
                disabled={zoom >= MAX_ZOOM}
                className="ao-btn-secondary p-1.5"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              {zoom !== 1 && (
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  className="ao-btn-secondary px-2 py-1 text-[11px]"
                >
                  重置
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setFullscreenImage(true)}
              className="ao-btn-secondary px-2.5 py-1 text-xs"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              <span>全屏查看</span>
            </button>
          </div>

          <div
            className="ao-card-elevated flex max-h-[60vh] items-center justify-center overflow-auto p-3"
            style={{ backgroundColor: 'var(--bg)' }}
          >
            <img
              src={blobUrl}
              alt={artifact.name}
              data-testid="artifact-image-preview"
              className="max-w-none rounded-lg transition-transform duration-150"
              style={{
                width: `${Math.round(zoom * 100)}%`,
                maxWidth: zoom <= 1 ? '100%' : 'none',
                height: 'auto',
              }}
            />
          </div>

          {fullscreenImage && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`全屏图片预览：${artifact.name}`}
              className="fixed inset-0 z-50 flex flex-col bg-black/90 p-4"
            >
              <div className="flex items-center justify-between gap-2 pb-3 text-white">
                <span className="truncate text-sm font-semibold">{artifact.name}</span>
                <button
                  type="button"
                  onClick={() => setFullscreenImage(false)}
                  aria-label="退出全屏"
                  className="inline-flex items-center gap-1 rounded-xl bg-white/15 px-3 py-1.5 text-xs font-medium text-white"
                >
                  <Minimize2 className="h-4 w-4" />
                  <span>退出全屏</span>
                </button>
              </div>
              <div className="flex flex-1 items-center justify-center overflow-auto">
                <img
                  src={blobUrl}
                  alt={artifact.name}
                  className="max-h-full max-w-full rounded-lg object-contain"
                />
              </div>
            </div>
          )}
        </div>
      ) : format.category === 'html' && textContent !== null && !showRawSource ? (
        <div className="space-y-2">
          <div
            className="rounded-xl border px-3 py-1.5 text-[11px]"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--muted)',
            }}
          >
            已启用隔离沙箱渲染（sandbox="allow-scripts"，无 allow-same-origin；严格 CSP 禁止网络连接，已阻断访问应用令牌、本地存储与原生桥）。
          </div>
          <iframe
            title={`HTML 沙箱预览：${artifact.name}`}
            data-testid="artifact-html-sandbox"
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={withArtifactSandboxCsp(textContent)}
            className="h-[460px] w-full rounded-xl border bg-white"
            style={{ borderColor: 'var(--border-strong)' }}
          />
        </div>
      ) : format.category === 'markdown' && textContent !== null && !showRawSource ? (
        <div
          data-testid="artifact-markdown-preview"
          className="ao-card-elevated max-h-[65vh] overflow-y-auto p-4 text-sm"
        >
          <MarkdownContent text={textContent} />
        </div>
      ) : isTextKind && textContent !== null ? (
        <div
          data-testid="artifact-code-preview"
          className="ao-card-elevated max-h-[65vh] overflow-auto font-mono text-xs leading-5"
          style={{ backgroundColor: 'var(--bg)' }}
        >
          <table className="w-full border-collapse">
            <tbody>
              {numberedLines.map((line, index) => (
                <tr key={index}>
                  <td
                    className="select-none border-r px-2.5 py-0.5 text-right align-top text-[11px]"
                    style={{
                      borderColor: 'var(--border)',
                      color: 'var(--muted)',
                      width: '1%',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {index + 1}
                  </td>
                  <td className="whitespace-pre px-3 py-0.5 align-top">{line || ' '}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : format.category === 'pdf' && blobUrl ? (
        <div className="space-y-2.5" data-testid="artifact-pdf-preview">
          <object
            data={blobUrl}
            type="application/pdf"
            aria-label={`PDF 预览：${artifact.name}`}
            className="h-[480px] w-full rounded-xl border"
            style={{ borderColor: 'var(--border-strong)' }}
          >
            <iframe
              title={`PDF 预览：${artifact.name}`}
              src={blobUrl}
              className="h-[480px] w-full rounded-xl border-0"
            />
          </object>
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--muted)',
            }}
          >
            <span>若移动端 WebView 无法内嵌渲染 PDF，请直接下载后用系统文档查看器打开。</span>
            <button
              type="button"
              onClick={() => void handleDownload()}
              className="ao-btn-secondary px-2.5 py-1 text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载 PDF</span>
            </button>
          </div>
        </div>
      ) : format.category === 'video' && blobUrl ? (
        <div className="ao-card-elevated overflow-hidden p-2" style={{ backgroundColor: '#000' }}>
          <video
            src={blobUrl}
            controls
            playsInline
            data-testid="artifact-video-preview"
            className="max-h-[60vh] w-full rounded-lg"
          >
            当前环境不支持直接播放此视频格式，请点击上方“下载 / 保存”。
          </video>
        </div>
      ) : format.category === 'audio' && blobUrl ? (
        <div className="ao-card-elevated p-4">
          <audio
            src={blobUrl}
            controls
            data-testid="artifact-audio-preview"
            className="w-full"
          />
        </div>
      ) : (
        <div className="ao-card-elevated flex flex-col items-center gap-3 p-6 text-center">
          <FileText className="h-8 w-8" style={{ color: 'var(--muted)' }} />
          <div className="space-y-1">
            <div className="text-sm font-semibold">该文件类型暂不支持在线预览</div>
            <p className="m-0 text-xs" style={{ color: 'var(--muted)' }}>
              {artifact.name}（{formatArtifactSize(artifact.size)}）可通过鉴权通道直接下载保存。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={downloading}
            className="ao-btn-primary text-xs"
          >
            <Download className="h-4 w-4" />
            <span>立即下载</span>
          </button>
        </div>
      )}
    </section>
  );
}
