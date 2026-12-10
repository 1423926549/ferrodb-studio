use crate::ddl::{generate_create_table_sql_ext, quote_ident, quote_table_name};
use crate::drivers::{
    build_mutation_sql, effective_host_port, split_sql_statements, sql_preview_snippet,
    statement_expects_result_set, QueryCancelContext, RowStreamSink, SqlDatabaseDriver,
};
use crate::models::{
    ColumnDef, ConnectionConfig, DatabaseNode, DbDriver, ForeignKeyDef, IndexDef, ObjectTree,
    PageQueryRequest, QueryColumnMeta, QueryResult, RowMutation, StatementResult, TableObject,
    TableSchema,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use oracle_rs::{
    ColumnInfo, Config as OracleConfig, Connection as OracleConnection, LobValue, OracleType,
    QueryResult as OracleQueryResult, Value as OracleValue, VectorData,
};
use serde_json::{json, Number, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock};

const MAX_INLINE_CLOB_BYTES: usize = 256 * 1024;

pub struct OracleDriver {
    conn: Mutex<OracleConnection>,
    default_schema: String,
    cfg: ConnectionConfig,
    tunnel_port: Option<u16>,
    pinned_sessions: Arc<RwLock<HashMap<String, Arc<Mutex<OracleConnection>>>>>,
}

impl OracleDriver {
    async fn open_connection(
        cfg: &ConnectionConfig,
        tunnel_port: Option<u16>,
    ) -> Result<OracleConnection> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let target = cfg
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("ORCLPDB1");
        let user = cfg.username.as_deref().unwrap_or("");
        let pass = cfg.password.as_deref().unwrap_or("");

        let mut config = if let Some(sid) = target
            .strip_prefix("sid:")
            .or_else(|| target.strip_prefix("SID:"))
        {
            OracleConfig::with_sid(&host, port, sid.trim(), user, pass)
        } else {
            OracleConfig::new(&host, port, target, user, pass)
        };
        config = config.connect_timeout(Duration::from_secs(15));
        if cfg.use_tls {
            config = config
                .with_tls()
                .map_err(|e| anyhow::anyhow!("配置 Oracle TLS 失败: {e}"))?;
        }

        OracleConnection::connect_with_config(config)
            .await
            .with_context(|| format!("连接 Oracle {host}:{port}/{target} 失败"))
    }

    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let conn = Self::open_connection(cfg, tunnel_port).await?;
        let user = cfg.username.as_deref().unwrap_or("");

        let user_res = conn
            .query("SELECT USER FROM DUAL", &[])
            .await
            .with_context(|| "查询当前 Oracle 用户 Schema 失败")?;
        let default_schema = user_res
            .rows
            .first()
            .and_then(|r| r.get_string(0))
            .map(|s| s.to_string())
            .unwrap_or_else(|| user.to_uppercase());

        Ok(Self {
            conn: Mutex::new(conn),
            default_schema,
            cfg: cfg.clone(),
            tunnel_port,
            pinned_sessions: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    async fn get_or_create_pinned_session(
        &self,
        session_id: &str,
    ) -> Result<Arc<Mutex<OracleConnection>>> {
        if let Some(existing) = self.pinned_sessions.read().await.get(session_id).cloned() {
            return Ok(existing);
        }
        let conn = Self::open_connection(&self.cfg, self.tunnel_port)
            .await
            .context("建立 Oracle 标签页会话连接失败")?;
        let created = Arc::new(Mutex::new(conn));
        let mut guard = self.pinned_sessions.write().await;
        if let Some(existing) = guard.get(session_id).cloned() {
            drop(guard);
            if let Ok(mutex) = Arc::try_unwrap(created) {
                mutex.into_inner().mark_closed();
            }
            return Ok(existing);
        }
        guard.insert(session_id.to_string(), created.clone());
        Ok(created)
    }

    async fn execute_sql_on_conn(
        conn: &OracleConnection,
        sql: &str,
        cancel: Option<QueryCancelContext>,
        auto_commit_and_rollback: bool,
    ) -> Result<QueryResult> {
        let start = Instant::now();
        let stmts = split_sql_statements(sql);
        if stmts.is_empty() {
            return Ok(QueryResult {
                columns: Vec::new(),
                rows: Vec::new(),
                total_count: None,
                affected_rows: 0,
                execution_ms: 0,
                message: "未检测到可执行 SQL 语句".to_string(),
                statement_results: Vec::new(),
                has_more: false,
                truncated: false,
                page: None,
                page_size: None,
                paginated: false,
            });
        }

        let max_rows = cancel.as_ref().and_then(|c| c.max_rows);
        let empty_pks = HashSet::new();
        let mut results = Vec::with_capacity(stmts.len());
        let mut total_affected = 0u64;
        let mut need_commit = false;

        for (idx, raw_stmt) in stmts.iter().enumerate() {
            if cancel.as_ref().map(|c| c.is_cancelled()).unwrap_or(false) {
                if auto_commit_and_rollback && need_commit {
                    let _ = conn.rollback().await;
                }
                anyhow::bail!("查询已取消");
            }

            let stmt_start = Instant::now();
            let clean = strip_oracle_trailing_semicolon(raw_stmt);
            if clean.is_empty() {
                continue;
            }
            let expects_rows = statement_expects_result_set(DbDriver::Oracle, clean);

            if expects_rows {
                let res = conn.query(clean, &[]).await.map_err(|e| anyhow::anyhow!("{e}"))?;
                let cols_info = res.columns.clone();
                let columns = columns_to_meta(&cols_info, &empty_pks);
                let mut rows = decode_oracle_rows(conn, &res).await;
                let mut cursor_id = res.cursor_id;
                let mut has_more = res.has_more_rows;
                let mut truncated = false;

                if let Some(cap) = max_rows {
                    if rows.len() > cap {
                        rows.truncate(cap);
                        truncated = true;
                    }
                    while !truncated && has_more && cursor_id != 0 && rows.len() < cap {
                        let more = conn.fetch_more(cursor_id, &cols_info, 500).await?;
                        rows.extend(decode_oracle_rows(conn, &more).await);
                        cursor_id = more.cursor_id;
                        has_more = more.has_more_rows;
                        if rows.len() > cap {
                            rows.truncate(cap);
                            truncated = true;
                            break;
                        }
                    }
                    if rows.len() == cap && has_more {
                        truncated = true;
                    }
                } else {
                    while has_more && cursor_id != 0 {
                        let more = conn.fetch_more(cursor_id, &cols_info, 500).await?;
                        rows.extend(decode_oracle_rows(conn, &more).await);
                        cursor_id = more.cursor_id;
                        has_more = more.has_more_rows;
                    }
                }

                let ms = stmt_start.elapsed().as_millis() as u64;
                let row_cnt = rows.len();
                results.push(StatementResult {
                    index: idx,
                    sql_preview: sql_preview_snippet(raw_stmt),
                    columns,
                    rows,
                    affected_rows: 0,
                    execution_ms: ms,
                    message: format!(
                        "返回 {row_cnt} 行{}（{ms}ms）",
                        if truncated {
                            format!("（已截断，仅显示前 {row_cnt} 行）")
                        } else {
                            String::new()
                        }
                    ),
                    has_more: truncated,
                    truncated,
                });
            } else {
                match conn.execute(clean, &[]).await {
                    Ok(res) => {
                        total_affected += res.rows_affected;
                        need_commit = true;
                        let ms = stmt_start.elapsed().as_millis() as u64;
                        results.push(StatementResult {
                            index: idx,
                            sql_preview: sql_preview_snippet(raw_stmt),
                            columns: Vec::new(),
                            rows: Vec::new(),
                            affected_rows: res.rows_affected,
                            execution_ms: ms,
                            message: format!("受影响 {} 行（{ms}ms）", res.rows_affected),
                            has_more: false,
                            truncated: false,
                        });
                    }
                    Err(err) => {
                        if auto_commit_and_rollback && need_commit {
                            let _ = conn.rollback().await;
                        }
                        return Err(anyhow::anyhow!("{err}"));
                    }
                }
            }
        }

        if auto_commit_and_rollback && need_commit {
            conn.commit().await?;
        }

        let ms = start.elapsed().as_millis() as u64;
        let primary = results
            .iter()
            .rev()
            .find(|s| !s.columns.is_empty())
            .or_else(|| results.last())
            .cloned();
        let (columns, rows, has_more, truncated) = if let Some(p) = primary {
            (p.columns, p.rows, p.has_more, p.truncated)
        } else {
            (Vec::new(), Vec::new(), false, false)
        };

        Ok(QueryResult {
            columns,
            rows,
            total_count: None,
            affected_rows: total_affected,
            execution_ms: ms,
            message: format!(
                "Oracle 执行完成 · 共 {} 条语句（耗时 {ms}ms）",
                results.len()
            ),
            statement_results: results,
            has_more,
            truncated,
            page: None,
            page_size: None,
            paginated: false,
        })
    }

    fn resolve_schema<'a>(&'a self, database: Option<&'a str>) -> &'a str {
        database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.default_schema)
    }

    fn split_schema_table<'a>(&'a self, database: Option<&'a str>, table_name: &'a str) -> (&'a str, &'a str) {
        if let Some((schema, tbl)) = table_name.split_once('.') {
            (schema.trim(), tbl.trim())
        } else {
            (self.resolve_schema(database), table_name.trim())
        }
    }

    fn is_system_schema(owner: &str) -> bool {
        matches!(
            owner.to_uppercase().as_str(),
            "SYS"
                | "SYSTEM"
                | "OUTLN"
                | "DBSNMP"
                | "APPQOSSYS"
                | "WMSYS"
                | "CTXSYS"
                | "XDB"
                | "ANONYMOUS"
                | "MDSYS"
                | "ORDSYS"
                | "ORDDATA"
                | "OLAPSYS"
                | "GSMADMIN_INTERNAL"
                | "OJVMSYS"
                | "DVSYS"
                | "LBACSYS"
                | "AUDSYS"
                | "REMOTE_SCHEDULER_AGENT"
                | "DBSFWUSER"
                | "GGSYS"
                | "SYSBACKUP"
                | "SYSDG"
                | "SYSKM"
                | "SYSRAC"
                | "SYS$UMF"
                | "APEX_PUBLIC_USER"
                | "FLOWS_FILES"
        )
    }
}

