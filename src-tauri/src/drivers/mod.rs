pub mod mongodb_driver;
pub mod mssql;
pub mod mysql;
pub mod oracle;
pub mod postgres;
pub mod redis_driver;
pub mod sqlite;

use crate::ddl::quote_ident;
use crate::models::{
    ConnectionConfig, DbDriver, ObjectTree, PageQueryRequest, QueryColumnMeta, QueryResult,
    RowMutation, TableObject, TableSchema,
};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{watch, Mutex};

#[derive(Clone)]
pub enum ServerCancelHandle {
    Mysql { pool: sqlx::MySqlPool, thread_id: u64 },
    Postgres { pool: sqlx::PgPool, backend_pid: i32 },
}

impl ServerCancelHandle {
    pub async fn cancel_on_server(&self) -> Result<bool> {
        match self {
            ServerCancelHandle::Mysql { pool, thread_id } => {
                sqlx::raw_sql(&format!("KILL QUERY {thread_id}"))
                    .execute(pool)
                    .await?;
                Ok(true)
            }
            ServerCancelHandle::Postgres { pool, backend_pid } => {
                let cancelled: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
                    .bind(backend_pid)
                    .fetch_one(pool)
                    .await?;
                Ok(cancelled)
            }
        }
    }
}

#[derive(Clone)]
pub struct QueryCancelContext {
    pub cancelled: Arc<AtomicBool>,
    cancel_tx: watch::Sender<bool>,
    pub server_handle: Arc<Mutex<Option<ServerCancelHandle>>>,
}

impl QueryCancelContext {
    pub fn new() -> Self {
        let (cancel_tx, _) = watch::channel(false);
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            cancel_tx,
            server_handle: Arc::new(Mutex::new(None)),
        }
    }

    pub fn trigger_cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let _ = self.cancel_tx.send(true);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub async fn wait_cancelled(&self) {
        let mut rx = self.cancel_tx.subscribe();
        let _ = rx.wait_for(|&v| v).await;
    }
}

impl Default for QueryCancelContext {
    fn default() -> Self {
        Self::new()
    }
}

pub trait RowStreamSink: Send {
    fn on_columns(&mut self, columns: Vec<QueryColumnMeta>) -> Result<()>;
    fn on_row(&mut self, row: Vec<Value>) -> Result<()>;
}

#[async_trait]
pub trait SqlDatabaseDriver: Send + Sync {
    fn driver_kind(&self) -> DbDriver;
    async fn test_ping(&self) -> Result<String>;
    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree>;
    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>>;
    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema>;
    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult>;
    async fn fetch_table_page_cancellable(
        &self,
        req: &PageQueryRequest,
        _cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        self.fetch_table_page(req).await
    }
    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64>;
    async fn execute_batch_in_tx(
        &self,
        database: Option<&str>,
        statements: &[String],
    ) -> Result<u64>;
    async fn stream_query(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<Arc<AtomicBool>>,
        sink: &mut (dyn RowStreamSink + Send),
    ) -> Result<usize>;
    async fn estimate_table_rows(&self, _database: Option<&str>, _table_name: &str) -> Option<u64> {
        None
    }
    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult>;
    async fn execute_sql_cancellable(
        &self,
        database: Option<&str>,
        sql: &str,
        _cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        self.execute_sql(database, sql).await
    }
    async fn apply_ddl(&self, database: Option<&str>, ddl_sql: &str) -> Result<u64>;
    async fn close(&self);
}

pub fn strip_leading_sql_comments(driver: DbDriver, sql: &str) -> &str {
    let mut s = sql.trim_start_matches('\u{feff}');
    loop {
        s = s.trim_start();
        if s.starts_with("--") {
            if let Some(pos) = s.find('\n') {
                s = &s[pos + 1..];
            } else {
                return "";
            }
            continue;
        }
        if s.starts_with("/*") {
            if let Some(end) = s[2..].find("*/") {
                s = &s[2 + end + 2..];
            } else {
                return "";
            }
            continue;
        }
        if driver == DbDriver::Mysql && s.starts_with('#') {
            if let Some(pos) = s.find('\n') {
                s = &s[pos + 1..];
            } else {
                return "";
            }
            continue;
        }
        return s;
    }
}

fn parse_dollar_tag(bytes: &[u8], start: usize) -> Option<(usize, &[u8])> {
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    let mut i = start + 1;
    if i < bytes.len() && bytes[i] == b'$' {
        return Some((i + 1, &bytes[start..=i]));
    }
    if i >= bytes.len() || !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
        return None;
    }
    i += 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'$' {
        Some((i + 1, &bytes[start..=i]))
    } else {
        None
    }
}

pub fn sql_preview_snippet(sql: &str) -> String {
    let collapsed: String = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let head: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        head
    }
}

