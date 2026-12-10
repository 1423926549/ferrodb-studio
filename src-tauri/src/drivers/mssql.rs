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
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime};
use futures::TryStreamExt;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tiberius::{AuthMethod, Client, ColumnData, Config, EncryptionLevel, QueryItem, Row};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, RwLock};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

struct MssqlPinnedSession {
    client: Client<Compat<TcpStream>>,
    last_requested_db: Option<String>,
}

pub struct MssqlDriver {
    client: Mutex<Client<Compat<TcpStream>>>,
    default_db: Option<String>,
    cfg: ConnectionConfig,
    tunnel_port: Option<u16>,
    pinned_sessions: Arc<RwLock<HashMap<String, Arc<Mutex<MssqlPinnedSession>>>>>,
}

impl MssqlDriver {
    async fn open_client(
        cfg: &ConnectionConfig,
        tunnel_port: Option<u16>,
    ) -> Result<(Client<Compat<TcpStream>>, Option<String>)> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let default_db = cfg
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let connect_db = default_db.as_deref().unwrap_or("master");

        let mut config = Config::new();
        config.host(&host);
        config.port(port);
        config.database(connect_db);
        config.authentication(AuthMethod::sql_server(
            cfg.username.as_deref().unwrap_or("sa"),
            cfg.password.as_deref().unwrap_or(""),
        ));
        if cfg.use_tls {
            config.encryption(EncryptionLevel::Required);
        } else {
            config.encryption(EncryptionLevel::NotSupported);
        }
        config.trust_cert();

        let tcp = TcpStream::connect(config.get_addr())
            .await
            .with_context(|| format!("连接 SQL Server {host}:{port} 失败"))?;
        tcp.set_nodelay(true)?;
        let client = Client::connect(config, tcp.compat_write())
            .await
            .with_context(|| format!("SQL Server TDS 握手失败 {host}:{port}"))?;

