import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  Trash2,
  X,
} from 'lucide-react';
import { copyTextToClipboard } from '../utils/clipboard';

export interface NotificationItem {
  id: string;
  msg: string;
  isError: boolean;
  timestamp: number;
  read: boolean;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

interface NotificationBellButtonProps {
  totalCount: number;
  unreadErrorCount: number;
  active: boolean;
  onClick: () => void;
}

export const NotificationBellButton: React.FC<NotificationBellButtonProps> = ({
  totalCount,
  unreadErrorCount,
  active,
  onClick,
}) => {
  const hasUnreadError = unreadErrorCount > 0;
  return (
    <button
      type="button"
      data-ferro-notif-trigger="true"
      onClick={onClick}
      className="px-2 py-0.5 rounded-lg inline-flex items-center gap-1.5 text-xs transition cursor-pointer border shrink-0"
      style={{
        background: active
          ? 'var(--accent-soft)'
          : hasUnreadError
            ? 'var(--danger-soft)'
            : 'var(--surface-hover)',
        borderColor: active
          ? 'var(--accent)'
          : hasUnreadError
            ? 'var(--danger)'
            : 'var(--border-color)',
        color: active
          ? 'var(--accent)'
          : hasUnreadError
            ? 'var(--danger)'
            : 'var(--text-secondary)',
      }}
      title="查看消息与报错记录"
    >
      {hasUnreadError ? <AlertCircle size={13} /> : <Bell size={13} />}
      <span className="font-medium">消息</span>
      {hasUnreadError ? (
        <span
          className="mono-num px-1.5 py-0 rounded-full text-[10px] font-bold leading-4"
          style={{ background: 'var(--danger)', color: '#ffffff' }}
        >
          {unreadErrorCount}
        </span>
      ) : totalCount > 0 ? (
        <span className="mono-num text-[11px] opacity-70">{totalCount}</span>
      ) : null}
    </button>
  );
};

interface CopyButtonProps {
  text: string;
}

const CopyMessageButton: React.FC<CopyButtonProps> = ({ text }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="px-1.5 py-0.5 rounded-md inline-flex items-center gap-1 text-[11px] font-medium hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer transition"
      style={{ color: copied ? 'var(--success)' : 'var(--text-secondary)' }}
      title="复制完整内容"
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
};

interface ToastCardProps {
  item: NotificationItem;
  onDismiss: (id: string) => void;
}

const ToastCard: React.FC<ToastCardProps> = ({ item, onDismiss }) => {
  const remainingRef = useRef<number>(3200);
  const startedAtRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (item.isError) return;

    const scheduleDismiss = () => {
      startedAtRef.current = Date.now();
      timerRef.current = window.setTimeout(() => {
        onDismiss(item.id);
      }, Math.max(400, remainingRef.current));
    };

    scheduleDismiss();
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [item.id, item.isError, onDismiss]);

  const handleMouseEnter = () => {
    if (item.isError || timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
    const elapsed = Date.now() - startedAtRef.current;
    remainingRef.current = Math.max(500, remainingRef.current - elapsed);
  };

  const handleMouseLeave = () => {
    if (item.isError || timerRef.current !== null) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      onDismiss(item.id);
    }, Math.max(500, remainingRef.current));
  };

  return (
    <div
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className={`pointer-events-auto rounded-xl border shadow-2xl overflow-hidden ${
        item.isError ? 'w-full' : 'w-fit max-w-full'
      }`}
      style={{
        background: 'var(--surface-elevated)',
        borderColor: item.isError ? 'var(--danger)' : 'var(--accent)',
        backdropFilter: 'blur(18px)',
        WebkitBackdropFilter: 'blur(18px)',
        boxShadow: '0 18px 40px -10px rgba(0, 0, 0, 0.52), var(--island-shadow)',
      }}
    >
      {item.isError ? (
        <>
          <div
            className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-xs"
            style={{
              background: 'var(--danger-soft)',
              borderColor: 'var(--border-color)',
            }}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <AlertCircle size={13} className="shrink-0" style={{ color: 'var(--danger)' }} />
              <span className="font-semibold" style={{ color: 'var(--danger)' }}>
                错误提示
              </span>
              <span className="mono-num text-[11px] opacity-70" style={{ color: 'var(--text-muted)' }}>
                {formatTime(item.timestamp)}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <CopyMessageButton text={item.msg} />
              <button
                type="button"
                onClick={() => onDismiss(item.id)}
                className="p-1 rounded-md hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer transition"
                style={{ color: 'var(--text-secondary)' }}
                title="关闭"
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <div
            className="px-3 py-2.5 font-mono text-xs leading-relaxed select-text cursor-text break-words whitespace-pre-wrap max-h-40 overflow-y-auto nice-scroll"
            style={{ color: 'var(--text-primary)' }}
          >
            {item.msg}
          </div>
        </>
      ) : (
        <div className="px-3.5 py-2 flex items-center gap-2 text-xs">
          <CheckCircle2 size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
          <div
            className="select-text cursor-text leading-relaxed break-words whitespace-pre-wrap"
            style={{ color: 'var(--text-primary)' }}
          >
            {item.msg}
          </div>
        </div>
      )}
    </div>
  );
};

interface NotificationCenterProps {
  activeToasts: NotificationItem[];
  history: NotificationItem[];
  historyOpen: boolean;
  onDismissToast: (id: string) => void;
  onDismissAllToasts: () => void;
  onCloseHistory: () => void;
  onRemoveHistoryItem: (id: string) => void;
  onClearHistory: () => void;
}

