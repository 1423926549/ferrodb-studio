use crate::ddl::{
    generate_alter_ddl_ext, generate_create_table_sql_ext,
};
use crate::drivers::mongodb_driver::MongoDriver;
use crate::drivers::mssql::MssqlDriver;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::oracle::OracleDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::redis_driver::RedisDriver;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{
    has_explicit_top_level_row_limit, split_sql_statements, try_wrap_paginated_select,
    QueryCancelContext, SqlDatabaseDriver,
};
use crate::models::{
    ApplyDdlRequest, BatchMutationRequest, CancelQueryResult, ConnectionConfig, ConnectionInput,
    CopyTableRequest, CopyTableResult, CsvPreviewRequest, CsvPreviewResult, DbDriver,
    DdlPreviewRequest, ExecuteSqlRequest, ExportRequest, ExportResult, ExportResultSetRequest,
    ImportRequest, ImportResult, MongoCollectionRequest, MongoCommandRequest, MongoCommandResult,
    MongoDeleteRequest, MongoFindRequest, MongoFindResult, MongoIndexInfo, MongoInsertRequest,
    MongoUpdateRequest, ObjectTree, PageQueryRequest, QueryHistoryEntry, QueryResult,
    RedisCommandResult, RedisKeyDetail, RedisSaveKeyRequest, RedisScanPage, TableObject,
    TableSchema, TestConnectionResult,
};
use crate::ssh_tunnel::ActiveTunnel;
use crate::storage::AppStorage;
use crate::transfer::{
    preview_csv_import as run_csv_preview, run_copy_table_with_progress, run_export_result_set,
    run_export_with_progress, run_import_with_progress, ProgressCallback,
};
use chrono::Utc;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{Emitter, State};
use tokio::sync::RwLock;
use uuid::Uuid;

pub enum DriverHandle {
    Sql(Arc<dyn SqlDatabaseDriver>),
    Redis(Arc<RedisDriver>),
    Mongo(Arc<MongoDriver>),
}

pub struct ActiveSession {
    pub config: ConnectionConfig,
    pub handle: DriverHandle,
    pub tunnel: Option<ActiveTunnel>,
}

#[derive(Clone)]
pub struct ActiveQueryState {
    pub cancel: QueryCancelContext,
    pub db_cancelled: Arc<AtomicBool>,
    pub driver: DbDriver,
}

pub struct AppState {
    pub storage: Arc<AppStorage>,
    pub sessions: Arc<RwLock<HashMap<String, ActiveSession>>>,
    pub active_queries: Arc<RwLock<HashMap<String, ActiveQueryState>>>,
    pub active_transfers: Arc<RwLock<HashMap<String, Arc<AtomicBool>>>>,
}

async fn establish_driver(
    cfg: &ConnectionConfig,
    data_dir: &Path,
) -> anyhow::Result<(DriverHandle, Option<ActiveTunnel>)> {
    if cfg.driver == DbDriver::Sqlite {
        let drv = SqliteDriver::connect(cfg).await?;
        return Ok((DriverHandle::Sql(Arc::new(drv)), None));
    }

    let tunnel = if let Some(ssh) = &cfg.ssh {
        if ssh.enabled {
            let remote_host = cfg
                .host
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("127.0.0.1");
            let default_port = match cfg.driver {
                DbDriver::Mysql => 3306,
                DbDriver::Postgres => 5432,
                DbDriver::Redis => 6379,
                DbDriver::Mssql => 1433,
                DbDriver::Oracle => 1521,
                DbDriver::Mongodb => 27017,
                DbDriver::Sqlite => 0,
            };
            let remote_port = cfg.port.unwrap_or(default_port);
            let known_hosts_path = data_dir.join("ssh_known_hosts.json");
            Some(ActiveTunnel::start(ssh, remote_host, remote_port, &known_hosts_path).await?)
        } else {
            None
        }
    } else {
        None
    };

    let t_port = tunnel.as_ref().map(|t| t.local_port);

    let res: anyhow::Result<DriverHandle> = match cfg.driver {
        DbDriver::Mysql => MysqlDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Postgres => PostgresDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Mssql => MssqlDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Oracle => OracleDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Sql(Arc::new(d))),
        DbDriver::Redis => RedisDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Redis(Arc::new(d))),
        DbDriver::Mongodb => MongoDriver::connect(cfg, t_port)
            .await
            .map(|d| DriverHandle::Mongo(Arc::new(d))),
        DbDriver::Sqlite => unreachable!(),
    };

    match res {
        Ok(handle) => Ok((handle, tunnel)),
        Err(e) => {
            if let Some(t) = tunnel {
                t.close();
            }
            Err(e)
        }
    }
}

