import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';

export interface PaletteCommand {
  id: string;
  label: string;
  group: string;
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, commands, onClose }) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q),
    );
  }, [commands, query]);

  const handleClose = useCallback(() => {
    setQuery('');
    setActiveIdx(0);
    onClose();
  }, [onClose]);

  const runCommand = useCallback(
    (item: PaletteCommand) => {
      item.action();
      handleClose();
    },
    [handleClose],
  );

  useEffect(() => {
    if (!open) return;
    setActiveIdx(0);
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    setActiveIdx(filtered.length > 0 ? 0 : -1);
  }, [query, filtered.length]);

  useEffect(() => {
    if (!open || activeIdx < 0) return;
    const item = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIdx]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (filtered.length > 0) {
          setActiveIdx((prev) => (prev < 0 ? 0 : (prev + 1) % filtered.length));
        }
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (filtered.length > 0) {
          setActiveIdx((prev) =>
            prev < 0 ? filtered.length - 1 : (prev - 1 + filtered.length) % filtered.length,
          );
        }
        return;
      }

      if (e.key === 'Enter' && !e.isComposing) {
        const picked = activeIdx >= 0 ? filtered[activeIdx] : filtered[0];
        if (picked) {
          e.preventDefault();
          e.stopPropagation();
          runCommand(picked);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, filtered, activeIdx, handleClose, runCommand]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-20 p-4"
      style={{ background: 'rgba(5, 8, 16, 0.56)', backdropFilter: 'blur(6px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <div
          className="p-3 border-b flex items-center gap-2.5"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <Search size={16} style={{ color: 'var(--accent)' }} />
          <input
            ref={inputRef}
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索连接、数据表、切换明暗主题、新建查询..."
            className="flex-1 bg-transparent border-0 outline-none text-sm"
            style={{ color: 'var(--text-primary)' }}
          />
          <button type="button" onClick={handleClose} className="btn-ferro">
            ESC
          </button>
        </div>

        <div ref={listRef} className="max-h-80 overflow-y-auto nice-scroll p-2 space-y-1">
          {filtered.map((item, idx) => {
            const isActive = idx === activeIdx;
            return (
              <button
                key={item.id}
                type="button"
                data-palette-idx={idx}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => runCommand(item)}
                className={`w-full text-left px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-xs cursor-pointer transition ${
                  isActive ? 'font-semibold' : ''
                }`}
                style={{
                  color: isActive ? 'var(--accent)' : 'var(--text-primary)',
                  background: isActive ? 'var(--accent-soft)' : 'transparent',
                  borderColor: isActive ? 'var(--border-strong)' : 'transparent',
                }}
              >
                <span className="truncate">{item.label}</span>
                <span
                  className="font-mono px-1.5 py-0.5 rounded shrink-0"
                  style={{
                    background: 'var(--island-bg)',
                    color: isActive ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                >
                  {item.group}
                </span>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              没有匹配的命令
            </div>
          )}
        </div>

        <div
          className="px-3 py-1.5 border-t flex items-center justify-between text-[11px]"
          style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
        >
          <span>↑↓ 移动选择 · Enter 打开 · ESC 关闭</span>
          <span className="mono-num">{filtered.length} 项匹配</span>
        </div>
      </div>
    </div>
  );
};
