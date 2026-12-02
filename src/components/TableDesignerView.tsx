import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Edit3,
  FileCode2,
  Link2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import { copyTextToClipboard } from '../utils/clipboard';
import { FerroCombobox, type FerroComboboxOption } from './FerroCombobox';
import type {
  CapsuleMetrics,
  ColumnDef,
  ConnectionConfig,
  ForeignKeyDef,
  IndexDef,
} from '../types/ferro';

function quoteIdentSql(driver: ConnectionConfig['driver'], ident: string): string {
  if (driver === 'mysql') return `\`${ident.replace(/`/g, '``')}\``;
  return `"${ident.replace(/"/g, '""')}"`;
}

interface TableDesignerViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database?: string;
  tableName: string;
  isNewTable?: boolean;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onTableCreatedOrAltered: (newTableName: string) => void;
  onRequestRename?: () => void;
  onRequestProdConfirm: (ddlSql: string, onConfirm: () => Promise<void>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DEFAULT_TYPES: Record<string, FerroComboboxOption[]> = {
  sqlite: [
    { value: 'INTEGER', description: '整型' },
    { value: 'TEXT', description: '文本' },
    { value: 'REAL', description: '浮点' },
    { value: 'NUMERIC', description: '数值' },
    { value: 'BLOB', description: '二进制' },
    { value: 'DATETIME', description: '日期时间' },
    { value: 'BOOLEAN', description: '布尔' },
  ],
  mysql: [
    { value: 'BIGINT', description: '长整型' },
    { value: 'INT', description: '整型' },
    { value: 'TINYINT', description: '微整型' },
    { value: 'SMALLINT', description: '短整型' },
    { value: 'VARCHAR', description: '变长字符串' },
    { value: 'CHAR', description: '定长字符串' },
    { value: 'TEXT', description: '长文本' },
    { value: 'MEDIUMTEXT', description: '中长文本' },
    { value: 'DECIMAL', description: '高精度小数' },
    { value: 'DOUBLE', description: '双精度浮点' },
    { value: 'FLOAT', description: '单精度浮点' },
    { value: 'DATETIME', description: '日期时间' },
    { value: 'TIMESTAMP', description: '时间戳' },
    { value: 'DATE', description: '日期' },
    { value: 'JSON', description: 'JSON 对象' },
    { value: 'BOOLEAN', description: '布尔' },
    { value: 'BLOB', description: '二进制' },
  ],
  postgres: [
    { value: 'BIGINT', description: '长整型' },
    { value: 'INT4', description: '整型' },
    { value: 'SMALLINT', description: '短整型' },
    { value: 'VARCHAR', description: '变长字符串' },
    { value: 'TEXT', description: '长文本' },
    { value: 'NUMERIC', description: '高精度小数' },
    { value: 'DOUBLE PRECISION', description: '双精度浮点' },
    { value: 'TIMESTAMPTZ', description: '带时区时间' },
    { value: 'TIMESTAMP', description: '时间戳' },
    { value: 'DATE', description: '日期' },
    { value: 'JSONB', description: '二进制 JSON' },
    { value: 'JSON', description: 'JSON 对象' },
    { value: 'UUID', description: 'UUID' },
    { value: 'BOOL', description: '布尔' },
    { value: 'BYTEA', description: '二进制' },
  ],
  mssql: [
    { value: 'BIGINT', description: '长整型' },
    { value: 'INT', description: '整型' },
    { value: 'SMALLINT', description: '短整型' },
    { value: 'TINYINT', description: '微整型' },
    { value: 'NVARCHAR', description: 'Unicode 变长' },
    { value: 'VARCHAR', description: '变长字符串' },
    { value: 'NCHAR', description: 'Unicode 定长' },
    { value: 'TEXT', description: '长文本' },
    { value: 'DECIMAL', description: '高精度小数' },
    { value: 'FLOAT', description: '浮点' },
    { value: 'DATETIME2', description: '日期时间' },
    { value: 'DATE', description: '日期' },
    { value: 'BIT', description: '布尔' },
    { value: 'UNIQUEIDENTIFIER', description: 'UUID' },
    { value: 'VARBINARY', description: '二进制' },
  ],
  oracle: [
    { value: 'NUMBER', description: '数值/整型/浮点' },
    { value: 'VARCHAR2', description: '变长字符串' },
    { value: 'NVARCHAR2', description: 'Unicode 变长' },
    { value: 'CHAR', description: '定长字符串' },
    { value: 'CLOB', description: '大文本' },
    { value: 'NCLOB', description: 'Unicode 大文本' },
    { value: 'DATE', description: '日期时间' },
    { value: 'TIMESTAMP', description: '高精度时间戳' },
    { value: 'BLOB', description: '二进制大对象' },
    { value: 'RAW', description: '定长二进制' },
    { value: 'FLOAT', description: '浮点' },
  ],
};

export const TableDesignerView: React.FC<TableDesignerViewProps> = ({
  tabId,
  conn,
  database,
  tableName,
  isNewTable = false,
  onMetricsChange,
  onTableCreatedOrAltered,
  onRequestRename,
  onRequestProdConfirm,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<'columns' | 'indexes' | 'fks' | 'ddl'>('columns');
  const [ddlMode, setDdlMode] = useState<'diff' | 'full'>('diff');
  const [editingTableName, setEditingTableName] = useState(
    isNewTable ? 'new_table' : tableName,
  );
  const [origTableComment, setOrigTableComment] = useState('');
  const [tableComment, setTableComment] = useState('');
  const [origColumns, setOrigColumns] = useState<ColumnDef[]>([]);
  const [columns, setColumns] = useState<ColumnDef[]>([]);
  const [origIndexes, setOrigIndexes] = useState<IndexDef[]>([]);
  const [indexes, setIndexes] = useState<IndexDef[]>([]);
  const [origForeignKeys, setOrigForeignKeys] = useState<ForeignKeyDef[]>([]);
  const [foreignKeys, setForeignKeys] = useState<ForeignKeyDef[]>([]);
  const [ddlPreview, setDdlPreview] = useState('');
  const [fullCreateDdl, setFullCreateDdl] = useState('');
  const [fullCreateSource, setFullCreateSource] = useState<'native' | 'generated'>('generated');
  const [loadingFullDdl, setLoadingFullDdl] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fieldSearch, setFieldSearch] = useState('');
  const [onlyCommented, setOnlyCommented] = useState(false);
  const [ddlHeight, setDdlHeight] = useState(192);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setFieldSearch('');
    setOnlyCommented(false);
  }, [conn.id, database, tableName]);

  useEffect(() => {
    if (!isNewTable) {
      setEditingTableName(tableName);
    }
  }, [isNewTable, tableName]);

  const loadSchema = useCallback(async () => {
    if (isNewTable) {
      setOrigTableComment('');
      setTableComment('');
      setOrigColumns([]);
      setColumns([]);
      setOrigIndexes([]);
      setIndexes([]);
      setOrigForeignKeys([]);
      setForeignKeys([]);
      return;
    }

    setLoading(true);
    try {
      const sch = await api.getTableSchema(conn.id, database, tableName);
      setOrigTableComment(sch.tableComment ?? '');
      setTableComment(sch.tableComment ?? '');
      setOrigColumns(sch.columns);
      setColumns(sch.columns.map((c) => ({ ...c })));
      setOrigIndexes(sch.indexes);
      setIndexes(sch.indexes.map((i) => ({ ...i, columns: [...i.columns] })));
      setOrigForeignKeys(sch.foreignKeys ?? []);
      setForeignKeys(
        (sch.foreignKeys ?? []).map((fk) => ({
          ...fk,
          columns: [...fk.columns],
          refColumns: [...fk.refColumns],
        })),
      );
    } catch (err) {
      onNotify(`加载表结构失败: ${String(err)}`, true);
    } finally {
      setLoading(false);
    }
  }, [conn.id, conn.driver, database, tableName, isNewTable, onNotify]);

  useEffect(() => {
    loadSchema();
  }, [loadSchema]);

  useEffect(() => {
    const onRefreshActive = (e: Event) => {
      const detail = (e as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId === tabId && !isNewTable) {
        void loadSchema();
      }
    };
    window.addEventListener('ferro:refresh-active-tab', onRefreshActive);
    return () => window.removeEventListener('ferro:refresh-active-tab', onRefreshActive);
  }, [tabId, isNewTable, loadSchema]);

  const hasUnsavedStructureChanges = useMemo(() => {
    if (isNewTable) return true;
    if (editingTableName !== tableName) return true;
    return (
      origTableComment !== tableComment ||
      JSON.stringify(origColumns) !== JSON.stringify(columns) ||
      JSON.stringify(origIndexes) !== JSON.stringify(indexes) ||
      JSON.stringify(origForeignKeys) !== JSON.stringify(foreignKeys)
    );
  }, [
    isNewTable,
    editingTableName,
    tableName,
    origTableComment,
    tableComment,
    origColumns,
    columns,
    origIndexes,
    indexes,
    origForeignKeys,
    foreignKeys,
  ]);

  const loadFullCreateDdl = useCallback(async () => {
    const targetName = editingTableName.trim() || tableName || 'new_table';
    if (columns.length === 0) {
      setFullCreateDdl('-- 暂无字段，请先添加字段或等待表结构加载');
      setFullCreateSource('generated');
      return;
    }
    setLoadingFullDdl(true);
    try {
      if (!isNewTable && !hasUnsavedStructureChanges) {
        if (conn.driver === 'mysql') {
          const qualified = database
            ? `${quoteIdentSql('mysql', database)}.${quoteIdentSql('mysql', tableName)}`
            : quoteIdentSql('mysql', tableName);
          try {
            const res = await api.executeSql({
              connectionId: conn.id,
              database,
              sql: `SHOW CREATE TABLE ${qualified};`,
            });
            const row = res.rows[0];
            if (row && row.length >= 2) {
              const ddlVal = row[1];
              if (typeof ddlVal === 'string' && ddlVal.trim()) {
                const clean = ddlVal.trim().endsWith(';') ? ddlVal.trim() : `${ddlVal.trim()};`;
                setFullCreateDdl(clean);
                setFullCreateSource('native');
                return;
              }
            }
          } catch {
            // Fall back to dialect DDL generator below
          }
        } else if (conn.driver === 'sqlite') {
          const escaped = tableName.replace(/'/g, "''");
          try {
            const tblRes = await api.executeSql({
              connectionId: conn.id,
              database,
              sql: `SELECT sql FROM sqlite_master WHERE type IN ('table', 'view') AND name = '${escaped}';`,
            });
            const idxRes = await api.executeSql({
              connectionId: conn.id,
              database,
              sql: `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = '${escaped}' AND sql IS NOT NULL;`,
            });
            const parts: string[] = [];
            const tblSql = tblRes.rows[0]?.[0];
            if (typeof tblSql === 'string' && tblSql.trim()) {
              parts.push(tblSql.trim().endsWith(';') ? tblSql.trim() : `${tblSql.trim()};`);
            }
            for (const r of idxRes.rows) {
              if (typeof r[0] === 'string' && r[0].trim()) {
                parts.push(r[0].trim().endsWith(';') ? r[0].trim() : `${r[0].trim()};`);
              }
            }
            if (parts.length > 0) {
              setFullCreateDdl(parts.join('\n\n'));
              setFullCreateSource('native');
              return;
            }
          } catch {
            // Fall back to dialect DDL generator below
          }
        }
      }

      const generated = await api.generateDdlPreview({
        driver: conn.driver,
        database,
        tableName: targetName,
        isNewTable: true,
        originalColumns: [],
        desiredColumns: columns,
        originalIndexes: [],
        desiredIndexes: indexes,
        originalTableComment: '',
        desiredTableComment: tableComment,
        originalForeignKeys: [],
        desiredForeignKeys: foreignKeys,
      });
      setFullCreateDdl(generated);
      setFullCreateSource('generated');
    } catch (err) {
      setFullCreateDdl(`-- 获取完整建表语句失败: ${String(err)}`);
      setFullCreateSource('generated');
    } finally {
      setLoadingFullDdl(false);
    }
  }, [
    conn.id,
    conn.driver,
    database,
    tableName,
    editingTableName,
    isNewTable,
    hasUnsavedStructureChanges,
    columns,
    indexes,
    tableComment,
    foreignKeys,
  ]);

  useEffect(() => {
    if (subTab === 'ddl' || ddlMode === 'full') {
      void loadFullCreateDdl();
    }
  }, [subTab, ddlMode, loadFullCreateDdl]);

  useEffect(() => {
    if (isNewTable && columns.length === 0) {
      setDdlPreview('-- 请先点击右上角「添加字段」定义表结构');
      return;
    }
    let cancelled = false;
    api
      .generateDdlPreview({
        driver: conn.driver,
        database,
        tableName: editingTableName || 'new_table',
        isNewTable,
        originalColumns: origColumns,
        desiredColumns: columns,
        originalIndexes: origIndexes,
        desiredIndexes: indexes,
        originalTableComment: origTableComment,
        desiredTableComment: tableComment,
        originalForeignKeys: origForeignKeys,
        desiredForeignKeys: foreignKeys,
      })
      .then((sql) => {
        if (!cancelled) setDdlPreview(sql);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    conn.driver,
    database,
    editingTableName,
    isNewTable,
    origColumns,
    columns,
    origIndexes,
    indexes,
    origTableComment,
    tableComment,
    origForeignKeys,
    foreignKeys,
  ]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `${columns.length} 字段 · ${indexes.length} 索引${foreignKeys.length > 0 ? ` · ${foreignKeys.length} 外键` : ''}`,
      latencyMs: 0,
      statusText: isNewTable ? `新建表: ${editingTableName}` : `设计: ${tableName}`,
      pendingCount: 0,
    });
  }, [
    tabId,
    columns.length,
    indexes.length,
    foreignKeys.length,
    isNewTable,
    editingTableName,
    tableName,
    onMetricsChange,
  ]);

  const typeOptions = DEFAULT_TYPES[conn.driver] ?? DEFAULT_TYPES.mysql;

  const commentedCount = useMemo(
    () => columns.filter((c) => Boolean(c.comment && c.comment.trim())).length,
    [columns],
  );

  const filteredColumns = useMemo(() => {
    const q = fieldSearch.trim().toLowerCase();
    const indexed = columns.map((col, origIdx) => ({ col, origIdx }));
    return indexed.filter(({ col }) => {
      if (onlyCommented && !(col.comment && col.comment.trim())) return false;
      if (!q) return true;
      return (
        col.name.toLowerCase().includes(q) ||
        col.dataType.toLowerCase().includes(q) ||
        (col.comment ?? '').toLowerCase().includes(q) ||
        (col.defaultValue ?? '').toLowerCase().includes(q)
      );
    });
  }, [columns, fieldSearch, onlyCommented]);

  const updateCol = (idx: number, patch: Partial<ColumnDef>) => {
    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const moveColumn = (fromIdx: number, dir: -1 | 1) => {
    setColumns((prev) => {
      const toIdx = fromIdx + dir;
      if (toIdx < 0 || toIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const addColumn = () => {
    setFieldSearch('');
    setOnlyCommented(false);
    setColumns((prev) => [
      ...prev,
      {
        name: `col_${prev.length + 1}`,
        dataType: typeOptions[1]?.value ?? 'VARCHAR',
        length: conn.driver === 'sqlite' ? null : '64',
        nullable: true,
        isPrimaryKey: false,
        autoIncrement: false,
        defaultValue: null,
        comment: null,
      },
    ]);
  };

  const addIndex = () => {
    const firstCol = columns[0]?.name;
    setIndexes((prev) => [
      ...prev,
      {
        name: `idx_${editingTableName}_${prev.length + 1}`,
        columns: firstCol ? [firstCol] : [],
        isUnique: false,
        method: 'BTREE',
      },
    ]);
  };

  const addForeignKey = () => {
    const firstCol = columns[0]?.name;
    setForeignKeys((prev) => [
      ...prev,
      {
        name: `fk_${editingTableName}_${prev.length + 1}`,
        columns: firstCol ? [firstCol] : [],
        refTable: '',
        refColumns: ['id'],
        onDelete: 'RESTRICT',
        onUpdate: 'RESTRICT',
      },
    ]);
  };

  const executeApplyDdl = async () => {
    const targetTableName = editingTableName.trim();
    if (isNewTable) {
      if (!targetTableName) {
        onNotify('请输入表名', true);
        return;
      }
      if (columns.length === 0) {
        onNotify('请至少添加一个字段后再创建数据表', true);
        return;
      }
      if (columns.some((c) => !c.name.trim())) {
        onNotify('存在未填写字段名的列，请补充完整', true);
        return;
      }
    }
    const trimmedPreview = ddlPreview.trim();
    if (
      !trimmedPreview ||
      trimmedPreview.startsWith('-- 暂无结构变更') ||
      trimmedPreview.startsWith('-- 请先')
    ) {
      onNotify('当前没有检测到需要执行的 DDL 变更');
      return;
    }
    try {
      await api.applyDdl({
        connectionId: conn.id,
        database,
        ddlSql: ddlPreview,
      });
      onNotify(
        isNewTable
          ? `数据表 "${targetTableName}" 创建成功`
          : `DDL 执行成功 (${targetTableName})`,
      );
      onTableCreatedOrAltered(targetTableName);
      if (!isNewTable) await loadSchema();
    } catch (err) {
      onNotify(`DDL 执行失败: ${String(err)}`, true);
    }
  };

  const handleApplyClick = () => {
    if (conn.env === 'prod') {
      onRequestProdConfirm(ddlPreview, executeApplyDdl);
    } else {
      executeApplyDdl();
    }
  };

  const startDdlResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = ddlHeight;
    const containerH = splitContainerRef.current?.clientHeight ?? 640;
    const maxH = Math.max(180, containerH - 150);

    const handleMouseMove = (ev: MouseEvent) => {
      const next = Math.max(96, Math.min(maxH, startH + (startY - ev.clientY)));
      setDdlHeight(next);
    };

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          {isNewTable && (
            <label className="flex items-center gap-2 text-xs">
              <span style={{ color: 'var(--text-secondary)' }}>表名:</span>
              <input
                type="text"
                value={editingTableName}
                placeholder="请输入表名"
                onChange={(e) => setEditingTableName(e.target.value)}
                className="input-ferro font-mono font-semibold w-44"
              />
            </label>
          )}
          <label className="flex items-center gap-1.5 text-xs">
            <span style={{ color: 'var(--text-muted)' }}>表注释:</span>
            <input
              type="text"
              value={tableComment}
              placeholder="表备注（可选）"
              onChange={(e) => setTableComment(e.target.value)}
              className="input-ferro w-40 text-xs"
            />
          </label>
          <button
            type="button"
            onClick={() => setSubTab('columns')}
            className={`btn-ferro ${subTab === 'columns' ? 'btn-ferro-accent' : ''}`}
          >
            字段结构 ({columns.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('indexes')}
            className={`btn-ferro ${subTab === 'indexes' ? 'btn-ferro-accent' : ''}`}
          >
            索引管理 ({indexes.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('fks')}
            className={`btn-ferro ${subTab === 'fks' ? 'btn-ferro-accent' : ''}`}
          >
            <Link2 size={13} />
            <span>外键管理 ({foreignKeys.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('ddl')}
            className={`btn-ferro ${subTab === 'ddl' ? 'btn-ferro-accent' : ''}`}
          >
            <FileCode2 size={13} />
            <span>建表语句</span>
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {subTab === 'columns' && (
            <>
              <div className="relative flex items-center">
                <Search
                  size={13}
                  className="absolute left-2.5 pointer-events-none"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  type="text"
                  value={fieldSearch}
                  onChange={(e) => setFieldSearch(e.target.value)}
                  placeholder="搜索字段名 / 类型 / 注释..."
                  className="input-ferro pl-7 pr-6 w-52 text-xs"
                />
                {fieldSearch && (
                  <button
                    type="button"
                    onClick={() => setFieldSearch('')}
                    className="absolute right-2 opacity-65 hover:opacity-100 cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                    title="清空搜索"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setOnlyCommented((v) => !v)}
                className={`btn-ferro ${onlyCommented ? 'btn-ferro-accent' : ''}`}
                title="仅显示填写了注释的字段"
              >
                <span>仅看有注释 ({commentedCount})</span>
              </button>
              {(fieldSearch.trim() || onlyCommented) && (
                <span className="mono-num text-[11px]" style={{ color: 'var(--accent)' }}>
                  匹配 {filteredColumns.length} / {columns.length}
                </span>
              )}
              <button type="button" onClick={addColumn} className="btn-ferro">
                <Plus size={13} />
                <span>添加字段</span>
              </button>
            </>
          )}
          {subTab === 'indexes' && (
            <button type="button" onClick={addIndex} className="btn-ferro">
              <Plus size={13} />
              <span>新建索引</span>
            </button>
          )}
          {subTab === 'fks' && (
            <button type="button" onClick={addForeignKey} className="btn-ferro">
              <Plus size={13} />
              <span>新建外键</span>
            </button>
          )}
          {subTab === 'ddl' && (
            <button
              type="button"
              onClick={async () => {
                const ok = await copyTextToClipboard(fullCreateDdl);
                if (ok) onNotify('完整建表语句已复制到剪贴板');
              }}
              className="btn-ferro"
            >
              <Copy size={13} />
              <span>复制建表语句</span>
            </button>
          )}

          {!isNewTable && onRequestRename && (
            <button type="button" onClick={onRequestRename} className="btn-ferro" title="重命名数据表">
              <Edit3 size={13} />
              <span>重命名表</span>
            </button>
          )}

          {!isNewTable && (
            <button type="button" onClick={loadSchema} className="btn-ferro">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>重新加载</span>
            </button>
          )}

          <button type="button" onClick={handleApplyClick} className="btn-ferro btn-ferro-accent">
            <Play size={13} />
            <span>{isNewTable ? '创建数据表' : '应用结构变更'}</span>
          </button>
        </div>
      </div>

      {/* Editor Tables */}
      <div ref={splitContainerRef} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {subTab === 'columns' ? (
          <div className="flex-1 min-h-0 overflow-auto nice-scroll">
            <table className="ferro-table">
              <thead>
                <tr>
                  <th>字段名</th>
                  <th>数据类型</th>
                  <th>长度/精度</th>
                  <th style={{ width: 92, textAlign: 'center' }}>允许 NULL</th>
                  <th style={{ width: 64, textAlign: 'center' }}>主键</th>
                  <th style={{ width: 64, textAlign: 'center' }}>自增</th>
                  <th>默认值</th>
                  <th>注释</th>
                  <th style={{ width: 96, textAlign: 'center' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredColumns.map(({ col, origIdx }) => {
                  const reorderDisabled =
                    onlyCommented || fieldSearch.trim().length > 0;
                  return (
                    <tr key={origIdx}>
                      <td>
                        <input
                          type="text"
                          value={col.name}
                          onChange={(e) => updateCol(origIdx, { name: e.target.value })}
                          className="input-ferro font-mono w-36 py-1"
                        />
                      </td>
                      <td style={{ overflow: 'visible' }}>
                        <FerroCombobox
                          value={col.dataType}
                          options={typeOptions}
                          onChange={(val) => updateCol(origIdx, { dataType: val })}
                          uppercase
                          mono
                          compact
                          className="w-36"
                          menuMinWidth={210}
                          placeholder="选择或输入类型"
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={col.length ?? ''}
                          placeholder="如 128"
                          onChange={(e) => updateCol(origIdx, { length: e.target.value || null })}
                          className="input-ferro font-mono w-24 py-1"
                        />
                      </td>
                      <td className="text-center">
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          onChange={(e) => updateCol(origIdx, { nullable: e.target.checked })}
                          className="cursor-pointer"
                        />
                      </td>
                      <td className="text-center">
                        <input
                          type="checkbox"
                          checked={col.isPrimaryKey}
                          onChange={(e) => updateCol(origIdx, { isPrimaryKey: e.target.checked })}
                          className="cursor-pointer"
                        />
                      </td>
                      <td className="text-center">
                        <input
                          type="checkbox"
                          checked={Boolean(col.autoIncrement)}
                          onChange={(e) =>
                            updateCol(origIdx, {
                              autoIncrement: e.target.checked,
                              ...(e.target.checked ? { nullable: false } : {}),
                            })
                          }
                          className="cursor-pointer"
                          title="自增 / IDENTITY"
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={col.defaultValue ?? ''}
                          placeholder="默认值"
                          onChange={(e) =>
                            updateCol(origIdx, { defaultValue: e.target.value || null })
                          }
                          className="input-ferro font-mono w-28 py-1"
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={col.comment ?? ''}
                          title={col.comment ?? ''}
                          placeholder="字段备注"
                          onChange={(e) => updateCol(origIdx, { comment: e.target.value || null })}
                          className="input-ferro w-56 py-1"
                        />
                      </td>
                      <td className="text-center">
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            disabled={reorderDisabled || origIdx === 0}
                            onClick={() => moveColumn(origIdx, -1)}
                            className="p-1 rounded cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                            style={{ color: 'var(--text-secondary)' }}
                            title={reorderDisabled ? '筛选状态下暂不可调整字段顺序' : '上移字段'}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            disabled={reorderDisabled || origIdx === columns.length - 1}
                            onClick={() => moveColumn(origIdx, 1)}
                            className="p-1 rounded cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                            style={{ color: 'var(--text-secondary)' }}
                            title={reorderDisabled ? '筛选状态下暂不可调整字段顺序' : '下移字段'}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setColumns((prev) => prev.filter((_, i) => i !== origIdx))
                            }
                            className="p-1 rounded cursor-pointer"
                            style={{ color: 'var(--danger)' }}
                            title="删除字段"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {columns.length > 0 && filteredColumns.length === 0 && (
                  <tr>
                    <td colSpan={9} className="text-center py-8 text-xs" style={{ color: 'var(--text-muted)' }}>
                      {fieldSearch.trim()
                        ? `未找到匹配「${fieldSearch.trim()}」的字段`
                        : '当前没有带注释的字段'}
                    </td>
                  </tr>
                )}
                {columns.length === 0 && (
                  <tr>
                    <td colSpan={9} className="text-center py-10" style={{ color: 'var(--text-muted)' }}>
                      <div className="flex flex-col items-center gap-2.5">
                        <span>暂无字段，点击右上角「添加字段」或下方按钮开始定义表结构</span>
                        <button type="button" onClick={addColumn} className="btn-ferro">
                          <Plus size={13} />
                          <span>添加第一个字段</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : subTab === 'indexes' ? (
          <div className="flex-1 min-h-0 overflow-auto nice-scroll">
            <table className="ferro-table">
              <thead>
                <tr>
                  <th>索引名</th>
                  <th>包含字段 (逗号分隔)</th>
                  <th style={{ width: 92, textAlign: 'center' }}>唯一索引</th>
                  <th>方法</th>
                  <th style={{ width: 56, textAlign: 'center' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {indexes.map((ix, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        type="text"
                        value={ix.name}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono w-48 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={ix.columns.join(', ')}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) =>
                              i === idx
                                ? {
                                    ...x,
                                    columns: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  }
                                : x,
                            ),
                          )
                        }
                        className="input-ferro font-mono w-56 py-1"
                      />
                    </td>
                    <td className="text-center">
                      <input
                        type="checkbox"
                        checked={ix.isUnique}
                        onChange={(e) =>
                          setIndexes((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, isUnique: e.target.checked } : x)),
                          )
                        }
                        className="cursor-pointer"
                      />
                    </td>
                    <td className="font-mono">{ix.method}</td>
                    <td className="text-center">
                      <button
                        type="button"
                        onClick={() => setIndexes((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 rounded cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
                {indexes.length === 0 && (
                  <tr>
                    <td colSpan={5} className="text-center py-8" style={{ color: 'var(--text-muted)' }}>
                      暂无索引，点击右上角「新建索引」添加
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : subTab === 'fks' ? (
          <div className="flex-1 min-h-0 overflow-auto nice-scroll">
            <table className="ferro-table">
              <thead>
                <tr>
                  <th>约束名</th>
                  <th>本表字段 (逗号分隔)</th>
                  <th>引用表名</th>
                  <th>引用字段 (逗号分隔)</th>
                  <th>ON DELETE</th>
                  <th>ON UPDATE</th>
                  <th style={{ width: 56, textAlign: 'center' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {foreignKeys.map((fk, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        type="text"
                        value={fk.name}
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono w-40 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={fk.columns.join(', ')}
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) =>
                              i === idx
                                ? {
                                    ...x,
                                    columns: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  }
                                : x,
                            ),
                          )
                        }
                        className="input-ferro font-mono w-40 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={fk.refTable}
                        placeholder="如 users"
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, refTable: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono w-36 py-1"
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        value={fk.refColumns.join(', ')}
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) =>
                              i === idx
                                ? {
                                    ...x,
                                    refColumns: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  }
                                : x,
                            ),
                          )
                        }
                        className="input-ferro font-mono w-40 py-1"
                      />
                    </td>
                    <td>
                      <select
                        value={fk.onDelete ?? 'RESTRICT'}
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, onDelete: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono py-1"
                      >
                        <option value="RESTRICT">RESTRICT</option>
                        <option value="NO ACTION">NO ACTION</option>
                        <option value="CASCADE">CASCADE</option>
                        <option value="SET NULL">SET NULL</option>
                      </select>
                    </td>
                    <td>
                      <select
                        value={fk.onUpdate ?? 'RESTRICT'}
                        onChange={(e) =>
                          setForeignKeys((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, onUpdate: e.target.value } : x)),
                          )
                        }
                        className="input-ferro font-mono py-1"
                      >
                        <option value="RESTRICT">RESTRICT</option>
                        <option value="NO ACTION">NO ACTION</option>
                        <option value="CASCADE">CASCADE</option>
                        <option value="SET NULL">SET NULL</option>
                      </select>
                    </td>
                    <td className="text-center">
                      <button
                        type="button"
                        onClick={() => setForeignKeys((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 rounded cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
                {foreignKeys.length === 0 && (
                  <tr>
                    <td colSpan={7} className="text-center py-8" style={{ color: 'var(--text-muted)' }}>
                      暂无外键约束，点击右上角「新建外键」添加
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col">
            <div
              className="px-4 py-2 border-b flex items-center justify-between gap-2 text-xs shrink-0"
              style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
            >
              <div className="flex items-center gap-2">
                <span className="font-semibold">
                  完整建表语句 ({conn.driver.toUpperCase()} 方言)
                </span>
                <span
                  className="px-2 py-0.5 rounded font-mono text-[11px]"
                  style={{
                    background:
                      fullCreateSource === 'native' ? 'var(--success-soft)' : 'var(--accent-soft)',
                    color: fullCreateSource === 'native' ? 'var(--success)' : 'var(--accent)',
                  }}
                >
                  {fullCreateSource === 'native' ? '数据库原生 DDL' : '基于当前结构生成'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={loadingFullDdl}
                  onClick={() => void loadFullCreateDdl()}
                  className="btn-ferro disabled:opacity-50"
                >
                  <RefreshCw size={12} className={loadingFullDdl ? 'animate-spin' : ''} />
                  <span>刷新建表语句</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyTextToClipboard(fullCreateDdl);
                    if (ok) onNotify('完整建表语句已复制到剪贴板');
                  }}
                  className="btn-ferro btn-ferro-accent"
                >
                  <Copy size={12} />
                  <span>复制完整建表语句</span>
                </button>
              </div>
            </div>
            <pre
              className="flex-1 overflow-auto nice-scroll p-4 m-0 font-mono text-xs leading-6 select-text cursor-text whitespace-pre-wrap"
              style={{ background: 'var(--surface-bg)', color: 'var(--text-primary)' }}
            >
              {loadingFullDdl ? '-- 正在获取完整建表语句...' : fullCreateDdl}
            </pre>
          </div>
        )}

        {subTab !== 'ddl' && (
          <>
            {/* Resizable Splitter Handle */}
            <div
              role="separator"
              aria-orientation="horizontal"
              title="上下拖拽调整字段编辑区与实时 DDL 预览高度（双击重置）"
              onMouseDown={startDdlResize}
              onDoubleClick={() => setDdlHeight(192)}
              className="h-2 shrink-0 border-y flex items-center justify-center cursor-row-resize select-none group"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
              }}
            >
              <span
                className="w-10 h-0.5 rounded-full transition-all group-hover:w-16"
                style={{ background: 'var(--border-strong)' }}
              />
            </div>

            {/* Live DDL Preview */}
            <div
              className="shrink-0 flex flex-col"
              style={{ height: `${ddlHeight}px`, background: 'var(--island-bg)' }}
            >
              <div
                className="px-4 py-1.5 border-b flex items-center justify-between text-xs shrink-0"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <div className="flex items-center gap-2">
                  <span className="font-semibold">
                    实时 DDL ({conn.driver.toUpperCase()} 方言)
                  </span>
                  <div
                    className="inline-flex items-center p-0.5 rounded-lg border text-[11px]"
                    style={{
                      borderColor: 'var(--border-color)',
                      background: 'var(--surface-bg)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setDdlMode('diff')}
                      className="px-2 py-0.5 rounded-md cursor-pointer font-medium transition"
                      style={{
                        background: ddlMode === 'diff' ? 'var(--accent-soft)' : 'transparent',
                        color: ddlMode === 'diff' ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                    >
                      变更预览
                    </button>
                    <button
                      type="button"
                      onClick={() => setDdlMode('full')}
                      className="px-2 py-0.5 rounded-md cursor-pointer font-medium transition"
                      style={{
                        background: ddlMode === 'full' ? 'var(--accent-soft)' : 'transparent',
                        color: ddlMode === 'full' ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                    >
                      完整建表语句
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const text = ddlMode === 'full' ? fullCreateDdl : ddlPreview;
                    const ok = await copyTextToClipboard(text);
                    if (ok) {
                      onNotify(
                        ddlMode === 'full'
                          ? '完整建表语句已复制到剪贴板'
                          : 'DDL 已复制到剪贴板',
                      );
                    }
                  }}
                  className="btn-ferro"
                >
                  <Copy size={12} />
                  <span>{ddlMode === 'full' ? '复制建表语句' : '复制 DDL'}</span>
                </button>
              </div>
              <pre
                className="flex-1 overflow-auto nice-scroll p-3 m-0 font-mono text-xs leading-5 select-text cursor-text"
                style={{ background: 'var(--surface-bg)', color: 'var(--text-primary)' }}
              >
                {ddlMode === 'full'
                  ? loadingFullDdl
                    ? '-- 正在获取完整建表语句...'
                    : fullCreateDdl
                  : ddlPreview}
              </pre>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
