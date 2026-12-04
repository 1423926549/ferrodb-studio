use crate::ddl::{generate_create_table_sql, generate_create_table_sql_ext, quote_ident, quote_table_name};
use crate::drivers::{
    format_sql_literal, split_sql_statements, QueryCancelContext, RowStreamSink, SqlDatabaseDriver,
};
use crate::models::{
    ColumnDef, CopyTableRequest, CopyTableResult, CsvPreviewRequest, CsvPreviewResult, DbDriver,
    ExportRequest, ExportResult, ExportResultSetRequest, ForeignKeyDef, ImportRequest,
    ImportResult, IndexDef, QueryColumnMeta, TransferFormat, TransferProgressEvent,
};
use anyhow::{Context, Result};
use calamine::{open_workbook_auto, Data as XlsxData, Reader as XlsxReader};
use rust_xlsxwriter::{Format as XlsxFormat, Workbook as XlsxWorkbook, Worksheet as XlsxWorksheet};
use serde::Deserializer;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

pub type ProgressCallback = Arc<dyn Fn(TransferProgressEvent) + Send + Sync>;

const IMPORT_BATCH_SIZE: usize = 500;
const IMPORT_TX_ROWS: usize = 2_000;
const IO_BUFFER_BYTES: usize = 64 * 1024;
const PROGRESS_INTERVAL_MS: u64 = 200;

struct CountingWriter<W: Write> {
    inner: W,
    bytes_written: Arc<AtomicU64>,
}

impl<W: Write> CountingWriter<W> {
    fn new(inner: W, bytes_written: Arc<AtomicU64>) -> Self {
        Self {
            inner,
            bytes_written,
        }
    }
}

impl<W: Write> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        if n > 0 {
            self.bytes_written.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

struct CountingBomReader<R: Read> {
    inner: R,
    bytes_read: Arc<AtomicU64>,
    bom_checked: bool,
    pending_buf: [u8; 3],
    pending_start: usize,
    pending_end: usize,
}

impl<R: Read> CountingBomReader<R> {
    fn new(inner: R, bytes_read: Arc<AtomicU64>) -> Self {
        Self {
            inner,
            bytes_read,
            bom_checked: false,
            pending_buf: [0; 3],
            pending_start: 0,
            pending_end: 0,
        }
    }
}

impl<R: Read> Read for CountingBomReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }

        if !self.bom_checked {
            self.bom_checked = true;
            let mut filled = 0usize;
            while filled < 3 {
                let n = self.inner.read(&mut self.pending_buf[filled..])?;
                if n == 0 {
                    break;
                }
                self.bytes_read.fetch_add(n as u64, Ordering::Relaxed);
                filled += n;
            }
            if filled == 3 && self.pending_buf == [0xEF, 0xBB, 0xBF] {
                self.pending_start = 0;
                self.pending_end = 0;
            } else {
                self.pending_start = 0;
                self.pending_end = filled;
            }
        }

        if self.pending_start < self.pending_end {
            let avail = self.pending_end - self.pending_start;
            let to_copy = avail.min(out.len());
            out[..to_copy].copy_from_slice(
                &self.pending_buf[self.pending_start..self.pending_start + to_copy],
            );
            self.pending_start += to_copy;
            return Ok(to_copy);
        }

        let n = self.inner.read(out)?;
        if n > 0 {
            self.bytes_read.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok(n)
    }
}

fn calc_rows_per_sec(rows: usize, elapsed_ms: u64) -> u64 {
    if rows == 0 {
        return 0;
    }
    let ms = elapsed_ms.max(1);
    ((rows as u128 * 1000) / ms as u128) as u64
}

fn emit_progress(
    cb: Option<&ProgressCallback>,
    task_id: &str,
    mode: &str,
    phase: &str,
    rows_processed: usize,
    total_rows: Option<u64>,
    bytes_processed: Option<u64>,
    total_bytes: Option<u64>,
    elapsed_ms: u64,
    message: impl Into<String>,
) {
    let Some(cb_fn) = cb else {
        return;
    };
    let display_total = total_rows.map(|t| if t > 0 { t.max(rows_processed as u64) } else { t });
    let percent = if phase == "done" {
        Some(100.0)
    } else if let Some(tot) = display_total.filter(|&t| t > 0) {
        let raw = (rows_processed as f64 / tot as f64) * 100.0;
        Some(raw.min(99.9))
    } else if let (Some(done), Some(tot)) = (bytes_processed, total_bytes.filter(|&t| t > 0)) {
        let raw = (done as f64 / tot as f64) * 100.0;
        Some(raw.min(99.9))
    } else {
        None
    };

    cb_fn(TransferProgressEvent {
        task_id: task_id.to_string(),
        mode: mode.to_string(),
        phase: phase.to_string(),
        rows_processed,
        total_rows: display_total,
        bytes_processed,
        total_bytes,
        percent,
        rows_per_sec: calc_rows_per_sec(rows_processed, elapsed_ms),
        elapsed_ms,
        message: message.into(),
    });
}

pub fn write_exported_result(
    driver_kind: DbDriver,
    database: Option<&str>,
    table_name: Option<&str>,
    columns: &[QueryColumnMeta],
    rows: &[Vec<Value>],
    format: TransferFormat,
    output_path: &str,
    json_mode: Option<&str>,
    csv_null_mode: Option<&str>,
    create_table_ddl: Option<&str>,
) -> Result<ExportResult> {
    let mut writer = ExportStreamWriter::create(
        driver_kind,
        database,
        table_name,
        format,
        output_path,
        json_mode,
        csv_null_mode,
        create_table_ddl,
        Some(rows.len() as u64),
        String::new(),
        None,
    )?;
    writer.on_columns(columns.to_vec())?;
    for row in rows {
        writer.on_row(row.clone())?;
    }
    let count = writer.finish(None)?;
    Ok(ExportResult {
        rows_exported: count,
        output_path: output_path.to_string(),
        tables_exported: Some(1),
    })
}

pub fn run_export_result_set(req: &ExportResultSetRequest) -> Result<ExportResult> {
    write_exported_result(
        req.driver,
        req.database.as_deref(),
        req.table_name.as_deref(),
        &req.columns,
        &req.rows,
        req.format,
        &req.output_path,
        req.json_mode.as_deref(),
        req.csv_null_mode.as_deref(),
        None,
    )
}

fn sanitize_sheet_name(raw: &str, used_lower: &mut HashSet<String>) -> String {
    let mut cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
        .collect();
    cleaned = cleaned.trim_matches('\'').trim().to_string();
    if cleaned.is_empty() {
        cleaned = "Sheet".to_string();
    }
    let truncate_chars = |s: &str, max_chars: usize| -> String {
        s.chars().take(max_chars).collect()
    };
    let mut base = truncate_chars(&cleaned, 31);
    if base.is_empty() {
        base = "Sheet".to_string();
    }
    let mut candidate = base.clone();
    let mut seq = 2usize;
    while !used_lower.insert(candidate.to_lowercase()) {
        let suffix = format!("_{seq}");
        let prefix = truncate_chars(&base, 31usize.saturating_sub(suffix.len()));
        candidate = format!("{prefix}{suffix}");
        seq += 1;
    }
    candidate
}

fn write_json_cell_to_xlsx(ws: &mut XlsxWorksheet, row: u32, col: u16, val: &Value) -> Result<()> {
    match val {
        Value::Null => {}
        Value::Bool(b) => {
            ws.write_boolean(row, col, *b)?;
        }
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                // Preserve integers > 2^53 cleanly as string so IDs/snowflakes never lose precision in Excel
                if i.abs() > 9_007_199_254_740_991 {
                    ws.write_string(row, col, i.to_string())?;
                } else {
                    ws.write_number(row, col, i as f64)?;
                }
            } else if let Some(u) = n.as_u64() {
                if u > 9_007_199_254_740_991 {
                    ws.write_string(row, col, u.to_string())?;
                } else {
                    ws.write_number(row, col, u as f64)?;
                }
            } else if let Some(f) = n.as_f64().filter(|f| f.is_finite()) {
                ws.write_number(row, col, f)?;
            } else {
                ws.write_string(row, col, n.to_string())?;
            }
        }
        Value::String(s) => {
            ws.write_string(row, col, s)?;
        }
        other => {
            ws.write_string(row, col, other.to_string())?;
        }
    }
    Ok(())
}

enum ExportWriterBackend {
    Csv {
        writer: csv::Writer<CountingWriter<BufWriter<File>>>,
        null_mode: String,
    },
    JsonObject {
        writer: CountingWriter<BufWriter<File>>,
    },
    JsonRows {
        writer: CountingWriter<BufWriter<File>>,
    },
    Sql {
        writer: CountingWriter<BufWriter<File>>,
        driver_kind: DbDriver,
        qtable: String,
        cols_joined: String,
    },
    Xlsx {
        workbook: Box<XlsxWorkbook>,
        output_path: String,
        header_format: XlsxFormat,
    },
}

struct ExportStreamWriter {
    backend: ExportWriterBackend,
    col_names: Vec<String>,
    columns_written: bool,
    rows_written: usize,
    total_rows: Option<u64>,
    bytes_written: Arc<AtomicU64>,
    start: Instant,
    last_emit: Instant,
    task_id: String,
    progress_cb: Option<ProgressCallback>,
}

impl ExportStreamWriter {
    #[allow(clippy::too_many_arguments)]
    fn create(
        driver_kind: DbDriver,
        database: Option<&str>,
        table_name: Option<&str>,
        format: TransferFormat,
        output_path: &str,
        json_mode: Option<&str>,
        csv_null_mode: Option<&str>,
        create_table_ddl: Option<&str>,
        total_rows: Option<u64>,
        task_id: String,
        progress_cb: Option<ProgressCallback>,
    ) -> Result<Self> {
        if let Some(parent) = Path::new(output_path).parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let bytes_written = Arc::new(AtomicU64::new(0));

        let open_buf = || -> Result<CountingWriter<BufWriter<File>>> {
            let file = File::create(output_path)
                .with_context(|| format!("创建导出文件失败: {output_path}"))?;
            Ok(CountingWriter::new(
                BufWriter::with_capacity(IO_BUFFER_BYTES, file),
                bytes_written.clone(),
            ))
        };

        let backend = match format {
            TransferFormat::Csv => ExportWriterBackend::Csv {
                writer: csv::Writer::from_writer(open_buf()?),
                null_mode: csv_null_mode.unwrap_or("backslash_n").to_string(),
            },
            TransferFormat::Json => {
                let buf = open_buf()?;
                if json_mode.unwrap_or("object") == "rows" {
                    ExportWriterBackend::JsonRows { writer: buf }
                } else {
                    ExportWriterBackend::JsonObject { writer: buf }
                }
            }
            TransferFormat::Sql => {
                let mut writer = open_buf()?;
                if let Some(ddl) = create_table_ddl {
                    writeln!(writer, "{ddl}\n")?;
                }
                let tbl = table_name
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("exported_table");
                ExportWriterBackend::Sql {
                    writer,
                    driver_kind,
                    qtable: quote_table_name(driver_kind, database, tbl),
                    cols_joined: String::new(),
                }
            }
            TransferFormat::Xlsx => ExportWriterBackend::Xlsx {
                workbook: Box::new(XlsxWorkbook::new()),
                output_path: output_path.to_string(),
                header_format: XlsxFormat::new().set_bold(),
            },
        };

        let now = Instant::now();
        Ok(Self {
            backend,
            col_names: Vec::new(),
            columns_written: false,
            rows_written: 0,
            total_rows,
            bytes_written,
            start: now,
            last_emit: now,
            task_id,
            progress_cb,
        })
    }

