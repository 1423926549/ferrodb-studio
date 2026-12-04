import { useCallback, useEffect, useState, type RefObject } from 'react';

interface UseVirtualRowsOptions {
  scrollRef: RefObject<HTMLElement | null>;
  itemCount: number;
  rowHeight?: number;
  overscan?: number;
  enabledThreshold?: number;
}

export interface VirtualRowsRange {
  startIndex: number;
  endIndex: number;
  topPad: number;
  bottomPad: number;
  isVirtualized: boolean;
  scrollToIndex: (index: number, behavior?: ScrollBehavior) => void;
}

/**
 * Windowed virtual row range calculator for native HTML tables.
 * Preserves table `<colgroup>` layout and column resizing by padding above/below with spacer rows.
 */
export function useVirtualRows({
  scrollRef,
  itemCount,
  rowHeight = 33,
  overscan = 15,
  enabledThreshold = 60,
}: UseVirtualRowsOptions): VirtualRowsRange {
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  // Sync ref.current into state so conditionally mounted / remounted scroll containers attach properly
  useEffect(() => {
    const nextEl = scrollRef.current;
    if (nextEl !== scrollEl) {
      setScrollEl(nextEl);
    }
  });

  useEffect(() => {
    const el = scrollEl;
    if (!el) {
      setScrollTop(0);
      return;
    }

    let rafId: number | null = null;
    const syncScroll = () => {
      rafId = null;
      setScrollTop(el.scrollTop);
    };
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncScroll);
    };

    const updateSize = () => {
      setViewportHeight(el.clientHeight || 600);
      setScrollTop(el.scrollTop);
    };
    updateSize();

    el.addEventListener('scroll', onScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateSize);
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [scrollEl]);

  const scrollToIndex = useCallback(
    (index: number, behavior: ScrollBehavior = 'smooth') => {
      const el = scrollRef.current;
      if (!el || itemCount === 0) return;
      const clamped = Math.max(0, Math.min(index, itemCount - 1));
      const rowTop = clamped * rowHeight;
      const rowBottom = rowTop + rowHeight;
      const headerAllowance = rowHeight + 8;
      if (rowTop < el.scrollTop + headerAllowance) {
        el.scrollTo({ top: Math.max(0, rowTop - headerAllowance), behavior });
      } else if (rowBottom > el.scrollTop + el.clientHeight) {
        el.scrollTo({ top: Math.max(0, rowBottom - el.clientHeight + 8), behavior });
      }
    },
    [scrollRef, itemCount, rowHeight],
  );

  if (itemCount <= enabledThreshold) {
    return {
      startIndex: 0,
      endIndex: itemCount,
      topPad: 0,
      bottomPad: 0,
      isVirtualized: false,
      scrollToIndex,
    };
  }

  const maxScrollTop = Math.max(0, itemCount * rowHeight - viewportHeight);
  const safeScrollTop = Math.min(scrollTop, maxScrollTop);
  const visibleStart = Math.floor(safeScrollTop / rowHeight);
  const visibleCount = Math.ceil(viewportHeight / rowHeight);
  const startIndex = Math.max(0, visibleStart - overscan);
  const endIndex = Math.min(itemCount, visibleStart + visibleCount + overscan);

  return {
    startIndex,
    endIndex,
    topPad: startIndex * rowHeight,
    bottomPad: Math.max(0, (itemCount - endIndex) * rowHeight),
    isVirtualized: true,
    scrollToIndex,
  };
}
