use crate::models::{ColumnDef, DbDriver, IndexDef};
use std::collections::HashSet;

pub fn quote_ident(driver: DbDriver, ident: &str) -> String {
    match driver {
        DbDriver::Mysql => format!("`{}`", ident.replace('`', "``")),
        DbDriver::Mssql => {
            // Support schema.table like dbo.Invoices -> [dbo].[Invoices]
            ident
                .split('.')
                .map(|part| format!("[{}]", part.replace(']', "]]")))
                .collect::<Vec<_>>()
                .join(".")
        }
        _ => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

pub fn quote_table_name(driver: DbDriver, database: Option<&str>, table_name: &str) -> String {
    match driver {
        DbDriver::Postgres => table_name
            .split('.')
            .map(|part| quote_ident(DbDriver::Postgres, part))
            .collect::<Vec<_>>()
            .join("."),
        DbDriver::Mssql => quote_ident(DbDriver::Mssql, table_name),
        DbDriver::Mysql => {
            if table_name.contains('.') {
                table_name
                    .split('.')
                    .map(|part| quote_ident(DbDriver::Mysql, part))
                    .collect::<Vec<_>>()
                    .join(".")
            } else if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!(
                    "{}.{}",
                    quote_ident(DbDriver::Mysql, db),
                    quote_ident(DbDriver::Mysql, table_name)
                )
            } else {
                quote_ident(DbDriver::Mysql, table_name)
            }
        }
        DbDriver::Oracle => {
            if table_name.contains('.') {
                table_name
                    .split('.')
                    .map(|part| quote_ident(DbDriver::Oracle, part))
                    .collect::<Vec<_>>()
                    .join(".")
            } else if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!(
                    "{}.{}",
                    quote_ident(DbDriver::Oracle, db),
                    quote_ident(DbDriver::Oracle, table_name)
                )
            } else {
                quote_ident(DbDriver::Oracle, table_name)
            }
        }
        _ => quote_ident(driver, table_name),
    }
}

pub fn format_col_def(driver: DbDriver, col: &ColumnDef, include_inline_pk: bool) -> String {
    let mut parts = Vec::new();
    parts.push(quote_ident(driver, &col.name));

    let dt = if let Some(len) = &col.length {
        let trimmed = len.trim();
        if !trimmed.is_empty() && !col.data_type.contains('(') {
            format!("{}({})", col.data_type, trimmed)
        } else {
            col.data_type.clone()
        }
    } else {
        col.data_type.clone()
    };
    parts.push(dt);

    if !col.nullable {
        parts.push("NOT NULL".to_string());
    } else if driver == DbDriver::Mysql || driver == DbDriver::Mssql {
        parts.push("NULL".to_string());
    }

    if let Some(def) = &col.default_value {
        let trimmed = def.trim();
        if !trimmed.is_empty() {
            if trimmed.eq_ignore_ascii_case("AUTOINCREMENT") && driver == DbDriver::Sqlite {
                // handled with inline PK if needed
            } else if trimmed.eq_ignore_ascii_case("AUTO_INCREMENT") && driver == DbDriver::Mysql {
                parts.push("AUTO_INCREMENT".to_string());
            } else {
                parts.push(format!("DEFAULT {trimmed}"));
            }
        }
    }

    if include_inline_pk && col.is_primary_key {
        parts.push("PRIMARY KEY".to_string());
        if driver == DbDriver::Sqlite
            && col
                .default_value
                .as_deref()
                .map(|d| d.eq_ignore_ascii_case("AUTOINCREMENT"))
                .unwrap_or(false)
        {
            parts.push("AUTOINCREMENT".to_string());
        }
    }

    if driver == DbDriver::Mysql {
        if let Some(c) = &col.comment {
            if !c.trim().is_empty() {
                parts.push(format!("COMMENT '{}'", c.replace('\'', "''")));
            }
        }
    }

    parts.join(" ")
}

