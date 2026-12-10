use crate::ddl::{generate_create_table_sql_ext, quote_ident};
use crate::drivers::{
    build_mutation_sql, effective_host_port, is_tls_handshake_error, split_sql_statements,
    sql_preview_snippet, statement_expects_result_set, QueryCancelContext, RowStreamSink,
    ServerCancelHandle, SqlDatabaseDriver,
};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, ForeignKeyDef, IndexDef, ObjectTree,
    PageQueryRequest, QueryColumnMeta, QueryResult, RowMutation, StatementResult, TableObject,
    TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use futures::TryStreamExt;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::postgres::{
    PgConnectOptions, PgConnection, PgPool, PgPoolOptions, PgRow, PgSslMode, PgValueFormat,
};
use sqlx::{Column, Connection, Either, Executor, Row, TypeInfo, ValueRef};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

struct PgPinnedSession {
    conn: PgConnection,
    database: String,
}

pub struct PostgresDriver {
    pool: PgPool,
    connect_opts: PgConnectOptions,
    database: String,
    pinned_sessions: Arc<RwLock<HashMap<String, Arc<Mutex<PgPinnedSession>>>>>,
}

impl PostgresDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let db_name = cfg
            .database
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("postgres")
            .to_string();

        let opts = PgConnectOptions::new()
            .host(&host)
            .port(port)
            .username(cfg.username.as_deref().unwrap_or("postgres"))
            .password(cfg.password.as_deref().unwrap_or(""))
            .database(&db_name);

        let pool_opts = || {
            PgPoolOptions::new()
                .max_connections(5)
                .acquire_timeout(std::time::Duration::from_secs(10))
        };

        let (pool, connect_opts) = if cfg.use_tls {
            let tls_opts = opts.ssl_mode(PgSslMode::Require);
            match pool_opts().connect_with(tls_opts.clone()).await {
                Ok(p) => (p, tls_opts),
                Err(err) if is_tls_handshake_error(&err) => {
                    return Err(anyhow::Error::new(err)).with_context(|| {
                        format!(
                            "连接 PostgreSQL {host}:{port}/{db_name} 失败（TLS 握手不兼容：目标服务可能仅支持旧版 TLS 1.0/1.1 或非标准 SSL，若在内网或 SSH 隧道中可关闭「启用 TLS」后重试）"
                        )
                    });
                }
                Err(err) => {
                    return Err(anyhow::Error::new(err))
                        .with_context(|| format!("连接 PostgreSQL {host}:{port}/{db_name} 失败"));
                }
            }
        } else {
            let preferred_opts = opts.clone().ssl_mode(PgSslMode::Prefer);
            match pool_opts().connect_with(preferred_opts.clone()).await {
                Ok(p) => (p, preferred_opts),
                Err(err) if is_tls_handshake_error(&err) => {
                    let plain_opts = opts.ssl_mode(PgSslMode::Disable);
                    let p = pool_opts()
                        .connect_with(plain_opts.clone())
                        .await
                        .with_context(|| format!("连接 PostgreSQL {host}:{port}/{db_name} 失败"))?;
                    (p, plain_opts)
                }
                Err(err) => {
                    return Err(anyhow::Error::new(err))
                        .with_context(|| format!("连接 PostgreSQL {host}:{port}/{db_name} 失败"));
                }
            }
        };

        Ok(Self {
            pool,
            connect_opts,
            database: db_name,
            pinned_sessions: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    async fn open_pg_pinned_conn(&self, database: &str) -> Result<PgConnection> {
        let opts = self.connect_opts.clone().database(database);
        PgConnection::connect_with(&opts)
            .await
            .with_context(|| format!("建立 PostgreSQL 标签页会话连接失败（数据库 {database}）"))
    }

    async fn get_or_create_pinned_session(
        &self,
        session_id: &str,
        database: &str,
    ) -> Result<Arc<Mutex<PgPinnedSession>>> {
        if let Some(existing) = self.pinned_sessions.read().await.get(session_id).cloned() {
            return Ok(existing);
        }
        let conn = self.open_pg_pinned_conn(database).await?;
        let created = Arc::new(Mutex::new(PgPinnedSession {
            conn,
            database: database.to_string(),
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

    fn split_schema_table<'a>(&self, table_name: &'a str) -> (&'a str, &'a str) {
        if let Some((schema, tbl)) = table_name.split_once('.') {
            (schema, tbl)
        } else {
            ("public", table_name)
        }
    }

    fn qualify_table(&self, table_name: &str) -> String {
        let (schema, tbl) = self.split_schema_table(table_name);
        format!(
            "{}.{}",
            quote_ident(DbDriver::Postgres, schema),
            quote_ident(DbDriver::Postgres, tbl)
        )
    }

    fn ensure_target_db(&self, database: Option<&str>) -> Result<()> {
        if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
            if db != self.database {
                anyhow::bail!(
                    "当前 PostgreSQL 连接绑定于数据库 \"{}\"，不支持直接切换到 \"{}\"；切库需新建对应数据库的连接",
                    self.database,
                    db
                );
            }
        }
        Ok(())
    }
}

pub fn decode_pg_binary_numeric(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 8 {
        return None;
    }
    let ndigits = u16::from_be_bytes([bytes[0], bytes[1]]) as usize;
    let weight = i16::from_be_bytes([bytes[2], bytes[3]]) as i32;
    let sign = u16::from_be_bytes([bytes[4], bytes[5]]);
    let dscale = u16::from_be_bytes([bytes[6], bytes[7]]) as usize;

    match sign {
        0xC000 => return Some("NaN".to_string()),
        0xD000 => return Some("Infinity".to_string()),
        0xF000 => return Some("-Infinity".to_string()),
        0x0000 | 0x4000 => {}
        _ => return None,
    }
    if bytes.len() != 8 + ndigits * 2 {
        return None;
    }
    let mut digits = Vec::with_capacity(ndigits);
    for i in 0..ndigits {
        let off = 8 + i * 2;
        digits.push(u16::from_be_bytes([bytes[off], bytes[off + 1]]));
    }

    let mut out = String::new();
    if sign == 0x4000 && ndigits > 0 {
        out.push('-');
    }

    if ndigits == 0 {
        out.push('0');
        if dscale > 0 {
            out.push('.');
            for _ in 0..dscale {
                out.push('0');
            }
        }
        return Some(out);
    }

    if weight < 0 {
        out.push('0');
    } else {
        let mut int_str = String::new();
        for exp in (0..=weight).rev() {
            let idx = weight - exp;
            let d = if idx >= 0 && (idx as usize) < ndigits {
                digits[idx as usize]
            } else {
                0
            };
            if int_str.is_empty() {
                int_str.push_str(&d.to_string());
            } else {
                int_str.push_str(&format!("{d:04}"));
            }
        }
        let trimmed = int_str.trim_start_matches('0');
        if trimmed.is_empty() {
            out.push('0');
        } else {
            out.push_str(trimmed);
        }
    }

    if dscale > 0 {
        out.push('.');
        let frac_groups = dscale.div_ceil(4);
        let mut frac = String::with_capacity(frac_groups * 4);
        for g in 1..=frac_groups {
            let exp = -(g as i32);
            let idx = weight - exp;
            let d = if idx >= 0 && (idx as usize) < ndigits {
                digits[idx as usize]
            } else {
                0
            };
            frac.push_str(&format!("{d:04}"));
        }
        frac.truncate(dscale);
        out.push_str(&frac);
    }

    Some(out)
}

fn opt_vec_to_json<T: serde::Serialize>(vals: Vec<Option<T>>) -> Value {
    Value::Array(
        vals.into_iter()
            .map(|v| match v {
                Some(x) => json!(x),
                None => Value::Null,
            })
            .collect(),
    )
}

fn decode_pg_cell(row: &PgRow, idx: usize) -> Value {
    let raw = match row.try_get_raw(idx) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    let type_name = raw.type_info().name().to_uppercase();
    if type_name == "BOOL" {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT2" {
        if let Ok(v) = row.try_get::<i16, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT4" {
        if let Ok(v) = row.try_get::<i32, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "INT8" {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "FLOAT4" {
        if let Ok(v) = row.try_get::<f32, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "FLOAT8" {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "NUMERIC" {
        if raw.format() == PgValueFormat::Text {
            if let Ok(s) = raw.as_str() {
                return Value::String(s.to_string());
            }
        } else if let Ok(b) = raw.as_bytes() {
            if let Some(s) = decode_pg_binary_numeric(b) {
                return Value::String(s);
            }
        }
        if let Ok(v) = row.try_get::<Decimal, _>(idx) {
            return Value::String(v.to_string());
        }
    }
    if type_name == "UUID" {
        if let Ok(v) = row.try_get::<Uuid, _>(idx) {
            return Value::String(v.to_string());
        }
    }
    if type_name == "JSON" || type_name == "JSONB" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return v;
        }
    }
    if type_name == "TIMESTAMPTZ" {
        if let Ok(v) = row.try_get::<DateTime<Utc>, _>(idx) {
            return Value::String(v.to_rfc3339());
        }
    }
    if type_name == "TIMESTAMP" {
        if let Ok(v) = row.try_get::<NaiveDateTime, _>(idx) {
            return Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string());
        }
    }
    if type_name == "DATE" {
        if let Ok(v) = row.try_get::<NaiveDate, _>(idx) {
            return Value::String(v.format("%Y-%m-%d").to_string());
        }
    }

    // PostgreSQL Array types
    if type_name == "INT2[]" || type_name == "_INT2" {
        if let Ok(v) = row.try_get::<Vec<Option<i16>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "INT4[]" || type_name == "_INT4" {
        if let Ok(v) = row.try_get::<Vec<Option<i32>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "INT8[]" || type_name == "_INT8" {
        if let Ok(v) = row.try_get::<Vec<Option<i64>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "FLOAT4[]" || type_name == "_FLOAT4" {
        if let Ok(v) = row.try_get::<Vec<Option<f32>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "FLOAT8[]" || type_name == "_FLOAT8" {
        if let Ok(v) = row.try_get::<Vec<Option<f64>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "BOOL[]" || type_name == "_BOOL" {
        if let Ok(v) = row.try_get::<Vec<Option<bool>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if matches!(
        type_name.as_str(),
        "TEXT[]" | "_TEXT" | "VARCHAR[]" | "_VARCHAR" | "BPCHAR[]" | "_BPCHAR" | "NAME[]" | "_NAME"
    ) {
        if let Ok(v) = row.try_get::<Vec<Option<String>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "UUID[]" || type_name == "_UUID" {
        if let Ok(v) = row.try_get::<Vec<Option<Uuid>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if matches!(type_name.as_str(), "JSON[]" | "_JSON" | "JSONB[]" | "_JSONB") {
        if let Ok(v) = row.try_get::<Vec<Option<Value>>, _>(idx) {
            return opt_vec_to_json(v);
        }
    }
    if type_name == "NUMERIC[]" || type_name == "_NUMERIC" {
        if let Ok(v) = row.try_get::<Vec<Option<Decimal>>, _>(idx) {
            let strs: Vec<Option<String>> = v.into_iter().map(|x| x.map(|d| d.to_string())).collect();
            return opt_vec_to_json(strs);
        }
    }

    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return Value::String(format!("<BYTEA {} bytes>", bytes.len()));
    }
    if raw.format() == PgValueFormat::Text {
        if let Ok(s) = raw.as_str() {
            return Value::String(s.to_string());
        }
    }
    Value::String(format!("<无法解码的类型: {type_name}>"))
}

fn pg_rows_to_result(
    rows: Vec<PgRow>,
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
            r.push(decode_pg_cell(row, idx));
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

impl PostgresDriver {
    async fn query_tables(&self) -> Result<Vec<TableObject>> {
        let rows: Vec<(String, String, String, Option<i64>, Option<String>)> = sqlx::query_as(
            "SELECT t.table_schema, t.table_name, \
             CASE WHEN t.table_type = 'VIEW' THEN 'view' ELSE 'table' END, \
             CASE WHEN t.table_type = 'VIEW' THEN NULL \
                  WHEN c.reltuples IS NOT NULL AND c.reltuples >= 0 THEN c.reltuples::bigint \
                  ELSE NULL END, \
             pg_catalog.obj_description(c.oid, 'pg_class') \
             FROM information_schema.tables t \
             LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = t.table_schema \
             LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name \
             WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY t.table_schema, t.table_type, t.table_name",
        )
        .fetch_all(&self.pool)
        .await?;

        let mut out: Vec<TableObject> = rows
            .into_iter()
            .map(|(schema, name, kind, est, comment)| {
                let display = if schema == "public" {
                    name
                } else {
                    format!("{schema}.{name}")
                };
                TableObject {
                    name: display,
                    kind,
                    row_estimate: est.map(|v| v.max(0)),
                    comment: comment
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty()),
                }
            })
            .collect();

        // Stored Procedures (PostgreSQL 11+ prokind = 'p')
        if let Ok(proc_rows) = sqlx::query_as::<_, (String, String, Option<String>)>(
            "SELECT n.nspname, p.proname, pg_catalog.obj_description(p.oid, 'pg_proc') \
             FROM pg_catalog.pg_proc p \
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
             WHERE p.prokind = 'p' \
               AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY n.nspname, p.proname",
        )
        .fetch_all(&self.pool)
        .await
        {
            for (schema, name, comment) in proc_rows {
                let display = if schema == "public" {
                    name
                } else {
                    format!("{schema}.{name}")
                };
                out.push(TableObject {
                    name: display,
                    kind: "procedure".to_string(),
                    row_estimate: None,
                    comment: comment.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                });
            }
        }

        // Functions (prokind = 'f')
        if let Ok(fn_rows) = sqlx::query_as::<_, (String, String, Option<String>)>(
            "SELECT n.nspname, p.proname, pg_catalog.obj_description(p.oid, 'pg_proc') \
             FROM pg_catalog.pg_proc p \
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
             WHERE p.prokind = 'f' \
               AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY n.nspname, p.proname",
        )
        .fetch_all(&self.pool)
        .await
        {
            for (schema, name, comment) in fn_rows {
                let display = if schema == "public" {
                    name
                } else {
                    format!("{schema}.{name}")
                };
                out.push(TableObject {
                    name: display,
                    kind: "function".to_string(),
                    row_estimate: None,
                    comment: comment.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                });
            }
        }

        // Triggers
        if let Ok(trg_rows) = sqlx::query_as::<_, (String, String, String)>(
            "SELECT n.nspname, t.tgname, c.relname \
             FROM pg_catalog.pg_trigger t \
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             WHERE NOT t.tgisinternal \
               AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY n.nspname, t.tgname",
        )
        .fetch_all(&self.pool)
        .await
        {
            for (schema, name, relname) in trg_rows {
                let tbl_display = if schema == "public" {
                    relname
                } else {
                    format!("{schema}.{relname}")
                };
                out.push(TableObject {
                    name,
                    kind: "trigger".to_string(),
                    row_estimate: None,
                    comment: Some(format!("ON {tbl_display}")),
                });
            }
        }

        Ok(out)
    }
}

#[async_trait]
impl SqlDatabaseDriver for PostgresDriver {
    async fn test_ping(&self) -> Result<String> {
        let ver: String = sqlx::query_scalar("SELECT version()")
            .fetch_one(&self.pool)
            .await?;
        let short = ver.split(',').next().unwrap_or(&ver).to_string();
        Ok(short)
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let tables = self.query_tables().await?;
        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Postgres,
            databases: vec![DatabaseNode {
                name: self.database.clone(),
                tables,
                tables_loaded: true,
            }],
        })
    }

    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>> {
        self.ensure_target_db(Some(database))?;
        self.query_tables().await
    }

    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        self.ensure_target_db(database)?;
        let (schema, tbl) = self.split_schema_table(table_name);
        let pk_rows: Vec<String> = sqlx::query_scalar(
            "SELECT kcu.column_name \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;
        let pk_set: HashSet<String> = pk_rows.into_iter().collect();

        let table_comment: Option<String> = sqlx::query_scalar(
            "SELECT pg_catalog.obj_description(c.oid, 'pg_class') \
             FROM pg_catalog.pg_class c \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2 \
             LIMIT 1",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_optional(&self.pool)
        .await
        .ok()
        .flatten()
        .flatten()
        .map(|s: String| s.trim().to_string())
        .filter(|s| !s.is_empty());

        let col_rows: Vec<(String, String, Option<i32>, String, Option<String>, Option<String>, String)> = sqlx::query_as(
            "SELECT c.column_name, c.udt_name, c.character_maximum_length, c.is_nullable, c.column_default, \
             pg_catalog.col_description(cls.oid, att.attnum), c.is_identity \
             FROM information_schema.columns c \
             LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = c.table_schema \
             LEFT JOIN pg_catalog.pg_class cls ON cls.relnamespace = n.oid AND cls.relname = c.table_name \
             LEFT JOIN pg_catalog.pg_attribute att ON att.attrelid = cls.oid AND att.attname = c.column_name AND NOT att.attisdropped \
             WHERE c.table_schema = $1 AND c.table_name = $2 \
             ORDER BY c.ordinal_position",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .map(|(name, udt_name, max_len, is_nullable, def, comment, is_identity)| {
                let is_pk = pk_set.contains(&name);
                let auto_increment = is_identity.eq_ignore_ascii_case("YES")
                    || def
                        .as_deref()
                        .map(|d| d.to_ascii_lowercase().contains("nextval("))
                        .unwrap_or(false);
                ColumnDef {
                    name,
                    data_type: udt_name.to_uppercase(),
                    length: max_len.map(|n| n.to_string()),
                    nullable: is_nullable.eq_ignore_ascii_case("YES"),
                    is_primary_key: is_pk,
                    auto_increment,
                    default_value: def,
                    comment: comment.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                }
            })
            .collect();

        let idx_rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await?;

        let indexes: Vec<IndexDef> = idx_rows
            .into_iter()
            .map(|(name, def)| {
                let is_unique = def.to_uppercase().contains("UNIQUE INDEX");
                let cols = def
                    .rsplit_once('(')
                    .and_then(|(_, r)| r.strip_suffix(')'))
                    .map(|c| c.split(',').map(|s| s.trim().trim_matches('"').to_string()).collect())
                    .unwrap_or_default();
                IndexDef {
                    name,
                    columns: cols,
                    is_unique,
                    method: "BTREE".to_string(),
                }
            })
            .collect();

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        if let Ok(fk_rows) = sqlx::query_as::<_, (String, String, String, String, String, String)>(
            "SELECT con.conname, \
                    pa.attname, \
                    CASE WHEN rn.nspname = 'public' THEN rc.relname ELSE rn.nspname || '.' || rc.relname END, \
                    fa.attname, \
                    CASE con.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END, \
                    CASE con.confupdtype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END \
             FROM pg_catalog.pg_constraint con \
             JOIN pg_catalog.pg_class cl ON cl.oid = con.conrelid \
             JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace \
             JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid \
             JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace \
             CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS cols(attnum, fattnum, ord) \
             JOIN pg_catalog.pg_attribute pa ON pa.attrelid = con.conrelid AND pa.attnum = cols.attnum \
             JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = cols.fattnum \
             WHERE con.contype = 'f' AND ns.nspname = $1 AND cl.relname = $2 \
             ORDER BY con.conname, cols.ord",
        )
        .bind(schema)
        .bind(tbl)
        .fetch_all(&self.pool)
        .await
        {
            for (fk_name, col_name, ref_tbl, ref_col, on_del, on_upd) in fk_rows {
                if let Some(existing) = foreign_keys.iter_mut().find(|f| f.name == fk_name) {
                    existing.columns.push(col_name);
                    existing.ref_columns.push(ref_col);
                } else {
                    foreign_keys.push(ForeignKeyDef {
                        name: fk_name,
                        columns: vec![col_name],
                        ref_table: ref_tbl,
                        ref_columns: vec![ref_col],
                        on_delete: Some(on_del),
                        on_update: Some(on_upd),
                    });
                }
            }
        }

        let ddl = generate_create_table_sql_ext(
            DbDriver::Postgres,
            table_name,
            &columns,
            &indexes,
            &foreign_keys,
            table_comment.as_deref(),
        );
        Ok(TableSchema {
            database: self.database.clone(),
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
        self.ensure_target_db(req.database.as_deref())?;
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
            if let Ok(pid) = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&mut *conn)
                .await
            {
                let mut guard = ctx.server_handle.lock().await;
                *guard = Some(ServerCancelHandle::Postgres {
                    pool: self.pool.clone(),
                    backend_pid: pid,
                });
            }
        }

        let qtable = self.qualify_table(&req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let (schema_name, tbl_only) = self.split_schema_table(&req.table_name);
        let mut fast_total: Option<i64> = None;
        if where_sql.is_empty() {
            let est: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(
                "SELECT CAST(c.reltuples AS BIGINT) \
                 FROM pg_class c \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2",
            )
            .bind(schema_name)
            .bind(tbl_only)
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
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Postgres, sc))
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

        let mut res = pg_rows_to_result(rows, &pk_set, elapsed, Some(total.max(0) as u64), Vec::new());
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
        DbDriver::Postgres
    }

    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        self.ensure_target_db(database)?;
        let qtable = self.qualify_table(table_name);
        let mut tx = self.pool.begin().await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Postgres, &qtable, m)?;
            let done = sqlx::query(&sql).execute(&mut *tx).await?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn execute_batch_in_tx(
        &self,
        database: Option<&str>,
        statements: &[String],
    ) -> Result<u64> {
        if statements.is_empty() {
            return Ok(0);
        }
        self.ensure_target_db(database)?;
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
        self.ensure_target_db(database)?;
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
                vals.push(decode_pg_cell(&row, idx));
            }
            sink.on_row(vals)?;
            count += 1;
        }
        Ok(count)
    }

    async fn estimate_table_rows(&self, database: Option<&str>, table_name: &str) -> Option<u64> {
        self.ensure_target_db(database).ok()?;
        let (schema_name, tbl_only) = self.split_schema_table(table_name);
        let est: Option<i64> = sqlx::query_scalar::<_, Option<i64>>(
            "SELECT CAST(c.reltuples AS BIGINT) \
             FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2",
        )
        .bind(schema_name)
        .bind(tbl_only)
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
        let qtable = self.qualify_table(table_name);
        let sql = format!("SELECT COUNT(*) FROM {qtable}");
        sqlx::query_scalar::<_, i64>(&sql)
            .fetch_one(&self.pool)
            .await
            .ok()
            .map(|n| n.max(0) as u64)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult> {
        self.ensure_target_db(database)?;
        let pool = self.pool.clone();
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_pg_sql_inner(pool, sql_owned, None).await })
            .await
            .map_err(|e| anyhow::anyhow!("SQL 执行任务异常中断: {e}"))?
    }

    async fn execute_sql_cancellable(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        self.ensure_target_db(database)?;
        let pool = self.pool.clone();
        let sql_owned = sql.to_string();
        tokio::spawn(async move { execute_pg_sql_inner(pool, sql_owned, cancel).await })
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

        let target_db = database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.database)
            .to_string();

        let session_arc = self
            .get_or_create_pinned_session(session_id, &target_db)
            .await?;
        let mut guard = session_arc.lock().await;

        if guard.database != target_db {
            let next_conn = self.open_pg_pinned_conn(&target_db).await?;
            let old_conn = std::mem::replace(&mut guard.conn, next_conn);
            guard.database = target_db.clone();
            let _ = old_conn.close().await;
        }

        let backend_pid = match sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
            .fetch_one(&mut guard.conn)
            .await
        {
            Ok(pid) => Some(pid),
            Err(_) => {
                let db_to_open = guard.database.clone();
                guard.conn = self.open_pg_pinned_conn(&db_to_open).await?;
                sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                    .fetch_one(&mut guard.conn)
                    .await
                    .ok()
            }
        };

        if let (Some(ctx), Some(pid)) = (&cancel, backend_pid) {
            let mut srv = ctx.server_handle.lock().await;
            *srv = Some(ServerCancelHandle::Postgres {
                pool: self.pool.clone(),
                backend_pid: pid,
            });
        }

        let (statement_results, total_affected) =
            run_pg_script(&mut guard.conn, &stmts, cancel.as_ref()).await?;

        let elapsed = start.elapsed().as_millis() as u64;
        Ok(build_pg_query_result(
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
        let stmts = split_sql_statements(ddl_sql);
        let non_tx = stmts.iter().any(|stmt| {
            let mut words = stmt.split_whitespace();
            matches!(
                (words.next(), words.next()),
                (Some(a), Some(b))
                    if (a.eq_ignore_ascii_case("CREATE") || a.eq_ignore_ascii_case("DROP"))
                        && b.eq_ignore_ascii_case("DATABASE")
            )
        });
        if !non_tx {
            self.ensure_target_db(database)?;
        }

        let mut affected = 0u64;
        if non_tx {
            for stmt in stmts {
                let done = sqlx::query(&stmt).execute(&self.pool).await?;
                affected += done.rows_affected();
            }
            return Ok(affected);
        }

        let mut tx = self.pool.begin().await?;
        for stmt in stmts {
            let done = sqlx::query(&stmt).execute(&mut *tx).await?;
            affected += done.rows_affected();
        }
        tx.commit().await?;
        Ok(affected)
    }

    async fn get_object_definition(
        &self,
        database: Option<&str>,
        object_kind: &str,
        object_name: &str,
    ) -> Result<String> {
        self.ensure_target_db(database)?;
        let (schema, name) = self.split_schema_table(object_name);
        match object_kind {
            "procedure" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_catalog.pg_get_functiondef(p.oid) \
                     FROM pg_catalog.pg_proc p \
                     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
                     WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = 'p' \
                     LIMIT 1",
                )
                .bind(schema)
                .bind(name)
                .fetch_optional(&self.pool)
                .await?;
                def.map(|s| {
                    let t = s.trim();
                    if t.ends_with(';') { format!("{t}\n") } else { format!("{t};\n") }
                })
                .ok_or_else(|| anyhow::anyhow!("未找到存储过程 {object_name} 的定义"))
            }
            "function" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_catalog.pg_get_functiondef(p.oid) \
                     FROM pg_catalog.pg_proc p \
                     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
                     WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = 'f' \
                     LIMIT 1",
                )
                .bind(schema)
                .bind(name)
                .fetch_optional(&self.pool)
                .await?;
                def.map(|s| {
                    let t = s.trim();
                    if t.ends_with(';') { format!("{t}\n") } else { format!("{t};\n") }
                })
                .ok_or_else(|| anyhow::anyhow!("未找到函数 {object_name} 的定义"))
            }
            "trigger" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_catalog.pg_get_triggerdef(t.oid, true) \
                     FROM pg_catalog.pg_trigger t \
                     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                     WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2 \
                     LIMIT 1",
                )
                .bind(schema)
                .bind(name)
                .fetch_optional(&self.pool)
                .await?;
                def.map(|s| {
                    let t = s.trim();
                    if t.ends_with(';') { format!("{t}\n") } else { format!("{t};\n") }
                })
                .ok_or_else(|| anyhow::anyhow!("未找到触发器 {object_name} 的定义"))
            }
            "view" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_catalog.pg_get_viewdef(c.oid, true) \
                     FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('v', 'm') \
                     LIMIT 1",
                )
                .bind(schema)
                .bind(name)
                .fetch_optional(&self.pool)
                .await?;
                let qname = self.qualify_table(object_name);
                def.map(|s| format!("CREATE OR REPLACE VIEW {qname} AS\n{};\n", s.trim().trim_end_matches(';')))
                    .ok_or_else(|| anyhow::anyhow!("未找到视图 {object_name} 的定义"))
            }
            other => anyhow::bail!("PostgreSQL 暂不支持查看 {other} 定义"),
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

async fn run_pg_script(
    conn: &mut PgConnection,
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
        let mut stmt_rows: Vec<PgRow> = Vec::new();
        let mut stmt_affected = 0u64;
        let mut stmt_truncated = false;
        let expects_rows = statement_expects_result_set(DbDriver::Postgres, stmt);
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
            let qr = pg_rows_to_result(stmt_rows, &HashSet::new(), stmt_ms, None, fallback_cols);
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

async fn execute_pg_sql_inner(
    pool: PgPool,
    sql: String,
    cancel: Option<QueryCancelContext>,
) -> Result<QueryResult> {
    let start = Instant::now();
    let stmts = split_sql_statements(&sql);
    if stmts.is_empty() {
        anyhow::bail!("SQL 语句为空");
    }

    let mut conn = pool.acquire().await?;
    if let Some(ctx) = &cancel {
        if let Ok(pid) = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
            .fetch_one(&mut *conn)
            .await
        {
            let mut guard = ctx.server_handle.lock().await;
            *guard = Some(ServerCancelHandle::Postgres {
                pool: pool.clone(),
                backend_pid: pid,
            });
        }
    }

    let (statement_results, total_affected) =
        match run_pg_script(&mut conn, &stmts, cancel.as_ref()).await {
            Ok(res) => res,
            Err(e) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                return Err(e);
            }
        };

    let elapsed = start.elapsed().as_millis() as u64;
    Ok(build_pg_query_result(
        statement_results,
        total_affected,
        elapsed,
    ))
}

fn build_pg_query_result(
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