/// Oracle SQL wire protocol does NOT accept trailing `;` on regular SQL statements,
/// whereas PL/SQL anonymous blocks / CREATE PROCEDURE|FUNCTION|TRIGGER|PACKAGE require `;`.
fn strip_oracle_trailing_semicolon(stmt: &str) -> &str {
    let trimmed = stmt.trim();
    let upper = trimmed.to_ascii_uppercase();
    let is_plsql = upper.starts_with("BEGIN")
        || upper.starts_with("DECLARE")
        || upper.starts_with("CALL")
        || ((upper.starts_with("CREATE PROCEDURE")
            || upper.starts_with("CREATE OR REPLACE PROCEDURE")
            || upper.starts_with("CREATE FUNCTION")
            || upper.starts_with("CREATE OR REPLACE FUNCTION")
            || upper.starts_with("CREATE TRIGGER")
            || upper.starts_with("CREATE OR REPLACE TRIGGER")
            || upper.starts_with("CREATE PACKAGE")
            || upper.starts_with("CREATE OR REPLACE PACKAGE")
            || upper.starts_with("CREATE TYPE")
            || upper.starts_with("CREATE OR REPLACE TYPE"))
            && upper.contains("END"));
    if is_plsql {
        trimmed
    } else {
        trimmed.trim_end_matches(';').trim()
    }
}