fn normalize_comment(comment: &Option<String>) -> Option<&str> {
    comment.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn escape_sql_literal(s: &str) -> String {
    s.replace('\'', "''")
}

fn split_schema_table(driver: DbDriver, table_name: &str) -> (&str, &str) {
    if let Some((schema, tbl)) = table_name.split_once('.') {
        (schema, tbl)
    } else {
        let default_schema = match driver {
            DbDriver::Mssql => "dbo",
            _ => "public",
        };
        (default_schema, table_name)
    }
}

pub fn generate_column_comment_sql(
    driver: DbDriver,
    table_name: &str,
    col_name: &str,
    old_comment: Option<&str>,
    new_comment: Option<&str>,
) -> Option<String> {
    match driver {
        DbDriver::Mssql => {
            let (schema, tbl) = split_schema_table(driver, table_name);
            let s = escape_sql_literal(schema);
            let t = escape_sql_literal(tbl);
            let c = escape_sql_literal(col_name);
            match (old_comment, new_comment) {
                (None, Some(v)) => Some(format!(
                    "EXEC sp_addextendedproperty N'MS_Description', N'{}', N'SCHEMA', N'{s}', N'TABLE', N'{t}', N'COLUMN', N'{c}';",
                    escape_sql_literal(v)
                )),
                (Some(_), Some(v)) => Some(format!(
                    "EXEC sp_updateextendedproperty N'MS_Description', N'{}', N'SCHEMA', N'{s}', N'TABLE', N'{t}', N'COLUMN', N'{c}';",
                    escape_sql_literal(v)
                )),
                (Some(_), None) => Some(format!(
                    "EXEC sp_dropextendedproperty N'MS_Description', N'SCHEMA', N'{s}', N'TABLE', N'{t}', N'COLUMN', N'{c}';"
                )),
                (None, None) => None,
            }
        }
        DbDriver::Postgres | DbDriver::Oracle => {
            let qtable = if let Some((schema, tbl)) = table_name.split_once('.') {
                format!("{}.{}", quote_ident(driver, schema), quote_ident(driver, tbl))
            } else {
                quote_ident(driver, table_name)
            };
            let qcol = quote_ident(driver, col_name);
            match (old_comment, new_comment) {
                (_, Some(v)) => Some(format!(
                    "COMMENT ON COLUMN {qtable}.{qcol} IS '{}';",
                    escape_sql_literal(v)
                )),
                (Some(_), None) => Some(if driver == DbDriver::Oracle {
                    format!("COMMENT ON COLUMN {qtable}.{qcol} IS '';")
                } else {
                    format!("COMMENT ON COLUMN {qtable}.{qcol} IS NULL;")
                }),
                (None, None) => None,
            }
        }
        _ => None,
    }
}

pub fn generate_create_table_sql(
    driver: DbDriver,
    table_name: &str,
    columns: &[ColumnDef],
    indexes: &[IndexDef],
) -> String {
    if columns.is_empty() {
        return "-- 请先添加至少一个字段".to_string();
    }

    let pk_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| quote_ident(driver, &c.name))
        .collect();

    let single_sqlite_autoinc = driver == DbDriver::Sqlite
        && pk_cols.len() == 1
        && columns.iter().any(|c| {
            c.is_primary_key
                && c.default_value
                    .as_deref()
                    .map(|d| d.eq_ignore_ascii_case("AUTOINCREMENT"))
                    .unwrap_or(false)
        });

    let mut lines: Vec<String> = columns
        .iter()
        .map(|c| format!("  {}", format_col_def(driver, c, single_sqlite_autoinc)))
        .collect();

    if !pk_cols.is_empty() && !single_sqlite_autoinc {
        lines.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
    }

    let qtable = quote_table_name(driver, None, table_name);
    let mut stmts = vec![format!(
        "CREATE TABLE {qtable} (\n{}\n);",
        lines.join(",\n")
    )];

    for idx in indexes {
        if idx.name.eq_ignore_ascii_case("PRIMARY") || idx.columns.is_empty() {
            continue;
        }
        stmts.push(generate_create_index_sql(driver, table_name, idx));
    }

    if matches!(driver, DbDriver::Mssql | DbDriver::Postgres | DbDriver::Oracle) {
        for col in columns {
            if let Some(comment) = normalize_comment(&col.comment) {
                if let Some(sql) =
                    generate_column_comment_sql(driver, table_name, &col.name, None, Some(comment))
                {
                    stmts.push(sql);
                }
            }
        }
    }

    stmts.join("\n\n")
}

