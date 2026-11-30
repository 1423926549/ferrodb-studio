import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Filter, History, Trash2, X } from 'lucide-react';
import type { DbDriver } from '../types/ferro';
import {
  applyWhereCompletion,
  getWhereCompletions,
  type WhereColumnMeta,
  type WhereCompletionItem,
  type WhereCompletionKind,
} from '../utils/whereCompletion';

interface WhereFilterInputProps {
  value: string;
  appliedWhere: string;
  onChange: (value: string) => void;
  onSubmit: (overrideWhere?: string) => void;
  columns: WhereColumnMeta[];
  driver: DbDriver;
  placeholder?: string;
  className?: string;
  history?: string[];
  onSelectHistory?: (clause: string) => void;
  onDeleteHistory?: (clause: string) => void;
  onClearHistory?: () => void;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
}

const BADGE_STYLE: Record<
  WhereCompletionKind,
  { tag: string; background: string; color: string }
> = {
  pk: { tag: 'PK', background: 'var(--accent-soft)', color: 'var(--accent)' },
  column: { tag: 'COL', background: 'var(--warning-soft)', color: 'var(--warning)' },
  operator: { tag: 'OP', background: 'var(--success-soft)', color: 'var(--success)' },
  keyword: { tag: 'KW', background: 'var(--accent-soft)', color: 'var(--accent)' },
};

const CONTEXT_TITLE: Record<'column' | 'operator' | 'logical' | 'value', string> = {
  column: '表字段',
  operator: '条件运算符',
  logical: '逻辑连接符',
  value: '字段与常量',
};

function renderHighlightedLabel(label: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return label;
  const idx = label.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <span className="font-bold" style={{ color: 'var(--accent)' }}>
        {label.slice(idx, idx + q.length)}
      </span>
      {label.slice(idx + q.length)}
    </>
  );
}