        Ok((client, default_db))
    }

    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (client, default_db) = Self::open_client(cfg, tunnel_port).await?;
        Ok(Self {
            client: Mutex::new(client),
            default_db,
            cfg: cfg.clone(),
            tunnel_port,
            pinned_sessions: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    async fn get_or_create_pinned_session(
        &self,
        session_id: &str,
    ) -> Result<Arc<Mutex<MssqlPinnedSession>>> {
        if let Some(existing) = self.pinned_sessions.read().await.get(session_id).cloned() {
            return Ok(existing);
        }
        let (client, _) = Self::open_client(&self.cfg, self.tunnel_port)
            .await
            .context("建立 SQL Server 标签页会话连接失败")?;
        let created = Arc::new(Mutex::new(MssqlPinnedSession {
            client,
            last_requested_db: None,
        }));
        let mut guard = self.pinned_sessions.write().await;
        if let Some(existing) = guard.get(session_id).cloned() {
            drop(guard);
            if let Ok(mutex) = Arc::try_unwrap(created) {
                let _ = mutex.into_inner().client.close().await;
            }
            return Ok(existing);
        }
        guard.insert(session_id.to_string(), created.clone());
        Ok(created)
    }

    fn resolve_db<'a>(&'a self, database: Option<&'a str>) -> Option<&'a str> {
        database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(self.default_db.as_deref())
    }

    fn quote_db_name(db: &str) -> String {
        format!("[{}]", db.replace(']', "]]"))
    }

    async fn use_db(client: &mut Client<Compat<TcpStream>>, db: &str) -> Result<()> {
        client
            .execute(format!("USE {}", Self::quote_db_name(db)), &[])
            .await
            .with_context(|| format!("切换 SQL Server 数据库 {db} 失败"))?;
        Ok(())
    }

    fn split_schema_table<'a>(&self, table_name: &'a str) -> (&'a str, &'a str) {
        if let Some((schema, tbl)) = table_name.split_once('.') {
            (schema, tbl)
        } else {
            ("dbo", table_name)
        }
    }

    async fn execute_sql_inner(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let mut c = self.client.lock().await;
        self.execute_sql_on_client(&mut c, database, sql, cancel, true, true)
            .await
    }

    async fn execute_sql_on_client(
        &self,
        c: &mut Client<Compat<TcpStream>>,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
        auto_rollback_on_err: bool,
        switch_db: bool,
    ) -> Result<QueryResult> {
        let start = Instant::now();
        let stmts = split_sql_statements(sql);
        if stmts.is_empty() {
            anyhow::bail!("SQL 语句为空");
        }
        if switch_db {
            if let Some(db) = self.resolve_db(database) {
                let _ = Self::use_db(c, db).await;
            }
        }
        let mut statement_results: Vec<StatementResult> = Vec::with_capacity(stmts.len());
        let mut total_affected = 0u64;

        for (i, stmt) in stmts.iter().enumerate() {
            if let Some(ctx) = &cancel {
                if ctx.cancelled.load(Ordering::SeqCst) {
                    if auto_rollback_on_err {
                        let _ = c.execute("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", &[]).await;
                    }
                    anyhow::bail!("查询已取消");
                }
            }
            let stmt_start = Instant::now();
            let max_rows = cancel.as_ref().and_then(|c| c.max_rows);
            let expects_rows = statement_expects_result_set(DbDriver::Mssql, stmt);
            if expects_rows {
                let mut meta_cols: Vec<QueryColumnMeta> = Vec::new();
                let mut stmt_rows: Vec<Row> = Vec::new();
                let mut stmt_truncated = false;
                let stream_res: Result<()> = {
                    match c.query(stmt.as_str(), &[]).await {
                        Ok(mut stream) => loop {
                            match stream.try_next().await {
                                Ok(Some(QueryItem::Metadata(meta))) => {
                                    if meta_cols.is_empty() {
                                        meta_cols = meta
                                            .columns()
                                            .iter()
                                            .map(|col| QueryColumnMeta {
                                                name: col.name().to_string(),
                                                data_type: format!("{:?}", col.column_type()),
                                                is_primary_key: false,
                                            })
                                            .collect();
                                    }
                                }
                                Ok(Some(QueryItem::Row(row))) => {
                                    if max_rows.is_some_and(|cap| stmt_rows.len() >= cap) {
                                        stmt_truncated = true;
                                        break Ok(());
                                    }
                                    stmt_rows.push(row);
                                }
                                Ok(None) => break Ok(()),
                                Err(e) => {
                                    break Err(anyhow::Error::from(e)).with_context(|| {
                                        format!("第 {} 条语句读取结果失败 ({})", i + 1, sql_preview_snippet(stmt))
                                    });
                                }
                            }
                        },
                        Err(e) => Err(anyhow::Error::from(e)).with_context(|| {
                            format!("第 {} 条语句执行失败 ({})", i + 1, sql_preview_snippet(stmt))
                        }),
                    }
                };
                if let Err(e) = stream_res {
                    if auto_rollback_on_err {
                        let _ = c.execute("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", &[]).await;
                    }
                    return Err(e);
                }
                let stmt_ms = stmt_start.elapsed().as_millis() as u64;
                let qr = mssql_rows_to_result(stmt_rows, &HashSet::new(), stmt_ms, None, meta_cols);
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
                let done = match c.execute(stmt.as_str(), &[]).await {
                    Ok(d) => d,
                    Err(e) => {
                        if auto_rollback_on_err {
                            let _ = c.execute("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION", &[]).await;
                        }
                        return Err(e).with_context(|| {
                            format!("第 {} 条语句执行失败 ({})", i + 1, sql_preview_snippet(stmt))
                        });
                    }
                };
                let stmt_affected = done.total();
                total_affected += stmt_affected;
                let stmt_ms = stmt_start.elapsed().as_millis() as u64;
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

        let elapsed = start.elapsed().as_millis() as u64;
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
            Ok(QueryResult {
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
            })
        } else {
            Ok(QueryResult {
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
            })
        }
    }
}

fn decode_mssql_cell(row: &Row, idx: usize, col_data: &ColumnData<'static>) -> Value {
    match col_data {
        ColumnData::U8(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::I16(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::I32(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::I64(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::F32(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::F64(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::Bit(v) => v.map(|x| json!(x)).unwrap_or(Value::Null),
        ColumnData::String(v) => v
            .as_ref()
            .map(|s| Value::String(s.to_string()))
            .unwrap_or(Value::Null),
        ColumnData::Guid(v) => v.map(|g| Value::String(g.to_string())).unwrap_or(Value::Null),
        ColumnData::Numeric(v) => v.map(|n| Value::String(n.to_string())).unwrap_or(Value::Null),
        ColumnData::Binary(v) => v
            .as_ref()
            .map(|b| Value::String(format!("<VARBINARY {} bytes>", b.len())))
            .unwrap_or(Value::Null),
        ColumnData::Xml(v) => v
            .as_ref()
            .map(|x| Value::String(x.to_string()))
            .unwrap_or(Value::Null),
        ColumnData::DateTime(_) | ColumnData::SmallDateTime(_) | ColumnData::DateTime2(_) => {
            if let Ok(Some(dt)) = row.try_get::<NaiveDateTime, _>(idx) {
                Value::String(dt.format("%Y-%m-%d %H:%M:%S").to_string())
            } else {
                Value::Null
            }
        }
        ColumnData::Date(_) => {
            if let Ok(Some(d)) = row.try_get::<NaiveDate, _>(idx) {
                Value::String(d.format("%Y-%m-%d").to_string())
            } else {
                Value::Null
            }
        }
        ColumnData::Time(_) => {
            if let Ok(Some(t)) = row.try_get::<NaiveTime, _>(idx) {
                Value::String(t.format("%H:%M:%S").to_string())
            } else {
                Value::Null
            }
        }
        ColumnData::DateTimeOffset(_) => {
            if let Ok(Some(dto)) = row.try_get::<DateTime<FixedOffset>, _>(idx) {
                Value::String(dto.to_rfc3339())
            } else {
                Value::Null
            }
        }
    }
}

fn mssql_rows_to_result(
    rows: Vec<Row>,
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
                data_type: format!("{:?}", col.column_type()),
            });
        }
    } else {
        columns = fallback_columns;
    }
    let mut out_rows = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut r = Vec::with_capacity(row.len());
        for (idx, (_, col_data)) in row.cells().enumerate() {
            r.push(decode_mssql_cell(row, idx, col_data));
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
impl SqlDatabaseDriver for MssqlDriver {
    async fn test_ping(&self) -> Result<String> {
        let mut c = self.client.lock().await;
        let rows = c.query("SELECT CAST(@@VERSION AS NVARCHAR(256))", &[]).await?.into_first_result().await?;
        let ver = rows
            .first()
            .and_then(|r| r.try_get::<&str, _>(0).ok().flatten())
            .unwrap_or("SQL Server");
        let first_line = ver.lines().next().unwrap_or(ver).to_string();
        Ok(first_line)
    }

    async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let mut c = self.client.lock().await;

        let mut db_names: Vec<String> = match self.default_db.as_deref() {
            Some(db) if !db.eq_ignore_ascii_case("master") => vec![db.to_string()],
            _ => {
                let db_rows = c
                    .query(
                        "SELECT CAST(name AS NVARCHAR(256)) \
                         FROM sys.databases \
                         WHERE state = 0 \
                           AND HAS_DBACCESS(name) = 1 \
                           AND name NOT IN ('master', 'tempdb', 'model', 'msdb') \
                         ORDER BY name",
                        &[],
                    )
                    .await?
                    .into_first_result()
                    .await?;
                db_rows
                    .into_iter()
                    .filter_map(|r| {
                        r.try_get::<&str, _>(0)
                            .ok()
                            .flatten()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                    })
                    .collect()
            }
        };

        if db_names.is_empty() {
            db_names.push("master".to_string());
        }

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
            driver: DbDriver::Mssql,
            databases,
        })
    }

    async fn list_database_tables(&self, database: &str) -> Result<Vec<TableObject>> {
        let mut c = self.client.lock().await;
        Self::use_db(&mut c, database).await?;
        let rows = c
            .query(
                "SELECT CAST(s.name AS NVARCHAR(256)), CAST(o.name AS NVARCHAR(256)), \
                 CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END, \
                 CASE WHEN o.type = 'V' THEN CAST(NULL AS BIGINT) \
                      ELSE (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) \
                 END, \
                 CAST(ep.value AS NVARCHAR(4000)) \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description' \
                 WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 \
                 ORDER BY CASE WHEN o.type = 'V' THEN 1 ELSE 0 END, s.name, o.name",
                &[],
            )
            .await?
            .into_first_result()
            .await?;

        let mut out: Vec<TableObject> = rows
            .into_iter()
            .filter_map(|r| {
                let schema = r.try_get::<&str, _>(0).ok()??;
                let name = r.try_get::<&str, _>(1).ok()??;
                let kind = r.try_get::<&str, _>(2).ok()??;
                let row_estimate = r
                    .try_get::<i64, _>(3)
                    .ok()
                    .flatten()
                    .map(|v| v.max(0));
                let comment = r
                    .try_get::<&str, _>(4)
                    .ok()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                Some(TableObject {
                    name: format!("{schema}.{name}"),
                    kind: kind.to_string(),
                    row_estimate,
                    comment,
                })
            })
            .collect();

        // Stored Procedures
        if let Ok(stream) = c
            .query(
                "SELECT CAST(s.name AS NVARCHAR(256)), CAST(o.name AS NVARCHAR(256)), \
                 CAST(ep.value AS NVARCHAR(4000)) \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description' \
                 WHERE o.type IN ('P', 'PC') AND o.is_ms_shipped = 0 \
                 ORDER BY s.name, o.name",
                &[],
            )
            .await
        {
            if let Ok(proc_rows) = stream.into_first_result().await {
                for r in proc_rows {
                    if let (Some(schema), Some(name)) = (
                        r.try_get::<&str, _>(0).ok().flatten(),
                        r.try_get::<&str, _>(1).ok().flatten(),
                    ) {
                        let comment = r
                            .try_get::<&str, _>(2)
                            .ok()
                            .flatten()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                        out.push(TableObject {
                            name: format!("{schema}.{name}"),
                            kind: "procedure".to_string(),
                            row_estimate: None,
                            comment,
                        });
                    }
                }
            }
        }

        // Functions
        if let Ok(stream) = c
            .query(
                "SELECT CAST(s.name AS NVARCHAR(256)), CAST(o.name AS NVARCHAR(256)), \
                 CAST(ep.value AS NVARCHAR(4000)) \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description' \
                 WHERE o.type IN ('FN', 'IF', 'TF', 'FS', 'FT') AND o.is_ms_shipped = 0 \
                 ORDER BY s.name, o.name",
                &[],
            )
            .await
        {
            if let Ok(fn_rows) = stream.into_first_result().await {
                for r in fn_rows {
                    if let (Some(schema), Some(name)) = (
                        r.try_get::<&str, _>(0).ok().flatten(),
                        r.try_get::<&str, _>(1).ok().flatten(),
                    ) {
                        let comment = r
                            .try_get::<&str, _>(2)
                            .ok()
                            .flatten()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                        out.push(TableObject {
                            name: format!("{schema}.{name}"),
                            kind: "function".to_string(),
                            row_estimate: None,
                            comment,
                        });
                    }
                }
            }
        }

        // Triggers
        if let Ok(stream) = c
            .query(
                "SELECT CAST(s.name AS NVARCHAR(256)), CAST(tr.name AS NVARCHAR(256)), \
                 CAST(p.name AS NVARCHAR(256)) \
                 FROM sys.triggers tr \
                 JOIN sys.objects p ON tr.parent_id = p.object_id \
                 JOIN sys.schemas s ON p.schema_id = s.schema_id \
                 WHERE tr.is_ms_shipped = 0 \
                 ORDER BY s.name, tr.name",
                &[],
            )
            .await
        {
            if let Ok(trg_rows) = stream.into_first_result().await {
                for r in trg_rows {
                    if let (Some(schema), Some(name), Some(parent)) = (
                        r.try_get::<&str, _>(0).ok().flatten(),
                        r.try_get::<&str, _>(1).ok().flatten(),
                        r.try_get::<&str, _>(2).ok().flatten(),
                    ) {
                        out.push(TableObject {
                            name: format!("{schema}.{name}"),
                            kind: "trigger".to_string(),
                            row_estimate: None,
                            comment: Some(format!("ON {schema}.{parent}")),
                        });
                    }
                }
            }
        }

        Ok(out)
    }

    async fn get_table_schema(&self, database: Option<&str>, table_name: &str) -> Result<TableSchema> {
        let (schema, tbl) = self.split_schema_table(table_name);
        let target_db = self.resolve_db(database);
        let mut c = self.client.lock().await;
        if let Some(db) = target_db {
            Self::use_db(&mut c, db).await?;
        }

        let pk_rows = c
            .query(
                "SELECT kcu.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                 JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu \
                   ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA \
                 WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @P1 AND tc.TABLE_NAME = @P2",
                &[&schema, &tbl],
            )
            .await?
            .into_first_result()
            .await?;
        let pk_set: HashSet<String> = pk_rows
            .into_iter()
            .filter_map(|r| r.try_get::<&str, _>(0).ok().flatten().map(|s| s.to_string()))
            .collect();

        let table_comment = if let Ok(stream) = c
            .query(
                "SELECT CAST(ep.value AS NVARCHAR(4000)) \
                 FROM sys.objects o \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 JOIN sys.extended_properties ep \
                   ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = N'MS_Description' \
                 WHERE s.name = @P1 AND o.name = @P2",
                &[&schema, &tbl],
            )
            .await
        {
            stream
                .into_first_result()
                .await
                .ok()
                .and_then(|rows| rows.first().and_then(|r| r.try_get::<&str, _>(0).ok().flatten()).map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        let col_rows = c
            .query(
                "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT, \
                 CAST(COLUMNPROPERTY(OBJECT_ID(QUOTENAME(@P1) + N'.' + QUOTENAME(@P2)), COLUMN_NAME, 'IsIdentity') AS INT) \
                 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @P1 AND TABLE_NAME = @P2 ORDER BY ORDINAL_POSITION",
                &[&schema, &tbl],
            )
            .await?
            .into_first_result()
            .await?;

        let mut comment_map: HashMap<String, String> = HashMap::new();
        if let Ok(stream) = c
            .query(
                "SELECT CAST(c.name AS NVARCHAR(256)), \
                        CAST(ep.value AS NVARCHAR(4000)) \
                 FROM sys.columns c \
                 JOIN sys.objects o ON c.object_id = o.object_id \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 JOIN sys.extended_properties ep \
                   ON ep.major_id = c.object_id \
                  AND ep.minor_id = c.column_id \
                  AND ep.class = 1 \
                  AND ep.name = N'MS_Description' \
                 WHERE s.name = @P1 AND o.name = @P2",
                &[&schema, &tbl],
            )
            .await
        {
            if let Ok(ep_rows) = stream.into_first_result().await {
                for r in ep_rows {
                    if let (Some(col_name), Some(val)) = (
                        r.try_get::<&str, _>(0).ok().flatten(),
                        r.try_get::<&str, _>(1).ok().flatten(),
                    ) {
                        let trimmed = val.trim();
                        if !trimmed.is_empty() {
                            comment_map.insert(col_name.to_string(), trimmed.to_string());
                        }
                    }
                }
            }
        }

        let columns: Vec<ColumnDef> = col_rows
            .into_iter()
            .filter_map(|r| {
                let name = r.try_get::<&str, _>(0).ok()??.to_string();
                let data_type = r.try_get::<&str, _>(1).ok()??.to_uppercase();
                let max_len = r.try_get::<i32, _>(2).ok().flatten();
                let nullable = r
                    .try_get::<&str, _>(3)
                    .ok()
                    .flatten()
                    .map(|s| s.eq_ignore_ascii_case("YES"))
                    .unwrap_or(true);
                let def = r.try_get::<&str, _>(4).ok().flatten().map(|s| s.to_string());
                let auto_increment = r.try_get::<i32, _>(5).ok().flatten() == Some(1);
                let is_pk = pk_set.contains(&name);
                let comment = comment_map
                    .get(&name)
                    .or_else(|| {
                        comment_map
                            .iter()
                            .find(|(k, _)| k.eq_ignore_ascii_case(&name))
                            .map(|(_, v)| v)
                    })
                    .cloned();
                Some(ColumnDef {
                    name,
                    data_type,
                    length: max_len.map(|n| if n < 0 { "MAX".into() } else { n.to_string() }),
                    nullable,
                    is_primary_key: is_pk,
                    auto_increment,
                    default_value: def,
                    comment,
                })
            })
            .collect();

        let mut indexes: Vec<IndexDef> = Vec::new();
        if let Ok(stream) = c
            .query(
                "SELECT CAST(i.name AS NVARCHAR(256)), \
                        CAST(i.is_unique AS BIT), \
                        CAST(i.type_desc AS NVARCHAR(64)), \
                        CAST(c.name AS NVARCHAR(256)) \
                 FROM sys.indexes i \
                 JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id \
                 JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id \
                 JOIN sys.objects o ON i.object_id = o.object_id \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 WHERE s.name = @P1 AND o.name = @P2 AND i.name IS NOT NULL AND ic.is_included_column = 0 \
                 ORDER BY i.index_id, ic.key_ordinal",
                &[&schema, &tbl],
            )
            .await
        {
            if let Ok(idx_rows) = stream.into_first_result().await {
                for r in idx_rows {
                    let Some(idx_name) = r.try_get::<&str, _>(0).ok().flatten() else {
                        continue;
                    };
                    let is_unique = r.try_get::<bool, _>(1).ok().flatten().unwrap_or(false);
                    let method = r
                        .try_get::<&str, _>(2)
                        .ok()
                        .flatten()
                        .unwrap_or("NONCLUSTERED")
                        .to_string();
                    let Some(col_name) = r.try_get::<&str, _>(3).ok().flatten() else {
                        continue;
                    };
                    if let Some(existing) = indexes.iter_mut().find(|ix| ix.name == idx_name) {
                        existing.columns.push(col_name.to_string());
                    } else {
                        indexes.push(IndexDef {
                            name: idx_name.to_string(),
                            columns: vec![col_name.to_string()],
                            is_unique,
                            method,
                        });
                    }
                }
            }
        }

        let mut foreign_keys: Vec<ForeignKeyDef> = Vec::new();
        if let Ok(stream) = c
            .query(
                "SELECT CAST(fk.name AS NVARCHAR(256)), \
                        CAST(pc.name AS NVARCHAR(256)), \
                        CAST(rs.name + N'.' + rt.name AS NVARCHAR(512)), \
                        CAST(rc.name AS NVARCHAR(256)), \
                        CAST(fk.delete_referential_action_desc AS NVARCHAR(64)), \
                        CAST(fk.update_referential_action_desc AS NVARCHAR(64)) \
                 FROM sys.foreign_keys fk \
                 JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
                 JOIN sys.objects pt ON fk.parent_object_id = pt.object_id \
                 JOIN sys.schemas ps ON pt.schema_id = ps.schema_id \
                 JOIN sys.columns pc ON fkc.parent_object_id = pc.object_id AND fkc.parent_column_id = pc.column_id \
                 JOIN sys.objects rt ON fkc.referenced_object_id = rt.object_id \
                 JOIN sys.schemas rs ON rt.schema_id = rs.schema_id \
                 JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id \
                 WHERE ps.name = @P1 AND pt.name = @P2 \
                 ORDER BY fk.name, fkc.constraint_column_id",
                &[&schema, &tbl],
            )
            .await
        {
            if let Ok(fk_rows) = stream.into_first_result().await {
                for r in fk_rows {
                    let (Some(fk_name), Some(col_name), Some(ref_tbl), Some(ref_col)) = (
                        r.try_get::<&str, _>(0).ok().flatten(),
                        r.try_get::<&str, _>(1).ok().flatten(),
                        r.try_get::<&str, _>(2).ok().flatten(),
                        r.try_get::<&str, _>(3).ok().flatten(),
                    ) else {
                        continue;
                    };
                    let on_delete = r
                        .try_get::<&str, _>(4)
                        .ok()
                        .flatten()
                        .map(|s| s.replace('_', " "))
                        .filter(|s| !s.is_empty());
                    let on_update = r
                        .try_get::<&str, _>(5)
                        .ok()
                        .flatten()
                        .map(|s| s.replace('_', " "))
                        .filter(|s| !s.is_empty());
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
                            on_update,
                        });
                    }
                }
            }
        }

        let ddl = generate_create_table_sql_ext(
            DbDriver::Mssql,
            table_name,
            &columns,
            &indexes,
            &foreign_keys,
            table_comment.as_deref(),
        );
        Ok(TableSchema {
            database: target_db.unwrap_or("master").to_string(),
            table_name: table_name.to_string(),
            columns,
            indexes,
            ddl,
            table_comment,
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

        let qtable = quote_ident(DbDriver::Mssql, &req.table_name);
        let where_sql = req
            .where_clause
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|w| format!(" WHERE {w}"))
            .unwrap_or_default();

        let mut c = self.client.lock().await;
        if let Some(db) = self.resolve_db(req.database.as_deref()) {
            Self::use_db(&mut c, db).await?;
        }
        let (schema_part, table_only) = self.split_schema_table(&req.table_name);
        let mut fast_total: Option<i64> = None;
        if where_sql.is_empty() {
            if let Ok(stream) = c
                .query(
                    "SELECT CAST(SUM(p.rows) AS BIGINT) \
                     FROM sys.partitions p \
                     JOIN sys.objects o ON p.object_id = o.object_id \
                     JOIN sys.schemas s ON o.schema_id = s.schema_id \
                     WHERE s.name = @P1 AND o.name = @P2 AND o.type = 'U' AND p.index_id IN (0, 1)",
                    &[&schema_part, &table_only],
                )
                .await
            {
                if let Ok(rows) = stream.into_first_result().await {
                    fast_total = rows.first().and_then(|r| r.try_get::<i64, _>(0).ok().flatten());
                }
            }
        }
        let total = match fast_total {
            Some(n) => n.max(0) as u64,
            None => {
                let count_rows = c
                    .query(format!("SELECT CAST(COUNT(*) AS BIGINT) FROM {qtable}{where_sql}"), &[])
                    .await?
                    .into_first_result()
                    .await?;
                count_rows
                    .first()
                    .and_then(|r| r.try_get::<i64, _>(0).ok().flatten())
                    .unwrap_or(0)
                    .max(0) as u64
            }
        };

        let order_sql = if let Some(sc) = req.sort_column.as_deref().filter(|s| !s.is_empty()) {
            let dir = if req.sort_dir.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                "DESC"
            } else {
                "ASC"
            };
            format!(" ORDER BY {} {dir}", quote_ident(DbDriver::Mssql, sc))
        } else {
            " ORDER BY (SELECT NULL)".to_string()
        };

        let page = req.page.max(1);
        let page_size = req.page_size.clamp(1, 1000);
        let offset = (page - 1) * page_size;
        let query_sql = format!(
            "SELECT * FROM {qtable}{where_sql}{order_sql} OFFSET {offset} ROWS FETCH NEXT {page_size} ROWS ONLY"
        );
        let rows = c.query(query_sql, &[]).await?.into_first_result().await?;
        let elapsed = start.elapsed().as_millis() as u64;

        let mut res = mssql_rows_to_result(rows, &pk_set, elapsed, Some(total), Vec::new());
        if res.columns.is_empty() {
            res.columns = schema
                .columns
                .into_iter()
                .map(|col| QueryColumnMeta {
                    name: col.name,
                    data_type: col.data_type,
                    is_primary_key: col.is_primary_key,
                })
                .collect();
        }
        Ok(res)
    }

    fn driver_kind(&self) -> DbDriver {
        DbDriver::Mssql
    }

    async fn apply_mutations(
        &self,
        database: Option<&str>,
        table_name: &str,
        mutations: &[RowMutation],
    ) -> Result<u64> {
        let qtable = quote_ident(DbDriver::Mssql, table_name);
        let mut c = self.client.lock().await;
        if let Some(db) = self.resolve_db(database) {
            Self::use_db(&mut c, db).await?;
        }
        c.execute("BEGIN TRANSACTION", &[]).await?;
        let mut affected = 0u64;
        for m in mutations {
            let sql = build_mutation_sql(DbDriver::Mssql, &qtable, m)?;
            match c.execute(sql, &[]).await {
                Ok(done) => affected += done.total(),
                Err(e) => {
                    let _ = c.execute("ROLLBACK TRANSACTION", &[]).await;
                    return Err(e.into());
                }
            }
        }
        c.execute("COMMIT TRANSACTION", &[]).await?;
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
        let mut c = self.client.lock().await;
        if let Some(db) = self.resolve_db(database) {
            Self::use_db(&mut c, db).await?;
        }
        c.execute("BEGIN TRANSACTION", &[]).await?;
        let mut affected = 0u64;
        for (idx, stmt) in statements.iter().enumerate() {
            match c.execute(stmt.as_str(), &[]).await {
                Ok(done) => affected += done.total(),
                Err(e) => {
                    let _ = c.execute("ROLLBACK TRANSACTION", &[]).await;
                    return Err(anyhow::anyhow!("第 {} 批写入失败（已回滚）: {e}", idx + 1));
                }
            }
        }
        c.execute("COMMIT TRANSACTION", &[]).await?;
        Ok(affected)
    }

    async fn stream_query(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<Arc<AtomicBool>>,
        sink: &mut (dyn RowStreamSink + Send),
    ) -> Result<usize> {
        let mut c = self.client.lock().await;
        if let Some(db) = self.resolve_db(database) {
            Self::use_db(&mut c, db).await?;
        }
        let mut stream = c.query(sql, &[]).await?;
        let mut sent_cols = false;
        let mut count = 0usize;
        while let Some(item) = stream.try_next().await? {
            if let Some(flag) = cancel.as_deref() {
                if flag.load(Ordering::Relaxed) {
                    anyhow::bail!("已取消导出任务");
                }
            }
            match item {
                QueryItem::Metadata(meta) => {
                    if !sent_cols {
                        let cols = meta
                            .columns()
                            .iter()
                            .map(|col| QueryColumnMeta {
                                name: col.name().to_string(),
                                data_type: format!("{:?}", col.column_type()),
                                is_primary_key: false,
                            })
                            .collect();
                        sink.on_columns(cols)?;
                        sent_cols = true;
                    }
                }
                QueryItem::Row(row) => {
                    if !sent_cols {
                        let cols = row
                            .columns()
                            .iter()
                            .map(|col| QueryColumnMeta {
                                name: col.name().to_string(),
                                data_type: format!("{:?}", col.column_type()),
                                is_primary_key: false,
                            })
                            .collect();
                        sink.on_columns(cols)?;
                        sent_cols = true;
                    }
                    let mut vals = Vec::with_capacity(row.len());
                    for (idx, (_, col_data)) in row.cells().enumerate() {
                        vals.push(decode_mssql_cell(&row, idx, col_data));
                    }
                    sink.on_row(vals)?;
                    count += 1;
                }
            }
        }
        Ok(count)
    }

    async fn estimate_table_rows(&self, database: Option<&str>, table_name: &str) -> Option<u64> {
        let mut c = self.client.lock().await;
        if let Some(db) = self.resolve_db(database) {
            Self::use_db(&mut c, db).await.ok()?;
        }
        let (schema_part, table_only) = self.split_schema_table(table_name);
        if let Ok(stream) = c
            .query(
                "SELECT CAST(SUM(p.rows) AS BIGINT) \
                 FROM sys.partitions p \
                 JOIN sys.objects o ON p.object_id = o.object_id \
                 JOIN sys.schemas s ON o.schema_id = s.schema_id \
                 WHERE s.name = @P1 AND o.name = @P2 AND o.type = 'U' AND p.index_id IN (0, 1)",
                &[&schema_part, &table_only],
            )
            .await
        {
            if let Ok(rows) = stream.into_first_result().await {
                if let Some(n) = rows.first().and_then(|r| r.try_get::<i64, _>(0).ok().flatten()) {
                    if n > 0 {
                        return Some(n as u64);
                    }
                }
            }
        }
        let qtable = quote_table_name(DbDriver::Mssql, None, table_name);
        let count_rows = c
            .query(format!("SELECT CAST(COUNT(*) AS BIGINT) FROM {qtable}"), &[])
            .await
            .ok()?
            .into_first_result()
            .await
            .ok()?;
        count_rows
            .first()
            .and_then(|r| r.try_get::<i64, _>(0).ok().flatten())
            .map(|n| n.max(0) as u64)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResult> {
        self.execute_sql_inner(database, sql, None).await
    }

    async fn execute_sql_cancellable(
        &self,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        self.execute_sql_inner(database, sql, cancel).await
    }

    async fn execute_sql_in_session(
        &self,
        session_id: &str,
        database: Option<&str>,
        sql: &str,
        cancel: Option<QueryCancelContext>,
    ) -> Result<QueryResult> {
        let session_arc = self.get_or_create_pinned_session(session_id).await?;
        let mut guard = session_arc.lock().await;

        if guard.client.query("SELECT 1", &[]).await.is_err() {
            let (new_client, _) = Self::open_client(&self.cfg, self.tunnel_port)
                .await
                .context("重新建立 SQL Server 标签页会话连接失败")?;
            guard.client = new_client;
            guard.last_requested_db = None;
        }

        let target_db = self.resolve_db(database).map(|s| s.to_string());
        if let Some(db) = target_db.as_deref() {
            if guard.last_requested_db.as_deref() != Some(db) {
                Self::use_db(&mut guard.client, db).await?;
                guard.last_requested_db = Some(db.to_string());
            }
        }

        self.execute_sql_on_client(&mut guard.client, database, sql, cancel, false, false)
            .await
    }

    async fn close_sql_session(&self, session_id: &str) {
        let removed = self.pinned_sessions.write().await.remove(session_id);
        if let Some(arc) = removed {
            if let Ok(mutex) = Arc::try_unwrap(arc) {
                let _ = mutex.into_inner().client.close().await;
            }
        }
    }

    async fn apply_ddl(&self, database: Option<&str>, ddl_sql: &str) -> Result<u64> {
        let stmts = split_sql_statements(ddl_sql);
        let is_db_ddl = stmts.iter().any(|stmt| {
            let mut words = stmt.split_whitespace();
            matches!(
                (words.next(), words.next()),
                (Some(a), Some(b))
                    if (a.eq_ignore_ascii_case("CREATE") || a.eq_ignore_ascii_case("DROP"))
                        && b.eq_ignore_ascii_case("DATABASE")
            )
        });

        let mut c = self.client.lock().await;
        if is_db_ddl {
            let _ = Self::use_db(&mut c, "master").await;
        } else if let Some(db) = self.resolve_db(database) {
            Self::use_db(&mut c, db).await?;
        }

        let mut affected = 0u64;
        for stmt in stmts {
            let done = c.execute(stmt.as_str(), &[]).await?;
            affected += done.total();
        }
        Ok(affected)
    }

    async fn get_object_definition(
        &self,
        database: Option<&str>,
        object_kind: &str,
        object_name: &str,
    ) -> Result<String> {
        let target_db = self.resolve_db(database);
        let (schema, obj) = self.split_schema_table(object_name);
        let full_name = format!(
            "{}.{}",
            quote_ident(DbDriver::Mssql, schema),
            quote_ident(DbDriver::Mssql, obj)
        );
        let mut c = self.client.lock().await;
        if let Some(db) = target_db {
            Self::use_db(&mut c, db).await?;
        }
        let rows = c
            .query(
                "SELECT CAST(OBJECT_DEFINITION(OBJECT_ID(@P1)) AS NVARCHAR(MAX))",
                &[&full_name],
            )
            .await?
            .into_first_result()
            .await?;
        let def = rows
            .first()
            .and_then(|r| r.try_get::<&str, _>(0).ok().flatten())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        def.ok_or_else(|| {
            anyhow::anyhow!("未找到 {object_kind} {object_name} 的定义或当前账号无 VIEW DEFINITION 权限")
        })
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
                let _ = mutex.into_inner().client.close().await;
            }
        }
    }
}
