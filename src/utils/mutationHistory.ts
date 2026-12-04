import { formatSqlLiteralFrontend } from '../api/tauri';
import type { CellValue, DbDriver, QueryColumnMeta, RowMutation } from '../types/ferro';

const STORAGE_KEY = 'ferrodb_mutation_history_v1';
const MAX_RECORDS_PER_TABLE = 25;
const MAX_TABLES = 60;

export interface CommitFieldDiff {
  col: string;
  before: CellValue;
  after: CellValue;
}

export interface CommitDiffItem {
  kind: 'update' | 'delete' | 'insert';
  pkSummary: string;
  fieldDiffs: CommitFieldDiff[];
}

export interface TableCommitSummary {
  updates: number;
  deletes: number;
  inserts: number;
}

export interface TableCommitRecord {
  id: string;
  tableKey: string;
  connectionId: string;
  database?: string;
  tableName: string;
  driver: DbDriver;
  committedAt: string;
  affectedRows: number;
  summary: TableCommitSummary;
  items: CommitDiffItem[];
  forwardSql: string;
  rollbackMutations: RowMutation[];
  rollbackSql: string;
  hasApproximateRollback: boolean;
  hasMssqlIdentityRestore: boolean;
  unrollbackableCount: number;
  rolledBackAt?: string | null;
}

export interface BuildMutationBundleInput {
  driver: DbDriver;
  tableName: string;
  cols: QueryColumnMeta[];
  baseRows: CellValue[][];
  dirtyCells: Record<string, CellValue>;
  deletedRowIndices: Set<number>;
  insertedEntries: Array<{ values: Record<string, CellValue> }>;
  pkColumns: string[];
  autoIncrementCols: string[];
}

export interface BuildMutationBundleResult {
  mutations: RowMutation[];
  previewSql: string;
  rollbackMutations: RowMutation[];
  rollbackSql: string;
  items: CommitDiffItem[];
  summary: TableCommitSummary;
  hasApproximateRollback: boolean;
  hasMssqlIdentityRestore: boolean;
  unrollbackableCount: number;
}

type MutationHistoryStore = Record<string, TableCommitRecord[]>;

function formatCompactCell(val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') {
    const json = JSON.stringify(val);
    return json.length > 40 ? `${json.slice(0, 37)}...` : json;
  }
  const str = String(val);
  return str.length > 40 ? `${str.slice(0, 37)}...` : str;
}

export function formatWhereSql(driver: DbDriver, keys: Record<string, CellValue>): string {
  const entries = Object.entries(keys);
  if (entries.length === 0) return '1=0';
  return entries
    .map(([k, v]) =>
      v === null || v === undefined
        ? `${k} IS NULL`
        : `${k} = ${formatSqlLiteralFrontend(driver, v)}`,
    )
    .join(' AND ');
}

export function formatPkSummary(keys: Record<string, CellValue>): string {
  const entries = Object.entries(keys);
  if (entries.length === 0) return '无主键';
  return entries.map(([k, v]) => `${k}=${formatCompactCell(v)}`).join(', ');
}