    fn bytes_counter(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.bytes_written)
    }

    fn saw_columns(&self) -> bool {
        self.columns_written
    }

    fn finish(mut self, fallback_columns: Option<Vec<QueryColumnMeta>>) -> Result<usize> {
        if !self.columns_written {
            if let Some(cols) = fallback_columns {
                self.on_columns(cols)?;
            } else {
                match &mut self.backend {
                    ExportWriterBackend::JsonObject { writer } => {
                        writer.write_all(b"[")?;
                    }
                    ExportWriterBackend::JsonRows { writer } => {
                        writer.write_all(b"{\"columns\":[],\"rows\":[")?;
                    }
                    _ => {}
                }
            }
        }

        match &mut self.backend {
            ExportWriterBackend::Csv { writer, .. } => {
                writer.flush()?;
            }
            ExportWriterBackend::JsonObject { writer } => {
                if self.rows_written > 0 {
                    writer.write_all(b"\n")?;
                }
                writer.write_all(b"]\n")?;
                writer.flush()?;
            }
            ExportWriterBackend::JsonRows { writer } => {
                if self.rows_written > 0 {
                    writer.write_all(b"\n")?;
                }
                writer.write_all(b"]}\n")?;
                writer.flush()?;
            }
            ExportWriterBackend::Sql { writer, .. } => {
                writer.flush()?;
            }
            ExportWriterBackend::Xlsx {
                workbook,
                output_path,
                ..
            } => {
                if workbook.worksheet_from_index(0).is_err() {
                    workbook.add_worksheet();
                }
                workbook
                    .save(output_path.as_str())
                    .with_context(|| format!("保存 Excel 文件失败: {output_path}"))?;
                if let Ok(meta) = fs::metadata(output_path.as_str()) {
                    self.bytes_written.store(meta.len(), Ordering::Relaxed);
                }
            }
        }

        Ok(self.rows_written)
    }
}

impl RowStreamSink for ExportStreamWriter {
    fn on_columns(&mut self, columns: Vec<QueryColumnMeta>) -> Result<()> {
        if self.columns_written {
            return Ok(());
        }
        let col_names: Vec<String> = columns.into_iter().map(|c| c.name).collect();
        match &mut self.backend {
            ExportWriterBackend::Csv { writer, .. } => {
                if !col_names.is_empty() {
                    writer.write_record(&col_names)?;
                }
            }
            ExportWriterBackend::JsonObject { writer } => {
                let mut seen: HashSet<&str> = HashSet::new();
                let mut dups: Vec<String> = Vec::new();
                for name in &col_names {
                    if !seen.insert(name.as_str()) && !dups.contains(name) {
                        dups.push(name.clone());
                    }
                }
                if !dups.is_empty() {
                    anyhow::bail!(
                        "导出 JSON 失败：结果集包含重名列 ({})，JSON 对象格式会覆盖同名字段。请为查询列设置别名（AS ...），或切换为「按列顺序格式」导出。",
                        dups.join(", ")
                    );
                }
                writer.write_all(b"[")?;
            }
            ExportWriterBackend::JsonRows { writer } => {
                writer.write_all(b"{\"columns\":")?;
                serde_json::to_writer(&mut *writer, &col_names)?;
                writer.write_all(b",\"rows\":[")?;
            }
            ExportWriterBackend::Sql {
                driver_kind,
                cols_joined,
                ..
            } => {
                let qcols: Vec<String> = col_names
                    .iter()
                    .map(|c| quote_ident(*driver_kind, c))
                    .collect();
                *cols_joined = qcols.join(", ");
            }
            ExportWriterBackend::Xlsx {
                workbook,
                header_format,
                ..
            } => {
                let ws = workbook.add_worksheet();
                ws.set_name("Sheet1")?;
                for (col_idx, name) in col_names.iter().enumerate() {
                    let c = u16::try_from(col_idx)
                        .context("列数超出 Excel 工作表最大限制 (16,384 列)")?;
                    ws.write_string_with_format(0, c, name, header_format)?;
                }
                ws.set_freeze_panes(1, 0)?;
            }
        }
        self.col_names = col_names;
        self.columns_written = true;
        Ok(())
    }

    fn on_row(&mut self, row: Vec<Value>) -> Result<()> {
        match &mut self.backend {
            ExportWriterBackend::Csv { writer, null_mode } => {
                let record: Vec<String> = row
                    .iter()
                    .map(|v| encode_csv_cell(v, null_mode))
                    .collect();
                writer.write_record(&record)?;
            }
            ExportWriterBackend::JsonObject { writer } => {
                if self.rows_written > 0 {
                    writer.write_all(b",")?;
                }
                let mut map = Map::with_capacity(self.col_names.len());
                for (i, col) in self.col_names.iter().enumerate() {
                    map.insert(col.clone(), row.get(i).cloned().unwrap_or(Value::Null));
                }
                writer.write_all(b"\n  ")?;
                serde_json::to_writer(&mut *writer, &Value::Object(map))?;
            }
            ExportWriterBackend::JsonRows { writer } => {
                if self.rows_written > 0 {
                    writer.write_all(b",")?;
                }
                writer.write_all(b"\n  ")?;
                serde_json::to_writer(&mut *writer, &row)?;
            }
            ExportWriterBackend::Sql {
                writer,
                driver_kind,
                qtable,
                cols_joined,
            } => {
                let vals: Vec<String> = row
                    .iter()
                    .map(|v| format_sql_literal(*driver_kind, v))
                    .collect();
                writeln!(
                    writer,
                    "INSERT INTO {qtable} ({cols_joined}) VALUES ({});",
                    vals.join(", ")
                )?;
            }
            ExportWriterBackend::Xlsx { workbook, .. } => {
                let excel_row = u32::try_from(self.rows_written + 1)
                    .ok()
                    .filter(|&r| r <= 1_048_575)
                    .context("数据行数超出 Excel 单个工作表上限 (1,048,576 行)")?;
                let ws = workbook
                    .worksheet_from_index(0)
                    .context("Excel 工作表未初始化")?;
                for (col_idx, val) in row.iter().enumerate() {
                    if col_idx > u16::MAX as usize {
                        break;
                    }
                    write_json_cell_to_xlsx(ws, excel_row, col_idx as u16, val)?;
                }
            }
        }

        self.rows_written += 1;
        if self.rows_written == 1
            || self.last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS
        {
            self.last_emit = Instant::now();
            let elapsed_ms = self.start.elapsed().as_millis() as u64;
            emit_progress(
                self.progress_cb.as_ref(),
                &self.task_id,
                "export",
                "running",
                self.rows_written,
                self.total_rows,
                Some(self.bytes_written.load(Ordering::Relaxed)),
                None,
                elapsed_ms,
                format!("正在流式导出 · 已写入 {} 行", self.rows_written),
            );
        }
        Ok(())
    }
}

pub async fn run_export(
    driver_kind: DbDriver,
    driver: &dyn SqlDatabaseDriver,
    req: &ExportRequest,
) -> Result<ExportResult> {
    run_export_with_progress(driver_kind, driver, req, None, None).await
}

pub async fn run_export_with_progress(
    driver_kind: DbDriver,
    driver: &dyn SqlDatabaseDriver,
    req: &ExportRequest,
    cancel: Option<Arc<AtomicBool>>,
    progress_cb: Option<ProgressCallback>,
) -> Result<ExportResult> {
    if let Some(raw_tables) = req.table_names.as_ref() {
        let mut seen = HashSet::new();
        let mut tables = Vec::new();
        for t in raw_tables {
            let trimmed = t.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                tables.push(trimmed.to_string());
            }
        }
        if !tables.is_empty() {
            return run_multi_table_export(driver_kind, driver, req, &tables, cancel, progress_cb)
                .await;
        }
    }

    let start = Instant::now();
    let task_id = req.task_id.clone().unwrap_or_default();
    let schema_only = req.format == TransferFormat::Sql && req.schema_only.unwrap_or(false);

    let (sql, table_opt, is_custom_sql) =
        if let Some(custom) = req.custom_sql.as_deref().filter(|s| !s.trim().is_empty()) {
            (custom.to_string(), req.table_name.as_deref(), true)
        } else if let Some(tbl) = req.table_name.as_deref().filter(|s| !s.trim().is_empty()) {
            let qtable = quote_table_name(driver_kind, req.database.as_deref(), tbl);
            (format!("SELECT * FROM {qtable}"), Some(tbl), false)
        } else {
            anyhow::bail!("导出需要指定表名、多表清单或自定义查询语句");
        };

    let total_rows = if schema_only {
        Some(0)
    } else if !is_custom_sql {
        if let Some(tbl) = table_opt.filter(|s| !s.trim().is_empty()) {
            driver.estimate_table_rows(req.database.as_deref(), tbl).await
        } else {
            None
        }
    } else {
        None
    };

    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "export",
        "preparing",
        0,
        total_rows,
        Some(0),
        None,
        0,
        "正在准备流式导出...",
    );

    let table_schema = if let Some(t) = table_opt.filter(|s| !s.trim().is_empty()) {
        driver.get_table_schema(req.database.as_deref(), t).await.ok()
    } else {
        None
    };

    let ddl_opt = if req.format == TransferFormat::Sql {
        table_opt
            .filter(|s| !s.trim().is_empty())
            .and_then(|t| {
                table_schema
                    .as_ref()
                    .map(|schema| generate_create_table_sql(driver_kind, t, &schema.columns, &schema.indexes))
            })
    } else {
        None
    };

    let mut writer = ExportStreamWriter::create(
        driver_kind,
        req.database.as_deref(),
        req.table_name.as_deref(),
        req.format,
        &req.output_path,
        req.json_mode.as_deref(),
        req.csv_null_mode.as_deref(),
        ddl_opt.as_deref(),
        total_rows,
        task_id.clone(),
        progress_cb.clone(),
    )?;
    let bytes_counter = writer.bytes_counter();

    let stream_res = if schema_only {
        Ok(0)
    } else {
        driver
            .stream_query(req.database.as_deref(), &sql, cancel.clone(), &mut writer)
            .await
    };

    if let Err(err) = stream_res {
        let rows_done = writer.rows_written;
        let bytes_done = bytes_counter.load(Ordering::Relaxed);
        // Close open File handle BEFORE removing partial output file on Windows
        drop(writer);
        let _ = fs::remove_file(&req.output_path);
        let is_cancelled = cancel
            .as_deref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or(false);
        let elapsed_ms = start.elapsed().as_millis() as u64;
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            if is_cancelled { "cancelled" } else { "error" },
            rows_done,
            total_rows,
            Some(bytes_done),
            None,
            elapsed_ms,
            if is_cancelled {
                "导出任务已取消".to_string()
            } else {
                format!("导出失败: {err:#}")
            },
        );
        return Err(err);
    }

    let fallback_cols = if schema_only {
        None
    } else if !writer.saw_columns() {
        if let Some(schema) = table_schema {
            Some(
                schema
                    .columns
                    .into_iter()
                    .map(|c| QueryColumnMeta {
                        name: c.name,
                        data_type: c.data_type,
                        is_primary_key: c.is_primary_key,
                    })
                    .collect(),
            )
        } else if is_custom_sql {
            match driver.execute_sql(req.database.as_deref(), &sql).await {
                Ok(qr) => Some(qr.columns),
                Err(_) => None,
            }
        } else {
            None
        }
    } else {
        None
    };

    let finish_res = writer.finish(fallback_cols);
    let rows_exported = match finish_res {
        Ok(cnt) => cnt,
        Err(err) => {
            let bytes_done = bytes_counter.load(Ordering::Relaxed);
            let _ = fs::remove_file(&req.output_path);
            let elapsed_ms = start.elapsed().as_millis() as u64;
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "export",
                "error",
                0,
                total_rows,
                Some(bytes_done),
                None,
                elapsed_ms,
                format!("导出写入失败: {err:#}"),
            );
            return Err(err);
        }
    };

    let bytes_total = bytes_counter.load(Ordering::Relaxed);
    let elapsed_ms = start.elapsed().as_millis() as u64;
    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "export",
        "done",
        rows_exported,
        Some(rows_exported as u64),
        Some(bytes_total),
        Some(bytes_total),
        elapsed_ms,
        if schema_only {
            "表结构 DDL 导出完成".to_string()
        } else {
            format!("导出完成 · 共 {rows_exported} 行")
        },
    );

    Ok(ExportResult {
        rows_exported,
        output_path: req.output_path.clone(),
        tables_exported: Some(1),
    })
}