export const NotificationCenter: React.FC<NotificationCenterProps> = ({
  activeToasts,
  history,
  historyOpen,
  onDismissToast,
  onDismissAllToasts,
  onCloseHistory,
  onRemoveHistoryItem,
  onClearHistory,
}) => {
  const [filterMode, setFilterMode] = useState<'all' | 'error'>('all');
  const drawerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!historyOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (drawerRef.current?.contains(target)) return;
      if (target.closest('[data-ferro-notif-trigger="true"]')) return;
      onCloseHistory();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseHistory();
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [historyOpen, onCloseHistory]);

  const errorCount = useMemo(
    () => history.filter((item) => item.isError).length,
    [history],
  );

  const visibleHistory = useMemo(
    () => (filterMode === 'error' ? history.filter((item) => item.isError) : history),
    [history, filterMode],
  );

  return (
    <>
      {/* Top-Center Floating Toasts */}
      {!historyOpen && activeToasts.length > 0 && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[120] flex flex-col items-center gap-2 w-[min(520px,calc(100vw-2rem))] pointer-events-none">
          {activeToasts.map((item) => (
            <ToastCard key={item.id} item={item} onDismiss={onDismissToast} />
          ))}
          {activeToasts.filter((t) => t.isError).length >= 2 && (
            <button
              type="button"
              onClick={onDismissAllToasts}
              className="pointer-events-auto px-2.5 py-1 rounded-full border text-[11px] font-medium cursor-pointer shadow-lg transition hover:opacity-90"
              style={{
                background: 'var(--surface-elevated)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-secondary)',
                backdropFilter: 'blur(14px)',
              }}
            >
              全部关闭 ({activeToasts.filter((t) => t.isError).length})
            </button>
          )}
        </div>
      )}

      {/* Notification History Drawer */}
      {historyOpen && (
        <div
          ref={drawerRef}
          className="fixed bottom-14 right-5 z-[120] w-[min(480px,calc(100vw-2rem))] max-h-[min(520px,calc(100vh-140px))] flex flex-col rounded-2xl border shadow-2xl overflow-hidden"
          style={{
            background: 'var(--surface-elevated)',
            borderColor: 'var(--border-strong)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
            boxShadow: '0 22px 50px -12px rgba(0, 0, 0, 0.58), var(--island-shadow)',
          }}
        >
          <div
            className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Bell size={14} style={{ color: 'var(--accent)' }} />
              <span className="text-xs font-bold truncate">
                消息与报错记录 ({history.length})
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <div
                className="inline-flex items-center p-0.5 rounded-lg border text-[11px]"
                style={{ background: 'var(--surface-hover)', borderColor: 'var(--border-color)' }}
              >
                <button
                  type="button"
                  onClick={() => setFilterMode('all')}
                  className="px-2 py-0.5 rounded-md cursor-pointer transition font-medium"
                  style={{
                    background: filterMode === 'all' ? 'var(--accent-soft)' : 'transparent',
                    color: filterMode === 'all' ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  全部
                </button>
                <button
                  type="button"
                  onClick={() => setFilterMode('error')}
                  className="px-2 py-0.5 rounded-md cursor-pointer transition font-medium"
                  style={{
                    background: filterMode === 'error' ? 'var(--danger-soft)' : 'transparent',
                    color: filterMode === 'error' ? 'var(--danger)' : 'var(--text-secondary)',
                  }}
                >
                  仅报错 ({errorCount})
                </button>
              </div>

              {history.length > 0 && (
                <button
                  type="button"
                  onClick={onClearHistory}
                  className="px-2 py-1 rounded-lg inline-flex items-center gap-1 text-[11px] hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer transition"
                  style={{ color: 'var(--text-secondary)' }}
                  title="清空全部记录"
                >
                  <Trash2 size={12} />
                  <span>清空</span>
                </button>
              )}

              <button
                type="button"
                onClick={onCloseHistory}
                className="p-1 rounded-lg hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer transition"
                style={{ color: 'var(--text-secondary)' }}
                title="关闭面板"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto nice-scroll p-2.5 space-y-2">
            {visibleHistory.length === 0 ? (
              <div
                className="py-10 text-center text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                {filterMode === 'error' ? '暂无报错记录' : '暂无消息记录'}
              </div>
            ) : (
              visibleHistory.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border overflow-hidden"
                  style={{
                    background: 'var(--surface-bg)',
                    borderColor: item.isError ? 'rgba(251, 113, 133, 0.35)' : 'var(--border-color)',
                  }}
                >
                  <div
                    className="px-2.5 py-1.5 border-b flex items-center justify-between gap-2 text-[11px]"
                    style={{
                      background: item.isError ? 'var(--danger-soft)' : 'var(--surface-hover)',
                      borderColor: 'var(--border-color)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {item.isError ? (
                        <AlertCircle size={12} className="shrink-0" style={{ color: 'var(--danger)' }} />
                      ) : (
                        <CheckCircle2 size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                      )}
                      <span
                        className="font-semibold"
                        style={{ color: item.isError ? 'var(--danger)' : 'var(--accent)' }}
                      >
                        {item.isError ? '错误' : '提示'}
                      </span>
                      <span className="mono-num opacity-70" style={{ color: 'var(--text-muted)' }}>
                        {formatTime(item.timestamp)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <CopyMessageButton text={item.msg} />
                      <button
                        type="button"
                        onClick={() => onRemoveHistoryItem(item.id)}
                        className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer transition"
                        style={{ color: 'var(--text-muted)' }}
                        title="移除该条记录"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                  <div
                    className={`px-2.5 py-2 text-xs leading-relaxed select-text cursor-text break-words whitespace-pre-wrap max-h-36 overflow-y-auto nice-scroll ${
                      item.isError ? 'font-mono' : ''
                    }`}
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {item.msg}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>
  );
};
