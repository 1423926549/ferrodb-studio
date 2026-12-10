use crate::ddl::{generate_create_table_sql, quote_ident};
use crate::drivers::{
    build_mutation_sql, effective_host_port, is_tls_handshake_error, split_sql_statements,
    sql_preview_snippet, statement_expects_result_set, strip_leading_sql_comments,
    QueryCancelContext, RowStreamSink, ServerCancelHandle, SqlDatabaseDriver,
};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, ForeignKeyDef, IndexDef, ObjectTree,
    PageQueryRequest, QueryColumnMeta, QueryResult, RowMutation, StatementResult, TableObject,
    TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono::{NaiveDate, NaiveDateTime};
use futures::TryStreamExt;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::mysql::{
    MySqlConnectOptions, MySqlConnection, MySqlPool, MySqlPoolOptions, MySqlRow, MySqlSslMode,
};
use sqlx::{Column, Connection, Either, Executor, Row, TypeInfo, ValueRef};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Mutex, RwLock};

struct MysqlPinnedSession {
    conn: MySqlConnection,
    last_requested_db: Option<String>,
}

pub struct MysqlDriver {
    pool: MySqlPool,
    connect_opts: MySqlConnectOptions,
    default_db: Option<String>,
    pinned_sessions: Arc<RwLock<HashMap<String, Arc<Mutex<MysqlPinnedSession>>>>>,
}

impl MysqlDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let mut opts = MySqlConnectOptions::new()
            .host(&host)
            .port(port)
            .username(cfg.username.as_deref().unwrap_or("root"))
            .password(cfg.password.as_deref().unwrap_or(""));

        if let Some(db) = cfg.database.as_deref().filter(|s| !s.trim().is_empty()) {
            opts = opts.database(db);
        }

        let pool_opts = || {
            MySqlPoolOptions::new()
                .max_connections(5)
                .acquire_timeout(std::time::Duration::from_secs(10))
        };

        let (pool, connect_opts) = if cfg.use_tls {
            let tls_opts = opts.ssl_mode(MySqlSslMode::Required);
            match pool_opts().connect_with(tls_opts.clone()).await {
                Ok(p) => (p, tls_opts),
                Err(err) if is_tls_handshake_error(&err) => {
                    return Err(anyhow::Error::new(err)).with_context(|| {
                        format!(
                            "连接 MySQL {host}:{port} 失败（TLS 握手不兼容：目标服务可能仅支持旧版 TLS 1.0/1.1 或非标准 SSL，若在内网或 SSH 隧道中可关闭「启用 TLS」后重试）"
                        )
                    });
                }
                Err(err) => {
                    return Err(anyhow::Error::new(err))
                        .with_context(|| format!("连接 MySQL {host}:{port} 失败"));
                }
            }
        } else {
            let preferred_opts = opts.clone().ssl_mode(MySqlSslMode::Preferred);
            match pool_opts().connect_with(preferred_opts.clone()).await {
                Ok(p) => (p, preferred_opts),
                Err(err) if is_tls_handshake_error(&err) => {
                    let plain_opts = opts.ssl_mode(MySqlSslMode::Disabled);
                    let p = pool_opts()
                        .connect_with(plain_opts.clone())
                        .await
                        .with_context(|| format!("连接 MySQL {host}:{port} 失败"))?;
                    (p, plain_opts)
                }
                Err(err) => {
                    return Err(anyhow::Error::new(err))
                        .with_context(|| format!("连接 MySQL {host}:{port} 失败"));
                }
            }
        };

        Ok(Self {
            pool,
            connect_opts,
            default_db: cfg.database.clone().filter(|s| !s.trim().is_empty()),
            pinned_sessions: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    async fn get_or_create_pinned_session(
        &self,
        session_id: &str,
    ) -> Result<Arc<Mutex<MysqlPinnedSession>>> {
        if let Some(existing) = self.pinned_sessions.read().await.get(session_id).cloned() {
            return Ok(existing);
        }
        let conn = MySqlConnection::connect_with(&self.connect_opts)
            .await
            .context("建立 MySQL 标签页会话连接失败")?;
        let created = Arc::new(Mutex::new(MysqlPinnedSession {
            conn,
            last_requested_db: None,
        }));
        let mut guard = self.pinned_sessions.write().await;
        if let Some(existing) = guard.get(session_id).cloned() {
            drop(guard);
            if let Ok(mutex) = Arc::try_unwrap(created) {
                let _ = mutex.into_inner().conn.close().await;
            }
            return Ok(existing);
        }
        guard.insert(session_id.to_string(), created.clone());
        Ok(created)
    }

    fn resolve_db<'a>(&'a self, req_db: Option<&'a str>) -> Option<&'a str> {
        req_db
            .filter(|s| !s.trim().is_empty())
            .or(self.default_db.as_deref())
    }

    fn qualify_table(&self, database: Option<&str>, table_name: &str) -> String {
        if table_name.contains('.') {
            return table_name
                .split('.')
                .map(|p| quote_ident(DbDriver::Mysql, p))
                .collect::<Vec<_>>()
                .join(".");
        }
        if let Some(db) = self.resolve_db(database) {
            format!(
                "{}.{}",
                quote_ident(DbDriver::Mysql, db),
                quote_ident(DbDriver::Mysql, table_name)
            )
        } else {
            quote_ident(DbDriver::Mysql, table_name)
        }
    }
}

fn decode_mysql_text(row: &MySqlRow, idx: usize) -> Result<String> {
    if let Ok(s) = row.try_get::<String, _>(idx) {
        return Ok(s);
    }
    let bytes = row.try_get::<Vec<u8>, _>(idx)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn decode_mysql_opt_text(row: &MySqlRow, idx: usize) -> Result<Option<String>> {
    if row.try_get_raw(idx)?.is_null() {
        return Ok(None);
    }
    Ok(Some(decode_mysql_text(row, idx)?))
}

fn decode_mysql_cell(row: &MySqlRow, idx: usize) -> Value {
    let raw = match row.try_get_raw(idx) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    let type_name = raw.type_info().name().to_uppercase();
    if type_name == "BOOLEAN" || type_name == "TINYINT(1)" {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("INT") {
        if type_name.contains("UNSIGNED") {
            if let Ok(v) = row.try_get::<u64, _>(idx) {
                return json!(v);
            }
        } else if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("FLOAT") || type_name.contains("DOUBLE") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("DECIMAL") || type_name.contains("NUMERIC") {
        if let Ok(v) = row.try_get::<Decimal, _>(idx) {
            return Value::String(v.to_string());
        }
    }
    if type_name == "JSON" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return v;
        }
    }
    if type_name == "DATETIME" || type_name == "TIMESTAMP" {
        if let Ok(v) = row.try_get::<NaiveDateTime, _>(idx) {
            return Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string());
        }
    }
    if type_name == "DATE" {
        if let Ok(v) = row.try_get::<NaiveDate, _>(idx) {
            return Value::String(v.format("%Y-%m-%d").to_string());
        }
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return match String::from_utf8(bytes.clone()) {
            Ok(s) => Value::String(s),
            Err(_) => Value::String(format!("<BLOB {} bytes>", bytes.len())),
        };
    }
    Value::Null
}

fn mysql_rows_to_result(
    rows: Vec<MySqlRow>,
    pk_cols: &HashSet<String>,
    elapsed_ms: u64,
    total_count: Option<u64>,
    fallback_columns: Vec<QueryColumnMeta>,
) -> QueryResult {
    let mut columns = Vec::new();
    if let Some(first) = rows.first() {
        for col in first.columns() {
            let name = col.name().to_string();
            columns.push(QueryColumnMeta {
                is_primary_key: pk_cols.contains(&name),
                name,
                data_type: col.type_info().name().to_string(),
            });
        }
    } else {
        columns = fallback_columns;
    }
    let mut out_rows = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut r = Vec::with_capacity(row.len());
        for idx in 0..row.len() {
            r.push(decode_mysql_cell(row, idx));
        }
        out_rows.push(r);
    }
    let cnt = out_rows.len();
    QueryResult {
        columns,
        rows: out_rows,
        total_count,
        affected_rows: cnt as u64,
        execution_ms: elapsed_ms,
        message: format!("查询成功 · 返回 {cnt} 行"),
        statement_results: Vec::new(),
        has_more: false,
        truncated: false,
        page: None,
        page_size: None,
        paginated: false,
    }
}

