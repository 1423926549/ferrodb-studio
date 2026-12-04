import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Copy,
  CopyPlus,
  History,
  Maximize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Trash2,
  Wrench,
  X,
  Filter,
} from 'lucide-react';
import { api, formatSqlLiteralFrontend } from '../api/tauri';
import { CellDetailModal } from './CellDetailModal';
import { FerroSelect } from './FerroSelect';
import { MutationHistoryModal } from './MutationHistoryModal';
import { WhereFilterInput } from './WhereFilterInput';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  buildMutationBundle,
  clearTableCommitHistory,
  deleteTableCommitRecord,
  listTableCommitHistory,
  markCommitRolledBack,
  pushTableCommitHistory,
  type BuildMutationBundleResult,
  type TableCommitRecord,
} from '../utils/mutationHistory';
import {
  formatRowsAsInsertSql,
  formatRowsAsJson,
  formatRowsAsMarkdown,
  formatRowsAsTsv,
} from '../utils/sqlFormatter';
import { useColumnResize } from '../utils/useColumnResize';
import { useVirtualRows } from '../utils/useVirtualRows';
import { loadDataGridState, saveDataGridState } from '../utils/workspaceState';
import type { WhereColumnMeta } from '../utils/whereCompletion';
import {
  clearWhereHistory,
  getWhereHistory,
  pushWhereHistory,
  removeWhereHistoryItem,
} from '../utils/whereHistory';
import type {
  CapsuleMetrics,
  CellValue,
  ConnectionConfig,
  QueryResult,
  TableSchema,
} from '../types/ferro';