fn format_oracle_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let preview_len = bytes.len().min(64);
    let hex: String = bytes[..preview_len].iter().map(|b| format!("{b:02X}")).collect();
    if bytes.len() > preview_len {
        format!("0x{hex}... ({} bytes)", bytes.len())
    } else {
        format!("0x{hex}")
    }
}

async fn decode_oracle_cell(
    conn: &OracleConnection,
    val: &OracleValue,
    col_type: Option<OracleType>,
) -> Value {
    match val {
        OracleValue::Null => Value::Null,
        OracleValue::String(s) => Value::String(s.clone()),
        OracleValue::Integer(i) => json!(i),
        OracleValue::Float(f) => Number::from_f64(*f)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(f.to_string())),
        OracleValue::Boolean(b) => Value::Bool(*b),
        OracleValue::Number(num) => {
            if num.is_integer {
                if let Ok(i) = num.value.parse::<i64>() {
                    return json!(i);
                }
            } else if num.value.len() <= 15 {
                if let Ok(f) = num.value.parse::<f64>() {
                    if let Some(n) = Number::from_f64(f) {
                        return Value::Number(n);
                    }
                }
            }
            Value::String(num.value.clone())
        }
        OracleValue::Date(d) => {
            if d.hour == 0 && d.minute == 0 && d.second == 0 {
                Value::String(format!("{:04}-{:02}-{:02}", d.year, d.month, d.day))
            } else {
                Value::String(format!(
                    "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                    d.year, d.month, d.day, d.hour, d.minute, d.second
                ))
            }
        }
        OracleValue::Timestamp(ts) => {
            let mut s = format!(
                "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                ts.year, ts.month, ts.day, ts.hour, ts.minute, ts.second
            );
            if ts.microsecond > 0 {
                let frac = format!("{:06}", ts.microsecond).trim_end_matches('0').to_string();
                s.push('.');
                s.push_str(&frac);
            }
            if ts.tz_hour_offset != 0 || ts.tz_minute_offset != 0 {
                let sign = if ts.tz_hour_offset >= 0 && ts.tz_minute_offset >= 0 {
                    '+'
                } else {
                    '-'
                };
                s.push_str(&format!(
                    " {sign}{:02}:{:02}",
                    ts.tz_hour_offset.abs(),
                    ts.tz_minute_offset.abs()
                ));
            }
            Value::String(s)
        }
        OracleValue::RowId(rid) => rid.to_string().map(Value::String).unwrap_or(Value::Null),
        OracleValue::Bytes(bytes) => Value::String(format_oracle_bytes(bytes)),
        OracleValue::Json(j) => j.clone(),
        OracleValue::Vector(vec) => match vec.data() {
            VectorData::Float32(v) => json!(v),
            VectorData::Float64(v) => json!(v),
            VectorData::Int8(v) => json!(v),
            VectorData::Binary(v) => json!(v),
        },
        OracleValue::Lob(lob) => match lob {
            LobValue::Empty => Value::String(String::new()),
            LobValue::Null => Value::Null,
            LobValue::Inline(bytes) => {
                if matches!(col_type, Some(OracleType::Blob) | Some(OracleType::Bfile)) {
                    Value::String(format_oracle_bytes(bytes))
                } else if let Ok(txt) = std::str::from_utf8(bytes) {
                    Value::String(txt.to_string())
                } else {
                    Value::String(format_oracle_bytes(bytes))
                }
            }
            LobValue::Locator(loc) => {
                if matches!(col_type, Some(OracleType::Clob)) && loc.size() <= MAX_INLINE_CLOB_BYTES as u64 {
                    match conn.read_clob(loc).await {
                        Ok(txt) => Value::String(txt),
                        Err(_) => Value::String(format!("[CLOB {} chars]", loc.size())),
                    }
                } else {
                    Value::String(format!(
                        "[{} {} bytes]",
                        if matches!(col_type, Some(OracleType::Clob)) {
                            "CLOB"
                        } else {
                            "BLOB"
                        },
                        loc.size()
                    ))
                }
            }
        },
        OracleValue::Cursor(_) => Value::String("<REF CURSOR>".to_string()),
        OracleValue::Collection(_) => Value::String("<OBJECT>".to_string()),
    }
}