#[async_trait]
impl SqlDatabaseDriver for MysqlDriver {
    async fn test_ping(&self) -> Result<String> {
        let row = sqlx::query("SELECT VERSION()")
            .fetch_one(&self.pool)
            .await?;
        let ver = decode_mysql_text(&row, 0)?;
        Ok(format!("MySQL {ver}"))
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let db_names: Vec<String> = if let Some(db) = &self.default_db {
            vec![db.clone()]
        } else {
            let rows = sqlx::query("SHOW DATABASES")
                .fetch_all(&self.pool)
                .await?;
            let mut all = Vec::with_capacity(rows.len());
            for row in &rows {
                all.push(decode_mysql_text(row, 0)?);
            }
            all.into_iter()
                .filter(|d| !matches!(d.as_str(), "information_schema" | "mysql" | "performance_schema" | "sys"))
                .collect()
        };

        let databases = db_names
            .into_iter()
            .map(|name| DatabaseNode {
                name,
                tables: Vec::new(),
                tables_loaded: false,
            })
            .collect();

        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Mysql,
            databases,
        })
    }

    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>> {
        let rows = sqlx::query(
            "SELECT CAST(TABLE_NAME AS CHAR), IF(TABLE_TYPE = 'VIEW', 'view', 'table'), \
             TABLE_ROWS, CAST(TABLE_COMMENT AS CHAR) \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME",
        )
        .bind(database)
        .fetch_all(&self.pool)
        .await?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let name = decode_mysql_text(row, 0)?;
            let kind = decode_mysql_text(row, 1)?;
            let row_estimate = if kind == "view" {
                None
            } else if row.try_get_raw(2).map(|r| r.is_null()).unwrap_or(true) {
                None
            } else if let Ok(v) = row.try_get::<i64, _>(2) {
                Some(v.max(0))
            } else if let Ok(v) = row.try_get::<u64, _>(2) {
                Some(i64::try_from(v).unwrap_or(i64::MAX))
            } else {
                decode_mysql_text(row, 2)
                    .ok()
                    .and_then(|s| s.trim().parse::<i64>().ok())
                    .map(|v| v.max(0))
            };
            let comment = decode_mysql_opt_text(row, 3)
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !(kind == "view" && s.eq_ignore_ascii_case("VIEW")));
            out.push(TableObject {
                name,
                kind,
                row_estimate,
                comment,
            });
        }

        // Procedures
        if let Ok(proc_rows) = sqlx::query(
            "SELECT CAST(ROUTINE_NAME AS CHAR), CAST(ROUTINE_COMMENT AS CHAR) \
             FROM information_schema.ROUTINES \
             WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE' \
             ORDER BY ROUTINE_NAME",
        )
        .bind(database)
        .fetch_all(&self.pool)
        .await
        {
            for row in &proc_rows {
                if let Ok(name) = decode_mysql_text(row, 0) {
                    let comment = decode_mysql_opt_text(row, 1)
                        .ok()
                        .flatten()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    out.push(TableObject {
                        name,
                        kind: "procedure".to_string(),
                        row_estimate: None,
                        comment,
                    });
                }
            }
        }

        // Functions
        if let Ok(fn_rows) = sqlx::query(
            "SELECT CAST(ROUTINE_NAME AS CHAR), CAST(ROUTINE_COMMENT AS CHAR) \
             FROM information_schema.ROUTINES \
             WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION' \
             ORDER BY ROUTINE_NAME",
        )
        .bind(database)
        .fetch_all(&self.pool)
        .await
        {
            for row in &fn_rows {
                if let Ok(name) = decode_mysql_text(row, 0) {
                    let comment = decode_mysql_opt_text(row, 1)
                        .ok()
                        .flatten()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    out.push(TableObject {
                        name,
                        kind: "function".to_string(),
                        row_estimate: None,
                        comment,
                    });
                }
            }
        }

        // Triggers
        if let Ok(trg_rows) = sqlx::query(
            "SELECT CAST(TRIGGER_NAME AS CHAR), \
             CAST(CONCAT(ACTION_TIMING, ' ', EVENT_MANIPULATION, ' ON ', EVENT_OBJECT_TABLE) AS CHAR) \
             FROM information_schema.TRIGGERS \
             WHERE TRIGGER_SCHEMA = ? \
             ORDER BY TRIGGER_NAME",
        )
        .bind(database)
        .fetch_all(&self.pool)
        .await
        {
            for row in &trg_rows {
                if let Ok(name) = decode_mysql_text(row, 0) {
                    let comment = decode_mysql_opt_text(row, 1)
                        .ok()
                        .flatten()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    out.push(TableObject {
                        name,
                        kind: "trigger".to_string(),
                        row_estimate: None,
                        comment,
                    });
                }
            }
        }

        // Scheduled Events
        if let Ok(evt_rows) = sqlx::query(
            "SELECT CAST(EVENT_NAME AS CHAR), \
             CAST(COALESCE(NULLIF(TRIM(EVENT_COMMENT), ''), CONCAT(STATUS, ' · ', EVENT_TYPE, CASE WHEN INTERVAL_VALUE IS NOT NULL THEN CONCAT(' EVERY ', INTERVAL_VALUE, ' ', INTERVAL_FIELD) ELSE '' END)) AS CHAR) \
             FROM information_schema.EVENTS \
             WHERE EVENT_SCHEMA = ? \
             ORDER BY EVENT_NAME",
        )
        .bind(database)
        .fetch_all(&self.pool)
        .await
        {
            for row in &evt_rows {
                if let Ok(name) = decode_mysql_text(row, 0) {
                    let comment = decode_mysql_opt_text(row, 1)
                        .ok()
                        .flatten()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    out.push(TableObject {
                        name,
                        kind: "event".to_string(),
                        row_estimate: None,
                        comment,
                    });
                }
            }
        }

        Ok(out)
    }

    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let db = self
            .resolve_db(database)
            .context("MySQL 查询表结构需要指定数据库名称")?
            .to_string();

        let table_comment = sqlx::query(
            "SELECT CAST(TABLE_COMMENT AS CHAR) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1",
        )
        .bind(&db)
        .bind(table_name)
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten()
        .and_then(|row| decode_mysql_opt_text(&row, 0).ok().flatten())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("VIEW"));

        let col_rows = sqlx::query(
            "SELECT CAST(COLUMN_NAME AS CHAR), CAST(DATA_TYPE AS CHAR), CAST(COLUMN_TYPE AS CHAR), \
             CAST(IS_NULLABLE AS CHAR), CAST(COLUMN_DEFAULT AS CHAR), CAST(COLUMN_KEY AS CHAR), CAST(COLUMN_COMMENT AS CHAR), CAST(EXTRA AS CHAR) \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
        )
        .bind(&db)
        .bind(table_name)
        .fetch_all(&self.pool)
        .await?;

        let mut columns: Vec<ColumnDef> = Vec::with_capacity(col_rows.len());
        for row in &col_rows {
            let name = decode_mysql_text(row, 0)?;
            let data_type = decode_mysql_text(row, 1)?;
            let col_type = decode_mysql_text(row, 2)?;
            let nullable = decode_mysql_text(row, 3)?;
            let default_value = decode_mysql_opt_text(row, 4)?;
            let key = decode_mysql_text(row, 5)?;
            let comment = decode_mysql_text(row, 6)?;
            let extra = decode_mysql_opt_text(row, 7).ok().flatten().unwrap_or_default();
            let length = col_type
                .split_once('(')
                .and_then(|(_, rest)| rest.strip_suffix(')'))
                .map(|s| s.to_string());
            columns.push(ColumnDef {
                name,
                data_type: data_type.to_uppercase(),
                length,
                nullable: nullable.eq_ignore_ascii_case("YES"),
                is_primary_key: key.eq_ignore_ascii_case("PRI"),
                auto_increment: extra.to_ascii_lowercase().contains("auto_increment"),
                default_value,
                comment: if comment.is_empty() { None } else { Some(comment) },
            });
        }

        let idx_rows = sqlx::query(
            "SELECT CAST(INDEX_NAME AS CHAR), CAST(NON_UNIQUE AS SIGNED), CAST(COLUMN_NAME AS CHAR), CAST(INDEX_TYPE AS CHAR) \
             FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        )
        .bind(&db)
        .bind(table_name)
        .fetch_all(&self.pool)
        .await?;

        let mut indexes: Vec<IndexDef> = Vec::new();
        for row in &idx_rows {
            let name = decode_mysql_text(row, 0)?;
            let non_unique: i64 = row.try_get(1)?;
            let col = decode_mysql_text(row, 2)?;
            let method = decode_mysql_text(row, 3)?;
            if let Some(existing) = indexes.iter_mut().find(|i| i.name == name) {
                existing.columns.push(col);
            } else {
                indexes.push(IndexDef {
                    name,
                    columns: vec![col],
                    is_unique: non_unique == 0,
                    method,
                });
            }
        }

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        if let Ok(fk_rows) = sqlx::query(
            "SELECT CAST(kcu.CONSTRAINT_NAME AS CHAR), CAST(kcu.COLUMN_NAME AS CHAR), \
             CAST(kcu.REFERENCED_TABLE_NAME AS CHAR), CAST(kcu.REFERENCED_COLUMN_NAME AS CHAR), \
             CAST(rc.DELETE_RULE AS CHAR), CAST(rc.UPDATE_RULE AS CHAR) \
             FROM information_schema.KEY_COLUMN_USAGE kcu \
             LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc \
               ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME \
             WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ? AND kcu.REFERENCED_TABLE_NAME IS NOT NULL \
             ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION",
        )
        .bind(&db)
        .bind(table_name)
        .fetch_all(&self.pool)
        .await
        {
            for row in &fk_rows {
                let Ok(fk_name) = decode_mysql_text(row, 0) else { continue; };
                let Ok(col_name) = decode_mysql_text(row, 1) else { continue; };
                let Ok(ref_tbl) = decode_mysql_text(row, 2) else { continue; };
                let Ok(ref_col) = decode_mysql_text(row, 3) else { continue; };
                let on_delete = decode_mysql_opt_text(row, 4).ok().flatten().filter(|s| !s.is_empty());
                let on_update = decode_mysql_opt_text(row, 5).ok().flatten().filter(|s| !s.is_empty());
                if let Some(existing) = foreign_keys.iter_mut().find(|f| f.name == fk_name) {
                    existing.columns.push(col_name);
                    existing.ref_columns.push(ref_col);
                } else {
                    foreign_keys.push(ForeignKeyDef {
                        name: fk_name,
                        columns: vec![col_name],
                        ref_table: ref_tbl,
                        ref_columns: vec![ref_col],
                        on_delete,
                        on_update,
                    });
                }
            }
        }

        let qtable = self.qualify_table(Some(&db), table_name);
        let ddl = match sqlx::query(&format!("SHOW CREATE TABLE {qtable}"))
            .fetch_optional(&self.pool)
            .await
        {
            Ok(Some(row)) => decode_mysql_text(&row, 1).unwrap_or_else(|_| {
                generate_create_table_sql(DbDriver::Mysql, table_name, &columns, &indexes)
            }),
            _ => generate_create_table_sql(DbDriver::Mysql, table_name, &columns, &indexes),
        };

        Ok(TableSchema {
            database: db,
            table_name: table_name.to_string(),
            columns,
            indexes,
            ddl,
            table_comment,
            foreign_keys,
        })
    }

    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult> {
        self.fetch_table_page_cancellable(req, None).await
    }

    async fn fetch_table_page_cancellable(
        &self,
        req: &PageQueryRequest,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let start = Instant::now();
        let schema = self
            .get_table_schema(req.database.as_deref(), &req.table_name)
            .await?;
        let pk_set: HashSet<String> = schema
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.clone())
            .collect();

        let mut conn = self.pool.acquire().await?;
        if let Some(ctx) = &cancel {
            if let Ok(tid) = sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()")
                .fetch_one(&mut *conn)
                .await
            {
                let mut guard = ctx.server_handle.lock().await;
                *guard = Some(ServerCancelHandle::Mysql {
                    pool: self.pool.clone(),
                    thread_id: tid,
                });
            }
        }

        let qtable = self.qualify_table(req.database.as_deref(), &req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let mut fast_total: Option<i64> = None;
        if where_sql.is_empty() {
            if let Some(db) = self.resolve_db(req.database.as_deref()) {
                let est: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT CAST(TABLE_ROWS AS SIGNED) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                )
                .bind(db)
                .bind(&req.table_name)
                .fetch_optional(&mut *conn)
                .await
                .ok()
                .flatten()
                .flatten();
                if let Some(n) = est {
                    if n >= 50_000 {
                        fast_total = Some(n);
                    }
                }
            }
        }
        let total: i64 = match fast_total {
            Some(n) => n,
            None => {
                let count_sql = format!("SELECT COUNT(*) FROM {qtable}{where_sql}");
                let fut = sqlx::query_scalar(&count_sql).fetch_one(&mut *conn);
                if let Some(ctx) = &cancel {
                    tokio::select! {
                        biased;
                        _ = ctx.wait_cancelled() => anyhow::bail!("查询已取消"),
                        res = fut => res?,
                    }
                } else {
                    fut.await?
                }
            }
        };

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req.sort_dir.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Mysql, sc))
        } else {
            String::new()
        };

        let page = req.page.max(1);
        let page_size = req.page_size.clamp(1, 1000);
        let offset = (page - 1) * page_size;
        let query_sql = format!("SELECT * FROM {qtable}{where_sql}{order_sql} LIMIT {page_size} OFFSET {offset}");
        let rows_fut = sqlx::query(&query_sql).fetch_all(&mut *conn);
        let rows = if let Some(ctx) = &cancel {
            tokio::select! {
                biased;
                _ = ctx.wait_cancelled() => anyhow::bail!("查询已取消"),
                res = rows_fut => res?,
            }
        } else {
            rows_fut.await?
        };
        let elapsed = start.elapsed().as_millis() as u64;

        let mut res = mysql_rows_to_result(rows, &pk_set, elapsed, Some(total.max(0) as u64), Vec::new());
        if res.columns.is_empty() {
            res.columns = schema
                .columns
                .into_iter()
                .map(|c| QueryColumnMeta {
                    name: c.name,
                    data_type: c.data_type,
                    is_primary_key: c.is_primary_key,
                })
                .collect();
        }
        Ok(res)
    }

    fn driver_kind(&self) -> DbDriver {
        DbDriver::Mysql
    }

    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        let qtable = self.qualify_table(database, table_name);
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Mysql, &qtable, m)?;
            let done = sqlx::query(&sql).execute(&mut *tx).await?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn execute_batch_in_tx(
        &self,
        _database: Option<&str>,
        statements: &[String],
    ) -> Result<u64> {
        if statements.is_empty() {
            return Ok(0);
        }
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for (idx, stmt) in statements.iter().enumerate() {
            let done = sqlx::query(stmt)
                .execute(&mut *tx)
                .await
                .map_err(|e| anyhow::anyhow!("第 {} 批写入失败（已回滚）: {e}", idx + 1))?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn stream_query(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<Arc<AtomicBool>>,
        sink: &mut (dyn RowStreamSink + Send),
    ) -> Result<usize> {
        let mut conn = self.pool.acquire().await?;
        if let Some(db) = self.resolve_db(database) {
            let use_sql = format!("USE {}", quote_ident(DbDriver::Mysql, db));
            exec_mysql_raw(&mut conn, &use_sql).await?;
        }
        let mut stream = sqlx::query(sql).fetch(&mut *conn);
        let mut sent_cols = false;
        let mut count = 0usize;
        while let Some(row) = stream.try_next().await? {
            if let Some(flag) = cancel.as_deref() {
                if flag.load(Ordering::Relaxed) {
                    anyhow::bail!("已取消导出任务");
                }
            }
            if !sent_cols {
                let cols = row
                    .columns()
                    .iter()
                    .map(|col| QueryColumnMeta {
                        name: col.name().to_string(),
                        data_type: col.type_info().name().to_string(),
                        is_primary_key: false,
                    })
                    .collect();
                sink.on_columns(cols)?;
                sent_cols = true;
            }
            let mut vals = Vec::with_capacity(row.len());
            for idx in 0..row.len() {
                vals.push(decode_mysql_cell(&row, idx));
            }
            sink.on_row(vals)?;
            count += 1;
        }
        Ok(count)
    }

    async fn estimate_table_rows(&self, database: Option<&str>, table_name: &str) -> Option<u64> {
        if let Some(db) = self.resolve_db(database) {
            let est: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(
                "SELECT CAST(TABLE_ROWS AS SIGNED) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
            )
            .bind(db)
            .bind(table_name)
            .fetch_optional(&self.pool)
            .await
            .ok()
            .flatten()
            .flatten();
            if let Some(n) = est {
                if n >= 50_000 {
                    return Some(n as u64);
                }
            }
        }
        let qtable = self.qualify_table(database, table_name);
        let sql = format!("SELECT COUNT(*) FROM {qtable}");
        sqlx::query_scalar::<_, i64>(&sql)
            .fetch_one(&self.pool)
            .await
            .ok()
            .map(|n| n.max(0) as u64)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult> {
        let pool = self.pool.clone();
        let target_db = self.resolve_db(database).map(|s| s.to_string());
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_mysql_sql_inner(pool, target_db, sql_owned, None).await })
            .await
            .map_err(|e| anyhow::anyhow!("SQL 执行任务异常中断: {e}"))?
    }

    async fn execute_sql_cancellable(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let pool = self.pool.clone();
        let target_db = self.resolve_db(database).map(|s| s.to_string());
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_mysql_sql_inner(pool, target_db, sql_owned, cancel).await })
            .await
            .map_err(|e| anyhow::anyhow!("SQL 执行任务异常中断: {e}"))?
    }

    async fn execute_sql_in_session(
        &self,
        session_id: &str,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let start = Instant::now();
        let stmts = split_sql_statements(sql);
        if stmts.is_empty() {
            anyhow::bail!("SQL 语句为空");
        }

        let session_arc = self.get_or_create_pinned_session(session_id).await?;
        let mut guard = session_arc.lock().await;

        let thread_id = match sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()")
            .fetch_one(&mut guard.conn)
            .await
        {
            Ok(tid) => Some(tid),
            Err(_) => {
                guard.conn = MySqlConnection::connect_with(&self.connect_opts)
                    .await
                    .context("重新建立 MySQL 标签页会话连接失败")?;
                guard.last_requested_db = None;
                sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()")
                    .fetch_one(&mut guard.conn)
                    .await
                    .ok()
            }
        };

        if let (Some(ctx), Some(tid)) = (&cancel, thread_id) {
            let mut srv = ctx.server_handle.lock().await;
            *srv = Some(ServerCancelHandle::Mysql {
                pool: self.pool.clone(),
                thread_id: tid,
            });
        }

        let target_db = self.resolve_db(database).map(|s| s.to_string());
        if !has_database_ddl(&stmts) {
            if let Some(db) = target_db.as_deref() {
                if guard.last_requested_db.as_deref() != Some(db) {
                    let use_sql = format!("USE {}", quote_ident(DbDriver::Mysql, db));
                    exec_mysql_raw(&mut guard.conn, &use_sql)
                        .await
                        .with_context(|| format!("切换 MySQL 数据库 {db} 失败"))?;
                    guard.last_requested_db = Some(db.to_string());
                }
            }
        }

        let (statement_results, total_affected) =
            run_mysql_script(&mut guard.conn, &stmts, cancel.as_ref()).await?;

        let elapsed = start.elapsed().as_millis() as u64;
        Ok(build_mysql_query_result(
            statement_results,
            total_affected,
            elapsed,
        ))
    }

    async fn close_sql_session(&self, session_id: &str) {
        let removed = self.pinned_sessions.write().await.remove(session_id);
        if let Some(arc) = removed {
            if let Ok(mutex) = Arc::try_unwrap(arc) {
                let _ = mutex.into_inner().conn.close().await;
            }
        }
    }

    async fn apply_ddl(&self, database: Option<&str>, ddl_sql: &str) -> Result<u64> {
        let pool = self.pool.clone();
        let target_db = self.resolve_db(database).map(|s| s.to_string());
        let ddl_owned = ddl_sql.to_string();
        tokio::spawn(async move {
            let stmts = split_sql_statements(&ddl_owned);
            let is_db_ddl = has_database_ddl(&stmts);
            let mut conn = pool.acquire().await?;
            if !is_db_ddl {
                if let Some(db) = target_db.as_deref() {
                    let use_sql = format!("USE {}", quote_ident(DbDriver::Mysql, db));
                    exec_mysql_raw(&mut conn, &use_sql)
                        .await
                        .with_context(|| format!("切换 MySQL 数据库 {db} 失败"))?;
                }
            }
            let mut affected = 0u64;
            for stmt in stmts {
                match exec_mysql_raw(&mut conn, &stmt).await {
                    Ok(n) => affected += n,
                    Err(e) => {
                        let _ = exec_mysql_raw(&mut conn, "ROLLBACK").await;
                        return Err(e);
                    }
                }
            }
            Ok(affected)
        })
        .await
        .map_err(|e| anyhow::anyhow!("DDL 执行任务异常中断: {e}"))?
    }

    async fn get_object_definition(
        &self,
        database: Option<&str>,
        object_kind: &str,
        object_name: &str,
    ) -> Result<String> {
        let target_db = self
            .resolve_db(database)
            .map(|s| s.to_string())
            .ok_or_else(|| anyhow::anyhow!("MySQL 需要指定数据库上下文"))?;
        let (schema, name) = if let Some((db_part, obj_part)) = object_name.split_once('.') {
            (db_part.to_string(), obj_part.to_string())
        } else {
            (target_db, object_name.to_string())
        };
        let qtarget = format!(
            "{}.{}",
            quote_ident(DbDriver::Mysql, &schema),
            quote_ident(DbDriver::Mysql, &name)
        );

        match object_kind {
            "procedure" => {
                let show_sql = format!("SHOW CREATE PROCEDURE {qtarget}");
                if let Ok(rows) = sqlx::raw_sql(&show_sql).fetch_all(&self.pool).await {
                    if let Some(row) = rows.first() {
                        if let Ok(Some(ddl)) = decode_mysql_opt_text(row, 2) {
                            let trimmed = ddl.trim();
                            if !trimmed.is_empty() {
                                return Ok(format!(
                                    "-- 如需覆盖重建，可先取消下一行注释:\n-- DROP PROCEDURE IF EXISTS {qtarget};\nDELIMITER $$\n\n{trimmed}\n$$\n\nDELIMITER ;\n"
                                ));
                            }
                        }
                    }
                }
                if let Some(row) = sqlx::query(
                    "SELECT CAST(ROUTINE_DEFINITION AS CHAR) \
                     FROM information_schema.ROUTINES \
                     WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = 'PROCEDURE' \
                     LIMIT 1",
                )
                .bind(&schema)
                .bind(&name)
                .fetch_optional(&self.pool)
                .await?
                {
                    if let Ok(Some(body)) = decode_mysql_opt_text(&row, 0) {
                        let trimmed = body.trim();
                        if !trimmed.is_empty() {
                            return Ok(format!(
                                "-- 仅获取到存储过程主体定义（缺少 SHOW CREATE PROCEDURE 权限或 DEFINER 受限）\nCREATE PROCEDURE {qtarget}()\n{trimmed}\n"
                            ));
                        }
                    }
                }
                anyhow::bail!("未找到存储过程 {qtarget} 的定义或当前账号无访问权限")
            }
            "trigger" => {
                let show_sql = format!("SHOW CREATE TRIGGER {qtarget}");
                if let Ok(rows) = sqlx::raw_sql(&show_sql).fetch_all(&self.pool).await {
                    if let Some(row) = rows.first() {
                        if let Ok(Some(ddl)) = decode_mysql_opt_text(row, 2) {
                            let trimmed = ddl.trim();
                            if !trimmed.is_empty() {
                                return Ok(format!(
                                    "-- 如需覆盖重建，可先取消下一行注释:\n-- DROP TRIGGER IF EXISTS {qtarget};\nDELIMITER $$\n\n{trimmed}\n$$\n\nDELIMITER ;\n"
                                ));
                            }
                        }
                    }
                }
                if let Some(row) = sqlx::query(
                    "SELECT ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, CAST(ACTION_STATEMENT AS CHAR) \
                     FROM information_schema.TRIGGERS \
                     WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? \
                     LIMIT 1",
                )
                .bind(&schema)
                .bind(&name)
                .fetch_optional(&self.pool)
                .await?
                {
                    let timing = decode_mysql_opt_text(&row, 0).ok().flatten().unwrap_or_default();
                    let event = decode_mysql_opt_text(&row, 1).ok().flatten().unwrap_or_default();
                    let tbl = decode_mysql_opt_text(&row, 2).ok().flatten().unwrap_or_default();
                    if let Ok(Some(stmt)) = decode_mysql_opt_text(&row, 3) {
                        let trimmed = stmt.trim();
                        if !trimmed.is_empty() {
                            return Ok(format!(
                                "CREATE TRIGGER {qtarget} {timing} {event} ON {}\nFOR EACH ROW\n{trimmed};\n",
                                quote_ident(DbDriver::Mysql, &tbl)
                            ));
                        }
                    }
                }
                anyhow::bail!("未找到触发器 {qtarget} 的定义或当前账号无访问权限")
            }
            "event" => {
                let show_sql = format!("SHOW CREATE EVENT {qtarget}");
                if let Ok(rows) = sqlx::raw_sql(&show_sql).fetch_all(&self.pool).await {
                    if let Some(row) = rows.first() {
                        if let Ok(Some(ddl)) = decode_mysql_opt_text(row, 3) {
                            let trimmed = ddl.trim();
                            if !trimmed.is_empty() {
                                return Ok(format!(
                                    "-- 如需覆盖重建，可先取消下一行注释:\n-- DROP EVENT IF EXISTS {qtarget};\nDELIMITER $$\n\n{trimmed}\n$$\n\nDELIMITER ;\n"
                                ));
                            }
                        }
                    }
                }
                if let Some(row) = sqlx::query(
                    "SELECT CAST(EVENT_DEFINITION AS CHAR) \
                     FROM information_schema.EVENTS \
                     WHERE EVENT_SCHEMA = ? AND EVENT_NAME = ? \
                     LIMIT 1",
                )
                .bind(&schema)
                .bind(&name)
                .fetch_optional(&self.pool)
                .await?
                {
                    if let Ok(Some(def)) = decode_mysql_opt_text(&row, 0) {
                        let trimmed = def.trim();
                        if !trimmed.is_empty() {
                            return Ok(format!("-- 事件主体定义\n{trimmed}\n"));
                        }
                    }
                }
                anyhow::bail!("未找到事件 {qtarget} 的定义或当前账号无访问权限")
            }
            "function" => {
                let show_sql = format!("SHOW CREATE FUNCTION {qtarget}");
                if let Ok(rows) = sqlx::raw_sql(&show_sql).fetch_all(&self.pool).await {
                    if let Some(row) = rows.first() {
                        if let Ok(Some(ddl)) = decode_mysql_opt_text(row, 2) {
                            let trimmed = ddl.trim();
                            if !trimmed.is_empty() {
                                return Ok(format!(
                                    "-- 如需覆盖重建，可先取消下一行注释:\n-- DROP FUNCTION IF EXISTS {qtarget};\nDELIMITER $$\n\n{trimmed}\n$$\n\nDELIMITER ;\n"
                                ));
                            }
                        }
                    }
                }
                if let Some(row) = sqlx::query(
                    "SELECT CAST(ROUTINE_DEFINITION AS CHAR) \
                     FROM information_schema.ROUTINES \
                     WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = 'FUNCTION' \
                     LIMIT 1",
                )
                .bind(&schema)
                .bind(&name)
                .fetch_optional(&self.pool)
                .await?
                {
                    if let Ok(Some(body)) = decode_mysql_opt_text(&row, 0) {
                        let trimmed = body.trim();
                        if !trimmed.is_empty() {
                            return Ok(format!(
                                "-- 仅获取到函数主体定义（缺少 SHOW CREATE FUNCTION 权限或 DEFINER 受限）\nCREATE FUNCTION {qtarget}() RETURNS VARCHAR(255)\n{trimmed}\n"
                            ));
                        }
                    }
                }
                anyhow::bail!("未找到函数 {qtarget} 的定义或当前账号无访问权限")
            }
            "view" => {
                let show_sql = format!("SHOW CREATE VIEW {qtarget}");
                let rows = sqlx::raw_sql(&show_sql).fetch_all(&self.pool).await?;
                if let Some(row) = rows.first() {
                    if let Ok(Some(ddl)) = decode_mysql_opt_text(row, 1) {
                        let trimmed = ddl.trim();
                        if !trimmed.is_empty() {
                            return Ok(if trimmed.ends_with(';') {
                                format!("{trimmed}\n")
                            } else {
                                format!("{trimmed};\n")
                            });
                        }
                    }
                }
                anyhow::bail!("未找到视图 {qtarget} 的定义")
            }
            other => anyhow::bail!("MySQL 暂不支持查看 {other} 定义"),
        }
    }

    async fn close(&self) {
        let drained: Vec<_> = self
            .pinned_sessions
            .write()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        for arc in drained {
            if let Ok(mutex) = Arc::try_unwrap(arc) {
                let _ = mutex.into_inner().conn.close().await;
            }
        }
        self.pool.close().await;
    }
}

