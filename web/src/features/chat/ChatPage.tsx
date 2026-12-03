import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Clock,
  FileText,
  History,
  ImagePlus,
  Loader2,
  MessageSquare,
  Paperclip,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AOApiError,
  type AOApiClient,
  type ConversationMessage,
  type ConversationSnapshot,
  type HistoryTurn,
  type SessionView,
} from '../../api';
import { getPlatformBridge } from '../../bridge';
import { useActiveApiClient, useEventsStore, useHostsStore } from '../../stores';
import { ActivityBlock, ActivityGroupBlock } from './ActivityBlock';
import { ApprovalCard } from './ApprovalCard';
import {
  buildTimelineGroups,
  buildTimelineItems,
  createClientMessageId,
  fileToBase64,
  formatFileSize,
  formatShortTime,
  getActiveRunningTurn,
  getSessionStatusMeta,
  isActivityPending,
  isApprovalActivity,
  isAutomationReportMessage,
  isConversationRunning,
  isCrossSessionDispatchMessage,
  isEventRelevantToSession,
  isImageContentItem,
  isUserInputActivity,
  normalizeConversationContent,
  mergeConversationSnapshots,
  pickFilesViaBridge,
  pickImagesViaBridge,
  saveLastOpenedSession,
  toDraftAttachment,
  type PendingDraftAttachment,
} from './chatHelpers';
import { MarkdownContent } from './MarkdownContent';
import { MessageAttachments, type CachedMessageAttachment } from './MessageAttachments';
import { ScopedMessageAttachmentCache } from './attachmentCache';

interface ChatPageProps {
  sessionId: string;
}

interface OptimisticQueuedMessage {
  clientMessageId: string;
  text: string;
  state: 'sending' | 'queued' | 'running';
  createdAt: string;
  attachments: CachedMessageAttachment[];
}