export function buildMutationBundle(input: BuildMutationBundleInput): BuildMutationBundleResult {
  const {
    driver,
    tableName,
    cols,
    baseRows,
    dirtyCells,
    deletedRowIndices,
    insertedEntries,
    pkColumns,
    autoIncrementCols,
  } = input;

  const colIndexMap = new Map<string, number>();
  cols.forEach((col, idx) => {
    colIndexMap.set(col.name, idx);
  });

  const mutations: RowMutation[] = [];
  const previewLines: string[] = [];
  const items: CommitDiffItem[] = [];

  const reverseUpdateMutations: RowMutation[] = [];
  const reverseUpdateSqlLines: string[] = [];
  const reverseDeleteMutations: RowMutation[] = [];
  const reverseDeleteSqlLines: string[] = [];
  const reverseInsertMutations: RowMutation[] = [];
  const reverseInsertSqlLines: string[] = [];

  let updates = 0;
  let deletes = 0;
  let inserts = 0;
  let hasApproximateRollback = false;
  let hasMssqlIdentityRestore = false;
  let unrollbackableCount = 0;

  // 1. Group dirty updates by original row index
  const updatesByRow = new Map<number, Record<string, CellValue>>();
  for (const [key, val] of Object.entries(dirtyCells)) {
    const sep = key.indexOf(':');
    const rIdx = Number(key.slice(0, sep));
    const colName = key.slice(sep + 1);
    if (Number.isNaN(rIdx) || rIdx < 0 || rIdx >= baseRows.length) continue;
    if (deletedRowIndices.has(rIdx)) continue;
    const map = updatesByRow.get(rIdx) ?? {};
    map[colName] = val;
    updatesByRow.set(rIdx, map);
  }

  for (const [rIdx, changes] of updatesByRow.entries()) {
    const row = baseRows[rIdx];
    const origPk: Record<string, CellValue> = {};
    for (const pk of pkColumns) {
      const cIdx = colIndexMap.get(pk);
      if (cIdx !== undefined) {
        origPk[pk] = row[cIdx] ?? null;
      }
    }

    mutations.push({ kind: 'update', primaryKeys: origPk, changes });
    const setStr = Object.entries(changes)
      .map(([k, v]) => `${k} = ${formatSqlLiteralFrontend(driver, v)}`)
      .join(', ');
    previewLines.push(`UPDATE ${tableName} SET ${setStr} WHERE ${formatWhereSql(driver, origPk)};`);

    const beforeValues: Record<string, CellValue> = {};
    const fieldDiffs: CommitFieldDiff[] = [];
    for (const [colName, afterVal] of Object.entries(changes)) {
      const cIdx = colIndexMap.get(colName);
      const beforeVal = cIdx !== undefined ? (row[cIdx] ?? null) : null;
      beforeValues[colName] = beforeVal;
      fieldDiffs.push({ col: colName, before: beforeVal, after: afterVal });
    }

    const afterPk: Record<string, CellValue> = { ...origPk };
    for (const pk of pkColumns) {
      if (Object.prototype.hasOwnProperty.call(changes, pk)) {
        afterPk[pk] = changes[pk];
      }
    }

    reverseUpdateMutations.push({
      kind: 'update',
      primaryKeys: afterPk,
      changes: beforeValues,
    });
    const revSetStr = Object.entries(beforeValues)
      .map(([k, v]) => `${k} = ${formatSqlLiteralFrontend(driver, v)}`)
      .join(', ');
    reverseUpdateSqlLines.push(
      `UPDATE ${tableName} SET ${revSetStr} WHERE ${formatWhereSql(driver, afterPk)};`,
    );

    items.push({
      kind: 'update',
      pkSummary: formatPkSummary(origPk),
      fieldDiffs,
    });
    updates += 1;
  }

  // 2. Deleted rows
  for (const rIdx of deletedRowIndices) {
    const row = baseRows[rIdx];
    if (!row) continue;

    const origPk: Record<string, CellValue> = {};
    for (const pk of pkColumns) {
      const cIdx = colIndexMap.get(pk);
      if (cIdx !== undefined) {
        origPk[pk] = row[cIdx] ?? null;
      }
    }

    mutations.push({ kind: 'delete', primaryKeys: origPk });
    previewLines.push(`DELETE FROM ${tableName} WHERE ${formatWhereSql(driver, origPk)};`);

    const origRow: Record<string, CellValue> = {};
    const fieldDiffs: CommitFieldDiff[] = [];
    cols.forEach((col, cIdx) => {
      const val = row[cIdx] ?? null;
      origRow[col.name] = val;
      fieldDiffs.push({ col: col.name, before: val, after: null });
    });

    if (
      driver === 'mssql' &&
      autoIncrementCols.some((c) => origRow[c] !== null && origRow[c] !== undefined)
    ) {
      hasMssqlIdentityRestore = true;
    }

    reverseDeleteMutations.push({ kind: 'insert', values: origRow });
    const colList = Object.keys(origRow).join(', ');
    const valList = Object.values(origRow)
      .map((v) => formatSqlLiteralFrontend(driver, v))
      .join(', ');
    reverseDeleteSqlLines.push(`INSERT INTO ${tableName} (${colList}) VALUES (${valList});`);

    items.push({
      kind: 'delete',
      pkSummary: formatPkSummary(origPk),
      fieldDiffs,
    });
    deletes += 1;
  }

  // 3. Inserted rows (in display order)
  for (const entry of insertedEntries) {
    const cleanValues: Record<string, CellValue> = {};
    for (const [k, v] of Object.entries(entry.values)) {
      if (v !== undefined) {
        cleanValues[k] = v;
      }
    }

    mutations.push({ kind: 'insert', values: cleanValues });
    const colList = Object.keys(cleanValues).join(', ');
    const valList = Object.values(cleanValues)
      .map((v) => formatSqlLiteralFrontend(driver, v))
      .join(', ');
    previewLines.push(`INSERT INTO ${tableName} (${colList}) VALUES (${valList});`);

    const fieldDiffs: CommitFieldDiff[] = Object.entries(cleanValues).map(([col, v]) => ({
      col,
      before: null,
      after: v,
    }));

    const hasExplicitPk =
      pkColumns.length > 0 &&
      pkColumns.every((pk) => {
        const val = cleanValues[pk];
        return val !== undefined && val !== null && val !== '';
      });

    let pkSummary: string;
    if (hasExplicitPk) {
      const insertedPk: Record<string, CellValue> = {};
      for (const pk of pkColumns) {
        insertedPk[pk] = cleanValues[pk];
      }
      reverseInsertMutations.push({ kind: 'delete', primaryKeys: insertedPk });
      reverseInsertSqlLines.push(
        `DELETE FROM ${tableName} WHERE ${formatWhereSql(driver, insertedPk)};`,
      );
      pkSummary = formatPkSummary(insertedPk);
    } else if (Object.keys(cleanValues).length > 0) {
      hasApproximateRollback = true;
      reverseInsertMutations.push({ kind: 'delete', primaryKeys: cleanValues });
      reverseInsertSqlLines.push(
        `DELETE FROM ${tableName} WHERE ${formatWhereSql(driver, cleanValues)};`,
      );
      pkSummary = '自增主键 (按字段匹配)';
    } else {
      hasApproximateRollback = true;
      unrollbackableCount += 1;
      pkSummary = '空值新增 (无法自动定位)';
    }

    items.push({
      kind: 'insert',
      pkSummary,
      fieldDiffs,
    });
    inserts += 1;
  }

  // Reverse execution order: reverse INSERTs (reversed) -> reverse DELETEs (reversed) -> reverse UPDATEs (reversed)
  const rollbackMutations: RowMutation[] = [
    ...reverseInsertMutations.slice().reverse(),
    ...reverseDeleteMutations.slice().reverse(),
    ...reverseUpdateMutations.slice().reverse(),
  ];

  const rollbackSqlBodyLines: string[] = [
    ...reverseInsertSqlLines.slice().reverse(),
    ...reverseDeleteSqlLines.slice().reverse(),
    ...reverseUpdateSqlLines.slice().reverse(),
  ];

  const warningComments: string[] = [];
  if (hasApproximateRollback) {
    warningComments.push(
      '-- 警告：以下新增行使用了数据库自增主键，回滚按插入字段值匹配删除，请在预览确认无误后再执行',
    );
  }
  if (unrollbackableCount > 0) {
    warningComments.push(
      `-- 注意：有 ${unrollbackableCount} 条空值新增行无法自动定位主键，已从自动回滚语句中跳过`,
    );
  }
  if (hasMssqlIdentityRestore) {
    warningComments.push(
      `-- 提示：SQL Server 恢复含自增标识列 (IDENTITY) 的已删除行时，如遇自增列禁止显式插入错误，可复制 SQL 并在前置加入 SET IDENTITY_INSERT ${tableName} ON;`,
    );
  }

  const rollbackSql = [...warningComments, ...rollbackSqlBodyLines].join('\n');

  return {
    mutations,
    previewSql: previewLines.join('\n'),
    rollbackMutations,
    rollbackSql,
    items,
    summary: { updates, deletes, inserts },
    hasApproximateRollback,
    hasMssqlIdentityRestore,
    unrollbackableCount,
  };
}