async fn exec_mysql_raw(conn: &mut MySqlConnection, sql: &str) -> Result<u64> {
    let mut stream = sqlx::raw_sql(sql).fetch_many(&mut *conn);
    let mut affected = 0u64;
    while let Some(item) = stream.try_next().await? {
        if let Either::Left(done) = item {
            affected += done.rows_affected();
        }
    }
    Ok(affected)
}

fn has_database_ddl(stmts: &[String]) -> bool {
    stmts.iter().any(|stmt| {
        let body = strip_leading_sql_comments(DbDriver::Mysql, stmt);
        let mut words = body.split_whitespace();
        matches!(
            (words.next(), words.next()),
            (Some(a), Some(b))
                if (a.eq_ignore_ascii_case("CREATE") || a.eq_ignore_ascii_case("DROP"))
                    && b.eq_ignore_ascii_case("DATABASE")
        )
    })
}

async fn run_mysql_script(
    conn: &mut MySqlConnection,
    stmts: &[String],
    cancel: Option<&QueryCancelContext>,
) -> Result<(Vec<StatementResult>, u64)> {
    let mut statement_results: Vec<StatementResult> = Vec::with_capacity(stmts.len());
    let mut total_affected = 0u64;
    let max_rows = cancel.and_then(|c| c.max_rows);
    for (i, stmt) in stmts.iter().enumerate() {
        if let Some(ctx) = cancel {
            if ctx.is_cancelled() {
                anyhow::bail!("查询已取消");
            }
        }
        let stmt_start = Instant::now();
        let mut stmt_rows: Vec<MySqlRow> = Vec::new();
        let mut stmt_affected = 0u64;
        let mut stmt_truncated = false;
        let expects_rows = statement_expects_result_set(DbDriver::Mysql, stmt);
        let mut fallback_cols: Vec<QueryColumnMeta> = Vec::new();

        if expects_rows {
            if let Ok(desc) = conn.describe(stmt.as_str()).await {
                fallback_cols = desc
                    .columns()
                    .iter()
                    .map(|c| QueryColumnMeta {
                        name: c.name().to_string(),
                        data_type: c.type_info().name().to_string(),
                        is_primary_key: false,
                    })
                    .collect();
            }
        }

        {
            let mut stream = sqlx::raw_sql(stmt).fetch_many(&mut *conn);
            loop {
                let next_item = if let Some(ctx) = cancel {
                    tokio::select! {
                        biased;
                        _ = ctx.wait_cancelled() => anyhow::bail!("查询已取消"),
                        item = stream.try_next() => item,
                    }
                } else {
                    stream.try_next().await
                }
                .with_context(|| format!("第 {} 条语句执行失败 ({})", i + 1, sql_preview_snippet(stmt)))?;

                match next_item {
                    Some(Either::Left(done)) => {
                        stmt_affected += done.rows_affected();
                        total_affected += done.rows_affected();
                    }
                    Some(Either::Right(row)) => {
                        if max_rows.is_some_and(|cap| stmt_rows.len() >= cap) {
                            stmt_truncated = true;
                            break;
                        }
                        stmt_rows.push(row);
                    }
                    None => break,
                }
            }
        }

        let stmt_ms = stmt_start.elapsed().as_millis() as u64;
        let is_result_set = !stmt_rows.is_empty() || expects_rows || !fallback_cols.is_empty();
        if is_result_set {
            let qr = mysql_rows_to_result(stmt_rows, &HashSet::new(), stmt_ms, None, fallback_cols);
            let msg = if stmt_truncated {
                format!("{}（已截断，仅显示前 {} 行）", qr.message, qr.rows.len())
            } else {
                qr.message
            };
            statement_results.push(StatementResult {
                index: i + 1,
                sql_preview: sql_preview_snippet(stmt),
                columns: qr.columns,
                rows: qr.rows,
                affected_rows: qr.affected_rows,
                execution_ms: stmt_ms,
                message: msg,
                has_more: stmt_truncated,
                truncated: stmt_truncated,
            });
        } else {
            statement_results.push(StatementResult {
                index: i + 1,
                sql_preview: sql_preview_snippet(stmt),
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: stmt_affected,
                execution_ms: stmt_ms,
                message: format!("执行成功 · 影响 {stmt_affected} 行 · 耗时 {stmt_ms}ms"),
                has_more: false,
                truncated: false,
            });
        }
    }
    Ok((statement_results, total_affected))
}

