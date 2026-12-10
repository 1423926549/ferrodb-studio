use crate::ddl::{generate_create_table_sql_ext, quote_ident};
use crate::drivers::{
    build_mutation_sql, split_sql_statements, sql_preview_snippet, statement_expects_result_set,
    QueryCancelContext, RowStreamSink, SqlDatabaseDriver,
};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, ForeignKeyDef, IndexDef, ObjectTree,
    PageQueryRequest, QueryColumnMeta, QueryResult, RowMutation, StatementResult, TableObject,
    TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use futures::TryStreamExt;
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection, SqlitePool, SqlitePoolOptions, SqliteRow};
use sqlx::{Column, Connection, Either, Executor, Row, TypeInfo, ValueRef};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock};

pub struct SqliteDriver {
    pool: SqlitePool,
    connect_opts: SqliteConnectOptions,
    is_memory: bool,
    pinned_sessions: Arc<RwLock<HashMap<String, Arc<Mutex<SqliteConnection>>>>>,
}

impl SqliteDriver {
    pub async fn create_database_file(path: &str) -> Result<()> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            anyhow::bail!("请指定要创建的 SQLite 数据库文件路径");
        }
        let p = Path::new(trimmed);
        if p.exists() {
            anyhow::bail!("目标 SQLite 文件已存在: {trimmed}，请直接使用「打开已有文件」连接");
        }
        if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("创建 SQLite 目录失败: {}", parent.display()))?;
        }
        let opts = SqliteConnectOptions::new().filename(p).create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .with_context(|| format!("创建 SQLite 数据库失败: {trimmed}"))?;
        sqlx::query("SELECT 1").execute(&pool).await?;
        pool.close().await;
        Ok(())
    }

    pub async fn connect(cfg: &ConnectionConfig) -> Result<Self> {
        let path = cfg
            .file_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("SQLite 连接需要指定数据库文件路径")?;
        let is_memory = path == ":memory:";
        let opts = if is_memory {
            SqliteConnectOptions::from_str("sqlite::memory:")?
        } else {
            let p = Path::new(path);
            if !p.exists() {
                anyhow::bail!(
                    "SQLite 数据库文件不存在: {path}（如需新建数据库，请在连接设置中点击「新建数据库」）"
                );
            }
            if !p.is_file() {
                anyhow::bail!("SQLite 路径不是有效文件: {path}");
            }
            SqliteConnectOptions::new()
                .filename(p)
                .create_if_missing(false)
                .busy_timeout(Duration::from_secs(5))
        };
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(opts.clone())
            .await
            .with_context(|| format!("打开 SQLite 数据库失败: {path}"))?;
        Ok(Self {
            pool,
            connect_opts: opts,
            is_memory,
            pinned_sessions: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    async fn get_or_create_pinned_session(
        &self,
        session_id: &str,
    ) -> Result<Arc<Mutex<SqliteConnection>>> {
        if let Some(existing) = self.pinned_sessions.read().await.get(session_id).cloned() {
            return Ok(existing);
        }
        let conn = SqliteConnection::connect_with(&self.connect_opts)
            .await
            .context("建立 SQLite 标签页会话连接失败")?;
        let created = Arc::new(Mutex::new(conn));
        let mut guard = self.pinned_sessions.write().await;
        if let Some(existing) = guard.get(session_id).cloned() {
            drop(guard);
            if let Ok(mutex) = Arc::try_unwrap(created) {
                let _ = mutex.into_inner().close().await;
            }
            return Ok(existing);
        }
        guard.insert(session_id.to_string(), created.clone());
        Ok(created)
    }
}

fn decode_sqlite_cell(row: &SqliteRow, idx: usize) -> Value {
    let raw = match row.try_get_raw(idx) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    let type_name = raw.type_info().name().to_uppercase();
    if type_name.contains("INT") {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("REAL") || type_name.contains("FLOAT") || type_name.contains("DOUBLE") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name.contains("BOOL") {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return json!(v);
        }
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return json!(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Value::String(format!("<BLOB {} bytes>", bytes.len()));
    }
    Value::Null
}

fn rows_to_query_result(
    rows: Vec<SqliteRow>,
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
            r.push(decode_sqlite_cell(row, idx));
        }
        out_rows.push(r);
    }
    let count = out_rows.len();
    QueryResult {
        columns,
        rows: out_rows,
        total_count,
        affected_rows: count as u64,
        execution_ms: elapsed_ms,
        message: format!("查询成功 · 返回 {count} 行"),
        statement_results: Vec::new(),
        has_more: false,
        truncated: false,
        page: None,
        page_size: None,
        paginated: false,
    }
}

impl SqliteDriver {
    async fn query_tables(&self) -> Result<Vec<TableObject>> {
        let raw_tables: Vec<(String, String)> = sqlx::query_as(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(raw_tables
            .into_iter()
            .map(|(name, kind)| TableObject {
                name,
                kind,
                row_estimate: None,
                comment: None,
            })
            .collect())
    }
}

#[async_trait]
impl SqlDatabaseDriver for SqliteDriver {
    async fn test_ping(&self) -> Result<String> {
        let ver: String = sqlx::query_scalar("SELECT sqlite_version()")
            .fetch_one(&self.pool)
            .await?;
        Ok(format!("SQLite {ver}"))
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let tables = self.query_tables().await?;
        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Sqlite,
            databases: vec![DatabaseNode {
                name: "main".to_string(),
                tables,
                tables_loaded: true,
            }],
        })
    }

    async fn list_database_tables(&self, _database: &str) -> Result<Vec<TableObject>> {
        self.query_tables().await
    }

    async fn get_table_schema(&self, _database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let stored_ddl: Option<String> = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
        )
        .bind(table_name)
        .fetch_optional(&self.pool)
        .await?
        .flatten();
        let has_autoinc_kw = stored_ddl
            .as_deref()
            .map(|s| s.to_ascii_uppercase().contains("AUTOINCREMENT"))
            .unwrap_or(false);

        let pragma_sql = format!("PRAGMA table_info({})", quote_ident(DbDriver::Sqlite, table_name));
        let col_rows = sqlx::query(&pragma_sql).fetch_all(&self.pool).await?;

        let mut columns = Vec::with_capacity(col_rows.len());
        for r in &col_rows {
            let name: String = r.try_get("name")?;
            let data_type: String = r.try_get("type")?;
            let notnull: i64 = r.try_get("notnull")?;
            let pk: i64 = r.try_get("pk")?;
            let dflt: Option<String> = r.try_get("dflt_value")?;
            let auto_increment = pk > 0 && has_autoinc_kw;
            columns.push(ColumnDef {
                name,
                data_type: if data_type.is_empty() { "TEXT".to_string() } else { data_type },
                length: None,
                nullable: notnull == 0 && pk == 0,
                is_primary_key: pk > 0,
                auto_increment,
                default_value: dflt,
                comment: None,
            });
        }

        let idx_list_sql = format!("PRAGMA index_list({})", quote_ident(DbDriver::Sqlite, table_name));
        let idx_rows = sqlx::query(&idx_list_sql).fetch_all(&self.pool).await?;
        let mut indexes = Vec::new();
        for ir in &idx_rows {
            let idx_name: String = ir.try_get("name")?;
            let unique: i64 = ir.try_get("unique")?;
            let info_sql = format!("PRAGMA index_info({})", quote_ident(DbDriver::Sqlite, &idx_name));
            let info_rows = sqlx::query(&info_sql).fetch_all(&self.pool).await?;
            let cols: Vec<String> = info_rows
                .iter()
                .filter_map(|x| x.try_get::<Option<String>, _>("name").ok().flatten())
                .collect();
            indexes.push(IndexDef {
                name: idx_name,
                columns: cols,
                is_unique: unique > 0,
                method: "BTREE".to_string(),
            });
        }

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        let fk_list_sql = format!("PRAGMA foreign_key_list({})", quote_ident(DbDriver::Sqlite, table_name));
        if let Ok(fk_rows) = sqlx::query(&fk_list_sql).fetch_all(&self.pool).await {
            for r in &fk_rows {
                let id: i64 = r.try_get("id").unwrap_or(0);
                let ref_tbl: String = r.try_get("table").unwrap_or_default();
                let from_col: String = r.try_get("from").unwrap_or_default();
                let to_col: String = r.try_get::<Option<String>, _>("to").ok().flatten().unwrap_or_default();
                let on_update: Option<String> = r.try_get("on_update").ok();
                let on_delete: Option<String> = r.try_get("on_delete").ok();
                let fk_name = format!("fk_{id}");
                if let Some(existing) = foreign_keys.iter_mut().find(|f| f.name == fk_name) {
                    existing.columns.push(from_col);
                    existing.ref_columns.push(to_col);
                } else {
                    foreign_keys.push(ForeignKeyDef {
                        name: fk_name,
                        columns: vec![from_col],
                        ref_table: ref_tbl,
                        ref_columns: vec![to_col],
                        on_delete: on_delete.filter(|s| !s.is_empty()),
                        on_update: on_update.filter(|s| !s.is_empty()),
                    });
                }
            }
        }

        let ddl = stored_ddl.unwrap_or_else(|| {
            generate_create_table_sql_ext(
                DbDriver::Sqlite,
                table_name,
                &columns,
                &indexes,
                &foreign_keys,
                None,
            )
        });

        Ok(TableSchema {
            database: "main".to_string(),
            table_name: table_name.to_string(),
            columns,
            indexes,
            ddl,
            table_comment: None,
            foreign_keys,
        })
    }

    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult> {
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

        let qtable = quote_ident(DbDriver::Sqlite, &req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let count_sql = format!("SELECT COUNT(*) FROM {qtable}{where_sql}");
        let total: i64 = sqlx::query_scalar(&count_sql).fetch_one(&self.pool).await?;

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req.sort_dir.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Sqlite, sc))
        } else {
            String::new()
        };

        let page = req.page.max(1);
        let page_size = req.page_size.clamp(1, 1000);
        let offset = (page - 1) * page_size;
        let query_sql = format!("SELECT * FROM {qtable}{where_sql}{order_sql} LIMIT {page_size} OFFSET {offset}");
        let rows = sqlx::query(&query_sql).fetch_all(&self.pool).await?;
        let elapsed = start.elapsed().as_millis() as u64;

        let mut res = rows_to_query_result(rows, &pk_set, elapsed, Some(total.max(0) as u64), Vec::new());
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
        DbDriver::Sqlite
    }

    async fn apply_mutations(
        &self,
        _database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        let qtable = quote_ident(DbDriver::Sqlite, table_name);
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Sqlite, &qtable, m)?;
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
        _database: Option<&str>,
        sql: &str,
        cancel: Option<Arc<AtomicBool>>,
        sink: &mut (dyn RowStreamSink + Send),
    ) -> Result<usize> {
        let mut conn = self.pool.acquire().await?;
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
                vals.push(decode_sqlite_cell(&row, idx));
            }
            sink.on_row(vals)?;
            count += 1;
        }
        Ok(count)
    }

    async fn estimate_table_rows(&self, _database: Option<&str>, table_name: &str) -> Option<u64> {
        let qtable = quote_ident(DbDriver::Sqlite, table_name);
        let sql = format!("SELECT COUNT(*) FROM {qtable}");
        sqlx::query_scalar::<_, i64>(&sql)
            .fetch_one(&self.pool)
            .await
            .ok()
            .map(|n| n.max(0) as u64)
    }

    async fn execute_sql(&self, _database: Option<&str>, sql: &str) -> Result<QueryResult> {
        let pool = self.pool.clone();
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_sqlite_sql_inner(pool, sql_owned, None).await })
            .await
            .map_err(|e| anyhow::anyhow!("SQL 执行任务异常中断: {e}"))?
    }

    async fn execute_sql_cancellable(
        &self,
        _database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let pool = self.pool.clone();
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_sqlite_sql_inner(pool, sql_owned, cancel).await })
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
        if self.is_memory {
            return self.execute_sql_cancellable(database, sql, cancel).await;
        }
        let start = Instant::now();
        let stmts = split_sql_statements(sql);
        if stmts.is_empty() {
            anyhow::bail!("SQL 语句为空");
        }
        let session_arc = self.get_or_create_pinned_session(session_id).await?;
        let mut conn = session_arc.lock().await;
        let (statement_results, total_affected) =
            run_sqlite_script(&mut conn, &stmts, cancel.as_ref()).await?;
        let elapsed = start.elapsed().as_millis() as u64;
        Ok(build_sqlite_query_result(
            statement_results,
            total_affected,
            elapsed,
        ))
    }

    async fn close_sql_session(&self, session_id: &str) {
        let removed = self.pinned_sessions.write().await.remove(session_id);
        if let Some(arc) = removed {
            if let Ok(mutex) = Arc::try_unwrap(arc) {
                let _ = mutex.into_inner().close().await;
            }
        }
    }

    async fn apply_ddl(&self, _database: Option<&str>, ddl_sql: &str) -> Result<u64> {
        let pool = self.pool.clone();
        let ddl_owned = ddl_sql.to_string();
        tokio::spawn(async move {
            let stmts = split_sql_statements(&ddl_owned);
            let mut conn = pool.acquire().await?;
            let mut affected = 0u64;
            for stmt in stmts {
                match sqlx::query(&stmt).execute(&mut *conn).await {
                    Ok(done) => affected += done.rows_affected(),
                    Err(e) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        return Err(e.into());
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
        _database: Option<&str>,
        object_kind: &str,
        object_name: &str,
    ) -> Result<String> {
        let obj_type = match object_kind {
            "view" => "view",
            "trigger" => "trigger",
            "table" => "table",
            other => anyhow::bail!("SQLite 暂不支持查看 {other} 定义"),
        };
        let def: Option<String> = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE type = ? AND name = ? AND sql IS NOT NULL LIMIT 1",
        )
        .bind(obj_type)
        .bind(object_name)
        .fetch_optional(&self.pool)
        .await?;
        def.map(|s| {
            let trimmed = s.trim();
            if trimmed.ends_with(';') {
                format!("{trimmed}\n")
            } else {
                format!("{trimmed};\n")
            }
        })
        .ok_or_else(|| anyhow::anyhow!("未找到 {obj_type} {object_name} 的定义"))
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
                let _ = mutex.into_inner().close().await;
            }
        }
        self.pool.close().await;
    }
}