fn oracle_col_type_label(c: &ColumnInfo) -> String {
    match c.oracle_type {
        OracleType::Number => {
            if c.precision > 0 && c.scale > 0 {
                format!("NUMBER({},{})", c.precision, c.scale)
            } else if c.precision > 0 {
                format!("NUMBER({})", c.precision)
            } else {
                "NUMBER".to_string()
            }
        }
        OracleType::Varchar => format!("VARCHAR2({})", c.data_size),
        OracleType::Char => format!("CHAR({})", c.data_size),
        OracleType::Date => "DATE".to_string(),
        OracleType::Timestamp => "TIMESTAMP".to_string(),
        OracleType::TimestampTz => "TIMESTAMP WITH TIME ZONE".to_string(),
        OracleType::TimestampLtz => "TIMESTAMP WITH LOCAL TIME ZONE".to_string(),
        OracleType::Clob => "CLOB".to_string(),
        OracleType::Blob => "BLOB".to_string(),
        OracleType::Raw => format!("RAW({})", c.data_size),
        OracleType::BinaryFloat => "BINARY_FLOAT".to_string(),
        OracleType::BinaryDouble => "BINARY_DOUBLE".to_string(),
        OracleType::Boolean => "BOOLEAN".to_string(),
        OracleType::Json => "JSON".to_string(),
        OracleType::Vector => "VECTOR".to_string(),
        other => format!("{other:?}").to_uppercase(),
    }
}

fn columns_to_meta(cols: &[ColumnInfo], pk_set: &HashSet<String>) -> Vec<QueryColumnMeta> {
    cols.iter()
        .map(|c| QueryColumnMeta {
            name: c.name.clone(),
            data_type: oracle_col_type_label(c),
            is_primary_key: pk_set.contains(&c.name),
        })
        .collect()
}

async fn decode_oracle_rows(
    conn: &OracleConnection,
    res: &OracleQueryResult,
) -> Vec<Vec<Value>> {
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let mut vals = Vec::with_capacity(res.columns.len());
        for (idx, col) in res.columns.iter().enumerate() {
            let val = row.get(idx).unwrap_or(&OracleValue::Null);
            vals.push(decode_oracle_cell(conn, val, Some(col.oracle_type)).await);
        }
        out.push(vals);
    }
    out
}

#[async_trait]
impl SqlDatabaseDriver for OracleDriver {
    fn driver_kind(&self) -> DbDriver {
        DbDriver::Oracle
    }

