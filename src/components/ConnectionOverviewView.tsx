import React, { useEffect, useMemo, useState } from 'react';
import { Database, Plus, RefreshCw, Search, TerminalSquare, Trash2 } from 'lucide-react';
import type { CapsuleMetrics, ConnectionConfig, ObjectTree } from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface ConnectionOverviewViewProps {
  tabId: string;
  conn: ConnectionConfig;
  tree?: ObjectTree;
  isRefreshing?: boolean;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onOpenDatabase: (database: string) => void;
  onNewDatabase: () => void;
  onDropDatabase: (database: string) => void;
  onNewQuery: (database?: string) => void;
  onRefreshTree: () => void;
}

export const ConnectionOverviewView: React.FC<ConnectionOverviewViewProps> = ({
  tabId,
  conn,
  tree,
  isRefreshing = false,
  onMetricsChange,
  onOpenDatabase,
  onNewDatabase,
  onDropDatabase,
  onNewQuery,
  onRefreshTree,
}) => {
  const [filter, setFilter] = useState('');
  const databases = useMemo(() => tree?.databases ?? [], [tree?.databases]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return databases;
    return databases.filter((db) => db.name.toLowerCase().includes(q));
  }, [databases, filter]);

  useEffect(() => {
    const onRefreshActive = (e: Event) => {
      const detail = (e as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId === tabId) {
        onRefreshTree();
      }
    };
    window.addEventListener('ferro:refresh-active-tab', onRefreshActive);
    return () => window.removeEventListener('ferro:refresh-active-tab', onRefreshActive);
  }, [tabId, onRefreshTree]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `共 ${databases.length} 个数据库`,
      latencyMs: 0,
      statusText: `连接 · ${conn.name}`,
      pendingCount: 0,
    });
  }, [tabId, databases.length, conn.name, onMetricsChange]);

  const canCreateOrDropDb =
    conn.driver === 'mysql' || conn.driver === 'postgres' || conn.driver === 'mssql';
  const targetSummary =
    conn.driver === 'sqlite'
      ? conn.filePath || '本地 SQLite 文件'
      : `${conn.host ?? '127.0.0.1'}:${conn.port ?? ''}`;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
          <DriverBadge driver={conn.driver} />
          <span className="text-xs font-bold truncate">{conn.name}</span>
          <span className="text-xs font-mono truncate" style={{ color: 'var(--text-muted)' }}>
            {targetSummary}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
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
              placeholder="搜索数据库..."
              className="input-ferro pl-7 w-44 text-xs"
            />
          </div>

          {canCreateOrDropDb && (
            <button type="button" onClick={onNewDatabase} className="btn-ferro btn-ferro-accent">
              <Plus size={13} />
              <span>新建数据库</span>
            </button>
          )}

          {conn.driver !== 'redis' && conn.driver !== 'mongodb' && (
            <button type="button" onClick={() => onNewQuery(databases[0]?.name)} className="btn-ferro">
              <TerminalSquare size={13} />
              <span>新建查询</span>
            </button>
          )}

          <button
            type="button"
            disabled={isRefreshing}
            onClick={onRefreshTree}
            className="btn-ferro disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
            <span>{isRefreshing ? '刷新中...' : '刷新'}</span>
          </button>
        </div>
      </div>

      {/* Database Cards Grid */}
      <div className="flex-1 overflow-auto nice-scroll p-4">
        {filtered.length === 0 ? (
          <div
            className="h-full min-h-[220px] flex flex-col items-center justify-center gap-2 text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            <Database size={24} className="opacity-50" />
            <span>{filter ? '未找到匹配的数据库' : '当前连接下暂无可用数据库'}</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {filtered.map((db) => {
              const subtitle =
                conn.driver === 'redis'
                  ? 'Redis 键值空间 · 点击浏览 Key 与命令行'
                  : conn.driver === 'mongodb'
                    ? db.tablesLoaded === false
                      ? 'MongoDB 数据库 · 点击浏览集合与命令行'
                      : `${db.tables.length} 个集合`
                    : db.tablesLoaded === false
                      ? '点击打开数据库对象清单'
                      : `${db.tables.length} 个数据库对象`;

              return (
                <div
                  key={db.name}
                  onClick={() => onOpenDatabase(db.name)}
                  className="p-3.5 rounded-xl border cursor-pointer transition hover:opacity-95 flex flex-col justify-between gap-3 group"
                  style={{
                    background: 'var(--island-bg)',
                    borderColor: 'var(--border-color)',
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        <Database size={16} />
                      </div>
                      <div className="min-w-0">
                        <div className="font-mono text-xs font-bold truncate">{db.name}</div>
                        <div className="text-[11px] truncate mt-0.5" style={{ color: 'var(--text-muted)' }}>
                          {subtitle}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div
                    className="pt-2 border-t flex items-center justify-between gap-2 text-[11px]"
                    style={{ borderColor: 'var(--border-color)' }}
                  >
                    <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                      {conn.driver === 'redis'
                        ? '打开键值库 →'
                        : conn.driver === 'mongodb'
                          ? '浏览集合 →'
                          : '查看所有表 →'}
                    </span>

                    {conn.driver !== 'redis' && conn.driver !== 'mongodb' && (
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => onNewQuery(db.name)}
                          className="p-1 rounded-md hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
                          style={{ color: 'var(--text-secondary)' }}
                          title={`在 ${db.name} 中新建查询`}
                        >
                          <TerminalSquare size={12} />
                        </button>
                        {canCreateOrDropDb && (
                          <button
                            type="button"
                            onClick={() => onDropDatabase(db.name)}
                            className="p-1 rounded-md hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
                            style={{ color: 'var(--danger)' }}
                            title={`删除数据库 ${db.name}`}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