async fn get_sql_driver(state: &AppState, conn_id: &str) -> Result<Arc<dyn SqlDatabaseDriver>, String> {
    let sessions = state.sessions.read().await;
    let sess = sessions
        .get(conn_id)
        .ok_or_else(|| "当前连接尚未建立会话，请先点击连接".to_string())?;
    match &sess.handle {
        DriverHandle::Sql(d) => Ok(d.clone()),
        DriverHandle::Redis(_) => Err("Redis 连接不支持关系型 SQL 操作".to_string()),
        DriverHandle::Mongo(_) => Err("MongoDB 连接不支持关系型 SQL 操作".to_string()),
    }
}

async fn get_redis_driver(state: &AppState, conn_id: &str) -> Result<Arc<RedisDriver>, String> {
    let sessions = state.sessions.read().await;
    let sess = sessions
        .get(conn_id)
        .ok_or_else(|| "Redis 连接尚未建立会话，请先点击连接".to_string())?;
    match &sess.handle {
        DriverHandle::Redis(d) => Ok(d.clone()),
        _ => Err("当前连接不是 Redis 引擎".to_string()),
    }
}

async fn get_mongo_driver(state: &AppState, conn_id: &str) -> Result<Arc<MongoDriver>, String> {
    let sessions = state.sessions.read().await;
    let sess = sessions
        .get(conn_id)
        .ok_or_else(|| "MongoDB 连接尚未建立会话，请先点击连接".to_string())?;
    match &sess.handle {
        DriverHandle::Mongo(d) => Ok(d.clone()),
        _ => Err("当前连接不是 MongoDB 引擎".to_string()),
    }
}

