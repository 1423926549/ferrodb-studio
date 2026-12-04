import React, { useEffect, useMemo, useState } from 'react';
import {
  Braces,
  CalendarClock,
  ClipboardPaste,
  Code2,
  Copy,
  Database,
  Download,
  Edit3,
  Eye,
  FileCode2,
  GitCompareArrows,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Trash2,
  Upload,
  Wrench,
  Zap,
} from 'lucide-react';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  CopiedTableRef,
  DatabaseNode,
  DbObjectKind,
  OverviewKindFilter,
  TableObject,
} from '../types/ferro';
import {
  buildCallFunctionSql,
  buildCallProcedureSql,
  getSupportedObjectCategories,
} from '../api/tauri';
import { DriverBadge } from './DriverBadge';

interface DatabaseOverviewViewProps {
  tabId: string;
  isActive?: boolean;
  conn: ConnectionConfig;
  database: string;
  dbNode?: DatabaseNode;
  isLoadingTables?: boolean;
  initialKindFilter?: OverviewKindFilter;
  copiedTable?: CopiedTableRef | null;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onEnsureTablesLoaded: () => void;
  onRefreshTables: () => void;
  onOpenTableData: (tableName: string) => void;
  onOpenTableDesigner: (tableName: string) => void;
  onOpenObjectDefinition: (objectKind: DbObjectKind, objectName: string) => void;
  onNewObject: (objectKind: 'procedure' | 'function' | 'trigger' | 'event') => void;
  onRenameTable: (tableName: string) => void;
  onCopyTable?: (tableName: string, rowEstimate?: number | null) => void;
  onPasteTable?: () => void;
  onNewTable: () => void;
  onDropTable: (
    tableName: string,
    tableKind: DbObjectKind,
    extraComment?: string | null,
  ) => void;
  onNewQuery: (initialSql?: string) => void;
  onOpenImport: () => void;
  onOpenExport: (tableName: string) => void;
  onOpenSchemaDiff?: (tableName?: string) => void;
  onOpenErDiagram?: () => void;
}

const KIND_META: Record<
  DbObjectKind,
  { filterLabel: string; badge: string; newLabel?: string }
> = {
  table: { filterLabel: '数据表', badge: 'TABLE' },
  view: { filterLabel: '视图', badge: 'VIEW' },
  procedure: { filterLabel: '存储过程', badge: 'PROC', newLabel: '新建存储过程' },
  function: { filterLabel: '函数', badge: 'FUNC', newLabel: '新建函数' },
  trigger: { filterLabel: '触发器', badge: 'TRIGGER', newLabel: '新建触发器' },
  event: { filterLabel: '事件', badge: 'EVENT', newLabel: '新建事件' },
};

function normalizeObjectKind(raw: string): DbObjectKind {
  if (
    raw === 'view' ||
    raw === 'procedure' ||
    raw === 'function' ||
    raw === 'trigger' ||
    raw === 'event'
  ) {
    return raw;
  }
  return 'table';
}