fn sanitize_export_filename(table_name: &str) -> String {
    let cleaned: String = table_name
        .trim()
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => ch,
        })
        .collect();
    let trimmed = cleaned.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        "table".to_string()
    } else {
        trimmed.to_string()
    }
}

struct MultiSqlTableSink<'a> {
    writer: &'a mut CountingWriter<BufWriter<File>>,
    driver_kind: DbDriver,
    qtable: String,
    cols_joined: String,
    columns_seen: bool,
    table_idx: usize,
    table_count: usize,
    table_name: &'a str,
    base_rows: usize,
    table_rows: usize,
    grand_total_rows: Option<u64>,
    bytes_written: Arc<AtomicU64>,
    start: Instant,
    last_emit: Instant,
    task_id: &'a str,
    progress_cb: Option<&'a ProgressCallback>,
}

impl<'a> RowStreamSink for MultiSqlTableSink<'a> {
    fn on_columns(&mut self, columns: Vec<QueryColumnMeta>) -> Result<()> {
        if self.columns_seen {
            return Ok(());
        }
        let qcols: Vec<String> = columns
            .iter()
            .map(|c| quote_ident(self.driver_kind, &c.name))
            .collect();
        self.cols_joined = qcols.join(", ");
        self.columns_seen = true;
        Ok(())
    }

    fn on_row(&mut self, row: Vec<Value>) -> Result<()> {
        let vals: Vec<String> = row
            .iter()
            .map(|v| format_sql_literal(self.driver_kind, v))
            .collect();
        writeln!(
            self.writer,
            "INSERT INTO {} ({}) VALUES ({});",
            self.qtable,
            self.cols_joined,
            vals.join(", ")
        )?;
        self.table_rows += 1;
        if self.table_rows == 1
            || self.last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS
        {
            self.last_emit = Instant::now();
            let total_done = self.base_rows + self.table_rows;
            emit_progress(
                self.progress_cb,
                self.task_id,
                "export",
                "running",
                total_done,
                self.grand_total_rows,
                Some(self.bytes_written.load(Ordering::Relaxed)),
                None,
                self.start.elapsed().as_millis() as u64,
                format!(
                    "正在导出 ({}/{}) {} · 已写入 {} 行",
                    self.table_idx + 1,
                    self.table_count,
                    self.table_name,
                    total_done
                ),
            );
        }
        Ok(())
    }
}

