import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Filter,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import { api, formatSqlLiteralFrontend } from '../api/tauri';
import { FerroSelect } from './FerroSelect';
import { useColumnResize } from '../utils/useColumnResize';
import type {
  CapsuleMetrics,
  CellValue,
  ConnectionConfig,
  QueryResult,
  RowMutation,
  TableSchema,
} from '../types/ferro';

interface DataGridViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database?: string;
  tableName: string;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onOpenDesigner: () => void;
  onOpenImport: () => void;
  onOpenExport: (sql?: string) => void;
  onRequestProdConfirm: (sqlPreview: string, onConfirm: () => Promise<void>) => void;
  onShowSqlPreview: (sqlPreview: string, onConfirm: () => Promise<void>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
  footerExtra?: React.ReactNode;
}

interface EditingCell {
  rowIdx: number;
  colName: string;
  draft: string;
  isNull: boolean;
}

function displayCell(val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export const DataGridView: React.FC<DataGridViewProps> = ({
  tabId,
  conn,
  database,
  tableName,
  onMetricsChange,
  onOpenDesigner,
  onOpenImport,
  onOpenExport,
  onRequestProdConfirm,
  onShowSqlPreview,
  onNotify,
  footerExtra,
}) => {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [whereInput, setWhereInput] = useState('');
  const [appliedWhere, setAppliedWhere] = useState('');

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [schema, setSchema] = useState<TableSchema | null>(null);

  const [dirtyCells, setDirtyCells] = useState<Record<string, CellValue>>({});
  const [insertedRows, setInsertedRows] = useState<Record<string, CellValue>[]>([]);
  const [deletedRowIndices, setDeletedRowIndices] = useState<Set<number>>(new Set());
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const editCancelledRef = useRef(false);
  const tabNavigatingRef = useRef(false);
  const lastInsertedRowRef = useRef<HTMLTableRowElement | null>(null);
  const [insertedScrollTick, setInsertedScrollTick] = useState(0);

  const loadSchema = useCallback(async () => {
    try {
      const schemaRes = await api.getTableSchema(conn.id, database, tableName);
      setSchema(schemaRes);
    } catch {
      // Schema fetch is optional; fetchTablePage still provides column metadata
    }
  }, [conn.id, database, tableName]);

  useEffect(() => {
    void loadSchema();
  }, [loadSchema]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const pageRes = await api.fetchTablePage({
        connectionId: conn.id,
        database,
        tableName,
        page,
        pageSize,
        sortColumn: sortCol,
        sortDir,
        whereClause: appliedWhere || null,
      });
      setResult(pageRes);
      setDirtyCells({});
      setInsertedRows([]);
      setDeletedRowIndices(new Set());
      setSelectedRows(new Set());
      setEditing(null);
    } catch (err) {
      onNotify(`加载表 ${tableName} 失败: ${String(err)}`, true);
    } finally {
      setLoading(false);
    }
  }, [conn.id, database, tableName, page, pageSize, sortCol, sortDir, appliedWhere, onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const colCommentMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of schema?.columns ?? []) {
      if (c.comment && c.comment.trim()) {
        map.set(c.name, c.comment.trim());
      }
    }
    return map;
  }, [schema]);

  const pkColumns = useMemo(() => {
    if (schema) {
      const pks = schema.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
      if (pks.length > 0) return pks;
    }
    if (result) {
      const pks = result.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
      if (pks.length > 0) return pks;
      if (result.columns.length > 0) return [result.columns[0].name];
    }
    return [];
  }, [schema, result]);

  const buildMutationsAndPreview = useCallback((): {
    mutations: RowMutation[];
    previewSql: string;
  } => {
    const cols = result?.columns ?? [];
    const baseRows = result?.rows ?? [];
    const mutations: RowMutation[] = [];
    const previewLines: string[] = [];

    // Group dirty updates by original row index
    const updatesByRow = new Map<number, Record<string, CellValue>>();
    for (const [key, val] of Object.entries(dirtyCells)) {
      const sep = key.indexOf(':');
      const rIdx = Number(key.slice(0, sep));
      const colName = key.slice(sep + 1);
      if (rIdx >= baseRows.length) continue; // inserted row handled below
      if (deletedRowIndices.has(rIdx)) continue;
      const map = updatesByRow.get(rIdx) ?? {};
      map[colName] = val;
      updatesByRow.set(rIdx, map);
    }

    for (const [rIdx, changes] of updatesByRow.entries()) {
      const row = baseRows[rIdx];
      const primaryKeys: Record<string, CellValue> = {};
      for (const pk of pkColumns) {
        const cIdx = cols.findIndex((c) => c.name === pk);
        if (cIdx >= 0) primaryKeys[pk] = row[cIdx];
      }
      mutations.push({ kind: 'update', primaryKeys, changes });
      const setStr = Object.entries(changes)
        .map(([k, v]) => `${k} = ${formatSqlLiteralFrontend(conn.driver, v)}`)
        .join(', ');
      const whereStr = Object.entries(primaryKeys)
        .map(([k, v]) => `${k} = ${formatSqlLiteralFrontend(conn.driver, v)}`)
        .join(' AND ');
      previewLines.push(`UPDATE ${tableName} SET ${setStr} WHERE ${whereStr};`);
    }

    // Deleted rows
    for (const rIdx of deletedRowIndices) {
      const row = baseRows[rIdx];
      if (!row) continue;
      const primaryKeys: Record<string, CellValue> = {};
      for (const pk of pkColumns) {
        const cIdx = cols.findIndex((c) => c.name === pk);
        if (cIdx >= 0) primaryKeys[pk] = row[cIdx];
      }
      mutations.push({ kind: 'delete', primaryKeys });
      const whereStr = Object.entries(primaryKeys)
        .map(([k, v]) => `${k} = ${formatSqlLiteralFrontend(conn.driver, v)}`)
        .join(' AND ');
      previewLines.push(`DELETE FROM ${tableName} WHERE ${whereStr};`);
    }

    // Inserted rows
    for (const insRow of insertedRows) {
      const cleanValues: Record<string, CellValue> = {};
      for (const [k, v] of Object.entries(insRow)) {
        if (v !== undefined) cleanValues[k] = v;
      }
      mutations.push({ kind: 'insert', values: cleanValues });
      const colList = Object.keys(cleanValues).join(', ');
      const valList = Object.values(cleanValues)
        .map((v) => formatSqlLiteralFrontend(conn.driver, v))
        .join(', ');
      previewLines.push(`INSERT INTO ${tableName} (${colList}) VALUES (${valList});`);
    }

    return { mutations, previewSql: previewLines.join('\n') };
  }, [dirtyCells, insertedRows, deletedRowIndices, result, pkColumns, conn.driver, tableName]);

  const pendingCount =
    Object.keys(dirtyCells).length + insertedRows.length + deletedRowIndices.size;

  const executeCommit = useCallback(async () => {
    const { mutations } = buildMutationsAndPreview();
    if (mutations.length === 0) return;
    try {
      const affected = await api.applyTableMutations({
        connectionId: conn.id,
        database,
        tableName,
        mutations,
      });
      onNotify(`已提交变更 · 影响 ${affected} 行`);
      await loadData();
    } catch (err) {
      onNotify(`提交变更失败: ${String(err)}`, true);
    }
  }, [buildMutationsAndPreview, conn.id, database, tableName, onNotify, loadData]);

  const handleRequestCommit = useCallback(() => {
    const { mutations, previewSql } = buildMutationsAndPreview();
    if (mutations.length === 0) return;
    if (conn.env === 'prod') {
      onRequestProdConfirm(previewSql, executeCommit);
    } else {
      onShowSqlPreview(previewSql, executeCommit);
    }
  }, [buildMutationsAndPreview, conn.env, executeCommit, onRequestProdConfirm, onShowSqlPreview]);

  useEffect(() => {
    const total = result?.totalCount ?? result?.rows.length ?? 0;
    onMetricsChange(tabId, {
      rowLabel: `共 ${total} 行`,
      latencyMs: result?.executionMs ?? 0,
      statusText: `${tableName} · 第 ${page} 页`,
      pendingCount,
      onPreviewPending: pendingCount > 0 ? handleRequestCommit : undefined,
    });
  }, [tabId, result, tableName, page, pendingCount, handleRequestCommit, onMetricsChange]);

  const handleSort = (colName: string) => {
    if (sortCol === colName) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(colName);
      setSortDir('asc');
    }
    setPage(1);
  };

  useEffect(() => {
    if (insertedScrollTick === 0) return;
    requestAnimationFrame(() => {
      lastInsertedRowRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }, [insertedScrollTick]);

  const handleAddRow = () => {
    const cols = result?.columns ?? [];
    const blank: Record<string, CellValue> = {};
    for (const col of cols) {
      if (col.isPrimaryKey && col.dataType.toUpperCase().includes('INT')) {
        continue; // allow auto-increment
      }
      blank[col.name] = '';
    }
    const newRowIdx = (result?.rows.length ?? 0) + insertedRows.length;
    const firstEditableCol =
      cols.find((col) => !(col.isPrimaryKey && col.dataType.toUpperCase().includes('INT'))) ??
      cols[0];
    setInsertedRows((prev) => [...prev, blank]);
    if (firstEditableCol) {
      startInlineEdit(newRowIdx, firstEditableCol.name, blank[firstEditableCol.name] ?? '');
    }
    setInsertedScrollTick((n) => n + 1);
  };

  const handleDeleteSelected = () => {
    if (selectedRows.size === 0) return;
    const baseLen = result?.rows.length ?? 0;
    const nextDeleted = new Set(deletedRowIndices);
    const insIndicesToRemove = new Set<number>();

    for (const rIdx of selectedRows) {
      if (rIdx < baseLen) {
        if (nextDeleted.has(rIdx)) nextDeleted.delete(rIdx);
        else nextDeleted.add(rIdx);
      } else {
        insIndicesToRemove.add(rIdx - baseLen);
      }
    }
    setDeletedRowIndices(nextDeleted);
    if (insIndicesToRemove.size > 0) {
      setInsertedRows((prev) => prev.filter((_, idx) => !insIndicesToRemove.has(idx)));
    }
    setSelectedRows(new Set());
  };

  const handleDiscardAll = () => {
    setDirtyCells({});
    setInsertedRows([]);
    setDeletedRowIndices(new Set());
    setEditing(null);
  };

  const commitInlineEdit = (
    rowIdx: number,
    colName: string,
    draft: string,
    asNull: boolean,
  ) => {
    const baseLen = result?.rows.length ?? 0;
    const cols = result?.columns ?? [];
    const colIdx = cols.findIndex((c) => c.name === colName);
    const origVal = rowIdx < baseLen && colIdx >= 0 ? result?.rows[rowIdx]?.[colIdx] : undefined;

    let parsed: CellValue = asNull ? null : draft;
    if (!asNull && typeof origVal === 'number' && draft.trim() !== '' && !Number.isNaN(Number(draft))) {
      parsed = Number(draft);
    }

    if (rowIdx < baseLen) {
      const key = `${rowIdx}:${colName}`;
      setDirtyCells((prev) => {
        const next = { ...prev };
        if (parsed === origVal) {
          delete next[key];
        } else {
          next[key] = parsed;
        }
        return next;
      });
    } else {
      const insIdx = rowIdx - baseLen;
      setInsertedRows((prev) =>
        prev.map((row, idx) => (idx === insIdx ? { ...row, [colName]: parsed } : row)),
      );
    }
    setEditing(null);
  };

  const startInlineEdit = (rowIdx: number, colName: string, currentVal: CellValue) => {
    editCancelledRef.current = false;
    setEditing({
      rowIdx,
      colName,
      draft: currentVal === null || currentVal === undefined ? '' : displayCell(currentVal),
      isNull: currentVal === null,
    });
  };

  const renderCellEditor = (
    rowIdx: number,
    colName: string,
    allowNullBtn: boolean,
    isLastCol = false,
  ) => {
    if (!editing || editing.rowIdx !== rowIdx || editing.colName !== colName) return null;
    return (
      <div
        className="cell-editor-overlay"
        style={{
          minWidth: 'max(calc(100% + 2px), 150px)',
          ...(isLastCol ? { left: 'auto', right: '-1px' } : {}),
        }}
      >
        <input
          autoFocus
          type="text"
          value={editing.draft}
          onChange={(e) =>
            setEditing((ed) => (ed ? { ...ed, draft: e.target.value, isNull: false } : null))
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitInlineEdit(rowIdx, colName, editing.draft, editing.isNull);
            } else if (e.key === 'Escape') {
              editCancelledRef.current = true;
              setEditing(null);
            } else if (e.key === 'Tab') {
              e.preventDefault();
              tabNavigatingRef.current = true;
              commitInlineEdit(rowIdx, colName, editing.draft, editing.isNull);
              const colList = result?.columns ?? [];
              const curIdx = colList.findIndex((c) => c.name === colName);
              const nextIdx = e.shiftKey ? curIdx - 1 : curIdx + 1;
              if (nextIdx >= 0 && nextIdx < colList.length) {
                const nextCol = colList[nextIdx];
                const baseLen = result?.rows.length ?? 0;
                let nextVal: CellValue;
                if (rowIdx < baseLen) {
                  const k = `${rowIdx}:${nextCol.name}`;
                  nextVal = Object.prototype.hasOwnProperty.call(dirtyCells, k)
                    ? dirtyCells[k]
                    : (result?.rows[rowIdx]?.[nextIdx] ?? null);
                } else {
                  nextVal = insertedRows[rowIdx - baseLen]?.[nextCol.name] ?? null;
                }
                startInlineEdit(rowIdx, nextCol.name, nextVal);
              }
              requestAnimationFrame(() => {
                tabNavigatingRef.current = false;
              });
            }
          }}
          onBlur={() => {
            if (editCancelledRef.current || tabNavigatingRef.current) return;
            commitInlineEdit(rowIdx, colName, editing.draft, editing.isNull);
          }}
          className="flex-1 min-w-0 w-0 h-full bg-transparent border-0 outline-none font-mono text-[13px]"
          style={{ color: 'var(--text-primary)' }}
        />
        {allowNullBtn && (
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              commitInlineEdit(rowIdx, colName, '', true);
            }}
            className="px-1.5 py-0.5 rounded text-xs font-mono border cursor-pointer shrink-0"
            style={{ borderColor: 'var(--border-color)', background: 'var(--surface-hover)' }}
            title="设为 NULL"
          >
            NULL
          </button>
        )}
      </div>
    );
  };

  const totalCount = result?.totalCount ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const cols = result?.columns ?? [];
  const baseRows = result?.rows ?? [];

  const dataColKeys = useMemo(() => cols.map((c) => c.name), [cols]);
  const {
    tableRef: dataTableRef,
    colWidths: dataColWidths,
    totalTableWidth: dataTotalWidth,
    justResizedRef: dataJustResizedRef,
    startColResize: startDataColResize,
    resetColWidths: resetDataColWidths,
  } = useColumnResize(
    dataColKeys,
    [42, 48],
    `${conn.id}:${database ?? ''}:${tableName}`,
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setPage(1);
              setAppliedWhere(whereInput);
            }}
            className="flex items-center gap-1.5"
          >
            <div className="relative">
              <input
                type="text"
                value={whereInput}
                onChange={(e) => setWhereInput(e.target.value)}
                placeholder="WHERE 条件过滤 (回车执行)..."
                className="input-ferro w-44 xl:w-56 pl-8 font-mono"
              />
              <Filter
                size={13}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--text-muted)' }}
              />
            </div>
            <button type="submit" className="btn-ferro">
              筛选
            </button>
          </form>

          <button type="button" onClick={handleAddRow} className="btn-ferro">
            <Plus size={13} />
            <span>新增行</span>
          </button>

          <button
            type="button"
            disabled={selectedRows.size === 0}
            onClick={handleDeleteSelected}
            className="btn-ferro disabled:opacity-40 disabled:cursor-not-allowed"
            style={
              selectedRows.size > 0
                ? { color: 'var(--danger)', borderColor: 'var(--danger)' }
                : undefined
            }
            title={selectedRows.size > 0 ? `标记删除选中的 ${selectedRows.size} 行` : '请先勾选要删除的行'}
          >
            <Trash2 size={13} />
            <span>{selectedRows.size > 0 ? `删除 (${selectedRows.size})` : '删除'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void loadSchema();
              void loadData();
            }}
            className="btn-ferro"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={pendingCount === 0}
            onClick={handleDiscardAll}
            className="btn-ferro disabled:opacity-40 disabled:cursor-not-allowed"
            title={pendingCount > 0 ? `撤销全部 ${pendingCount} 处未提交变更` : '暂无待撤销变更'}
          >
            <RotateCcw size={13} />
            <span>撤销</span>
          </button>

          <button
            type="button"
            disabled={pendingCount === 0}
            onClick={handleRequestCommit}
            className={
              pendingCount > 0
                ? 'btn-ferro btn-ferro-accent'
                : 'btn-ferro disabled:opacity-40 disabled:cursor-not-allowed'
            }
            title={pendingCount > 0 ? `预览 SQL 并提交 ${pendingCount} 处变更` : '暂无待提交变更'}
          >
            <Check size={13} />
            <span>提交变更</span>
            {pendingCount > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-full text-[11px] font-mono leading-none"
                style={{ background: 'color-mix(in srgb, currentColor 18%, transparent)' }}
              >
                {pendingCount}
              </span>
            )}
          </button>

          <span className="w-px h-5 mx-0.5" style={{ background: 'var(--border-color)' }} />

          <button type="button" onClick={onOpenDesigner} className="btn-ferro">
            <Wrench size={13} />
            <span>设计表结构</span>
          </button>
          <button type="button" onClick={onOpenImport} className="btn-ferro">
            <Upload size={13} />
            <span>导入</span>
          </button>
          <button type="button" onClick={() => onOpenExport()} className="btn-ferro">
            <Download size={13} />
            <span>导出</span>
          </button>
        </div>
      </div>

      {/* Grid */}
      <div className="flex-1 overflow-auto nice-scroll">
        <table
          ref={dataTableRef}
          className={`ferro-table ${dataColWidths ? 'has-col-widths' : ''}`}
          style={dataTotalWidth ? { width: `${dataTotalWidth}px`, minWidth: '100%' } : undefined}
        >
          {dataColWidths && (
            <colgroup>
              <col style={{ width: 42 }} />
              <col style={{ width: 48 }} />
              {cols.map((col) => (
                <col key={col.name} style={{ width: `${dataColWidths[col.name] ?? 150}px` }} />
              ))}
            </colgroup>
          )}
          <thead>
            <tr>
              <th style={{ width: 42, textAlign: 'center' }}>
                <input
                  type="checkbox"
                  checked={
                    baseRows.length + insertedRows.length > 0 &&
                    selectedRows.size === baseRows.length + insertedRows.length
                  }
                  onChange={(e) => {
                    if (e.target.checked) {
                      const all = new Set<number>();
                      for (let i = 0; i < baseRows.length + insertedRows.length; i++) all.add(i);
                      setSelectedRows(all);
                    } else {
                      setSelectedRows(new Set());
                    }
                  }}
                  className="cursor-pointer"
                />
              </th>
              <th style={{ width: 48, textAlign: 'center' }}>#</th>
              {cols.map((col) => {
                const colComment = colCommentMap.get(col.name);
                return (
                  <th
                    key={col.name}
                    data-col-key={col.name}
                    onClick={() => {
                      if (dataJustResizedRef.current) return;
                      handleSort(col.name);
                    }}
                    title={
                      colComment
                        ? `${col.name} (${col.dataType}) — ${colComment}`
                        : `${col.name} (${col.dataType})`
                    }
                    className="cursor-pointer hover:opacity-85"
                  >
                    <div className="flex items-center gap-1.5 pr-2 overflow-hidden">
                      {col.isPrimaryKey && (
                        <span
                          className="px-1 rounded font-mono text-xs shrink-0"
                          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          PK
                        </span>
                      )}
                      <span className="truncate">{col.name}</span>
                      <span className="opacity-60 font-mono text-xs shrink-0">{col.dataType}</span>
                      {sortCol === col.name &&
                        (sortDir === 'asc' ? (
                          <ArrowUp size={12} className="shrink-0" />
                        ) : (
                          <ArrowDown size={12} className="shrink-0" />
                        ))}
                    </div>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      title="左右拖拽调整列宽（双击恢复自动宽度）"
                      onMouseDown={(e) => startDataColResize(col.name, e)}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        resetDataColWidths();
                      }}
                      className="col-resize-handle"
                    />
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {baseRows.map((row, rIdx) => {
              const isDeleted = deletedRowIndices.has(rIdx);
              return (
                <tr key={`row-${rIdx}`} className={isDeleted ? 'row-deleted' : ''}>
                  <td className="text-center" style={{ background: 'var(--island-bg)' }}>
                    <input
                      type="checkbox"
                      checked={selectedRows.has(rIdx)}
                      onChange={() => {
                        setSelectedRows((prev) => {
                          const next = new Set(prev);
                          if (next.has(rIdx)) next.delete(rIdx);
                          else next.add(rIdx);
                          return next;
                        });
                      }}
                      className="cursor-pointer"
                    />
                  </td>
                  <td
                    className="mono-num text-center"
                    style={{ color: 'var(--text-muted)', background: 'var(--island-bg)' }}
                  >
                    {(page - 1) * pageSize + rIdx + 1}
                  </td>

                  {cols.map((col, cIdx) => {
                    const key = `${rIdx}:${col.name}`;
                    const hasDirty = Object.prototype.hasOwnProperty.call(dirtyCells, key);
                    const cellVal = hasDirty ? dirtyCells[key] : row[cIdx];
                    const isEditing =
                      editing?.rowIdx === rIdx && editing?.colName === col.name;

                    return (
                      <td
                        key={col.name}
                        className={`${typeof cellVal === 'number' ? 'mono-num' : ''} ${
                          hasDirty ? 'cell-dirty' : ''
                        } ${isEditing ? 'cell-editing' : ''}`}
                        style={{
                          color: cellVal === null ? 'var(--text-muted)' : 'var(--text-primary)',
                          fontStyle: cellVal === null ? 'italic' : 'normal',
                        }}
                        title="双击编辑单元格"
                        onDoubleClick={() => startInlineEdit(rIdx, col.name, cellVal)}
                      >
                        <span className={isEditing ? 'invisible' : undefined}>
                          {displayCell(cellVal)}
                        </span>
                        {renderCellEditor(rIdx, col.name, true, cIdx === cols.length - 1)}
                      </td>
                    );
                  })}
                </tr>
              );
            })}

            {insertedRows.map((insRow, insIdx) => {
              const rIdx = baseRows.length + insIdx;
              return (
                <tr
                  key={`ins-${insIdx}`}
                  ref={insIdx === insertedRows.length - 1 ? lastInsertedRowRef : undefined}
                  className="row-inserted"
                >
                  <td className="text-center" style={{ background: 'var(--island-bg)' }}>
                    <input
                      type="checkbox"
                      checked={selectedRows.has(rIdx)}
                      onChange={() => {
                        setSelectedRows((prev) => {
                          const next = new Set(prev);
                          if (next.has(rIdx)) next.delete(rIdx);
                          else next.add(rIdx);
                          return next;
                        });
                      }}
                      className="cursor-pointer"
                    />
                  </td>
                  <td
                    className="mono-num text-center font-bold"
                    style={{ color: 'var(--success)', background: 'var(--island-bg)' }}
                  >
                    +
                  </td>
                  {cols.map((col, cIdx) => {
                    const val = insRow[col.name] ?? null;
                    const isEditing =
                      editing?.rowIdx === rIdx && editing?.colName === col.name;
                    return (
                      <td
                        key={col.name}
                        className={isEditing ? 'cell-editing' : undefined}
                        onDoubleClick={() => startInlineEdit(rIdx, col.name, val)}
                      >
                        <span className={isEditing ? 'invisible' : undefined}>
                          {displayCell(val)}
                        </span>
                        {renderCellEditor(rIdx, col.name, true, cIdx === cols.length - 1)}
                      </td>
                    );
                  })}
                </tr>
              );
            })}

            {!loading && baseRows.length === 0 && insertedRows.length === 0 && (
              <tr>
                <td
                  colSpan={Math.max(3, cols.length + 2)}
                  className="text-center py-10"
                  style={{ color: 'var(--text-muted)' }}
                >
                  当前数据表暂无记录
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Unified Footer Status & Pagination Bar */}
      <div
        className="px-4 py-2 border-t flex flex-wrap items-center justify-between gap-3 text-xs shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="flex items-center gap-1.5 font-semibold">
            <span className="led-dot led-ok" />
            <span className="mono-num">共 {totalCount} 条</span>
          </span>

          <span style={{ color: 'var(--border-strong)' }}>|</span>

          <span className="mono-num font-semibold" style={{ color: 'var(--success)' }}>
            {result?.executionMs ?? 0}ms
          </span>

          <span style={{ color: 'var(--border-strong)' }}>|</span>

          <span style={{ color: 'var(--text-muted)' }}>每页行数:</span>
          <FerroSelect
            value={String(pageSize)}
            options={[50, 100, 200, 500].map((n) => ({
              value: String(n),
              label: String(n),
            }))}
            onChange={(val) => {
              setPage(1);
              setPageSize(Number(val));
            }}
            compact
            mono
            className="w-[74px]"
          />
        </div>

        <div className="flex items-center gap-2">
          {pendingCount > 0 && (
            <button
              type="button"
              onClick={handleRequestCommit}
              className="px-2.5 py-1 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1 mr-1"
              style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
            >
              <span>待提交 {pendingCount} 处</span>
              <ArrowUpRight size={12} />
            </button>
          )}
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="btn-ferro disabled:opacity-40"
          >
            <ChevronLeft size={14} />
            <span>上一页</span>
          </button>
          <span className="mono-num font-semibold px-2">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="btn-ferro disabled:opacity-40"
          >
            <span>下一页</span>
            <ChevronRight size={14} />
          </button>
          {footerExtra && (
            <>
              <span style={{ color: 'var(--border-strong)' }}>|</span>
              {footerExtra}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
