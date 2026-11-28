import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface FerroSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface FerroSelectProps {
  value: string;
  options: FerroSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  menuClassName?: string;
  mono?: boolean;
  compact?: boolean;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  openUpward: boolean;
}

export const FerroSelect: React.FC<FerroSelectProps> = ({
  value,
  options,
  onChange,
  placeholder = '请选择...',
  disabled = false,
  title,
  className = '',
  menuClassName = '',
  mono = false,
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const computeCoords = useCallback((): MenuCoords | null => {
    const el = triggerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
    const availableHeight = openUpward ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(240, availableHeight));
    const minWidth = Math.max(rect.width, compact ? 140 : rect.width);
    const maxWidth = Math.min(window.innerWidth - 16, Math.max(rect.width, 320));
    const clampedLeft = Math.max(8, Math.min(rect.left, window.innerWidth - minWidth - 8));

    if (openUpward) {
      return {
        bottom: window.innerHeight - rect.top + 6,
        left: clampedLeft,
        minWidth,
        maxWidth,
        maxHeight,
        openUpward: true,
      };
    }

    return {
      top: rect.bottom + 6,
      left: clampedLeft,
      minWidth,
      maxWidth,
      maxHeight,
      openUpward: false,
    };
  }, [compact]);

  useLayoutEffect(() => {
    if (!open) return;
    setCoords(computeCoords());
  }, [open, computeCoords, options.length]);

  useEffect(() => {
    if (!open) return;
    const selIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    const firstEnabled = options.findIndex((opt) => !opt.disabled);
    setHighlightIdx(selIdx >= 0 ? selIdx : firstEnabled);
  }, [open, options, value]);

  useEffect(() => {
    if (!open || highlightIdx < 0) return;
    const item = menuRef.current?.querySelector<HTMLElement>(`[data-option-idx="${highlightIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightIdx]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const handleScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const handleResize = () => {
      setOpen(false);
    };

    const moveHighlight = (delta: 1 | -1) => {
      if (options.length === 0) return;
      setHighlightIdx((prev) => {
        let next = prev;
        for (let step = 0; step < options.length; step += 1) {
          next = (next + delta + options.length) % options.length;
          if (!options[next]?.disabled) {
            return next;
          }
        }
        return prev;
      });
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveHighlight(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveHighlight(-1);
        return;
      }
      if (e.key === 'Enter' && highlightIdx >= 0) {
        const picked = options[highlightIdx];
        if (picked && !picked.disabled) {
          e.preventDefault();
          onChange(picked.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, options, highlightIdx, onChange]);

  const portalTarget =
    (triggerRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (disabled) return;
          setOpen((prev) => !prev);
        }}
        className={`input-ferro flex items-center justify-between gap-2 text-left text-xs cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
          compact ? 'py-1 px-2.5' : ''
        } ${mono ? 'font-mono' : ''} ${className}`}
        style={{
          borderColor: open ? 'var(--accent)' : undefined,
          boxShadow: open ? '0 0 0 2px var(--accent-soft)' : undefined,
        }}
      >
        <span
          className="truncate flex-1"
          style={{
            color: selectedOption ? 'var(--text-primary)' : 'var(--text-muted)',
          }}
        >
          {selectedOption ? (
            <>
              {selectedOption.label}
              {selectedOption.description ? (
                <span className="ml-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {selectedOption.description}
                </span>
              ) : null}
            </>
          ) : (
            placeholder
          )}
        </span>
        <ChevronDown
          size={13}
          className="shrink-0 transition-transform duration-150"
          style={{
            color: open ? 'var(--accent)' : 'var(--text-muted)',
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
          }}
        />
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className={`nice-scroll ${mono ? 'font-mono' : ''} ${menuClassName}`}
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              minWidth: coords.minWidth,
              maxWidth: coords.maxWidth,
              maxHeight: coords.maxHeight,
              overflowY: 'auto',
              padding: '4px',
              borderRadius: '10px',
              background: 'var(--surface-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
            }}
          >
            {options.length === 0 ? (
              <div
                className="px-2.5 py-2 text-xs text-center"
                style={{ color: 'var(--text-muted)' }}
              >
                暂无可选项
              </div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    data-option-idx={idx}
                    onMouseEnter={() => {
                      if (!opt.disabled) setHighlightIdx(idx);
                    }}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className={`w-full rounded-[7px] px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs text-left transition-colors ${
                      opt.disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
                    } ${isSelected ? 'font-semibold' : ''}`}
                    style={{
                      background: isSelected
                        ? 'var(--accent-soft)'
                        : isHighlighted
                          ? 'var(--surface-hover)'
                          : 'transparent',
                      color: isSelected ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="truncate flex items-center gap-1.5 min-w-0">
                      <span className="truncate">{opt.label}</span>
                      {opt.description && (
                        <span
                          className="text-[11px] shrink-0"
                          style={{
                            color: isSelected ? 'var(--accent)' : 'var(--text-muted)',
                            opacity: isSelected ? 0.85 : 1,
                          }}
                        >
                          {opt.description}
                        </span>
                      )}
                    </span>
                    {isSelected && <Check size={13} className="shrink-0" />}
                  </button>
                );
              })
            )}
          </div>,
          portalTarget,
        )}
    </>
  );
};