pub fn generate_create_index_sql(driver: DbDriver, table_name: &str, idx: &IndexDef) -> String {
    let uniq = if idx.is_unique { "UNIQUE " } else { "" };
    let cols = idx
        .columns
        .iter()
        .map(|c| quote_ident(driver, c))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "CREATE {uniq}INDEX {} ON {} ({});",
        quote_ident(driver, &idx.name),
        quote_table_name(driver, None, table_name),
        cols
    )
}

pub fn generate_alter_ddl(
    driver: DbDriver,
    table_name: &str,
    original_cols: &[ColumnDef],
    desired_cols: &[ColumnDef],
    original_indexes: &[IndexDef],
    desired_indexes: &[IndexDef],
) -> String {
    let mut stmts = Vec::new();
    let orig_names: HashSet<&str> = original_cols.iter().map(|c| c.name.as_str()).collect();
    let desired_names: HashSet<&str> = desired_cols.iter().map(|c| c.name.as_str()).collect();

    let qtable = quote_table_name(driver, None, table_name);

    // Dropped columns
    for old_col in original_cols {
        if !desired_names.contains(old_col.name.as_str()) {
            stmts.push(format!(
                "ALTER TABLE {qtable} DROP COLUMN {};",
                quote_ident(driver, &old_col.name)
            ));
        }
    }

    // Added columns
    for new_col in desired_cols {
        if !orig_names.contains(new_col.name.as_str()) {
            let add_kw = if matches!(driver, DbDriver::Mssql | DbDriver::Oracle) {
                "ADD"
            } else {
                "ADD COLUMN"
            };
            stmts.push(format!(
                "ALTER TABLE {qtable} {add_kw} {};",
                format_col_def(driver, new_col, false)
            ));
            if matches!(driver, DbDriver::Mssql | DbDriver::Postgres | DbDriver::Oracle) {
                if let Some(comment) = normalize_comment(&new_col.comment) {
                    if let Some(sql) = generate_column_comment_sql(
                        driver,
                        table_name,
                        &new_col.name,
                        None,
                        Some(comment),
                    ) {
                        stmts.push(sql);
                    }
                }
            }
        }
    }

    // Modified columns (best-effort dialect alter)
    for new_col in desired_cols {
        if let Some(old_col) = original_cols.iter().find(|c| c.name == new_col.name) {
            let struct_changed = old_col.data_type != new_col.data_type
                || old_col.length != new_col.length
                || old_col.nullable != new_col.nullable
                || old_col.default_value != new_col.default_value;
            let old_comment = normalize_comment(&old_col.comment);
            let new_comment = normalize_comment(&new_col.comment);
            let comment_changed = old_comment != new_comment;

            match driver {
                DbDriver::Mysql => {
                    if struct_changed || comment_changed {
                        stmts.push(format!(
                            "ALTER TABLE {qtable} MODIFY COLUMN {};",
                            format_col_def(driver, new_col, false)
                        ));
                    }
                }
                DbDriver::Postgres => {
                    if struct_changed {
                        let dt = if let Some(len) = &new_col.length {
                            if !len.trim().is_empty() && !new_col.data_type.contains('(') {
                                format!("{}({})", new_col.data_type, len.trim())
                            } else {
                                new_col.data_type.clone()
                            }
                        } else {
                            new_col.data_type.clone()
                        };
                        stmts.push(format!(
                            "ALTER TABLE {qtable} ALTER COLUMN {} TYPE {dt};",
                            quote_ident(driver, &new_col.name)
                        ));
                        let null_act = if new_col.nullable { "DROP NOT NULL" } else { "SET NOT NULL" };
                        stmts.push(format!(
                            "ALTER TABLE {qtable} ALTER COLUMN {} {null_act};",
                            quote_ident(driver, &new_col.name)
                        ));
                    }
                    if comment_changed {
                        if let Some(sql) = generate_column_comment_sql(
                            driver,
                            table_name,
                            &new_col.name,
                            old_comment,
                            new_comment,
                        ) {
                            stmts.push(sql);
                        }
                    }
                }
                DbDriver::Mssql => {
                    if struct_changed {
                        stmts.push(format!(
                            "ALTER TABLE {qtable} ALTER COLUMN {};",
                            format_col_def(driver, new_col, false)
                        ));
                    }
                    if comment_changed {
                        if let Some(sql) = generate_column_comment_sql(
                            driver,
                            table_name,
                            &new_col.name,
                            old_comment,
                            new_comment,
                        ) {
                            stmts.push(sql);
                        }
                    }
                }
                DbDriver::Oracle => {
                    if struct_changed {
                        stmts.push(format!(
                            "ALTER TABLE {qtable} MODIFY ({});",
                            format_col_def(driver, new_col, false)
                        ));
                    }
                    if comment_changed {
                        if let Some(sql) = generate_column_comment_sql(
                            driver,
                            table_name,
                            &new_col.name,
                            old_comment,
                            new_comment,
                        ) {
                            stmts.push(sql);
                        }
                    }
                }
                DbDriver::Sqlite => {
                    if struct_changed {
                        stmts.push(format!(
                            "-- SQLite 不支持直接 ALTER COLUMN '{}'，建议新建临时表迁移",
                            new_col.name
                        ));
                    }
                }
                DbDriver::Redis | DbDriver::Mongodb => {}
            }
        }
    }

    // Index diffs
    let orig_idx_names: HashSet<&str> = original_indexes.iter().map(|i| i.name.as_str()).collect();
    let desired_idx_names: HashSet<&str> = desired_indexes.iter().map(|i| i.name.as_str()).collect();

    for old_idx in original_indexes {
        if !old_idx.name.eq_ignore_ascii_case("PRIMARY") && !desired_idx_names.contains(old_idx.name.as_str()) {
            let drop_stmt = match driver {
                DbDriver::Mysql => format!(
                    "DROP INDEX {} ON {qtable};",
                    quote_ident(driver, &old_idx.name),
                ),
                DbDriver::Mssql => format!(
                    "DROP INDEX {} ON {qtable};",
                    quote_ident(driver, &old_idx.name),
                ),
                _ => format!("DROP INDEX {};", quote_ident(driver, &old_idx.name)),
            };
            stmts.push(drop_stmt);
        }
    }

    for new_idx in desired_indexes {
        if !new_idx.name.eq_ignore_ascii_case("PRIMARY")
            && !orig_idx_names.contains(new_idx.name.as_str())
            && !new_idx.columns.is_empty()
        {
            stmts.push(generate_create_index_sql(driver, table_name, new_idx));
        }
    }

    if stmts.is_empty() {
        "-- 暂无结构变更".to_string()
    } else {
        stmts.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_postgres_create_table_ddl() {
        let cols = vec![
            ColumnDef {
                name: "id".into(),
                data_type: "BIGINT".into(),
                length: None,
                nullable: false,
                is_primary_key: true,
                default_value: None,
                comment: None,
            },
            ColumnDef {
                name: "email".into(),
                data_type: "VARCHAR".into(),
                length: Some("128".into()),
                nullable: false,
                is_primary_key: false,
                default_value: None,
                comment: None,
            },
        ];
        let sql = generate_create_table_sql(DbDriver::Postgres, "users", &cols, &[]);
        assert!(sql.contains("CREATE TABLE \"users\""));
        assert!(sql.contains("\"email\" VARCHAR(128) NOT NULL"));
        assert!(sql.contains("PRIMARY KEY (\"id\")"));
    }
}