function readStore(): MutationHistoryStore {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const store: MutationHistoryStore = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        store[k] = v as TableCommitRecord[];
      }
    }
    return store;
  } catch {
    return {};
  }
}

function pruneTableOrder(store: MutationHistoryStore): MutationHistoryStore {
  const keys = Object.keys(store).filter((k) => Array.isArray(store[k]) && store[k].length > 0);
  if (keys.length <= MAX_TABLES) {
    const compact: MutationHistoryStore = {};
    for (const k of keys) {
      compact[k] = store[k].slice(0, MAX_RECORDS_PER_TABLE);
    }
    return compact;
  }

  // Keep most recently updated tables
  const sorted = keys.sort((a, b) => {
    const aTime = store[a][0]?.committedAt ?? '';
    const bTime = store[b][0]?.committedAt ?? '';
    return bTime.localeCompare(aTime);
  });
  const compact: MutationHistoryStore = {};
  for (const k of sorted.slice(0, MAX_TABLES)) {
    compact[k] = store[k].slice(0, MAX_RECORDS_PER_TABLE);
  }
  return compact;
}

function persistStore(store: MutationHistoryStore): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const working = pruneTableOrder(store);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(working));
      return;
    } catch {
      // QuotaExceededError or serialization limit: trim oldest entries across tables and retry
      let trimmed = false;
      const keys = Object.keys(working).sort((a, b) => {
        const aTime = working[a][working[a].length - 1]?.committedAt ?? '';
        const bTime = working[b][working[b].length - 1]?.committedAt ?? '';
        return aTime.localeCompare(bTime);
      });

      for (const k of keys) {
        if (working[k].length > 1) {
          working[k] = working[k].slice(0, Math.max(1, Math.floor(working[k].length / 2)));
          trimmed = true;
          break;
        }
      }

      if (!trimmed && keys.length > 0) {
        delete working[keys[0]];
        trimmed = true;
      }

      if (!trimmed) {
        return;
      }
    }
  }
}