async fn execute_mysql_sql_inner(
    pool: MySqlPool,
    target_db: Option<String>,
    sql: String,
    cancel: Option<QueryCancelContext>,
) -> Result<QueryResult> {
    let start = Instant::now();
    let stmts = split_sql_statements(&sql);
    if stmts.is_empty() {
        anyhow::bail!("SQL 语句为空");
    }

    let mut conn = pool.acquire().await?;
    if !has_database_ddl(&stmts) {
        if let Some(db) = target_db.as_deref() {
            let use_sql = format!("USE {}", quote_ident(DbDriver::Mysql, db));
            exec_mysql_raw(&mut conn, &use_sql)
                .await
                .with_context(|| format!("切换 MySQL 数据库 {db} 失败"))?;
        }
    }

    if let Some(ctx) = &cancel {
        if let Ok(tid) = sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()")
            .fetch_one(&mut *conn)
            .await
        {
            let mut guard = ctx.server_handle.lock().await;
            *guard = Some(ServerCancelHandle::Mysql {
                pool: pool.clone(),
                thread_id: tid,
            });
        }
    }

    let (statement_results, total_affected) =
        match run_mysql_script(&mut conn, &stmts, cancel.as_ref()).await {
            Ok(res) => res,
            Err(e) => {
                let _ = exec_mysql_raw(&mut conn, "ROLLBACK").await;
                return Err(e);
            }
        };

    let elapsed = start.elapsed().as_millis() as u64;
    Ok(build_mysql_query_result(
        statement_results,
        total_affected,
        elapsed,
    ))
}