interface LightboxImage {
  src: string;
  alt: string;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;
/**
 * P1-05/P1-15: one composer submission has a hard attachment budget. This keeps
 * Base64 out of a single oversized bridge payload and bounds the attachment LRU.
 */
const MAX_DRAFT_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_DRAFT_SINGLE_BYTES = 16 * 1024 * 1024;
const MAX_DRAFT_ATTACHMENTS = 6;

export function ChatPage({ sessionId }: ChatPageProps) {
  const navigate = useNavigate();
  const api = useActiveApiClient();
  const activeHost = useHostsStore((s) => s.getActiveHost());
  const streamStatus = useEventsStore((s) => s.status);
  const streamMode = useEventsStore((s) => s.mode);
  const subscribeEvents = useEventsStore((s) => s.subscribeEvents);
  const subscribePollTicks = useEventsStore((s) => s.subscribePollTicks);

  const [session, setSession] = useState<SessionView | null>(null);
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const currentSessionKey = `${activeHost?.id ?? ''}|${sessionId}`;
  const [snapshotOwnerKey, setSnapshotOwnerKey] = useState<string>('');
  const [historyTurns, setHistoryTurns] = useState<HistoryTurn[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [viewMode, setViewMode] = useState<'conversation' | 'history'>('conversation');
  const [historyFallbackReason, setHistoryFallbackReason] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [showAutomationReports, setShowAutomationReports] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Composer state
  const [draftText, setDraftText] = useState('');
  const [attachments, setAttachments] = useState<PendingDraftAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [queuedNotice, setQueuedNotice] = useState<string | null>(null);
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticQueuedMessage[]>([]);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

  // Scroll tracking
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lightboxTouchStartYRef = useRef<number | null>(null);
  const attachmentCacheRef = useRef(new ScopedMessageAttachmentCache());
  /** Bumped on every host/session switch; stale async completions are dropped. */
  const sessionGenerationRef = useRef(0);
  const sessionKeyRef = useRef('');
  const draftBySessionRef = useRef<
    Map<string, { text: string; attachments: PendingDraftAttachment[] }>
  >(new Map());
  const latestDraftRef = useRef('');
  const latestAttachmentsRef = useRef<PendingDraftAttachment[]>([]);
  const isNearBottomRef = useRef(true);
  const needsInitialScrollRef = useRef(true);
  const userScrolledRef = useRef(false);
  const lastProgrammaticScrollAtRef = useRef(0);
  const lastLatestSequenceRef = useRef(0);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);

  // Remember last opened session for /chat quick resume
  useEffect(() => {
    saveLastOpenedSession(activeHost?.id ?? null, sessionId);
  }, [activeHost?.id, sessionId]);

  latestDraftRef.current = draftText;
  latestAttachmentsRef.current = attachments;

  const cacheMessageAttachments = useCallback(
    (clientMessageId: string, attachments: CachedMessageAttachment[]) => {
      // Strict identity: host + session + client message id. Message text is
      // never used as a key, so repeated phrases cannot pull another image.
      attachmentCacheRef.current.set(
        activeHost?.id,
        sessionId,
        clientMessageId,
        attachments,
      );
    },
    [activeHost?.id, sessionId],
  );

  const getCachedMessageAttachments = useCallback(
    (message: ConversationMessage): CachedMessageAttachment[] | undefined => {
      // Assistant/system messages never inherit a user's cached attachments.
      if (message.role !== 'user') return undefined;
      const cache = attachmentCacheRef.current;
      const hostId = activeHost?.id;
      return (
        cache.get(hostId, sessionId, message.id) ??
        (message.clientMessageId
          ? cache.get(hostId, sessionId, message.clientMessageId)
          : undefined)
      );
    },
    [activeHost?.id, sessionId],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    setHasUnreadBelow(false);
    isNearBottomRef.current = true;
    const el = scrollContainerRef.current;
    if (!el) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    lastProgrammaticScrollAtRef.current = Date.now();
    // Scroll only the timeline container to its reachable bottom; never scroll
    // the outer page/header away.
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: maxScrollTop, behavior });
    } else {
      el.scrollTop = maxScrollTop;
    }
  }, []);

  const loadHistory = useCallback(
    async (silent = false) => {
      if (!api) return;
      const generation = sessionGenerationRef.current;
      if (!silent) setRefreshing(true);
      try {
        const hist = await api.getSessionHistory(sessionId, { offset: 0, limit: 50 });
        if (generation !== sessionGenerationRef.current) return;
        setHistoryTurns(hist.turns);
        setHistoryTotal(hist.total);
      } catch (err) {
        if (generation === sessionGenerationRef.current && !silent) {
          setErrorMsg(err instanceof Error ? err.message : '加载历史轮次失败');
        }
      } finally {
        if (generation === sessionGenerationRef.current && !silent) setRefreshing(false);
      }
    },
    [api, sessionId],
  );

  const loadConversation = useCallback(
    async (options: { silent?: boolean; forceReplace?: boolean } = {}) => {
      if (!api) return;
      const { silent = false, forceReplace = false } = options;
      // P1-13: snapshot the session generation; anything that completes after
      // a host/session switch is discarded before touching state.
      const generation = sessionGenerationRef.current;
      if (!silent) setRefreshing(true);

      try {
        // Fetch session metadata in parallel (best-effort)
        const sessionPromise = api.getSession(sessionId).catch(() => null);
        const convPromise = api.getConversation(sessionId, { limit: 100 });
        const [sessionRes, convRes] = await Promise.allSettled([sessionPromise, convPromise]);
        if (generation !== sessionGenerationRef.current) return;

        if (sessionRes.status === 'fulfilled' && sessionRes.value) {
          setSession(sessionRes.value);
        }

        if (convRes.status === 'fulfilled') {
          const incoming = convRes.value;
          // Bind optimistic attachments to the authoritative server id before
          // rendering the message list, and evict temporary copies once the
          // server already returns authoritative image data/URIs (P1-15).
          const hostId = activeHost?.id;
          for (const message of incoming.messages) {
            if (message.role === 'user' && message.clientMessageId) {
              const items = Array.isArray(message.content) ? message.content : [];
              const imageItems = items.filter(
                (entry) =>
                  entry.type === 'image' || (entry.mimeType ?? '').toLowerCase().startsWith('image/'),
              );
              const serverHasAllImages =
                imageItems.length > 0 && imageItems.every((entry) => Boolean(entry.data || entry.uri));
              if (serverHasAllImages) {
                attachmentCacheRef.current.delete(hostId, sessionId, message.clientMessageId);
                attachmentCacheRef.current.delete(hostId, sessionId, message.id);
              } else {
                attachmentCacheRef.current.bindClientToServer(
                  hostId,
                  sessionId,
                  message.clientMessageId,
                  message.id,
                );
              }
            }
          }
          setErrorMsg(null);
          setHistoryFallbackReason(null);

          for (const message of incoming.messages) {
            if (
              isAutomationReportMessage(message) ||
              isCrossSessionDispatchMessage(message) ||
              message.origin ||
              message.authoredByUser === false
            ) {
              const text = message.text || '';
              const lower = text.toLowerCase();
              const reportMarker =
                lower.includes('reports since your previous turn:') ||
                lower.includes('orchestrator pending messages in enqueue order.') ||
                lower.includes('<system_message>');
              const fromAo = /^\s*\[from ao-/i.test(text);
              // Never print message text/tokens; only field shapes and markers.
              console.info(
                `[AO] chat message meta id=${message.id} role=${message.role} origin=${message.origin || 'none'} authoredByUser=${String(message.authoredByUser)} senderSessionId=${message.senderSessionId || 'none'} textLength=${text.length} reportMarker=${String(reportMarker)} fromAo=${String(fromAo)}`,
              );
            }
          }

          setSnapshotOwnerKey(`${activeHost?.id ?? ''}|${sessionId}`);
          setSnapshot((prev) => {
            const merged = mergeConversationSnapshots(
              prev,
              incoming,
              forceReplace || !prev ? 'replace' : 'append',
            );
            return merged;
          });

          // Reconcile optimistic messages only by the reliable client message
          // id. Body text is not an identity: two intentional identical
          // messages must not cancel each other out (P1-15).
          setOptimisticMessages((prev) =>
            prev.filter(
              (opt) =>
                !incoming.messages.some(
                  (m) => m.clientMessageId && m.clientMessageId === opt.clientMessageId,
                ),
            ),
          );

          const nextSeq = incoming.latestSequence ?? 0;
          const prevSeq = lastLatestSequenceRef.current;
          lastLatestSequenceRef.current = Math.max(prevSeq, nextSeq);

          if (prevSeq > 0 && nextSeq > prevSeq) {
            if (isNearBottomRef.current) {
              requestAnimationFrame(() => scrollToBottom('smooth'));
            } else {
              setHasUnreadBelow(true);
            }
          } else if (prevSeq === 0 && nextSeq > 0) {
            requestAnimationFrame(() => {
              if (!userScrolledRef.current) {
                scrollToBottom('auto');
              }
            });
          }
        } else {
          const err = convRes.reason;
          const shouldFallbackToHistory =
            err instanceof AOApiError &&
            (err.status === 404 || err.status === 400 || err.status === 409 || err.status === 422);

          if (shouldFallbackToHistory) {
            setHistoryFallbackReason('当前会话不是 Chat 控制器模式，已自动切换为历史轮次视图。');
            setViewMode('history');
            await loadHistory(true);
            setErrorMsg(null);
          } else if (!silent) {
            setErrorMsg(err instanceof Error ? err.message : '加载对话失败');
          }
        }
      } finally {
        if (generation === sessionGenerationRef.current) {
          setLoading(false);
          if (!silent) setRefreshing(false);
        }
      }
    },
    [api, sessionId, activeHost?.id, loadHistory, scrollToBottom],
  );

  // Initial load / host or session switch (P1-13)
  useEffect(() => {
    const nextKey = `${activeHost?.id ?? ''}|${sessionId}`;
    const previousKey = sessionKeyRef.current;
    if (previousKey && previousKey !== nextKey) {
      // Preserve the outgoing composer per session instead of leaking it into
      // the next conversation.
      draftBySessionRef.current.set(previousKey, {
        text: latestDraftRef.current,
        attachments: latestAttachmentsRef.current,
      });
    }
    sessionKeyRef.current = nextKey;
    sessionGenerationRef.current += 1;

    const savedDraft = draftBySessionRef.current.get(nextKey);
    setDraftText(savedDraft?.text ?? '');
    setAttachments(savedDraft?.attachments ?? []);
    setAttachmentNotice(null);
    setSending(false);
    setInterrupting(false);
    setLoadingMore(false);
    setQueuedNotice(null);
    setLoading(true);
    setSession(null);
    setSnapshot(null);
    setSnapshotOwnerKey('');
    setHistoryTurns([]);
    setHistoryTotal(0);
    setHistoryFallbackReason(null);
    setViewMode('conversation');
    setOptimisticMessages([]);
    setLightboxImage(null);
    setErrorMsg(null);
    lastLatestSequenceRef.current = 0;
    isNearBottomRef.current = true;
    needsInitialScrollRef.current = true;
    userScrolledRef.current = false;
    lastProgrammaticScrollAtRef.current = 0;
    setShowAutomationReports(false);
    setHasUnreadBelow(false);
    void loadConversation({ silent: false, forceReplace: true });
  }, [activeHost?.id, sessionId, loadConversation]);

  // Real-time updates via SSE and Quick Tunnel 2s polling
  useEffect(() => {
    if (!api) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (viewMode === 'history' && historyFallbackReason) {
          void loadHistory(true);
        } else {
          void loadConversation({ silent: true });
        }
      }, 150);
    };

    const unsubEvents = subscribeEvents((ev) => {
      if (isEventRelevantToSession(ev, sessionId)) {
        scheduleRefresh();
      }
    });

    const unsubPoll = subscribePollTicks(() => {
      if (viewMode === 'history' && historyFallbackReason) {
        void loadHistory(true);
      } else {
        void loadConversation({ silent: true });
      }
    });

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubEvents();
      unsubPoll();
    };
  }, [
    api,
    sessionId,
    viewMode,
    historyFallbackReason,
    subscribeEvents,
    subscribePollTicks,
    loadConversation,
    loadHistory,
  ]);

  const handleLoadEarlier = async () => {
    if (!api || !snapshot || !snapshot.hasMoreBefore || loadingMore) return;
    const oldestSeq =
      snapshot.oldestSequence ??
      Math.min(
        ...snapshot.messages.map((m) => m.sequence),
        ...snapshot.activities.map((a) => a.sequence),
      );
    if (!Number.isFinite(oldestSeq) || oldestSeq <= 1) return;

    const generation = sessionGenerationRef.current;
    setLoadingMore(true);
    const el = scrollContainerRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;

    try {
      const older = await api.getConversation(sessionId, {
        beforeSequence: oldestSeq,
        limit: 50,
      });
      if (generation !== sessionGenerationRef.current) return;
      setSnapshot((prev) => mergeConversationSnapshots(prev, older, 'prepend'));

      // Maintain scroll position when prepending earlier items
      if (el) {
        requestAnimationFrame(() => {
          const delta = el.scrollHeight - prevScrollHeight;
          if (delta > 0) {
            el.scrollTop = el.scrollTop + delta;
          }
        });
      }
    } catch (err) {
      if (generation === sessionGenerationRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '加载更早消息失败');
      }
    } finally {
      if (generation === sessionGenerationRef.current) setLoadingMore(false);
    }
  };

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    // Ignore scroll events produced by our own initial/programmatic scroll.
    if (Date.now() - lastProgrammaticScrollAtRef.current < 250) {
      return;
    }
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceToBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    if (!nearBottom) {
      userScrolledRef.current = true;
      needsInitialScrollRef.current = false;
    }
    if (nearBottom && hasUnreadBelow) {
      setHasUnreadBelow(false);
    }
  };

  const handleUserScrollIntent = () => {
    userScrolledRef.current = true;
    needsInitialScrollRef.current = false;
  };

  const addDraftAttachments = (incoming: PendingDraftAttachment[]) => {
    let total = attachments.reduce((sum, item) => sum + (item.size || 0), 0);
    const next = [...attachments];
    let skipped = 0;
    for (const candidate of incoming) {
      if (
        next.length >= MAX_DRAFT_ATTACHMENTS ||
        candidate.size > MAX_DRAFT_SINGLE_BYTES ||
        total + candidate.size > MAX_DRAFT_TOTAL_BYTES
      ) {
        skipped += 1;
        continue;
      }
      total += candidate.size;
      next.push(candidate);
    }
    setAttachments(next);
    if (skipped > 0) {
      setAttachmentNotice(
        `有 ${skipped} 个附件超出单次总容量预算（16 MB）或数量上限（${MAX_DRAFT_ATTACHMENTS} 个），已跳过。`,
      );
    }
  };

  const handlePickImages = async () => {
    setAttachmentNotice(null);
    const bridge = getPlatformBridge();
    const res = await pickImagesViaBridge(bridge, 4);
    if (!res.ok) {
      setAttachmentNotice(res.reason);
      return;
    }
    if (res.warning) setAttachmentNotice(res.warning);
    if (res.files.length === 0) return;
    addDraftAttachments(res.files.map(toDraftAttachment));
  };

  const handlePickFiles = async () => {
    setAttachmentNotice(null);
    const bridge = getPlatformBridge();
    const res = await pickFilesViaBridge(bridge, 4);
    if (!res.ok) {
      setAttachmentNotice(res.reason);
      return;
    }
    if (res.warning) setAttachmentNotice(res.warning);
    if (res.files.length === 0) return;
    addDraftAttachments(res.files.map(toDraftAttachment));
  };

  const handlePaste = async (ev: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = ev.clipboardData?.items;
    if (!items || items.length === 0) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;

    ev.preventDefault();
    setAttachmentNotice(null);
    try {
      const converted: PendingDraftAttachment[] = [];
      for (const file of imageFiles) {
        const dataBase64 = await fileToBase64(file);
        converted.push(
          toDraftAttachment({
            name: file.name || `clipboard-${Date.now()}.png`,
            mimeType: file.type || 'image/png',
            size: file.size,
            dataBase64,
          }),
        );
      }
      addDraftAttachments(converted);
    } catch {
      setAttachmentNotice('粘贴剪贴板图片失败，请尝试使用相册选择上传。');
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  const handleSend = async () => {
    const trimmed = draftText.trim();
    if (!api || sending || (!trimmed && attachments.length === 0)) return;

    const generation = sessionGenerationRef.current;
    const hostId = activeHost?.id;
    const sessionKeyAtSend = `${hostId ?? ''}|${sessionId}`;
    const isCurrent = () => generation === sessionGenerationRef.current;

    const bridge = getPlatformBridge();
    bridge.haptics.impact('light');
    setSending(true);
    setErrorMsg(null);
    setAttachmentNotice(null);
    setQueuedNotice(null);

    const clientMessageId = createClientMessageId();
    const currentAttachments = [...attachments];
    let messageText = trimmed;
    const inlineImageAttachments: Array<{ mimeType: string; data: string }> = [];
    const stagedPaths: string[] = [];

    try {
      // Stage attachments if any exist
      if (currentAttachments.length > 0) {
        const nonImageAttachments = currentAttachments.filter((a) => !a.isImage);
        const imageAttachments = currentAttachments.filter((a) => a.isImage);

        for (const img of imageAttachments) {
          inlineImageAttachments.push({
            mimeType: img.mimeType,
            data: img.dataBase64,
          });
        }

        // TUI/history mode has no inline-image channel: every attachment must
        // be staged and its path included in the text (P1-14).
        if (nonImageAttachments.length > 0 || historyFallbackReason) {
          try {
            const staged = await api.stageSessionAttachments(sessionId, {
              attachments: currentAttachments.map((a) => ({
                mimeType: a.mimeType,
                data: a.dataBase64,
              })),
            });
            stagedPaths.push(...staged.paths);
            if (!historyFallbackReason && staged.paths.length > 0 && nonImageAttachments.length > 0) {
              const pathNote = staged.paths.map((p) => `[附件: ${p}]`).join('\n');
              messageText = messageText ? `${messageText}\n\n${pathNote}` : pathNote;
            }
            if (historyFallbackReason && staged.paths.length === 0) {
              throw new Error('暂存接口未返回任何文件路径');
            }
          } catch (stageErr) {
            const reason =
              stageErr instanceof Error ? stageErr.message : '附件暂存接口当前不可用';
            if (historyFallbackReason) {
              // Do not clear the composer and do not send a placeholder: the
              // images did not reach the desktop session.
              if (isCurrent()) {
                setAttachmentNotice(
                  `TUI 历史模式无法暂存附件（${reason}），本次未发送；草稿与附件已保留，请重试或移除附件。`,
                );
                bridge.haptics.notification('error');
                setSending(false);
              }
              return;
            }
            if (inlineImageAttachments.length > 0 && nonImageAttachments.length === 0) {
              if (isCurrent()) {
                setAttachmentNotice(`附件暂存接口不可用（${reason}），已降级为随消息内联发送图片。`);
              }
            } else {
              if (isCurrent()) {
                setAttachmentNotice(
                  `附件上传端点暂不可用（${reason}），非图片附件未能上传，已仅保留文字/内联图片发送。`,
                );
              }
              if (!messageText && inlineImageAttachments.length === 0) {
                if (isCurrent()) setSending(false);
                return;
              }
            }
          }
        }
      }

      const attachmentSnapshot: CachedMessageAttachment[] = currentAttachments.map((att) => ({
        name: att.name,
        mimeType: att.mimeType,
        dataBase64: att.dataBase64,
        previewUrl: att.previewUrl,
        isImage: att.isImage,
      }));

      if (historyFallbackReason) {
        // Non-chat / TUI fallback: include every successfully staged path so
        // the desktop session actually receives the images, not a placeholder.
        if (!isCurrent()) return;
        const pathNote = stagedPaths.map((p) => `[附件: ${p}]`).join('\n');
        const tuiText = [trimmed, pathNote].filter((part) => part.length > 0).join('\n\n');
        if (!tuiText) {
          setAttachmentNotice('附件未能暂存，已阻止发送空消息。');
          if (isCurrent()) setSending(false);
          return;
        }
        await api.sendSessionInput(sessionId, {
          message: tuiText,
          userAuthored: true,
        });
        if (!isCurrent()) return;
        setDraftText('');
        setAttachments([]);
        setQueuedNotice('已向会话发送输入');
        await loadHistory(true);
      } else {
        const finalText = messageText || '[图片附件]';
        if (attachmentSnapshot.length > 0) {
          cacheMessageAttachments(clientMessageId, attachmentSnapshot);
        }
        if (!isCurrent()) return;
        setOptimisticMessages((prev) => [
          ...prev,
          {
            clientMessageId,
            text: finalText,
            state: 'sending',
            createdAt: new Date().toISOString(),
            attachments: attachmentSnapshot,
          },
        ]);
        setDraftText('');
        setAttachments([]);
        requestAnimationFrame(() => scrollToBottom('smooth'));

        const res = await api.sendConversationMessage(sessionId, {
          text: finalText,
          clientMessageId,
          attachments: inlineImageAttachments.length > 0 ? inlineImageAttachments : undefined,
        });
        if (!isCurrent()) return;

        const nextState = res.state === 'queued' ? 'queued' : 'running';
        setOptimisticMessages((prev) =>
          prev.map((m) =>
            m.clientMessageId === clientMessageId ? { ...m, state: nextState } : m,
          ),
        );
        if (res.state === 'queued') {
          setQueuedNotice('当前有轮次运行中，消息已加入队列等待执行。');
        }
        await loadConversation({ silent: true });
      }
    } catch (err) {
      attachmentCacheRef.current.delete(hostId, sessionId, clientMessageId);
      if (isCurrent()) {
        setOptimisticMessages((prev) =>
          prev.filter((m) => m.clientMessageId !== clientMessageId),
        );
        setDraftText(trimmed);
        setAttachments(currentAttachments);
        setErrorMsg(err instanceof Error ? err.message : '发送消息失败，请重试。');
      } else {
        // The user moved on; preserve the failed draft under its own session.
        draftBySessionRef.current.set(sessionKeyAtSend, {
          text: trimmed,
          attachments: currentAttachments,
        });
      }
      bridge.haptics.notification('error');
    } finally {
      if (isCurrent()) setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!api || interrupting) return;
    const generation = sessionGenerationRef.current;
    const bridge = getPlatformBridge();
    bridge.haptics.impact('heavy');
    setInterrupting(true);
    setErrorMsg(null);
    try {
      if (historyFallbackReason) {
        await api.stopSessionTurn(sessionId);
      } else {
        const runningTurn = getActiveRunningTurn(snapshot);
        await api.interruptConversation(sessionId, runningTurn?.id);
      }
      if (generation !== sessionGenerationRef.current) return;
      bridge.haptics.notification('warning');
      setQueuedNotice('已发送中断请求');
      await loadConversation({ silent: true });
    } catch (err) {
      if (generation === sessionGenerationRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '中断当前轮次失败');
        bridge.haptics.notification('error');
      }
    } finally {
      if (generation === sessionGenerationRef.current) setInterrupting(false);
    }
  };

  const handleTextareaKeyDown = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !isComposingRef.current) {
      ev.preventDefault();
      void handleSend();
    }
  };

  const handleToggleViewMode = () => {
    if (viewMode === 'conversation') {
      setViewMode('history');
      void loadHistory(false);
    } else if (!historyFallbackReason) {
      setViewMode('conversation');
      void loadConversation({ silent: false });
    }
  };

  const automationReportMessages = useMemo(
    () =>
      (snapshot?.messages ?? []).filter(
        (message) =>
          isAutomationReportMessage(message) && !isCrossSessionDispatchMessage(message),
      ),
    [snapshot],
  );

  const visibleSnapshot = useMemo(() => {
    if (!snapshot) return null;
    return {
      ...snapshot,
      messages: snapshot.messages.filter(
        (message) =>
          !isAutomationReportMessage(message) ||
          showAutomationReports ||
          isCrossSessionDispatchMessage(message),
      ),
    };
  }, [snapshot, showAutomationReports]);

  const timelineItems = useMemo(() => buildTimelineItems(visibleSnapshot), [visibleSnapshot]);
  const timelineGroups = useMemo(() => buildTimelineGroups(timelineItems), [timelineItems]);

  // Initial-open positioning: after loading and layout are settled, put the
  // timeline container (and only the container) at its reachable bottom
  // (`scrollHeight - clientHeight`). Keep the settling window active through
  // the 180ms late correction (plus ResizeObserver when available) so late
  // Markdown/image layout growth still lands at the bottom, while immediately
  // honoring any user scroll intent (P2-01).
  useEffect(() => {
    if (!activeHost || loading) return;
    if (!needsInitialScrollRef.current || userScrolledRef.current) return;

    let raf1 = 0;
    let raf2 = 0;
    let lateTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const applyInitialBottom = (finalize: boolean) => {
      if (!needsInitialScrollRef.current || userScrolledRef.current) {
        if (finalize) {
          resizeObserver?.disconnect();
          resizeObserver = null;
        }
        return;
      }
      const el = scrollContainerRef.current;
      if (!el) return;
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      lastProgrammaticScrollAtRef.current = Date.now();
      el.scrollTop = maxScrollTop;
      isNearBottomRef.current = true;
      if (finalize) {
        needsInitialScrollRef.current = false;
        resizeObserver?.disconnect();
        resizeObserver = null;
      }
    };

    const el = scrollContainerRef.current;
    if (el && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        applyInitialBottom(false);
      });
      resizeObserver.observe(el);
    }

    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => applyInitialBottom(false));
    });
    lateTimer = setTimeout(() => applyInitialBottom(true), 180);

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (lateTimer) clearTimeout(lateTimer);
      resizeObserver?.disconnect();
    };
  }, [
    activeHost,
    loading,
    viewMode,
    historyTurns.length,
    timelineGroups.length,
    snapshot?.latestSequence,
  ]);

  const pendingActions = useMemo(
    () =>
      (snapshot?.activities ?? []).filter(
        (act) => (isApprovalActivity(act) || isUserInputActivity(act)) && isActivityPending(act),
      ),
    [snapshot],
  );
  const isRunning = isConversationRunning(snapshot, session);
  const statusMeta = getSessionStatusMeta(session, snapshot);
  const displayTitle = snapshot?.title || session?.displayName || sessionId;

  if (!activeHost) {
    return (
      <div className="ao-card space-y-3 p-6 text-center">
        <div className="text-sm font-semibold">未连接到主机</div>
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          请先配对并选择一台主机后再打开会话对话。
        </p>
        <button
          type="button"
          onClick={() => navigate('/connect')}
          className="ao-btn-primary text-xs"
        >
          配对主机
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Top Session Bar */}
      <div className="ao-card flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => navigate('/chat')}
            aria-label="返回会话列表"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--fg)',
            }}
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h1 className="truncate text-sm font-bold">{displayTitle}</h1>
              <span
                data-testid="session-status-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: statusMeta.dot }}
                />
                {statusMeta.label}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
              <Radio className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {streamMode === 'polling' ? 'Quick Tunnel 2s 轮询' : `SSE ${streamStatus}`}
                {snapshot?.settings?.model ? ` · ${snapshot.settings.model}` : ''}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleToggleViewMode}
            disabled={Boolean(historyFallbackReason) && viewMode === 'history'}
            title={viewMode === 'conversation' ? '切换查看历史轮次' : '切换回实时对话'}
            aria-label={viewMode === 'conversation' ? '查看历史轮次' : '返回实时对话'}
            className="inline-flex h-8 items-center gap-1 rounded-xl border px-2 text-xs font-medium"
            style={{
              backgroundColor:
                viewMode === 'history' ? 'var(--accent-soft)' : 'var(--surface-elevated)',
              borderColor: viewMode === 'history' ? 'var(--accent)' : 'var(--border)',
              color: viewMode === 'history' ? 'var(--accent)' : 'var(--fg-secondary)',
            }}
          >
            {viewMode === 'conversation' ? (
              <>
                <History className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">历史</span>
              </>
            ) : (
              <>
                <MessageSquare className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">对话</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() =>
              viewMode === 'history'
                ? void loadHistory(false)
                : void loadConversation({ silent: false })
            }
            disabled={refreshing}
            aria-label="刷新对话"
            className="flex h-8 w-8 items-center justify-center rounded-xl border"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--fg-secondary)',
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {automationReportMessages.length > 0 && (
        <button
          type="button"
          data-testid="automation-report-toggle"
          onClick={() => setShowAutomationReports((prev) => !prev)}
          aria-pressed={showAutomationReports}
          className="self-start rounded-full border px-2 py-0.5 text-[10px] font-medium"
          style={{
            backgroundColor: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--muted)',
          }}
        >
          {showAutomationReports
            ? `已显示 ${automationReportMessages.length} 条系统回报 · 点击隐藏`
            : `隐藏了 ${automationReportMessages.length} 条系统回报 · 点击展开查看`}
        </button>
      )}

      {/* Pending approval quick banner */}
      {pendingActions.length > 0 && viewMode === 'conversation' && (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium"
          style={{
            backgroundColor: 'var(--warning-soft)',
            borderColor: 'rgba(245, 158, 11, 0.35)',
            color: 'var(--warning)',
          }}
        >
          <span className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>当前会话有 {pendingActions.length} 项待处理审批 / 提问</span>
          </span>
          <span className="shrink-0 underline">查看</span>
        </button>
      )}

      {/* History fallback notice */}
      {historyFallbackReason && (
        <div
          className="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            borderColor: 'var(--border)',
            color: 'var(--fg-secondary)',
          }}
        >
          <History className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>{historyFallbackReason}</span>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            aria-label="关闭错误提示"
            className="shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main Scrollable Timeline */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          onWheel={handleUserScrollIntent}
          onTouchMove={handleUserScrollIntent}
          data-testid="chat-timeline"
          className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-2"
          style={{ minHeight: 0 }}
        >
          {loading || (viewMode === 'conversation' && snapshot !== null && snapshotOwnerKey !== currentSessionKey) ? (
            <div
              className="ao-card flex items-center justify-center gap-2 p-10 text-xs"
              style={{ color: 'var(--muted)' }}
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在读取会话消息...</span>
            </div>
          ) : viewMode === 'history' ? (
            <HistoryTurnList turns={historyTurns} total={historyTotal} />
          ) : (
            <>
              {snapshot?.hasMoreBefore && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    onClick={() => void handleLoadEarlier()}
                    disabled={loadingMore}
                    className="ao-btn-secondary px-3 py-1.5 text-xs"
                  >
                    {loadingMore ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>加载中...</span>
                      </>
                    ) : (
                      <span>加载更早消息</span>
                    )}
                  </button>
                </div>
              )}

              {timelineItems.length === 0 && optimisticMessages.length === 0 ? (
                <div
                  className="ao-card p-8 text-center text-xs"
                  style={{ color: 'var(--muted)' }}
                >
                  暂无消息，在下方输入内容开始对话。
                </div>
              ) : (
                timelineGroups.map((item) => {
                  if (item.kind === 'message') {
                    const crossSession = isCrossSessionDispatchMessage(item.message);
                    const automation = isAutomationReportMessage(item.message);
                    return (
                      <MessageBubble
                        key={item.key}
                        api={api}
                        message={item.message}
                        cachedAttachments={getCachedMessageAttachments(item.message)}
                        onPreview={setLightboxImage}
                        variant={
                          crossSession ? 'cross_session' : automation ? 'automation' : undefined
                        }
                      />
                    );
                  }
                  if (item.kind === 'activity_group') {
                    return <ActivityGroupBlock key={item.key} activities={item.activities} />;
                  }
                  const act = item.activity;
                  if (
                    (isApprovalActivity(act) || isUserInputActivity(act)) &&
                    isActivityPending(act)
                  ) {
                    return (
                      <ApprovalCard
                        key={`${currentSessionKey}|${item.key}`}
                        api={api}
                        sessionId={sessionId}
                        activity={act}
                        onResolved={() => void loadConversation({ silent: true })}
                      />
                    );
                  }
                  return <ActivityBlock key={item.key} activity={act} />;
                })
              )}

              {/* Optimistic queued/sending user bubbles */}
              {optimisticMessages.map((opt) => {
                const hasImages = opt.attachments.some((att) => att.isImage);
                const showText =
                  Boolean(opt.text.trim()) &&
                  !(hasImages && opt.text.trim() === '[图片附件]');
                const optimisticContent = opt.attachments.map((att) => ({
                  type: att.isImage ? 'image' : 'resource',
                  name: att.name,
                  mimeType: att.mimeType,
                  data: att.isImage ? att.dataBase64 : undefined,
                }));

                return (
                  <div
                    key={opt.clientMessageId}
                    data-testid={`optimistic-message-${opt.clientMessageId}`}
                    className="flex flex-col items-end gap-1"
                  >
                    <div
                      className="max-w-[88%] rounded-2xl rounded-tr-sm px-3.5 py-2.5 text-[14px] leading-relaxed"
                      style={{
                        backgroundColor: 'var(--accent)',
                        color: 'var(--accent-fg)',
                        opacity: 0.9,
                      }}
                    >
                      {showText && (
                        <p className="m-0 whitespace-pre-wrap break-words">{opt.text}</p>
                      )}
                      <MessageAttachments
                        api={api}
                        idPrefix={`optimistic-${opt.clientMessageId}`}
                        content={optimisticContent}
                        cached={opt.attachments}
                        tone="user"
                        onPreview={setLightboxImage}
                      />
                    </div>
                    <span
                      className="inline-flex items-center gap-1 text-[10px]"
                      style={{ color: 'var(--muted)' }}
                    >
                      <Clock className="h-3 w-3" />
                      {opt.state === 'queued'
                        ? '已排队等待处理'
                        : opt.state === 'running'
                          ? '已发送 · 运行中'
                          : '发送中...'}
                    </span>
                  </div>
                );
              })}
            </>
          )}
        </div>

        {/* Floating scroll-to-bottom button when user is reading history */}
        {hasUnreadBelow && (
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            className="ao-btn-primary absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full px-3.5 py-1.5 text-xs shadow-lg"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>有新消息 · 回到底部</span>
          </button>
        )}
      </div>

      {/* Bottom Composer */}
      <div className="ao-card shrink-0 space-y-2.5 p-3">
        {/* Queued / Attachment notices */}
        {queuedNotice && (
          <div
            className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <span>{queuedNotice}</span>
            <button type="button" onClick={() => setQueuedNotice(null)} aria-label="关闭提示">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {attachmentNotice && (
          <div
            className="flex items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
          >
            <span className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{attachmentNotice}</span>
            </span>
            <button type="button" onClick={() => setAttachmentNotice(null)} aria-label="关闭附件提示">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Pending attachments preview strip */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2" aria-label="待发送附件">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="relative flex items-center gap-2 rounded-xl border px-2 py-1.5 text-xs"
                style={{
                  backgroundColor: 'var(--surface-elevated)',
                  borderColor: 'var(--border-strong)',
                }}
              >
                {att.previewUrl ? (
                  <img
                    src={att.previewUrl}
                    alt={att.name}
                    className="h-8 w-8 rounded-lg object-cover"
                  />
                ) : (
                  <FileText className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
                )}
                <div className="max-w-[120px]">
                  <div className="truncate font-medium">{att.name}</div>
                  <div className="text-[10px]" style={{ color: 'var(--muted)' }}>
                    {formatFileSize(att.size)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => removeAttachment(att.id)}
                  aria-label={`移除附件 ${att.name}`}
                  className="rounded-full p-0.5"
                  style={{ color: 'var(--muted)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Input row */}
        <textarea
          ref={textareaRef}
          rows={2}
          value={draftText}
          onChange={(ev) => setDraftText(ev.target.value)}
          onKeyDown={handleTextareaKeyDown}
          onPaste={(ev) => void handlePaste(ev)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          placeholder={
            isRunning
              ? '运行中可继续输入（将排队发送），支持粘贴图片...'
              : '输入消息，Enter 发送，Shift+Enter 换行，支持粘贴图片...'
          }
          aria-label="对话消息输入框"
          className="ao-input min-h-[52px] max-h-36 resize-none text-sm leading-relaxed"
        />

        {/* Toolbar row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handlePickImages()}
              aria-label="选择图片"
              title="从相册选择图片"
              className="inline-flex h-9 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium"
              style={{
                backgroundColor: 'var(--surface-elevated)',
                borderColor: 'var(--border)',
                color: 'var(--fg-secondary)',
              }}
            >
              <ImagePlus className="h-4 w-4" />
              <span className="hidden sm:inline">图片</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePickFiles()}
              aria-label="选择文件"
              title="选择文件附件"
              className="inline-flex h-9 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium"
              style={{
                backgroundColor: 'var(--surface-elevated)',
                borderColor: 'var(--border)',
                color: 'var(--fg-secondary)',
              }}
            >
              <Paperclip className="h-4 w-4" />
              <span className="hidden sm:inline">文件</span>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {isRunning && (
              <button
                type="button"
                onClick={() => void handleInterrupt()}
                disabled={interrupting}
                className="ao-btn-danger h-9 shrink-0 whitespace-nowrap px-2.5 py-1.5 text-[11px] sm:px-3 sm:text-xs"
              >
                {interrupting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3.5 w-3.5 fill-current" />
                )}
                <span>中断当前轮次</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={sending || (!draftText.trim() && attachments.length === 0)}
              aria-label="发送消息"
              className="ao-btn-primary h-9 shrink-0 whitespace-nowrap px-2.5 py-1.5 text-[11px] sm:px-3.5 sm:text-xs"
            >
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>{isRunning ? '排队发送' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>

      {lightboxImage && (
        <div
          data-testid="image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/90 p-4"
          onClick={() => setLightboxImage(null)}
          onTouchStart={(event) => {
            lightboxTouchStartYRef.current = event.touches[0]?.clientY ?? null;
          }}
          onTouchEnd={(event) => {
            const start = lightboxTouchStartYRef.current;
            const end = event.changedTouches[0]?.clientY;
            lightboxTouchStartYRef.current = null;
            if (start !== null && end !== undefined && end - start > 80) {
              setLightboxImage(null);
            }
          }}
        >
          <button
            type="button"
            aria-label="关闭图片预览"
            onClick={() => setLightboxImage(null)}
            className="absolute top-5 right-5 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxImage.src}
            alt={lightboxImage.alt}
            onClick={(event) => event.stopPropagation()}
            className="max-h-[88vh] max-w-full rounded-lg object-contain"
          />
          <div className="absolute bottom-8 left-1/2 max-w-[80%] -translate-x-1/2 truncate rounded-full bg-black/50 px-3 py-1 text-center text-xs text-white">
            {lightboxImage.alt}
          </div>
        </div>
      )}
    </div>
  );
}

function MessageBubble({
  api,
  message,
  cachedAttachments,
  onPreview,
  variant,
}: {
  api: AOApiClient | null;
  message: ConversationMessage;
  cachedAttachments?: CachedMessageAttachment[];
  onPreview: (image: LightboxImage) => void;
  variant?: 'automation' | 'cross_session';
}) {
  const isUser = message.role === 'user';
  const timeLabel = formatShortTime(message.createdAt);
  const hasImages =
    normalizeConversationContent(message.content).some(isImageContentItem) ||
    Boolean(cachedAttachments?.some((att) => att.isImage));
  const showText =
    Boolean(message.text.trim()) && !(hasImages && message.text.trim() === '[图片附件]');

  if (variant) {
    const sourceLabel =
      variant === 'cross_session'
        ? `来自子会话${
            message.senderDisplayName
              ? ` · ${message.senderDisplayName}`
              : message.senderSessionId
                ? ` · ${message.senderSessionId}`
                : ''
          }`
        : '系统自动汇报';
    return (
      <div
        className="flex flex-col items-start gap-1"
        data-testid={`report-message-${message.id}`}
        data-variant={variant}
      >
        <div
          className="w-full max-w-[96%] rounded-xl border px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--surface-elevated)',
            borderColor: 'var(--border)',
          }}
        >
          <div
            className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] font-semibold"
            style={{ color: 'var(--muted)' }}
          >
            <span
              className="rounded-full border px-1.5 py-0.5"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
            >
              {variant === 'cross_session' ? '子会话' : '系统'}
            </span>
            <span>{sourceLabel}</span>
          </div>
          <p
            className="m-0 whitespace-pre-wrap break-words leading-relaxed"
            style={{ color: 'var(--fg-secondary)' }}
          >
            {message.text}
          </p>
        </div>
        {timeLabel && (
          <span className="px-1 text-[10px]" style={{ color: 'var(--muted)' }}>
            {timeLabel}
          </span>
        )}
      </div>
    );
  }

  if (isUser) {
    return (
      <div className="flex flex-col items-end gap-1" data-testid={`user-message-${message.id}`}>
        <div
          className="max-w-[88%] rounded-2xl rounded-tr-sm px-3.5 py-2.5 text-[14px] leading-relaxed"
          style={{
            backgroundColor: 'var(--accent)',
            color: 'var(--accent-fg)',
          }}
        >
          {showText && <p className="m-0 whitespace-pre-wrap break-words">{message.text}</p>}
          <MessageAttachments
            api={api}
            idPrefix={message.id}
            content={message.content}
            cached={cachedAttachments}
            tone="user"
            onPreview={onPreview}
          />
        </div>
        {timeLabel && (
          <span className="px-1 text-[10px]" style={{ color: 'var(--muted)' }}>
            {message.senderDisplayName ? `${message.senderDisplayName} · ` : ''}
            {timeLabel}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-1" data-testid={`assistant-message-${message.id}`}>
      <div
        className="w-full max-w-[96%] rounded-2xl rounded-tl-sm border px-3.5 py-3"
        style={{
          backgroundColor: 'var(--surface)',
          borderColor: 'var(--border)',
        }}
      >
        {showText && <MarkdownContent text={message.text} />}
        <MessageAttachments
          api={api}
          idPrefix={message.id}
          content={message.content}
          cached={cachedAttachments}
          tone="assistant"
          onPreview={onPreview}
        />
        {message.streaming && (
          <div
            className="mt-2 inline-flex items-center gap-1.5 text-[11px]"
            style={{ color: 'var(--accent)' }}
          >
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>正在生成回复...</span>
          </div>
        )}
      </div>
      {timeLabel && (
        <span className="px-1 text-[10px]" style={{ color: 'var(--muted)' }}>
          {message.senderDisplayName || 'Assistant'} · {timeLabel}
        </span>
      )}
    </div>
  );
}

function HistoryTurnList({ turns, total }: { turns: HistoryTurn[]; total: number }) {
  if (turns.length === 0) {
    return (
      <div className="ao-card p-8 text-center text-xs" style={{ color: 'var(--muted)' }}>
        暂无历史轮次记录。
      </div>
    );
  }

  return (
    <div className="space-y-3" aria-label="历史轮次列表">
      <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
        共 {total || turns.length} 轮历史交互
      </div>
      {turns.map((turn, idx) => (
        <div key={`${turn.at}-${idx}`} className="space-y-2">
          {turn.userRequest && (
            <div className="flex justify-end">
              <div
                className="max-w-[88%] rounded-2xl rounded-tr-sm px-3.5 py-2 text-sm"
                style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <p className="m-0 whitespace-pre-wrap break-words">{turn.userRequest}</p>
              </div>
            </div>
          )}
          {turn.agentResponse && (
            <div
              className="rounded-2xl rounded-tl-sm border px-3.5 py-3"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
            >
              <MarkdownContent text={turn.agentResponse} />
              <div className="mt-1.5 text-[10px]" style={{ color: 'var(--muted)' }}>
                {turn.harness ? `${turn.harness} · ` : ''}
                {formatShortTime(turn.at)}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