async fn run_sqlite_script(
    conn: &mut SqliteConnection,
    stmts: &[String],
    cancel: Option<&QueryCancelContext>,
) -> Result<(Vec<StatementResult>, u64)> {
    let mut statement_results: Vec<StatementResult> = Vec::with_capacity(stmts.len());
    let mut total_affected = 0u64;

    for (i, stmt) in stmts.iter().enumerate() {
        if let Some(ctx) = cancel {
            if ctx.is_cancelled() {
                anyhow::bail!("查询已取消");
            }
        }
        let stmt_start = Instant::now();
        let max_rows = cancel.and_then(|c| c.max_rows);
        let mut stmt_rows: Vec<SqliteRow> = Vec::new();
        let mut stmt_affected = 0u64;
        let mut stmt_truncated = false;
        let expects_rows = statement_expects_result_set(DbDriver::Sqlite, stmt);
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
            let qr = rows_to_query_result(stmt_rows, &HashSet::new(), stmt_ms, None, fallback_cols);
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

async fn execute_sqlite_sql_inner(
    pool: SqlitePool,
    sql: String,
    cancel: Option<QueryCancelContext>,
) -> Result<QueryResult> {
    let start = Instant::now();
    let stmts = split_sql_statements(&sql);
    if stmts.is_empty() {
        anyhow::bail!("SQL 语句为空");
    }

    let mut conn = pool.acquire().await?;
    let (statement_results, total_affected) =
        match run_sqlite_script(&mut conn, &stmts, cancel.as_ref()).await {
            Ok(res) => res,
            Err(e) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                return Err(e);
            }
        };

    let elapsed = start.elapsed().as_millis() as u64;
    Ok(build_sqlite_query_result(
        statement_results,
        total_affected,
        elapsed,
    ))
}

fn build_sqlite_query_result(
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