fn contains_sql_keyword(sql: &str, keyword: &str) -> bool {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut dollar_tag: Option<&[u8]> = None;

    while i < len {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied();

        if let Some(tag) = dollar_tag {
            if bytes[i..].starts_with(tag) {
                i += tag.len();
                dollar_tag = None;
            } else {
                i += 1;
            }
            continue;
        }
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == Some(b'/') {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if !in_single && !in_double && !in_backtick {
            if b == b'-' && next == Some(b'-') {
                in_line_comment = true;
                i += 2;
                continue;
            }
            if b == b'/' && next == Some(b'*') {
                in_block_comment = true;
                i += 2;
                continue;
            }
            if let Some((next_i, tag)) = parse_dollar_tag(bytes, i) {
                dollar_tag = Some(tag);
                i = next_i;
                continue;
            }
        }
        if b == b'\'' && !in_double && !in_backtick {
            if in_single && next == Some(b'\'') {
                i += 2;
            } else {
                in_single = !in_single;
                i += 1;
            }
            continue;
        }
        if b == b'"' && !in_single && !in_backtick {
            in_double = !in_double;
            i += 1;
            continue;
        }
        if b == b'`' && !in_single && !in_double {
            in_backtick = !in_backtick;
            i += 1;
            continue;
        }
        if !in_single && !in_double && !in_backtick && (b.is_ascii_alphabetic() || b == b'_') {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$') {
                i += 1;
            }
            if let Ok(tok) = std::str::from_utf8(&bytes[start..i]) {
                if tok.eq_ignore_ascii_case(keyword) {
                    return true;
                }
            }
            continue;
        }
        i += 1;
    }
    false
}

pub fn statement_expects_result_set(driver: DbDriver, stmt: &str) -> bool {
    let body = strip_leading_sql_comments(driver, stmt);
    if body.is_empty() {
        return false;
    }
    let first_word: String = body
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let upper = first_word.to_uppercase();
    if matches!(upper.as_str(), "SELECT" | "WITH" | "VALUES" | "EXPLAIN") {
        return true;
    }
    match driver {
        DbDriver::Sqlite => upper == "PRAGMA" || contains_sql_keyword(body, "RETURNING"),
        DbDriver::Mysql => matches!(upper.as_str(), "SHOW" | "DESCRIBE" | "DESC"),
        DbDriver::Postgres => {
            matches!(upper.as_str(), "SHOW" | "TABLE") || contains_sql_keyword(body, "RETURNING")
        }
        DbDriver::Mssql => {
            matches!(upper.as_str(), "EXEC" | "EXECUTE")
                || upper.starts_with("SP_")
                || contains_sql_keyword(body, "OUTPUT")
        }
        DbDriver::Oracle => matches!(upper.as_str(), "DESCRIBE" | "DESC"),
        DbDriver::Redis | DbDriver::Mongodb => false,
    }
}

pub fn split_sql_statements(script: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let bytes = script.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut dollar_tag: Option<&[u8]> = None;

    while i < len {
        if let Some(tag) = dollar_tag {
            if bytes[i..].starts_with(tag) {
                cur.push_str(std::str::from_utf8(tag).unwrap_or("$$"));
                i += tag.len();
                dollar_tag = None;
                continue;
            }
        }

        let ch = script[i..].chars().next().unwrap();
        let ch_len = ch.len_utf8();
        let next = script[i + ch_len..].chars().next();

        if dollar_tag.is_some() {
            cur.push(ch);
            i += ch_len;
            continue;
        }

        if in_line_comment {
            cur.push(ch);
            if ch == '\n' {
                in_line_comment = false;
            }
            i += ch_len;
            continue;
        }
        if in_block_comment {
            cur.push(ch);
            if ch == '*' && next == Some('/') {
                cur.push('/');
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += ch_len;
            continue;
        }

        if !in_single && !in_double && !in_backtick {
            if ch == '-' && next == Some('-') {
                in_line_comment = true;
                cur.push('-');
                cur.push('-');
                i += 2;
                continue;
            }
            if ch == '/' && next == Some('*') {
                in_block_comment = true;
                cur.push('/');
                cur.push('*');
                i += 2;
                continue;
            }
            if ch == '$' {
                if let Some((next_i, tag)) = parse_dollar_tag(bytes, i) {
                    cur.push_str(std::str::from_utf8(tag).unwrap_or("$$"));
                    dollar_tag = Some(tag);
                    i = next_i;
                    continue;
                }
            }
        }

        if ch == '\'' && !in_double && !in_backtick {
            if in_single && next == Some('\'') {
                cur.push('\'');
                cur.push('\'');
                i += 2;
                continue;
            }
            in_single = !in_single;
            cur.push(ch);
            i += ch_len;
            continue;
        }

        if ch == '"' && !in_single && !in_backtick {
            in_double = !in_double;
            cur.push(ch);
            i += ch_len;
            continue;
        }

        if ch == '`' && !in_single && !in_double {
            in_backtick = !in_backtick;
            cur.push(ch);
            i += ch_len;
            continue;
        }

        if ch == ';' && !in_single && !in_double && !in_backtick {
            let trimmed = cur.trim();
            if !trimmed.is_empty()
                && !strip_leading_sql_comments(DbDriver::Sqlite, trimmed).is_empty()
            {
                out.push(trimmed.to_string());
            }
            cur.clear();
            i += 1;
            continue;
        }

        cur.push(ch);
        i += ch_len;
    }

    let tail = cur.trim();
    if !tail.is_empty() && !strip_leading_sql_comments(DbDriver::Sqlite, tail).is_empty() {
        out.push(tail.to_string());
    }
    out
}

pub fn format_sql_literal(driver: DbDriver, val: &Value) -> String {
    match val {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => match driver {
            DbDriver::Postgres => if *b { "TRUE".into() } else { "FALSE".into() },
            _ => if *b { "1".into() } else { "0".into() },
        },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let escaped = s.replace('\'', "''");
            if driver == DbDriver::Mssql {
                format!("N'{escaped}'")
            } else {
                format!("'{escaped}'")
            }
        }
        Value::Array(_) | Value::Object(_) => {
            let json_str = val.to_string().replace('\'', "''");
            format!("'{json_str}'")
        }
    }
}