    async fn test_ping(&self) -> Result<String> {
        let conn = self.conn.lock().await;
        let res = conn
            .query("SELECT banner FROM v$version WHERE ROWNUM = 1", &[])
            .await;
        match res {
            Ok(qr) => {
                if let Some(banner) = qr.rows.first().and_then(|r| r.get_string(0)) {
                    return Ok(banner.trim().to_string());
                }
            }
            Err(_) => {
                let _ = conn.query("SELECT 1 FROM DUAL", &[]).await?;
            }
        }
        let info = conn.server_info().await;
        if info.version.is_empty() {
            Ok("Oracle Database".to_string())
        } else {
            Ok(format!("Oracle Database {}", info.version))
        }
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let schemas: Vec<String> = {
            let conn = self.conn.lock().await;
            let qr = conn
                .query(
                    "SELECT OWNER FROM ( \
                       SELECT DISTINCT OWNER FROM ALL_TABLES \
                       UNION \
                       SELECT USER AS OWNER FROM DUAL \
                     ) ORDER BY OWNER",
                    &[],
                )
                .await?;
            let mut list: Vec<String> = qr
                .rows
                .iter()
                .filter_map(|r| r.get_string(0).map(|s| s.to_string()))
                .filter(|owner| owner == &self.default_schema || !Self::is_system_schema(owner))
                .collect();
            list.sort_by(|a, b| {
                let a_def = a == &self.default_schema;
                let b_def = b == &self.default_schema;
                b_def.cmp(&a_def).then_with(|| a.cmp(b))
            });
            list
        };

        let mut nodes = Vec::with_capacity(schemas.len());
        for schema in schemas {
            if schema == self.default_schema {
                let tables = self.list_database_tables(&schema).await?;
                nodes.push(DatabaseNode {
                    name: schema,
                    tables,
                    tables_loaded: true,
                });
            } else {
                nodes.push(DatabaseNode {
                    name: schema,
                    tables: Vec::new(),
                    tables_loaded: false,
                });
            }
        }

        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Oracle,
            databases: nodes,
        })
    }

    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>> {
        let schema = self.resolve_schema(Some(database));
        let conn = self.conn.lock().await;
        let tbl_res = conn
            .query(
                "SELECT t.TABLE_NAME, t.NUM_ROWS, c.COMMENTS \
                 FROM ALL_TABLES t \
                 LEFT JOIN ALL_TAB_COMMENTS c \
                   ON c.OWNER = t.OWNER AND c.TABLE_NAME = t.TABLE_NAME AND c.TABLE_TYPE = 'TABLE' \
                 WHERE t.OWNER = :1 ORDER BY t.TABLE_NAME",
                &[schema.into()],
            )
            .await?;

        let mut tables = Vec::new();
        for row in &tbl_res.rows {
            let Some(name) = row.get_string(0) else {
                continue;
            };
            let row_est = row.get(1).and_then(|v| v.as_i64()).map(|n| n.max(0));
            let comment = row
                .get_string(2)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            tables.push(TableObject {
                name: name.to_string(),
                kind: "table".to_string(),
                row_estimate: row_est,
                comment,
            });
        }

        let view_res = conn
            .query(
                "SELECT v.VIEW_NAME, c.COMMENTS \
                 FROM ALL_VIEWS v \
                 LEFT JOIN ALL_TAB_COMMENTS c \
                   ON c.OWNER = v.OWNER AND c.TABLE_NAME = v.VIEW_NAME AND c.TABLE_TYPE = 'VIEW' \
                 WHERE v.OWNER = :1 ORDER BY v.VIEW_NAME",
                &[schema.into()],
            )
            .await?;
        for row in &view_res.rows {
            if let Some(name) = row.get_string(0) {
                let comment = row
                    .get_string(1)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                tables.push(TableObject {
                    name: name.to_string(),
                    kind: "view".to_string(),
                    row_estimate: None,
                    comment,
                });
            }
        }

        if let Ok(proc_res) = conn
            .query(
                "SELECT OBJECT_NAME FROM ALL_OBJECTS \
                 WHERE OWNER = :1 AND OBJECT_TYPE = 'PROCEDURE' \
                 ORDER BY OBJECT_NAME",
                &[schema.into()],
            )
            .await
        {
            for row in &proc_res.rows {
                if let Some(name) = row.get_string(0) {
                    tables.push(TableObject {
                        name: name.to_string(),
                        kind: "procedure".to_string(),
                        row_estimate: None,
                        comment: None,
                    });
                }
            }
        }

        if let Ok(fn_res) = conn
            .query(
                "SELECT OBJECT_NAME FROM ALL_OBJECTS \
                 WHERE OWNER = :1 AND OBJECT_TYPE = 'FUNCTION' \
                 ORDER BY OBJECT_NAME",
                &[schema.into()],
            )
            .await
        {
            for row in &fn_res.rows {
                if let Some(name) = row.get_string(0) {
                    tables.push(TableObject {
                        name: name.to_string(),
                        kind: "function".to_string(),
                        row_estimate: None,
                        comment: None,
                    });
                }
            }
        }

        if let Ok(trg_res) = conn
            .query(
                "SELECT TRIGGER_NAME, TABLE_NAME FROM ALL_TRIGGERS \
                 WHERE OWNER = :1 \
                 ORDER BY TRIGGER_NAME",
                &[schema.into()],
            )
            .await
        {
            for row in &trg_res.rows {
                if let Some(name) = row.get_string(0) {
                    let tbl = row.get_string(1).map(|t| format!("ON {t}"));
                    tables.push(TableObject {
                        name: name.to_string(),
                        kind: "trigger".to_string(),
                        row_estimate: None,
                        comment: tbl,
                    });
                }
            }
        }

        Ok(tables)
    }

    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let (schema, tbl) = self.split_schema_table(database, table_name);
        let conn = self.conn.lock().await;

        let pk_res = conn
            .query(
                "SELECT cc.COLUMN_NAME \
                 FROM ALL_CONSTRAINTS c \
                 JOIN ALL_CONS_COLUMNS cc \
                   ON c.OWNER = cc.OWNER AND c.CONSTRAINT_NAME = cc.CONSTRAINT_NAME \
                 WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE = 'P'",
                &[schema.into(), tbl.into()],
            )
            .await?;
        let pk_set: HashSet<String> = pk_res
            .rows
            .iter()
            .filter_map(|r| r.get_string(0).map(|s| s.to_string()))
            .collect();

        let cols_res = conn
            .query(
                "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.DATA_LENGTH, c.DATA_PRECISION, c.DATA_SCALE, \
                        c.NULLABLE, c.DATA_DEFAULT, m.COMMENTS \
                 FROM ALL_TAB_COLUMNS c \
                 LEFT JOIN ALL_COL_COMMENTS m \
                   ON m.OWNER = c.OWNER AND m.TABLE_NAME = c.TABLE_NAME AND m.COLUMN_NAME = c.COLUMN_NAME \
                 WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 \
                 ORDER BY c.COLUMN_ID",
                &[schema.into(), tbl.into()],
            )
            .await?;

        let mut columns = Vec::new();
        for row in &cols_res.rows {
            let name = row.get_string(0).unwrap_or_default().to_string();
            let raw_dt = row.get_string(1).unwrap_or("VARCHAR2").to_string();
            let data_len = row.get(2).and_then(|v| v.as_i64());
            let prec = row.get(3).and_then(|v| v.as_i64());
            let scale = row.get(4).and_then(|v| v.as_i64());
            let nullable = row.get_string(5).map(|s| s != "N").unwrap_or(true);
            let default_value = row
                .get_string(6)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let comment = row
                .get_string(7)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let length = match raw_dt.to_uppercase().as_str() {
                "VARCHAR2" | "NVARCHAR2" | "CHAR" | "NCHAR" | "RAW" => data_len.map(|l| l.to_string()),
                "NUMBER" => match (prec, scale) {
                    (Some(p), Some(s)) if s > 0 => Some(format!("{p},{s}")),
                    (Some(p), _) => Some(p.to_string()),
                    _ => None,
                },
                _ => None,
            };

            let is_pk = pk_set.contains(&name);
            columns.push(ColumnDef {
                name,
                data_type: raw_dt,
                length,
                nullable,
                is_primary_key: is_pk,
                auto_increment: false,
                default_value,
                comment,
            });
        }

        let table_comment = if let Ok(tc_res) = conn
            .query(
                "SELECT COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = :1 AND TABLE_NAME = :2 AND TABLE_TYPE = 'TABLE'",
                &[schema.into(), tbl.into()],
            )
            .await
        {
            tc_res
                .rows
                .first()
                .and_then(|r| r.get_string(0))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        let idx_res = conn
            .query(
                "SELECT i.INDEX_NAME, i.UNIQUENESS, i.INDEX_TYPE, ic.COLUMN_NAME \
                 FROM ALL_INDEXES i \
                 JOIN ALL_IND_COLUMNS ic \
                   ON i.OWNER = ic.INDEX_OWNER AND i.INDEX_NAME = ic.INDEX_NAME \
                 WHERE i.TABLE_OWNER = :1 AND i.TABLE_NAME = :2 \
                 ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION",
                &[schema.into(), tbl.into()],
            )
            .await?;

        let mut idx_map: HashMap<String, IndexDef> = HashMap::new();
        for row in &idx_res.rows {
            let idx_name = row.get_string(0).unwrap_or_default().to_string();
            let uniq = row.get_string(1).map(|s| s == "UNIQUE").unwrap_or(false);
            let method = row.get_string(2).unwrap_or("NORMAL").to_string();
            let col = row.get_string(3).unwrap_or_default().to_string();
            idx_map
                .entry(idx_name.clone())
                .and_modify(|d| d.columns.push(col.clone()))
                .or_insert_with(|| IndexDef {
                    name: idx_name,
                    columns: vec![col],
                    is_unique: uniq,
                    method,
                });
        }
        let mut indexes: Vec<IndexDef> = idx_map.into_values().collect();
        indexes.sort_by(|a, b| a.name.cmp(&b.name));

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        if let Ok(fk_res) = conn
            .query(
                "SELECT c.CONSTRAINT_NAME, cc.COLUMN_NAME, rcc.TABLE_NAME, rcc.COLUMN_NAME, c.DELETE_RULE \
                 FROM ALL_CONSTRAINTS c \
                 JOIN ALL_CONS_COLUMNS cc \
                   ON c.OWNER = cc.OWNER AND c.CONSTRAINT_NAME = cc.CONSTRAINT_NAME \
                 JOIN ALL_CONS_COLUMNS rcc \
                   ON c.R_OWNER = rcc.OWNER AND c.R_CONSTRAINT_NAME = rcc.CONSTRAINT_NAME AND cc.POSITION = rcc.POSITION \
                 WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE = 'R' \
                 ORDER BY c.CONSTRAINT_NAME, cc.POSITION",
                &[schema.into(), tbl.into()],
            )
            .await
        {
            for row in &fk_res.rows {
                let (Some(fk_name), Some(col_name), Some(ref_tbl), Some(ref_col)) = (
                    row.get_string(0),
                    row.get_string(1),
                    row.get_string(2),
                    row.get_string(3),
                ) else {
                    continue;
                };
                let on_delete = row.get_string(4).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                if let Some(existing) = foreign_keys.iter_mut().find(|f| f.name == fk_name) {
                    existing.columns.push(col_name.to_string());
                    existing.ref_columns.push(ref_col.to_string());
                } else {
                    foreign_keys.push(ForeignKeyDef {
                        name: fk_name.to_string(),
                        columns: vec![col_name.to_string()],
                        ref_table: ref_tbl.to_string(),
                        ref_columns: vec![ref_col.to_string()],
                        on_delete,
                        on_update: None,
                    });
                }
            }
        }

        let ddl = generate_create_table_sql_ext(
            DbDriver::Oracle,
            tbl,
            &columns,
            &indexes,
            &foreign_keys,
            table_comment.as_deref(),
        );
        Ok(TableSchema {
            database: schema.to_string(),
            table_name: tbl.to_string(),
            columns,
            indexes,
            ddl,
            table_comment,
            foreign_keys,
        })
    }

    async fn fetch_table_page(&self, req: &PageQueryRequest) -> Result<QueryResult> {
        let start = Instant::now();
        let schema_info = self
            .get_table_schema(req.database.as_deref(), &req.table_name)
            .await?;
        let pk_set: HashSet<String> = schema_info
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.clone())
            .collect();

        let (schema, tbl) = self.split_schema_table(req.database.as_deref(), &req.table_name);
        let qtable = quote_table_name(DbDriver::Oracle, Some(schema), tbl);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let conn = self.conn.lock().await;
        let mut fast_total: Option<u64> = None;
        if where_sql.is_empty() {
            if let Ok(est_res) = conn
                .query(
                    "SELECT NUM_ROWS FROM ALL_TABLES WHERE OWNER = :1 AND TABLE_NAME = :2",
                    &[schema.into(), tbl.into()],
                )
                .await
            {
                if let Some(n) = est_res
                    .rows
                    .first()
                    .and_then(|r| r.get(0))
                    .and_then(|v| v.as_i64())
                {
                    if n >= 50_000 {
                        fast_total = Some(n as u64);
                    }
                }
            }
        }

        let total = match fast_total {
            Some(n) => n,
            None => {
                let cnt_sql = format!("SELECT COUNT(*) FROM {qtable}{where_sql}");
                let cnt_res = conn.query(&cnt_sql, &[]).await?;
                cnt_res
                    .rows
                    .first()
                    .and_then(|r| r.get(0))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .max(0) as u64
            }
        };

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req
                .sort_dir
                .as_deref()
                .map(|d| d.eq_ignore_ascii_case("desc"))
                .unwrap_or(false)
            {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Oracle, sc))
        } else if let Some(pk) = schema_info.columns.iter().find(|c| c.is_primary_key) {
            format!(" ORDER BY {} ASC", quote_ident(DbDriver::Oracle, &pk.name))
        } else {
            String::new()
        };

        let offset = (req.page.saturating_sub(1)) * req.page_size;
        let limit = req.page_size.max(1);
        let sql = format!(
            "SELECT * FROM {qtable}{where_sql}{order_sql} OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY"
        );
        let res = conn.query(&sql, &[]).await?;
        let columns = columns_to_meta(&res.columns, &pk_set);
        let rows = decode_oracle_rows(&conn, &res).await;
        let ms = start.elapsed().as_millis() as u64;

        Ok(QueryResult {
            columns,
            rows,
            total_count: Some(total),
            affected_rows: 0,
            execution_ms: ms,
            message: format!("Oracle 查询完成，共 {total} 条记录（耗时 {ms}ms）"),
            statement_results: Vec::new(),
            has_more: false,
            truncated: false,
            page: None,
            page_size: None,
            paginated: false,
        })
    }

    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        let (schema, tbl) = self.split_schema_table(database, table_name);
        let qtable = quote_table_name(DbDriver::Oracle, Some(schema), tbl);
        let conn = self.conn.lock().await;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Oracle, &qtable, m)?;
            let clean = strip_oracle_trailing_semicolon(&sql);
            match conn.execute(clean, &[]).await {
                Ok(res) => affected += res.rows_affected,
                Err(err) => {
                    let _ = conn.rollback().await;
                    return Err(err.into());
                }
            }
        }
        conn.commit().await?;
        Ok(affected)
    }

    async fn execute_batch_in_tx(&self, _database: Option<&str>, statements: &[String]) -> Result<u64> {
        let conn = self.conn.lock().await;
        let mut affected = 0u64;
        for stmt in statements {
            let clean = strip_oracle_trailing_semicolon(stmt);
            if clean.is_empty() {
                continue;
            }
            match conn.execute(clean, &[]).await {
                Ok(res) => affected += res.rows_affected,
                Err(err) => {
                    let _ = conn.rollback().await;
                    return Err(err.into());
                }
            }
        }
        conn.commit().await?;
        Ok(affected)
    }

    async fn stream_query(
        &self,
        _database: Option<&str>,
        sql: &str,
        cancel: Option<Arc<AtomicBool>>,
        sink: &mut (dyn RowStreamSink + Send),
    ) -> Result<usize> {
        let clean = strip_oracle_trailing_semicolon(sql);
        let conn = self.conn.lock().await;
        let empty_pks = HashSet::new();
        let mut res = conn.query(clean, &[]).await?;

        let cols_info = res.columns.clone();
        sink.on_columns(columns_to_meta(&cols_info, &empty_pks))?;

        let mut count = 0usize;
        loop {
            for row in &res.rows {
                if let Some(flag) = cancel.as_deref() {
                    if flag.load(Ordering::Relaxed) {
                        anyhow::bail!("已取消导出任务");
                    }
                }
                let mut vals = Vec::with_capacity(cols_info.len());
                for (idx, col) in cols_info.iter().enumerate() {
                    let val = row.get(idx).unwrap_or(&OracleValue::Null);
                    vals.push(decode_oracle_cell(&conn, val, Some(col.oracle_type)).await);
                }
                sink.on_row(vals)?;
                count += 1;
            }
            if !res.has_more_rows || res.cursor_id == 0 {
                break;
            }
            if let Some(flag) = cancel.as_deref() {
                if flag.load(Ordering::Relaxed) {
                    anyhow::bail!("已取消导出任务");
                }
            }
            res = conn.fetch_more(res.cursor_id, &cols_info, 500).await?;
        }
        Ok(count)
    }

    async fn estimate_table_rows(&self, database: Option<&str>, table_name: &str) -> Option<u64> {
        let (schema, tbl) = self.split_schema_table(database, table_name);
        let conn = self.conn.lock().await;
        if let Ok(est) = conn
            .query(
                "SELECT NUM_ROWS FROM ALL_TABLES WHERE OWNER = :1 AND TABLE_NAME = :2",
                &[schema.into(), tbl.into()],
            )
            .await
        {
            if let Some(n) = est
                .rows
                .first()
                .and_then(|r| r.get(0))
                .and_then(|v| v.as_i64())
            {
                if n >= 50_000 {
                    return Some(n as u64);
                }
            }
        }
        let qtable = quote_table_name(DbDriver::Oracle, Some(schema), tbl);
        let sql = format!("SELECT COUNT(*) FROM {qtable}");
        conn.query(&sql, &[])
            .await
            .ok()
            .and_then(|r| r.rows.first().and_then(|row| row.get(0)).and_then(|v| v.as_i64()))
            .map(|n| n.max(0) as u64)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult> {
        self.execute_sql_cancellable(database, sql, None).await
    }

    async fn execute_sql_cancellable(
        &self,
        _database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let cancel_wait = cancel.clone();
        let exec_fut = async {
            let conn = self.conn.lock().await;
            Self::execute_sql_on_conn(&conn, sql, cancel, true).await
        };

        if let Some(ctx) = cancel_wait {
            tokio::select! {
                res = exec_fut => res,
                _ = ctx.wait_cancelled() => anyhow::bail!("已停止等待 Oracle 查询结果"),
            }
        } else {
            exec_fut.await
        }
    }

    async fn execute_sql_in_session(
        &self,
        session_id: &str,
        _database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let session_arc = self.get_or_create_pinned_session(session_id).await?;
        let cancel_wait = cancel.clone();
        let exec_fut = async {
            let mut conn = session_arc.lock().await;
            if conn.query("SELECT 1 FROM DUAL", &[]).await.is_err() {
                let next_conn = Self::open_connection(&self.cfg, self.tunnel_port)
                    .await
                    .context("重新建立 Oracle 标签页会话连接失败")?;
                let old_conn = std::mem::replace(&mut *conn, next_conn);
                old_conn.mark_closed();
            }
            Self::execute_sql_on_conn(&conn, sql, cancel, false).await
        };

        if let Some(ctx) = cancel_wait {
            tokio::select! {
                res = exec_fut => res,
                _ = ctx.wait_cancelled() => anyhow::bail!("已停止等待 Oracle 查询结果"),
            }
        } else {
            exec_fut.await
        }
    }

    async fn close_sql_session(&self, session_id: &str) {
        let removed = self.pinned_sessions.write().await.remove(session_id);
        if let Some(arc) = removed {
            if let Ok(mutex) = Arc::try_unwrap(arc) {
                mutex.into_inner().mark_closed();
            }
        }
    }

    async fn apply_ddl(&self, _database: Option<&str>, ddl_sql: &str) -> Result<u64> {
        let stmts = split_sql_statements(ddl_sql);
        let conn = self.conn.lock().await;
        let mut affected = 0u64;
        for stmt in stmts {
            let clean = strip_oracle_trailing_semicolon(&stmt);
            if clean.is_empty() {
                continue;
            }
            let res = conn.execute(clean, &[]).await?;
            affected += res.rows_affected;
        }
        conn.commit().await?;
        Ok(affected)
    }

    async fn get_object_definition(
        &self,
        database: Option<&str>,
        object_kind: &str,
        object_name: &str,
    ) -> Result<String> {
        let ddl_type = match object_kind {
            "procedure" => "PROCEDURE",
            "function" => "FUNCTION",
            "trigger" => "TRIGGER",
            "view" => "VIEW",
            "table" => "TABLE",
            other => anyhow::bail!("Oracle 暂不支持查看 {other} 定义"),
        };
        let (schema, obj) = self.split_schema_table(database, object_name);
        let conn = self.conn.lock().await;
        let res = conn
            .query(
                "SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM DUAL",
                &[ddl_type.into(), obj.into(), schema.into()],
            )
            .await?;
        let col_type = res.columns.first().map(|c| c.oracle_type);
        if let Some(row) = res.rows.first() {
            let val = row.get(0).unwrap_or(&OracleValue::Null);
            if let Value::String(s) = decode_oracle_cell(&conn, val, col_type).await {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Ok(format!("{trimmed}\n"));
                }
            }
        }
        anyhow::bail!("未找到 Oracle {ddl_type} {schema}.{obj} 的定义")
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
                mutex.into_inner().mark_closed();
            }
        }
        let conn = self.conn.lock().await;
        conn.mark_closed();
    }
}