async fn run_multi_table_export(
    driver_kind: DbDriver,
    driver: &dyn SqlDatabaseDriver,
    req: &ExportRequest,
    tables: &[String],
    cancel: Option<Arc<AtomicBool>>,
    progress_cb: Option<ProgressCallback>,
) -> Result<ExportResult> {
    let start = Instant::now();
    let task_id = req.task_id.clone().unwrap_or_default();
    let table_count = tables.len();
    let schema_only = req.format == TransferFormat::Sql && req.schema_only.unwrap_or(false);

    if cancel
        .as_deref()
        .map(|f| f.load(Ordering::Relaxed))
        .unwrap_or(false)
    {
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "cancelled",
            0,
            None,
            Some(0),
            None,
            start.elapsed().as_millis() as u64,
            "导出任务已取消",
        );
        anyhow::bail!("已取消导出任务");
    }

    let grand_total_opt = if schema_only {
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "preparing",
            0,
            Some(table_count as u64),
            Some(0),
            None,
            0,
            format!("正在准备导出 {table_count} 张表的结构 DDL..."),
        );
        Some(table_count as u64)
    } else {
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "preparing",
            0,
            None,
            Some(0),
            None,
            0,
            format!("正在统计 {table_count} 张表的行数..."),
        );
        let mut sum = 0u64;
        let mut any_known = false;
        for tbl in tables {
            if cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false)
            {
                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "export",
                    "cancelled",
                    0,
                    None,
                    Some(0),
                    None,
                    start.elapsed().as_millis() as u64,
                    "导出任务已取消",
                );
                anyhow::bail!("已取消导出任务");
            }
            if let Some(n) = driver.estimate_table_rows(req.database.as_deref(), tbl).await {
                sum = sum.saturating_add(n);
                any_known = true;
            }
        }
        let est = if any_known && sum > 0 { Some(sum) } else { None };
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "preparing",
            0,
            est,
            Some(0),
            None,
            start.elapsed().as_millis() as u64,
            format!("正在开始导出 {table_count} 张表..."),
        );
        est
    };

    if req.format == TransferFormat::Xlsx {
        if let Some(parent) = Path::new(&req.output_path).parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        struct MultiXlsxTableSink<'a> {
            ws: &'a mut XlsxWorksheet,
            header_format: &'a XlsxFormat,
            columns_seen: bool,
            table_idx: usize,
            table_count: usize,
            table_name: &'a str,
            base_rows: usize,
            table_rows: usize,
            grand_total_rows: Option<u64>,
            start: Instant,
            last_emit: Instant,
            task_id: &'a str,
            progress_cb: Option<&'a ProgressCallback>,
        }

        impl<'a> RowStreamSink for MultiXlsxTableSink<'a> {
            fn on_columns(&mut self, columns: Vec<QueryColumnMeta>) -> Result<()> {
                if self.columns_seen {
                    return Ok(());
                }
                for (col_idx, c) in columns.iter().enumerate() {
                    let col_u16 = u16::try_from(col_idx)
                        .context("列数超出 Excel 工作表最大限制 (16,384 列)")?;
                    self.ws
                        .write_string_with_format(0, col_u16, &c.name, self.header_format)?;
                }
                self.ws.set_freeze_panes(1, 0)?;
                self.columns_seen = true;
                Ok(())
            }

            fn on_row(&mut self, row: Vec<Value>) -> Result<()> {
                let excel_row = u32::try_from(self.table_rows + 1)
                    .ok()
                    .filter(|&r| r <= 1_048_575)
                    .context("单表行数超出 Excel 工作表上限 (1,048,576 行)")?;
                for (col_idx, val) in row.iter().enumerate() {
                    if col_idx > u16::MAX as usize {
                        break;
                    }
                    write_json_cell_to_xlsx(self.ws, excel_row, col_idx as u16, val)?;
                }
                self.table_rows += 1;
                if self.table_rows == 1
                    || self.last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS
                {
                    self.last_emit = Instant::now();
                    let total_done = self.base_rows + self.table_rows;
                    emit_progress(
                        self.progress_cb,
                        self.task_id,
                        "export",
                        "running",
                        total_done,
                        self.grand_total_rows,
                        None,
                        None,
                        self.start.elapsed().as_millis() as u64,
                        format!(
                            "正在导出 ({}/{}) {} · 已写入 {} 行",
                            self.table_idx + 1,
                            self.table_count,
                            self.table_name,
                            total_done
                        ),
                    );
                }
                Ok(())
            }
        }

        let mut workbook = XlsxWorkbook::new();
        let header_format = XlsxFormat::new().set_bold();
        let mut used_sheet_names = HashSet::new();
        let mut cumulative_rows = 0usize;

        for (idx, tbl) in tables.iter().enumerate() {
            if cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false)
            {
                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "export",
                    "cancelled",
                    cumulative_rows,
                    grand_total_opt,
                    None,
                    None,
                    start.elapsed().as_millis() as u64,
                    "导出任务已取消",
                );
                anyhow::bail!("已取消导出任务");
            }

            let sheet_name = sanitize_sheet_name(tbl, &mut used_sheet_names);
            let table_schema = driver.get_table_schema(req.database.as_deref(), tbl).await.ok();
            let qtable = quote_table_name(driver_kind, req.database.as_deref(), tbl);
            let sql = format!("SELECT * FROM {qtable}");

            let (table_rows_done, seen_cols) = {
                let ws = workbook.add_worksheet();
                ws.set_name(&sheet_name)?;
                let mut sink = MultiXlsxTableSink {
                    ws,
                    header_format: &header_format,
                    columns_seen: false,
                    table_idx: idx,
                    table_count,
                    table_name: tbl,
                    base_rows: cumulative_rows,
                    table_rows: 0,
                    grand_total_rows: grand_total_opt,
                    start,
                    last_emit: Instant::now(),
                    task_id: &task_id,
                    progress_cb: progress_cb.as_ref(),
                };
                if let Err(err) = driver
                    .stream_query(req.database.as_deref(), &sql, cancel.clone(), &mut sink)
                    .await
                {
                    let partial_rows = sink.table_rows;
                    let is_cancelled = cancel
                        .as_deref()
                        .map(|f| f.load(Ordering::Relaxed))
                        .unwrap_or(false);
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "export",
                        if is_cancelled { "cancelled" } else { "error" },
                        cumulative_rows + partial_rows,
                        grand_total_opt,
                        None,
                        None,
                        start.elapsed().as_millis() as u64,
                        if is_cancelled {
                            "导出任务已取消".to_string()
                        } else {
                            format!("导出表 {tbl} 失败: {err:#}")
                        },
                    );
                    return Err(err);
                }
                (sink.table_rows, sink.columns_seen)
            };

            if !seen_cols {
                if let Some(schema) = table_schema {
                    if let Ok(ws) = workbook.worksheet_from_index(idx) {
                        for (col_idx, c) in schema.columns.iter().enumerate() {
                            if let Ok(col_u16) = u16::try_from(col_idx) {
                                ws.write_string_with_format(0, col_u16, &c.name, &header_format)?;
                            }
                        }
                        ws.set_freeze_panes(1, 0)?;
                    }
                }
            }

            cumulative_rows += table_rows_done;
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "export",
                "running",
                cumulative_rows,
                grand_total_opt,
                None,
                None,
                start.elapsed().as_millis() as u64,
                format!(
                    "已完成 ({}/{}) {} · 累计写入 {} 行",
                    idx + 1,
                    table_count,
                    tbl,
                    cumulative_rows
                ),
            );
        }

        workbook
            .save(&req.output_path)
            .with_context(|| format!("保存 Excel 文件失败: {}", req.output_path))?;
        let bytes_total = fs::metadata(&req.output_path).map(|m| m.len()).ok();
        let elapsed_ms = start.elapsed().as_millis() as u64;
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "done",
            cumulative_rows,
            Some(cumulative_rows as u64),
            bytes_total,
            bytes_total,
            elapsed_ms,
            format!("Excel 批量导出完成 · 共 {table_count} 张表（Sheet），{cumulative_rows} 行"),
        );
        return Ok(ExportResult {
            rows_exported: cumulative_rows,
            output_path: req.output_path.clone(),
            tables_exported: Some(table_count),
        });
    }

    if req.format == TransferFormat::Sql {
        if let Some(parent) = Path::new(&req.output_path).parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let file = File::create(&req.output_path)
            .with_context(|| format!("创建导出文件失败: {}", req.output_path))?;
        let bytes_written = Arc::new(AtomicU64::new(0));
        let mut writer = CountingWriter::new(
            BufWriter::with_capacity(IO_BUFFER_BYTES, file),
            bytes_written.clone(),
        );

        let db_label = req.database.as_deref().unwrap_or("(default)");
        writeln!(writer, "-- FerroDB Studio Database Export")?;
        writeln!(writer, "-- Database: {db_label}")?;
        writeln!(writer, "-- Tables: {table_count}\n")?;

        let mut cumulative_rows = 0usize;
        for (idx, tbl) in tables.iter().enumerate() {
            if cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false)
            {
                let bytes_done = bytes_written.load(Ordering::Relaxed);
                drop(writer);
                let _ = fs::remove_file(&req.output_path);
                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "export",
                    "cancelled",
                    if schema_only { idx } else { cumulative_rows },
                    grand_total_opt,
                    Some(bytes_done),
                    None,
                    start.elapsed().as_millis() as u64,
                    "导出任务已取消",
                );
                anyhow::bail!("已取消导出任务");
            }

            let schema = match driver.get_table_schema(req.database.as_deref(), tbl).await {
                Ok(s) => s,
                Err(err) => {
                    let bytes_done = bytes_written.load(Ordering::Relaxed);
                    drop(writer);
                    let _ = fs::remove_file(&req.output_path);
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "export",
                        "error",
                        if schema_only { idx } else { cumulative_rows },
                        grand_total_opt,
                        Some(bytes_done),
                        None,
                        start.elapsed().as_millis() as u64,
                        format!("读取表 {tbl} 结构失败: {err:#}"),
                    );
                    return Err(err);
                }
            };

            let ddl = generate_create_table_sql(driver_kind, tbl, &schema.columns, &schema.indexes);
            writeln!(writer, "-- ----------------------------")?;
            writeln!(writer, "-- Table structure for {tbl}")?;
            writeln!(writer, "-- ----------------------------")?;
            writeln!(writer, "{ddl}\n")?;

            if schema_only {
                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "export",
                    "running",
                    idx + 1,
                    Some(table_count as u64),
                    Some(bytes_written.load(Ordering::Relaxed)),
                    None,
                    start.elapsed().as_millis() as u64,
                    format!("正在导出表结构 ({}/{}) {}", idx + 1, table_count, tbl),
                );
                continue;
            }

            writeln!(writer, "-- ----------------------------")?;
            writeln!(writer, "-- Records of {tbl}")?;
            writeln!(writer, "-- ----------------------------")?;
            let qtable = quote_table_name(driver_kind, req.database.as_deref(), tbl);
            let sql = format!("SELECT * FROM {qtable}");
            let table_rows_done = {
                let mut sink = MultiSqlTableSink {
                    writer: &mut writer,
                    driver_kind,
                    qtable,
                    cols_joined: String::new(),
                    columns_seen: false,
                    table_idx: idx,
                    table_count,
                    table_name: tbl,
                    base_rows: cumulative_rows,
                    table_rows: 0,
                    grand_total_rows: grand_total_opt,
                    bytes_written: bytes_written.clone(),
                    start,
                    last_emit: Instant::now(),
                    task_id: &task_id,
                    progress_cb: progress_cb.as_ref(),
                };
                let stream_res = driver
                    .stream_query(req.database.as_deref(), &sql, cancel.clone(), &mut sink)
                    .await;
                let partial_rows = sink.table_rows;
                drop(sink);
                if let Err(err) = stream_res {
                    let bytes_done = bytes_written.load(Ordering::Relaxed);
                    drop(writer);
                    let _ = fs::remove_file(&req.output_path);
                    let is_cancelled = cancel
                        .as_deref()
                        .map(|f| f.load(Ordering::Relaxed))
                        .unwrap_or(false);
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "export",
                        if is_cancelled { "cancelled" } else { "error" },
                        cumulative_rows + partial_rows,
                        grand_total_opt,
                        Some(bytes_done),
                        None,
                        start.elapsed().as_millis() as u64,
                        if is_cancelled {
                            "导出任务已取消".to_string()
                        } else {
                            format!("导出表 {tbl} 失败: {err:#}")
                        },
                    );
                    return Err(err);
                }
                partial_rows
            };

            cumulative_rows += table_rows_done;
            writeln!(writer)?;
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "export",
                "running",
                cumulative_rows,
                grand_total_opt,
                Some(bytes_written.load(Ordering::Relaxed)),
                None,
                start.elapsed().as_millis() as u64,
                format!(
                    "已完成 ({}/{}) {} · 累计写入 {} 行",
                    idx + 1,
                    table_count,
                    tbl,
                    cumulative_rows
                ),
            );
        }

        writer.flush()?;
        let bytes_total = bytes_written.load(Ordering::Relaxed);
        let elapsed_ms = start.elapsed().as_millis() as u64;
        let final_rows = if schema_only { table_count } else { cumulative_rows };
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "done",
            final_rows,
            Some(final_rows as u64),
            Some(bytes_total),
            Some(bytes_total),
            elapsed_ms,
            if schema_only {
                format!("SQL 表结构导出完成 · 共 {table_count} 张表")
            } else {
                format!("整库 SQL 导出完成 · 共 {table_count} 张表，{cumulative_rows} 行")
            },
        );
        return Ok(ExportResult {
            rows_exported: cumulative_rows,
            output_path: req.output_path.clone(),
            tables_exported: Some(table_count),
        });
    }

    // CSV / JSON: one file per table in output directory
    fs::create_dir_all(&req.output_path)
        .with_context(|| format!("创建导出目录失败: {}", req.output_path))?;
    let ext = match req.format {
        TransferFormat::Csv => "csv",
        TransferFormat::Json => "json",
        TransferFormat::Sql | TransferFormat::Xlsx => unreachable!(),
    };

    let mut cumulative_rows = 0usize;
    let mut cumulative_bytes = 0u64;

    for (idx, tbl) in tables.iter().enumerate() {
        if cancel
            .as_deref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "export",
                "cancelled",
                cumulative_rows,
                grand_total_opt,
                Some(cumulative_bytes),
                None,
                start.elapsed().as_millis() as u64,
                "导出任务已取消",
            );
            anyhow::bail!("已取消导出任务");
        }

        let file_path =
            Path::new(&req.output_path).join(format!("{}.{ext}", sanitize_export_filename(tbl)));
        let file_path_str = file_path.to_string_lossy().to_string();
        let table_schema = driver.get_table_schema(req.database.as_deref(), tbl).await.ok();

        let outer_cb = progress_cb.clone();
        let outer_tid = task_id.clone();
        let tbl_label = tbl.clone();
        let base_rows = cumulative_rows;
        let base_bytes = cumulative_bytes;
        let table_cb: Option<ProgressCallback> = outer_cb.as_ref().map(|cb| {
            let cb_ref = Arc::clone(cb);
            Arc::new(move |ev: TransferProgressEvent| {
                let global_rows = base_rows + ev.rows_processed;
                let global_bytes = base_bytes + ev.bytes_processed.unwrap_or(0);
                emit_progress(
                    Some(&cb_ref),
                    &outer_tid,
                    "export",
                    "running",
                    global_rows,
                    grand_total_opt,
                    Some(global_bytes),
                    None,
                    start.elapsed().as_millis() as u64,
                    format!(
                        "正在导出 ({}/{}) {} · 已写入 {} 行",
                        idx + 1,
                        table_count,
                        tbl_label,
                        global_rows
                    ),
                );
            }) as ProgressCallback
        });

        let mut writer = ExportStreamWriter::create(
            driver_kind,
            req.database.as_deref(),
            Some(tbl),
            req.format,
            &file_path_str,
            req.json_mode.as_deref(),
            req.csv_null_mode.as_deref(),
            None,
            None,
            task_id.clone(),
            table_cb,
        )?;
        let bytes_counter = writer.bytes_counter();
        let qtable = quote_table_name(driver_kind, req.database.as_deref(), tbl);
        let sql = format!("SELECT * FROM {qtable}");

        let stream_res = driver
            .stream_query(req.database.as_deref(), &sql, cancel.clone(), &mut writer)
            .await;

        if let Err(err) = stream_res {
            let rows_done = cumulative_rows + writer.rows_written;
            let bytes_done = cumulative_bytes + bytes_counter.load(Ordering::Relaxed);
            drop(writer);
            let _ = fs::remove_file(&file_path);
            let is_cancelled = cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false);
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "export",
                if is_cancelled { "cancelled" } else { "error" },
                rows_done,
                grand_total_opt,
                Some(bytes_done),
                None,
                start.elapsed().as_millis() as u64,
                if is_cancelled {
                    "导出任务已取消".to_string()
                } else {
                    format!("导出表 {tbl} 失败: {err:#}")
                },
            );
            return Err(err);
        }

        let fallback_cols = if !writer.saw_columns() {
            table_schema.map(|schema| {
                schema
                    .columns
                    .into_iter()
                    .map(|c| QueryColumnMeta {
                        name: c.name,
                        data_type: c.data_type,
                        is_primary_key: c.is_primary_key,
                    })
                    .collect()
            })
        } else {
            None
        };

        let table_rows = match writer.finish(fallback_cols) {
            Ok(cnt) => cnt,
            Err(err) => {
                let bytes_done = cumulative_bytes + bytes_counter.load(Ordering::Relaxed);
                let _ = fs::remove_file(&file_path);
                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "export",
                    "error",
                    cumulative_rows,
                    grand_total_opt,
                    Some(bytes_done),
                    None,
                    start.elapsed().as_millis() as u64,
                    format!("导出表 {tbl} 失败: {err:#}"),
                );
                return Err(err);
            }
        };

        cumulative_rows += table_rows;
        cumulative_bytes += bytes_counter.load(Ordering::Relaxed);

        let (step_rows, step_total) = if grand_total_opt.is_some() {
            (cumulative_rows, grand_total_opt)
        } else {
            (idx + 1, Some(table_count as u64))
        };
        emit_progress(
            progress_cb.as_ref(),
            &task_id,
            "export",
            "running",
            step_rows,
            step_total,
            Some(cumulative_bytes),
            None,
            start.elapsed().as_millis() as u64,
            format!(
                "已完成 ({}/{}) {} · 累计写入 {} 行",
                idx + 1,
                table_count,
                tbl,
                cumulative_rows
            ),
        );
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "export",
        "done",
        cumulative_rows,
        Some(cumulative_rows as u64),
        Some(cumulative_bytes),
        Some(cumulative_bytes),
        elapsed_ms,
        format!("批量导出完成 · 共 {table_count} 张表，{cumulative_rows} 行"),
    );

    Ok(ExportResult {
        rows_exported: cumulative_rows,
        output_path: req.output_path.clone(),
        tables_exported: Some(table_count),
    })
}

