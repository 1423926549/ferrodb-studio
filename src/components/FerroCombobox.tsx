import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface FerroComboboxOption {
  value: string;
  label?: string;
  description?: string;
}

interface FerroComboboxProps {
  value: string;
  options: FerroComboboxOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  uppercase?: boolean;
  mono?: boolean;
  compact?: boolean;
  className?: string;
  menuMinWidth?: number;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
}

export const FerroCombobox: React.FC<FerroComboboxProps> = ({
  value,
  options,
  onChange,
  placeholder = '请选择或输入...',
  disabled = false,
  uppercase = false,
  mono = true,
  compact = true,
  className = '',
  menuMinWidth = 200,
}) => {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [filterActive, setFilterActive] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const filteredOptions = useMemo(() => {
    const q = filterActive ? value.trim().toLowerCase() : '';
    if (!q) return options;
    const prefixMatches: FerroComboboxOption[] = [];
    const substringMatches: FerroComboboxOption[] = [];
    for (const opt of options) {
      const val = opt.value.toLowerCase();
      const lbl = (opt.label ?? opt.value).toLowerCase();
      const desc = (opt.description ?? '').toLowerCase();
      if (val.startsWith(q) || lbl.startsWith(q)) {
        prefixMatches.push(opt);
      } else if (val.includes(q) || lbl.includes(q) || desc.includes(q)) {
        substringMatches.push(opt);
      }
    }
    return [...prefixMatches, ...substringMatches];
  }, [options, value, filterActive]);

  const computeCoords = useCallback((): MenuCoords | null => {
    const el = containerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
    const availableHeight = openUpward ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(140, Math.min(260, availableHeight));
    const minWidth = Math.max(rect.width, menuMinWidth);
    const maxWidth = Math.min(window.innerWidth - 16, Math.max(minWidth, 320));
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
  }, [menuMinWidth]);

  useLayoutEffect(() => {
    if (!open) return;
    setCoords(computeCoords());
  }, [open, computeCoords, filteredOptions.length]);

  useEffect(() => {
    if (!open) return;
    const normVal = value.trim().toLowerCase();
    const exactIdx = filteredOptions.findIndex((opt) => opt.value.toLowerCase() === normVal);
    if (exactIdx >= 0) {
      setHighlightIdx(exactIdx);
    } else if (filteredOptions.length > 0) {
      setHighlightIdx(0);
    } else {
      setHighlightIdx(-1);
    }
  }, [open, filteredOptions, value]);

  useEffect(() => {
    if (!open || highlightIdx < 0) return;
    const item = menuRef.current?.querySelector<HTMLElement>(`[data-combo-idx="${highlightIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightIdx]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
      setFilterActive(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setFilterActive(false);
    };

    const handleScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setFilterActive(false);
    };

    const handleResize = () => {
      setOpen(false);
      setFilterActive(false);
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [open]);

  const commitOption = (opt: FerroComboboxOption) => {
    onChange(uppercase ? opt.value.toUpperCase() : opt.value);
    setOpen(false);
    setFilterActive(false);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setFilterActive(false);
      }
      return;
    }

    if (e.key === 'Tab') {
      setOpen(false);
      setFilterActive(false);
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setFilterActive(false);
        setOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        setHighlightIdx((prev) => (prev + 1 + filteredOptions.length) % filteredOptions.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setFilterActive(false);
        setOpen(true);
        return;
      }
      if (filteredOptions.length > 0) {
        setHighlightIdx((prev) => (prev - 1 + filteredOptions.length) % filteredOptions.length);
      }
      return;
    }

    if (e.key === 'Enter' && open) {
      e.preventDefault();
      if (highlightIdx >= 0 && filteredOptions[highlightIdx]) {
        commitOption(filteredOptions[highlightIdx]);
      } else {
        setOpen(false);
        setFilterActive(false);
      }
    }
  };

  const portalTarget =
    (containerRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body;
  const activeBorder = focused || open;

  return (
    <>
      <div
        ref={containerRef}
        className={`input-ferro flex items-center gap-1 ${compact ? 'py-1 px-2.5' : ''} ${
          mono ? 'font-mono' : ''
        } ${disabled ? 'opacity-60 cursor-not-allowed' : ''} ${className}`}
        style={{
          borderColor: activeBorder ? 'var(--accent)' : undefined,
          boxShadow: activeBorder ? '0 0 0 2px var(--accent-soft)' : undefined,
        }}
      >
        <input
          ref={inputRef}
          type="text"
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          onFocus={() => {
            setFocused(true);
            setFilterActive(false);
            setOpen(true);
          }}
          onBlur={() => {
            setFocused(false);
          }}
          onChange={(e) => {
            const nextVal = uppercase ? e.target.value.toUpperCase() : e.target.value;
            onChange(nextVal);
            setFilterActive(true);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className="flex-1 min-w-0 bg-transparent outline-none text-xs placeholder:text-[var(--text-muted)]"
          style={{ color: 'var(--text-primary)' }}
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          aria-label="展开类型选项"
          onMouseDown={(e) => {
            e.preventDefault();
            if (disabled) return;
            inputRef.current?.focus();
            setFilterActive(false);
            setOpen((prev) => !prev);
          }}
          className="p-0.5 -mr-1 rounded shrink-0 cursor-pointer disabled:cursor-not-allowed"
          style={{ color: open ? 'var(--accent)' : 'var(--text-muted)' }}
        >
          <ChevronDown
            size={13}
            className="transition-transform duration-150"
            style={{ transform: open ? 'rotate(180deg)' : 'rotate(0deg)' }}
          />
        </button>
      </div>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className={`nice-scroll ${mono ? 'font-mono' : ''}`}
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
              WebkitBackdropFilter: 'blur(14px)',
            }}
          >
            {filteredOptions.length === 0 ? (
              <div
                className="px-2.5 py-2 text-xs truncate"
                style={{ color: 'var(--text-muted)' }}
              >
                {filterActive && value.trim()
                  ? `自定义类型: "${value.trim()}"（按 Enter 确认）`
                  : '暂无可选项'}
              </div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected = opt.value.toLowerCase() === value.trim().toLowerCase();
                const isHighlighted = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-combo-idx={idx}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitOption(opt);
                    }}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    className={`w-full rounded-[7px] px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs text-left cursor-pointer transition-colors ${
                      isSelected ? 'font-semibold' : ''
                    }`}
                    style={{
                      background: isSelected
                        ? 'var(--accent-soft)'
                        : isHighlighted
                          ? 'var(--surface-hover)'
                          : 'transparent',
                      color: isSelected ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="truncate flex items-center gap-2 min-w-0">
                      <span className="truncate">{opt.label ?? opt.value}</span>
                      {opt.description && (
                        <span
                          className="text-[11px] font-sans shrink-0"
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