pub fn build_mutation_sql(
    driver: DbDriver,
    qualified_table: &str,
    mutation: &RowMutation,
) -> Result<String> {
    match mutation {
        RowMutation::Update {
            primary_keys,
            changes,
        } => {
            if primary_keys.is_empty() {
                anyhow::bail!("UPDATE 操作需要至少一个主键条件");
            }
            if changes.is_empty() {
                anyhow::bail!("UPDATE 操作没有任何字段变更");
            }
            let sets: Vec<String> = changes
                .iter()
                .map(|(k, v)| format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v)))
                .collect();
            let wheres: Vec<String> = primary_keys
                .iter()
                .map(|(k, v)| {
                    if v.is_null() {
                        format!("{} IS NULL", quote_ident(driver, k))
                    } else {
                        format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v))
                    }
                })
                .collect();
            Ok(format!(
                "UPDATE {qualified_table} SET {} WHERE {}",
                sets.join(", "),
                wheres.join(" AND ")
            ))
        }
        RowMutation::Insert { values } => {
            if values.is_empty() {
                anyhow::bail!("INSERT 操作需要至少一个字段");
            }
            let cols: Vec<String> = values.keys().map(|k| quote_ident(driver, k)).collect();
            let vals: Vec<String> = values
                .values()
                .map(|v| format_sql_literal(driver, v))
                .collect();
            Ok(format!(
                "INSERT INTO {qualified_table} ({}) VALUES ({})",
                cols.join(", "),
                vals.join(", ")
            ))
        }
        RowMutation::Delete { primary_keys } => {
            if primary_keys.is_empty() {
                anyhow::bail!("DELETE 操作需要至少一个主键条件");
            }
            let wheres: Vec<String> = primary_keys
                .iter()
                .map(|(k, v)| {
                    if v.is_null() {
                        format!("{} IS NULL", quote_ident(driver, k))
                    } else {
                        format!("{} = {}", quote_ident(driver, k), format_sql_literal(driver, v))
                    }
                })
                .collect();
            Ok(format!(
                "DELETE FROM {qualified_table} WHERE {}",
                wheres.join(" AND ")
            ))
        }
    }
}

pub fn effective_host_port(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> (String, u16) {
    if let Some(lp) = tunnel_port {
        return ("127.0.0.1".to_string(), lp);
    }
    let default_port = match cfg.driver {
        DbDriver::Mysql => 3306,
        DbDriver::Postgres => 5432,
        DbDriver::Redis => 6379,
        DbDriver::Mssql => 1433,
        DbDriver::Oracle => 1521,
        DbDriver::Mongodb => 27017,
        DbDriver::Sqlite => 0,
    };
    (
        cfg.host.clone().unwrap_or_else(|| "127.0.0.1".to_string()),
        cfg.port.unwrap_or(default_port),
    )
}

pub fn is_tls_handshake_error(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Tls(_) => true,
        sqlx::Error::Database(_) | sqlx::Error::PoolTimedOut => false,
        _ => {
            let lower = err.to_string().to_lowercase();
            lower.contains("unknownprotocolversion")
                || lower.contains("corrupt message")
                || lower.contains("handshake")
                || lower.contains("invalid content type")
                || lower.contains("peer is incompatible")
                || lower.contains("protocol version")
                || lower.contains("rustls")
                || lower.contains("tls")
                || lower.contains("ssl")
                || lower.contains("certificate")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_tls_handshake_error;

    #[test]
    fn detects_rustls_unknown_protocol_version_io_error() {
        let io_err = std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "received corrupt message of type UnknownProtocolVersion",
        );
        assert!(is_tls_handshake_error(&sqlx::Error::Io(io_err)));

        let refused = std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "connection refused",
        );
        assert!(!is_tls_handshake_error(&sqlx::Error::Io(refused)));
        assert!(!is_tls_handshake_error(&sqlx::Error::PoolTimedOut));
    }
}
