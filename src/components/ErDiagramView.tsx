import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Database,
  Download,
  ImageDown,
  LayoutGrid,
  Loader2,
  Maximize2,
  RefreshCw,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../api/tauri';
import { copyTextToClipboard } from '../utils/clipboard';
import { loadErLayout, saveErLayout, type ErNodePositions } from '../utils/workspaceState';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  DatabaseNode,
  TableSchema,
} from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface ErDiagramViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database: string;
  dbNode?: DatabaseNode;
  onEnsureTablesLoaded: () => void;
  onOpenTableDesigner: (tableName: string) => void;
  onOpenTableData: (tableName: string) => void;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

interface ErEdge {
  id: string;
  fromTable: string;
  fromCols: string[];
  toTable: string;
  toCols: string[];
  label: string;
}

const CARD_WIDTH = 250;
const CARD_HEADER_H = 34;
const ROW_H = 22;
const MAX_VISIBLE_COLS = 14;
const MAX_INITIAL_TABLES = 36;

function cardHeightForSchema(schema: TableSchema): number {
  const rows = Math.min(schema.columns.length, MAX_VISIBLE_COLS);
  const hasOverflow = schema.columns.length > MAX_VISIBLE_COLS ? 1 : 0;
  return CARD_HEADER_H + Math.max(1, rows + hasOverflow) * ROW_H + 10;
}

