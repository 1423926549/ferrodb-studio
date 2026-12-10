import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  CancelQueryResult,
  CellValue,
  ColumnDef,
  ConnectionConfig,
  ConnectionInput,
  CopyTableResult,
  CsvDelimiter,
  CsvExportNullMode,
  CsvNullMode,
  CsvPreviewResult,
  DbDriver,
  DbObjectKind,
  ExportResult,
  ForeignKeyDef,
  ImportMode,
  ImportResult,
  JsonExportMode,
  IndexDef,
  MongoCommandResult,
  MongoFindResult,
  MongoIndexInfo,
  ObjectTree,
  QueryColumnMeta,
  QueryHistoryEntry,
  QueryResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisScanPage,
  RowMutation,
  TableObject,
  TableSchema,
  TestConnectionResult,
  TransferFormat,
} from '../types/ferro';

export const api = {
  listConnections: () => invoke<ConnectionConfig[]>('list_connections'),
  saveConnection: (input: ConnectionInput) => invoke<ConnectionConfig>('save_connection', { input }),
  deleteConnection: (connectionId: string) => invoke<void>('delete_connection', { connectionId }),
  setWindowTheme: (polarity: 'dark' | 'light') => invoke<void>('set_window_theme', { polarity }),
  createSqliteDatabase: (filePath: string) =>
    invoke<string>('create_sqlite_database', { filePath }),
  testConnection: (input: ConnectionInput) => invoke<TestConnectionResult>('test_connection', { input }),
  connectSession: (connectionId: string) => invoke<ObjectTree>('connect_session', { connectionId }),
  disconnectSession: (connectionId: string) => invoke<void>('disconnect_session', { connectionId }),
  listObjectTree: (connectionId: string) => invoke<ObjectTree>('list_object_tree', { connectionId }),
  listDatabaseTables: (connectionId: string, database: string) =>
    invoke<TableObject[]>('list_database_tables', { connectionId, database }),

  fetchTablePage: (req: {
    connectionId: string;
    database?: string;
    tableName: string;
    page: number;
    pageSize: number;
    sortColumn?: string | null;
    sortDir?: string | null;
    whereClause?: string | null;
    queryId?: string;
  }) => invoke<QueryResult>('fetch_table_page', { req }),

  getTableSchema: (connectionId: string, database: string | undefined, tableName: string) =>
    invoke<TableSchema>('get_table_schema', { connectionId, database: database ?? null, tableName }),

  getObjectDefinition: (
    connectionId: string,
    database: string | undefined,
    objectKind: DbObjectKind,
    objectName: string,
  ) =>
    invoke<string>('get_object_definition', {
      connectionId,
      database: database ?? null,
      objectKind,
      objectName,
    }),

  applyTableMutations: (req: {
    connectionId: string;
    database?: string;
    tableName: string;
    mutations: RowMutation[];
  }) => invoke<number>('apply_table_mutations', { req }),

  executeSql: (req: {
    connectionId: string;
    database?: string;
    sql: string;
    sessionId?: string;
    queryId?: string;
    page?: number;
    pageSize?: number | null;
  }) => invoke<QueryResult>('execute_sql', { req }),

  cancelQuery: (queryId: string) =>
    invoke<CancelQueryResult>('cancel_query', { queryId }),

  closeQuerySession: (connectionId: string, sessionId: string) =>
    invoke<void>('close_query_session', { connectionId, sessionId }),

  getQueryHistory: () => invoke<QueryHistoryEntry[]>('get_query_history'),
  clearQueryHistory: () => invoke<void>('clear_query_history'),

  generateDdlPreview: (req: {
    driver: DbDriver;
    database?: string;
    tableName: string;
    isNewTable: boolean;
    originalColumns: ColumnDef[];
    desiredColumns: ColumnDef[];
    originalIndexes: IndexDef[];
    desiredIndexes: IndexDef[];
    originalTableComment?: string | null;
    desiredTableComment?: string | null;
    originalForeignKeys?: ForeignKeyDef[];
    desiredForeignKeys?: ForeignKeyDef[];
  }) => invoke<string>('generate_ddl_preview', { req }),

  applyDdl: (req: { connectionId: string; database?: string; ddlSql: string }) =>
    invoke<number>('apply_ddl', { req }),

  redisScanKeys: (connectionId: string, pattern: string, count = 150, cursor = 0, db?: number) =>
    invoke<RedisScanPage>('redis_scan_keys', {
      connectionId,
      pattern,
      count,
      cursor,
      db: db ?? null,
    }),

  redisGetKey: (connectionId: string, key: string, db?: number) =>
    invoke<RedisKeyDetail>('redis_get_key', { connectionId, key, db: db ?? null }),

  redisSetKey: (
    connectionId: string,
    key: string,
    value: string,
    ttl?: number | null,
    db?: number,
  ) => invoke<void>('redis_set_key', { connectionId, key, value, ttl: ttl ?? null, db: db ?? null }),

  redisSaveKey: (req: {
    connectionId: string;
    db?: number;
    originalKey?: string;
    key: string;
    keyType: 'STRING' | 'HASH' | 'LIST' | 'SET' | 'ZSET';
    value: unknown;
    ttl?: number | null;
  }) => invoke<void>('redis_save_key', { req }),

  redisDeleteKey: (connectionId: string, key: string, db?: number) =>
    invoke<number>('redis_delete_key', { connectionId, key, db: db ?? null }),

  redisExecCommand: (connectionId: string, command: string, db?: number) =>
    invoke<RedisCommandResult>('redis_exec_command', {
      connectionId,
      command,
      db: db ?? null,
    }),

  mongoFindDocuments: (req: {
    connectionId: string;
    database: string;
    collection: string;
    filterJson?: string;
    sortJson?: string;
    page: number;
    pageSize: number;
  }) => invoke<MongoFindResult>('mongo_find_documents', { req }),

  mongoInsertDocument: (req: {
    connectionId: string;
    database: string;
    collection: string;
    document: unknown;
  }) => invoke<unknown>('mongo_insert_document', { req }),

  mongoUpdateDocument: (req: {
    connectionId: string;
    database: string;
    collection: string;
    documentId: unknown;
    document: unknown;
  }) => invoke<number>('mongo_update_document', { req }),

  mongoDeleteDocument: (req: {
    connectionId: string;
    database: string;
    collection: string;
    documentId: unknown;
  }) => invoke<number>('mongo_delete_document', { req }),

  mongoListIndexes: (connectionId: string, database: string, collection: string) =>
    invoke<MongoIndexInfo[]>('mongo_list_indexes', { connectionId, database, collection }),

  mongoRunCommand: (req: {
    connectionId: string;
    database: string;
    commandJson: string;
  }) => invoke<MongoCommandResult>('mongo_run_command', { req }),

  mongoCreateCollection: (req: {
    connectionId: string;
    database: string;
    collection: string;
  }) => invoke<void>('mongo_create_collection', { req }),

  mongoDropCollection: (req: {
    connectionId: string;
    database: string;
    collection: string;
  }) => invoke<void>('mongo_drop_collection', { req }),

  exportData: (req: {
    connectionId: string;
    database?: string;
    tableName?: string;
    tableNames?: string[];
    customSql?: string;
    format: TransferFormat;
    outputPath: string;
    jsonMode?: JsonExportMode;
    csvNullMode?: CsvExportNullMode;
    schemaOnly?: boolean;
    taskId?: string;
  }) => invoke<ExportResult>('export_data', { req }),

  exportResultSet: (req: {
    driver: DbDriver;
    database?: string;
    tableName?: string;
    columns: QueryColumnMeta[];
    rows: CellValue[][];
    format: TransferFormat;
    outputPath: string;
    jsonMode?: JsonExportMode;
    csvNullMode?: CsvExportNullMode;
  }) => invoke<ExportResult>('export_result_set', { req }),

  previewCsvImport: (req: {
    connectionId: string;
    database?: string;
    tableName?: string;
    inputPath: string;
    csvNullMode?: CsvNullMode;
    sheetName?: string;
  }) => invoke<CsvPreviewResult>('preview_csv_import', { req }),

  importData: (req: {
    connectionId: string;
    database?: string;
    tableName?: string;
    format: TransferFormat;
    inputPath: string;
    csvNullMode?: CsvNullMode;
    csvDelimiter?: CsvDelimiter;
    importMode?: ImportMode;
    createTable?: boolean;
    sheetName?: string;
    taskId?: string;
  }) => invoke<ImportResult>('import_data', { req }),

  copyTable: (req: {
    sourceConnectionId: string;
    sourceDatabase?: string;
    sourceTable: string;
    targetConnectionId: string;
    targetDatabase?: string;
    targetTable: string;
    includeData: boolean;
    taskId?: string;
  }) => invoke<CopyTableResult>('copy_table', { req }),
  cancelTransfer: (taskId: string) => invoke<boolean>('cancel_transfer', { taskId }),
  readTextFile: (path: string) => invoke<string>('read_text_file', { path }),
  writeTextFile: (path: string, content: string) =>
    invoke<void>('write_text_file', { path, content }),
  openExternalUrl: (url: string) => invoke<void>('open_external_url', { url }),

  pickOpenFile: async (title: string, filters?: { name: string; extensions: string[] }[]) => {
    const selected = await open({
      title,
      multiple: false,
      directory: false,
      filters,
    });
    return typeof selected === 'string' ? selected : null;
  },

  pickSaveFile: async (title: string, defaultPath: string, filters?: { name: string; extensions: string[] }[]) => {
    const selected = await save({
      title,
      defaultPath,
      filters,
    });
    return selected ?? null;
  },

  pickDirectory: async (title: string) => {
    const selected = await open({
      title,
      multiple: false,
      directory: true,
    });
    return typeof selected === 'string' ? selected : null;
  },
};