fn unescape_backslash_pairs(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek() == Some(&'\\') {
            chars.next();
            out.push('\\');
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn convert_csv_cell(raw: &str, col_def: Option<&ColumnDef>, null_mode: &str) -> Value {
    let effective: std::borrow::Cow<'_, str> = if null_mode == "auto" {
        if raw.is_empty() || raw == r"\N" {
            return Value::Null;
        }
        std::borrow::Cow::Owned(unescape_backslash_pairs(raw))
    } else if null_mode == "backslash_n" {
        if raw == r"\N" {
            return Value::Null;
        }
        std::borrow::Cow::Owned(unescape_backslash_pairs(raw))
    } else {
        let is_null = match null_mode {
            "empty" => raw.is_empty(),
            "literal_null" => raw.eq_ignore_ascii_case("NULL"),
            "both" => raw.is_empty() || raw.eq_ignore_ascii_case("NULL"),
            _ => false,
        };
        if is_null {
            return Value::Null;
        }
        std::borrow::Cow::Borrowed(raw)
    };

    let s = effective.as_ref();
    let Some(col) = col_def else {
        return Value::String(s.to_string());
    };
    let dt = col.data_type.to_uppercase();

    if dt.contains("BOOL") || dt == "BIT" {
        if s.is_empty() {
            return Value::Null;
        }
        if s.eq_ignore_ascii_case("true") || s == "1" {
            return Value::Bool(true);
        }
        if s.eq_ignore_ascii_case("false") || s == "0" {
            return Value::Bool(false);
        }
        return Value::String(s.to_string());
    }

    if dt.contains("INT") || dt.ends_with("SERIAL") {
        if s.is_empty() {
            return Value::Null;
        }
        if let Ok(n) = s.parse::<i64>() {
            return Value::Number(n.into());
        }
        return Value::String(s.to_string());
    }

    if dt.contains("REAL") || dt.contains("FLOAT") || dt.contains("DOUBLE") {
        if s.is_empty() {
            return Value::Null;
        }
        if let Ok(f) = s.parse::<f64>() {
            if let Some(num) = serde_json::Number::from_f64(f) {
                return Value::Number(num);
            }
        }
        return Value::String(s.to_string());
    }

    if dt.contains("DECIMAL") || dt.contains("NUMERIC") || dt.contains("MONEY") {
        if s.is_empty() {
            return Value::Null;
        }
        let has_leading_zero =
            (s.starts_with('0') && s.len() > 1) || (s.starts_with("-0") && s.len() > 2);
        if !s.contains('.') && !has_leading_zero {
            if let Ok(n) = s.parse::<i64>() {
                return Value::Number(n.into());
            }
        }
        return Value::String(s.to_string());
    }

    if dt.contains("DATE") || dt.contains("TIME") {
        if s.is_empty() {
            return Value::Null;
        }
        return Value::String(s.to_string());
    }

    Value::String(s.to_string())
}

fn resolve_csv_delimiter(raw: Option<&str>) -> u8 {
    match raw.map(str::trim).unwrap_or("comma") {
        "tab" | "\t" => b'\t',
        "semicolon" | ";" => b';',
        _ => b',',
    }
}

fn build_auto_create_columns(driver_kind: DbDriver, col_names: &[String]) -> Vec<ColumnDef> {
    let data_type = match driver_kind {
        DbDriver::Mssql => "NVARCHAR(MAX)",
        _ => "TEXT",
    };
    col_names
        .iter()
        .map(|name| ColumnDef {
            name: name.clone(),
            data_type: data_type.to_string(),
            length: None,
            nullable: true,
            is_primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
        })
        .collect()
}

pub fn build_batched_insert_statements(
    driver_kind: DbDriver,
    database: Option<&str>,
    table_name: &str,
    columns: &[String],
    rows: &[Vec<Value>],
    replace_existing: bool,
    batch_size: usize,
) -> Vec<String> {
    let mut statements = Vec::new();
    let qtable = quote_table_name(driver_kind, database, table_name);
    if replace_existing {
        statements.push(format!("DELETE FROM {qtable}"));
    }
    if rows.is_empty() || columns.is_empty() {
        return statements;
    }
    let qcols: Vec<String> = columns
        .iter()
        .map(|c| quote_ident(driver_kind, c))
        .collect();
    let cols_joined = qcols.join(", ");

    for chunk in rows.chunks(batch_size.max(1)) {
        if driver_kind == DbDriver::Oracle && chunk.len() > 1 {
            let mut into_clauses = Vec::with_capacity(chunk.len());
            for row in chunk {
                let vals: Vec<String> = (0..columns.len())
                    .map(|i| {
                        let val = row.get(i).unwrap_or(&Value::Null);
                        format_sql_literal(driver_kind, val)
                    })
                    .collect();
                into_clauses.push(format!("  INTO {qtable} ({cols_joined}) VALUES ({})", vals.join(", ")));
            }
            statements.push(format!(
                "INSERT ALL\n{}\nSELECT 1 FROM DUAL",
                into_clauses.join("\n")
            ));
        } else {
            let mut tuples = Vec::with_capacity(chunk.len());
            for row in chunk {
                let vals: Vec<String> = (0..columns.len())
                    .map(|i| {
                        let val = row.get(i).unwrap_or(&Value::Null);
                        format_sql_literal(driver_kind, val)
                    })
                    .collect();
                tuples.push(format!("({})", vals.join(", ")));
            }
            statements.push(format!(
                "INSERT INTO {qtable} ({cols_joined}) VALUES {}",
                tuples.join(", ")
            ));
        }
    }
    statements
}

fn xlsx_cell_to_value(cell: &XlsxData, col_def: Option<&ColumnDef>, null_mode: &str) -> Value {
    match cell {
        XlsxData::Empty => Value::Null,
        XlsxData::Bool(b) => {
            if let Some(col) = col_def {
                let dt = col.data_type.to_uppercase();
                if dt.contains("CHAR") || dt.contains("TEXT") || dt.contains("CLOB") {
                    return Value::String(b.to_string());
                }
                if dt.contains("INT") {
                    return Value::Number(if *b { 1 } else { 0 }.into());
                }
            }
            Value::Bool(*b)
        }
        XlsxData::Int(i) => Value::Number((*i).into()),
        XlsxData::Float(f) => {
            if let Some(col) = col_def {
                let dt = col.data_type.to_uppercase();
                if (dt.contains("INT") || dt.ends_with("SERIAL")) && f.fract() == 0.0 {
                    if *f >= i64::MIN as f64 && *f <= i64::MAX as f64 {
                        return Value::Number((*f as i64).into());
                    }
                }
            }
            if f.fract() == 0.0 && *f >= i64::MIN as f64 && *f <= i64::MAX as f64 {
                return Value::Number((*f as i64).into());
            }
            serde_json::Number::from_f64(*f)
                .map(Value::Number)
                .unwrap_or_else(|| Value::String(f.to_string()))
        }
        XlsxData::DateTime(dt) => {
            let formatted = dt
                .as_datetime()
                .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
                .unwrap_or_else(|| dt.to_string());
            convert_csv_cell(&formatted, col_def, null_mode)
        }
        XlsxData::DateTimeIso(s) | XlsxData::DurationIso(s) | XlsxData::String(s) => {
            convert_csv_cell(s, col_def, null_mode)
        }
        XlsxData::Error(e) => Value::String(format!("#{e:?}")),
    }
}

fn is_excel_path(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.ends_with(".xlsx")
        || lower.ends_with(".xls")
        || lower.ends_with(".xlsm")
        || lower.ends_with(".xlsb")
}

pub async fn preview_csv_import(
    driver: &dyn SqlDatabaseDriver,
    req: &CsvPreviewRequest,
) -> Result<CsvPreviewResult> {
    let schema_cols = if let Some(tbl) = req.table_name.as_deref().filter(|s| !s.trim().is_empty()) {
        driver
            .get_table_schema(req.database.as_deref(), tbl)
            .await
            .ok()
            .map(|s| s.columns)
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let col_map: HashMap<String, ColumnDef> = schema_cols
        .into_iter()
        .map(|c| (c.name.to_lowercase(), c))
        .collect();
    let null_mode = req.csv_null_mode.as_deref().unwrap_or("backslash_n");

    if is_excel_path(&req.input_path) {
        let mut workbook = open_workbook_auto(&req.input_path)
            .with_context(|| format!("读取 Excel 文件失败: {}", req.input_path))?;
        let sheet_names: Vec<String> = workbook.sheet_names();
        if sheet_names.is_empty() {
            anyhow::bail!("Excel 工作簿中没有可用的工作表");
        }
        let selected_sheet = req
            .sheet_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && sheet_names.iter().any(|n| n == s))
            .map(|s| s.to_string())
            .unwrap_or_else(|| sheet_names[0].clone());
        let range = workbook
            .worksheet_range(&selected_sheet)
            .with_context(|| format!("读取工作表 \"{selected_sheet}\" 失败"))?;

        let mut rows_iter = range.rows();
        let Some(header_row) = rows_iter.next() else {
            anyhow::bail!("工作表 \"{selected_sheet}\" 为空，缺少表头行");
        };
        let mut headers: Vec<String> = header_row
            .iter()
            .enumerate()
            .map(|(i, cell)| {
                let s = cell.to_string().trim().to_string();
                if s.is_empty() {
                    format!("col_{}", i + 1)
                } else {
                    s
                }
            })
            .collect();
        while headers.last().map(|s| s.starts_with("col_")).unwrap_or(false)
            && header_row
                .get(headers.len() - 1)
                .map(|c| matches!(c, XlsxData::Empty))
                .unwrap_or(false)
        {
            headers.pop();
        }
        if headers.is_empty() {
            anyhow::bail!("工作表 \"{selected_sheet}\" 首行表头为空");
        }

        let target_types: Vec<Option<String>> = headers
            .iter()
            .map(|h| col_map.get(&h.to_lowercase()).map(|c| c.data_type.clone()))
            .collect();

        let mut preview_rows: Vec<Vec<Value>> = Vec::new();
        let mut total_rows = 0usize;
        for row in rows_iter {
            let all_empty = (0..headers.len())
                .all(|i| row.get(i).map(|c| matches!(c, XlsxData::Empty)).unwrap_or(true));
            if all_empty {
                continue;
            }
            total_rows += 1;
            if preview_rows.len() < 10 {
                let mut row_vals = Vec::with_capacity(headers.len());
                for (i, h) in headers.iter().enumerate() {
                    let cell = row.get(i).unwrap_or(&XlsxData::Empty);
                    let col_def = col_map.get(&h.to_lowercase());
                    row_vals.push(xlsx_cell_to_value(cell, col_def, null_mode));
                }
                preview_rows.push(row_vals);
            }
        }

        return Ok(CsvPreviewResult {
            headers,
            target_types,
            rows: preview_rows,
            total_rows,
            sheet_names: Some(sheet_names),
        });
    }

    let file = File::open(&req.input_path)
        .with_context(|| format!("读取 CSV 文件失败: {}", req.input_path))?;
    let bytes_read = Arc::new(AtomicU64::new(0));
    let reader = BufReader::with_capacity(IO_BUFFER_BYTES, CountingBomReader::new(file, bytes_read));
    let mut rdr = csv::Reader::from_reader(reader);
    let headers: Vec<String> = rdr
        .headers()?
        .iter()
        .map(|s| s.trim_start_matches('\u{feff}').to_string())
        .collect();

    let target_types: Vec<Option<String>> = headers
        .iter()
        .map(|h| col_map.get(&h.to_lowercase()).map(|c| c.data_type.clone()))
        .collect();

    let mut preview_rows: Vec<Vec<Value>> = Vec::new();
    let mut total_rows = 0usize;
    for rec in rdr.records() {
        let record = rec?;
        total_rows += 1;
        if preview_rows.len() < 10 {
            let mut row_vals = Vec::with_capacity(headers.len());
            for (i, h) in headers.iter().enumerate() {
                let raw = record.get(i).unwrap_or("");
                let col_def = col_map.get(&h.to_lowercase());
                row_vals.push(convert_csv_cell(raw, col_def, null_mode));
            }
            preview_rows.push(row_vals);
        }
    }

    Ok(CsvPreviewResult {
        headers,
        target_types,
        rows: preview_rows,
        total_rows,
        sheet_names: None,
    })
}

struct JsonChunkVisitor<'a> {
    tx: &'a tokio::sync::mpsc::Sender<Vec<Map<String, Value>>>,
    cancel: &'a Option<Arc<AtomicBool>>,
    chunk_size: usize,
}

