import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  Database,
  GitCompareArrows,
  Layers,
  Network,
  Plus,
  Server,
  Table2,
  TerminalSquare,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type { WorkspaceTab } from '../types/ferro';

interface WorkspaceTabsProps {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onReorderTabs?: (fromIndex: number, toIndex: number) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseLeftTabs: (tabId: string) => void;
  onCloseRightTabs: (tabId: string) => void;
  onCloseAllTabs: () => void;
  onNewQueryTab: () => void;
}

interface TabContextState {
  tabId: string;
  index: number;
  x: number;
  y: number;
}

export const WorkspaceTabs: React.FC<WorkspaceTabsProps> = ({
  tabs,
  activeTabId,
  onSelectTab,
  onReorderTabs,
  onCloseTab,
  onCloseOtherTabs,
  onCloseLeftTabs,
  onCloseRightTabs,
  onCloseAllTabs,
  onNewQueryTab,
}) => {
  const [ctxMenu, setCtxMenu] = useState<TabContextState | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    index: number;
    side: 'left' | 'right';
  } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
    };
  }, [ctxMenu]);

  const iconForKind = (kind: WorkspaceTab['kind']) => {
    switch (kind) {
      case 'data':
        return <Table2 size={14} />;
      case 'sql':
        return <TerminalSquare size={14} />;
      case 'designer':
        return <Wrench size={14} />;
      case 'redis':
      case 'mongo':
        return <Layers size={14} />;
      case 'conn-overview':
        return <Server size={14} />;
      case 'db-overview':
        return <Database size={14} />;
      case 'schema-diff':
        return <GitCompareArrows size={14} />;
      case 'er-diagram':
        return <Network size={14} />;
    }
  };

  const portalTarget =
    (barRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body;

  return (
    <div
      ref={barRef}
      className="min-h-[38px] px-3 border-b flex items-center justify-between gap-2 shrink-0"
      style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
    >
      <div
        className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto overflow-y-hidden tab-scroll"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
      >
        {tabs.map((tab, idx) => {
          const isActive = tab.id === activeTabId;
          const isDragging = dragIndex === idx;
          const indicatorShadow =
            dropIndicator && dropIndicator.index === idx
              ? dropIndicator.side === 'left'
                ? 'inset 3px 0 0 var(--accent)'
                : 'inset -3px 0 0 var(--accent)'
              : undefined;
          return (
            <div
              key={tab.id}
              draggable={Boolean(onReorderTabs)}
              onDragStart={(e) => {
                setDragIndex(idx);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tab.id);
              }}
              onDragOver={(e) => {
                if (dragIndex === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = e.currentTarget.getBoundingClientRect();
                const side = e.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
                if (!dropIndicator || dropIndicator.index !== idx || dropIndicator.side !== side) {
                  setDropIndicator({ index: idx, side });
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragIndex !== null) {
                  const side = dropIndicator?.index === idx ? dropIndicator.side : 'left';
                  let target = side === 'left' ? idx : idx + 1;
                  if (dragIndex < target) target -= 1;
                  if (target !== dragIndex) {
                    onReorderTabs?.(dragIndex, target);
                  }
                }
                setDragIndex(null);
                setDropIndicator(null);
              }}
              onDragEnd={() => {
                setDragIndex(null);
                setDropIndicator(null);
              }}
              onClick={() => onSelectTab(tab.id)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const menuW = 176;
                const menuH = 188;
                const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
                const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
                setCtxMenu({ tabId: tab.id, index: idx, x, y });
              }}
              className={`tab-item group ${isActive ? 'active' : ''} ${
                isDragging ? 'opacity-45' : ''
              }`}
              style={indicatorShadow ? { boxShadow: indicatorShadow } : undefined}
              title={`${tab.title}${tab.isDirty ? '（有未保存修改）' : ''}（可拖拽排序 · 右键查看标签操作）`}
            >
              <span style={{ color: isActive ? 'var(--accent)' : 'var(--text-muted)' }}>
                {iconForKind(tab.kind)}
              </span>
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <span className="max-w-[180px] truncate">{tab.title}</span>
                {tab.kind === 'sql' && (
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 transition-opacity ${
                      tab.isDirty ? 'opacity-100' : 'opacity-0 pointer-events-none'
                    }`}
                    style={{ background: 'var(--accent)' }}
                    title={tab.isDirty ? '有未保存的修改 (Ctrl+S 保存)' : undefined}
                  />
                )}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
                className="p-0.5 rounded opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                title="关闭标签页"
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onNewQueryTab}
        className="p-1.5 rounded-lg cursor-pointer shrink-0 transition"
        style={{ color: 'var(--text-secondary)' }}
        title="新建 SQL 查询标签"
      >
        <Plus size={15} />
      </button>

      {ctxMenu &&
        createPortal(
          <div
            ref={menuRef}
            className="w-44 p-1.5 rounded-xl border text-xs space-y-0.5"
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: ctxMenu.y,
              left: ctxMenu.x,
              background: 'var(--surface-elevated)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
            }}
          >
            <button
              type="button"
              onClick={() => {
                onCloseTab(ctxMenu.tabId);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
              style={{ color: 'var(--text-primary)' }}
            >
              <X size={13} />
              <span>关闭当前标签</span>
            </button>

            <button
              type="button"
              disabled={tabs.length <= 1}
              onClick={() => {
                onCloseOtherTabs(ctxMenu.tabId);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ color: 'var(--text-primary)' }}
            >
              <XCircle size={13} />
              <span>关闭其他标签</span>
            </button>

            <button
              type="button"
              disabled={ctxMenu.index <= 0}
              onClick={() => {
                onCloseLeftTabs(ctxMenu.tabId);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ color: 'var(--text-primary)' }}
            >
              <ArrowLeftToLine size={13} />
              <span>关闭左侧标签</span>
            </button>

            <button
              type="button"
              disabled={ctxMenu.index >= tabs.length - 1}
              onClick={() => {
                onCloseRightTabs(ctxMenu.tabId);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ color: 'var(--text-primary)' }}
            >
              <ArrowRightToLine size={13} />
              <span>关闭右侧标签</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                onCloseAllTabs();
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
              style={{ color: 'var(--danger)' }}
            >
              <XCircle size={13} />
              <span>关闭全部标签</span>
            </button>
          </div>,
          portalTarget,
        )}
    </div>
  );
};
