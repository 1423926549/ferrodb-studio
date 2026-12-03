import React, { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FolderOpen,
  Layers,
  Loader2,
  OctagonX,
  Table2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import { FerroSelect } from './FerroSelect';
import type {
  ConnectionConfig,
  CsvDelimiter,
  CsvExportNullMode,
  CsvNullMode,
  CsvPreviewResult,
  ExportResultSnapshot,
  ImportMode,
  JsonExportMode,
  ObjectTree,
  TransferFormat,
  TransferProgressEvent,
} from '../types/ferro';

interface ImportExportModalProps {
  open: boolean;
  initialMode: 'export' | 'import';
  conn: ConnectionConfig | null;
  objectTree?: ObjectTree;
  defaultDatabase?: string;
  defaultTable?: string;
  defaultSql?: string;
  resultSnapshot?: ExportResultSnapshot;
  onClose: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onCompleted: () => void;
}

function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)} s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${secs}s`;
}

function createTaskId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const ImportExportModal: React.FC<ImportExportModalProps> = ({
  open,
  initialMode,
  conn,
  objectTree,
  defaultDatabase,
  defaultTable,
  defaultSql,
  resultSnapshot,
  onClose,
  onNotify,
  onCompleted,
}) => {
  const [mode, setMode] = useState<'export' | 'import'>(initialMode);
  const [format, setFormat] = useState<TransferFormat>('csv');
  const [exportSource, setExportSource] = useState<'snapshot' | 'requery'>('requery');
  const [exportScope, setExportScope] = useState<'single' | 'multi'>('single');
  const [selectedDb, setSelectedDb] = useState('');
  const [selectedTable, setSelectedTable] = useState('');
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const [tableSearch, setTableSearch] = useState('');
  const [sqlSchemaOnly, setSqlSchemaOnly] = useState(false);
  const [customSql, setCustomSql] = useState(defaultSql || '');
  const [jsonMode, setJsonMode] = useState<JsonExportMode>('object');
  const [csvExportNullMode, setCsvExportNullMode] = useState<CsvExportNullMode>('empty');

  // Import state (unified across CSV / JSON / SQL / XLSX)
  const [importPath, setImportPath] = useState('');
  const [importMode, setImportMode] = useState<ImportMode>('append');
  const [csvNullMode, setCsvNullMode] = useState<CsvNullMode>('auto');
  const [csvDelimiter, setCsvDelimiter] = useState<CsvDelimiter>('comma');
  const [xlsxSheets, setXlsxSheets] = useState<string[]>([]);
  const [selectedSheet, setSelectedSheet] = useState<string>('');
  const [xlsxPreview, setXlsxPreview] = useState<CsvPreviewResult | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<TransferProgressEvent | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const activeTaskIdRef = useRef<string | null>(null);
  const autoSelectedForDbRef = useRef(false);

  const databases = useMemo(() => objectTree?.databases ?? [], [objectTree]);
  const activeDbNode = useMemo(
    () => databases.find((d) => d.name === selectedDb) ?? databases[0],
    [databases, selectedDb],
  );
  const tables = useMemo(
    () => (activeDbNode?.tables ?? []).filter((t) => t.kind === 'table'),
    [activeDbNode],
  );
  const filteredMultiTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) => t.name.toLowerCase().includes(q));
  }, [tables, tableSearch]);
  const selectedTableSet = useMemo(() => new Set(selectedTables), [selectedTables]);
  const dbName = activeDbNode?.name;

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setExportSource(initialMode === 'export' && resultSnapshot ? 'snapshot' : 'requery');
    const initialMulti = initialMode === 'export' && !defaultTable && !defaultSql && !resultSnapshot;
    setExportScope(initialMulti ? 'multi' : 'single');
    const targetDb =
      (defaultDatabase && databases.some((d) => d.name === defaultDatabase)
        ? defaultDatabase
        : defaultDatabase || databases[0]?.name) ?? '';
    setSelectedDb(targetDb);
    const targetDbNode = databases.find((d) => d.name === targetDb) ?? databases[0];
    const targetTables = (targetDbNode?.tables ?? []).filter((t) => t.kind === 'table');
    const firstTbl = defaultTable || targetTables[0]?.name || '';
    setSelectedTable(firstTbl);
    setSelectedTables(targetTables.map((t) => t.name));
    autoSelectedForDbRef.current = targetTables.length > 0;
    setTableSearch('');
    setSqlSchemaOnly(false);
    setCustomSql(defaultSql || '');
    setJsonMode('object');
    setCsvExportNullMode('empty');
    setImportPath('');
    setImportMode('append');
    setCsvNullMode('auto');
    setCsvDelimiter('comma');
    setXlsxSheets([]);
    setSelectedSheet('');
    setXlsxPreview(null);
    setAdvancedOpen(false);
    setProgress(null);
    setCancelling(false);
    activeTaskIdRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialMode, defaultDatabase, defaultTable, defaultSql, resultSnapshot]);

  useEffect(() => {
    if (!open) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<TransferProgressEvent>('transfer-progress', (ev) => {
      if (disposed) return;
      if (!activeTaskIdRef.current || ev.payload.taskId !== activeTaskIdRef.current) return;
      setProgress(ev.payload);
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || selectedTable || tables.length === 0) return;
    setSelectedTable(defaultTable || tables[0].name);
  }, [open, selectedTable, tables, defaultTable]);

  useEffect(() => {
    if (!open || mode !== 'export' || exportScope !== 'multi') return;
    if (tables.length > 0 && !autoSelectedForDbRef.current) {
      setSelectedTables(tables.map((t) => t.name));
      autoSelectedForDbRef.current = true;
    }
  }, [open, mode, exportScope, tables]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  if (!open || !conn) return null;

  const usingSnapshot = mode === 'export' && exportSource === 'snapshot' && Boolean(resultSnapshot);

  const handleSelectFormat = (nextFmt: TransferFormat) => {
    setFormat(nextFmt);
    setImportPath('');
    setXlsxSheets([]);
    setSelectedSheet('');
    setXlsxPreview(null);
  };

  const loadExcelPreview = async (filePath: string, sheetOpt?: string) => {
    try {
      const prev = await api.previewCsvImport({
        connectionId: conn.id,
        database: dbName,
        tableName: selectedTable || undefined,
        inputPath: filePath,
        csvNullMode,
        sheetName: sheetOpt || undefined,
      });
      setXlsxPreview(prev);
      const sheets = prev.sheetNames ?? [];
      setXlsxSheets(sheets);
      if (sheetOpt && sheets.includes(sheetOpt)) {
        setSelectedSheet(sheetOpt);
      } else {
        setSelectedSheet(sheets[0] ?? '');
      }
    } catch (err) {
      setXlsxPreview(null);
      setXlsxSheets([]);
      setSelectedSheet('');
      onNotify(`读取 Excel 工作表预览失败: ${String(err)}`, true);
    }
  };

  const handlePickImportFile = async () => {
    const filterMap: Record<TransferFormat, { title: string; filters: { name: string; extensions: string[] }[] }> = {
      csv: {
        title: '选择 CSV / TSV 数据文件',
        filters: [{ name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] }],
      },
      xlsx: {
        title: '选择 Excel 工作簿',
        filters: [{ name: 'Excel', extensions: ['xlsx', 'xls'] }],
      },
      json: {
        title: '选择 JSON 数据文件',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      },
      sql: {
        title: '选择 SQL 脚本文件',
        filters: [{ name: 'SQL', extensions: ['sql'] }],
      },
    };
    const spec = filterMap[format];
    const picked = await api.pickOpenFile(spec.title, spec.filters);
    if (!picked) return;
    setImportPath(picked);
    if (format === 'xlsx') {
      await loadExcelPreview(picked);
    }
  };

  const handleCancelTask = async () => {
    const taskId = activeTaskIdRef.current;
    if (!taskId || cancelling) return;
    setCancelling(true);
    try {
      await api.cancelTransfer(taskId);
    } catch (err) {
      onNotify(`中止任务失败: ${String(err)}`, true);
      setCancelling(false);
    }
  };

  const toggleMultiTable = (name: string) => {
    setSelectedTables((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    );
  };

  const handleRunExport = async () => {
    const ext = format;
    const isMultiExport = !usingSnapshot && exportScope === 'multi';
    if (isMultiExport && selectedTables.length === 0) {
      onNotify('请至少选择一张要导出的数据表', true);
      return;
    }

    let outPath: string | null = null;
    if (isMultiExport) {
      if (format === 'sql') {
        const dumpBase = (dbName || conn.name || 'database').replace(/[/\\:*?"<>|]/g, '_');
        outPath = await api.pickSaveFile('选择整库 SQL 保存位置', `${dumpBase}_dump.sql`, [
          { name: 'SQL', extensions: ['sql'] },
        ]);
      } else if (format === 'xlsx') {
        const dumpBase = (dbName || conn.name || 'database').replace(/[/\\:*?"<>|]/g, '_');
        outPath = await api.pickSaveFile('选择 Excel 导出保存位置', `${dumpBase}.xlsx`, [
          { name: 'Excel', extensions: ['xlsx'] },
        ]);
      } else {
        outPath = await api.pickDirectory('选择导出保存文件夹（每张表生成一个独立文件）');
      }
    } else {
      const targetName = usingSnapshot ? 'query_result' : selectedTable || 'query_export';
      outPath = await api.pickSaveFile('选择导出保存位置', `${targetName}.${ext}`, [
        { name: ext.toUpperCase(), extensions: [ext] },
      ]);
    }
    if (!outPath) return;

    const isStreamingTask = !(usingSnapshot && resultSnapshot);
    const taskId = isStreamingTask ? createTaskId() : null;
    activeTaskIdRef.current = taskId;
    setCancelling(false);
    setProgress(
      taskId
        ? {
            taskId,
            mode: 'export',
            phase: 'preparing',
            rowsProcessed: 0,
            totalRows: null,
            bytesProcessed: 0,
            totalBytes: null,
            percent: !isMultiExport && customSql.trim() ? null : 0,
            rowsPerSec: 0,
            elapsedMs: 0,
            message: isMultiExport
              ? format === 'sql'
                ? '正在准备导出整库 SQL...'
                : '正在准备批量导出...'
              : '正在查询并流式写出数据...',
          }
        : null,
    );
    setBusy(true);
    try {
      const res =
        usingSnapshot && resultSnapshot
          ? await api.exportResultSet({
              driver: conn.driver,
              database: dbName,
              tableName: undefined,
              columns: resultSnapshot.columns,
              rows: resultSnapshot.rows,
              format,
              outputPath: outPath,
              jsonMode: format === 'json' ? jsonMode : undefined,
              csvNullMode: format === 'csv' ? csvExportNullMode : undefined,
            })
          : await api.exportData({
              connectionId: conn.id,
              database: dbName,
              tableName: isMultiExport
                ? undefined
                : customSql.trim()
                  ? undefined
                  : selectedTable,
              tableNames: isMultiExport ? selectedTables : undefined,
              customSql: isMultiExport ? undefined : customSql.trim() || undefined,
              format,
              outputPath: outPath,
              jsonMode: format === 'json' ? jsonMode : undefined,
              csvNullMode: format === 'csv' ? csvExportNullMode : undefined,
              schemaOnly: format === 'sql' ? sqlSchemaOnly : undefined,
              taskId: taskId ?? undefined,
            });
      if (isMultiExport) {
        const tblCnt = res.tablesExported ?? selectedTables.length;
        if (format === 'sql' && sqlSchemaOnly) {
          onNotify(`表结构导出完成 · 共 ${tblCnt} 张表 → ${res.outputPath}`);
        } else {
          onNotify(
            `批量导出完成 · 共 ${tblCnt} 张表，${res.rowsExported.toLocaleString()} 行 → ${res.outputPath}`,
          );
        }
      } else if (format === 'sql' && sqlSchemaOnly) {
        onNotify(`表结构 DDL 导出完成 → ${res.outputPath}`);
      } else {
        onNotify(`导出完成 · 共 ${res.rowsExported.toLocaleString()} 行 → ${res.outputPath}`);
      }
      onClose();
    } catch (err) {
      const errText = String(err);
      if (cancelling || errText.includes('取消')) {
        onNotify('已中止导出任务（已清理未完成文件）', true);
      } else {
        onNotify(`导出失败: ${errText}`, true);
      }
    } finally {
      activeTaskIdRef.current = null;
      setBusy(false);
      setCancelling(false);
      setProgress(null);
    }
  };

  const handleRunImport = async () => {
    if (!importPath) {
      onNotify('请先选择要导入的本地文件', true);
      return;
    }
    if (format !== 'sql' && !selectedTable) {
      onNotify('请选择目标数据表', true);
      return;
    }

    const taskId = createTaskId();
    activeTaskIdRef.current = taskId;
    setCancelling(false);
    setProgress({
      taskId,
      mode: 'import',
      phase: 'preparing',
      rowsProcessed: 0,
      totalRows: null,
      bytesProcessed: 0,
      totalBytes: null,
      percent: 0,
      rowsPerSec: 0,
      elapsedMs: 0,
      message: '正在流式读取文件并准备写入...',
    });
    setBusy(true);
    try {
      const res = await api.importData({
        connectionId: conn.id,
        database: dbName,
        tableName: format === 'sql' ? undefined : selectedTable,
        format,
        inputPath: importPath,
        csvNullMode: format === 'csv' || format === 'xlsx' ? csvNullMode : undefined,
        csvDelimiter: format === 'csv' ? csvDelimiter : undefined,
        importMode: format === 'sql' ? undefined : importMode,
        createTable: false,
        sheetName: format === 'xlsx' && selectedSheet ? selectedSheet : undefined,
        taskId,
      });
      onNotify(res.message);
      onCompleted();
      onClose();
    } catch (err) {
      const errText = String(err);
      if (cancelling || errText.includes('取消')) {
        onCompleted();
        onNotify(`已中止导入任务: ${errText}`, true);
      } else {
        onNotify(`导入失败: ${errText}`, true);
      }
    } finally {
      activeTaskIdRef.current = null;
      setBusy(false);
      setCancelling(false);
      setProgress(null);
    }
  };

  const renderFormatIcon = (fmt: TransferFormat) => {
    if (fmt === 'csv') return <FileSpreadsheet size={13} />;
    if (fmt === 'xlsx') return <Table2 size={13} />;
    if (fmt === 'json') return <FileJson size={13} />;
    return <FileCode2 size={13} />;
  };

  const canSubmitImport =
    Boolean(importPath) && (format === 'sql' || Boolean(selectedTable));
  const canSubmitExport =
    usingSnapshot ||
    (exportScope === 'multi'
      ? selectedTables.length > 0
      : Boolean(selectedTable || customSql.trim()));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.58)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <span className="text-sm font-bold">数据导入与导出 ({conn.name})</span>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="btn-ferro disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <X size={14} />
            <span>关闭</span>
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs max-h-[82vh] overflow-y-auto nice-scroll">
          {/* Mode Switch */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMode('export')}
              className={`btn-ferro ${mode === 'export' ? 'btn-ferro-accent' : ''}`}
            >
              <Download size={13} />
              <span>导出数据</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('import')}
              className={`btn-ferro ${mode === 'import' ? 'btn-ferro-accent' : ''}`}
            >
              <Upload size={13} />
              <span>导入数据</span>
            </button>
          </div>

          {/* Export Source (if result snapshot available) */}
          {mode === 'export' && resultSnapshot && (
            <div className="space-y-1.5">
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                导出数据来源
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setExportSource('snapshot')}
                  className={`btn-ferro ${exportSource === 'snapshot' ? 'btn-ferro-accent' : ''}`}
                >
                  导出当前已选结果集（不重新执行 SQL）
                </button>
                <button
                  type="button"
                  onClick={() => setExportSource('requery')}
                  className={`btn-ferro ${exportSource === 'requery' ? 'btn-ferro-accent' : ''}`}
                >
                  重新查询数据库并导出
                </button>
              </div>
              {exportSource === 'snapshot' ? (
                <div className="font-mono text-[11px]" style={{ color: 'var(--accent)' }}>
                  {resultSnapshot.label} · {resultSnapshot.columns.length} 列 · {resultSnapshot.rows.length} 行（直接写出内存结果集）
                </div>
              ) : (
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  提示：选择「重新查询数据库并导出」会再次向数据库发送查询或脚本，含 INSERT/UPDATE 时可能重复写入。
                </div>
              )}
            </div>
          )}

          {/* File Format */}
          <div className="space-y-1.5">
            <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              文件格式
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {(
                [
                  ['csv', 'CSV (.csv)'],
                  ['xlsx', 'Excel (.xlsx)'],
                  ['json', 'JSON (.json)'],
                  ['sql', 'SQL 脚本 (.sql)'],
                ] as const
              ).map(([fmt, label]) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => handleSelectFormat(fmt)}
                  className={`btn-ferro ${format === fmt ? 'btn-ferro-accent' : ''}`}
                >
                  {renderFormatIcon(fmt)}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Target Database */}
          {!usingSnapshot && databases.length > 1 && (
            <div className="space-y-1">
              <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                目标数据库
              </span>
              <FerroSelect
                value={dbName ?? ''}
                options={databases.map((d) => ({ value: d.name, label: d.name }))}
                onChange={(nextDb) => {
                  setSelectedDb(nextDb);
                  const nextTables = (
                    databases.find((d) => d.name === nextDb)?.tables ?? []
                  ).filter((t) => t.kind === 'table');
                  setSelectedTable(nextTables[0]?.name ?? '');
                  setSelectedTables(nextTables.map((t) => t.name));
                  autoSelectedForDbRef.current = nextTables.length > 0;
                  setTableSearch('');
                }}
                mono
                className="w-full"
              />
            </div>
          )}

          {/* EXPORT Scope Switch */}
          {mode === 'export' && !usingSnapshot && (
            <div className="space-y-1.5">
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                导出范围
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setExportScope('multi')}
                  className={`btn-ferro ${exportScope === 'multi' ? 'btn-ferro-accent' : ''}`}
                >
                  <Database size={13} />
                  <span>多表 / 整库导出</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setExportScope('single')}
                  className={`btn-ferro ${exportScope === 'single' ? 'btn-ferro-accent' : ''}`}
                >
                  <Layers size={13} />
                  <span>单表 / 自定义 SQL</span>
                </button>
              </div>
            </div>
          )}

          {/* EXPORT: Multi-Table Checklist */}
          {mode === 'export' && !usingSnapshot && exportScope === 'multi' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  选择导出数据表（已选 {selectedTables.length} / {tables.length} 张）
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy || tables.length === 0}
                    onClick={() => {
                      setSelectedTables(tables.map((t) => t.name));
                      autoSelectedForDbRef.current = true;
                    }}
                    className="btn-ferro px-2 py-0.5 text-[11px]"
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedTables.length === 0}
                    onClick={() => setSelectedTables([])}
                    className="btn-ferro px-2 py-0.5 text-[11px]"
                  >
                    清空
                  </button>
                </div>
              </div>

              {tables.length > 8 && (
                <input
                  type="text"
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  placeholder="筛选表名..."
                  className="input-ferro w-full font-mono"
                />
              )}

              <div
                className="rounded-xl border max-h-40 overflow-y-auto nice-scroll divide-y"
                style={{
                  background: 'var(--surface-bg)',
                  borderColor: 'var(--border-color)',
                }}
              >
                {tables.length === 0 ? (
                  <div className="px-3 py-3 text-center" style={{ color: 'var(--text-muted)' }}>
                    当前库暂无数据表或正在加载表清单...
                  </div>
                ) : filteredMultiTables.length === 0 ? (
                  <div className="px-3 py-3 text-center" style={{ color: 'var(--text-muted)' }}>
                    无匹配的数据表
                  </div>
                ) : (
                  filteredMultiTables.map((t) => {
                    const checked = selectedTableSet.has(t.name);
                    return (
                      <label
                        key={t.name}
                        className="px-3 py-1.5 flex items-center gap-2 cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 transition"
                        style={{ borderColor: 'var(--border-color)' }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={() => toggleMultiTable(t.name)}
                          className="accent-sky-400"
                        />
                        <span className="font-mono truncate">{t.name}</span>
                      </label>
                    );
                  })
                )}
              </div>

              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {format === 'sql'
                  ? 'SQL 格式将把所选表的建表 DDL 与数据合并输出为单个 .sql 文件。'
                  : format === 'xlsx'
                    ? 'Excel 格式将生成单个 .xlsx 工作簿，每张选中的数据表独立为一个 Sheet。'
                    : `将选择一个目标文件夹，按表名分别生成独立的 .${format} 文件。`}
              </div>
            </div>
          )}

          {/* EXPORT: Single Target Table + Format Options + Custom SQL */}
          {mode === 'export' && !usingSnapshot && exportScope === 'single' && (
            <div className="space-y-1">
              <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                来源数据表
              </span>
              <FerroSelect
                value={selectedTable}
                options={(activeDbNode?.tables ?? [])
                  .filter((t) => t.kind === 'table' || t.kind === 'view')
                  .map((t) => ({
                    value: t.name,
                    label: t.name,
                  }))}
                onChange={setSelectedTable}
                mono
                className="w-full"
              />
            </div>
          )}

          {mode === 'export' && !usingSnapshot && format === 'sql' && (
            <div className="space-y-1.5">
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                SQL 导出内容
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSqlSchemaOnly(false)}
                  className={`btn-ferro ${!sqlSchemaOnly ? 'btn-ferro-accent' : ''}`}
                >
                  结构 + 数据
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSqlSchemaOnly(true)}
                  className={`btn-ferro ${sqlSchemaOnly ? 'btn-ferro-accent' : ''}`}
                >
                  仅结构 (DDL)
                </button>
              </div>
            </div>
          )}

          {mode === 'export' && format === 'json' && (
            <div className="space-y-1.5">
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                JSON 导出格式
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setJsonMode('object')}
                  className={`btn-ferro ${jsonMode === 'object' ? 'btn-ferro-accent' : ''}`}
                >
                  对象数组 [&#123;...&#125;]（禁止重名列）
                </button>
                <button
                  type="button"
                  onClick={() => setJsonMode('rows')}
                  className={`btn-ferro ${jsonMode === 'rows' ? 'btn-ferro-accent' : ''}`}
                >
                  按列顺序格式 &#123;columns, rows&#125;（保留重名列）
                </button>
              </div>
            </div>
          )}

          {mode === 'export' && !usingSnapshot && exportScope === 'single' && (
            <label className="block space-y-1">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                自定义导出 SQL（留空则导出整张表）
              </span>
              <textarea
                rows={3}
                value={customSql}
                onChange={(e) => setCustomSql(e.target.value)}
                placeholder="例如：SELECT * FROM orders WHERE status = 'PAID';"
                className="input-ferro w-full font-mono"
              />
            </label>
          )}

          {/* IMPORT: Target Table + Import Mode */}
          {mode === 'import' && format !== 'sql' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    目标数据表
                  </span>
                  <FerroSelect
                    value={selectedTable}
                    options={tables.map((t) => ({ value: t.name, label: t.name }))}
                    onChange={setSelectedTable}
                    mono
                    className="w-full"
                  />
                </div>
                <div className="space-y-1">
                  <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    写入方式
                  </span>
                  <FerroSelect
                    value={importMode}
                    options={[
                      { value: 'append', label: '追加写入（保留现有数据）' },
                      { value: 'replace', label: '清空目标表后导入' },
                    ]}
                    onChange={(val) => setImportMode(val as ImportMode)}
                    className="w-full"
                  />
                </div>
              </div>

              {importMode === 'replace' && (
                <div
                  className="px-3 py-2 rounded-xl border flex items-center gap-2 text-[11px]"
                  style={{
                    background: 'var(--danger-soft)',
                    borderColor: 'var(--danger)',
                    color: 'var(--danger)',
                  }}
                >
                  <AlertTriangle size={14} className="shrink-0" />
                  <span>
                    注意：导入前会先清空「{selectedTable}」中的现有全部数据（在事务内执行，写入失败将自动回滚）。
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Unified Import File Picker */}
          {mode === 'import' && (
            <div className="space-y-1.5">
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {format === 'sql'
                  ? 'SQL 脚本文件（将在目标库执行）'
                  : '选择本地数据文件'}
              </div>
              <div
                className="p-2.5 rounded-xl border flex items-center justify-between gap-2.5"
                style={{
                  background: 'var(--surface-bg)',
                  borderColor: 'var(--border-color)',
                }}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <FolderOpen
                    size={15}
                    className="shrink-0"
                    style={{ color: importPath ? 'var(--accent)' : 'var(--text-muted)' }}
                  />
                  {importPath ? (
                    <div className="min-w-0 flex-1">
                      <div className="font-mono font-semibold truncate">
                        {getFileBasename(importPath)}
                      </div>
                      <div
                        className="font-mono text-[11px] truncate"
                        style={{ color: 'var(--text-muted)' }}
                        title={importPath}
                      >
                        {importPath}
                      </div>
                    </div>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>
                      尚未选择 {format.toUpperCase()} 文件
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handlePickImportFile}
                  className="btn-ferro shrink-0"
                >
                  <span>{importPath ? '重新选择' : '选择文件...'}</span>
                </button>
              </div>

              {format === 'xlsx' && importPath && xlsxSheets.length > 0 && (
                <div
                  className="p-2.5 rounded-xl border space-y-2"
                  style={{
                    background: 'var(--surface-bg)',
                    borderColor: 'var(--border-color)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      选择导入工作表 (Sheet)
                    </span>
                    {xlsxPreview && (
                      <span className="font-mono text-[11px]" style={{ color: 'var(--accent)' }}>
                        {xlsxPreview.headers.length} 列 · {xlsxPreview.totalRows.toLocaleString()} 行
                      </span>
                    )}
                  </div>
                  <FerroSelect
                    value={selectedSheet}
                    options={xlsxSheets.map((s) => ({ value: s, label: s }))}
                    onChange={(nextSheet) => {
                      setSelectedSheet(nextSheet);
                      void loadExcelPreview(importPath, nextSheet);
                    }}
                    mono
                    className="w-full"
                  />
                  {xlsxPreview && xlsxPreview.headers.length > 0 && (
                    <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                      表头列：{xlsxPreview.headers.join(', ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Collapsible Advanced Options (CSV Import / CSV Export) */}
          {(format === 'csv' || (format === 'xlsx' && mode === 'import')) && (
            <div
              className="rounded-xl border overflow-hidden"
              style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
            >
              <button
                type="button"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="w-full px-3 py-2 flex items-center justify-between text-xs font-medium cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 transition"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span className="flex items-center gap-1.5">
                  {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>高级选项</span>
                </span>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {mode === 'import'
                    ? format === 'xlsx'
                      ? '空值识别规则'
                      : '分隔符、空值识别规则'
                    : 'CSV 空值编码'}
                </span>
              </button>

              {advancedOpen && (
                <div
                  className="px-3 pb-3 pt-2 border-t space-y-2.5"
                  style={{ borderColor: 'var(--border-color)' }}
                >
                  {mode === 'import' ? (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {format === 'csv' && (
                          <div className="space-y-1">
                            <span className="block" style={{ color: 'var(--text-secondary)' }}>
                              字段分隔符
                            </span>
                            <FerroSelect
                              value={csvDelimiter}
                              options={[
                                { value: 'comma', label: '逗号 (,)' },
                                { value: 'tab', label: '制表符 (Tab)' },
                                { value: 'semicolon', label: '分号 (;)' },
                              ]}
                              onChange={(val) => setCsvDelimiter(val as CsvDelimiter)}
                              className="w-full"
                            />
                          </div>
                        )}
                        <div className="space-y-1">
                          <span className="block" style={{ color: 'var(--text-secondary)' }}>
                            空值 (NULL) 识别
                          </span>
                          <FerroSelect
                            value={csvNullMode}
                            options={[
                              { value: 'auto', label: '自动识别（空单元格与 \\N 转 NULL）' },
                              { value: 'empty', label: '仅空单元格 "" 转 NULL' },
                              { value: 'backslash_n', label: '仅 \\N 标记转 NULL（无损往返）' },
                              { value: 'both', label: '空单元格与 "NULL" 均转 NULL' },
                              { value: 'none', label: '保留原文本（不转 NULL）' },
                            ]}
                            onChange={(val) => setCsvNullMode(val as CsvNullMode)}
                            className="w-full"
                          />
                        </div>
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        按 500 行/批在事务内写入，失败自动回滚。
                      </div>
                    </>
                  ) : (
                    <div className="space-y-1">
                      <span className="block" style={{ color: 'var(--text-secondary)' }}>
                        NULL 值导出表示方式
                      </span>
                      <FerroSelect
                        value={csvExportNullMode}
                        options={[
                          { value: 'empty', label: '留空单元格（兼容 Excel）' },
                          { value: 'backslash_n', label: '保真标记 \\N（可无损区分空串）' },
                          { value: 'literal_null', label: '文本 NULL' },
                        ]}
                        onChange={(val) => setCsvExportNullMode(val as CsvExportNullMode)}
                        className="w-full"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Live Streaming Progress */}
          {busy && (
            <div
              className="rounded-xl border p-3 space-y-2.5"
              style={{
                background: 'var(--surface-bg)',
                borderColor: 'var(--border-color)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-medium" style={{ color: 'var(--text-primary)' }}>
                  <Loader2 size={14} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="truncate">
                    {cancelling
                      ? '正在中止任务并清理事务...'
                      : progress?.message || (mode === 'export' ? '正在流式导出...' : '正在流式导入...')}
                  </span>
                </span>
                <span
                  className="font-mono text-xs font-bold tabular-nums shrink-0"
                  style={{ color: 'var(--accent)' }}
                >
                  {progress?.percent != null
                    ? `${Math.min(100, Math.max(0, progress.percent)).toFixed(1)}%`
                    : '流式传输中'}
                </span>
              </div>

              <div
                className="w-full h-2 rounded-full overflow-hidden"
                style={{ background: 'rgba(128, 138, 160, 0.18)' }}
              >
                {progress?.percent != null ? (
                  <div
                    className="h-full rounded-full transition-all duration-150"
                    style={{
                      width: `${Math.min(100, Math.max(0, progress.percent))}%`,
                      background: 'var(--accent)',
                    }}
                  />
                ) : (
                  <div
                    className="h-full w-full rounded-full animate-pulse"
                    style={{
                      background: 'linear-gradient(90deg, rgba(56,189,248,0.28), var(--accent), rgba(56,189,248,0.28))',
                    }}
                  />
                )}
              </div>

              <div
                className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono"
                style={{ color: 'var(--text-secondary)' }}
              >
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>已处理: </span>
                  {(progress?.rowsProcessed ?? 0).toLocaleString()} 行
                  {progress?.totalRows != null ? ` / ${progress.totalRows.toLocaleString()}` : ''}
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>速率: </span>
                  {(progress?.rowsPerSec ?? 0).toLocaleString()} 行/秒
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>字节: </span>
                  {progress?.bytesProcessed != null
                    ? `${formatBytes(progress.bytesProcessed)}${
                        progress.totalBytes != null ? ` / ${formatBytes(progress.totalBytes)}` : ''
                      }`
                    : '—'}
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)' }}>耗时: </span>
                  {formatDuration(progress?.elapsedMs ?? 0)}
                </div>
              </div>
            </div>
          )}

          {/* Footer Actions */}
          <div className="pt-2 flex justify-end gap-2">
            {busy && activeTaskIdRef.current ? (
              <button
                type="button"
                disabled={cancelling}
                onClick={handleCancelTask}
                className="btn-ferro disabled:opacity-45 disabled:cursor-not-allowed"
                style={{
                  borderColor: 'rgba(239, 68, 68, 0.45)',
                  color: '#f87171',
                }}
              >
                <OctagonX size={13} />
                <span>{cancelling ? '正在中止...' : '中止任务'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="btn-ferro disabled:opacity-45 disabled:cursor-not-allowed"
              >
                取消
              </button>
            )}
            <button
              type="button"
              disabled={busy || (mode === 'import' ? !canSubmitImport : !canSubmitExport)}
              onClick={mode === 'export' ? handleRunExport : handleRunImport}
              className="btn-ferro btn-ferro-accent disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {busy
                ? '处理中...'
                : mode === 'export'
                  ? !usingSnapshot && exportScope === 'multi'
                    ? format === 'sql'
                      ? '选择保存路径并导出 SQL'
                      : format === 'xlsx'
                        ? '选择保存路径并导出 Excel'
                        : '选择保存文件夹并批量导出'
                    : '选择保存路径并导出'
                  : format === 'sql'
                    ? '执行 SQL 导入'
                    : '开始导入'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