export const WhereFilterInput: React.FC<WhereFilterInputProps> = ({
  value,
  appliedWhere,
  onChange,
  onSubmit,
  columns,
  driver,
  placeholder = 'WHERE 条件过滤 (回车执行)...',
  className = '',
  history = [],
  onSelectHistory,
  onDeleteHistory,
  onClearHistory,
}) => {
  const [open, setOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [cursorPos, setCursorPos] = useState(value.length);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [historyCoords, setHistoryCoords] = useState<MenuCoords | null>(null);
  const [explicitMode, setExplicitMode] = useState(false);

  const dismissedRef = useRef(false);
  const isComposingRef = useRef(false);
  const pendingCursorRef = useRef<number | null>(null);
  const prevColCountRef = useRef(columns.length);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const historyMenuRef = useRef<HTMLDivElement | null>(null);

  const completion = useMemo(() => {
    if (!open) return null;
    return getWhereCompletions(value, cursorPos, columns, driver, explicitMode);
  }, [open, value, cursorPos, columns, driver, explicitMode]);

  const computeCoords = useCallback((preferredMinWidth = 320): MenuCoords | null => {
    const el = containerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
    const availableHeight = openUpward ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(150, Math.min(280, availableHeight));
    const minWidth = Math.max(rect.width, preferredMinWidth);
    const maxWidth = Math.min(window.innerWidth - 16, Math.max(minWidth, 480));
    const clampedLeft = Math.max(8, Math.min(rect.left, window.innerWidth - minWidth - 8));

    if (openUpward) {
      return {
        bottom: window.innerHeight - rect.top + 6,
        left: clampedLeft,
        minWidth,
        maxWidth,
        maxHeight,
      };
    }

    return {
      top: rect.bottom + 6,
      left: clampedLeft,
      minWidth,
      maxWidth,
      maxHeight,
    };
  }, []);

  useLayoutEffect(() => {
    if (pendingCursorRef.current !== null && inputRef.current) {
      const pos = pendingCursorRef.current;
      pendingCursorRef.current = null;
      inputRef.current.focus();
      inputRef.current.setSelectionRange(pos, pos);
      setCursorPos(pos);
    }
  }, [value]);

  useLayoutEffect(() => {
    if (!open || !completion || completion.items.length === 0) return;
    setCoords(computeCoords(320));
  }, [open, completion, computeCoords]);

  useLayoutEffect(() => {
    if (!historyOpen || history.length === 0) return;
    setHistoryCoords(computeCoords(340));
  }, [historyOpen, history.length, computeCoords]);

  // If columns arrive while the user is already focused in the filter input, open suggestions automatically
  useEffect(() => {
    const prev = prevColCountRef.current;
    prevColCountRef.current = columns.length;
    if (
      prev === 0 &&
      columns.length > 0 &&
      document.activeElement === inputRef.current &&
      !dismissedRef.current &&
      !historyOpen &&
      !open
    ) {
      setOpen(true);
    }
  }, [columns.length, historyOpen, open]);

  useEffect(() => {
    if (!open || !completion || completion.items.length === 0) {
      setHighlightIdx(-1);
      return;
    }
    setHighlightIdx(completion.autoSelectFirst ? 0 : -1);
  }, [open, completion]);

  useEffect(() => {
    if (!open || highlightIdx < 0) return;
    const itemEl = menuRef.current?.querySelector<HTMLElement>(
      `[data-where-idx="${highlightIdx}"]`,
    );
    itemEl?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightIdx]);

  useEffect(() => {
    if (!open && !historyOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        containerRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        historyMenuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
      setHistoryOpen(false);
      setExplicitMode(false);
    };

    const handleScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (
        target &&
        (menuRef.current?.contains(target) || historyMenuRef.current?.contains(target))
      ) {
        return;
      }
      // Only close when an ancestor containing the filter input scrolls (not sibling grid scrolls)
      if (target && containerRef.current && target.contains(containerRef.current)) {
        setOpen(false);
        setHistoryOpen(false);
        setExplicitMode(false);
      }
    };

    const handleResize = () => {
      setOpen(false);
      setHistoryOpen(false);
      setExplicitMode(false);
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [open, historyOpen]);

  const syncCursorFromInput = () => {
    if (!inputRef.current) return;
    const pos = inputRef.current.selectionStart ?? inputRef.current.value.length;
    setCursorPos(pos);
  };

  const acceptItem = (item: WhereCompletionItem) => {
    if (!completion) return;
    const { nextValue, nextCursor } = applyWhereCompletion(value, completion, item);
    pendingCursorRef.current = nextCursor;
    onChange(nextValue);
    setCursorPos(nextCursor);
    setExplicitMode(false);
    setHistoryOpen(false);
    if (item.keepOpenAfterAccept) {
      dismissedRef.current = false;
      setOpen(true);
    } else {
      dismissedRef.current = true;
      setOpen(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing) {
      return;
    }

    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault();
      syncCursorFromInput();
      dismissedRef.current = false;
      setHistoryOpen(false);
      setExplicitMode(true);
      setOpen(true);
      return;
    }

    const items = completion?.items ?? [];
    const hasVisibleMenu = open && items.length > 0;

    if (e.key === 'Escape') {
      if (historyOpen) {
        e.preventDefault();
        e.stopPropagation();
        setHistoryOpen(false);
        return;
      }
      if (hasVisibleMenu) {
        e.preventDefault();
        e.stopPropagation();
        dismissedRef.current = true;
        setExplicitMode(false);
        setOpen(false);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHistoryOpen(false);
      if (!hasVisibleMenu) {
        syncCursorFromInput();
        dismissedRef.current = false;
        setExplicitMode(true);
        setOpen(true);
        return;
      }
      setHighlightIdx((prev) => (prev < 0 ? 0 : (prev + 1) % items.length));
      return;
    }

    if (e.key === 'ArrowUp') {
      if (!hasVisibleMenu) return;
      e.preventDefault();
      setHighlightIdx((prev) => (prev <= 0 ? items.length - 1 : prev - 1));
      return;
    }

    if (e.key === 'Tab') {
      if (hasVisibleMenu) {
        e.preventDefault();
        const targetIdx = highlightIdx >= 0 ? highlightIdx : 0;
        if (items[targetIdx]) {
          acceptItem(items[targetIdx]);
        }
      }
      return;
    }

    if (e.key === 'Enter') {
      if (hasVisibleMenu && highlightIdx >= 0 && items[highlightIdx]) {
        e.preventDefault();
        acceptItem(items[highlightIdx]);
        return;
      }
      dismissedRef.current = true;
      setExplicitMode(false);
      setOpen(false);
      setHistoryOpen(false);
    }
  };

  const portalTarget =
    (containerRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body;

  const visibleItems = completion?.items ?? [];
  const showMenu = open && completion !== null && visibleItems.length > 0 && coords !== null;
  const showHistoryMenu = historyOpen && history.length > 0 && historyCoords !== null;

  const isFilterActive = appliedWhere.trim().length > 0;
  const hasHistory = history.length > 0;
  const hasValue = value.length > 0;
  const rightPadClass =
    hasHistory && hasValue ? 'pr-14' : hasHistory || hasValue ? 'pr-8' : 'pr-3';

  return (
    <>
      <div ref={containerRef} className={`relative ${className || 'w-52 xl:w-64'}`}>
        <input
          ref={inputRef}
          type="text"
          value={value}
          placeholder={placeholder}
          title={isFilterActive ? `当前筛选生效: ${appliedWhere}` : undefined}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={showMenu}
          aria-autocomplete="list"
          onFocus={() => {
            syncCursorFromInput();
            if (!dismissedRef.current && columns.length > 0) {
              setHistoryOpen(false);
              setExplicitMode(false);
              setOpen(true);
            }
          }}
          onBlur={() => {
            dismissedRef.current = false;
          }}
          onClick={() => {
            syncCursorFromInput();
            if (!open && columns.length > 0) {
              dismissedRef.current = false;
              setHistoryOpen(false);
              setOpen(true);
            }
          }}
          onKeyUp={(e) => {
            if (
              e.key === 'ArrowLeft' ||
              e.key === 'ArrowRight' ||
              e.key === 'Home' ||
              e.key === 'End'
            ) {
              syncCursorFromInput();
            }
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            const pos = e.currentTarget.selectionStart ?? e.currentTarget.value.length;
            setCursorPos(pos);
            dismissedRef.current = false;
            setHistoryOpen(false);
            setExplicitMode(false);
            setOpen(true);
          }}
          onChange={(e) => {
            const nextVal = e.target.value;
            const nextPos = e.target.selectionStart ?? nextVal.length;
            onChange(nextVal);
            setCursorPos(nextPos);
            if (!isComposingRef.current) {
              dismissedRef.current = false;
              setHistoryOpen(false);
              setExplicitMode(false);
              setOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          className={`input-ferro w-full pl-8 ${rightPadClass} font-mono`}
          style={
            isFilterActive
              ? {
                  borderColor: 'var(--accent)',
                  boxShadow: '0 0 0 2px var(--accent-soft)',
                }
              : undefined
          }
        />
        <Filter
          size={13}
          className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: isFilterActive ? 'var(--accent)' : 'var(--text-muted)' }}
        />

        {hasValue && (
          <button
            type="button"
            tabIndex={-1}
            title="清空筛选条件"
            aria-label="清空筛选条件"
            onMouseDown={(e) => {
              e.preventDefault();
              dismissedRef.current = true;
              setExplicitMode(false);
              setOpen(false);
              setHistoryOpen(false);
              onChange('');
              setCursorPos(0);
              if (appliedWhere) {
                onSubmit('');
              }
            }}
            className={`absolute ${hasHistory ? 'right-7' : 'right-2'} top-1/2 -translate-y-1/2 p-0.5 rounded cursor-pointer hover:opacity-80`}
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={13} />
          </button>
        )}

        {hasHistory && (
          <button
            type="button"
            tabIndex={-1}
            title="最近筛选条件"
            aria-label="最近筛选条件"
            onMouseDown={(e) => {
              e.preventDefault();
              setOpen(false);
              setExplicitMode(false);
              setHistoryOpen((prev) => !prev);
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded cursor-pointer hover:opacity-80"
            style={{ color: historyOpen ? 'var(--accent)' : 'var(--text-muted)' }}
          >
            <History size={13} />
          </button>
        )}
      </div>

      {showMenu &&
        completion &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              minWidth: coords.minWidth,
              maxWidth: coords.maxWidth,
              borderRadius: '10px',
              background: 'var(--surface-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              overflow: 'hidden',
            }}
          >
            <div
              className="nice-scroll font-mono p-1"
              style={{ maxHeight: coords.maxHeight - 28, overflowY: 'auto' }}
            >
              {visibleItems.map((item, idx) => {
                const isHighlighted = idx === highlightIdx;
                const badge = BADGE_STYLE[item.kind];
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-where-idx={idx}
                    title={item.comment ? `${item.label} — ${item.comment}` : item.label}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      acceptItem(item);
                    }}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    className="w-full rounded-[7px] px-2.5 py-1.5 flex items-center gap-2 text-xs text-left cursor-pointer transition-colors"
                    style={{
                      background: isHighlighted ? 'var(--accent-soft)' : 'transparent',
                      color: isHighlighted ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span
                      className="inline-flex items-center justify-center rounded-[5px] shrink-0 font-mono font-bold text-[9.5px]"
                      style={{
                        width: '28px',
                        height: '18px',
                        background: badge.background,
                        color: badge.color,
                      }}
                    >
                      {badge.tag}
                    </span>

                    <span className="truncate font-medium min-w-0">
                      {renderHighlightedLabel(item.label, completion.query)}
                    </span>

                    {(item.detail || item.comment) && (
                      <span
                        className="ml-auto pl-2 flex items-center gap-1.5 text-[11px] font-sans truncate max-w-[190px] shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {item.detail && (
                          <span className="font-mono shrink-0">{item.detail}</span>
                        )}
                        {item.comment && <span className="truncate">· {item.comment}</span>}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div
              className="px-2.5 py-1 border-t flex items-center justify-between gap-2 text-[11px]"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
                color: 'var(--text-muted)',
              }}
            >
              <span>
                {CONTEXT_TITLE[completion.context]}
                {completion.context === 'column' ? ` (${visibleItems.length})` : ''}
              </span>
              <span className="font-mono">↑↓ 选择 · Tab/Enter 补全 · Esc 关闭</span>
            </div>
          </div>,
          portalTarget,
        )}

      {showHistoryMenu &&
        historyCoords &&
        createPortal(
          <div
            ref={historyMenuRef}
            role="listbox"
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: historyCoords.top,
              bottom: historyCoords.bottom,
              left: historyCoords.left,
              minWidth: historyCoords.minWidth,
              maxWidth: historyCoords.maxWidth,
              borderRadius: '10px',
              background: 'var(--surface-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              overflow: 'hidden',
            }}
          >
            <div
              className="px-2.5 py-1.5 border-b flex items-center justify-between text-[11px]"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
                color: 'var(--text-muted)',
              }}
            >
              <span>最近筛选条件 ({history.length})</span>
              {onClearHistory && (
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onClearHistory();
                    setHistoryOpen(false);
                  }}
                  className="inline-flex items-center gap-1 cursor-pointer hover:opacity-80"
                  style={{ color: 'var(--danger)' }}
                >
                  <Trash2 size={11} />
                  <span>清空历史</span>
                </button>
              )}
            </div>

            <div
              className="nice-scroll font-mono p-1"
              style={{ maxHeight: historyCoords.maxHeight - 32, overflowY: 'auto' }}
            >
              {history.map((clause) => {
                const isCurrent = clause === appliedWhere.trim();
                return (
                  <div
                    key={clause}
                    className="group w-full rounded-[7px] px-2.5 py-1.5 flex items-center gap-2 text-xs transition-colors hover:bg-[var(--surface-hover)]"
                    style={
                      isCurrent
                        ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                        : { color: 'var(--text-primary)' }
                    }
                  >
                    <button
                      type="button"
                      title={clause}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setHistoryOpen(false);
                        setOpen(false);
                        dismissedRef.current = true;
                        onChange(clause);
                        if (onSelectHistory) {
                          onSelectHistory(clause);
                        } else {
                          onSubmit(clause);
                        }
                      }}
                      className="flex-1 min-w-0 text-left truncate cursor-pointer"
                    >
                      {clause}
                    </button>
                    {onDeleteHistory && (
                      <button
                        type="button"
                        title="移除此记录"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onDeleteHistory(clause);
                        }}
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded cursor-pointer hover:opacity-80 shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>,
          portalTarget,
        )}
    </>
  );
};
