export type DbDriver = 'sqlite' | 'mysql' | 'postgres' | 'redis' | 'mssql' | 'oracle' | 'mongodb';
export type EnvKind = 'dev' | 'staging' | 'prod';
export type ThemePolarity = 'dark' | 'light';
export type TransferFormat = 'csv' | 'json' | 'sql' | 'xlsx';
export type CsvNullMode = 'auto' | 'backslash_n' | 'none' | 'empty' | 'literal_null' | 'both';
export type CsvExportNullMode = 'backslash_n' | 'empty' | 'literal_null';
export type CsvDelimiter = 'comma' | 'tab' | 'semicolon';
export type ImportMode = 'append' | 'replace';
export type JsonExportMode = 'object' | 'rows';

export interface CancelQueryResult {
  found: boolean;
  dbCancelled: boolean;
  status: 'db_cancelled' | 'wait_stopped' | 'not_found' | string;
  message: string;
}

export interface ExportResultSnapshot {
  label: string;
  columns: QueryColumnMeta[];
  rows: CellValue[][];
  sql?: string;
}

export interface SshConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key';
  password?: string | null;
  privateKeyPath?: string | null;
  passphrase?: string | null;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  group: string;
  driver: DbDriver;
  env: EnvKind;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  filePath?: string | null;
  useTls: boolean;
  ssh?: SshConfig | null;
  createdAt: string;
}

export interface ConnectionInput {
  id?: string | null;
  name: string;
  group: string;
  driver: DbDriver;
  env: EnvKind;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  filePath?: string | null;
  useTls: boolean;
  ssh?: SshConfig | null;
}

export interface TestConnectionResult {
  success: boolean;
  latencyMs: number;
  serverVersion: string;
  message: string;
}

export type DbObjectKind =
  | 'table'
  | 'view'
  | 'procedure'
  | 'function'
  | 'trigger'
  | 'event';

export type OverviewKindFilter = 'all' | DbObjectKind;

export interface TableObject {
  name: string;
  kind: DbObjectKind | string;
  rowEstimate?: number | null;
  comment?: string | null;
}

export interface DatabaseNode {
  name: string;
  tables: TableObject[];
  tablesLoaded?: boolean;
}

export interface ObjectTree {
  connectionId: string;
  driver: DbDriver;
  databases: DatabaseNode[];
}

export interface ColumnDef {
  name: string;
  dataType: string;
  length?: string | null;
  nullable: boolean;
  isPrimaryKey: boolean;
  autoIncrement?: boolean;
  defaultValue?: string | null;
  comment?: string | null;
}

export interface IndexDef {
  name: string;
  columns: string[];
  isUnique: boolean;
  method: string;
}

export interface ForeignKeyDef {
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete?: string | null;
  onUpdate?: string | null;
}

export interface TableSchema {
  database: string;
  tableName: string;
  columns: ColumnDef[];
  indexes: IndexDef[];
  ddl: string;
  tableComment?: string | null;
  foreignKeys?: ForeignKeyDef[];
}

export interface QueryColumnMeta {
  name: string;
  dataType: string;
  isPrimaryKey: boolean;
}

export type CellValue = string | number | boolean | null | Record<string, unknown> | unknown[];

export interface StatementResult {
  index: number;
  sqlPreview: string;
  columns: QueryColumnMeta[];
  rows: CellValue[][];
  affectedRows: number;
  executionMs: number;
  message: string;
  hasMore?: boolean;
  truncated?: boolean;
}

export interface QueryResult {
  columns: QueryColumnMeta[];
  rows: CellValue[][];
  totalCount?: number | null;
  affectedRows: number;
  executionMs: number;
  message: string;
  statementResults?: StatementResult[];
  hasMore?: boolean;
  truncated?: boolean;
  page?: number | null;
  pageSize?: number | null;
  paginated?: boolean;
}

export type RowMutation =
  | {
      kind: 'update';
      primaryKeys: Record<string, CellValue>;
      changes: Record<string, CellValue>;
    }
  | {
      kind: 'insert';
      values: Record<string, CellValue>;
    }
  | {
      kind: 'delete';
      primaryKeys: Record<string, CellValue>;
    };

export interface QueryHistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  driver: DbDriver;
  database?: string | null;
  sql: string;
  executionMs: number;
  rowCount: number;
  success: boolean;
  error?: string | null;
  executedAt: string;
}

export interface RedisKeyItem {
  key: string;
  keyType: string;
  ttl: number;
}

export interface RedisScanPage {
  cursor: number;
  items: RedisKeyItem[];
  hasMore: boolean;
}

export interface RedisKeyDetail {
  key: string;
  keyType: string;
  ttl: number;
  value: CellValue;
}

export interface RedisCommandResult {
  output: string;
  executionMs: number;
}

export interface MongoFindResult {
  documents: unknown[];
  totalCount: number;
  executionMs: number;
  message: string;
}

export interface MongoCommandResult {
  output: unknown;
  executionMs: number;
}

export interface MongoIndexInfo {
  name: string;
  key: unknown;
  unique: boolean;
}

export interface ExportResult {
  rowsExported: number;
  outputPath: string;
  tablesExported?: number | null;
}

export interface ImportResult {
  rowsImported: number;
  executionMs: number;
  message: string;
}

export interface CsvPreviewResult {
  headers: string[];
  targetTypes: (string | null)[];
  rows: CellValue[][];
  totalRows: number;
  sheetNames?: string[];
}

export interface TransferProgressEvent {
  taskId: string;
  mode: 'import' | 'export' | string;
  phase: 'preparing' | 'running' | 'finishing' | 'done' | 'cancelled' | 'error' | string;
  rowsProcessed: number;
  totalRows?: number | null;
  bytesProcessed?: number | null;
  totalBytes?: number | null;
  percent?: number | null;
  rowsPerSec: number;
  elapsedMs: number;
  message: string;
}

export type WorkspaceTabKind =
  | 'data'
  | 'sql'
  | 'designer'
  | 'redis'
  | 'mongo'
  | 'conn-overview'
  | 'db-overview'
  | 'schema-diff'
  | 'er-diagram';

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  connectionId: string;
  driver: DbDriver;
  database?: string;
  tableName?: string;
  isNewTable?: boolean;
  initialSql?: string;
  scriptId?: string;
  scriptName?: string;
  isDirty?: boolean;
  overviewKindFilter?: OverviewKindFilter;
  diffTarget?: {
    connectionId: string;
    database?: string;
    tableName?: string;
  };
}

export interface CapsuleMetrics {
  rowLabel: string;
  latencyMs: number;
  statusText: string;
  pendingCount: number;
  onPreviewPending?: () => void;
}

export interface CopiedTableRef {
  conn: ConnectionConfig;
  database: string;
  tableName: string;
  rowEstimate?: number | null;
}

export interface CopyTableResult {
  targetTable: string;
  rowsCopied: number;
  executionMs: number;
  message: string;
}