function autoArrangeLayout(schemas: TableSchema[], edges: ErEdge[]): ErNodePositions {
  const degree = new Map<string, number>();
  for (const s of schemas) degree.set(s.tableName, 0);
  for (const e of edges) {
    degree.set(e.fromTable, (degree.get(e.fromTable) ?? 0) + 1);
    degree.set(e.toTable, (degree.get(e.toTable) ?? 0) + 1);
  }

  const connected = schemas
    .filter((s) => (degree.get(s.tableName) ?? 0) > 0)
    .sort((a, b) => (degree.get(b.tableName) ?? 0) - (degree.get(a.tableName) ?? 0));
  const isolated = schemas
    .filter((s) => (degree.get(s.tableName) ?? 0) === 0)
    .sort((a, b) => a.tableName.localeCompare(b.tableName));

  const positions: ErNodePositions = {};
  const gapX = 90;
  const gapY = 56;
  const cols = Math.max(2, Math.min(5, Math.ceil(Math.sqrt(schemas.length))));

  const placeGrid = (list: TableSchema[], startY: number): number => {
    let curY = startY;
    for (let i = 0; i < list.length; i += cols) {
      const slice = list.slice(i, i + cols);
      let maxRowH = 120;
      slice.forEach((sch, colIdx) => {
        positions[sch.tableName] = {
          x: 60 + colIdx * (CARD_WIDTH + gapX),
          y: curY,
        };
        maxRowH = Math.max(maxRowH, cardHeightForSchema(sch));
      });
      curY += maxRowH + gapY;
    }
    return curY;
  };

  let nextY = 60;
  if (connected.length > 0) {
    nextY = placeGrid(connected, nextY) + 20;
  }
  if (isolated.length > 0) {
    placeGrid(isolated, nextY);
  }
  return positions;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const ErDiagramView: React.FC<ErDiagramViewProps> = ({
  tabId,
  conn,
  database,
  dbNode,
  onEnsureTablesLoaded,
  onOpenTableDesigner,
  onOpenTableData,
  onMetricsChange,
  onNotify,
}) => {
  const scopeKey = `${conn.id}:${database}`;
  const [schemas, setSchemas] = useState<TableSchema[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadedProgress, setLoadedProgress] = useState<{ done: number; total: number } | null>(null);
  const [positions, setPositions] = useState<ErNodePositions>(() => loadErLayout(scopeKey) ?? {});
  const [zoom, setZoom] = useState(0.95);
  const [pan, setPan] = useState({ x: 24, y: 24 });
  const [search, setSearch] = useState('');
  const [onlyConnected, setOnlyConnected] = useState(false);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [includeAllTables, setIncludeAllTables] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<{
    mode: 'pan' | 'node';
    tableName?: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    onEnsureTablesLoaded();
  }, [onEnsureTablesLoaded]);

  const allTables = useMemo(
    () => (dbNode?.tables ?? []).filter((t) => t.kind === 'table').map((t) => t.name),
    [dbNode],
  );

  const targetTableNames = useMemo(
    () => (includeAllTables ? allTables : allTables.slice(0, MAX_INITIAL_TABLES)),
    [allTables, includeAllTables],
  );

  const loadSchemas = useCallback(async () => {
    if (targetTableNames.length === 0) {
      setSchemas([]);
      return;
    }
    setLoading(true);
    setLoadedProgress({ done: 0, total: targetTableNames.length });
    const loaded: TableSchema[] = [];
    let idx = 0;

    const worker = async () => {
      while (idx < targetTableNames.length) {
        const tbl = targetTableNames[idx++];
        try {
          const sch = await api.getTableSchema(conn.id, database, tbl);
          loaded.push(sch);
        } catch {
          // Ignore individual permission errors cleanly
        } finally {
          setLoadedProgress((prev) =>
            prev ? { done: Math.min(prev.total, prev.done + 1), total: prev.total } : null,
          );
        }
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(6, targetTableNames.length) }, () => worker()),
      );
      loaded.sort((a, b) => a.tableName.localeCompare(b.tableName));
      setSchemas(loaded);
    } finally {
      setLoading(false);
      setLoadedProgress(null);
    }
  }, [conn.id, database, targetTableNames]);

  useEffect(() => {
    if (dbNode?.tablesLoaded === false) return;
    void loadSchemas();
  }, [dbNode?.tablesLoaded, loadSchemas]);

  const schemaMap = useMemo(
    () => new Map(schemas.map((s) => [s.tableName, s])),
    [schemas],
  );

  const edges = useMemo<ErEdge[]>(() => {
    const out: ErEdge[] = [];
    for (const s of schemas) {
      for (const fk of s.foreignKeys ?? []) {
        const refMatch =
          schemaMap.get(fk.refTable)?.tableName ??
          Array.from(schemaMap.keys()).find(
            (k) => k.toLowerCase() === fk.refTable.toLowerCase(),
          );
        if (!refMatch) continue;
        out.push({
          id: `${s.tableName}:${fk.name}:${refMatch}`,
          fromTable: s.tableName,
          fromCols: fk.columns,
          toTable: refMatch,
          toCols: fk.refColumns,
          label: `${fk.columns.join(', ')} → ${refMatch}.${fk.refColumns.join(', ')}`,
        });
      }
    }
    return out;
  }, [schemas, schemaMap]);

  useEffect(() => {
    if (schemas.length === 0) return;
    setPositions((prev) => {
      const missing = schemas.some((s) => !prev[s.tableName]);
      if (!missing) return prev;
      const auto = autoArrangeLayout(schemas, edges);
      const merged = { ...auto, ...prev };
      saveErLayout(scopeKey, merged);
      return merged;
    });
  }, [schemas, edges, scopeKey]);

  const connectedTableSet = useMemo(() => {
    const set = new Set<string>();
    for (const e of edges) {
      set.add(e.fromTable);
      set.add(e.toTable);
    }
    return set;
  }, [edges]);

  const visibleSchemas = useMemo(() => {
    const q = search.trim().toLowerCase();
    return schemas.filter((s) => {
      if (onlyConnected && !connectedTableSet.has(s.tableName)) return false;
      if (!q) return true;
      return (
        s.tableName.toLowerCase().includes(q) ||
        (s.tableComment ?? '').toLowerCase().includes(q) ||
        s.columns.some((c) => c.name.toLowerCase().includes(q))
      );
    });
  }, [schemas, onlyConnected, connectedTableSet, search]);

  const visibleSet = useMemo(
    () => new Set(visibleSchemas.map((s) => s.tableName)),
    [visibleSchemas],
  );

  const visibleEdges = useMemo(
    () => edges.filter((e) => visibleSet.has(e.fromTable) && visibleSet.has(e.toTable)),
    [edges, visibleSet],
  );

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `${schemas.length} 表 · ${edges.length} 条外键关系`,
      latencyMs: 0,
      statusText: `ER 图 · ${conn.name} / ${database}`,
      pendingCount: 0,
    });
  }, [tabId, schemas.length, edges.length, conn.name, database, onMetricsChange]);

  const handleResetLayout = () => {
    const auto = autoArrangeLayout(schemas, edges);
    setPositions(auto);
    saveErLayout(scopeKey, auto);
    setPan({ x: 24, y: 24 });
    setZoom(0.95);
  };

  const handleFitView = () => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect || visibleSchemas.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of visibleSchemas) {
      const p = positions[s.tableName];
      if (!p) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + CARD_WIDTH);
      maxY = Math.max(maxY, p.y + cardHeightForSchema(s));
    }
    if (!Number.isFinite(minX)) return;
    const contentW = Math.max(200, maxX - minX + 80);
    const contentH = Math.max(200, maxY - minY + 80);
    const nextZoom = Math.max(
      0.3,
      Math.min(1.2, Math.min(rect.width / contentW, rect.height / contentH)),
    );
    setZoom(nextZoom);
    setPan({
      x: (rect.width - contentW * nextZoom) / 2 - (minX - 40) * nextZoom,
      y: (rect.height - contentH * nextZoom) / 2 - (minY - 40) * nextZoom,
    });
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = draggingRef.current;
      if (!drag) return;
      if (drag.mode === 'pan') {
        setPan({
          x: drag.origX + (e.clientX - drag.startX),
          y: drag.origY + (e.clientY - drag.startY),
        });
      } else if (drag.tableName) {
        const dx = (e.clientX - drag.startX) / zoom;
        const dy = (e.clientY - drag.startY) / zoom;
        const tbl = drag.tableName;
        setPositions((prev) => ({
          ...prev,
          [tbl]: {
            x: Math.round(drag.origX + dx),
            y: Math.round(drag.origY + dy),
          },
        }));
      }
    };
    const onUp = () => {
      const drag = draggingRef.current;
      if (!drag) return;
      draggingRef.current = null;
      if (drag.mode === 'node') {
        setPositions((curr) => {
          saveErLayout(scopeKey, curr);
          return curr;
        });
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [zoom, scopeKey]);

  const computeEdgeGeometry = (e: ErEdge) => {
    const fromSch = schemaMap.get(e.fromTable);
    const toSch = schemaMap.get(e.toTable);
    const fromPos = positions[e.fromTable] ?? { x: 60, y: 60 };
    const toPos = positions[e.toTable] ?? { x: 400, y: 60 };

    const fromColIdx = fromSch
      ? Math.max(
          0,
          Math.min(
            MAX_VISIBLE_COLS - 1,
            fromSch.columns.findIndex((c) => c.name === e.fromCols[0]),
          ),
        )
      : 0;
    const toColIdx = toSch
      ? Math.max(
          0,
          Math.min(
            MAX_VISIBLE_COLS - 1,
            toSch.columns.findIndex((c) => c.name === e.toCols[0]),
          ),
        )
      : 0;

    const y1 = fromPos.y + CARD_HEADER_H + fromColIdx * ROW_H + ROW_H / 2 + 4;
    const y2 = toPos.y + CARD_HEADER_H + toColIdx * ROW_H + ROW_H / 2 + 4;

    const fromRight = fromPos.x + CARD_WIDTH;
    const toRight = toPos.x + CARD_WIDTH;

    let x1 = fromRight;
    let x2 = toPos.x;
    let c1x = x1 + 60;
    let c2x = x2 - 60;

    if (fromPos.x > toRight + 20) {
      x1 = fromPos.x;
      x2 = toRight;
      c1x = x1 - 60;
      c2x = x2 + 60;
    } else if (Math.abs(fromPos.x - toPos.x) < CARD_WIDTH + 30) {
      x1 = fromRight;
      x2 = toRight;
      const arc = Math.max(x1, x2) + 56;
      c1x = arc;
      c2x = arc;
    }

    return {
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`,
      midX: (x1 + x2) / 2,
      midY: (y1 + y2) / 2,
    };
  };

  const buildMermaidEr = () => {
    const lines = ['erDiagram'];
    for (const e of visibleEdges) {
      lines.push(`  ${e.toTable} ||--o{ ${e.fromTable} : "${e.fromCols.join(', ')}"`);
    }
    for (const s of visibleSchemas) {
      lines.push(`  ${s.tableName} {`);
      for (const c of s.columns.slice(0, 20)) {
        const cleanType = c.dataType.replace(/\s+/g, '_');
        const tag = c.isPrimaryKey ? ' PK' : '';
        lines.push(`    ${cleanType} ${c.name}${tag}`);
      }
      lines.push('  }');
    }
    return lines.join('\n');
  };

  const computeBounds = () => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of visibleSchemas) {
      const p = positions[s.tableName] ?? { x: 60, y: 60 };
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + CARD_WIDTH);
      maxY = Math.max(maxY, p.y + cardHeightForSchema(s));
    }
    if (!Number.isFinite(minX)) {
      return { minX: 0, minY: 0, width: 800, height: 600 };
    }
    const pad = 48;
    return {
      minX: minX - pad,
      minY: minY - pad,
      width: Math.max(400, maxX - minX + pad * 2),
      height: Math.max(300, maxY - minY + pad * 2),
    };
  };

  const handleExportSvg = async () => {
    if (visibleSchemas.length === 0) {
      onNotify('画布中暂无可导出的表', true);
      return;
    }
    const outPath = await api.pickSaveFile('导出 ER 关系图 (SVG)', `${database}_er.svg`, [
      { name: 'SVG Vector Image', extensions: ['svg'] },
    ]);
    if (!outPath) return;

    const bounds = computeBounds();
    const ox = -bounds.minX;
    const oy = -bounds.minY;

    const edgeSvg = visibleEdges
      .map((e) => {
        const g = computeEdgeGeometry(e);
        const p = `M ${g.x1 + ox} ${g.y1 + oy} C ${g.x1 + ox + 45} ${g.y1 + oy}, ${g.x2 + ox - 45} ${g.y2 + oy}, ${g.x2 + ox} ${g.y2 + oy}`;
        return `<path d="${p}" fill="none" stroke="#38bdf8" stroke-width="1.6" marker-end="url(#er-arrow)" />`;
      })
      .join('\n');

    const cardSvg = visibleSchemas
      .map((s) => {
        const pos = positions[s.tableName] ?? { x: 60, y: 60 };
        const x = pos.x + ox;
        const y = pos.y + oy;
        const h = cardHeightForSchema(s);
        const rows = s.columns.slice(0, MAX_VISIBLE_COLS);
        const rowsSvg = rows
          .map((c, idx) => {
            const ry = y + CARD_HEADER_H + idx * ROW_H + 16;
            const pkMark = c.isPrimaryKey ? '[PK] ' : '';
            return `<text x="${x + 10}" y="${ry}" fill="#e2e8f0" font-family="monospace" font-size="11">${escapeXml(pkMark + c.name)}</text><text x="${x + CARD_WIDTH - 10}" y="${ry}" text-anchor="end" fill="#94a3b8" font-family="monospace" font-size="10">${escapeXml(c.dataType)}</text>`;
          })
          .join('');
        return `<g><rect x="${x}" y="${y}" width="${CARD_WIDTH}" height="${h}" rx="10" fill="#111827" stroke="#334155" stroke-width="1.2" /><rect x="${x}" y="${y}" width="${CARD_WIDTH}" height="${CARD_HEADER_H}" rx="10" fill="#1e293b" /><text x="${x + 12}" y="${y + 22}" fill="#f8fafc" font-family="monospace" font-size="12" font-weight="700">${escapeXml(s.tableName)}</text>${rowsSvg}</g>`;
      })
      .join('\n');

    const svgDoc = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${bounds.width}" height="${bounds.height}" viewBox="0 0 ${bounds.width} ${bounds.height}">\n<rect width="100%" height="100%" fill="#0b1120"/>\n<defs><marker id="er-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8"/></marker></defs>\n${edgeSvg}\n${cardSvg}\n</svg>`;
    try {
      await api.writeTextFile(outPath, svgDoc);
      onNotify(`ER 图 SVG 已导出 → ${outPath}`);
    } catch (err) {
      onNotify(`导出 SVG 失败: ${String(err)}`, true);
    }
  };

  const handleExportPng = async () => {
    if (visibleSchemas.length === 0) {
      onNotify('画布中暂无可导出的表', true);
      return;
    }
    const bounds = computeBounds();
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(8192, Math.round(bounds.width * scale));
    canvas.height = Math.min(8192, Math.round(bounds.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(scale, scale);
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, bounds.width, bounds.height);

    const ox = -bounds.minX;
    const oy = -bounds.minY;

    // Edges
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.6;
    for (const e of visibleEdges) {
      const g = computeEdgeGeometry(e);
      ctx.beginPath();
      ctx.moveTo(g.x1 + ox, g.y1 + oy);
      ctx.bezierCurveTo(
        g.x1 + ox + 50,
        g.y1 + oy,
        g.x2 + ox - 50,
        g.y2 + oy,
        g.x2 + ox,
        g.y2 + oy,
      );
      ctx.stroke();
    }

    // Cards
    for (const s of visibleSchemas) {
      const pos = positions[s.tableName] ?? { x: 60, y: 60 };
      const x = pos.x + ox;
      const y = pos.y + oy;
      const h = cardHeightForSchema(s);

      ctx.fillStyle = '#111827';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(x, y, CARD_WIDTH, h, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#1e293b';
      ctx.beginPath();
      ctx.roundRect(x, y, CARD_WIDTH, CARD_HEADER_H, [8, 8, 0, 0]);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 12px monospace';
      ctx.fillText(s.tableName.slice(0, 28), x + 10, y + 21);

      const rows = s.columns.slice(0, MAX_VISIBLE_COLS);
      rows.forEach((c, idx) => {
        const ry = y + CARD_HEADER_H + idx * ROW_H + 15;
        ctx.fillStyle = c.isPrimaryKey ? '#38bdf8' : '#e2e8f0';
        ctx.font = '11px monospace';
        ctx.fillText(`${c.isPrimaryKey ? 'PK ' : ''}${c.name}`.slice(0, 20), x + 10, ry);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px monospace';
        const tw = ctx.measureText(c.dataType).width;
        ctx.fillText(c.dataType, x + CARD_WIDTH - tw - 10, ry);
      });
    }

    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${database}_er.png`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify(`已下载 ${database}_er.png`);
    }, 'image/png');
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <DriverBadge driver={conn.driver} />
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-mono font-semibold"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--border-strong)',
              color: 'var(--accent)',
            }}
          >
            <Database size={12} />
            <span>{database}</span>
          </span>

          <div className="relative flex items-center">
            <Search
              size={13}
              className="absolute left-2.5 pointer-events-none"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索表名或字段..."
              className="input-ferro pl-7 w-44 text-xs"
            />
          </div>

          <button
            type="button"
            onClick={() => setOnlyConnected((v) => !v)}
            className={`btn-ferro ${onlyConnected ? 'btn-ferro-accent' : ''}`}
          >
            <span>仅看关联表 ({connectedTableSet.size})</span>
          </button>

          {allTables.length > MAX_INITIAL_TABLES && !includeAllTables && (
            <button
              type="button"
              onClick={() => setIncludeAllTables(true)}
              className="btn-ferro"
              title={`当前默认展示前 ${MAX_INITIAL_TABLES} 张表，点击加载全部 ${allTables.length} 张表`}
            >
              加载全部 ({allTables.length} 张)
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.3, Number((z - 0.1).toFixed(2))))}
            className="btn-ferro px-2"
            title="缩小"
          >
            <ZoomOut size={13} />
          </button>
          <span className="mono-num font-semibold w-12 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))}
            className="btn-ferro px-2"
            title="放大"
          >
            <ZoomIn size={13} />
          </button>
          <button type="button" onClick={handleFitView} className="btn-ferro" title="适配画布居中">
            <Maximize2 size={13} />
            <span>适配</span>
          </button>
          <button type="button" onClick={handleResetLayout} className="btn-ferro" title="重置自动排布">
            <LayoutGrid size={13} />
            <span>自动排布</span>
          </button>
          <button
            type="button"
            onClick={async () => {
              const ok = await copyTextToClipboard(buildMermaidEr());
              if (ok) onNotify('Mermaid ER 图文本已复制到剪贴板');
            }}
            className="btn-ferro"
          >
            <Copy size={13} />
            <span>Mermaid</span>
          </button>
          <button type="button" onClick={() => void handleExportSvg()} className="btn-ferro">
            <Download size={13} />
            <span>SVG</span>
          </button>
          <button type="button" onClick={() => void handleExportPng()} className="btn-ferro">
            <ImageDown size={13} />
            <span>PNG</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSchemas()}
            className="btn-ferro"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Canvas Viewport */}
      <div
        ref={viewportRef}
        className="flex-1 min-h-0 relative overflow-hidden select-none cursor-grab active:cursor-grabbing"
        style={{
          backgroundColor: 'var(--surface-bg)',
          backgroundImage:
            'radial-gradient(circle, var(--border-color) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
        }}
        onMouseDown={(e) => {
          if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.erBg) return;
          draggingRef.current = {
            mode: 'pan',
            startX: e.clientX,
            startY: e.clientY,
            origX: pan.x,
            origY: pan.y,
          };
        }}
        onWheel={(e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.08 : 0.92;
          setZoom((z) => Math.max(0.3, Math.min(1.8, Number((z * factor).toFixed(3)))));
        }}
      >
        {loading && loadedProgress && (
          <div
            className="absolute top-3 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-full border shadow-lg flex items-center gap-2 text-xs"
            style={{ background: 'var(--island-bg)', borderColor: 'var(--border-strong)' }}
          >
            <Loader2 size={13} className="animate-spin" style={{ color: 'var(--accent)' }} />
            <span>
              正在解析表结构与外键关系 ({loadedProgress.done}/{loadedProgress.total})...
            </span>
          </div>
        )}

        <div
          data-er-bg="true"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: '0 0',
            width: 6000,
            height: 6000,
            position: 'relative',
          }}
        >
          {/* SVG Edge Layer */}
          <svg
            data-er-bg="true"
            width={6000}
            height={6000}
            style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
          >
            <defs>
              <marker
                id="er-arrowhead"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent)" />
              </marker>
            </defs>
            {visibleEdges.map((e) => {
              const g = computeEdgeGeometry(e);
              const active =
                hoveredEdgeId === e.id ||
                selectedTable === e.fromTable ||
                selectedTable === e.toTable;
              return (
                <g
                  key={e.id}
                  style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                  onMouseEnter={() => setHoveredEdgeId(e.id)}
                  onMouseLeave={() => setHoveredEdgeId(null)}
                >
                  <path d={g.path} fill="none" stroke="transparent" strokeWidth={12} />
                  <path
                    d={g.path}
                    fill="none"
                    stroke={active ? 'var(--accent)' : 'var(--border-strong)'}
                    strokeWidth={active ? 2.2 : 1.4}
                    markerEnd="url(#er-arrowhead)"
                  />
                  {active && (
                    <g transform={`translate(${g.midX}, ${g.midY})`}>
                      <rect
                        x={-90}
                        y={-10}
                        width={180}
                        height={20}
                        rx={6}
                        fill="var(--island-bg)"
                        stroke="var(--accent)"
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={4}
                        textAnchor="middle"
                        fill="var(--accent)"
                        fontSize={10}
                        fontFamily="monospace"
                      >
                        {e.label.slice(0, 28)}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </svg>

          {/* Table Cards */}
          {visibleSchemas.map((s) => {
            const pos = positions[s.tableName] ?? { x: 60, y: 60 };
            const isSel = selectedTable === s.tableName;
            const fkColSet = new Set((s.foreignKeys ?? []).flatMap((fk) => fk.columns));
            const shownCols = s.columns.slice(0, MAX_VISIBLE_COLS);
            const restCount = Math.max(0, s.columns.length - MAX_VISIBLE_COLS);
            return (
              <div
                key={s.tableName}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  setSelectedTable(s.tableName);
                  draggingRef.current = {
                    mode: 'node',
                    tableName: s.tableName,
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: pos.x,
                    origY: pos.y,
                  };
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onOpenTableDesigner(s.tableName);
                }}
                className="absolute rounded-xl border shadow-lg overflow-hidden cursor-move transition-shadow"
                style={{
                  left: pos.x,
                  top: pos.y,
                  width: CARD_WIDTH,
                  background: 'var(--island-bg)',
                  borderColor: isSel ? 'var(--accent)' : 'var(--border-strong)',
                  boxShadow: isSel ? '0 0 0 2px var(--accent-soft)' : undefined,
                }}
              >
                <div
                  className="px-2.5 flex items-center justify-between gap-2 border-b"
                  style={{
                    height: CARD_HEADER_H,
                    borderColor: 'var(--border-color)',
                    background: isSel ? 'var(--accent-soft)' : 'var(--surface-hover)',
                  }}
                >
                  <span
                    className="font-mono text-xs font-bold truncate"
                    style={{ color: isSel ? 'var(--accent)' : 'var(--text-primary)' }}
                    title={s.tableComment ? `${s.tableName} — ${s.tableComment}` : s.tableName}
                  >
                    {s.tableName}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTableData(s.tableName);
                      }}
                      className="text-[10px] px-1.5 py-0.5 rounded border cursor-pointer hover:opacity-80"
                      style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                      title="浏览表数据"
                    >
                      数据
                    </button>
                  </div>
                </div>

                <div className="py-1">
                  {shownCols.map((c) => {
                    const isFk = fkColSet.has(c.name);
                    return (
                      <div
                        key={c.name}
                        className="px-2.5 flex items-center justify-between gap-2 text-[11px] font-mono"
                        style={{ height: ROW_H }}
                      >
                        <span className="flex items-center gap-1 min-w-0">
                          {c.isPrimaryKey && (
                            <span
                              className="px-1 rounded text-[9px] font-bold shrink-0"
                              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                            >
                              PK
                            </span>
                          )}
                          {isFk && (
                            <span
                              className="px-1 rounded text-[9px] font-bold shrink-0"
                              style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
                            >
                              FK
                            </span>
                          )}
                          <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                            {c.name}
                          </span>
                        </span>
                        <span className="text-[10px] shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {c.dataType}
                        </span>
                      </div>
                    );
                  })}
                  {restCount > 0 && (
                    <div
                      className="px-2.5 text-[10px] font-mono"
                      style={{ height: ROW_H, lineHeight: `${ROW_H}px`, color: 'var(--text-muted)' }}
                    >
                      ... 其余 {restCount} 个字段（双击查看结构）
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