fn build_mysql_query_result(
    statement_results: Vec<StatementResult>,
    total_affected: u64,
    elapsed: u64,
) -> QueryResult {
    let primary = statement_results
        .iter()
        .rev()
        .find(|s| !s.columns.is_empty())
        .or_else(|| statement_results.last())
        .cloned();

    if let Some(p) = primary {
        let msg = if statement_results.len() > 1 && p.columns.is_empty() {
            format!(
                "执行完成 · 共 {} 条语句 · 累计影响 {total_affected} 行 · 耗时 {elapsed}ms",
                statement_results.len()
            )
        } else {
            p.message
        };
        QueryResult {
            columns: p.columns,
            rows: p.rows,
            total_count: None,
            affected_rows: if p.affected_rows > 0 { p.affected_rows } else { total_affected },
            execution_ms: elapsed,
            message: msg,
            statement_results,
            has_more: p.has_more,
            truncated: p.truncated,
            page: None,
            page_size: None,
            paginated: false,
        }
    } else {
        QueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            total_count: None,
            affected_rows: total_affected,
            execution_ms: elapsed,
            message: format!("执行成功 · 影响 {total_affected} 行 · 耗时 {elapsed}ms"),
            statement_results,
            has_more: false,
            truncated: false,
            page: None,
            page_size: None,
            paginated: false,
        }
    }
}
