use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbDriver {
    Sqlite,
    Mysql,
    Postgres,
    Redis,
    Mssql,
    Oracle,
    Mongodb,
}

impl DbDriver {
    pub fn as_str(&self) -> &'static str {
        match self {
            DbDriver::Sqlite => "sqlite",
            DbDriver::Mysql => "mysql",
            DbDriver::Postgres => "postgres",
            DbDriver::Redis => "redis",
            DbDriver::Mssql => "mssql",
            DbDriver::Oracle => "oracle",
            DbDriver::Mongodb => "mongodb",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EnvKind {
    Dev,
    Staging,
    Prod,
}

impl Default for EnvKind {
    fn default() -> Self {
        EnvKind::Dev
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth_type: String, // "password" | "key"
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub group: String,
    pub driver: DbDriver,
    pub env: EnvKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub file_path: Option<String>,
    pub use_tls: bool,
    pub ssh: Option<SshConfig>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    pub id: Option<String>,
    pub name: String,
    pub group: String,
    pub driver: DbDriver,
    pub env: EnvKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub file_path: Option<String>,
    pub use_tls: bool,
    pub ssh: Option<SshConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub success: bool,
    pub latency_ms: u64,
    pub server_version: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableObject {
    pub name: String,
    pub kind: String, // "table" | "view" | "procedure" | "function" | "trigger" | "event"
    pub row_estimate: Option<i64>,
    #[serde(default)]
    pub comment: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseNode {
    pub name: String,
    pub tables: Vec<TableObject>,
    #[serde(default = "default_true")]
    pub tables_loaded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectTree {
    pub connection_id: String,
    pub driver: DbDriver,
    pub databases: Vec<DatabaseNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDef {
    pub name: String,
    pub data_type: String,
    pub length: Option<String>,
    pub nullable: bool,
    pub is_primary_key: bool,
    #[serde(default)]
    pub auto_increment: bool,
    pub default_value: Option<String>,
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub is_unique: bool,
    pub method: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyDef {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    #[serde(default)]
    pub on_delete: Option<String>,
    #[serde(default)]
    pub on_update: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSchema {
    pub database: String,
    pub table_name: String,
    pub columns: Vec<ColumnDef>,
    pub indexes: Vec<IndexDef>,
    pub ddl: String,
    #[serde(default)]
    pub table_comment: Option<String>,
    #[serde(default)]
    pub foreign_keys: Vec<ForeignKeyDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQueryRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub table_name: String,
    pub page: u32,
    pub page_size: u32,
    pub sort_column: Option<String>,
    pub sort_dir: Option<String>,
    pub where_clause: Option<String>,
    #[serde(default)]
    pub query_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryColumnMeta {
    pub name: String,
    pub data_type: String,
    pub is_primary_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementResult {
    pub index: usize,
    pub sql_preview: String,
    pub columns: Vec<QueryColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub affected_rows: u64,
    pub execution_ms: u64,
    pub message: String,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<QueryColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub total_count: Option<u64>,
    pub affected_rows: u64,
    pub execution_ms: u64,
    pub message: String,
    #[serde(default)]
    pub statement_results: Vec<StatementResult>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub page_size: Option<u32>,
    #[serde(default)]
    pub paginated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RowMutation {
    Update {
        primary_keys: serde_json::Map<String, Value>,
        changes: serde_json::Map<String, Value>,
    },
    Insert {
        values: serde_json::Map<String, Value>,
    },
    Delete {
        primary_keys: serde_json::Map<String, Value>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchMutationRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub table_name: String,
    pub mutations: Vec<RowMutation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteSqlRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub sql: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub query_id: Option<String>,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub page_size: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelQueryResult {
    pub found: bool,
    pub db_cancelled: bool,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub driver: DbDriver,
    pub database: Option<String>,
    pub sql: String,
    pub execution_ms: u64,
    pub row_count: usize,
    pub success: bool,
    pub error: Option<String>,
    pub executed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DdlPreviewRequest {
    pub driver: DbDriver,
    pub database: Option<String>,
    pub table_name: String,
    pub is_new_table: bool,
    pub original_columns: Vec<ColumnDef>,
    pub desired_columns: Vec<ColumnDef>,
    pub original_indexes: Vec<IndexDef>,
    pub desired_indexes: Vec<IndexDef>,
    #[serde(default)]
    pub original_table_comment: Option<String>,
    #[serde(default)]
    pub desired_table_comment: Option<String>,
    #[serde(default)]
    pub original_foreign_keys: Vec<ForeignKeyDef>,
    #[serde(default)]
    pub desired_foreign_keys: Vec<ForeignKeyDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyDdlRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub ddl_sql: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyItem {
    pub key: String,
    pub key_type: String,
    pub ttl: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    pub cursor: u64,
    pub items: Vec<RedisKeyItem>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    pub ttl: i64,
    pub value: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandResult {
    pub output: String,
    pub execution_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSaveKeyRequest {
    pub connection_id: String,
    #[serde(default)]
    pub db: Option<i64>,
    #[serde(default)]
    pub original_key: Option<String>,
    pub key: String,
    pub key_type: String,
    pub value: Value,
    #[serde(default)]
    pub ttl: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferFormat {
    Csv,
    Json,
    Sql,
    Xlsx,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub table_name: Option<String>,
    #[serde(default)]
    pub table_names: Option<Vec<String>>,
    pub custom_sql: Option<String>,
    pub format: TransferFormat,
    pub output_path: String,
    #[serde(default)]
    pub json_mode: Option<String>,
    #[serde(default)]
    pub csv_null_mode: Option<String>,
    #[serde(default)]
    pub schema_only: Option<bool>,
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResultSetRequest {
    pub driver: DbDriver,
    pub database: Option<String>,
    pub table_name: Option<String>,
    pub columns: Vec<QueryColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub format: TransferFormat,
    pub output_path: String,
    #[serde(default)]
    pub json_mode: Option<String>,
    #[serde(default)]
    pub csv_null_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub rows_exported: usize,
    pub output_path: String,
    #[serde(default)]
    pub tables_exported: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub table_name: Option<String>,
    pub format: TransferFormat,
    pub input_path: String,
    #[serde(default)]
    pub csv_null_mode: Option<String>,
    #[serde(default)]
    pub csv_delimiter: Option<String>,
    #[serde(default)]
    pub import_mode: Option<String>,
    #[serde(default)]
    pub create_table: Option<bool>,
    #[serde(default)]
    pub sheet_name: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressEvent {
    pub task_id: String,
    pub mode: String,
    pub phase: String,
    pub rows_processed: usize,
    pub total_rows: Option<u64>,
    pub bytes_processed: Option<u64>,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub rows_per_sec: u64,
    pub elapsed_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvPreviewRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub table_name: Option<String>,
    pub input_path: String,
    #[serde(default)]
    pub csv_null_mode: Option<String>,
    #[serde(default)]
    pub sheet_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvPreviewResult {
    pub headers: Vec<String>,
    pub target_types: Vec<Option<String>>,
    pub rows: Vec<Vec<Value>>,
    pub total_rows: usize,
    #[serde(default)]
    pub sheet_names: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub rows_imported: usize,
    pub execution_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTableRequest {
    pub source_connection_id: String,
    pub source_database: Option<String>,
    pub source_table: String,
    pub target_connection_id: String,
    pub target_database: Option<String>,
    pub target_table: String,
    pub include_data: bool,
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTableResult {
    pub target_table: String,
    pub rows_copied: u64,
    pub execution_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindRequest {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    #[serde(default)]
    pub filter_json: Option<String>,
    #[serde(default)]
    pub sort_json: Option<String>,
    pub page: usize,
    pub page_size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindResult {
    pub documents: Vec<Value>,
    pub total_count: u64,
    pub execution_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoInsertRequest {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub document: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoUpdateRequest {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub document_id: Value,
    pub document: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoDeleteRequest {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    pub document_id: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCommandRequest {
    pub connection_id: String,
    pub database: String,
    pub command_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCommandResult {
    pub output: Value,
    pub execution_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoIndexInfo {
    pub name: String,
    pub key: Value,
    pub unique: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCollectionRequest {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
}