export const DatabaseOverviewView: React.FC<DatabaseOverviewViewProps> = ({
  tabId,
  isActive = true,
  conn,
  database,
  dbNode,
  isLoadingTables = false,
  initialKindFilter,
  copiedTable,
  onMetricsChange,
  onEnsureTablesLoaded,
  onRefreshTables,
  onOpenTableData,
  onOpenTableDesigner,
  onOpenObjectDefinition,
  onNewObject,
  onRenameTable,
  onCopyTable,
  onPasteTable,
  onNewTable,
  onDropTable,
  onNewQuery,
  onOpenImport,
  onOpenExport,
  onOpenSchemaDiff,
  onOpenErDiagram,
}) => {
  const [filter, setFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<OverviewKindFilter>(initialKindFilter ?? 'all');
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const isMongo = conn.driver === 'mongodb';
  const supportedCategories = useMemo(
    () => getSupportedObjectCategories(conn.driver),
    [conn.driver],
  );

  useEffect(() => {
    setSelectedTable(null);
  }, [conn.id, database]);

  useEffect(() => {
    if (initialKindFilter) {
      setKindFilter(initialKindFilter);
    }
  }, [initialKindFilter]);

  useEffect(() => {
    if (dbNode && dbNode.tablesLoaded === false && !isLoadingTables) {
      onEnsureTablesLoaded();
    }
  }, [dbNode, isLoadingTables, onEnsureTablesLoaded]);

  const tables = useMemo<TableObject[]>(() => dbNode?.tables ?? [], [dbNode?.tables]);

  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('.fixed.inset-0.z-50')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'BUTTON' ||
          target.isContentEditable ||
          Boolean(target.closest('.cm-editor')))
      ) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && !e.altKey && key === 'v' && !isMongo && copiedTable && onPasteTable) {
        e.preventDefault();
        onPasteTable();
        return;
      }

      if (!selectedTable) return;
      const picked = tables.find((t) => t.name === selectedTable);
      const pickedKind = normalizeObjectKind(picked?.kind ?? 'table');

      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        key === 'c' &&
        !isMongo &&
        pickedKind === 'table' &&
        onCopyTable
      ) {
        const textSel = window.getSelection()?.toString();
        if (textSel && textSel.length > 0) return;
        e.preventDefault();
        onCopyTable(selectedTable, picked?.rowEstimate);
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        if (pickedKind === 'table' || pickedKind === 'view') {
          onOpenTableData(selectedTable);
        } else {
          onOpenObjectDefinition(pickedKind, selectedTable);
        }
      } else if (e.key === 'F2' && pickedKind === 'table') {
        e.preventDefault();
        onRenameTable(selectedTable);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActive,
    isMongo,
    selectedTable,
    tables,
    copiedTable,
    onOpenTableData,
    onOpenObjectDefinition,
    onRenameTable,
    onCopyTable,
    onPasteTable,
  ]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return tables.filter((t) => {
      const kind = normalizeObjectKind(t.kind);
      if (kindFilter !== 'all' && kind !== kindFilter) return false;
      if (
        q &&
        !t.name.toLowerCase().includes(q) &&
        !(t.comment ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [tables, filter, kindFilter]);

  useEffect(() => {
    const onRefreshActive = (e: Event) => {
      const detail = (e as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId === tabId) {
        onRefreshTables();
      }
    };
    window.addEventListener('ferro:refresh-active-tab', onRefreshActive);
    return () => window.removeEventListener('ferro:refresh-active-tab', onRefreshActive);
  }, [tabId, onRefreshTables]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: isMongo ? `共 ${tables.length} 个集合` : `共 ${tables.length} 个对象`,
      latencyMs: 0,
      statusText: `${conn.name} / ${database}`,
      pendingCount: 0,
    });
  }, [tabId, tables.length, conn.name, database, isMongo, onMetricsChange]);

  const filterButtons = useMemo<Array<{ key: OverviewKindFilter; label: string }>>(
    () => [
      { key: 'all', label: '全部' },
      ...supportedCategories.map((k) => ({ key: k, label: KIND_META[k].filterLabel })),
    ],
    [supportedCategories],
  );

  const isRoutineCategory =
    kindFilter === 'procedure' ||
    kindFilter === 'function' ||
    kindFilter === 'trigger' ||
    kindFilter === 'event';

  const handlePrimaryCreate = () => {
    if (
      kindFilter === 'procedure' ||
      kindFilter === 'function' ||
      kindFilter === 'trigger' ||
      kindFilter === 'event'
    ) {
      onNewObject(kindFilter);
      return;
    }
    onNewTable();
  };

  const renderObjectIcon = (kind: DbObjectKind, isSelected: boolean) => {
    if (kind === 'view') return <Eye size={14} style={{ color: 'var(--accent)' }} />;
    if (kind === 'procedure') return <Code2 size={14} style={{ color: 'var(--accent)' }} />;
    if (kind === 'function') return <Braces size={14} style={{ color: 'var(--accent)' }} />;
    if (kind === 'trigger') return <Zap size={14} style={{ color: 'var(--warning)' }} />;
    if (kind === 'event') return <CalendarClock size={14} style={{ color: 'var(--success)' }} />;
    return (
      <Table2
        size={14}
        style={{ color: isSelected ? 'var(--accent)' : 'var(--text-muted)' }}
      />
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <DriverBadge driver={conn.driver} />
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-mono text-xs font-semibold"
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
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={isMongo ? '搜索集合...' : '搜索对象名/描述...'}
              className="input-ferro pl-7 w-44 text-xs"
            />
          </div>

          {!isMongo && filterButtons.length > 1 && (
            <div
              className="inline-flex items-center p-0.5 rounded-lg border text-xs"
              style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
            >
              {filterButtons.map(({ key: k, label }) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKindFilter(k)}
                  className="px-2 py-0.5 rounded-md cursor-pointer font-medium transition"
                  style={{
                    background: kindFilter === k ? 'var(--accent-soft)' : 'transparent',
                    color: kindFilter === k ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" onClick={handlePrimaryCreate} className="btn-ferro btn-ferro-accent">
            <Plus size={13} />
            <span>
              {isMongo
                ? '新建集合'
                : isRoutineCategory
                  ? KIND_META[kindFilter].newLabel
                  : '新建数据表'}
            </span>
          </button>
          <button type="button" onClick={() => onNewQuery()} className="btn-ferro">
            <TerminalSquare size={13} />
            <span>{isMongo ? '命令终端' : '新建查询'}</span>
          </button>
          {!isMongo && onOpenErDiagram && (
            <button type="button" onClick={onOpenErDiagram} className="btn-ferro">
              <Network size={13} />
              <span>ER 关系图</span>
            </button>
          )}
          {!isMongo && onOpenSchemaDiff && (
            <button
              type="button"
              onClick={() => onOpenSchemaDiff(selectedTable ?? undefined)}
              className="btn-ferro"
              title="跨库或跨表结构差异对比与同步 DDL 生成"
            >
              <GitCompareArrows size={13} />
              <span>结构对比</span>
            </button>
          )}
          {!isMongo && copiedTable && onPasteTable && (
            <button
              type="button"
              onClick={onPasteTable}
              className="btn-ferro btn-ferro-accent"
              title={`粘贴表「${copiedTable.tableName}」到当前数据库 (Ctrl+V)`}
            >
              <ClipboardPaste size={13} />
              <span>粘贴表 ({copiedTable.tableName})</span>
            </button>
          )}
          {!isMongo && (
            <button type="button" onClick={onOpenImport} className="btn-ferro">
              <Upload size={13} />
              <span>导入</span>
            </button>
          )}
          <button type="button" onClick={onRefreshTables} className="btn-ferro">
            <RefreshCw size={13} className={isLoadingTables ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Tables List */}
      <div className="flex-1 overflow-auto nice-scroll">
        <table className="ferro-table">
          <thead>
            <tr>
              <th style={{ width: 52, textAlign: 'center' }}>#</th>
              <th>名称</th>
              <th style={{ width: 108 }}>类型</th>
              <th style={{ width: 120 }}>估算行数</th>
              <th>描述 / 定义摘要</th>
              <th style={{ width: 320, minWidth: 320, textAlign: 'left' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {isLoadingTables && tables.length === 0 ? (
              <tr>
                <td colSpan={6} className="text-center py-10" style={{ color: 'var(--text-muted)' }}>
                  {isMongo ? '正在加载集合清单...' : '正在加载数据库对象清单...'}
                </td>
              </tr>
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="text-center py-10" style={{ color: 'var(--text-muted)' }}>
                  <div className="flex flex-col items-center gap-2">
                    <span>
                      {filter
                        ? isMongo
                          ? '没有匹配的集合'
                          : '没有匹配的数据库对象'
                        : isMongo
                          ? '当前数据库暂无集合'
                          : kindFilter !== 'all'
                            ? `当前数据库暂无${KIND_META[kindFilter].filterLabel}`
                            : '当前数据库暂无数据表'}
                    </span>
                    {!filter && (kindFilter === 'all' || kindFilter === 'table' || isRoutineCategory) && (
                      <button type="button" onClick={handlePrimaryCreate} className="btn-ferro">
                        <Plus size={13} />
                        <span>
                          {isMongo
                            ? '新建第一个集合'
                            : isRoutineCategory
                              ? KIND_META[kindFilter].newLabel
                              : '新建第一张表'}
                        </span>
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              filtered.map((tbl, idx) => {
                const kind = normalizeObjectKind(tbl.kind);
                const isTableOrView = kind === 'table' || kind === 'view';
                const isSelected = selectedTable === tbl.name;
                return (
                  <tr
                    key={`${kind}:${tbl.name}`}
                    onClick={() => setSelectedTable(tbl.name)}
                    onDoubleClick={() => {
                      if (isTableOrView) onOpenTableData(tbl.name);
                      else onOpenObjectDefinition(kind, tbl.name);
                    }}
                    title={isTableOrView ? '单击选中，双击打开数据表' : '单击选中，双击查看定义'}
                    className="cursor-pointer select-none"
                    style={isSelected ? { background: 'var(--accent-soft)' } : undefined}
                  >
                    <td
                      className="mono-num text-center"
                      style={{ color: isSelected ? 'var(--accent)' : 'var(--text-muted)' }}
                    >
                      {idx + 1}
                    </td>
                    <td style={{ maxWidth: 'none' }}>
                      <div
                        className="flex items-center gap-2 font-mono font-semibold"
                        style={{ color: isSelected ? 'var(--accent)' : 'var(--text-primary)' }}
                      >
                        {renderObjectIcon(kind, isSelected)}
                        <span>{tbl.name}</span>
                      </div>
                    </td>
                    <td>
                      <span
                        className="px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold"
                        style={{
                          background: kind !== 'table' ? 'var(--accent-soft)' : 'var(--surface-hover)',
                          color: kind !== 'table' ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {isMongo ? 'COLLECTION' : KIND_META[kind].badge}
                      </span>
                    </td>
                    <td className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                      {tbl.rowEstimate !== null && tbl.rowEstimate !== undefined
                        ? tbl.rowEstimate.toLocaleString()
                        : '-'}
                    </td>
                    <td
                      style={{ color: tbl.comment ? 'var(--text-secondary)' : 'var(--text-muted)' }}
                      title={tbl.comment || undefined}
                    >
                      <span className="block truncate max-w-[320px]">{tbl.comment || '-'}</span>
                    </td>
                    <td
                      style={{ maxWidth: 'none', overflow: 'visible', width: 320, minWidth: 320 }}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex items-center justify-start gap-1.5 whitespace-nowrap">
                        {isTableOrView ? (
                          <>
                            <button
                              type="button"
                              onClick={() => onOpenTableData(tbl.name)}
                              className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                            >
                              {isMongo ? '浏览文档' : '查看数据'}
                            </button>
                            {!isMongo && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onOpenTableDesigner(tbl.name)}
                                  className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                  title="设计表结构"
                                >
                                  <Wrench size={11} />
                                  <span>结构</span>
                                </button>
                                {kind === 'table' && (
                                  <>
                                    {onCopyTable && (
                                      <button
                                        type="button"
                                        onClick={() => onCopyTable(tbl.name, tbl.rowEstimate)}
                                        className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                        title="复制表 (Ctrl+C)"
                                      >
                                        <Copy size={11} />
                                        <span>复制</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => onRenameTable(tbl.name)}
                                      className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                      title="重命名表"
                                    >
                                      <Edit3 size={11} />
                                      <span>重命名</span>
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={() => onOpenExport(tbl.name)}
                                  className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                  title="导出此表"
                                >
                                  <Download size={11} />
                                </button>
                              </>
                            )}
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => onOpenObjectDefinition(kind, tbl.name)}
                              className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                              title="在 SQL 查询页打开定义 DDL"
                            >
                              <FileCode2 size={11} />
                              <span>查看定义</span>
                            </button>
                            {(kind === 'procedure' || kind === 'function') && (
                              <button
                                type="button"
                                onClick={() =>
                                  onNewQuery(
                                    kind === 'procedure'
                                      ? buildCallProcedureSql(conn.driver, database, tbl.name)
                                      : buildCallFunctionSql(conn.driver, database, tbl.name),
                                  )
                                }
                                className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                title={kind === 'procedure' ? '生成调用存储过程 SQL' : '生成调用函数 SQL'}
                              >
                                <Play size={11} />
                                <span>调用</span>
                              </button>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => onDropTable(tbl.name, kind, tbl.comment)}
                          className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                          style={{ color: 'var(--danger)' }}
                          title={`删除 ${tbl.name}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
