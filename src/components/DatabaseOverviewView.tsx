import React, { useEffect, useMemo, useState } from 'react';
import {
  Database,
  Download,
  Edit3,
  Eye,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  DatabaseNode,
  TableObject,
} from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface DatabaseOverviewViewProps {
  tabId: string;
  isActive?: boolean;
  conn: ConnectionConfig;
  database: string;
  dbNode?: DatabaseNode;
  isLoadingTables?: boolean;
  initialKindFilter?: 'all' | 'table' | 'view';
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onEnsureTablesLoaded: () => void;
  onRefreshTables: () => void;
  onOpenTableData: (tableName: string) => void;
  onOpenTableDesigner: (tableName: string) => void;
  onRenameTable: (tableName: string) => void;
  onNewTable: () => void;
  onDropTable: (tableName: string, tableKind: 'table' | 'view') => void;
  onNewQuery: (initialSql?: string) => void;
  onOpenImport: () => void;
  onOpenExport: (tableName: string) => void;
}

export const DatabaseOverviewView: React.FC<DatabaseOverviewViewProps> = ({
  tabId,
  isActive = true,
  conn,
  database,
  dbNode,
  isLoadingTables = false,
  initialKindFilter,
  onMetricsChange,
  onEnsureTablesLoaded,
  onRefreshTables,
  onOpenTableData,
  onOpenTableDesigner,
  onRenameTable,
  onNewTable,
  onDropTable,
  onNewQuery,
  onOpenImport,
  onOpenExport,
}) => {
  const [filter, setFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'table' | 'view'>(initialKindFilter ?? 'all');
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const isMongo = conn.driver === 'mongodb';

  useEffect(() => {
    setSelectedTable(null);
  }, [conn.id, database]);

  useEffect(() => {
    if (initialKindFilter) {
      setKindFilter(initialKindFilter);
    }
  }, [initialKindFilter]);

  useEffect(() => {
    if (!isActive || !selectedTable) return;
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
      if (e.key === 'Enter') {
        e.preventDefault();
        onOpenTableData(selectedTable);
      } else if (e.key === 'F2') {
        e.preventDefault();
        onRenameTable(selectedTable);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, selectedTable, onOpenTableData, onRenameTable]);

  useEffect(() => {
    if (dbNode && dbNode.tablesLoaded === false && !isLoadingTables) {
      onEnsureTablesLoaded();
    }
  }, [dbNode, isLoadingTables, onEnsureTablesLoaded]);

  const tables = useMemo<TableObject[]>(() => dbNode?.tables ?? [], [dbNode?.tables]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return tables.filter((t) => {
      const kind: 'table' | 'view' = t.kind === 'view' ? 'view' : 'table';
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
      rowLabel: isMongo ? `共 ${tables.length} 个集合` : `共 ${tables.length} 张表/视图`,
      latencyMs: 0,
      statusText: `${conn.name} / ${database}`,
      pendingCount: 0,
    });
  }, [tabId, tables.length, conn.name, database, isMongo, onMetricsChange]);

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
              placeholder={isMongo ? '搜索集合...' : '搜索表名/描述...'}
              className="input-ferro pl-7 w-44 text-xs"
            />
          </div>

          {!isMongo && (
            <div
              className="inline-flex items-center p-0.5 rounded-lg border text-xs"
              style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
            >
              {(
                [
                  ['all', '全部'],
                  ['table', '数据表'],
                  ['view', '视图'],
                ] as const
              ).map(([k, label]) => (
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
          <button type="button" onClick={onNewTable} className="btn-ferro btn-ferro-accent">
            <Plus size={13} />
            <span>{isMongo ? '新建集合' : '新建数据表'}</span>
          </button>
          <button type="button" onClick={() => onNewQuery()} className="btn-ferro">
            <TerminalSquare size={13} />
            <span>{isMongo ? '命令终端' : '新建查询'}</span>
          </button>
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
              <th style={{ width: 96 }}>类型</th>
              <th style={{ width: 120 }}>估算行数</th>
              <th>描述</th>
              <th style={{ width: 320, minWidth: 320, textAlign: 'left' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {isLoadingTables && tables.length === 0 ? (
              <tr>
                <td colSpan={6} className="text-center py-10" style={{ color: 'var(--text-muted)' }}>
                  {isMongo ? '正在加载集合清单...' : '正在加载数据表清单...'}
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
                          : '没有匹配的数据表或视图'
                        : isMongo
                          ? '当前数据库暂无集合'
                          : '当前数据库暂无数据表'}
                    </span>
                    {!filter && (
                      <button type="button" onClick={onNewTable} className="btn-ferro">
                        <Plus size={13} />
                        <span>{isMongo ? '新建第一个集合' : '新建第一张表'}</span>
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              filtered.map((tbl, idx) => {
                const kind: 'table' | 'view' = tbl.kind === 'view' ? 'view' : 'table';
                const isSelected = selectedTable === tbl.name;
                return (
                  <tr
                    key={tbl.name}
                    onClick={() => setSelectedTable(tbl.name)}
                    onDoubleClick={() => onOpenTableData(tbl.name)}
                    title="单击选中，双击打开数据表"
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
                        {kind === 'view' ? (
                          <Eye size={14} style={{ color: 'var(--accent)' }} />
                        ) : (
                          <Table2
                            size={14}
                            style={{ color: isSelected ? 'var(--accent)' : 'var(--text-muted)' }}
                          />
                        )}
                        <span>{tbl.name}</span>
                      </div>
                    </td>
                    <td>
                      <span
                        className="px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold"
                        style={{
                          background: kind === 'view' ? 'var(--accent-soft)' : 'var(--surface-hover)',
                          color: kind === 'view' ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {isMongo ? 'COLLECTION' : kind === 'view' ? 'VIEW' : 'TABLE'}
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
                              <button
                                type="button"
                                onClick={() => onRenameTable(tbl.name)}
                                className="btn-ferro py-1 px-2 text-[11px] shrink-0"
                                title="重命名表"
                              >
                                <Edit3 size={11} />
                                <span>重命名</span>
                              </button>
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
                        <button
                          type="button"
                          onClick={() => onDropTable(tbl.name, kind)}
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