export function formatSqlLiteralFrontend(driver: DbDriver, val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') {
    return driver === 'postgres' ? (val ? 'TRUE' : 'FALSE') : val ? '1' : '0';
  }
  if (typeof val === 'number') return String(val);
  if (typeof val === 'object') {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  }
  const s = String(val).replace(/'/g, "''");
  return driver === 'mssql' ? `N'${s}'` : `'${s}'`;
}

export function quoteSingleIdent(driver: DbDriver, ident: string): string {
  if (driver === 'mysql') {
    return `\`${ident.replace(/`/g, '``')}\``;
  }
  if (driver === 'mssql') {
    return `[${ident.replace(/]/g, ']]')}]`;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

export function quoteTableTarget(
  driver: DbDriver,
  database: string | undefined,
  tableName: string,
): string {
  if (driver === 'mysql') {
    const db = database?.trim();
    return db
      ? `${quoteSingleIdent('mysql', db)}.${quoteSingleIdent('mysql', tableName)}`
      : quoteSingleIdent('mysql', tableName);
  }
  if (driver === 'postgres' || driver === 'mssql' || driver === 'oracle') {
    return tableName
      .split('.')
      .map((part) => quoteSingleIdent(driver, part))
      .join('.');
  }
  return quoteSingleIdent('sqlite', tableName);
}

export function buildCreateDatabaseSql(
  driver: DbDriver,
  opts: {
    name: string;
    charset?: string;
    collation?: string;
    encoding?: string;
    template?: string;
  },
): string {
  const dbName = opts.name.trim();
  if (driver === 'mysql') {
    const parts = [`CREATE DATABASE ${quoteSingleIdent('mysql', dbName)}`];
    if (opts.charset?.trim()) {
      parts.push(`DEFAULT CHARACTER SET ${opts.charset.trim()}`);
    }
    if (opts.collation?.trim()) {
      parts.push(`COLLATE ${opts.collation.trim()}`);
    }
    return `${parts.join(' ')};`;
  }
  if (driver === 'postgres') {
    const withParts: string[] = [];
    if (opts.encoding?.trim()) {
      withParts.push(`ENCODING '${opts.encoding.trim().replace(/'/g, "''")}'`);
    }
    if (opts.template?.trim()) {
      withParts.push(`TEMPLATE ${quoteSingleIdent('postgres', opts.template.trim())}`);
    }
    const withClause = withParts.length > 0 ? ` WITH ${withParts.join(' ')}` : '';
    return `CREATE DATABASE ${quoteSingleIdent('postgres', dbName)}${withClause};`;
  }
  if (driver === 'mssql') {
    const collate = opts.collation?.trim() ? ` COLLATE ${opts.collation.trim()}` : '';
    return `CREATE DATABASE ${quoteSingleIdent('mssql', dbName)}${collate};`;
  }
  return `CREATE DATABASE ${quoteSingleIdent(driver, dbName)};`;
}

export function buildDropDatabaseSql(driver: DbDriver, database: string): string {
  return `DROP DATABASE ${quoteSingleIdent(driver, database)};`;
}

export function getSupportedObjectCategories(driver: DbDriver): DbObjectKind[] {
  if (driver === 'mongodb') return ['table'];
  if (driver === 'mysql') return ['table', 'view', 'procedure', 'function', 'trigger', 'event'];
  if (driver === 'sqlite') return ['table', 'view', 'trigger'];
  if (driver === 'redis') return [];
  return ['table', 'view', 'procedure', 'function', 'trigger'];
}

export function buildDropTableSql(
  driver: DbDriver,
  database: string | undefined,
  objectName: string,
  kind: DbObjectKind,
  extraComment?: string | null,
): string {
  const target = quoteTableTarget(driver, database, objectName);
  if (kind === 'table') return `DROP TABLE ${target};`;
  if (kind === 'view') return `DROP VIEW ${target};`;
  if (kind === 'procedure') {
    if (driver === 'postgres') return `DROP PROCEDURE ${target}();`;
    return `DROP PROCEDURE ${target};`;
  }
  if (kind === 'function') {
    if (driver === 'postgres') return `DROP FUNCTION ${target}();`;
    return `DROP FUNCTION ${target};`;
  }
  if (kind === 'event') {
    return `DROP EVENT ${target};`;
  }
  // trigger
  if (driver === 'postgres') {
    const match = extraComment?.match(/^ON\s+(.+)$/i);
    if (match?.[1]) {
      const tblTarget = quoteTableTarget(driver, database, match[1].trim());
      return `DROP TRIGGER ${quoteSingleIdent(driver, objectName)} ON ${tblTarget};`;
    }
    return `DROP TRIGGER ${quoteSingleIdent(driver, objectName)} ON <table_name>;`;
  }
  return `DROP TRIGGER ${target};`;
}

export function buildCallProcedureSql(
  driver: DbDriver,
  database: string | undefined,
  procName: string,
): string {
  const target = quoteTableTarget(driver, database, procName);
  if (driver === 'mssql') {
    return `EXEC ${target};`;
  }
  return `CALL ${target}();`;
}

export function buildCallFunctionSql(
  driver: DbDriver,
  database: string | undefined,
  fnName: string,
): string {
  const target = quoteTableTarget(driver, database, fnName);
  if (driver === 'oracle') {
    return `SELECT ${target}() FROM DUAL;`;
  }
  return `SELECT ${target}();`;
}

export function buildNewObjectTemplateSql(
  driver: DbDriver,
  database: string | undefined,
  kind: 'procedure' | 'function' | 'trigger' | 'event',
): string {
  const dbPrefix =
    driver === 'mysql' && database?.trim() ? `${quoteSingleIdent('mysql', database.trim())}.` : '';
  if (driver === 'mysql') {
    if (kind === 'procedure') {
      return `DELIMITER $$\n\nCREATE PROCEDURE ${dbPrefix}${quoteSingleIdent('mysql', 'new_procedure')}(IN p_id INT)\nBEGIN\n  SELECT p_id AS result;\nEND\n$$\n\nDELIMITER ;\n`;
    }
    if (kind === 'function') {
      return `DELIMITER $$\n\nCREATE FUNCTION ${dbPrefix}${quoteSingleIdent('mysql', 'new_function')}(p_val INT)\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN p_val;\nEND\n$$\n\nDELIMITER ;\n`;
    }
    if (kind === 'trigger') {
      return `DELIMITER $$\n\nCREATE TRIGGER ${dbPrefix}${quoteSingleIdent('mysql', 'new_trigger')}\nAFTER INSERT ON ${dbPrefix}${quoteSingleIdent('mysql', 'target_table')}\nFOR EACH ROW\nBEGIN\n  -- 编写触发器逻辑\nEND\n$$\n\nDELIMITER ;\n`;
    }
    return `DELIMITER $$\n\nCREATE EVENT ${dbPrefix}${quoteSingleIdent('mysql', 'new_event')}\nON SCHEDULE EVERY 1 DAY\nSTARTS CURRENT_TIMESTAMP\nDO\nBEGIN\n  -- 编写定时事件逻辑\nEND\n$$\n\nDELIMITER ;\n`;
  }
  if (driver === 'postgres') {
    if (kind === 'procedure') {
      return `CREATE OR REPLACE PROCEDURE new_procedure(p_id INT)\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  -- 编写存储过程逻辑\nEND;\n$$;\n`;
    }
    if (kind === 'function') {
      return `CREATE OR REPLACE FUNCTION new_function(p_val INT)\nRETURNS INT\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN p_val;\nEND;\n$$;\n`;
    }
    return `-- 先定义触发器函数，再绑定触发器\nCREATE OR REPLACE FUNCTION trg_fn_new()\nRETURNS TRIGGER\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN NEW;\nEND;\n$$;\n\nCREATE TRIGGER new_trigger\nAFTER INSERT ON target_table\nFOR EACH ROW\nEXECUTE FUNCTION trg_fn_new();\n`;
  }
  if (driver === 'mssql') {
    if (kind === 'procedure') {
      return `CREATE OR ALTER PROCEDURE [dbo].[usp_new_procedure]\n  @p_id INT = 0\nAS\nBEGIN\n  SET NOCOUNT ON;\n  SELECT @p_id AS result;\nEND;\n`;
    }
    if (kind === 'function') {
      return `CREATE OR ALTER FUNCTION [dbo].[fn_new_function](@p_val INT)\nRETURNS INT\nAS\nBEGIN\n  RETURN @p_val;\nEND;\n`;
    }
    return `CREATE OR ALTER TRIGGER [dbo].[trg_new_trigger]\nON [dbo].[target_table]\nAFTER INSERT\nAS\nBEGIN\n  SET NOCOUNT ON;\n  -- 编写触发器逻辑\nEND;\n`;
  }
  if (driver === 'sqlite') {
    return `CREATE TRIGGER new_trigger\nAFTER INSERT ON target_table\nFOR EACH ROW\nBEGIN\n  -- 编写触发器逻辑\nEND;\n`;
  }
  if (kind === 'procedure') {
    return `CREATE OR REPLACE PROCEDURE NEW_PROCEDURE(p_id IN NUMBER) AS\nBEGIN\n  NULL;\nEND;\n`;
  }
  if (kind === 'function') {
    return `CREATE OR REPLACE FUNCTION NEW_FUNCTION(p_val IN NUMBER) RETURN NUMBER AS\nBEGIN\n  RETURN p_val;\nEND;\n`;
  }
  return `CREATE OR REPLACE TRIGGER NEW_TRIGGER\nAFTER INSERT ON TARGET_TABLE\nFOR EACH ROW\nBEGIN\n  NULL;\nEND;\n`;
}

export function resolveRenamedTableName(
  driver: DbDriver,
  oldTableName: string,
  newInput: string,
): string {
  const trimmed = newInput.trim();
  const shortDot = trimmed.lastIndexOf('.');
  const newShortName = shortDot >= 0 ? trimmed.slice(shortDot + 1).trim() : trimmed;
  if (!newShortName) return oldTableName;

  if ((driver === 'postgres' || driver === 'mssql' || driver === 'oracle') && oldTableName.includes('.')) {
    const schemaPart = oldTableName.slice(0, oldTableName.lastIndexOf('.'));
    return `${schemaPart}.${newShortName}`;
  }
  return newShortName;
}

export function buildRenameTableSql(
  driver: DbDriver,
  database: string | undefined,
  oldTableName: string,
  newInput: string,
): string {
  const trimmed = newInput.trim();
  const shortDot = trimmed.lastIndexOf('.');
  const newShortName = shortDot >= 0 ? trimmed.slice(shortDot + 1).trim() : trimmed;
  if (driver === 'mysql') {
    return `ALTER TABLE ${quoteTableTarget('mysql', database, oldTableName)} RENAME TO ${quoteTableTarget('mysql', database, newShortName)};`;
  }
  if (driver === 'postgres' || driver === 'oracle') {
    return `ALTER TABLE ${quoteTableTarget(driver, database, oldTableName)} RENAME TO ${quoteSingleIdent(driver, newShortName)};`;
  }
  if (driver === 'mssql') {
    const oldEsc = oldTableName.replace(/'/g, "''");
    const newEsc = newShortName.replace(/'/g, "''");
    return `EXEC sp_rename N'${oldEsc}', N'${newEsc}';`;
  }
  return `ALTER TABLE ${quoteSingleIdent('sqlite', oldTableName)} RENAME TO ${quoteSingleIdent('sqlite', newShortName)};`;
}