impl<'de, 'a> serde::de::Visitor<'de> for JsonChunkVisitor<'a> {
    type Value = usize;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON array of objects [{...}, ...]")
    }

    fn visit_seq<A>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error>
    where
        A: serde::de::SeqAccess<'de>,
    {
        let mut buf = Vec::with_capacity(self.chunk_size);
        let mut total = 0usize;
        while let Some(obj) = seq.next_element::<Map<String, Value>>()? {
            if let Some(flag) = self.cancel.as_deref() {
                if flag.load(Ordering::Relaxed) {
                    return Err(serde::de::Error::custom("CANCELLED"));
                }
            }
            buf.push(obj);
            total += 1;
            if buf.len() >= self.chunk_size {
                let send_chunk = std::mem::replace(&mut buf, Vec::with_capacity(self.chunk_size));
                if self.tx.blocking_send(send_chunk).is_err() {
                    return Err(serde::de::Error::custom("CHANNEL_CLOSED"));
                }
            }
        }
        if !buf.is_empty() {
            let _ = self.tx.blocking_send(buf);
        }
        Ok(total)
    }
}

pub async fn run_import(
    driver: &dyn SqlDatabaseDriver,
    req: &ImportRequest,
) -> Result<ImportResult> {
    run_import_with_progress(driver, req, None, None).await
}

fn check_import_cancelled(
    cancel: &Option<Arc<AtomicBool>>,
    committed_rows: usize,
) -> Result<()> {
    if let Some(flag) = cancel.as_deref() {
        if flag.load(Ordering::Relaxed) {
            anyhow::bail!("已取消导入任务（已提交 {committed_rows} 行）");
        }
    }
    Ok(())
}

pub async fn run_import_with_progress(
    driver: &dyn SqlDatabaseDriver,
    req: &ImportRequest,
    cancel: Option<Arc<AtomicBool>>,
    progress_cb: Option<ProgressCallback>,
) -> Result<ImportResult> {
    let start = Instant::now();
    let task_id = req.task_id.clone().unwrap_or_default();
    let driver_kind = driver.driver_kind();
    let create_table = req.create_table.unwrap_or(false);
    let replace_existing = !create_table
        && req
            .import_mode
            .as_deref()
            .map(|m| m.eq_ignore_ascii_case("replace"))
            .unwrap_or(false);

    let file = File::open(&req.input_path)
        .with_context(|| format!("读取导入文件失败: {}", req.input_path))?;
    let total_bytes = file.metadata().map(|m| m.len()).ok();
    let bytes_read = Arc::new(AtomicU64::new(0));

    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "import",
        "preparing",
        0,
        None,
        Some(0),
        total_bytes,
        0,
        "正在打开导入文件...",
    );

    let res = match req.format {
        TransferFormat::Sql => {
            let mut raw = String::new();
            let mut reader = BufReader::with_capacity(
                IO_BUFFER_BYTES,
                CountingBomReader::new(file, bytes_read.clone()),
            );
            reader.read_to_string(&mut raw)?;
            let stmts = split_sql_statements(&raw);
            drop(raw);
            let total_stmts = stmts.len();
            let mut executed = 0usize;
            let mut affected_total = 0u64;
            let mut last_emit = Instant::now();

            for stmt in stmts {
                if let Some(flag) = cancel.as_deref() {
                    if flag.load(Ordering::Relaxed) {
                        anyhow::bail!("已取消 SQL 导入（已执行 {executed}/{total_stmts} 条语句）");
                    }
                }
                affected_total += driver.apply_ddl(req.database.as_deref(), &stmt).await?;
                executed += 1;
                if executed == 1
                    || last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS
                    || executed == total_stmts
                {
                    last_emit = Instant::now();
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "import",
                        "running",
                        executed,
                        Some(total_stmts as u64),
                        Some(bytes_read.load(Ordering::Relaxed)),
                        total_bytes,
                        start.elapsed().as_millis() as u64,
                        format!("正在执行 SQL 语句 {executed} / {total_stmts}"),
                    );
                }
            }
            let elapsed = start.elapsed().as_millis() as u64;
            Ok(ImportResult {
                rows_imported: affected_total as usize,
                execution_ms: elapsed,
                message: format!(
                    "SQL 脚本执行完成 · 共 {total_stmts} 条语句，影响 {affected_total} 行（耗时 {elapsed}ms）"
                ),
            })
        }
        TransferFormat::Csv => {
            let tbl = req
                .table_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("导入 CSV 需要指定目标数据表")?;

            let delim = resolve_csv_delimiter(req.csv_delimiter.as_deref());
            let reader = BufReader::with_capacity(
                IO_BUFFER_BYTES,
                CountingBomReader::new(file, bytes_read.clone()),
            );
            let mut rdr = csv::ReaderBuilder::new()
                .delimiter(delim)
                .from_reader(reader);
            let headers: Vec<String> = rdr
                .headers()?
                .iter()
                .map(|s| s.trim_start_matches('\u{feff}').trim().to_string())
                .collect();
            if headers.is_empty() || headers.iter().any(|h| h.is_empty()) {
                anyhow::bail!("CSV 表头不能为空，请检查分隔符设置或首行列名");
            }

            let schema_cols = if create_table {
                let auto_cols = build_auto_create_columns(driver_kind, &headers);
                let create_sql = generate_create_table_sql(driver_kind, tbl, &auto_cols, &[]);
                driver
                    .apply_ddl(req.database.as_deref(), &create_sql)
                    .await
                    .with_context(|| format!("自动创建数据表 \"{tbl}\" 失败"))?;
                Vec::new()
            } else {
                driver
                    .get_table_schema(req.database.as_deref(), tbl)
                    .await
                    .ok()
                    .map(|s| s.columns)
                    .unwrap_or_default()
            };

            let col_map: HashMap<String, ColumnDef> = schema_cols
                .into_iter()
                .map(|c| (c.name.to_lowercase(), c))
                .collect();
            let null_mode = req.csv_null_mode.as_deref().unwrap_or("backslash_n");

            let mut segment_rows: Vec<Vec<Value>> = Vec::with_capacity(IMPORT_TX_ROWS.min(1024));
            let mut committed_rows = 0usize;
            let mut first_segment = true;
            let mut last_emit = Instant::now();

            for rec in rdr.records() {
                check_import_cancelled(&cancel, committed_rows)?;
                let record = rec?;
                let mut row_vals = Vec::with_capacity(headers.len());
                for (i, h) in headers.iter().enumerate() {
                    let raw = record.get(i).unwrap_or("");
                    let col_def = col_map.get(&h.to_lowercase());
                    row_vals.push(convert_csv_cell(raw, col_def, null_mode));
                }
                segment_rows.push(row_vals);

                if segment_rows.len() >= IMPORT_TX_ROWS {
                    let seg_len = segment_rows.len();
                    let statements = build_batched_insert_statements(
                        driver_kind,
                        req.database.as_deref(),
                        tbl,
                        &headers,
                        &segment_rows,
                        first_segment && replace_existing,
                        IMPORT_BATCH_SIZE,
                    );
                    driver
                        .execute_batch_in_tx(req.database.as_deref(), &statements)
                        .await?;
                    committed_rows += seg_len;
                    first_segment = false;
                    segment_rows.clear();

                    last_emit = Instant::now();
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "import",
                        "running",
                        committed_rows,
                        None,
                        Some(bytes_read.load(Ordering::Relaxed)),
                        total_bytes,
                        start.elapsed().as_millis() as u64,
                        format!("正在流式导入 CSV · 已写入 {committed_rows} 行"),
                    );
                } else if last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS {
                    last_emit = Instant::now();
                    let processed = committed_rows + segment_rows.len();
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "import",
                        "running",
                        processed,
                        None,
                        Some(bytes_read.load(Ordering::Relaxed)),
                        total_bytes,
                        start.elapsed().as_millis() as u64,
                        format!("正在读取并写入 CSV · 已处理 {processed} 行"),
                    );
                }
            }

            check_import_cancelled(&cancel, committed_rows)?;

            if !segment_rows.is_empty() || (first_segment && replace_existing) {
                let seg_len = segment_rows.len();
                let statements = build_batched_insert_statements(
                    driver_kind,
                    req.database.as_deref(),
                    tbl,
                    &headers,
                    &segment_rows,
                    first_segment && replace_existing,
                    IMPORT_BATCH_SIZE,
                );
                driver
                    .execute_batch_in_tx(req.database.as_deref(), &statements)
                    .await?;
                committed_rows += seg_len;
            }

            let elapsed = start.elapsed().as_millis() as u64;
            let suffix = if create_table {
                "（已自动建表）"
            } else if replace_existing {
                "（已清空并重新写入）"
            } else {
                ""
            };
            Ok(ImportResult {
                rows_imported: committed_rows,
                execution_ms: elapsed,
                message: format!(
                    "CSV 导入完成 · 共写入 {committed_rows} 行{suffix}（耗时 {elapsed}ms）"
                ),
            })
        }
        TransferFormat::Xlsx => {
            let tbl = req
                .table_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("导入 Excel 需要指定目标数据表")?;
            drop(file);

            let input_path = req.input_path.clone();
            let sheet_pref = req.sheet_name.clone();
            let (headers, raw_rows) = tokio::task::spawn_blocking(
                move || -> Result<(Vec<String>, Vec<Vec<XlsxData>>)> {
                    let mut wb = open_workbook_auto(&input_path)
                        .with_context(|| format!("读取 Excel 文件失败: {input_path}"))?;
                    let sheets: Vec<String> = wb.sheet_names();
                    if sheets.is_empty() {
                        anyhow::bail!("Excel 工作簿中没有可用的工作表");
                    }
                    let target_sheet = sheet_pref
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && sheets.iter().any(|n| n == s))
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| sheets[0].clone());
                    let range = wb
                        .worksheet_range(&target_sheet)
                        .with_context(|| format!("读取工作表 \"{target_sheet}\" 失败"))?;
                    let mut iter = range.rows();
                    let Some(header_row) = iter.next() else {
                        anyhow::bail!("工作表 \"{target_sheet}\" 为空，缺少表头行");
                    };
                    let mut headers: Vec<String> = header_row
                        .iter()
                        .enumerate()
                        .map(|(i, cell)| {
                            let s = cell.to_string().trim().to_string();
                            if s.is_empty() {
                                format!("col_{}", i + 1)
                            } else {
                                s
                            }
                        })
                        .collect();
                    while headers.last().map(|s| s.starts_with("col_")).unwrap_or(false)
                        && header_row
                            .get(headers.len() - 1)
                            .map(|c| matches!(c, XlsxData::Empty))
                            .unwrap_or(false)
                    {
                        headers.pop();
                    }
                    if headers.is_empty() || headers.iter().any(|h| h.is_empty()) {
                        anyhow::bail!("Excel 表头不能为空，请检查首行列名");
                    }
                    let mut data_rows = Vec::new();
                    for r in iter {
                        let all_empty = (0..headers.len()).all(|i| {
                            r.get(i)
                                .map(|c| matches!(c, XlsxData::Empty))
                                .unwrap_or(true)
                        });
                        if !all_empty {
                            data_rows.push(r.to_vec());
                        }
                    }
                    Ok((headers, data_rows))
                },
            )
            .await
            .map_err(|e| anyhow::anyhow!("解析 Excel 线程异常终止: {e}"))??;

            let schema_cols = if create_table {
                let auto_cols = build_auto_create_columns(driver_kind, &headers);
                let create_sql = generate_create_table_sql(driver_kind, tbl, &auto_cols, &[]);
                driver
                    .apply_ddl(req.database.as_deref(), &create_sql)
                    .await
                    .with_context(|| format!("自动创建数据表 \"{tbl}\" 失败"))?;
                Vec::new()
            } else {
                driver
                    .get_table_schema(req.database.as_deref(), tbl)
                    .await
                    .ok()
                    .map(|s| s.columns)
                    .unwrap_or_default()
            };

            let col_map: HashMap<String, ColumnDef> = schema_cols
                .into_iter()
                .map(|c| (c.name.to_lowercase(), c))
                .collect();
            let null_mode = req.csv_null_mode.as_deref().unwrap_or("backslash_n");
            let total_excel_rows = raw_rows.len();

            let mut committed_rows = 0usize;
            let mut first_segment = true;

            for chunk in raw_rows.chunks(IMPORT_TX_ROWS) {
                check_import_cancelled(&cancel, committed_rows)?;
                let converted: Vec<Vec<Value>> = chunk
                    .iter()
                    .map(|r| {
                        headers
                            .iter()
                            .enumerate()
                            .map(|(i, h)| {
                                let cell = r.get(i).unwrap_or(&XlsxData::Empty);
                                let col_def = col_map.get(&h.to_lowercase());
                                xlsx_cell_to_value(cell, col_def, null_mode)
                            })
                            .collect()
                    })
                    .collect();

                let seg_len = converted.len();
                let statements = build_batched_insert_statements(
                    driver_kind,
                    req.database.as_deref(),
                    tbl,
                    &headers,
                    &converted,
                    first_segment && replace_existing,
                    IMPORT_BATCH_SIZE,
                );
                driver
                    .execute_batch_in_tx(req.database.as_deref(), &statements)
                    .await?;
                committed_rows += seg_len;
                first_segment = false;

                emit_progress(
                    progress_cb.as_ref(),
                    &task_id,
                    "import",
                    "running",
                    committed_rows,
                    Some(total_excel_rows as u64),
                    None,
                    total_bytes,
                    start.elapsed().as_millis() as u64,
                    format!("正在写入 Excel 数据 · {committed_rows} / {total_excel_rows} 行"),
                );
            }

            if first_segment && replace_existing {
                let statements = build_batched_insert_statements(
                    driver_kind,
                    req.database.as_deref(),
                    tbl,
                    &headers,
                    &[],
                    true,
                    IMPORT_BATCH_SIZE,
                );
                driver
                    .execute_batch_in_tx(req.database.as_deref(), &statements)
                    .await?;
            }

            let elapsed = start.elapsed().as_millis() as u64;
            let suffix = if create_table {
                "（已自动建表）"
            } else if replace_existing {
                "（已清空并重新写入）"
            } else {
                ""
            };
            Ok(ImportResult {
                rows_imported: committed_rows,
                execution_ms: elapsed,
                message: format!(
                    "Excel 导入完成 · 共写入 {committed_rows} 行{suffix}（耗时 {elapsed}ms）"
                ),
            })
        }
        TransferFormat::Json => {
            let tbl = req
                .table_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("导入 JSON 需要指定目标数据表")?;

            let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<Map<String, Value>>>(4);
            let bytes_read_clone = bytes_read.clone();
            let cancel_clone = cancel.clone();

            let reader_handle = tokio::task::spawn_blocking(move || -> Result<usize> {
                let reader = BufReader::with_capacity(
                    IO_BUFFER_BYTES,
                    CountingBomReader::new(file, bytes_read_clone),
                );
                let mut de = serde_json::Deserializer::from_reader(reader);
                let total = de
                    .deserialize_seq(JsonChunkVisitor {
                        tx: &tx,
                        cancel: &cancel_clone,
                        chunk_size: IMPORT_BATCH_SIZE,
                    })
                    .map_err(|e| {
                        let msg = e.to_string();
                        if msg.contains("CANCELLED") {
                            anyhow::anyhow!("已取消导入任务")
                        } else {
                            anyhow::anyhow!("JSON 导入文件必须是对象数组 [{{...}}, ...]: {msg}")
                        }
                    })?;
                Ok(total)
            });

            let mut committed_rows = 0usize;
            let mut buffered_rows = 0usize;
            let mut segment_stmts: Vec<String> = Vec::new();
            let mut first_segment = true;
            let mut table_created = false;
            let mut last_emit = Instant::now();

            while let Some(chunk) = rx.recv().await {
                check_import_cancelled(&cancel, committed_rows)?;
                if chunk.is_empty() {
                    continue;
                }

                let mut columns: Vec<String> = Vec::new();
                let mut seen: HashSet<String> = HashSet::new();
                for obj in &chunk {
                    for key in obj.keys() {
                        if seen.insert(key.clone()) {
                            columns.push(key.clone());
                        }
                    }
                }

                if create_table && !table_created {
                    if columns.is_empty() {
                        anyhow::bail!("JSON 数组为空或缺少字段，无法自动创建数据表");
                    }
                    let auto_cols = build_auto_create_columns(driver_kind, &columns);
                    let create_sql = generate_create_table_sql(driver_kind, tbl, &auto_cols, &[]);
                    driver
                        .apply_ddl(req.database.as_deref(), &create_sql)
                        .await
                        .with_context(|| format!("自动创建数据表 \"{tbl}\" 失败"))?;
                    table_created = true;
                }

                let rows: Vec<Vec<Value>> = chunk
                    .into_iter()
                    .map(|mut obj| {
                        columns
                            .iter()
                            .map(|c| obj.remove(c).unwrap_or(Value::Null))
                            .collect()
                    })
                    .collect();
                let chunk_len = rows.len();
                let need_replace_now = first_segment && replace_existing && segment_stmts.is_empty();
                let chunk_stmts = build_batched_insert_statements(
                    driver_kind,
                    req.database.as_deref(),
                    tbl,
                    &columns,
                    &rows,
                    need_replace_now,
                    IMPORT_BATCH_SIZE,
                );
                segment_stmts.extend(chunk_stmts);
                buffered_rows += chunk_len;

                if buffered_rows >= IMPORT_TX_ROWS {
                    driver
                        .execute_batch_in_tx(req.database.as_deref(), &segment_stmts)
                        .await?;
                    committed_rows += buffered_rows;
                    buffered_rows = 0;
                    segment_stmts.clear();
                    first_segment = false;

                    last_emit = Instant::now();
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "import",
                        "running",
                        committed_rows,
                        None,
                        Some(bytes_read.load(Ordering::Relaxed)),
                        total_bytes,
                        start.elapsed().as_millis() as u64,
                        format!("正在流式导入 JSON · 已写入 {committed_rows} 行"),
                    );
                } else if last_emit.elapsed().as_millis() as u64 >= PROGRESS_INTERVAL_MS {
                    last_emit = Instant::now();
                    let processed = committed_rows + buffered_rows;
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "import",
                        "running",
                        processed,
                        None,
                        Some(bytes_read.load(Ordering::Relaxed)),
                        total_bytes,
                        start.elapsed().as_millis() as u64,
                        format!("正在流式解析 JSON · 已处理 {processed} 行"),
                    );
                }
            }

            let reader_res = reader_handle
                .await
                .map_err(|e| anyhow::anyhow!("JSON 解析线程异常终止: {e}"))?;
            reader_res?;

            check_import_cancelled(&cancel, committed_rows)?;

            if !segment_stmts.is_empty() || (first_segment && replace_existing) {
                if segment_stmts.is_empty() && first_segment && replace_existing {
                    let qtable = quote_table_name(driver_kind, req.database.as_deref(), tbl);
                    segment_stmts.push(format!("DELETE FROM {qtable}"));
                }
                driver
                    .execute_batch_in_tx(req.database.as_deref(), &segment_stmts)
                    .await?;
                committed_rows += buffered_rows;
            }

            if create_table && !table_created {
                anyhow::bail!("JSON 数组为空或缺少字段，无法自动创建数据表");
            }

            let elapsed = start.elapsed().as_millis() as u64;
            let suffix = if create_table {
                "（已自动建表）"
            } else if replace_existing {
                "（已清空并重新写入）"
            } else {
                ""
            };
            Ok(ImportResult {
                rows_imported: committed_rows,
                execution_ms: elapsed,
                message: format!(
                    "JSON 导入完成 · 共写入 {committed_rows} 行{suffix}（耗时 {elapsed}ms）"
                ),
            })
        }
    };

    match &res {
        Ok(ok_res) => {
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "import",
                "done",
                ok_res.rows_imported,
                Some(ok_res.rows_imported as u64),
                total_bytes,
                total_bytes,
                ok_res.execution_ms,
                ok_res.message.clone(),
            );
        }
        Err(err) => {
            let is_cancelled = cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false);
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "import",
                if is_cancelled { "cancelled" } else { "error" },
                0,
                None,
                Some(bytes_read.load(Ordering::Relaxed)),
                total_bytes,
                start.elapsed().as_millis() as u64,
                format!("{err:#}"),
            );
        }
    }

    res
}

