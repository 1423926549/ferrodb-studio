import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  GitCompareArrows,
  Play,
  RefreshCw,
  TerminalSquare,
} from 'lucide-react';
import { api } from '../api/tauri';
import { copyTextToClipboard } from '../utils/clipboard';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  ObjectTree,
  TableSchema,
} from '../types/ferro';
import { DriverBadge } from './DriverBadge';
import { FerroSelect } from './FerroSelect';

interface SchemaDiffViewProps {
  tabId: string;
  connections: ConnectionConfig[];
  connectedIds: Set<string>;
  trees: Record<string, ObjectTree>;
  initialSourceConnId?: string;
  initialSourceDb?: string;
  initialSourceTable?: string;
  onConnectConn: (conn: ConnectionConfig) => Promise<unknown> | void;
  onLoadDatabaseTables: (connId: string, database: string, force?: boolean) => Promise<void>;
  onOpenSqlTab: (conn: ConnectionConfig, database?: string, initialSql?: string, title?: string) => void;
  onRequestProdConfirm: (sql: string, onConfirm: () => Promise<void>) => void;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

type DiffKind = 'identical' | 'create' | 'alter' | 'drop_target_only';

interface TableDiffEntry {
  tableName: string;
  targetTableName: string;
  kind: DiffKind;
  summary: string[];
  ddl: string;
  srcSchema?: TableSchema;
  dstSchema?: TableSchema;
}

const ALL_TABLES_KEY = '__ALL_TABLES__';

function isSqlDriver(driver: ConnectionConfig['driver']): boolean {
  return driver !== 'redis' && driver !== 'mongodb';
}

function summarizeSchemaChanges(src: TableSchema, dst: TableSchema): string[] {
  const notes: string[] = [];
  if ((src.tableComment ?? '') !== (dst.tableComment ?? '')) {
    notes.push('表注释变更');
  }
  const srcCols = new Map(src.columns.map((c) => [c.name, c]));
  const dstCols = new Map(dst.columns.map((c) => [c.name, c]));

  let added = 0;
  let removed = 0;
  let modified = 0;
  for (const [name, c] of srcCols) {
    const dc = dstCols.get(name);
    if (!dc) {
      added += 1;
    } else if (
      c.dataType.toUpperCase() !== dc.dataType.toUpperCase() ||
      (c.length ?? '') !== (dc.length ?? '') ||
      c.nullable !== dc.nullable ||
      c.isPrimaryKey !== dc.isPrimaryKey ||
      Boolean(c.autoIncrement) !== Boolean(dc.autoIncrement) ||
      (c.defaultValue ?? '') !== (dc.defaultValue ?? '') ||
      (c.comment ?? '') !== (dc.comment ?? '')
    ) {
      modified += 1;
    }
  }
  for (const name of dstCols.keys()) {
    if (!srcCols.has(name)) removed += 1;
  }
  if (added > 0) notes.push(`+${added} 新增字段`);
  if (modified > 0) notes.push(`~${modified} 修改字段`);
  if (removed > 0) notes.push(`-${removed} 删除字段`);

  const commonSrc = src.columns.filter((c) => dstCols.has(c.name)).map((c) => c.name);
  const commonDst = dst.columns.filter((c) => srcCols.has(c.name)).map((c) => c.name);
  if (commonSrc.length > 1 && commonSrc.join('|') !== commonDst.join('|')) {
    notes.push('字段顺序不同');
  }

  const normIdx = (list: TableSchema['indexes']) =>
    list
      .map((i) => `${i.name}:${i.isUnique}:${i.columns.join(',')}`)
      .sort()
      .join(';');
  if (normIdx(src.indexes) !== normIdx(dst.indexes)) {
    notes.push('索引变更');
  }

  const normFk = (list?: TableSchema['foreignKeys']) =>
    (list ?? [])
      .map(
        (f) =>
          `${f.name}:${f.columns.join(',')}->${f.refTable}(${f.refColumns.join(',')}):${f.onDelete ?? ''}:${f.onUpdate ?? ''}`,
      )
      .sort()
      .join(';');
  if (normFk(src.foreignKeys) !== normFk(dst.foreignKeys)) {
    notes.push('外键变更');
  }

  return notes;
}

function quoteTableRef(
  driver: ConnectionConfig['driver'],
  database: string | undefined,
  tableName: string,
): string {
  const q = (id: string) =>
    driver === 'mysql' ? `\`${id.replace(/`/g, '``')}\`` : `"${id.replace(/"/g, '""')}"`;
  return database ? `${q(database)}.${q(tableName)}` : q(tableName);
}