export function listTableCommitHistory(tableKey: string): TableCommitRecord[] {
  const store = readStore();
  return Array.isArray(store[tableKey]) ? store[tableKey] : [];
}

export function pushTableCommitHistory(record: TableCommitRecord): TableCommitRecord[] {
  const store = readStore();
  const prev = Array.isArray(store[record.tableKey]) ? store[record.tableKey] : [];
  const next = [record, ...prev.filter((r) => r.id !== record.id)].slice(0, MAX_RECORDS_PER_TABLE);
  store[record.tableKey] = next;
  persistStore(store);
  return next;
}

export function markCommitRolledBack(tableKey: string, recordId: string): TableCommitRecord[] {
  const store = readStore();
  const prev = Array.isArray(store[tableKey]) ? store[tableKey] : [];
  const now = new Date().toISOString();
  const next = prev.map((rec) =>
    rec.id === recordId ? { ...rec, rolledBackAt: now } : rec,
  );
  store[tableKey] = next;
  persistStore(store);
  return next;
}

export function deleteTableCommitRecord(tableKey: string, recordId: string): TableCommitRecord[] {
  const store = readStore();
  const prev = Array.isArray(store[tableKey]) ? store[tableKey] : [];
  const next = prev.filter((rec) => rec.id !== recordId);
  if (next.length > 0) {
    store[tableKey] = next;
  } else {
    delete store[tableKey];
  }
  persistStore(store);
  return next;
}

export function clearTableCommitHistory(tableKey: string): TableCommitRecord[] {
  const store = readStore();
  delete store[tableKey];
  persistStore(store);
  return [];
}