fn sanitize_constraint_part(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "tbl".to_string()
    } else {
        trimmed.to_string()
    }
}

fn rewrite_index_name(target_table: &str, orig_name: &str, seq: usize) -> String {
    let t_part = sanitize_constraint_part(target_table);
    let o_part = sanitize_constraint_part(orig_name);
    let candidate = format!("idx_{t_part}_{o_part}");
    if candidate.len() <= 58 {
        candidate
    } else {
        let suffix = format!("_{seq}");
        let keep = 58usize.saturating_sub(suffix.len());
        format!("{}{}", &candidate[..keep], suffix)
    }
}

struct CopyBatchSink {
    batch_size: usize,
    buf: Vec<Vec<Value>>,
    tx: tokio::sync::mpsc::Sender<Vec<Vec<Value>>>,
    cancel: Option<Arc<AtomicBool>>,
}

impl CopyBatchSink {
    fn flush_buf(&mut self) -> Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = std::mem::replace(&mut self.buf, Vec::with_capacity(self.batch_size));
        let is_multi_thread = tokio::runtime::Handle::try_current()
            .map(|h| matches!(h.runtime_flavor(), tokio::runtime::RuntimeFlavor::MultiThread))
            .unwrap_or(false);

        if is_multi_thread {
            tokio::task::block_in_place(|| self.tx.blocking_send(chunk))
                .map_err(|_| anyhow::anyhow!("目标写入通道已关闭"))?;
            return Ok(());
        }

        let mut pending = Some(chunk);
        loop {
            if self
                .cancel
                .as_deref()
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false)
            {
                anyhow::bail!("已取消复制表");
            }
            let item = pending.take().unwrap();
            match self.tx.try_send(item) {
                Ok(()) => return Ok(()),
                Err(tokio::sync::mpsc::error::TrySendError::Full(back)) => {
                    pending = Some(back);
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                    anyhow::bail!("目标写入通道已关闭");
                }
            }
        }
    }
}

impl RowStreamSink for CopyBatchSink {
    fn on_columns(&mut self, _columns: Vec<QueryColumnMeta>) -> Result<()> {
        Ok(())
    }

    fn on_row(&mut self, row: Vec<Value>) -> Result<()> {
        if self
            .cancel
            .as_deref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            anyhow::bail!("已取消复制表");
        }
        self.buf.push(row);
        if self.buf.len() >= self.batch_size {
            self.flush_buf()?;
        }
        Ok(())
    }
}

