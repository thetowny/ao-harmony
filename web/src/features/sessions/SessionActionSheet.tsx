import {
  AlertTriangle,
  Loader2,
  MessageSquare,
  OctagonX,
  Pencil,
  Pin,
  PinOff,
  PowerOff,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { SessionView } from '../../api';
import { useSessionToast } from './SessionToast';
import {
  getErrorMessage,
  getSessionDisplayTitle,
  getSessionStatusMeta,
  isSessionTerminated,
} from './sessionUtils';
import { useSessionLifecycleMutations } from './useSessionsData';

type SheetMode = 'menu' | 'rename' | 'confirm_interrupt' | 'confirm_kill' | 'confirm_delete';

interface SessionActionSheetProps {
  session: SessionView | null;
  onClose: () => void;
  onOpenSession: (session: SessionView) => void;
}

export function SessionActionSheet({
  session,
  onClose,
  onOpenSession,
}: SessionActionSheetProps) {
  const { pushToast } = useSessionToast();
  const {
    interruptMutation,
    renameMutation,
    killMutation,
    restoreMutation,
    pinMutation,
    deleteMutation,
  } = useSessionLifecycleMutations();

  const [mode, setMode] = useState<SheetMode>('menu');
  const [renameValue, setRenameValue] = useState('');
  const [cleanupWorktree, setCleanupWorktree] = useState(true);

  useEffect(() => {
    if (session) {
      setMode('menu');
      setRenameValue(getSessionDisplayTitle(session));
      setCleanupWorktree(true);
    }
  }, [session]);

  useEffect(() => {
    if (!session) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session, onClose]);

  if (!session) return null;

  const title = getSessionDisplayTitle(session);
  const terminated = isSessionTerminated(session);
  const statusMeta = getSessionStatusMeta(session);
  const busy =
    interruptMutation.isPending ||
    renameMutation.isPending ||
    killMutation.isPending ||
    restoreMutation.isPending ||
    pinMutation.isPending ||
    deleteMutation.isPending;

  const handleTogglePin = async () => {
    try {
      const nextPinned = !session.isPinned;
      await pinMutation.mutateAsync({ sessionId: session.id, pinned: nextPinned });
      pushToast('success', nextPinned ? `已置顶会话「${title}」` : `已取消置顶「${title}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '置顶操作失败'));
    }
  };

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = renameValue.trim();
    if (!trimmed) {
      pushToast('error', '会话名称不能为空');
      return;
    }
    try {
      await renameMutation.mutateAsync({ sessionId: session.id, displayName: trimmed });
      pushToast('success', `会话已重命名为「${trimmed}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '重命名会话失败'));
    }
  };

  const handleInterruptConfirm = async () => {
    try {
      await interruptMutation.mutateAsync(session);
      pushToast('success', `已发送中断指令至「${title}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '中断当前轮次失败'));
    }
  };

  const handleKillConfirm = async () => {
    try {
      await killMutation.mutateAsync(session.id);
      pushToast('success', `已终止会话「${title}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '终止会话失败'));
    }
  };

  const handleRestore = async () => {
    try {
      await restoreMutation.mutateAsync(session.id);
      pushToast('success', `已恢复会话「${title}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '恢复会话失败'));
    }
  };

  const handleDeleteConfirm = async () => {
    try {
      await deleteMutation.mutateAsync({ sessionId: session.id, cleanup: cleanupWorktree });
      pushToast('success', `已删除会话「${title}」`);
      onClose();
    } catch (err) {
      pushToast('error', getErrorMessage(err, '删除会话失败'));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`会话操作：${title}`}
    >
      <div
        className="w-full max-w-md rounded-t-3xl border p-4 shadow-2xl sm:rounded-2xl"
        style={{
          backgroundColor: 'var(--surface)',
          borderColor: 'var(--border-strong)',
          paddingBottom: 'calc(16px + var(--safe-bottom))',
        }}
      >
        {/* Drag handle indicator for mobile */}
        <div
          className="mx-auto mb-3 h-1 w-10 rounded-full sm:hidden"
          style={{ backgroundColor: 'var(--border-strong)' }}
        />

        {/* Sheet Header */}
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-bold">{title}</h2>
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: statusMeta.bg, color: statusMeta.color }}
              >
                {statusMeta.label}
              </span>
            </div>
            <p className="truncate font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
              {session.id}
              {session.branch ? ` · ${session.branch}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭操作面板"
            className="rounded-xl p-1.5"
            style={{ color: 'var(--muted)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode: Main Action Menu */}
        {mode === 'menu' && (
          <div className="space-y-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onClose();
                onOpenSession(session);
              }}
              className="ao-btn-secondary w-full justify-start text-xs"
            >
              <MessageSquare className="h-4 w-4" style={{ color: 'var(--accent)' }} />
              <span>打开会话详情与对话</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => setMode('rename')}
              className="ao-btn-secondary w-full justify-start text-xs"
            >
              <Pencil className="h-4 w-4" />
              <span>重命名会话</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={handleTogglePin}
              className="ao-btn-secondary w-full justify-start text-xs"
            >
              {pinMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : session.isPinned ? (
                <PinOff className="h-4 w-4" />
              ) : (
                <Pin className="h-4 w-4" />
              )}
              <span>{session.isPinned ? '取消置顶' : '置顶会话'}</span>
            </button>

            {!terminated && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('confirm_interrupt')}
                className="ao-btn-secondary w-full justify-start text-xs"
                style={{ color: 'var(--warning)', borderColor: 'var(--warning-soft)' }}
              >
                <OctagonX className="h-4 w-4" />
                <span>中断当前轮次</span>
              </button>
            )}

            {(terminated || session.needsResume) && (
              <button
                type="button"
                disabled={busy}
                onClick={handleRestore}
                className="ao-btn-primary w-full justify-start text-xs"
              >
                {restoreMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RotateCcw className="h-4 w-4" />
                )}
                <span>恢复会话</span>
              </button>
            )}

            {!terminated && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('confirm_kill')}
                className="ao-btn-danger w-full justify-start text-xs"
              >
                <PowerOff className="h-4 w-4" />
                <span>终止会话</span>
              </button>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => setMode('confirm_delete')}
              className="ao-btn-danger w-full justify-start text-xs"
            >
              <Trash2 className="h-4 w-4" />
              <span>删除会话记录</span>
            </button>
          </div>
        )}

        {/* Mode: Rename Form */}
        {mode === 'rename' && (
          <form onSubmit={handleRenameSubmit} className="space-y-3">
            <div className="space-y-1.5">
              <label
                htmlFor="rename-session-input"
                className="block text-xs font-medium"
                style={{ color: 'var(--fg-secondary)' }}
              >
                新的会话名称
              </label>
              <input
                id="rename-session-input"
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="输入新的会话名称"
                className="ao-input"
                autoFocus
                disabled={busy}
              />
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('menu')}
                className="ao-btn-secondary flex-1 text-xs"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busy || !renameValue.trim()}
                className="ao-btn-primary flex-1 text-xs"
              >
                {renameMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>保存名称</span>
              </button>
            </div>
          </form>
        )}

        {/* Mode: Confirm Interrupt */}
        {mode === 'confirm_interrupt' && (
          <div className="space-y-3">
            <div
              className="flex items-start gap-2.5 rounded-2xl p-3 text-xs"
              style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--fg)' }}
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--warning)' }}
              />
              <div className="space-y-1">
                <div className="font-semibold">确认中断当前轮次？</div>
                <p style={{ color: 'var(--fg-secondary)' }}>
                  将向会话「{title}」发送中断请求，停止当前正在生成的回复或工具执行，会话本身仍会保留。
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('menu')}
                className="ao-btn-secondary flex-1 text-xs"
              >
                返回
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleInterruptConfirm}
                className="ao-btn-primary flex-1 text-xs"
                style={{ backgroundColor: 'var(--warning)', color: '#ffffff' }}
              >
                {interruptMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>确认中断</span>
              </button>
            </div>
          </div>
        )}

        {/* Mode: Confirm Kill */}
        {mode === 'confirm_kill' && (
          <div className="space-y-3">
            <div
              className="flex items-start gap-2.5 rounded-2xl p-3 text-xs"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--fg)' }}
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--danger)' }}
              />
              <div className="space-y-1">
                <div className="font-semibold">确认终止会话？</div>
                <p style={{ color: 'var(--fg-secondary)' }}>
                  终止后「{title}」的后台进程将立即停止。后续如有需要，可通过「恢复会话」重新拉起。
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('menu')}
                className="ao-btn-secondary flex-1 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleKillConfirm}
                className="ao-btn-danger flex-1 text-xs"
              >
                {killMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>确认终止</span>
              </button>
            </div>
          </div>
        )}

        {/* Mode: Confirm Delete */}
        {mode === 'confirm_delete' && (
          <div className="space-y-3">
            <div
              className="flex items-start gap-2.5 rounded-2xl p-3 text-xs"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--fg)' }}
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--danger)' }}
              />
              <div className="space-y-1">
                <div className="font-semibold">确认永久删除会话？</div>
                <p style={{ color: 'var(--fg-secondary)' }}>
                  此操作会从主机移除「{title}」的会话记录，无法撤销。
                </p>
              </div>
            </div>
            <label
              className="flex items-center gap-2 rounded-xl px-2 py-1 text-xs"
              style={{ color: 'var(--fg-secondary)' }}
            >
              <input
                type="checkbox"
                checked={cleanupWorktree}
                onChange={(e) => setCleanupWorktree(e.target.checked)}
                disabled={busy}
              />
              <span>同时清理关联工作区（cleanup）</span>
            </label>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode('menu')}
                className="ao-btn-secondary flex-1 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleDeleteConfirm}
                className="ao-btn-danger flex-1 text-xs"
              >
                {deleteMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>确认删除</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
