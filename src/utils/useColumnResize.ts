import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';

export function useColumnResize(
  columnKeys: string[],
  fixedPrefixWidths: number[],
  resetKey: string,
) {
  const [colWidths, setColWidths] = useState<Record<string, number> | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const justResizedRef = useRef(false);

  useEffect(() => {
    setColWidths(null);
  }, [resetKey]);

  const startColResize = useCallback(
    (colKey: string, e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      let initialMap: Record<string, number> = colWidths ? { ...colWidths } : {};

      if (!colWidths) {
        const thEls = tableRef.current?.querySelectorAll<HTMLElement>('thead th[data-col-key]');
        if (thEls && thEls.length > 0) {
          thEls.forEach((el) => {
            const k = el.getAttribute('data-col-key');
            if (k) {
              initialMap[k] = Math.max(64, Math.round(el.getBoundingClientRect().width));
            }
          });
        }
        for (const k of columnKeys) {
          if (initialMap[k] === undefined) initialMap[k] = 150;
        }
      }

      const startWidth = initialMap[colKey] ?? 150;
      setColWidths(initialMap);

      const handleMouseMove = (ev: MouseEvent) => {
        justResizedRef.current = true;
        const nextWidth = Math.max(64, Math.min(1200, Math.round(startWidth + (ev.clientX - startX))));
        setColWidths((prev) => ({
          ...(prev ?? initialMap),
          [colKey]: nextWidth,
        }));
      };

      const handleMouseUp = () => {
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.setTimeout(() => {
          justResizedRef.current = false;
        }, 0);
      };

      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    },
    [colWidths, columnKeys],
  );

  const resetColWidths = useCallback(() => {
    setColWidths(null);
  }, []);

  const totalTableWidth = useMemo(() => {
    if (!colWidths) return undefined;
    const prefixSum = fixedPrefixWidths.reduce((acc, w) => acc + w, 0);
    const colsSum = columnKeys.reduce((acc, k) => acc + (colWidths[k] ?? 150), 0);
    return prefixSum + colsSum;
  }, [colWidths, columnKeys, fixedPrefixWidths]);

  return {
    tableRef,
    colWidths,
    totalTableWidth,
    justResizedRef,
    startColResize,
    resetColWidths,
  };
}