pub async fn run_copy_table_with_progress(
    source_drv: Arc<dyn SqlDatabaseDriver>,
    target_drv: Arc<dyn SqlDatabaseDriver>,
    req: &CopyTableRequest,
    same_connection: bool,
    cancel_flag: Option<Arc<AtomicBool>>,
    cancel_ctx: Option<QueryCancelContext>,
    progress_cb: Option<ProgressCallback>,
) -> Result<CopyTableResult> {
    let start = Instant::now();
    let task_id = req
        .task_id
        .clone()
        .unwrap_or_else(|| "copy_table".to_string());
    let source_driver = source_drv.driver_kind();
    let target_driver = target_drv.driver_kind();

    let src_table = req.source_table.trim();
    let dst_table = req.target_table.trim();
    if src_table.is_empty() {
        anyhow::bail!("源表名称不能为空");
    }
    if dst_table.is_empty() {
        anyhow::bail!("目标表名称不能为空");
    }

    let target_db_check = req
        .target_database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(if target_driver == DbDriver::Sqlite {
            Some("main")
        } else {
            None
        });
    if let Some(db_name) = target_db_check {
        if let Ok(existing_objs) = target_drv.list_database_tables(db_name).await {
            let exists = existing_objs.iter().any(|obj| {
                (obj.kind.eq_ignore_ascii_case("table") || obj.kind.eq_ignore_ascii_case("view"))
                    && obj.name.eq_ignore_ascii_case(dst_table)
            });
            if exists {
                anyhow::bail!("目标表 \"{dst_table}\" 已存在，请更换表名后再粘贴");
            }
        }
    }

    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "copy_table",
        "creating",
        0,
        None,
        None,
        None,
        start.elapsed().as_millis() as u64,
        format!("正在读取源表 {src_table} 结构并创建目标表 {dst_table}..."),
    );

    let schema = source_drv
        .get_table_schema(req.source_database.as_deref(), src_table)
        .await
        .with_context(|| format!("读取源表 \"{src_table}\" 结构失败"))?;

    if schema.columns.is_empty() {
        anyhow::bail!("源表 \"{src_table}\" 没有可复制的列定义");
    }

    let q_dst = quote_table_name(target_driver, req.target_database.as_deref(), dst_table);
    let q_dst_local = quote_table_name(target_driver, None, dst_table);

    if same_connection && source_driver == DbDriver::Mysql && target_driver == DbDriver::Mysql {
        let q_src = quote_table_name(DbDriver::Mysql, req.source_database.as_deref(), src_table);
        let like_ddl = format!("CREATE TABLE {q_dst} LIKE {q_src};");
        target_drv
            .apply_ddl(req.target_database.as_deref(), &like_ddl)
            .await
            .with_context(|| format!("创建目标表 \"{dst_table}\" 失败"))?;
    } else {
        let rewritten_indexes: Vec<IndexDef> = schema
            .indexes
            .iter()
            .enumerate()
            .map(|(idx, i)| IndexDef {
                name: rewrite_index_name(dst_table, &i.name, idx + 1),
                columns: i.columns.clone(),
                is_unique: i.is_unique,
                method: i.method.clone(),
            })
            .collect();

        let same_db_context = same_connection
            && source_driver == target_driver
            && req.source_database == req.target_database;
        let rewritten_fks: Vec<ForeignKeyDef> = if same_db_context {
            schema
                .foreign_keys
                .iter()
                .enumerate()
                .map(|(idx, fk)| ForeignKeyDef {
                    name: format!("fk_{}", rewrite_index_name(dst_table, &fk.name, idx + 1)),
                    columns: fk.columns.clone(),
                    ref_table: fk.ref_table.clone(),
                    ref_columns: fk.ref_columns.clone(),
                    on_delete: fk.on_delete.clone(),
                    on_update: fk.on_update.clone(),
                })
                .collect()
        } else {
            Vec::new()
        };

        let create_ddl = generate_create_table_sql_ext(
            target_driver,
            dst_table,
            &schema.columns,
            &rewritten_indexes,
            &rewritten_fks,
            schema.table_comment.as_deref(),
        );
        target_drv
            .apply_ddl(req.target_database.as_deref(), &create_ddl)
            .await
            .with_context(|| format!("创建目标表 \"{dst_table}\" 失败"))?;
    }

    let mut rows_copied: u64 = 0;

    if req.include_data {
        if cancel_flag
            .as_deref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            anyhow::bail!("已取消复制表（目标表结构已创建）");
        }

        let estimated_rows = source_drv
            .estimate_table_rows(req.source_database.as_deref(), src_table)
            .await;

        if same_connection && source_driver == target_driver {
            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "copy_table",
                "copying",
                0,
                estimated_rows,
                None,
                None,
                start.elapsed().as_millis() as u64,
                "正在数据库服务端快速复制表数据...",
            );

            let q_src = quote_table_name(source_driver, req.source_database.as_deref(), src_table);
            let col_names_joined: String = schema
                .columns
                .iter()
                .map(|c| quote_ident(target_driver, &c.name))
                .collect::<Vec<_>>()
                .join(", ");

            let copy_sql = if target_driver == DbDriver::Mysql {
                format!("INSERT INTO {q_dst} SELECT * FROM {q_src};")
            } else if target_driver == DbDriver::Mssql
                && schema.columns.iter().any(|c| c.auto_increment)
            {
                format!(
                    "SET IDENTITY_INSERT {q_dst} ON;\nINSERT INTO {q_dst} ({col_names_joined}) SELECT {col_names_joined} FROM {q_src};\nSET IDENTITY_INSERT {q_dst} OFF;"
                )
            } else {
                format!(
                    "INSERT INTO {q_dst} ({col_names_joined}) SELECT {col_names_joined} FROM {q_src};"
                )
            };

            let qr = target_drv
                .execute_sql_cancellable(req.target_database.as_deref(), &copy_sql, cancel_ctx)
                .await
                .with_context(|| format!("服务端复制表数据到 \"{dst_table}\" 失败"))?;
            rows_copied = qr.affected_rows;
        } else {
            let col_names: Vec<String> = schema.columns.iter().map(|c| c.name.clone()).collect();
            let select_cols: String = col_names
                .iter()
                .map(|c| quote_ident(source_driver, c))
                .collect::<Vec<_>>()
                .join(", ");
            let q_src = quote_table_name(source_driver, req.source_database.as_deref(), src_table);
            let select_sql = format!("SELECT {select_cols} FROM {q_src}");

            let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<Vec<Value>>>(4);
            let src_drv_cloned = source_drv.clone();
            let src_db_owned = req.source_database.clone();
            let cancel_for_producer = cancel_flag.clone();

            let producer_handle = tokio::spawn(async move {
                let mut sink = CopyBatchSink {
                    batch_size: IMPORT_BATCH_SIZE,
                    buf: Vec::with_capacity(IMPORT_BATCH_SIZE),
                    tx,
                    cancel: cancel_for_producer.clone(),
                };
                src_drv_cloned
                    .stream_query(
                        src_db_owned.as_deref(),
                        &select_sql,
                        cancel_for_producer,
                        &mut sink,
                    )
                    .await?;
                sink.flush_buf()?;
                Ok::<(), anyhow::Error>(())
            });

            let has_mssql_identity =
                target_driver == DbDriver::Mssql && schema.columns.iter().any(|c| c.auto_increment);
            let mut last_emit = Instant::now();

            emit_progress(
                progress_cb.as_ref(),
                &task_id,
                "copy_table",
                "copying",
                0,
                estimated_rows,
                None,
                None,
                start.elapsed().as_millis() as u64,
                "正在跨库流式复制表数据...",
            );

            while let Some(batch) = rx.recv().await {
                if cancel_flag
                    .as_deref()
                    .map(|f| f.load(Ordering::Relaxed))
                    .unwrap_or(false)
                {
                    drop(rx);
                    let _ = producer_handle.await;
                    anyhow::bail!("已取消复制表（已复制 {rows_copied} 行）");
                }
                let batch_len = batch.len() as u64;
                let mut stmts = build_batched_insert_statements(
                    target_driver,
                    req.target_database.as_deref(),
                    dst_table,
                    &col_names,
                    &batch,
                    false,
                    200,
                );
                if has_mssql_identity && !stmts.is_empty() {
                    let mut wrapped = Vec::with_capacity(stmts.len() + 2);
                    wrapped.push(format!("SET IDENTITY_INSERT {q_dst_local} ON"));
                    wrapped.append(&mut stmts);
                    wrapped.push(format!("SET IDENTITY_INSERT {q_dst_local} OFF"));
                    stmts = wrapped;
                }
                target_drv
                    .execute_batch_in_tx(req.target_database.as_deref(), &stmts)
                    .await
                    .with_context(|| format!("写入目标表 \"{dst_table}\" 数据失败"))?;
                rows_copied += batch_len;

                if last_emit.elapsed().as_millis() >= PROGRESS_INTERVAL_MS as u128 {
                    last_emit = Instant::now();
                    emit_progress(
                        progress_cb.as_ref(),
                        &task_id,
                        "copy_table",
                        "copying",
                        rows_copied as usize,
                        estimated_rows,
                        None,
                        None,
                        start.elapsed().as_millis() as u64,
                        format!("已复制 {rows_copied} 行数据..."),
                    );
                }
            }

            producer_handle
                .await
                .map_err(|e| anyhow::anyhow!("流式读取源表任务异常终止: {e}"))??;
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if req.include_data {
        format!("已复制表 \"{dst_table}\"（共 {rows_copied} 行，耗时 {elapsed_ms}ms）")
    } else {
        format!("已复制表结构 \"{dst_table}\"（耗时 {elapsed_ms}ms）")
    };

    emit_progress(
        progress_cb.as_ref(),
        &task_id,
        "copy_table",
        "done",
        rows_copied as usize,
        Some(rows_copied),
        None,
        None,
        elapsed_ms,
        message.clone(),
    );

    Ok(CopyTableResult {
        target_table: dst_table.to_string(),
        rows_copied,
        execution_ms: elapsed_ms,
        message,
    })
}

pub fn encode_csv_cell(v: &Value, null_mode: &str) -> String {
    match v {
        Value::Null => match null_mode {
            "empty" => String::new(),
            "literal_null" => "NULL".to_string(),
            _ => r"\N".to_string(),
        },
        Value::String(s) => {
            if null_mode == "backslash_n" {
                s.replace('\\', r"\\")
            } else {
                s.clone()
            }
        }
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => {
            let s = other.to_string();
            if null_mode == "backslash_n" {
                s.replace('\\', r"\\")
            } else {
                s
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xlsx_export_and_import_roundtrip() {
        let mut out_path = std::env::temp_dir();
        out_path.push(format!("ferrodb_test_{}.xlsx", std::process::id()));
        let path_str = out_path.to_string_lossy().to_string();

        let cols = vec![
            QueryColumnMeta {
                name: "id".to_string(),
                data_type: "INT".to_string(),
                is_primary_key: true,
            },
            QueryColumnMeta {
                name: "name".to_string(),
                data_type: "VARCHAR".to_string(),
                is_primary_key: false,
            },
            QueryColumnMeta {
                name: "active".to_string(),
                data_type: "BOOLEAN".to_string(),
                is_primary_key: false,
            },
            QueryColumnMeta {
                name: "note".to_string(),
                data_type: "TEXT".to_string(),
                is_primary_key: false,
            },
        ];
        let rows = vec![
            vec![
                Value::from(1),
                Value::from("Alice"),
                Value::from(true),
                Value::Null,
            ],
            vec![
                Value::from(2),
                Value::from("Bob"),
                Value::from(false),
                Value::from("ok"),
            ],
        ];

        let res = write_exported_result(
            DbDriver::Mysql,
            Some("test_db"),
            Some("users"),
            &cols,
            &rows,
            TransferFormat::Xlsx,
            &path_str,
            None,
            None,
            None,
        )
        .expect("export xlsx");
        assert_eq!(res.rows_exported, 2);

        let mut wb = open_workbook_auto(&path_str).expect("open xlsx");
        let sheets = wb.sheet_names();
        assert_eq!(sheets, vec!["Sheet1".to_string()]);
        let range = wb.worksheet_range("Sheet1").expect("read Sheet1");
        let parsed: Vec<Vec<XlsxData>> = range.rows().map(|r| r.to_vec()).collect();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0][0].to_string(), "id");
        assert_eq!(parsed[0][1].to_string(), "name");
        assert_eq!(parsed[1][1].to_string(), "Alice");
        assert_eq!(
            xlsx_cell_to_value(&parsed[1][0], None, "auto"),
            Value::from(1)
        );
        assert_eq!(
            xlsx_cell_to_value(&parsed[1][2], None, "auto"),
            Value::from(true)
        );
        assert_eq!(xlsx_cell_to_value(&parsed[1][3], None, "auto"), Value::Null);

        let _ = fs::remove_file(&out_path);
    }
}