interface DataGridViewProps {
  tabId: string;
  isActive?: boolean;
  conn: ConnectionConfig;
  database?: string;
  tableName: string;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onOpenDesigner: () => void;
  onRequestProdConfirm: (sqlPreview: string, onConfirm: () => Promise<void>) => void;
  onShowSqlPreview: (sqlPreview: string, onConfirm: () => Promise<void>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
  footerExtra?: React.ReactNode;
}

interface EditingCell {
  rowKey: string;
  colName: string;
  draft: string;
  isNull: boolean;
}

interface CellDetailState {
  rowKey: string;
  colName: string;
  dataType?: string;
  comment?: string | null;
  value: CellValue;
}

interface InsertedRowEntry {
  id: number;
  values: Record<string, CellValue>;
  /** Key of anchor row after which this row should appear; null = bottom of table */
  afterRowKey: string | null;
}

interface UndoSnapshot {
  dirtyCells: Record<string, CellValue>;
  insertedRows: InsertedRowEntry[];
  deletedRowIndices: number[];
}

type DisplayRow =
  | {
      rowKey: string;
      kind: 'base';
      baseIdx: number;
      baseRow: CellValue[];
    }
  | {
      rowKey: string;
      kind: 'inserted';
      entry: InsertedRowEntry;
    };

function displayCell(val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export const DataGridView: React.FC<DataGridViewProps> = ({
  tabId,
  isActive = false,
  conn,
  database,
  tableName,
  onMetricsChange,
  onOpenDesigner,
  onRequestProdConfirm,
  onShowSqlPreview,
  onNotify,
  footerExtra,
}) => {
  const tableKey = `${conn.id}:${database ?? ''}:${tableName}`;

  const [page, setPage] = useState(() => {
    const s = loadDataGridState(tableKey);
    return typeof s?.page === 'number' && s.page >= 1 ? s.page : 1;
  });
  const [pageSize, setPageSize] = useState(() => {
    const s = loadDataGridState(tableKey);
    return typeof s?.pageSize === 'number' && [50, 100, 200, 500].includes(s.pageSize)
      ? s.pageSize
      : 100;
  });
  const [pageJumpInput, setPageJumpInput] = useState(() => String(page));
  const [sortCol, setSortCol] = useState<string | null>(() => loadDataGridState(tableKey)?.sortCol ?? null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(() =>
    loadDataGridState(tableKey)?.sortDir === 'desc' ? 'desc' : 'asc',
  );
  const [whereInput, setWhereInput] = useState(() => loadDataGridState(tableKey)?.whereClause ?? '');
  const [appliedWhere, setAppliedWhere] = useState(
    () => loadDataGridState(tableKey)?.whereClause ?? '',
  );
  const [whereHistory, setWhereHistory] = useState<string[]>(() => getWhereHistory(tableKey));

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [schema, setSchema] = useState<TableSchema | null>(null);

  const [dirtyCells, setDirtyCells] = useState<Record<string, CellValue>>({});
  const [insertedRows, setInsertedRows] = useState<InsertedRowEntry[]>([]);
  const [deletedRowIndices, setDeletedRowIndices] = useState<Set<number>>(new Set());
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<EditingCell | null>(null);

  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => {
    const saved = loadDataGridState(tableKey)?.hiddenCols;
    return new Set(Array.isArray(saved) ? saved : []);
  });
  const [colPickerOpen, setColPickerOpen] = useState(false);
  const [colPickerCoords, setColPickerCoords] = useState<{ top: number; left: number } | null>(
    null,
  );
  const [colSearch, setColSearch] = useState('');
  const [highlightedCol, setHighlightedCol] = useState<string | null>(null);

  const [cellDetail, setCellDetail] = useState<CellDetailState | null>(null);
  const [commitHistory, setCommitHistory] = useState<TableCommitRecord[]>(() =>
    listTableCommitHistory(tableKey),
  );
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [rowCtxMenu, setRowCtxMenu] = useState<{
    x: number;
    y: number;
    rowKey: string;
    displayIdx: number;
    colName: string;
    dataType?: string;
    comment?: string | null;
    cell: CellValue;
  } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const colPickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const colPickerMenuRef = useRef<HTMLDivElement | null>(null);
  const rowCtxMenuRef = useRef<HTMLDivElement | null>(null);

  const editCancelledRef = useRef(false);
  const tabNavigatingRef = useRef(false);
  const lastInsertedRowRef = useRef<HTMLTableRowElement | null>(null);
  const lastAddedInsIdRef = useRef<number | null>(null);
  const lastSelectedRowPosRef = useRef<number | null>(null);
  const insSeqRef = useRef(1);
  const [insertedScrollTick, setInsertedScrollTick] = useState(0);
  const activeQueryIdRef = useRef<string | null>(null);
  const loadTokenRef = useRef(0);
  const undoStackRef = useRef<UndoSnapshot[]>([]);
  const prevTableKeyRef = useRef(tableKey);

  useEffect(() => {
    setWhereHistory(getWhereHistory(tableKey));
    if (prevTableKeyRef.current !== tableKey) {
      prevTableKeyRef.current = tableKey;
      const saved = loadDataGridState(tableKey);
      setPage(typeof saved?.page === 'number' && saved.page >= 1 ? saved.page : 1);
      setPageSize(
        typeof saved?.pageSize === 'number' && [50, 100, 200, 500].includes(saved.pageSize)
          ? saved.pageSize
          : 100,
      );
      setSortCol(saved?.sortCol ?? null);
      setSortDir(saved?.sortDir === 'desc' ? 'desc' : 'asc');
      const w = saved?.whereClause ?? '';
      setWhereInput(w);
      setAppliedWhere(w);
      setHiddenCols(new Set(Array.isArray(saved?.hiddenCols) ? saved.hiddenCols : []));
    }
    setColPickerOpen(false);
    setColSearch('');
    setHighlightedCol(null);
    setCellDetail(null);
    setCommitHistory(listTableCommitHistory(tableKey));
    setHistoryModalOpen(false);
    setRowCtxMenu(null);
    lastSelectedRowPosRef.current = null;
  }, [tableKey]);

  useEffect(() => {
    saveDataGridState(tableKey, {
      page,
      pageSize,
      whereClause: appliedWhere,
      sortCol,
      sortDir,
      hiddenCols: Array.from(hiddenCols),
    });
  }, [tableKey, page, pageSize, appliedWhere, sortCol, sortDir, hiddenCols]);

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
    const token = ++loadTokenRef.current;
    const queryId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `page-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activeQueryIdRef.current = queryId;
    setLoading(true);

    try {
      const pageRes = await api.fetchTablePage({
        connectionId: conn.id,
        database,
        tableName,
        page,
        pageSize,
        sortColumn: sortCol,
        sortDir: sortCol ? sortDir : null,
        whereClause: appliedWhere || null,
        queryId,
      });
      if (loadTokenRef.current !== token) return;
      setResult(pageRes);
      setDirtyCells({});
      setInsertedRows([]);
      setDeletedRowIndices(new Set());
      setSelectedRows(new Set());
      undoStackRef.current = [];
      lastSelectedRowPosRef.current = null;
      lastAddedInsIdRef.current = null;
      setEditing(null);
    } catch (err) {
      if (loadTokenRef.current !== token) return;
      onNotify(`加载表 ${tableName} 失败: ${String(err)}`, true);
    } finally {
      if (activeQueryIdRef.current === queryId) {
        activeQueryIdRef.current = null;
      }
      if (loadTokenRef.current === token) {
        setLoading(false);
      }
    }
  }, [conn.id, database, tableName, page, pageSize, sortCol, sortDir, appliedWhere, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    setPageJumpInput(String(page));
  }, [page]);

  useEffect(() => {
    const onRefreshActive = (e: Event) => {
      const detail = (e as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId === tabId) {
        void loadSchema();
        void loadData();
      }
    };
    window.addEventListener('ferro:refresh-active-tab', onRefreshActive);
    return () => window.removeEventListener('ferro:refresh-active-tab', onRefreshActive);
  }, [tabId, loadSchema, loadData]);

  const handleCancelLoad = useCallback(async () => {
    const qid = activeQueryIdRef.current;
    if (!qid) return;
    try {
      const res = await api.cancelQuery(qid);
      if (res.found) {
        onNotify(res.message);
      }
    } catch (err) {
      onNotify(`取消查询失败: ${String(err)}`, true);
    }
  }, [onNotify]);

  const colCommentMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of schema?.columns ?? []) {
      if (c.comment && c.comment.trim()) {
        map.set(c.name, c.comment.trim());
      }
    }
    return map;
  }, [schema]);

  const filterColumns = useMemo<WhereColumnMeta[]>(() => {
    if (schema?.columns && schema.columns.length > 0) {
      return schema.columns.map((c) => ({
        name: c.name,
        dataType: c.dataType,
        isPrimaryKey: c.isPrimaryKey,
        comment: c.comment,
      }));
    }
    return (result?.columns ?? []).map((c) => ({
      name: c.name,
      dataType: c.dataType,
      isPrimaryKey: c.isPrimaryKey,
    }));
  }, [schema, result]);

  const applyFilter = useCallback(
    (overrideWhere?: string) => {
      const next = overrideWhere !== undefined ? overrideWhere : whereInput;
      const trimmed = next.trim();
      if (trimmed) {
        setWhereHistory(pushWhereHistory(tableKey, trimmed));
      }
      setPage(1);
      setAppliedWhere(next);
    },
    [whereInput, tableKey],
  );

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

  const totalCount = result?.totalCount ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const cols = useMemo(() => result?.columns ?? [], [result]);
  const baseRows = useMemo(() => result?.rows ?? [], [result]);

  const displayRows = useMemo<DisplayRow[]>(() => {
    const validKeys = new Set<string>();
    for (let i = 0; i < baseRows.length; i += 1) {
      validKeys.add(`base:${i}`);
    }
    for (const entry of insertedRows) {
      validKeys.add(`ins:${entry.id}`);
    }

    const anchored = new Map<string, InsertedRowEntry[]>();
    const bottomRows: InsertedRowEntry[] = [];
    for (const entry of insertedRows) {
      if (entry.afterRowKey === null || !validKeys.has(entry.afterRowKey)) {
        bottomRows.push(entry);
      } else {
        const list = anchored.get(entry.afterRowKey);
        if (list) list.push(entry);
        else anchored.set(entry.afterRowKey, [entry]);
      }
    }

    const list: DisplayRow[] = [];
    const visited = new Set<string>();
    const appendChildren = (anchorKey: string) => {
      const children = anchored.get(anchorKey);
      if (!children) return;
      for (const child of children) {
        const childKey = `ins:${child.id}`;
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        list.push({ rowKey: childKey, kind: 'inserted', entry: child });
        appendChildren(childKey);
      }
    };

    for (let i = 0; i < baseRows.length; i += 1) {
      const key = `base:${i}`;
      list.push({ rowKey: key, kind: 'base', baseIdx: i, baseRow: baseRows[i] });
      appendChildren(key);
    }
    for (const entry of bottomRows) {
      const key = `ins:${entry.id}`;
      if (visited.has(key)) continue;
      visited.add(key);
      list.push({ rowKey: key, kind: 'inserted', entry });
      appendChildren(key);
    }
    return list;
  }, [baseRows, insertedRows]);

  const autoIncrementCols = useMemo(
    () => (schema?.columns ?? []).filter((c) => c.autoIncrement).map((c) => c.name),
    [schema],
  );

  const buildMutationsAndPreview = useCallback((): BuildMutationBundleResult => {
    return buildMutationBundle({
      driver: conn.driver,
      tableName,
      cols,
      baseRows,
      dirtyCells,
      deletedRowIndices,
      insertedEntries: displayRows
        .filter((d): d is Extract<DisplayRow, { kind: 'inserted' }> => d.kind === 'inserted')
        .map((d) => ({ values: d.entry.values })),
      pkColumns,
      autoIncrementCols,
    });
  }, [
    conn.driver,
    tableName,
    cols,
    baseRows,
    dirtyCells,
    deletedRowIndices,
    displayRows,
    pkColumns,
    autoIncrementCols,
  ]);

  const pendingCount =
    Object.keys(dirtyCells).length + insertedRows.length + deletedRowIndices.size;

  const executeCommit = useCallback(async () => {
    const bundle = buildMutationsAndPreview();
    if (bundle.mutations.length === 0) return;
    try {
      const affected = await api.applyTableMutations({
        connectionId: conn.id,
        database,
        tableName,
        mutations: bundle.mutations,
      });
      const record: TableCommitRecord = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        tableKey,
        connectionId: conn.id,
        database,
        tableName,
        driver: conn.driver,
        committedAt: new Date().toISOString(),
        affectedRows: affected,
        summary: bundle.summary,
        items: bundle.items,
        forwardSql: bundle.previewSql,
        rollbackMutations: bundle.rollbackMutations,
        rollbackSql: bundle.rollbackSql,
        hasApproximateRollback: bundle.hasApproximateRollback,
        hasMssqlIdentityRestore: bundle.hasMssqlIdentityRestore,
        unrollbackableCount: bundle.unrollbackableCount,
        rolledBackAt: null,
      };
      setCommitHistory(pushTableCommitHistory(record));
      onNotify(`已提交变更 · 影响 ${affected} 行（已记录快照，可在「变更历史」回滚）`);
      await loadData();
    } catch (err) {
      onNotify(`提交变更失败: ${String(err)}`, true);
    }
  }, [
    buildMutationsAndPreview,
    conn.id,
    conn.driver,
    database,
    tableName,
    tableKey,
    onNotify,
    loadData,
  ]);

  const handleRequestRollback = useCallback(
    (record: TableCommitRecord) => {
      if (record.rollbackMutations.length === 0) {
        onNotify('该次提交没有可自动执行的回滚语句', true);
        return;
      }
      setHistoryModalOpen(false);
      const runRollback = async () => {
        try {
          const affected = await api.applyTableMutations({
            connectionId: conn.id,
            database,
            tableName,
            mutations: record.rollbackMutations,
          });
          setCommitHistory(markCommitRolledBack(tableKey, record.id));
          onNotify(`已回滚该次提交 · 影响 ${affected} 行`);
          await loadData();
        } catch (err) {
          onNotify(`回滚失败: ${String(err)}`, true);
        }
      };
      if (conn.env === 'prod') {
        onRequestProdConfirm(record.rollbackSql, runRollback);
      } else {
        onShowSqlPreview(record.rollbackSql, runRollback);
      }
    },
    [
      conn.id,
      conn.env,
      database,
      tableName,
      tableKey,
      onNotify,
      loadData,
      onRequestProdConfirm,
      onShowSqlPreview,
    ],
  );

  const handleRequestCommit = useCallback(() => {
    const { mutations, previewSql } = buildMutationsAndPreview();
    if (mutations.length === 0) return;
    if (conn.env === 'prod') {
      onRequestProdConfirm(previewSql, executeCommit);
    } else {
      onShowSqlPreview(previewSql, executeCommit);
    }
  }, [buildMutationsAndPreview, conn.env, executeCommit, onRequestProdConfirm, onShowSqlPreview]);

  const handleRequestCommitRef = useRef(handleRequestCommit);
  handleRequestCommitRef.current = handleRequestCommit;
  const triggerPreviewPending = useCallback(() => {
    handleRequestCommitRef.current();
  }, []);

  useEffect(() => {
    const total = result?.totalCount ?? result?.rows.length ?? 0;
    onMetricsChange(tabId, {
      rowLabel: `共 ${total} 行`,
      latencyMs: result?.executionMs ?? 0,
      statusText: `${tableName} · 第 ${page} 页`,
      pendingCount,
      onPreviewPending: pendingCount > 0 ? triggerPreviewPending : undefined,
    });
  }, [tabId, result, tableName, page, pendingCount, triggerPreviewPending, onMetricsChange]);

  const handleSort = (colName: string) => {
    if (sortCol !== colName) {
      setSortCol(colName);
      setSortDir('asc');
    } else if (sortDir === 'asc') {
      setSortDir('desc');
    } else {
      setSortCol(null);
      setSortDir('asc');
    }
    setPage(1);
  };

  const pushUndoSnapshot = useCallback(() => {
    const snap: UndoSnapshot = {
      dirtyCells: { ...dirtyCells },
      insertedRows: insertedRows.map((r) => ({
        ...r,
        values: { ...r.values },
      })),
      deletedRowIndices: Array.from(deletedRowIndices),
    };
    undoStackRef.current = [...undoStackRef.current.slice(-29), snap];
  }, [dirtyCells, insertedRows, deletedRowIndices]);

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = stack[stack.length - 1];
    undoStackRef.current = stack.slice(0, -1);
    setDirtyCells(prev.dirtyCells);
    setInsertedRows(prev.insertedRows);
    setDeletedRowIndices(new Set(prev.deletedRowIndices));
    setEditing(null);
    setRowCtxMenu(null);
    onNotify('已撤销上一步未提交修改');
  }, [onNotify]);

  const {
    startIndex: virtStart,
    endIndex: virtEnd,
    topPad: virtTopPad,
    bottomPad: virtBottomPad,
    scrollToIndex: scrollGridToIndex,
  } = useVirtualRows({
    scrollRef: gridScrollRef,
    itemCount: displayRows.length,
    rowHeight: 33,
    overscan: 12,
    enabledThreshold: 60,
  });

  useEffect(() => {
    if (insertedScrollTick === 0) return;
    const targetId = lastAddedInsIdRef.current;
    if (targetId !== null) {
      const idx = displayRows.findIndex((r) => r.rowKey === `ins:${targetId}`);
      if (idx >= 0) {
        scrollGridToIndex(idx, 'auto');
      }
    }
    requestAnimationFrame(() => {
      lastInsertedRowRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }, [insertedScrollTick, displayRows, scrollGridToIndex]);

  const getCellValueForRow = useCallback(
    (rowKey: string, colName: string): CellValue => {
      if (rowKey.startsWith('base:')) {
        const rIdx = Number(rowKey.slice(5));
        const dirtyKey = `${rIdx}:${colName}`;
        if (Object.prototype.hasOwnProperty.call(dirtyCells, dirtyKey)) {
          return dirtyCells[dirtyKey];
        }
        const colIdx = cols.findIndex((c) => c.name === colName);
        return colIdx >= 0 ? (baseRows[rIdx]?.[colIdx] ?? null) : null;
      }
      if (rowKey.startsWith('ins:')) {
        const insId = Number(rowKey.slice(4));
        const insEntry = insertedRows.find((r) => r.id === insId);
        return insEntry?.values[colName] ?? null;
      }
      return null;
    },
    [dirtyCells, cols, baseRows, insertedRows],
  );

  const commitInlineEdit = (
    rowKey: string,
    colName: string,
    draft: string,
    asNull: boolean,
  ) => {
    const isBase = rowKey.startsWith('base:');
    const rIdx = isBase ? Number(rowKey.slice(5)) : -1;
    const colIdx = cols.findIndex((c) => c.name === colName);
    const origVal = isBase && colIdx >= 0 ? baseRows[rIdx]?.[colIdx] : undefined;
    const refVal = isBase ? origVal : getCellValueForRow(rowKey, colName);

    let parsed: CellValue = asNull ? null : draft;
    if (!asNull && typeof refVal === 'number' && draft.trim() !== '' && !Number.isNaN(Number(draft))) {
      parsed = Number(draft);
    }

    const curVal = getCellValueForRow(rowKey, colName);
    if (curVal !== parsed) {
      pushUndoSnapshot();
    }

    if (isBase && !Number.isNaN(rIdx)) {
      const key = `${rIdx}:${colName}`;
      setDirtyCells((prev) => {
        const next = { ...prev };
        if (parsed === origVal) {
          delete next[key];
        } else {
          next[key] = parsed;
        }
        return next;
      });
    } else if (rowKey.startsWith('ins:')) {
      const insId = Number(rowKey.slice(4));
      setInsertedRows((prev) =>
        prev.map((row) =>
          row.id === insId ? { ...row, values: { ...row.values, [colName]: parsed } } : row,
        ),
      );
    }
    setEditing(null);
  };

  const startInlineEdit = (rowKey: string, colName: string, currentVal: CellValue) => {
    editCancelledRef.current = false;
    setEditing({
      rowKey,
      colName,
      draft: currentVal === null || currentVal === undefined ? '' : displayCell(currentVal),
      isNull: currentVal === null,
    });
  };

  const openDetailModal = (
    rowKey: string,
    colName: string,
    dataType: string | undefined,
    value: CellValue,
  ) => {
    setCellDetail({
      rowKey,
      colName,
      dataType,
      comment: colCommentMap.get(colName) ?? null,
      value,
    });
  };

  const handleAddRow = () => {
    pushUndoSnapshot();
    const autoIncSet = new Set(autoIncrementCols);
    const isAutoCol = (col: (typeof cols)[number]) =>
      autoIncSet.has(col.name) || (col.isPrimaryKey && col.dataType.toUpperCase().includes('INT'));

    const blank: Record<string, CellValue> = {};
    for (const col of cols) {
      if (isAutoCol(col)) {
        continue; // allow auto-increment
      }
      blank[col.name] = null;
    }
    const newId = insSeqRef.current++;
    const newRowKey = `ins:${newId}`;
    const firstEditableCol = cols.find((col) => !isAutoCol(col)) ?? cols[0];
    lastAddedInsIdRef.current = newId;
    setInsertedRows((prev) => [...prev, { id: newId, values: blank, afterRowKey: null }]);
    if (firstEditableCol) {
      startInlineEdit(newRowKey, firstEditableCol.name, blank[firstEditableCol.name] ?? null);
    }
    setInsertedScrollTick((n) => n + 1);
  };

  const handleDuplicateSelected = useCallback(
    (overrideKeys?: Set<string>) => {
      const targetKeys = overrideKeys ?? selectedRows;
      if (targetKeys.size === 0) return;

      const runs: { anchorKey: string; clones: InsertedRowEntry[] }[] = [];
      let currentRun: { anchorKey: string; clones: InsertedRowEntry[] } | null = null;

      for (const item of displayRows) {
        if (!targetKeys.has(item.rowKey)) {
          if (currentRun) {
            runs.push(currentRun);
            currentRun = null;
          }
          continue;
        }
        const values: Record<string, CellValue> = {};
        for (let i = 0; i < cols.length; i += 1) {
          const col = cols[i];
          if (item.kind === 'base') {
            const dirtyKey = `${item.baseIdx}:${col.name}`;
            values[col.name] = Object.prototype.hasOwnProperty.call(dirtyCells, dirtyKey)
              ? dirtyCells[dirtyKey]
              : (item.baseRow[i] ?? null);
          } else if (Object.prototype.hasOwnProperty.call(item.entry.values, col.name)) {
            values[col.name] = item.entry.values[col.name];
          }
        }
        if (!currentRun) {
          currentRun = { anchorKey: item.rowKey, clones: [] };
        }
        currentRun.anchorKey = item.rowKey;
        const newId = insSeqRef.current++;
        currentRun.clones.push({
          id: newId,
          values,
          afterRowKey: '',
        });
      }
      if (currentRun) {
        runs.push(currentRun);
      }
      if (runs.length === 0) return;

      pushUndoSnapshot();
      const newEntries: InsertedRowEntry[] = [];
      for (const run of runs) {
        for (const clone of run.clones) {
          newEntries.push({ ...clone, afterRowKey: run.anchorKey });
        }
      }

      lastAddedInsIdRef.current = newEntries[newEntries.length - 1].id;
      setInsertedRows((prev) => [...prev, ...newEntries]);
      setSelectedRows(new Set(newEntries.map((e) => `ins:${e.id}`)));
      lastSelectedRowPosRef.current = null;
      setInsertedScrollTick((n) => n + 1);
      onNotify(`已复制 ${newEntries.length} 行（绿色高亮行，可编辑后提交）`);
    },
    [selectedRows, displayRows, cols, dirtyCells, pushUndoSnapshot, onNotify],
  );

  const handleDeleteSelected = () => {
    if (selectedRows.size === 0) return;
    pushUndoSnapshot();
    const nextDeleted = new Set(deletedRowIndices);
    const insIdsToRemove = new Set<number>();

    for (const rowKey of selectedRows) {
      if (rowKey.startsWith('base:')) {
        const rIdx = Number(rowKey.slice(5));
        if (!Number.isNaN(rIdx)) {
          if (nextDeleted.has(rIdx)) nextDeleted.delete(rIdx);
          else nextDeleted.add(rIdx);
        }
      } else if (rowKey.startsWith('ins:')) {
        const insId = Number(rowKey.slice(4));
        if (!Number.isNaN(insId)) insIdsToRemove.add(insId);
      }
    }
    setDeletedRowIndices(nextDeleted);
    if (insIdsToRemove.size > 0) {
      setInsertedRows((prev) => {
        const anchorLookup = new Map<string, string | null>();
        for (const row of prev) {
          anchorLookup.set(`ins:${row.id}`, row.afterRowKey);
        }
        const resolveAliveAnchor = (anchor: string | null): string | null => {
          let cur = anchor;
          const seen = new Set<string>();
          while (cur && cur.startsWith('ins:')) {
            const id = Number(cur.slice(4));
            if (!insIdsToRemove.has(id) || seen.has(cur)) break;
            seen.add(cur);
            cur = anchorLookup.get(cur) ?? null;
          }
          return cur;
        };
        return prev
          .filter((row) => !insIdsToRemove.has(row.id))
          .map((row) =>
            row.afterRowKey && row.afterRowKey.startsWith('ins:')
              ? { ...row, afterRowKey: resolveAliveAnchor(row.afterRowKey) }
              : row,
          );
      });
    }
    setSelectedRows(new Set());
    lastSelectedRowPosRef.current = null;
  };

  const handleDiscardAll = () => {
    if (pendingCount > 0) {
      pushUndoSnapshot();
    }
    setDirtyCells({});
    setInsertedRows([]);
    setDeletedRowIndices(new Set());
    setSelectedRows(new Set());
    lastSelectedRowPosRef.current = null;
    lastAddedInsIdRef.current = null;
    setEditing(null);
  };

  const shortcutActionsRef = useRef<{
    copyTsv: () => Promise<void>;
    duplicateSelected: () => void;
    deleteSelected: () => void;
    undo: () => void;
    commit: () => void;
    clearSelection: () => void;
  }>({
    copyTsv: async () => {},
    duplicateSelected: () => {},
    deleteSelected: () => {},
    undo: () => {},
    commit: () => {},
    clearSelection: () => {},
  });

  const visibleCols = useMemo(() => {
    const mapped = cols.map((col, origIdx) => ({ col, origIdx }));
    if (hiddenCols.size === 0) return mapped;
    const filtered = mapped.filter(({ col }) => !hiddenCols.has(col.name));
    return filtered.length > 0 ? filtered : mapped;
  }, [cols, hiddenCols]);

  const dataColKeys = useMemo(() => visibleCols.map(({ col }) => col.name), [visibleCols]);
  const {
    tableRef: dataTableRef,
    colWidths: dataColWidths,
    totalTableWidth: dataTotalWidth,
    justResizedRef: dataJustResizedRef,
    startColResize: startDataColResize,
    resetColWidths: resetDataColWidths,
  } = useColumnResize(
    dataColKeys,
    [48],
    `${conn.id}:${database ?? ''}:${tableName}`,
  );

  // Column picker positioning & outside-click close
  useLayoutEffect(() => {
    if (!colPickerOpen || !colPickerBtnRef.current) return;
    const rect = colPickerBtnRef.current.getBoundingClientRect();
    const width = 310;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    setColPickerCoords({ top: rect.bottom + 6, left });
  }, [colPickerOpen]);

  useEffect(() => {
    if (!colPickerOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        colPickerBtnRef.current?.contains(target) ||
        colPickerMenuRef.current?.contains(target)
      ) {
        return;
      }
      setColPickerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setColPickerOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [colPickerOpen]);

  useEffect(() => {
    if (!rowCtxMenu) return;
    const close = () => setRowCtxMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (
        rowCtxMenuRef.current &&
        e.target instanceof Node &&
        rowCtxMenuRef.current.contains(e.target)
      ) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
    };
  }, [rowCtxMenu]);

  const handleRowClick = (
    displayIdx: number,
    rowKey: string,
    e: React.MouseEvent<HTMLTableRowElement>,
  ) => {
    const isToggle = e.ctrlKey || e.metaKey;
    const isRange = e.shiftKey;

    if (isRange && lastSelectedRowPosRef.current !== null) {
      const start = Math.min(lastSelectedRowPosRef.current, displayIdx);
      const end = Math.max(lastSelectedRowPosRef.current, displayIdx);
      const rangeSet = new Set<string>(isToggle ? selectedRows : []);
      for (let i = start; i <= end; i += 1) {
        const item = displayRows[i];
        if (item) rangeSet.add(item.rowKey);
      }
      setSelectedRows(rangeSet);
      return;
    }

    if (isToggle) {
      setSelectedRows((prev) => {
        const next = new Set(prev);
        if (next.has(rowKey)) next.delete(rowKey);
        else next.add(rowKey);
        return next;
      });
      lastSelectedRowPosRef.current = displayIdx;
      return;
    }

    setSelectedRows(new Set([rowKey]));
    lastSelectedRowPosRef.current = displayIdx;
  };

  const handleRowContextMenu = (
    displayIdx: number,
    rowKey: string,
    colName: string,
    dataType: string | undefined,
    cell: CellValue,
    e: React.MouseEvent,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (!selectedRows.has(rowKey)) {
      setSelectedRows(new Set([rowKey]));
      lastSelectedRowPosRef.current = displayIdx;
    }
    const menuW = 212;
    const menuH = 330;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
    setRowCtxMenu({
      x,
      y,
      rowKey,
      displayIdx,
      colName,
      dataType,
      comment: colCommentMap.get(colName) ?? null,
      cell,
    });
  };

  const copySingleCell = async (cell: CellValue) => {
    const txt =
      cell === null || cell === undefined
        ? 'NULL'
        : typeof cell === 'object'
          ? JSON.stringify(cell, null, 2)
          : String(cell);
    const ok = await copyTextToClipboard(txt);
    onNotify(ok ? '已复制单元格内容' : '复制失败，请检查剪贴板权限', !ok);
  };

  const copySelectedRows = async (kind: 'tsv' | 'json' | 'md' | 'insert') => {
    const targetItems =
      selectedRows.size > 0
        ? displayRows.filter((item) => selectedRows.has(item.rowKey))
        : displayRows;

    if (targetItems.length === 0 || visibleCols.length === 0) {
      onNotify('当前没有可复制的数据行', true);
      return;
    }

    const exportCols = visibleCols.map((v) => v.col);
    const pickedRows: CellValue[][] = targetItems.map((item) => {
      if (item.kind === 'base') {
        return visibleCols.map(({ col, origIdx }) => {
          const dirtyKey = `${item.baseIdx}:${col.name}`;
          return Object.prototype.hasOwnProperty.call(dirtyCells, dirtyKey)
            ? dirtyCells[dirtyKey]
            : item.baseRow[origIdx];
        });
      }
      return visibleCols.map(({ col }) => item.entry.values[col.name] ?? null);
    });

    let text = '';
    if (kind === 'tsv') text = formatRowsAsTsv(exportCols, pickedRows);
    else if (kind === 'json') text = formatRowsAsJson(exportCols, pickedRows);
    else if (kind === 'md') text = formatRowsAsMarkdown(exportCols, pickedRows);
    else text = formatRowsAsInsertSql(conn.driver, tableName, exportCols, pickedRows);

    const ok = await copyTextToClipboard(text);
    if (ok) {
      const labelMap = {
        tsv: 'TSV 表格',
        json: 'JSON',
        md: 'Markdown 表格',
        insert: 'INSERT SQL',
      };
      onNotify(`已复制 ${pickedRows.length} 行数据（${labelMap[kind]}）`);
    } else {
      onNotify('复制失败，请检查剪贴板权限', true);
    }
  };

  shortcutActionsRef.current = {
    copyTsv: () => copySelectedRows('tsv'),
    duplicateSelected: () => handleDuplicateSelected(),
    deleteSelected: handleDeleteSelected,
    undo: handleUndo,
    commit: triggerPreviewPending,
    clearSelection: () => {
      setSelectedRows(new Set());
      lastSelectedRowPosRef.current = null;
    },
  };

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        editing !== null ||
        cellDetail !== null ||
        historyModalOpen ||
        rowCtxMenu !== null ||
        colPickerOpen
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('.cm-editor'))
      ) {
        return;
      }
      if (document.querySelector('.fixed.inset-0')) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && !e.shiftKey && !e.altKey && key === 'c') {
        const textSel = window.getSelection()?.toString();
        if (textSel && textSel.length > 0) return;
        if (selectedRows.size > 0) {
          e.preventDefault();
          void shortcutActionsRef.current.copyTsv();
        }
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && key === 's') {
        e.preventDefault();
        if (pendingCount > 0) {
          shortcutActionsRef.current.commit();
        } else {
          onNotify('当前没有待提交的数据变更');
        }
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && key === 'z') {
        e.preventDefault();
        shortcutActionsRef.current.undo();
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && key === 'd') {
        if (selectedRows.size > 0) {
          e.preventDefault();
          shortcutActionsRef.current.duplicateSelected();
        }
        return;
      }

      if (e.key === 'Delete' && selectedRows.size > 0) {
        e.preventDefault();
        shortcutActionsRef.current.deleteSelected();
        return;
      }

      if (e.key === 'Escape' && selectedRows.size > 0) {
        e.preventDefault();
        shortcutActionsRef.current.clearSelection();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActive,
    editing,
    cellDetail,
    historyModalOpen,
    rowCtxMenu,
    colPickerOpen,
    selectedRows.size,
    pendingCount,
    onNotify,
  ]);

  useEffect(() => {
    if (!highlightedCol) return;
    const timer = window.setTimeout(() => setHighlightedCol(null), 1600);
    return () => window.clearTimeout(timer);
  }, [highlightedCol]);

  const jumpToColumn = (colName: string) => {
    setHiddenCols((prev) => {
      if (!prev.has(colName)) return prev;
      const next = new Set(prev);
      next.delete(colName);
      return next;
    });
    setColPickerOpen(false);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(colName)
            : colName.replace(/"/g, '\\"');
        const th = dataTableRef.current?.querySelector<HTMLElement>(
          `th[data-col-key="${escaped}"]`,
        );
        th?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        setHighlightedCol(colName);
      });
    });
  };

  const toggleColumnVisibility = (colName: string) => {
    setHiddenCols((prev) => {
      const next = new Set(prev);
      if (next.has(colName)) {
        next.delete(colName);
      } else {
        const remaining = cols.filter((c) => c.name !== colName && !next.has(c.name)).length;
        if (remaining === 0) {
          onNotify('至少需要保留 1 列可见', true);
          return prev;
        }
        next.add(colName);
      }
      return next;
    });
  };

  const renderCellEditor = (
    rowKey: string,
    colName: string,
    dataType: string | undefined,
    allowNullBtn: boolean,
    isLastCol = false,
  ) => {
    if (!editing || editing.rowKey !== rowKey || editing.colName !== colName) return null;
    return (
      <div
        className="cell-editor-overlay"
        style={{
          minWidth: 'max(calc(100% + 2px), 170px)',
          ...(isLastCol ? { left: 'auto', right: '-1px' } : {}),
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          type="text"
          value={editing.draft}
          placeholder={editing.isNull ? 'NULL' : undefined}
          onChange={(e) =>
            setEditing((ed) => (ed ? { ...ed, draft: e.target.value, isNull: false } : null))
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitInlineEdit(rowKey, colName, editing.draft, editing.isNull);
            } else if (e.key === 'Escape') {
              editCancelledRef.current = true;
              setEditing(null);
            } else if (e.key === 'Tab') {
              e.preventDefault();
              tabNavigatingRef.current = true;
              commitInlineEdit(rowKey, colName, editing.draft, editing.isNull);
              const curIdx = visibleCols.findIndex(({ col }) => col.name === colName);
              const nextIdx = e.shiftKey ? curIdx - 1 : curIdx + 1;
              if (nextIdx >= 0 && nextIdx < visibleCols.length) {
                const { col: nextCol } = visibleCols[nextIdx];
                const nextVal = getCellValueForRow(rowKey, nextCol.name);
                startInlineEdit(rowKey, nextCol.name, nextVal);
              }
              requestAnimationFrame(() => {
                tabNavigatingRef.current = false;
              });
            }
          }}
          onBlur={() => {
            if (editCancelledRef.current || tabNavigatingRef.current) return;
            commitInlineEdit(rowKey, colName, editing.draft, editing.isNull);
          }}
          className="flex-1 min-w-0 w-0 h-full bg-transparent border-0 outline-none font-mono text-[13px]"
          style={{ color: 'var(--text-primary)' }}
        />
        {allowNullBtn && (
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              commitInlineEdit(rowKey, colName, '', true);
            }}
            className="px-1.5 py-0.5 rounded text-xs font-mono border cursor-pointer shrink-0"
            style={{ borderColor: 'var(--border-color)', background: 'var(--surface-hover)' }}
            title="设为 NULL"
          >
            NULL
          </button>
        )}
        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            const valToEdit: CellValue = editing.isNull ? null : editing.draft;
            editCancelledRef.current = true;
            setEditing(null);
            openDetailModal(rowKey, colName, dataType, valToEdit);
          }}
          className="p-1 rounded border cursor-pointer shrink-0 hover:opacity-85"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-hover)' }}
          title="展开大窗查看/编辑"
        >
          <Maximize2 size={11} />
        </button>
      </div>
    );
  };

  const filteredPickerCols = useMemo(() => {
    const q = colSearch.trim().toLowerCase();
    if (!q) return cols;
    return cols.filter((c) => {
      const comment = (colCommentMap.get(c.name) ?? '').toLowerCase();
      return (
        c.name.toLowerCase().includes(q) ||
        c.dataType.toLowerCase().includes(q) ||
        comment.includes(q)
      );
    });
  }, [cols, colSearch, colCommentMap]);

  const portalTarget =
    (rootRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body;

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="relative min-h-[48px] px-4 py-2 border-b flex items-center justify-between gap-2 flex-nowrap shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              applyFilter();
            }}
            className="flex items-center gap-1.5 min-w-0 flex-1 max-w-[340px]"
          >
            <WhereFilterInput
              value={whereInput}
              appliedWhere={appliedWhere}
              onChange={setWhereInput}
              onSubmit={applyFilter}
              columns={filterColumns}
              driver={conn.driver}
              className="flex-1 min-w-[160px] max-w-[270px]"
              history={whereHistory}
              onSelectHistory={(clause) => applyFilter(clause)}
              onDeleteHistory={(clause) =>
                setWhereHistory(removeWhereHistoryItem(tableKey, clause))
              }
              onClearHistory={() => setWhereHistory(clearWhereHistory(tableKey))}
            />
            <button type="submit" className="btn-ferro shrink-0">
              筛选
            </button>
          </form>

          {loading ? (
            <button
              type="button"
              onClick={() => void handleCancelLoad()}
              className="btn-ferro shrink-0"
              style={{
                color: 'var(--danger)',
                borderColor: 'var(--danger)',
                background: 'var(--danger-soft)',
              }}
              title="取消当前慢查询"
            >
              <Square size={11} />
              <span>取消</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                void loadSchema();
                void loadData();
              }}
              className="btn-ferro shrink-0"
              title="刷新数据与表结构"
            >
              <RefreshCw size={13} />
              <span>刷新</span>
            </button>
          )}

          {cols.length > 0 && (
            <button
              ref={colPickerBtnRef}
              type="button"
              onClick={() => {
                setColSearch('');
                setColPickerOpen((prev) => !prev);
              }}
              className="btn-ferro shrink-0"
              style={
                hiddenCols.size > 0 || colPickerOpen
                  ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                  : undefined
              }
              title="快速定位列或切换列显示"
            >
              <Columns3 size={13} />
              <span>列</span>
              {hiddenCols.size > 0 && (
                <span
                  className="px-1.5 py-0.5 rounded-full text-[11px] font-mono leading-none"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  {visibleCols.length}/{cols.length}
                </span>
              )}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {selectedRows.size > 0 && (
            <button
              type="button"
              onClick={handleDeleteSelected}
              className="btn-ferro shrink-0"
              style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}
              title={`标记删除选中的 ${selectedRows.size} 行`}
            >
              <Trash2 size={13} />
              <span>删除 ({selectedRows.size})</span>
            </button>
          )}

          {pendingCount > 0 && (
            <>
              <button
                type="button"
                onClick={handleDiscardAll}
                className="btn-ferro shrink-0"
                title={`撤销全部 ${pendingCount} 处未提交变更`}
              >
                <RotateCcw size={13} />
                <span>撤销</span>
              </button>

              <button
                type="button"
                onClick={handleRequestCommit}
                className="btn-ferro btn-ferro-accent shrink-0"
                title={`预览 SQL 并提交 ${pendingCount} 处变更`}
              >
                <Check size={13} />
                <span>提交变更</span>
                <span
                  className="px-1.5 py-0.5 rounded-full text-[11px] font-mono leading-none"
                  style={{ background: 'color-mix(in srgb, currentColor 18%, transparent)' }}
                >
                  {pendingCount}
                </span>
              </button>
            </>
          )}

          <button type="button" onClick={handleAddRow} className="btn-ferro shrink-0">
            <Plus size={13} />
            <span>新增行</span>
          </button>

          <button
            type="button"
            disabled={selectedRows.size === 0}
            onClick={() => handleDuplicateSelected()}
            className="btn-ferro shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
            title={
              selectedRows.size > 0
                ? `复制选中的 ${selectedRows.size} 行并插入到下方 (Ctrl+D)`
                : '请先单击或 Ctrl/Shift 多选需要复制的行'
            }
          >
            <CopyPlus size={13} />
            <span>{selectedRows.size > 1 ? `复制 (${selectedRows.size})` : '复制'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setCommitHistory(listTableCommitHistory(tableKey));
              setHistoryModalOpen(true);
            }}
            className="btn-ferro shrink-0"
            style={
              historyModalOpen
                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                : undefined
            }
            title="查看本表已提交变更快照并一键回滚"
          >
            <History size={13} />
            <span>变更历史</span>
            {commitHistory.length > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-full text-[11px] font-mono leading-none"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {commitHistory.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onOpenDesigner}
            className="btn-ferro shrink-0"
            title="设计表结构"
          >
            <Wrench size={13} />
            <span>表结构</span>
          </button>
        </div>

        {/* Loading Progress Bar (overlay on toolbar bottom edge so grid never shifts) */}
        {loading && (
          <div
            className="pointer-events-none absolute left-0 right-0 bottom-0 h-[2px] overflow-hidden z-10"
            style={{ background: 'var(--border-color)' }}
          >
            <div className="ferro-loading-bar h-full" />
          </div>
        )}
      </div>

      {/* Grid */}
      <div ref={gridScrollRef} className="flex-1 overflow-auto nice-scroll">
        <table
          ref={dataTableRef}
          className={`ferro-table ${dataColWidths ? 'has-col-widths' : ''}`}
          style={dataTotalWidth ? { width: `${dataTotalWidth}px`, minWidth: '100%' } : undefined}
        >
          {dataColWidths && (
            <colgroup>
              <col style={{ width: 48 }} />
              {visibleCols.map(({ col }) => (
                <col key={col.name} style={{ width: `${dataColWidths[col.name] ?? 150}px` }} />
              ))}
            </colgroup>
          )}
          <thead>
            <tr>
              <th style={{ width: 48, textAlign: 'center' }}>#</th>
              {visibleCols.map(({ col }) => {
                const colComment = colCommentMap.get(col.name);
                const isFlash = highlightedCol === col.name;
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
                    className="cursor-pointer hover:opacity-85 transition-colors"
                    style={
                      isFlash
                        ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                        : undefined
                    }
                  >
                    <div className="flex items-center gap-1.5 pr-2 overflow-hidden leading-none">
                      {col.isPrimaryKey && (
                        <span
                          className="px-1 py-0.5 rounded font-mono text-[10px] leading-none shrink-0"
                          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          PK
                        </span>
                      )}
                      <span className="font-mono text-xs font-semibold leading-none truncate">
                        {col.name}
                      </span>
                      <span className="opacity-60 font-mono text-[11px] leading-none shrink-0">
                        {col.dataType}
                      </span>
                      {sortCol === col.name &&
                        (sortDir === 'asc' ? (
                          <ArrowUp
                            size={12}
                            className="shrink-0"
                            style={{ color: 'var(--accent)' }}
                          />
                        ) : (
                          <ArrowDown
                            size={12}
                            className="shrink-0"
                            style={{ color: 'var(--accent)' }}
                          />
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
            {virtTopPad > 0 && (
              <tr aria-hidden="true" className="pointer-events-none">
                <td
                  colSpan={Math.max(2, visibleCols.length + 1)}
                  style={{ height: `${virtTopPad}px`, padding: 0, border: 'none' }}
                />
              </tr>
            )}
            {displayRows.slice(virtStart, virtEnd).map((item, virtOffset) => {
              const displayIdx = virtStart + virtOffset;
              const isSelected = selectedRows.has(item.rowKey);

              if (item.kind === 'base') {
                const rIdx = item.baseIdx;
                const row = item.baseRow;
                const isDeleted = deletedRowIndices.has(rIdx);
                return (
                  <tr
                    key={item.rowKey}
                    className={isDeleted ? 'row-deleted' : ''}
                    onClick={(e) => handleRowClick(displayIdx, item.rowKey, e)}
                  >
                    <td
                      className="mono-num text-center select-none cursor-pointer"
                      style={{
                        color: isSelected ? 'var(--accent)' : 'var(--text-muted)',
                        background: isSelected ? 'var(--accent-soft)' : 'var(--island-bg)',
                        fontWeight: isSelected ? 600 : undefined,
                      }}
                      onContextMenu={(e) => {
                        const firstCol = visibleCols[0];
                        const firstKey = firstCol ? `${rIdx}:${firstCol.col.name}` : '';
                        const firstVal =
                          firstCol && Object.prototype.hasOwnProperty.call(dirtyCells, firstKey)
                            ? dirtyCells[firstKey]
                            : firstCol
                              ? row[firstCol.origIdx]
                              : null;
                        handleRowContextMenu(
                          displayIdx,
                          item.rowKey,
                          firstCol?.col.name ?? '#',
                          firstCol?.col.dataType,
                          firstVal ?? null,
                          e,
                        );
                      }}
                    >
                      {(page - 1) * pageSize + rIdx + 1}
                    </td>

                    {visibleCols.map(({ col, origIdx }, visIdx) => {
                      const key = `${rIdx}:${col.name}`;
                      const hasDirty = Object.prototype.hasOwnProperty.call(dirtyCells, key);
                      const cellVal = hasDirty ? dirtyCells[key] : row[origIdx];
                      const isEditing =
                        editing?.rowKey === item.rowKey && editing?.colName === col.name;

                      return (
                        <td
                          key={col.name}
                          className={`cursor-pointer select-none ${
                            typeof cellVal === 'number' ? 'mono-num' : ''
                          } ${hasDirty ? 'cell-dirty' : ''} ${isEditing ? 'cell-editing' : ''}`}
                          style={{
                            color: cellVal === null ? 'var(--text-muted)' : 'var(--text-primary)',
                            fontStyle: cellVal === null ? 'italic' : 'normal',
                            background:
                              isSelected && !isDeleted && !hasDirty
                                ? 'var(--accent-soft)'
                                : undefined,
                          }}
                          title="单击选行 · Ctrl/Shift 多选 · 双击编辑 · 右键菜单"
                          onContextMenu={(e) => {
                            if (isEditing) return;
                            handleRowContextMenu(
                              displayIdx,
                              item.rowKey,
                              col.name,
                              col.dataType,
                              cellVal,
                              e,
                            );
                          }}
                          onDoubleClick={() => startInlineEdit(item.rowKey, col.name, cellVal)}
                        >
                          <span className={isEditing ? 'invisible' : undefined}>
                            {displayCell(cellVal)}
                          </span>
                          {renderCellEditor(
                            item.rowKey,
                            col.name,
                            col.dataType,
                            true,
                            visIdx === visibleCols.length - 1,
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              }

              const insRow = item.entry.values;
              return (
                <tr
                  key={item.rowKey}
                  ref={item.entry.id === lastAddedInsIdRef.current ? lastInsertedRowRef : undefined}
                  className="row-inserted"
                  onClick={(e) => handleRowClick(displayIdx, item.rowKey, e)}
                >
                  <td
                    className="mono-num text-center font-bold select-none cursor-pointer"
                    style={{
                      color: 'var(--success)',
                      boxShadow: isSelected ? 'inset 3px 0 0 var(--accent)' : undefined,
                    }}
                    onContextMenu={(e) => {
                      const firstCol = visibleCols[0];
                      const firstVal = firstCol ? insRow[firstCol.col.name] ?? null : null;
                      handleRowContextMenu(
                        displayIdx,
                        item.rowKey,
                        firstCol?.col.name ?? '#',
                        firstCol?.col.dataType,
                        firstVal,
                        e,
                      );
                    }}
                  >
                    +
                  </td>
                  {visibleCols.map(({ col }, visIdx) => {
                    const val = insRow[col.name] ?? null;
                    const isEditing =
                      editing?.rowKey === item.rowKey && editing?.colName === col.name;
                    return (
                      <td
                        key={col.name}
                        className={`cursor-pointer select-none ${
                          typeof val === 'number' ? 'mono-num' : ''
                        } ${isEditing ? 'cell-editing' : ''}`}
                        style={{
                          color: val === null ? 'var(--text-muted)' : 'var(--text-primary)',
                          fontStyle: val === null ? 'italic' : 'normal',
                        }}
                        title="单击选行 · Ctrl/Shift 多选 · 双击编辑 · 右键菜单"
                        onContextMenu={(e) => {
                          if (isEditing) return;
                          handleRowContextMenu(
                            displayIdx,
                            item.rowKey,
                            col.name,
                            col.dataType,
                            val,
                            e,
                          );
                        }}
                        onDoubleClick={() => startInlineEdit(item.rowKey, col.name, val)}
                      >
                        <span className={isEditing ? 'invisible' : undefined}>
                          {displayCell(val)}
                        </span>
                        {renderCellEditor(
                          item.rowKey,
                          col.name,
                          col.dataType,
                          true,
                          visIdx === visibleCols.length - 1,
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {virtBottomPad > 0 && (
              <tr aria-hidden="true" className="pointer-events-none">
                <td
                  colSpan={Math.max(2, visibleCols.length + 1)}
                  style={{ height: `${virtBottomPad}px`, padding: 0, border: 'none' }}
                />
              </tr>
            )}

            {!loading && displayRows.length === 0 && (
              <tr>
                <td
                  colSpan={Math.max(2, visibleCols.length + 1)}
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
      <footer className="execution-capsule-bar">
        <div className="flex items-center gap-2.5 min-w-0">
          {loading ? (
            <span className="flex items-center gap-1.5 font-semibold shrink-0" style={{ color: 'var(--warning)' }}>
              <span className="led-dot led-warn animate-pulse" />
              <span>查询中…</span>
            </span>
          ) : (
            <span className="flex items-center gap-1.5 font-semibold shrink-0">
              <span className="led-dot led-ok" />
              <span className="mono-num">共 {totalCount} 条</span>
            </span>
          )}

          <span style={{ color: 'var(--border-strong)' }}>|</span>

          <span className="mono-num font-semibold shrink-0" style={{ color: 'var(--success)' }}>
            {result?.executionMs ?? 0}ms
          </span>

          <span style={{ color: 'var(--border-strong)' }}>|</span>

          <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>每页行数:</span>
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
            className="w-[74px] h-[28px] py-0"
          />
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {pendingCount > 0 && (
            <button
              type="button"
              onClick={handleRequestCommit}
              className="h-[28px] px-2.5 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1 mr-1"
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
            className="btn-ferro h-[28px] py-0 px-2.5 disabled:opacity-40"
          >
            <ChevronLeft size={14} />
            <span>上一页</span>
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = parseInt(pageJumpInput.trim(), 10);
              if (Number.isFinite(parsed) && parsed >= 1) {
                const clamped = Math.min(totalPages, Math.max(1, parsed));
                setPage(clamped);
                setPageJumpInput(String(clamped));
              } else {
                setPageJumpInput(String(page));
              }
            }}
            className="inline-flex items-center gap-1.5"
          >
            <input
              type="text"
              inputMode="numeric"
              value={pageJumpInput}
              onChange={(e) => setPageJumpInput(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={() => {
                const parsed = parseInt(pageJumpInput.trim(), 10);
                if (Number.isFinite(parsed) && parsed >= 1) {
                  const clamped = Math.min(totalPages, Math.max(1, parsed));
                  if (clamped !== page) setPage(clamped);
                  setPageJumpInput(String(clamped));
                } else {
                  setPageJumpInput(String(page));
                }
              }}
              aria-label="跳转页码"
              title="输入页码后按回车直达"
              className="input-ferro h-[26px] w-14 py-0 px-1.5 text-center mono-num font-semibold"
            />
            <span className="mono-num font-semibold" style={{ color: 'var(--text-secondary)' }}>
              / {totalPages}
            </span>
          </form>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="btn-ferro h-[28px] py-0 px-2.5 disabled:opacity-40"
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
      </footer>

      {/* Column Locator & Visibility Picker Portal */}
      {colPickerOpen &&
        colPickerCoords &&
        createPortal(
          <div
            ref={colPickerMenuRef}
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: colPickerCoords.top,
              left: colPickerCoords.left,
              width: 310,
              borderRadius: '12px',
              background: 'var(--surface-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              overflow: 'hidden',
            }}
          >
            <div className="p-2 border-b" style={{ borderColor: 'var(--border-color)' }}>
              <div className="relative">
                <input
                  autoFocus
                  type="text"
                  value={colSearch}
                  onChange={(e) => setColSearch(e.target.value)}
                  placeholder="搜索字段名 / 类型 / 注释定位..."
                  className="input-ferro w-full pl-7 font-mono"
                />
                <Search
                  size={12}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: 'var(--text-muted)' }}
                />
              </div>
            </div>

            <div className="nice-scroll p-1" style={{ maxHeight: 280, overflowY: 'auto' }}>
              {filteredPickerCols.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  未找到匹配字段
                </div>
              ) : (
                filteredPickerCols.map((col) => {
                  const visible = !hiddenCols.has(col.name);
                  const comment = colCommentMap.get(col.name);
                  return (
                    <div
                      key={col.name}
                      className="w-full rounded-[7px] px-2 py-1.5 flex items-center gap-2 text-xs hover:bg-[var(--surface-hover)]"
                    >
                      <input
                        type="checkbox"
                        checked={visible}
                        onChange={() => toggleColumnVisibility(col.name)}
                        title={visible ? '隐藏此列' : '显示此列'}
                      />
                      <button
                        type="button"
                        onClick={() => jumpToColumn(col.name)}
                        className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                        title={comment ? `${col.name} (${col.dataType}) — ${comment}` : `${col.name} (${col.dataType})`}
                      >
                        <span className="truncate font-mono" style={{ color: 'var(--text-primary)' }}>
                          {col.name}
                        </span>
                        <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {col.dataType}
                        </span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div
              className="px-2.5 py-1.5 border-t flex items-center justify-between text-[11px]"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
                color: 'var(--text-muted)',
              }}
            >
              <span>点击列名横向定位</span>
              <button
                type="button"
                disabled={hiddenCols.size === 0}
                onClick={() => setHiddenCols(new Set())}
                className="cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed font-medium"
                style={{ color: 'var(--accent)' }}
              >
                全部显示
              </button>
            </div>
          </div>,
          portalTarget,
        )}

      {/* Data Grid Row Context Menu */}
      {rowCtxMenu &&
        createPortal(
          <div
            ref={rowCtxMenuRef}
            className="fixed z-[160] min-w-[204px] py-1.5 rounded-xl border shadow-2xl text-xs select-none"
            style={{
              left: `${rowCtxMenu.x}px`,
              top: `${rowCtxMenu.y}px`,
              background: 'var(--island-bg)',
              borderColor: 'var(--border-strong)',
              backdropFilter: 'blur(18px)',
              color: 'var(--text-primary)',
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div
              className="px-3 py-1 text-[11px] border-b mb-1 flex items-center justify-between gap-2"
              style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
            >
              <span>已选中 {Math.max(1, selectedRows.size)} 行</span>
              <span className="font-mono truncate max-w-[96px]">{rowCtxMenu.colName}</span>
            </div>

            <button
              type="button"
              onClick={() => {
                const cell = rowCtxMenu.cell;
                setRowCtxMenu(null);
                void copySingleCell(cell);
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--accent)' }} />
              <span>复制单元格内容</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const { rowKey, colName, dataType, comment, cell } = rowCtxMenu;
                setRowCtxMenu(null);
                setCellDetail({ rowKey, colName, dataType, comment, value: cell });
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Maximize2 size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>查看 / 编辑单元格详情</span>
            </button>

            {rowCtxMenu.colName !== '#' && (
              <>
                <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />
                {(() => {
                  const rawCol = rowCtxMenu.colName;
                  const colRef = /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawCol)
                    ? rawCol
                    : conn.driver === 'mysql'
                      ? `\`${rawCol.replace(/`/g, '``')}\``
                      : `"${rawCol.replace(/"/g, '""')}"`;
                  const isNullCell = rowCtxMenu.cell === null || rowCtxMenu.cell === undefined;
                  const lit = isNullCell ? '' : formatSqlLiteralFrontend(conn.driver, rowCtxMenu.cell);
                  const eqExpr = isNullCell ? `${colRef} IS NULL` : `${colRef} = ${lit}`;
                  const neqExpr = isNullCell ? `${colRef} IS NOT NULL` : `${colRef} <> ${lit}`;
                  const applyQuick = (expr: string, combine: 'replace' | 'and') => {
                    const existing = appliedWhere.trim();
                    const nextWhere =
                      combine === 'and' && existing ? `(${existing}) AND ${expr}` : expr;
                    setRowCtxMenu(null);
                    setWhereInput(nextWhere);
                    applyFilter(nextWhere);
                  };
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => applyQuick(eqExpr, 'replace')}
                        className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                      >
                        <Filter size={12} style={{ color: 'var(--accent)' }} />
                        <span>{isNullCell ? '筛选为 NULL' : '筛选等于此值'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => applyQuick(neqExpr, 'replace')}
                        className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                      >
                        <Filter size={12} style={{ color: 'var(--text-secondary)' }} />
                        <span>{isNullCell ? '筛选非 NULL' : '排除此值'}</span>
                      </button>
                      {appliedWhere.trim() && (
                        <button
                          type="button"
                          onClick={() => applyQuick(eqExpr, 'and')}
                          className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                        >
                          <Filter size={12} style={{ color: 'var(--success)' }} />
                          <span>{isNullCell ? '追加 AND 为 NULL' : '追加 AND 等于此值'}</span>
                        </button>
                      )}
                      {!isNullCell && (
                        <button
                          type="button"
                          onClick={() => applyQuick(`${colRef} IS NULL`, 'replace')}
                          className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
                        >
                          <Filter size={12} style={{ color: 'var(--text-muted)' }} />
                          <span>筛选此列为 NULL</span>
                        </button>
                      )}
                    </>
                  );
                })()}
              </>
            )}

            <button
              type="button"
              onClick={() => {
                const keysToDup =
                  selectedRows.size > 0 && selectedRows.has(rowCtxMenu.rowKey)
                    ? new Set(selectedRows)
                    : new Set([rowCtxMenu.rowKey]);
                setRowCtxMenu(null);
                handleDuplicateSelected(keysToDup);
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <CopyPlus size={12} style={{ color: 'var(--success)' }} />
              <span>{selectedRows.size > 1 ? `复制行 (${selectedRows.size} 行)` : '复制行'}</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copySelectedRows('tsv');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--accent)' }} />
              <span>复制为 TSV (Excel)</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copySelectedRows('json');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 JSON</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copySelectedRows('md');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 Markdown 表格</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copySelectedRows('insert');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 INSERT SQL</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                setSelectedRows(new Set(displayRows.map((d) => d.rowKey)));
                lastSelectedRowPosRef.current = displayRows.length > 0 ? 0 : null;
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <CheckSquare size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>全选本页 ({displayRows.length})</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                setSelectedRows(new Set());
                lastSelectedRowPosRef.current = null;
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <X size={12} />
              <span>取消选中</span>
            </button>
          </div>,
          portalTarget,
        )}

      {/* Long Text / JSON Cell Detail Modal */}
      <CellDetailModal
        open={cellDetail !== null}
        columnName={cellDetail?.colName ?? ''}
        dataType={cellDetail?.dataType}
        comment={cellDetail?.comment}
        initialValue={cellDetail?.value ?? null}
        onClose={() => setCellDetail(null)}
        onApply={(val, asNull) => {
          if (!cellDetail) return;
          commitInlineEdit(cellDetail.rowKey, cellDetail.colName, val, asNull);
          setCellDetail(null);
        }}
        onNotify={onNotify}
      />

      {/* Committed Table Mutation History & One-Click Rollback Modal */}
      <MutationHistoryModal
        open={historyModalOpen}
        tableName={tableName}
        database={database}
        isProd={conn.env === 'prod'}
        records={commitHistory}
        onClose={() => setHistoryModalOpen(false)}
        onRequestRollback={handleRequestRollback}
        onDeleteRecord={(id) => setCommitHistory(deleteTableCommitRecord(tableKey, id))}
        onClearAll={() => {
          setCommitHistory(clearTableCommitHistory(tableKey));
          onNotify('已清空本表变更历史');
        }}
        onNotify={onNotify}
      />
    </div>
  );
};