#[tauri::command]
pub async fn list_connections(state: State<'_, AppState>) -> Result<Vec<ConnectionConfig>, String> {
    state.storage.list_connections().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_connection(
    state: State<'_, AppState>,
    input: ConnectionInput,
) -> Result<ConnectionConfig, String> {
    state.storage.save_connection(input).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_connection(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    let removed = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(sess) = removed {
        if let DriverHandle::Sql(d) = sess.handle {
            d.close().await;
        }
        if let Some(t) = sess.tunnel {
            t.close();
        }
    }
    state
        .storage
        .delete_connection(&connection_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    input: ConnectionInput,
) -> Result<TestConnectionResult, String> {
    let start = Instant::now();
    let cfg = ConnectionConfig {
        id: input.id.unwrap_or_else(|| "test".to_string()),
        name: input.name,
        group: input.group,
        driver: input.driver,
        env: input.env,
        host: input.host,
        port: input.port,
        database: input.database,
        username: input.username,
        password: input.password,
        file_path: input.file_path,
        use_tls: input.use_tls,
        ssh: input.ssh,
        created_at: Utc::now().to_rfc3339(),
    };

    match establish_driver(&cfg, state.storage.data_dir()).await {
        Ok((handle, tunnel)) => {
            let ver_res = match &handle {
                DriverHandle::Sql(d) => d.test_ping().await,
                DriverHandle::Redis(r) => r.test_ping().await,
                DriverHandle::Mongo(m) => m.test_ping().await,
            };
            if let DriverHandle::Sql(d) = handle {
                d.close().await;
            }
            if let Some(t) = tunnel {
                t.close();
            }
            let ms = start.elapsed().as_millis() as u64;
            match ver_res {
                Ok(ver) => Ok(TestConnectionResult {
                    success: true,
                    latency_ms: ms,
                    server_version: ver.clone(),
                    message: format!("连接成功 · {ver} · 耗时 {ms}ms"),
                }),
                Err(e) => Ok(TestConnectionResult {
                    success: false,
                    latency_ms: ms,
                    server_version: String::new(),
                    message: format!("握手后探活失败: {e}"),
                }),
            }
        }
        Err(e) => Ok(TestConnectionResult {
            success: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: String::new(),
            message: format!("{e:#}"),
        }),
    }
}

#[tauri::command]
pub async fn connect_session(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<ObjectTree, String> {
    let cfg = state
        .storage
        .get_connection(&connection_id)
        .map_err(|e| e.to_string())?;

    // Close existing session if present
    let prev = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(old) = prev {
        if let DriverHandle::Sql(d) = old.handle {
            d.close().await;
        }
        if let Some(t) = old.tunnel {
            t.close();
        }
    }

    let (handle, tunnel) = establish_driver(&cfg, state.storage.data_dir())
        .await
        .map_err(|e| format!("{e:#}"))?;

    let tree = match &handle {
        DriverHandle::Sql(d) => d
            .list_object_tree(&connection_id)
            .await
            .map_err(|e| format!("{e:#}"))?,
        DriverHandle::Redis(d) => d
            .list_databases(&connection_id)
            .await
            .map_err(|e| format!("{e:#}"))?,
        DriverHandle::Mongo(d) => d
            .list_object_tree(&connection_id)
            .await
            .map_err(|e| format!("{e:#}"))?,
    };

    let mut sessions = state.sessions.write().await;
    sessions.insert(
        connection_id,
        ActiveSession {
            config: cfg,
            handle,
            tunnel,
        },
    );

    Ok(tree)
}

#[tauri::command]
pub async fn disconnect_session(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    let removed = {
        let mut sessions = state.sessions.write().await;
        sessions.remove(&connection_id)
    };
    if let Some(sess) = removed {
        if let DriverHandle::Sql(d) = sess.handle {
            d.close().await;
        }
        if let Some(t) = sess.tunnel {
            t.close();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn list_object_tree(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<ObjectTree, String> {
    let sessions = state.sessions.read().await;
    if let Some(sess) = sessions.get(&connection_id) {
        return match &sess.handle {
            DriverHandle::Sql(d) => d
                .list_object_tree(&connection_id)
                .await
                .map_err(|e| format!("{e:#}")),
            DriverHandle::Redis(d) => d
                .list_databases(&connection_id)
                .await
                .map_err(|e| format!("{e:#}")),
            DriverHandle::Mongo(d) => d
                .list_object_tree(&connection_id)
                .await
                .map_err(|e| format!("{e:#}")),
        };
    }
    drop(sessions);
    connect_session(state, connection_id).await
}

#[tauri::command]
pub async fn list_database_tables(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<Vec<TableObject>, String> {
    let handle = {
        let sessions = state.sessions.read().await;
        let sess = sessions
            .get(&connection_id)
            .ok_or_else(|| "当前连接尚未建立会话，请先点击连接".to_string())?;
        match &sess.handle {
            DriverHandle::Sql(d) => DriverHandle::Sql(d.clone()),
            DriverHandle::Redis(d) => DriverHandle::Redis(d.clone()),
            DriverHandle::Mongo(d) => DriverHandle::Mongo(d.clone()),
        }
    };
    match handle {
        DriverHandle::Sql(d) => d
            .list_database_tables(&database)
            .await
            .map_err(|e| format!("{e:#}")),
        DriverHandle::Mongo(d) => d
            .list_collections(&database)
            .await
            .map_err(|e| format!("{e:#}")),
        DriverHandle::Redis(_) => Ok(Vec::new()),
    }
}

#[tauri::command]
pub async fn fetch_table_page(
    state: State<'_, AppState>,
    req: PageQueryRequest,
) -> Result<QueryResult, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    let query_id = req
        .query_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let cancel_ctx = QueryCancelContext::new();
    let db_cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut aq = state.active_queries.write().await;
        aq.insert(
            query_id.clone(),
            ActiveQueryState {
                cancel: cancel_ctx.clone(),
                db_cancelled: db_cancelled.clone(),
                driver: drv.driver_kind(),
            },
        );
    }

    let cancel_wait = cancel_ctx.clone();
    let res = tokio::select! {
        biased;
        _ = cancel_wait.wait_cancelled() => Err(anyhow::anyhow!("查询已取消")),
        out = drv.fetch_table_page_cancellable(&req, Some(cancel_ctx.clone())) => out,
    };

    {
        let mut aq = state.active_queries.write().await;
        aq.remove(&query_id);
    }

    if cancel_ctx.is_cancelled() {
        if db_cancelled.load(Ordering::SeqCst) {
            Err("查询已在数据库服务端取消".to_string())
        } else {
            Err("已停止等待查询结果（当前连接引擎未确认服务端终止）".to_string())
        }
    } else {
        res.map_err(|e| format!("{e:#}"))
    }
}

#[tauri::command]
pub async fn get_table_schema(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    table_name: String,
) -> Result<TableSchema, String> {
    let drv = get_sql_driver(&state, &connection_id).await?;
    drv.get_table_schema(database.as_deref(), &table_name)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn get_object_definition(
    state: State<'_, AppState>,
    connection_id: String,
    database: Option<String>,
    object_kind: String,
    object_name: String,
) -> Result<String, String> {
    let drv = get_sql_driver(&state, &connection_id).await?;
    drv.get_object_definition(database.as_deref(), &object_kind, &object_name)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn apply_table_mutations(
    state: State<'_, AppState>,
    req: BatchMutationRequest,
) -> Result<u64, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    drv.apply_mutations(req.database.as_deref(), &req.table_name, &req.mutations)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn execute_sql(
    state: State<'_, AppState>,
    req: ExecuteSqlRequest,
) -> Result<QueryResult, String> {
    let conn_meta = {
        let sessions = state.sessions.read().await;
        sessions.get(&req.connection_id).map(|s| (s.config.name.clone(), s.config.driver))
    }
    .ok_or_else(|| "当前连接尚未建立会话，请先点击连接".to_string())?;

    let drv = get_sql_driver(&state, &req.connection_id).await?;
    let query_id = req
        .query_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let requested_page = req.page.unwrap_or(1).max(1);
    let requested_page_size = req.page_size.filter(|&ps| ps > 0);
    let (effective_sql, is_paginated_query, max_rows_cap) = match requested_page_size {
        Some(ps) => {
            if let Some(paginated_sql) =
                try_wrap_paginated_select(conn_meta.1, &req.sql, requested_page, ps)
            {
                (paginated_sql, true, Some((ps as usize) + 1))
            } else {
                let stmts = split_sql_statements(&req.sql);
                let has_explicit_limit = stmts.len() == 1
                    && has_explicit_top_level_row_limit(conn_meta.1, &stmts[0]);
                let cap = if has_explicit_limit {
                    (ps as usize).max(50_000)
                } else {
                    ps as usize
                };
                (req.sql.clone(), false, Some(cap))
            }
        }
        None => (req.sql.clone(), false, None),
    };

    let cancel_ctx = QueryCancelContext::new().with_max_rows(max_rows_cap);
    let db_cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut aq = state.active_queries.write().await;
        aq.insert(
            query_id.clone(),
            ActiveQueryState {
                cancel: cancel_ctx.clone(),
                db_cancelled: db_cancelled.clone(),
                driver: conn_meta.1,
            },
        );
    }

    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let start = Instant::now();
    let cancel_wait = cancel_ctx.clone();
    let res = tokio::select! {
        biased;
        _ = cancel_wait.wait_cancelled() => Err(anyhow::anyhow!("查询已取消")),
        out = async {
            if let Some(sid) = session_id.as_deref() {
                drv.execute_sql_in_session(
                    sid,
                    req.database.as_deref(),
                    &effective_sql,
                    Some(cancel_ctx.clone()),
                )
                .await
            } else {
                drv.execute_sql_cancellable(
                    req.database.as_deref(),
                    &effective_sql,
                    Some(cancel_ctx.clone()),
                )
                .await
            }
        } => out,
    };

    {
        let mut aq = state.active_queries.write().await;
        aq.remove(&query_id);
    }

    let was_cancelled = cancel_ctx.is_cancelled();
    if was_cancelled {
        if let Some(sid) = session_id.as_deref() {
            drv.close_sql_session(sid).await;
        }
    }
    let was_db_cancelled = db_cancelled.load(Ordering::SeqCst);
    let final_res = if was_cancelled {
        if was_db_cancelled {
            Err("查询已在数据库服务端取消".to_string())
        } else {
            Err("已停止等待查询结果（当前连接引擎未确认服务端终止）".to_string())
        }
    } else {
        res.map(|mut qr| {
            if is_paginated_query {
                if let Some(ps) = requested_page_size {
                    let has_more = qr.rows.len() > ps as usize || qr.truncated;
                    if qr.rows.len() > ps as usize {
                        qr.rows.truncate(ps as usize);
                    }
                    if let Some(first_stmt) = qr.statement_results.first_mut() {
                        if first_stmt.rows.len() > ps as usize {
                            first_stmt.rows.truncate(ps as usize);
                        }
                        first_stmt.has_more = has_more;
                        first_stmt.truncated = false;
                        first_stmt.affected_rows = first_stmt.rows.len() as u64;
                        first_stmt.message = format!(
                            "第 {requested_page} 页 · 返回 {} 行{}",
                            first_stmt.rows.len(),
                            if has_more { "（还有更多数据）" } else { "" }
                        );
                    }
                    qr.paginated = true;
                    qr.page = Some(requested_page);
                    qr.page_size = Some(ps);
                    qr.has_more = has_more;
                    qr.truncated = false;
                    qr.affected_rows = qr.rows.len() as u64;
                    qr.message = format!(
                        "第 {requested_page} 页 · 返回 {} 行{}",
                        qr.rows.len(),
                        if has_more { "（还有更多数据）" } else { "" }
                    );
                }
            }
            qr
        })
        .map_err(|e| format!("{e:#}"))
    };

    let entry = match &final_res {
        Ok(qr) => QueryHistoryEntry {
            id: Uuid::new_v4().to_string(),
            connection_id: req.connection_id.clone(),
            connection_name: conn_meta.0,
            driver: conn_meta.1,
            database: req.database.clone(),
            sql: req.sql.clone(),
            execution_ms: qr.execution_ms,
            row_count: qr.rows.len(),
            success: true,
            error: None,
            executed_at: Utc::now().to_rfc3339(),
        },
        Err(err_msg) => QueryHistoryEntry {
            id: Uuid::new_v4().to_string(),
            connection_id: req.connection_id.clone(),
            connection_name: conn_meta.0,
            driver: conn_meta.1,
            database: req.database.clone(),
            sql: req.sql.clone(),
            execution_ms: start.elapsed().as_millis() as u64,
            row_count: 0,
            success: false,
            error: Some(err_msg.clone()),
            executed_at: Utc::now().to_rfc3339(),
        },
    };
    let _ = state.storage.append_history(entry);

    final_res
}

#[tauri::command]
pub async fn close_query_session(
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
) -> Result<(), String> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Ok(());
    }
    let drv = {
        let sessions = state.sessions.read().await;
        sessions.get(&connection_id).and_then(|sess| match &sess.handle {
            DriverHandle::Sql(d) => Some(d.clone()),
            _ => None,
        })
    };
    if let Some(d) = drv {
        d.close_sql_session(sid).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_query(
    state: State<'_, AppState>,
    query_id: String,
) -> Result<CancelQueryResult, String> {
    let entry = {
        let aq = state.active_queries.read().await;
        aq.get(&query_id).cloned()
    };

    let Some(active) = entry else {
        return Ok(CancelQueryResult {
            found: false,
            db_cancelled: false,
            status: "not_found".to_string(),
            message: "查询已完成或不存在".to_string(),
        });
    };

    let server_handle = active.cancel.server_handle.lock().await.clone();
    let db_cancelled = if let Some(handle) = server_handle {
        handle.cancel_on_server().await.unwrap_or(false)
    } else {
        false
    };
    if db_cancelled {
        active.db_cancelled.store(true, Ordering::SeqCst);
    }
    active.cancel.trigger_cancel();

    if db_cancelled {
        Ok(CancelQueryResult {
            found: true,
            db_cancelled: true,
            status: "db_cancelled".to_string(),
            message: format!("数据库已取消查询 ({})", active.driver.as_str().to_uppercase()),
        })
    } else {
        Ok(CancelQueryResult {
            found: true,
            db_cancelled: false,
            status: "wait_stopped".to_string(),
            message: "已停止界面等待（未确认数据库服务端终止）".to_string(),
        })
    }
}

#[tauri::command]
pub async fn get_query_history(state: State<'_, AppState>) -> Result<Vec<QueryHistoryEntry>, String> {
    state.storage.list_history().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_query_history(state: State<'_, AppState>) -> Result<(), String> {
    state.storage.clear_history().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn generate_ddl_preview(req: DdlPreviewRequest) -> Result<String, String> {
    if req.is_new_table {
        Ok(generate_create_table_sql_ext(
            req.driver,
            &req.table_name,
            &req.desired_columns,
            &req.desired_indexes,
            &req.desired_foreign_keys,
            req.desired_table_comment.as_deref(),
        ))
    } else {
        Ok(generate_alter_ddl_ext(
            req.driver,
            &req.table_name,
            &req.original_columns,
            &req.desired_columns,
            &req.original_indexes,
            &req.desired_indexes,
            &req.original_foreign_keys,
            &req.desired_foreign_keys,
            req.original_table_comment.as_deref(),
            req.desired_table_comment.as_deref(),
        ))
    }
}

#[tauri::command]
pub async fn apply_ddl(state: State<'_, AppState>, req: ApplyDdlRequest) -> Result<u64, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    drv.apply_ddl(req.database.as_deref(), &req.ddl_sql)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn create_sqlite_database(file_path: String) -> Result<String, String> {
    SqliteDriver::create_database_file(&file_path)
        .await
        .map_err(|e| format!("{e:#}"))?;
    Ok(file_path)
}

#[tauri::command]
pub async fn redis_scan_keys(
    state: State<'_, AppState>,
    connection_id: String,
    pattern: String,
    count: Option<usize>,
    cursor: Option<u64>,
    db: Option<i64>,
) -> Result<RedisScanPage, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.scan_keys(&pattern, cursor.unwrap_or(0), count.unwrap_or(150), db)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_get_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    db: Option<i64>,
) -> Result<RedisKeyDetail, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.get_key_detail(&key, db)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_set_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    value: String,
    ttl: Option<i64>,
    db: Option<i64>,
) -> Result<(), String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.set_string_key(&key, &value, ttl, db)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_save_key(
    state: State<'_, AppState>,
    req: RedisSaveKeyRequest,
) -> Result<(), String> {
    let drv = get_redis_driver(&state, &req.connection_id).await?;
    drv.save_key(&req).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_delete_key(
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    db: Option<i64>,
) -> Result<u64, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.delete_key(&key, db)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn redis_exec_command(
    state: State<'_, AppState>,
    connection_id: String,
    command: String,
    db: Option<i64>,
) -> Result<RedisCommandResult, String> {
    let drv = get_redis_driver(&state, &connection_id).await?;
    drv.exec_command(&command, db)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_find_documents(
    state: State<'_, AppState>,
    req: MongoFindRequest,
) -> Result<MongoFindResult, String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.find_documents(
        &req.database,
        &req.collection,
        req.filter_json.as_deref(),
        req.sort_json.as_deref(),
        req.page,
        req.page_size,
    )
    .await
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_insert_document(
    state: State<'_, AppState>,
    req: MongoInsertRequest,
) -> Result<serde_json::Value, String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.insert_document(&req.database, &req.collection, req.document)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_update_document(
    state: State<'_, AppState>,
    req: MongoUpdateRequest,
) -> Result<u64, String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.update_document(&req.database, &req.collection, req.document_id, req.document)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_delete_document(
    state: State<'_, AppState>,
    req: MongoDeleteRequest,
) -> Result<u64, String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.delete_document(&req.database, &req.collection, req.document_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_list_indexes(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
    collection: String,
) -> Result<Vec<MongoIndexInfo>, String> {
    let drv = get_mongo_driver(&state, &connection_id).await?;
    drv.list_indexes(&database, &collection)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_run_command(
    state: State<'_, AppState>,
    req: MongoCommandRequest,
) -> Result<MongoCommandResult, String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.run_command(&req.database, &req.command_json)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_create_collection(
    state: State<'_, AppState>,
    req: MongoCollectionRequest,
) -> Result<(), String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.create_collection(&req.database, &req.collection)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn mongo_drop_collection(
    state: State<'_, AppState>,
    req: MongoCollectionRequest,
) -> Result<(), String> {
    let drv = get_mongo_driver(&state, &req.connection_id).await?;
    drv.drop_collection(&req.database, &req.collection)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn export_data(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    req: ExportRequest,
) -> Result<ExportResult, String> {
    let driver_kind = {
        let sessions = state.sessions.read().await;
        sessions
            .get(&req.connection_id)
            .map(|s| s.config.driver)
            .ok_or_else(|| "当前连接尚未建立会话".to_string())?
    };
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    let task_id = req.task_id.clone().filter(|s| !s.trim().is_empty());
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(tid) = task_id.as_ref() {
        state
            .active_transfers
            .write()
            .await
            .insert(tid.clone(), cancel.clone());
    }
    let progress_cb: Option<ProgressCallback> = task_id.as_ref().map(|_| {
        let app_handle = app.clone();
        Arc::new(move |ev| {
            let _ = app_handle.emit("transfer-progress", ev);
        }) as ProgressCallback
    });

    let res = run_export_with_progress(driver_kind, drv.as_ref(), &req, Some(cancel), progress_cb)
        .await
        .map_err(|e| format!("{e:#}"));

    if let Some(tid) = task_id.as_deref() {
        state.active_transfers.write().await.remove(tid);
    }
    res
}

#[tauri::command]
pub async fn export_result_set(req: ExportResultSetRequest) -> Result<ExportResult, String> {
    run_export_result_set(&req).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn preview_csv_import(
    state: State<'_, AppState>,
    req: CsvPreviewRequest,
) -> Result<CsvPreviewResult, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    run_csv_preview(drv.as_ref(), &req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn import_data(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    req: ImportRequest,
) -> Result<ImportResult, String> {
    let drv = get_sql_driver(&state, &req.connection_id).await?;
    let task_id = req.task_id.clone().filter(|s| !s.trim().is_empty());
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(tid) = task_id.as_ref() {
        state
            .active_transfers
            .write()
            .await
            .insert(tid.clone(), cancel.clone());
    }
    let progress_cb: Option<ProgressCallback> = task_id.as_ref().map(|_| {
        let app_handle = app.clone();
        Arc::new(move |ev| {
            let _ = app_handle.emit("transfer-progress", ev);
        }) as ProgressCallback
    });

    let res = run_import_with_progress(drv.as_ref(), &req, Some(cancel), progress_cb)
        .await
        .map_err(|e| format!("{e:#}"));

    if let Some(tid) = task_id.as_deref() {
        state.active_transfers.write().await.remove(tid);
    }
    res
}

#[tauri::command]
pub async fn copy_table(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    req: CopyTableRequest,
) -> Result<CopyTableResult, String> {
    let source_drv = get_sql_driver(&state, &req.source_connection_id).await?;
    let target_drv = get_sql_driver(&state, &req.target_connection_id).await?;
    let same_connection = req.source_connection_id == req.target_connection_id;
    let target_driver = target_drv.driver_kind();

    let task_id = req.task_id.clone().filter(|s| !s.trim().is_empty());
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_ctx = QueryCancelContext::new();
    let db_cancelled = Arc::new(AtomicBool::new(false));

    if let Some(tid) = task_id.as_ref() {
        state
            .active_transfers
            .write()
            .await
            .insert(tid.clone(), cancel_flag.clone());
        state.active_queries.write().await.insert(
            tid.clone(),
            ActiveQueryState {
                cancel: cancel_ctx.clone(),
                db_cancelled: db_cancelled.clone(),
                driver: target_driver,
            },
        );
    }

    let progress_cb: Option<ProgressCallback> = task_id.as_ref().map(|_| {
        let app_handle = app.clone();
        Arc::new(move |ev| {
            let _ = app_handle.emit("transfer-progress", ev);
        }) as ProgressCallback
    });

    let cancel_wait = cancel_ctx.clone();
    let res = tokio::select! {
        biased;
        _ = cancel_wait.wait_cancelled() => Err(anyhow::anyhow!("已取消复制表")),
        out = run_copy_table_with_progress(
            source_drv,
            target_drv,
            &req,
            same_connection,
            Some(cancel_flag.clone()),
            Some(cancel_ctx.clone()),
            progress_cb,
        ) => out,
    };

    if let Some(tid) = task_id.as_deref() {
        state.active_transfers.write().await.remove(tid);
        state.active_queries.write().await.remove(tid);
    }

    if cancel_ctx.is_cancelled() || cancel_flag.load(Ordering::Relaxed) {
        return Err("已取消复制表".to_string());
    }

    res.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn cancel_transfer(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<bool, String> {
    let transfers = state.active_transfers.read().await;
    if let Some(flag) = transfers.get(&task_id) {
        flag.store(true, Ordering::Relaxed);
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("读取文件失败: {e}"))
}

#[tauri::command]
pub async fn write_text_file(path: String, content: String) -> Result<(), String> {
    crate::storage::write_file_atomic(std::path::Path::new(&path), content.as_bytes())
        .map_err(|e| format!("写入文件失败: {e:#}"))
}

fn validate_external_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("外部链接不能为空".to_string());
    }
    if trimmed.len() > 8192 {
        return Err("外部链接长度超出限制".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("外部链接包含非法空白或控制字符".to_string());
    }
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅支持打开 http/https 外部链接".to_string());
    }
    Ok(trimmed)
}

#[cfg(target_os = "windows")]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    use std::iter::once;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let op: Vec<u16> = std::ffi::OsStr::new("open")
        .encode_wide()
        .chain(once(0))
        .collect();
    let target: Vec<u16> = std::ffi::OsStr::new(url)
        .encode_wide()
        .chain(once(0))
        .collect();

    let res = unsafe {
        ShellExecuteW(
            core::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            core::ptr::null(),
            core::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if res <= 32 {
        return Err(format!("打开系统浏览器失败 (ShellExecuteW 返回 {res})"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_url_in_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let valid_url = validate_external_url(&url)?;
    open_url_in_browser(valid_url)
}

#[cfg(test)]
mod tests {
    use super::validate_external_url;

    #[test]
    fn validates_external_urls_strictly() {
        assert!(validate_external_url(
            "https://github.com/1423926549/ferrodb-studio/issues/new?title=a&body=b&labels=bug"
        )
        .is_ok());
        assert!(validate_external_url("http://8.136.147.17/ferrodb/").is_ok());

        assert!(validate_external_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("   ").is_err());
        assert!(validate_external_url("https://github.com/foo bar").is_err());
        assert!(validate_external_url("https://github.com/foo\r\nbar").is_err());

        let too_long = format!("https://github.com/{}", "a".repeat(8200));
        assert!(validate_external_url(&too_long).is_err());
    }
}