export const SchemaDiffView: React.FC<SchemaDiffViewProps> = ({
  tabId,
  connections,
  connectedIds,
  trees,
  initialSourceConnId,
  initialSourceDb,
  initialSourceTable,
  onConnectConn,
  onLoadDatabaseTables,
  onOpenSqlTab,
  onRequestProdConfirm,
  onMetricsChange,
  onNotify,
}) => {
  const sqlConns = useMemo(
    () => connections.filter((c) => isSqlDriver(c.driver)),
    [connections],
  );

  const [srcConnId, setSrcConnId] = useState<string>(
    () => initialSourceConnId || sqlConns[0]?.id || '',
  );
  const [srcDb, setSrcDb] = useState<string>(() => initialSourceDb || '');
  const [srcTable, setSrcTable] = useState<string>(
    () => initialSourceTable || ALL_TABLES_KEY,
  );

  const [dstConnId, setDstConnId] = useState<string>(
    () => initialSourceConnId || sqlConns[1]?.id || sqlConns[0]?.id || '',
  );
  const [dstDb, setDstDb] = useState<string>('');
  const [dstTable, setDstTable] = useState<string>(
    () => initialSourceTable || ALL_TABLES_KEY,
  );

  const [onlyDiffs, setOnlyDiffs] = useState(true);
  const [comparing, setComparing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [diffs, setDiffs] = useState<TableDiffEntry[]>([]);
  const [expandedTables, setExpandedTables] = useState<Set<string>>(new Set());

  const srcConn = useMemo(
    () => sqlConns.find((c) => c.id === srcConnId) ?? sqlConns[0] ?? null,
    [sqlConns, srcConnId],
  );
  const dstConn = useMemo(
    () => sqlConns.find((c) => c.id === dstConnId) ?? sqlConns[0] ?? null,
    [sqlConns, dstConnId],
  );

  const srcDbs = useMemo(() => (srcConn ? trees[srcConn.id]?.databases ?? [] : []), [srcConn, trees]);
  const dstDbs = useMemo(() => (dstConn ? trees[dstConn.id]?.databases ?? [] : []), [dstConn, trees]);

  useEffect(() => {
    if (!srcDb && srcDbs.length > 0) {
      setSrcDb(srcDbs[0].name);
    }
  }, [srcDb, srcDbs]);

  useEffect(() => {
    if (!dstDb && dstDbs.length > 0) {
      const alt = dstDbs.find((d) => !(dstConnId === srcConnId && d.name === srcDb));
      setDstDb((alt ?? dstDbs[0]).name);
    }
  }, [dstDb, dstDbs, dstConnId, srcConnId, srcDb]);

  // Ensure table lists are loaded when selected databases change
  useEffect(() => {
    if (!srcConn || !connectedIds.has(srcConn.id) || !srcDb) return;
    const node = trees[srcConn.id]?.databases.find((d) => d.name === srcDb);
    if (node?.tablesLoaded === false) {
      void onLoadDatabaseTables(srcConn.id, srcDb);
    }
  }, [srcConn, connectedIds, srcDb, trees, onLoadDatabaseTables]);

  useEffect(() => {
    if (!dstConn || !connectedIds.has(dstConn.id) || !dstDb) return;
    const node = trees[dstConn.id]?.databases.find((d) => d.name === dstDb);
    if (node?.tablesLoaded === false) {
      void onLoadDatabaseTables(dstConn.id, dstDb);
    }
  }, [dstConn, connectedIds, dstDb, trees, onLoadDatabaseTables]);

  const srcTableList = useMemo(() => {
    const node = srcDbs.find((d) => d.name === srcDb);
    return (node?.tables ?? []).filter((t) => t.kind === 'table').map((t) => t.name);
  }, [srcDbs, srcDb]);

  const dstTableList = useMemo(() => {
    const node = dstDbs.find((d) => d.name === dstDb);
    return (node?.tables ?? []).filter((t) => t.kind === 'table').map((t) => t.name);
  }, [dstDbs, dstDb]);

  const diffCount = useMemo(
    () => diffs.filter((d) => d.kind !== 'identical').length,
    [diffs],
  );

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: diffs.length > 0 ? `对比 ${diffs.length} 表 · ${diffCount} 处差异` : '结构对比就绪',
      latencyMs: 0,
      statusText:
        srcConn && dstConn
          ? `${srcConn.name}${srcDb ? `/${srcDb}` : ''} → ${dstConn.name}${dstDb ? `/${dstDb}` : ''}`
          : '选择源库与目标库',
      pendingCount: diffCount,
    });
  }, [tabId, diffs.length, diffCount, srcConn, srcDb, dstConn, dstDb, onMetricsChange]);

  const runCompare = useCallback(async () => {
    if (!srcConn || !dstConn) {
      onNotify('请先选择源连接与目标连接', true);
      return;
    }
    if (!connectedIds.has(srcConn.id)) {
      onNotify(`源连接 "${srcConn.name}" 尚未连接，请先点击连接`, true);
      return;
    }
    if (!connectedIds.has(dstConn.id)) {
      onNotify(`目标连接 "${dstConn.name}" 尚未连接，请先点击连接`, true);
      return;
    }
    if (!srcDb || !dstDb) {
      onNotify('请选择源数据库与目标数据库', true);
      return;
    }

    setComparing(true);
    try {
      const isSingleMode = srcTable !== ALL_TABLES_KEY;
      const entries: TableDiffEntry[] = [];

      if (isSingleMode) {
        const effectiveDstTable = dstTable === ALL_TABLES_KEY ? srcTable : dstTable;
        const srcSchema = await api.getTableSchema(srcConn.id, srcDb, srcTable);
        let dstSchema: TableSchema | null = null;
        if (dstTableList.includes(effectiveDstTable)) {
          try {
            dstSchema = await api.getTableSchema(dstConn.id, dstDb, effectiveDstTable);
          } catch {
            dstSchema = null;
          }
        }

        if (!dstSchema) {
          const createDdl = await api.generateDdlPreview({
            driver: dstConn.driver,
            database: dstDb,
            tableName: effectiveDstTable,
            isNewTable: true,
            originalColumns: [],
            desiredColumns: srcSchema.columns,
            originalIndexes: [],
            desiredIndexes: srcSchema.indexes,
            originalTableComment: '',
            desiredTableComment: srcSchema.tableComment ?? '',
            originalForeignKeys: [],
            desiredForeignKeys: srcSchema.foreignKeys ?? [],
          });
          entries.push({
            tableName: srcTable,
            targetTableName: effectiveDstTable,
            kind: 'create',
            summary: [`目标库缺少表 "${effectiveDstTable}"，将生成建表语句`],
            ddl: createDdl,
            srcSchema,
          });
        } else {
          const alterDdl = await api.generateDdlPreview({
            driver: dstConn.driver,
            database: dstDb,
            tableName: effectiveDstTable,
            isNewTable: false,
            originalColumns: dstSchema.columns,
            desiredColumns: srcSchema.columns,
            originalIndexes: dstSchema.indexes,
            desiredIndexes: srcSchema.indexes,
            originalTableComment: dstSchema.tableComment ?? '',
            desiredTableComment: srcSchema.tableComment ?? '',
            originalForeignKeys: dstSchema.foreignKeys ?? [],
            desiredForeignKeys: srcSchema.foreignKeys ?? [],
          });
          const hasSqlChange =
            alterDdl.trim() !== '' && !alterDdl.trim().startsWith('-- 暂无结构变更');
          const summary = summarizeSchemaChanges(srcSchema, dstSchema);
          entries.push({
            tableName: srcTable,
            targetTableName: effectiveDstTable,
            kind: hasSqlChange ? 'alter' : 'identical',
            summary:
              summary.length > 0
                ? summary
                : hasSqlChange
                  ? ['方言细节调整']
                  : ['表结构完全一致'],
            ddl: hasSqlChange ? alterDdl : '-- 结构一致，无需变更',
            srcSchema,
            dstSchema,
          });
        }
      } else {
        // Full-database batch compare
        const srcSet = new Set(srcTableList);
        const dstSet = new Set(dstTableList);
        const allNames = Array.from(new Set([...srcTableList, ...dstTableList])).sort();

        const srcSchemas = new Map<string, TableSchema>();
        const dstSchemas = new Map<string, TableSchema>();

        const fetchQueue = async (
          connId: string,
          db: string,
          names: string[],
          out: Map<string, TableSchema>,
        ) => {
          let idx = 0;
          const worker = async () => {
            while (idx < names.length) {
              const name = names[idx++];
              try {
                const sch = await api.getTableSchema(connId, db, name);
                out.set(name, sch);
              } catch {
                // Skip unreadable tables cleanly
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(6, names.length) }, () => worker()));
        };

        await Promise.all([
          fetchQueue(srcConn.id, srcDb, srcTableList, srcSchemas),
          fetchQueue(dstConn.id, dstDb, dstTableList, dstSchemas),
        ]);

        for (const name of allNames) {
          const inSrc = srcSet.has(name);
          const inDst = dstSet.has(name);
          const s = srcSchemas.get(name);
          const d = dstSchemas.get(name);

          if (inSrc && !inDst && s) {
            const createDdl = await api.generateDdlPreview({
              driver: dstConn.driver,
              database: dstDb,
              tableName: name,
              isNewTable: true,
              originalColumns: [],
              desiredColumns: s.columns,
              originalIndexes: [],
              desiredIndexes: s.indexes,
              originalTableComment: '',
              desiredTableComment: s.tableComment ?? '',
              originalForeignKeys: [],
              desiredForeignKeys: s.foreignKeys ?? [],
            });
            entries.push({
              tableName: name,
              targetTableName: name,
              kind: 'create',
              summary: [`目标库缺少，共 ${s.columns.length} 列`],
              ddl: createDdl,
              srcSchema: s,
            });
          } else if (!inSrc && inDst && d) {
            entries.push({
              tableName: name,
              targetTableName: name,
              kind: 'drop_target_only',
              summary: ['仅存在于目标库（默认仅注释提示，请谨慎删除）'],
              ddl: `-- [仅目标库存在] 如需删除请手动取消注释:\n-- DROP TABLE ${quoteTableRef(dstConn.driver, dstDb, name)};`,
              dstSchema: d,
            });
          } else if (s && d) {
            const alterDdl = await api.generateDdlPreview({
              driver: dstConn.driver,
              database: dstDb,
              tableName: name,
              isNewTable: false,
              originalColumns: d.columns,
              desiredColumns: s.columns,
              originalIndexes: d.indexes,
              desiredIndexes: s.indexes,
              originalTableComment: d.tableComment ?? '',
              desiredTableComment: s.tableComment ?? '',
              originalForeignKeys: d.foreignKeys ?? [],
              desiredForeignKeys: s.foreignKeys ?? [],
            });
            const hasSqlChange =
              alterDdl.trim() !== '' && !alterDdl.trim().startsWith('-- 暂无结构变更');
            const summary = summarizeSchemaChanges(s, d);
            entries.push({
              tableName: name,
              targetTableName: name,
              kind: hasSqlChange ? 'alter' : 'identical',
              summary:
                summary.length > 0
                  ? summary
                  : hasSqlChange
                    ? ['方言细节调整']
                    : ['结构一致'],
              ddl: hasSqlChange ? alterDdl : '-- 结构一致',
              srcSchema: s,
              dstSchema: d,
            });
          }
        }
      }

      setDiffs(entries);
      const firstDiffs = entries.filter((e) => e.kind !== 'identical').slice(0, 6);
      setExpandedTables(new Set(firstDiffs.map((e) => e.tableName)));
      onNotify(
        `对比完成：共检查 ${entries.length} 张表，发现 ${entries.filter((e) => e.kind !== 'identical').length} 处差异`,
      );
    } catch (err) {
      onNotify(`结构对比失败: ${String(err)}`, true);
    } finally {
      setComparing(false);
    }
  }, [
    srcConn,
    dstConn,
    connectedIds,
    srcDb,
    dstDb,
    srcTable,
    dstTable,
    srcTableList,
    dstTableList,
    onNotify,
  ]);

  const visibleDiffs = useMemo(
    () => (onlyDiffs ? diffs.filter((d) => d.kind !== 'identical') : diffs),
    [diffs, onlyDiffs],
  );

  const combinedSyncSql = useMemo(() => {
    const actionable = diffs.filter(
      (d) => (d.kind === 'create' || d.kind === 'alter') && d.ddl.trim() && !d.ddl.startsWith('-- 暂无'),
    );
    if (actionable.length === 0) return '';
    return actionable
      .map((d) => `-- === ${d.targetTableName} (${d.kind === 'create' ? '新建' : '变更'}) ===\n${d.ddl}`)
      .join('\n\n');
  }, [diffs]);

  const handleApplyToTarget = () => {
    if (!dstConn || !combinedSyncSql.trim()) {
      onNotify('当前没有可执行的结构同步 SQL', true);
      return;
    }
    const exec = async () => {
      setApplying(true);
      try {
        await api.applyDdl({
          connectionId: dstConn.id,
          database: dstDb || undefined,
          ddlSql: combinedSyncSql,
        });
        onNotify(`已将结构变更同步至 ${dstConn.name}${dstDb ? ` / ${dstDb}` : ''}`);
        await onLoadDatabaseTables(dstConn.id, dstDb, true);
        await runCompare();
      } catch (err) {
        onNotify(`同步执行失败: ${String(err)}`, true);
      } finally {
        setApplying(false);
      }
    };

    if (dstConn.env === 'prod') {
      onRequestProdConfirm(combinedSyncSql, exec);
    } else {
      void exec();
    }
  };

  const kindBadge = (kind: DiffKind) => {
    switch (kind) {
      case 'create':
        return { text: '目标缺少 (新建)', bg: 'var(--success-soft)', color: 'var(--success)' };
      case 'alter':
        return { text: '结构差异 (ALTER)', bg: 'var(--warning-soft)', color: 'var(--warning)' };
      case 'drop_target_only':
        return { text: '仅目标存在', bg: 'var(--danger-soft)', color: 'var(--danger)' };
      default:
        return { text: '一致', bg: 'var(--surface-hover)', color: 'var(--text-muted)' };
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Top Config Bar */}
      <div
        className="px-4 py-3 border-b space-y-2.5 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <GitCompareArrows size={15} style={{ color: 'var(--accent)' }} />
            <span>结构对比 (Schema Diff) · 源结构 → 目标结构</span>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => {
                setSrcConnId(dstConnId);
                setSrcDb(dstDb);
                setSrcTable(dstTable);
                setDstConnId(srcConnId);
                setDstDb(srcDb);
                setDstTable(srcTable);
                setDiffs([]);
              }}
              className="btn-ferro"
              title="对调源库与目标库"
            >
              <ArrowRightLeft size={13} />
              <span>对调方向</span>
            </button>
            <button
              type="button"
              disabled={comparing}
              onClick={() => void runCompare()}
              className="btn-ferro btn-ferro-accent disabled:opacity-50"
            >
              <RefreshCw size={13} className={comparing ? 'animate-spin' : ''} />
              <span>{comparing ? '对比中...' : '开始对比'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
          {/* Source Selector */}
          <div
            className="p-2.5 rounded-xl border flex flex-wrap items-center gap-2"
            style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
          >
            <span className="font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
              基准源:
            </span>
            {srcConn && <DriverBadge driver={srcConn.driver} />}
            <FerroSelect
              value={srcConnId}
              options={sqlConns.map((c) => ({
                value: c.id,
                label: c.name,
                description: connectedIds.has(c.id) ? c.driver.toUpperCase() : '(未连接)',
              }))}
              onChange={(nextId) => {
                setSrcConnId(nextId);
                setSrcDb('');
                setSrcTable(ALL_TABLES_KEY);
                setDiffs([]);
              }}
              compact
              className="min-w-[130px] max-w-[180px]"
            />
            {srcConn && !connectedIds.has(srcConn.id) ? (
              <button
                type="button"
                onClick={() => void onConnectConn(srcConn)}
                className="btn-ferro"
              >
                连接源库
              </button>
            ) : (
              <>
                <FerroSelect
                  value={srcDb}
                  options={srcDbs.map((d) => ({ value: d.name, label: d.name }))}
                  placeholder="选择数据库..."
                  onChange={(nextDb) => {
                    setSrcDb(nextDb);
                    setSrcTable(ALL_TABLES_KEY);
                    setDiffs([]);
                  }}
                  compact
                  mono
                  className="min-w-[120px] max-w-[170px]"
                />
                <FerroSelect
                  value={srcTable}
                  options={[
                    { value: ALL_TABLES_KEY, label: `整库全部表 (${srcTableList.length})` },
                    ...srcTableList.map((t) => ({ value: t, label: t })),
                  ]}
                  onChange={(nextTbl) => {
                    setSrcTable(nextTbl);
                    if (nextTbl === ALL_TABLES_KEY) setDstTable(ALL_TABLES_KEY);
                    else if (dstTable === ALL_TABLES_KEY) setDstTable(nextTbl);
                  }}
                  compact
                  mono
                  className="min-w-[130px] max-w-[190px]"
                />
              </>
            )}
          </div>

          {/* Target Selector */}
          <div
            className="p-2.5 rounded-xl border flex flex-wrap items-center gap-2"
            style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
          >
            <span className="font-semibold shrink-0" style={{ color: 'var(--warning)' }}>
              同步目标:
            </span>
            {dstConn && <DriverBadge driver={dstConn.driver} />}
            <FerroSelect
              value={dstConnId}
              options={sqlConns.map((c) => ({
                value: c.id,
                label: c.name,
                description: connectedIds.has(c.id) ? c.driver.toUpperCase() : '(未连接)',
              }))}
              onChange={(nextId) => {
                setDstConnId(nextId);
                setDstDb('');
                setDstTable(srcTable === ALL_TABLES_KEY ? ALL_TABLES_KEY : srcTable);
                setDiffs([]);
              }}
              compact
              className="min-w-[130px] max-w-[180px]"
            />
            {dstConn && !connectedIds.has(dstConn.id) ? (
              <button
                type="button"
                onClick={() => void onConnectConn(dstConn)}
                className="btn-ferro"
              >
                连接目标库
              </button>
            ) : (
              <>
                <FerroSelect
                  value={dstDb}
                  options={dstDbs.map((d) => ({ value: d.name, label: d.name }))}
                  placeholder="选择数据库..."
                  onChange={(nextDb) => {
                    setDstDb(nextDb);
                    setDiffs([]);
                  }}
                  compact
                  mono
                  className="min-w-[120px] max-w-[170px]"
                />
                {srcTable !== ALL_TABLES_KEY && (
                  <FerroSelect
                    value={dstTable}
                    options={[
                      { value: srcTable, label: `${srcTable} (同名匹配)` },
                      ...dstTableList
                        .filter((t) => t !== srcTable)
                        .map((t) => ({ value: t, label: t })),
                    ]}
                    onChange={setDstTable}
                    compact
                    mono
                    className="min-w-[130px] max-w-[190px]"
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Action Sub-bar */}
      {diffs.length > 0 && (
        <div
          className="px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
        >
          <div className="flex items-center gap-3">
            <span className="font-medium">
              共 {diffs.length} 张表 ·{' '}
              <strong style={{ color: diffCount > 0 ? 'var(--warning)' : 'var(--success)' }}>
                {diffCount} 处结构差异
              </strong>
            </span>
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyDiffs}
                onChange={(e) => setOnlyDiffs(e.target.checked)}
              />
              <span>仅看有差异</span>
            </label>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={!combinedSyncSql}
              onClick={async () => {
                const ok = await copyTextToClipboard(combinedSyncSql);
                if (ok) onNotify('同步 DDL 脚本已复制到剪贴板');
              }}
              className="btn-ferro disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Copy size={13} />
              <span>复制全部同步 SQL</span>
            </button>
            {dstConn && (
              <>
                <button
                  type="button"
                  disabled={!combinedSyncSql}
                  onClick={() =>
                    onOpenSqlTab(
                      dstConn,
                      dstDb,
                      combinedSyncSql,
                      `同步脚本 · ${dstDb || dstConn.name}`,
                    )
                  }
                  className="btn-ferro disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <TerminalSquare size={13} />
                  <span>在 SQL 工作台打开</span>
                </button>
                <button
                  type="button"
                  disabled={!combinedSyncSql || applying}
                  onClick={handleApplyToTarget}
                  className="btn-ferro btn-ferro-accent disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Play size={13} />
                  <span>{applying ? '正在同步...' : '同步应用到目标库'}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Results List */}
      <div className="flex-1 overflow-auto nice-scroll p-4 space-y-2.5 text-xs">
        {diffs.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-2 py-12">
            <GitCompareArrows size={30} style={{ color: 'var(--text-muted)' }} />
            <div className="font-semibold">选择源连接/库与目标连接/库后点击「开始对比」</div>
            <div style={{ color: 'var(--text-muted)' }}>
              支持同库跨表、同连接跨库、跨实例跨引擎（如测试库 → 生产库）结构比对，自动生成字段、注释、索引与外键同步 DDL。
            </div>
          </div>
        ) : visibleDiffs.length === 0 ? (
          <div className="py-12 text-center flex flex-col items-center gap-2">
            <CheckCircle2 size={28} style={{ color: 'var(--success)' }} />
            <div className="font-semibold">所有已对比表结构完全一致，无差异！</div>
          </div>
        ) : (
          visibleDiffs.map((d) => {
            const expanded = expandedTables.has(d.tableName);
            const badge = kindBadge(d.kind);
            return (
              <div
                key={`${d.tableName}->${d.targetTableName}`}
                className="rounded-xl border overflow-hidden"
                style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedTables((prev) => {
                      const next = new Set(prev);
                      if (next.has(d.tableName)) next.delete(d.tableName);
                      else next.add(d.tableName);
                      return next;
                    })
                  }
                  className="w-full px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 transition"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span className="font-mono font-bold">
                      {d.tableName}
                      {d.targetTableName !== d.tableName ? ` → ${d.targetTableName}` : ''}
                    </span>
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
                      style={{ background: badge.bg, color: badge.color }}
                    >
                      {badge.text}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {d.summary.map((s, idx) => (
                      <span
                        key={idx}
                        className="px-2 py-0.5 rounded border text-[11px]"
                        style={{
                          borderColor: 'var(--border-color)',
                          background: 'var(--surface-bg)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                </button>

                {expanded && (
                  <div
                    className="border-t p-3.5 space-y-2.5"
                    style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
                  >
                    {d.kind === 'drop_target_only' && (
                      <div
                        className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-[11px]"
                        style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                      >
                        <AlertTriangle size={13} />
                        <span>为保障数据安全，「仅目标库存在」的表不会自动随批量同步脚本删除。</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between">
                      <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                        目标方言同步 DDL ({dstConn?.driver.toUpperCase()})
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await copyTextToClipboard(d.ddl);
                          if (ok) onNotify(`已复制 ${d.targetTableName} 的 DDL`);
                        }}
                        className="btn-ferro py-0.5 px-2 text-[11px]"
                      >
                        <Copy size={11} />
                        <span>复制</span>
                      </button>
                    </div>
                    <pre
                      className="p-3 rounded-lg border font-mono text-xs leading-5 overflow-x-auto select-text cursor-text m-0"
                      style={{
                        borderColor: 'var(--border-color)',
                        background: 'var(--island-bg)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {d.ddl}
                    </pre>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
