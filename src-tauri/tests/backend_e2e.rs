use ferrodb_lib::crypto::VaultCrypto;
use ferrodb_lib::ddl::{generate_alter_ddl, generate_create_table_sql, quote_table_name};
use ferrodb_lib::drivers::postgres::decode_pg_binary_numeric;
use ferrodb_lib::drivers::redis_driver::split_redis_args;
use ferrodb_lib::drivers::sqlite::SqliteDriver;
use ferrodb_lib::drivers::{
    split_sql_statements, statement_expects_result_set, strip_leading_sql_comments,
    QueryCancelContext, SqlDatabaseDriver,
};
use ferrodb_lib::models::{
    BatchMutationRequest, ColumnDef, ConnectionConfig, ConnectionInput, CopyTableRequest,
    CsvPreviewRequest, DbDriver, EnvKind, ExportRequest, ExportResultSetRequest, ImportRequest,
    PageQueryRequest, RowMutation, TransferFormat,
};
use ferrodb_lib::storage::AppStorage;
use ferrodb_lib::transfer::{
    build_batched_insert_statements, preview_csv_import, run_copy_table_with_progress, run_export,
    run_export_result_set, run_export_with_progress, run_import, run_import_with_progress,
    ProgressCallback,
};
use serde_json::{json, Map};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[test]
fn roundtrip_aes_gcm() {
    let vault = VaultCrypto::from_raw_key([42u8; 32]);
    let secret = "P@ssw0rd_测试密码!";
    let encrypted = vault.encrypt(secret).unwrap();
    assert!(encrypted.starts_with("enc:v1:"));
    assert_ne!(encrypted, secret);
    let decrypted = vault.decrypt(&encrypted).unwrap();
    assert_eq!(decrypted, secret);
}

#[test]
fn deserializes_frontend_camelcase_row_mutations() {
    let payload = r#"{
        "connectionId": "conn-1",
        "database": "main",
        "tableName": "items",
        "mutations": [
            { "kind": "update", "primaryKeys": { "id": 1 }, "changes": { "id": 2 } },
            { "kind": "insert", "values": { "code": "SKU-1", "price": 99.5 } },
            { "kind": "delete", "primaryKeys": { "id": 3 } }
        ]
    }"#;

    let req: BatchMutationRequest =
        serde_json::from_str(payload).expect("camelCase payload should deserialize");
    assert_eq!(req.connection_id, "conn-1");
    assert_eq!(req.database.as_deref(), Some("main"));
    assert_eq!(req.table_name, "items");
    assert_eq!(req.mutations.len(), 3);

    match &req.mutations[0] {
        RowMutation::Update {
            primary_keys,
            changes,
        } => {
            assert_eq!(primary_keys.get("id"), Some(&json!(1)));
            assert_eq!(changes.get("id"), Some(&json!(2)));
        }
        other => panic!("expected Update, got {other:?}"),
    }

    match &req.mutations[1] {
        RowMutation::Insert { values } => {
            assert_eq!(values.get("code"), Some(&json!("SKU-1")));
            assert_eq!(values.get("price"), Some(&json!(99.5)));
        }
        other => panic!("expected Insert, got {other:?}"),
    }

    match &req.mutations[2] {
        RowMutation::Delete { primary_keys } => {
            assert_eq!(primary_keys.get("id"), Some(&json!(3)));
        }
        other => panic!("expected Delete, got {other:?}"),
    }
}

#[test]
fn generates_postgres_create_table_ddl() {
    let cols = vec![
        ColumnDef {
            name: "id".into(),
            data_type: "BIGINT".into(),
            length: None,
            nullable: false,
            is_primary_key: true,
            auto_increment: false,
            default_value: None,
            comment: None,
        },
        ColumnDef {
            name: "email".into(),
            data_type: "VARCHAR".into(),
            length: Some("128".into()),
            nullable: false,
            is_primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
        },
    ];
    let sql = generate_create_table_sql(DbDriver::Postgres, "users", &cols, &[]);
    assert!(sql.contains("CREATE TABLE \"users\""));
    assert!(sql.contains("\"email\" VARCHAR(128) NOT NULL"));
    assert!(sql.contains("PRIMARY KEY (\"id\")"));
}

#[test]
fn generates_column_comment_ddl_for_mssql_postgres_and_mysql() {
    let base_col = ColumnDef {
        name: "id".into(),
        data_type: "INT".into(),
        length: None,
        nullable: false,
        is_primary_key: true,
        auto_increment: false,
        default_value: None,
        comment: Some("主键ID".into()),
    };
    let mut no_comment_col = base_col.clone();
    no_comment_col.name = "khbh".into();
    no_comment_col.data_type = "VARCHAR".into();
    no_comment_col.length = Some("50".into());
    no_comment_col.nullable = true;
    no_comment_col.is_primary_key = false;
    no_comment_col.comment = None;

    // 1. MSSQL CREATE TABLE includes sp_addextendedproperty
    let mssql_create = generate_create_table_sql(
        DbDriver::Mssql,
        "dbo.khkpxxb",
        &[base_col.clone(), no_comment_col.clone()],
        &[],
    );
    assert!(mssql_create.contains(
        "EXEC sp_addextendedproperty N'MS_Description', N'主键ID', N'SCHEMA', N'dbo', N'TABLE', N'khkpxxb', N'COLUMN', N'id';"
    ));

    // 2. MSSQL ALTER comment only: add, update, drop without ALTER COLUMN
    let mut updated_id = base_col.clone();
    updated_id.comment = Some("主键编号".into());
    let mut added_khbh_comment = no_comment_col.clone();
    added_khbh_comment.comment = Some("客户编号".into());
    let mut drop_src = base_col.clone();
    drop_src.name = "old_col".into();
    drop_src.comment = Some("旧备注".into());
    let mut drop_dst = drop_src.clone();
    drop_dst.comment = None;

    let mssql_alter = generate_alter_ddl(
        DbDriver::Mssql,
        "dbo.khkpxxb",
        &[base_col.clone(), no_comment_col.clone(), drop_src.clone()],
        &[updated_id.clone(), added_khbh_comment.clone(), drop_dst.clone()],
        &[],
        &[],
    );
    assert!(!mssql_alter.contains("ALTER COLUMN"));
    assert!(mssql_alter.contains(
        "EXEC sp_updateextendedproperty N'MS_Description', N'主键编号', N'SCHEMA', N'dbo', N'TABLE', N'khkpxxb', N'COLUMN', N'id';"
    ));
    assert!(mssql_alter.contains(
        "EXEC sp_addextendedproperty N'MS_Description', N'客户编号', N'SCHEMA', N'dbo', N'TABLE', N'khkpxxb', N'COLUMN', N'khbh';"
    ));
    assert!(mssql_alter.contains(
        "EXEC sp_dropextendedproperty N'MS_Description', N'SCHEMA', N'dbo', N'TABLE', N'khkpxxb', N'COLUMN', N'old_col';"
    ));

    // 3. Postgres ALTER comment only: COMMENT ON COLUMN without ALTER COLUMN
    let pg_alter = generate_alter_ddl(
        DbDriver::Postgres,
        "public.khkpxxb",
        &[base_col.clone(), drop_src.clone()],
        &[updated_id.clone(), drop_dst.clone()],
        &[],
        &[],
    );
    assert!(!pg_alter.contains("ALTER COLUMN"));
    assert!(pg_alter.contains("COMMENT ON COLUMN \"public\".\"khkpxxb\".\"id\" IS '主键编号';"));
    assert!(pg_alter.contains("COMMENT ON COLUMN \"public\".\"khkpxxb\".\"old_col\" IS NULL;"));

    // 4. MySQL ALTER comment only: MODIFY COLUMN with COMMENT
    let mysql_alter = generate_alter_ddl(
        DbDriver::Mysql,
        "khkpxxb",
        &[base_col],
        &[updated_id],
        &[],
        &[],
    );
    assert!(mysql_alter.contains("ALTER TABLE `khkpxxb` MODIFY COLUMN `id` INT NOT NULL COMMENT '主键编号';"));
}

#[tokio::test]
async fn sqlite_end_to_end_crud_ddl_and_transfer() {
    let tmp_dir = std::env::temp_dir().join(format!("ferrodb_test_{}", Uuid::new_v4().simple()));
    let storage = AppStorage::new(tmp_dir.clone()).unwrap();

    // Clean startup creates no seeded sample connection
    storage.cleanup_legacy_sample().unwrap();
    assert!(storage.list_connections().unwrap().is_empty());

    // Save legacy sample artifact + real user connection and ensure cleanup removes only legacy sample
    let legacy_sample = tmp_dir.join("sample_ecommerce.db");
    std::fs::write(&legacy_sample, b"").unwrap();
    storage
        .save_connection(ConnectionInput {
            id: Some("conn-sample-sqlite".into()),
            name: "legacy-sample".into(),
            group: "default".into(),
            driver: DbDriver::Sqlite,
            env: EnvKind::Dev,
            host: None,
            port: None,
            database: Some("main".into()),
            username: None,
            password: None,
            file_path: Some(legacy_sample.to_string_lossy().to_string()),
            use_tls: false,
            ssh: None,
        })
        .unwrap();

    let db_file = tmp_dir.join("test_e2e.db");
    let sqlite_conn = storage
        .save_connection(ConnectionInput {
            id: None,
            name: "e2e-sqlite".into(),
            group: "dev".into(),
            driver: DbDriver::Sqlite,
            env: EnvKind::Dev,
            host: None,
            port: None,
            database: Some("main".into()),
            username: None,
            password: None,
            file_path: Some(db_file.to_string_lossy().to_string()),
            use_tls: false,
            ssh: None,
        })
        .unwrap();

    storage.cleanup_legacy_sample().unwrap();
    assert!(!legacy_sample.exists());
    let conns_after = storage.list_connections().unwrap();
    assert_eq!(conns_after.len(), 1);
    assert_eq!(conns_after[0].id, sqlite_conn.id);

    // Save encrypted MySQL config and verify password roundtrip
    let saved = storage
        .save_connection(ConnectionInput {
            id: None,
            name: "test-mysql".into(),
            group: "dev".into(),
            driver: DbDriver::Mysql,
            env: EnvKind::Staging,
            host: Some("127.0.0.1".into()),
            port: Some(3306),
            database: Some("app".into()),
            username: Some("dev".into()),
            password: Some("Secret#123".into()),
            file_path: None,
            use_tls: false,
            ssh: None,
        })
        .unwrap();
    let loaded = storage.get_connection(&saved.id).unwrap();
    assert_eq!(loaded.password.as_deref(), Some("Secret#123"));

    // Non-existent SQLite file should fail and NOT create an empty DB file
    let missing_file = tmp_dir.join("typo_missing.db");
    let mut missing_conn = sqlite_conn.clone();
    missing_conn.file_path = Some(missing_file.to_string_lossy().to_string());
    assert!(SqliteDriver::connect(&missing_conn).await.is_err());
    assert!(!missing_file.exists());

    // Explicit create_database_file creates the DB, then connect opens it
    SqliteDriver::create_database_file(&db_file.to_string_lossy())
        .await
        .unwrap();
    assert!(db_file.exists());

    // Connect to empty temp SQLite DB and create schema via DDL
    let drv = SqliteDriver::connect(&sqlite_conn).await.unwrap();
    let ver = drv.test_ping().await.unwrap();
    assert!(ver.starts_with("SQLite"));

    drv.apply_ddl(
        None,
        r#"
        CREATE TABLE "items" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "code" TEXT NOT NULL UNIQUE,
            "amount" REAL NOT NULL,
            "status" TEXT NOT NULL
        );
        CREATE VIEW "v_items" AS SELECT "code", "amount" FROM "items";
        "#,
    )
    .await
    .unwrap();

    let tree = drv.list_object_tree(&sqlite_conn.id).await.unwrap();
    let tables = &tree.databases[0].tables;
    assert!(tables.iter().any(|t| t.name == "items" && t.kind == "table" && t.row_estimate.is_none()));
    assert!(tables.iter().any(|t| t.name == "v_items" && t.kind == "view"));

    let db_tables = drv.list_database_tables("main").await.unwrap();
    assert!(db_tables.iter().any(|t| t.name == "items" && t.kind == "table"));

    // Insert + Update + Delete inside transaction
    let mut insert_vals = Map::new();
    insert_vals.insert("code".into(), json!("ITM-1"));
    insert_vals.insert("amount".into(), json!(1200.0));
    insert_vals.insert("status".into(), json!("ACTIVE"));

    let mut insert_vals_2 = Map::new();
    insert_vals_2.insert("code".into(), json!("ITM-2"));
    insert_vals_2.insert("amount".into(), json!(350.0));
    insert_vals_2.insert("status".into(), json!("PENDING"));

    let affected = drv
        .apply_mutations(
            None,
            "items",
            &[
                RowMutation::Insert {
                    values: insert_vals,
                },
                RowMutation::Insert {
                    values: insert_vals_2,
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(affected, 2);

    // Paginated query with WHERE and ORDER BY
    let page = drv
        .fetch_table_page(&PageQueryRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: "items".into(),
            page: 1,
            page_size: 50,
            sort_column: Some("amount".into()),
            sort_dir: Some("desc".into()),
            where_clause: Some("amount >= 1000".into()),
            query_id: None,
        })
        .await
        .unwrap();
    assert_eq!(page.total_count, Some(1));

    // Raw SQL query verification (including leading & trailing comments and RETURNING)
    let qres = drv
        .execute_sql(None, "-- 按 Ctrl+Enter 运行 SQL\nSELECT code, amount FROM items WHERE code = 'ITM-1'; -- trailing")
        .await
        .unwrap();
    assert_eq!(qres.rows.len(), 1);
    assert_eq!(qres.rows[0][1], json!(1200.0));

    let block_comment_res = drv
        .execute_sql(None, "/* block comment */\n-- line comment\nSELECT 42 AS answer;")
        .await
        .unwrap();
    assert_eq!(block_comment_res.rows.len(), 1);
    assert_eq!(block_comment_res.rows[0][0], json!(42));

    let ret_res = drv
        .execute_sql(
            None,
            "INSERT INTO items (code, amount, status) VALUES ('RET-1', 10.5, 'OK') RETURNING code, status;",
        )
        .await
        .unwrap();
    assert_eq!(ret_res.rows.len(), 1);
    assert_eq!(ret_res.rows[0][0], json!("RET-1"));
    assert_eq!(ret_res.rows[0][1], json!("OK"));
    drv.execute_sql(None, "DELETE FROM items WHERE code = 'RET-1'")
        .await
        .unwrap();

    // Update and Delete via PK
    let mut pk = Map::new();
    pk.insert("code".into(), json!("ITM-2"));
    let mut chg = Map::new();
    chg.insert("status".into(), json!("DONE"));
    drv.apply_mutations(
        None,
        "items",
        &[RowMutation::Update {
            primary_keys: pk.clone(),
            changes: chg,
        }],
    )
    .await
    .unwrap();

    drv.apply_mutations(None, "items", &[RowMutation::Delete { primary_keys: pk }])
        .await
        .unwrap();

    // DDL generation & apply new table + ALTER + CSV export + JSON import + DROP TABLE
    let new_cols = vec![
        ColumnDef {
            name: "id".into(),
            data_type: "INTEGER".into(),
            length: None,
            nullable: false,
            is_primary_key: true,
            auto_increment: false,
            default_value: None,
            comment: None,
        },
        ColumnDef {
            name: "tag".into(),
            data_type: "TEXT".into(),
            length: None,
            nullable: false,
            is_primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
        },
    ];
    let create_sql = generate_create_table_sql(DbDriver::Sqlite, "custom_tags", &new_cols, &[]);
    drv.apply_ddl(None, &create_sql).await.unwrap();

    let alter_sql = generate_alter_ddl(
        DbDriver::Sqlite,
        "custom_tags",
        &new_cols,
        &[
            new_cols[0].clone(),
            new_cols[1].clone(),
            ColumnDef {
                name: "score".into(),
                data_type: "INTEGER".into(),
                length: None,
                nullable: true,
                is_primary_key: false,
                auto_increment: false,
                default_value: Some("0".into()),
                comment: None,
            },
        ],
        &[],
        &[],
    );
    drv.apply_ddl(None, &alter_sql).await.unwrap();

    let csv_path = tmp_dir.join("items.csv");
    let exp = run_export(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("items".into()),
            table_names: None,
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: csv_path.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(exp.rows_exported, 1);

    let json_path = tmp_dir.join("tags_import.json");
    std::fs::write(
        &json_path,
        r#"[{"id": 1, "tag": "alpha", "score": 95}, {"id": 2, "tag": "beta", "score": 88}]"#,
    )
    .unwrap();
    let imp = run_import(
        &drv,
        &ImportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("custom_tags".into()),
            format: TransferFormat::Json,
            input_path: json_path.to_string_lossy().to_string(),
            csv_null_mode: None,
            csv_delimiter: None,
            import_mode: None,
            create_table: None,
            sheet_name: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(imp.rows_imported, 2);

    // 1. Single-connection SQLite BEGIN/ROLLBACK and TEMP TABLE
    drv.execute_sql(
        None,
        "BEGIN; INSERT INTO items (code, amount, status) VALUES ('RB-1', 99.0, 'TEMP'); ROLLBACK;",
    )
    .await
    .unwrap();
    drv.close().await;
    let drv_reopen = SqliteDriver::connect(&sqlite_conn).await.unwrap();
    let rb_check = drv_reopen
        .execute_sql(None, "SELECT code FROM items WHERE code = 'RB-1';")
        .await
        .unwrap();
    assert_eq!(rb_check.rows.len(), 0);
    assert_eq!(rb_check.columns.len(), 1);
    assert_eq!(rb_check.columns[0].name, "code");

    let temp_res = drv_reopen
        .execute_sql(
            None,
            "CREATE TEMP TABLE tmp_check (v TEXT); INSERT INTO tmp_check VALUES ('ok'); SELECT v FROM tmp_check;",
        )
        .await
        .unwrap();
    assert_eq!(temp_res.rows.len(), 1);
    assert_eq!(temp_res.rows[0][0], json!("ok"));

    // 2. Multi-statement results & 0-row headers + empty CSV export
    let multi = drv_reopen
        .execute_sql(None, "SELECT 1 AS a; SELECT 2 AS b;")
        .await
        .unwrap();
    assert_eq!(multi.statement_results.len(), 2);
    assert_eq!(multi.statement_results[0].columns[0].name, "a");
    assert_eq!(multi.statement_results[0].rows[0][0], json!(1));
    assert_eq!(multi.statement_results[1].columns[0].name, "b");
    assert_eq!(multi.statement_results[1].rows[0][0], json!(2));

    let empty_csv_path = tmp_dir.join("empty_headers.csv");
    let empty_exp = run_export(
        DbDriver::Sqlite,
        &drv_reopen,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: None,
            table_names: None,
            custom_sql: Some("SELECT code, amount FROM items WHERE 1 = 0;".into()),
            format: TransferFormat::Csv,
            output_path: empty_csv_path.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(empty_exp.rows_exported, 0);
    let empty_csv_content = std::fs::read_to_string(&empty_csv_path).unwrap();
    assert_eq!(empty_csv_content.trim_end(), "code,amount");

    // 3. JSON duplicate column check & rows mode
    let dup_json_path = tmp_dir.join("dup.json");
    let dup_err = run_export(
        DbDriver::Sqlite,
        &drv_reopen,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: None,
            table_names: None,
            custom_sql: Some("SELECT 1 AS id, 2 AS id;".into()),
            format: TransferFormat::Json,
            output_path: dup_json_path.to_string_lossy().to_string(),
            json_mode: Some("object".into()),
            csv_null_mode: None,
            schema_only: None,
            task_id: None,
        },
    )
    .await;
    assert!(dup_err.is_err());

    run_export(
        DbDriver::Sqlite,
        &drv_reopen,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: None,
            table_names: None,
            custom_sql: Some("SELECT 1 AS id, 2 AS id;".into()),
            format: TransferFormat::Json,
            output_path: dup_json_path.to_string_lossy().to_string(),
            json_mode: Some("rows".into()),
            csv_null_mode: None,
            schema_only: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    let dup_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&dup_json_path).unwrap()).unwrap();
    assert_eq!(dup_json["columns"], json!(["id", "id"]));
    assert_eq!(dup_json["rows"], json!([[1, 2]]));

    // 4. Schema-aware CSV import & preview preserving "00123", "", and "NULL" in text columns
    let text_csv_path = tmp_dir.join("tags_text.csv");
    std::fs::write(
        &text_csv_path,
        "id,tag,score\n10,00123,5\n11,\"\",6\n12,NULL,\n",
    )
    .unwrap();
    let prev_default = preview_csv_import(
        &drv_reopen,
        &CsvPreviewRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("custom_tags".into()),
            input_path: text_csv_path.to_string_lossy().to_string(),
            csv_null_mode: None,
            sheet_name: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(prev_default.total_rows, 3);
    assert_eq!(prev_default.rows[0], vec![json!(10), json!("00123"), json!(5)]);
    assert_eq!(prev_default.rows[1], vec![json!(11), json!(""), json!(6)]);
    assert_eq!(prev_default.rows[2], vec![json!(12), json!("NULL"), serde_json::Value::Null]);

    run_import(
        &drv_reopen,
        &ImportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("custom_tags".into()),
            format: TransferFormat::Csv,
            input_path: text_csv_path.to_string_lossy().to_string(),
            csv_null_mode: None,
            csv_delimiter: None,
            import_mode: None,
            create_table: None,
            sheet_name: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    let imported_rows = drv_reopen
        .execute_sql(None, "SELECT id, tag, score FROM custom_tags WHERE id >= 10 ORDER BY id;")
        .await
        .unwrap();
    assert_eq!(imported_rows.rows[0], vec![json!(10), json!("00123"), json!(5)]);
    assert_eq!(imported_rows.rows[1], vec![json!(11), json!(""), json!(6)]);
    assert_eq!(imported_rows.rows[2], vec![json!(12), json!("NULL"), serde_json::Value::Null]);

    // 5. SQLite mid-transaction error releases write lock cleanly (rollback on error)
    let lock_err = drv_reopen
        .execute_sql(
            None,
            "BEGIN; INSERT INTO items (code, amount, status) VALUES ('LOCK-TEST', 1.0, 'X'); SELECT * FROM definitely_missing_table;",
        )
        .await;
    assert!(lock_err.is_err());

    let drv_concurrent = SqliteDriver::connect(&sqlite_conn).await.unwrap();
    drv_concurrent
        .execute_sql(
            None,
            "INSERT INTO items (code, amount, status) VALUES ('UNLOCKED-1', 2.0, 'OK'); DELETE FROM items WHERE code = 'UNLOCKED-1';",
        )
        .await
        .expect("second connection should not hit database is locked after failed script");
    let lock_row_check = drv_concurrent
        .execute_sql(None, "SELECT code FROM items WHERE code = 'LOCK-TEST';")
        .await
        .unwrap();
    assert_eq!(lock_row_check.rows.len(), 0);
    drv_concurrent.close().await;

    // 6. Snapshot export exports exact selected statement & does not re-execute INSERT ... RETURNING
    let qa_multi = drv_reopen
        .execute_sql(None, "SELECT 'qa_first' AS tag; SELECT 'qa_second' AS tag;")
        .await
        .unwrap();
    let qa_first_csv = tmp_dir.join("qa_first.csv");
    run_export_result_set(&ExportResultSetRequest {
        driver: DbDriver::Sqlite,
        database: None,
        table_name: None,
        columns: qa_multi.statement_results[0].columns.clone(),
        rows: qa_multi.statement_results[0].rows.clone(),
        format: TransferFormat::Csv,
        output_path: qa_first_csv.to_string_lossy().to_string(),
        json_mode: None,
        csv_null_mode: None,
    })
    .unwrap();
    let qa_csv_text = std::fs::read_to_string(&qa_first_csv).unwrap();
    assert!(qa_csv_text.contains("qa_first"));
    assert!(!qa_csv_text.contains("qa_second"));

    let ins_ret = drv_reopen
        .execute_sql(
            None,
            "INSERT INTO items (code, amount, status) VALUES ('ONCE-1', 5.0, 'OK') RETURNING code, status;",
        )
        .await
        .unwrap();
    let once_csv = tmp_dir.join("once_ret.csv");
    run_export_result_set(&ExportResultSetRequest {
        driver: DbDriver::Sqlite,
        database: None,
        table_name: None,
        columns: ins_ret.columns.clone(),
        rows: ins_ret.rows.clone(),
        format: TransferFormat::Csv,
        output_path: once_csv.to_string_lossy().to_string(),
        json_mode: None,
        csv_null_mode: None,
    })
    .unwrap();
    let once_count = drv_reopen
        .execute_sql(None, "SELECT COUNT(*) FROM items WHERE code = 'ONCE-1';")
        .await
        .unwrap();
    assert_eq!(once_count.rows[0][0], json!(1));

    // 7. Lossless CSV round-trip preserving SQL NULL, "", "NULL", "00123", and literal r"\N"
    drv_reopen
        .apply_ddl(
            None,
            r#"
            CREATE TABLE "rt_src" ("id" INTEGER PRIMARY KEY, "txt" TEXT);
            CREATE TABLE "rt_dst" ("id" INTEGER PRIMARY KEY, "txt" TEXT);
            INSERT INTO "rt_src" VALUES (1, NULL), (2, ''), (3, 'NULL'), (4, '00123'), (5, '\N');
            "#,
        )
        .await
        .unwrap();
    let rt_csv = tmp_dir.join("lossless_rt.csv");
    run_export(
        DbDriver::Sqlite,
        &drv_reopen,
        &ExportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("rt_src".into()),
            table_names: None,
            custom_sql: Some("SELECT id, txt FROM rt_src ORDER BY id;".into()),
            format: TransferFormat::Csv,
            output_path: rt_csv.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    run_import(
        &drv_reopen,
        &ImportRequest {
            connection_id: sqlite_conn.id.clone(),
            database: None,
            table_name: Some("rt_dst".into()),
            format: TransferFormat::Csv,
            input_path: rt_csv.to_string_lossy().to_string(),
            csv_null_mode: None,
            csv_delimiter: None,
            import_mode: None,
            create_table: None,
            sheet_name: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    let rt_rows = drv_reopen
        .execute_sql(None, "SELECT id, txt FROM rt_dst ORDER BY id;")
        .await
        .unwrap();
    assert_eq!(rt_rows.rows[0], vec![json!(1), serde_json::Value::Null]);
    assert_eq!(rt_rows.rows[1], vec![json!(2), json!("")]);
    assert_eq!(rt_rows.rows[2], vec![json!(3), json!("NULL")]);
    assert_eq!(rt_rows.rows[3], vec![json!(4), json!("00123")]);
    assert_eq!(rt_rows.rows[4], vec![json!(5), json!(r"\N")]);

    // 8. Backend cancellable execution honors pre-triggered cancellation
    let cancel_ctx = QueryCancelContext::new();
    cancel_ctx.trigger_cancel();
    let cancel_res = drv_reopen
        .execute_sql_cancellable(None, "SELECT 1;", Some(cancel_ctx))
        .await;
    assert!(cancel_res.is_err());

    drv_reopen
        .apply_ddl(None, r#"DROP TABLE "custom_tags";"#)
        .await
        .unwrap();
    let tree_after_drop = drv_reopen.list_object_tree(&sqlite_conn.id).await.unwrap();
    assert!(
        !tree_after_drop.databases[0]
            .tables
            .iter()
            .any(|t| t.name == "custom_tags"),
        "custom_tags should no longer exist after DROP TABLE"
    );

    drv_reopen.close().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn parses_leading_comments_returning_and_redis_empty_args() {
    assert_eq!(
        strip_leading_sql_comments(DbDriver::Mysql, "-- 注释\n# hash\n/* b */ SELECT 1"),
        "SELECT 1"
    );
    assert!(statement_expects_result_set(
        DbDriver::Mysql,
        "-- 按 Ctrl+Enter 运行 SQL\nSELECT 1 AS status;"
    ));
    assert!(statement_expects_result_set(
        DbDriver::Postgres,
        "-- pg insert\nINSERT INTO t(a) VALUES (1) RETURNING id;"
    ));
    assert!(statement_expects_result_set(
        DbDriver::Mssql,
        "/* c */ INSERT INTO t(a) OUTPUT INSERTED.id VALUES (1);"
    ));
    assert!(!statement_expects_result_set(
        DbDriver::Postgres,
        "INSERT INTO t(a) VALUES ('RETURNING');"
    ));

    assert_eq!(
        split_redis_args(r#"SET test "" EX 120"#),
        vec!["SET", "test", "", "EX", "120"]
    );
    assert_eq!(split_redis_args("SET k ''"), vec!["SET", "k", ""]);
}

#[test]
fn handles_dollar_quoting_pg_numeric_and_schema_quoting() {
    // 1. Dollar-quoted strings should not split on semicolons
    let stmts = split_sql_statements("SELECT $$a;b$$; SELECT $tag$x;y--z$tag$;");
    assert_eq!(stmts, vec!["SELECT $$a;b$$", "SELECT $tag$x;y--z$tag$"]);

    // 2. Non-public Postgres schema quoting
    assert_eq!(
        quote_table_name(DbDriver::Postgres, None, "analytics.orders"),
        "\"analytics\".\"orders\""
    );
    assert_eq!(
        quote_table_name(DbDriver::Postgres, None, "users"),
        "\"users\""
    );

    // 3. Postgres binary NUMERIC decoding for 35-digit & negative decimals & NaN
    // 12345678901234567890123456789012345 (35 digits)
    // base-10000 groups from left: 123 | 4567 | 8901 | 2345 | 6789 | 0123 | 4567 | 8901 | 2345
    // ndigits=9, weight=8, sign=0x0000, dscale=0
    let mut big_bytes = Vec::new();
    big_bytes.extend_from_slice(&9u16.to_be_bytes());
    big_bytes.extend_from_slice(&8i16.to_be_bytes());
    big_bytes.extend_from_slice(&0x0000u16.to_be_bytes());
    big_bytes.extend_from_slice(&0u16.to_be_bytes());
    for g in [123u16, 4567, 8901, 2345, 6789, 123, 4567, 8901, 2345] {
        big_bytes.extend_from_slice(&g.to_be_bytes());
    }
    assert_eq!(
        decode_pg_binary_numeric(&big_bytes).as_deref(),
        Some("12345678901234567890123456789012345")
    );

    // -0.000050 -> ndigits=1, weight=-2, sign=0x4000, dscale=6, digits=[5000]
    let mut neg_frac = Vec::new();
    neg_frac.extend_from_slice(&1u16.to_be_bytes());
    neg_frac.extend_from_slice(&(-2i16).to_be_bytes());
    neg_frac.extend_from_slice(&0x4000u16.to_be_bytes());
    neg_frac.extend_from_slice(&6u16.to_be_bytes());
    neg_frac.extend_from_slice(&5000u16.to_be_bytes());
    assert_eq!(decode_pg_binary_numeric(&neg_frac).as_deref(), Some("-0.000050"));

    // NaN -> ndigits=0, weight=0, sign=0xC000, dscale=0
    let mut nan_bytes = Vec::new();
    nan_bytes.extend_from_slice(&0u16.to_be_bytes());
    nan_bytes.extend_from_slice(&0i16.to_be_bytes());
    nan_bytes.extend_from_slice(&0xC000u16.to_be_bytes());
    nan_bytes.extend_from_slice(&0u16.to_be_bytes());
    assert_eq!(decode_pg_binary_numeric(&nan_bytes).as_deref(), Some("NaN"));
}

#[tokio::test]
async fn csv_bom_delimiter_autocreate_replace_and_batch_import() {
    let temp_dir = std::env::temp_dir().join(format!("ferrodb_batch_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&temp_dir).unwrap();
    let db_path = temp_dir.join("batch_import.db");
    SqliteDriver::create_database_file(db_path.to_str().unwrap())
        .await
        .unwrap();

    let cfg = ConnectionConfig {
        id: "batch-test".into(),
        name: "BatchTest".into(),
        group: "Test".into(),
        driver: DbDriver::Sqlite,
        env: EnvKind::Dev,
        host: None,
        port: None,
        database: None,
        username: None,
        password: None,
        file_path: Some(db_path.to_string_lossy().to_string()),
        use_tls: false,
        ssh: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let drv = SqliteDriver::connect(&cfg).await.unwrap();

    // 1. UTF-8 BOM + semicolon delimiter + 620 rows (2 batches) + blank & \N in "auto" null mode + auto-create table
    let csv_path = temp_dir.join("bom_semi.csv");
    let mut csv_body = String::from("\u{feff}code;label;note\n");
    csv_body.push_str("1;first;\n");
    csv_body.push_str("2;second;\\N\n");
    for i in 3..=620 {
        csv_body.push_str(&format!("{i};item_{i};ok\n"));
    }
    std::fs::write(&csv_path, csv_body.as_bytes()).unwrap();

    let res = run_import(
        &drv,
        &ImportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("bom_auto_tbl".into()),
            format: TransferFormat::Csv,
            input_path: csv_path.to_string_lossy().to_string(),
            csv_null_mode: Some("auto".into()),
            csv_delimiter: Some("semicolon".into()),
            import_mode: None,
            create_table: Some(true),
            sheet_name: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(res.rows_imported, 620);

    let count_res = drv
        .execute_sql(None, r#"SELECT COUNT(*) FROM "bom_auto_tbl";"#)
        .await
        .unwrap();
    assert_eq!(count_res.rows[0][0], json!(620));

    let sample_res = drv
        .execute_sql(
            None,
            r#"SELECT code, label, note FROM "bom_auto_tbl" WHERE code IN ('1', '2', '620') ORDER BY CAST(code AS INTEGER);"#,
        )
        .await
        .unwrap();
    assert_eq!(sample_res.rows[0], vec![json!("1"), json!("first"), serde_json::Value::Null]);
    assert_eq!(sample_res.rows[1], vec![json!("2"), json!("second"), serde_json::Value::Null]);
    assert_eq!(sample_res.rows[2], vec![json!("620"), json!("item_620"), json!("ok")]);

    // 2. Replace mode clears existing 620 rows and writes 2 fresh rows atomically
    let replace_csv = temp_dir.join("replace.csv");
    std::fs::write(&replace_csv, "code,label,note\n100,replaced_one,\n200,replaced_two,hi\n").unwrap();

    let rep_res = run_import(
        &drv,
        &ImportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("bom_auto_tbl".into()),
            format: TransferFormat::Csv,
            input_path: replace_csv.to_string_lossy().to_string(),
            csv_null_mode: Some("auto".into()),
            csv_delimiter: Some("comma".into()),
            import_mode: Some("replace".into()),
            create_table: Some(false),
            sheet_name: None,
            task_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(rep_res.rows_imported, 2);

    let after_replace = drv
        .execute_sql(None, r#"SELECT code, label, note FROM "bom_auto_tbl" ORDER BY code;"#)
        .await
        .unwrap();
    assert_eq!(after_replace.rows.len(), 2);
    assert_eq!(after_replace.rows[0], vec![json!("100"), json!("replaced_one"), serde_json::Value::Null]);
    assert_eq!(after_replace.rows[1], vec![json!("200"), json!("replaced_two"), json!("hi")]);

    drv.close().await;
    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn streaming_export_import_progress_and_cancel() {
    let temp_dir = std::env::temp_dir().join(format!("ferrodb_stream_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&temp_dir).unwrap();
    let db_path = temp_dir.join("stream_test.db");
    SqliteDriver::create_database_file(db_path.to_str().unwrap())
        .await
        .unwrap();

    let cfg = ConnectionConfig {
        id: "stream-test".into(),
        name: "StreamTest".into(),
        group: "Test".into(),
        driver: DbDriver::Sqlite,
        env: EnvKind::Dev,
        host: None,
        port: None,
        database: None,
        username: None,
        password: None,
        file_path: Some(db_path.to_string_lossy().to_string()),
        use_tls: false,
        ssh: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let drv = SqliteDriver::connect(&cfg).await.unwrap();

    // 1. Streaming JSON import of 650 rows with progress callback
    let json_path = temp_dir.join("stream_in.json");
    let rows_json: Vec<_> = (1..=650)
        .map(|i| json!({ "id": i, "name": format!("row_{i}"), "score": i * 10 }))
        .collect();
    std::fs::write(&json_path, serde_json::to_vec(&rows_json).unwrap()).unwrap();

    let import_events = Arc::new(Mutex::new(Vec::new()));
    let import_events_cb = Arc::clone(&import_events);
    let import_cb: ProgressCallback = Arc::new(move |ev| {
        import_events_cb.lock().unwrap().push(ev);
    });

    let imp_res = run_import_with_progress(
        &drv,
        &ImportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("stream_tbl".into()),
            format: TransferFormat::Json,
            input_path: json_path.to_string_lossy().to_string(),
            csv_null_mode: None,
            csv_delimiter: None,
            import_mode: None,
            create_table: Some(true),
            sheet_name: None,
            task_id: Some("task-imp-1".into()),
        },
        None,
        Some(import_cb),
    )
    .await
    .unwrap();
    assert_eq!(imp_res.rows_imported, 650);
    {
        let evs = import_events.lock().unwrap();
        assert!(!evs.is_empty());
        assert!(evs.iter().any(|e| e.percent.is_some()));
        assert!(evs.iter().any(|e| {
            e.task_id == "task-imp-1"
                && e.phase == "done"
                && e.rows_processed == 650
                && e.percent == Some(100.0)
        }));
    }

    // 2. Streaming CSV export of all 650 rows with progress callback
    let csv_out = temp_dir.join("stream_out.csv");
    let export_events = Arc::new(Mutex::new(Vec::new()));
    let export_events_cb = Arc::clone(&export_events);
    let export_cb: ProgressCallback = Arc::new(move |ev| {
        export_events_cb.lock().unwrap().push(ev);
    });

    let exp_res = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("stream_tbl".into()),
            table_names: None,
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: csv_out.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: Some("empty".into()),
            schema_only: None,
            task_id: Some("task-exp-1".into()),
        },
        None,
        Some(export_cb),
    )
    .await
    .unwrap();
    assert_eq!(exp_res.rows_exported, 650);
    let exported_lines = std::fs::read_to_string(&csv_out).unwrap().lines().count();
    assert_eq!(exported_lines, 651);
    {
        let evs = export_events.lock().unwrap();
        assert!(!evs.is_empty());
        assert!(evs.iter().any(|e| e.total_rows == Some(650) && e.percent.is_some()));
        assert!(evs.iter().any(|e| {
            e.task_id == "task-exp-1"
                && e.phase == "done"
                && e.rows_processed == 650
                && e.percent == Some(100.0)
                && e.bytes_processed.unwrap_or(0) > 0
        }));
    }

    // 3. Cancellation flag aborts import and export cleanly (and removes partial export file)
    let cancel_flag = Arc::new(AtomicBool::new(true));
    let cancel_imp = run_import_with_progress(
        &drv,
        &ImportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("stream_tbl".into()),
            format: TransferFormat::Json,
            input_path: json_path.to_string_lossy().to_string(),
            csv_null_mode: None,
            csv_delimiter: None,
            import_mode: Some("append".into()),
            create_table: Some(false),
            sheet_name: None,
            task_id: Some("task-imp-cancel".into()),
        },
        Some(Arc::clone(&cancel_flag)),
        None,
    )
    .await;
    assert!(cancel_imp.is_err());

    let count_after = drv
        .execute_sql(None, r#"SELECT COUNT(*) FROM "stream_tbl";"#)
        .await
        .unwrap();
    assert_eq!(count_after.rows[0][0], json!(650));

    let cancelled_out = temp_dir.join("cancelled_out.csv");
    let cancel_exp = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: Some("stream_tbl".into()),
            table_names: None,
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: cancelled_out.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: None,
            task_id: Some("task-exp-cancel".into()),
        },
        Some(cancel_flag),
        None,
    )
    .await;
    assert!(cancel_exp.is_err());
    assert!(!cancelled_out.exists());

    drv.close().await;
    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn multi_table_database_export_sql_and_directory() {
    let temp_dir = std::env::temp_dir().join(format!("ferrodb_multi_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&temp_dir).unwrap();
    let db_path = temp_dir.join("multi_export.db");
    SqliteDriver::create_database_file(db_path.to_str().unwrap())
        .await
        .unwrap();

    let cfg = ConnectionConfig {
        id: "multi-test".into(),
        name: "MultiTest".into(),
        group: "Test".into(),
        driver: DbDriver::Sqlite,
        env: EnvKind::Dev,
        host: None,
        port: None,
        database: None,
        username: None,
        password: None,
        file_path: Some(db_path.to_string_lossy().to_string()),
        use_tls: false,
        ssh: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let drv = SqliteDriver::connect(&cfg).await.unwrap();

    drv.apply_ddl(
        None,
        r#"
        CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL);
        CREATE TABLE "orders" ("id" INTEGER PRIMARY KEY, "user_id" INTEGER, "amount" REAL);
        INSERT INTO "users" ("id", "name") VALUES (1, 'Alice'), (2, 'Bob');
        INSERT INTO "orders" ("id", "user_id", "amount") VALUES (10, 1, 99.5), (11, 2, 12.0), (12, 1, 5.25);
        "#,
    )
    .await
    .unwrap();

    // 1. Multi-table merged SQL export (structure + data)
    let dump_sql = temp_dir.join("full_dump.sql");
    let sql_events = Arc::new(Mutex::new(Vec::new()));
    let sql_events_cb = Arc::clone(&sql_events);
    let sql_cb: ProgressCallback = Arc::new(move |ev| {
        sql_events_cb.lock().unwrap().push(ev);
    });

    let sql_res = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: None,
            table_names: Some(vec!["users".into(), "orders".into()]),
            custom_sql: None,
            format: TransferFormat::Sql,
            output_path: dump_sql.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: Some(false),
            task_id: Some("task-multi-sql".into()),
        },
        None,
        Some(sql_cb),
    )
    .await
    .unwrap();
    assert_eq!(sql_res.tables_exported, Some(2));
    assert_eq!(sql_res.rows_exported, 5);
    let dump_text = std::fs::read_to_string(&dump_sql).unwrap();
    assert!(dump_text.contains(r#"CREATE TABLE "users""#));
    assert!(dump_text.contains(r#"CREATE TABLE "orders""#));
    assert!(dump_text.contains(r#"INSERT INTO "users""#));
    assert!(dump_text.contains(r#"INSERT INTO "orders""#));
    {
        let evs = sql_events.lock().unwrap();
        assert!(evs.iter().any(|e| {
            e.task_id == "task-multi-sql"
                && e.phase == "done"
                && e.rows_processed == 5
                && e.percent == Some(100.0)
                && e.bytes_processed.unwrap_or(0) > 0
        }));
    }

    // 2. Multi-table SQL export (schema only)
    let schema_sql = temp_dir.join("schema_only.sql");
    let schema_res = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: None,
            table_names: Some(vec!["users".into(), "orders".into()]),
            custom_sql: None,
            format: TransferFormat::Sql,
            output_path: schema_sql.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: Some(true),
            task_id: Some("task-multi-ddl".into()),
        },
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(schema_res.tables_exported, Some(2));
    assert_eq!(schema_res.rows_exported, 0);
    let schema_text = std::fs::read_to_string(&schema_sql).unwrap();
    assert!(schema_text.contains(r#"CREATE TABLE "users""#));
    assert!(schema_text.contains(r#"CREATE TABLE "orders""#));
    assert!(!schema_text.contains("INSERT INTO"));

    // 3. Multi-table CSV export to directory
    let csv_dir = temp_dir.join("csv_bundle");
    let csv_events = Arc::new(Mutex::new(Vec::new()));
    let csv_events_cb = Arc::clone(&csv_events);
    let csv_cb: ProgressCallback = Arc::new(move |ev| {
        csv_events_cb.lock().unwrap().push(ev);
    });

    let csv_res = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: None,
            table_names: Some(vec!["users".into(), "orders".into()]),
            custom_sql: None,
            format: TransferFormat::Csv,
            output_path: csv_dir.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: Some("empty".into()),
            schema_only: None,
            task_id: Some("task-multi-csv".into()),
        },
        None,
        Some(csv_cb),
    )
    .await
    .unwrap();
    assert_eq!(csv_res.tables_exported, Some(2));
    assert_eq!(csv_res.rows_exported, 5);
    assert_eq!(
        std::fs::read_to_string(csv_dir.join("users.csv"))
            .unwrap()
            .lines()
            .count(),
        3
    );
    assert_eq!(
        std::fs::read_to_string(csv_dir.join("orders.csv"))
            .unwrap()
            .lines()
            .count(),
        4
    );
    {
        let evs = csv_events.lock().unwrap();
        assert!(evs.iter().any(|e| {
            e.task_id == "task-multi-csv"
                && e.phase == "done"
                && e.rows_processed == 5
                && e.percent == Some(100.0)
        }));
    }

    // 4. Pre-cancelled multi-table SQL export fails cleanly and deletes partial file
    let cancelled_sql = temp_dir.join("cancelled_dump.sql");
    let cancel_flag = Arc::new(AtomicBool::new(true));
    let cancel_res = run_export_with_progress(
        DbDriver::Sqlite,
        &drv,
        &ExportRequest {
            connection_id: cfg.id.clone(),
            database: None,
            table_name: None,
            table_names: Some(vec!["users".into(), "orders".into()]),
            custom_sql: None,
            format: TransferFormat::Sql,
            output_path: cancelled_sql.to_string_lossy().to_string(),
            json_mode: None,
            csv_null_mode: None,
            schema_only: Some(false),
            task_id: Some("task-multi-cancel".into()),
        },
        Some(cancel_flag),
        None,
    )
    .await;
    assert!(cancel_res.is_err());
    assert!(!cancelled_sql.exists());

    drv.close().await;
    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[test]
fn deserializes_oracle_and_mongodb_drivers_and_as_str() {
    let oracle_drv: DbDriver = serde_json::from_str("\"oracle\"").unwrap();
    let mongo_drv: DbDriver = serde_json::from_str("\"mongodb\"").unwrap();
    assert_eq!(oracle_drv, DbDriver::Oracle);
    assert_eq!(mongo_drv, DbDriver::Mongodb);
    assert_eq!(oracle_drv.as_str(), "oracle");
    assert_eq!(mongo_drv.as_str(), "mongodb");
}

#[test]
fn generates_oracle_ddl_and_schema_qualified_quoting() {
    assert_eq!(
        quote_table_name(DbDriver::Oracle, Some("HR"), "EMPLOYEES"),
        "\"HR\".\"EMPLOYEES\""
    );
    assert_eq!(
        quote_table_name(DbDriver::Oracle, Some("ORCLPDB1"), "HR.EMPLOYEES"),
        "\"HR\".\"EMPLOYEES\""
    );

    let id_col = ColumnDef {
        name: "ID".into(),
        data_type: "NUMBER".into(),
        length: Some("10".into()),
        nullable: false,
        is_primary_key: true,
        auto_increment: false,
        default_value: None,
        comment: Some("主键".into()),
    };
    let name_col = ColumnDef {
        name: "FULL_NAME".into(),
        data_type: "VARCHAR2".into(),
        length: Some("64".into()),
        nullable: false,
        is_primary_key: false,
        auto_increment: false,
        default_value: None,
        comment: None,
    };

    let create_sql = generate_create_table_sql(
        DbDriver::Oracle,
        "HR.EMPLOYEES",
        &[id_col.clone(), name_col.clone()],
        &[],
    );
    assert!(create_sql.contains("CREATE TABLE \"HR\".\"EMPLOYEES\""));
    assert!(create_sql.contains("\"FULL_NAME\" VARCHAR2(64) NOT NULL"));
    assert!(create_sql.contains("COMMENT ON COLUMN \"HR\".\"EMPLOYEES\".\"ID\" IS '主键';"));

    let mut modified_name = name_col.clone();
    modified_name.length = Some("128".into());
    modified_name.comment = Some("姓名".into());
    let email_col = ColumnDef {
        name: "EMAIL".into(),
        data_type: "VARCHAR2".into(),
        length: Some("120".into()),
        nullable: true,
        is_primary_key: false,
        auto_increment: false,
        default_value: None,
        comment: Some("邮箱".into()),
    };

    let alter_sql = generate_alter_ddl(
        DbDriver::Oracle,
        "HR.EMPLOYEES",
        &[id_col.clone(), name_col],
        &[id_col, modified_name, email_col],
        &[],
        &[],
    );
    assert!(alter_sql.contains("ALTER TABLE \"HR\".\"EMPLOYEES\" ADD \"EMAIL\" VARCHAR2(120);"));
    assert!(
        alter_sql.contains("ALTER TABLE \"HR\".\"EMPLOYEES\" MODIFY (\"FULL_NAME\" VARCHAR2(128) NOT NULL);")
    );
    assert!(alter_sql.contains("COMMENT ON COLUMN \"HR\".\"EMPLOYEES\".\"FULL_NAME\" IS '姓名';"));
    assert!(alter_sql.contains("COMMENT ON COLUMN \"HR\".\"EMPLOYEES\".\"EMAIL\" IS '邮箱';"));
}

#[test]
fn builds_oracle_insert_all_and_single_row_insert() {
    let cols = vec!["ID".to_string(), "NAME".to_string()];
    let multi_rows = vec![
        vec![json!(1), json!("Alice")],
        vec![json!(2), json!("Bob")],
    ];
    let stmts = build_batched_insert_statements(
        DbDriver::Oracle,
        Some("HR"),
        "EMPLOYEES",
        &cols,
        &multi_rows,
        false,
        50,
    );
    assert_eq!(stmts.len(), 1);
    assert!(stmts[0].starts_with("INSERT ALL\n"));
    assert!(stmts[0].contains("INTO \"HR\".\"EMPLOYEES\" (\"ID\", \"NAME\") VALUES (1, 'Alice')"));
    assert!(stmts[0].contains("INTO \"HR\".\"EMPLOYEES\" (\"ID\", \"NAME\") VALUES (2, 'Bob')"));
    assert!(stmts[0].ends_with("SELECT 1 FROM DUAL"));

    let single = build_batched_insert_statements(
        DbDriver::Oracle,
        None,
        "HR.EMPLOYEES",
        &cols,
        &[vec![json!(3), json!("Carol")]],
        false,
        50,
    );
    assert_eq!(
        single[0],
        "INSERT INTO \"HR\".\"EMPLOYEES\" (\"ID\", \"NAME\") VALUES (3, 'Carol')"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn copies_sqlite_table_structure_and_data() {
    let tmp_dir = std::env::temp_dir().join(format!("ferrodb-copy-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let src_db = tmp_dir.join("src.db");
    let dst_db = tmp_dir.join("dst.db");
    SqliteDriver::create_database_file(src_db.to_str().unwrap())
        .await
        .unwrap();
    SqliteDriver::create_database_file(dst_db.to_str().unwrap())
        .await
        .unwrap();

    let make_conn = |id: &str, path: &std::path::Path| ConnectionConfig {
        id: id.to_string(),
        name: id.to_string(),
        group: "Test".to_string(),
        driver: DbDriver::Sqlite,
        env: EnvKind::Dev,
        host: None,
        port: None,
        database: None,
        username: None,
        password: None,
        file_path: Some(path.to_string_lossy().to_string()),
        use_tls: false,
        ssh: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    };

    let src_conn = make_conn("src", &src_db);
    let dst_conn = make_conn("dst", &dst_db);
    let src_drv: Arc<dyn SqlDatabaseDriver> =
        Arc::new(SqliteDriver::connect(&src_conn).await.unwrap());
    let dst_drv: Arc<dyn SqlDatabaseDriver> =
        Arc::new(SqliteDriver::connect(&dst_conn).await.unwrap());

    src_drv
        .apply_ddl(
            None,
            "CREATE TABLE \"orders\" (\"id\" INTEGER PRIMARY KEY AUTOINCREMENT, \"title\" TEXT NOT NULL, \"amount\" REAL);
             CREATE INDEX \"idx_orders_title\" ON \"orders\" (\"title\");
             INSERT INTO \"orders\" (\"title\", \"amount\") VALUES ('First', 12.5), ('Second', 99.0);",
        )
        .await
        .unwrap();

    // 1. Same-connection structure + data copy
    let same_res = run_copy_table_with_progress(
        src_drv.clone(),
        src_drv.clone(),
        &CopyTableRequest {
            source_connection_id: "src".into(),
            source_database: None,
            source_table: "orders".into(),
            target_connection_id: "src".into(),
            target_database: None,
            target_table: "orders_copy".into(),
            include_data: true,
            task_id: None,
        },
        true,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(same_res.rows_copied, 2);

    let same_rows = src_drv
        .execute_sql(None, "SELECT \"id\", \"title\", \"amount\" FROM \"orders_copy\" ORDER BY \"id\"")
        .await
        .unwrap();
    assert_eq!(same_rows.rows.len(), 2);
    assert_eq!(same_rows.rows[0][1], json!("First"));
    assert_eq!(same_rows.rows[1][2], json!(99.0));

    // 2. Duplicate target rejection
    let dup_res = run_copy_table_with_progress(
        src_drv.clone(),
        src_drv.clone(),
        &CopyTableRequest {
            source_connection_id: "src".into(),
            source_database: None,
            source_table: "orders".into(),
            target_connection_id: "src".into(),
            target_database: None,
            target_table: "orders_copy".into(),
            include_data: false,
            task_id: None,
        },
        true,
        None,
        None,
        None,
    )
    .await;
    assert!(dup_res.is_err());

    // 3. Cross-connection streaming structure-only & structure+data copy
    let schema_only = run_copy_table_with_progress(
        src_drv.clone(),
        dst_drv.clone(),
        &CopyTableRequest {
            source_connection_id: "src".into(),
            source_database: None,
            source_table: "orders".into(),
            target_connection_id: "dst".into(),
            target_database: None,
            target_table: "orders_empty".into(),
            include_data: false,
            task_id: None,
        },
        false,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(schema_only.rows_copied, 0);
    let empty_check = dst_drv
        .execute_sql(None, "SELECT COUNT(*) FROM \"orders_empty\"")
        .await
        .unwrap();
    assert_eq!(empty_check.rows[0][0], json!(0));

    let cross_full = run_copy_table_with_progress(
        src_drv.clone(),
        dst_drv.clone(),
        &CopyTableRequest {
            source_connection_id: "src".into(),
            source_database: None,
            source_table: "orders".into(),
            target_connection_id: "dst".into(),
            target_database: None,
            target_table: "orders_remote".into(),
            include_data: true,
            task_id: None,
        },
        false,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(cross_full.rows_copied, 2);
    let remote_rows = dst_drv
        .execute_sql(None, "SELECT \"title\" FROM \"orders_remote\" ORDER BY \"id\"")
        .await
        .unwrap();
    assert_eq!(remote_rows.rows, vec![vec![json!("First")], vec![json!("Second")]]);

    src_drv.close().await;
    dst_drv.close().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn pinned_sqlite_query_sessions_preserve_transactions_and_temp_tables() {
    let tmp_dir = std::env::temp_dir().join(format!("ferrodb-session-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("sess.db");
    SqliteDriver::create_database_file(db_path.to_str().unwrap())
        .await
        .unwrap();

    let cfg = ConnectionConfig {
        id: "sess".to_string(),
        name: "sess".to_string(),
        group: "Test".to_string(),
        driver: DbDriver::Sqlite,
        env: EnvKind::Dev,
        host: None,
        port: None,
        database: None,
        username: None,
        password: None,
        file_path: Some(db_path.to_string_lossy().to_string()),
        use_tls: false,
        ssh: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    };
    let drv = SqliteDriver::connect(&cfg).await.unwrap();
    drv.apply_ddl(
        None,
        "CREATE TABLE \"accounts\" (\"id\" INTEGER PRIMARY KEY, \"balance\" INTEGER NOT NULL);",
    )
    .await
    .unwrap();

    drv.execute_sql_in_session("tab-1", None, "BEGIN;", None)
        .await
        .unwrap();
    drv.execute_sql_in_session("tab-1", None, "INSERT INTO \"accounts\" VALUES (1, 100);", None)
        .await
        .unwrap();

    let tab1_before_commit = drv
        .execute_sql_in_session("tab-1", None, "SELECT COUNT(*) FROM \"accounts\";", None)
        .await
        .unwrap();
    assert_eq!(tab1_before_commit.rows[0][0], json!(1));

    let tab2_before_commit = drv
        .execute_sql_in_session("tab-2", None, "SELECT COUNT(*) FROM \"accounts\";", None)
        .await
        .unwrap();
    assert_eq!(tab2_before_commit.rows[0][0], json!(0));

    let err_res = drv
        .execute_sql_in_session("tab-1", None, "SELECT * FROM \"missing_tbl_xyz\";", None)
        .await;
    assert!(err_res.is_err());

    drv.execute_sql_in_session("tab-1", None, "COMMIT;", None)
        .await
        .unwrap();

    let tab2_after_commit = drv
        .execute_sql_in_session("tab-2", None, "SELECT COUNT(*) FROM \"accounts\";", None)
        .await
        .unwrap();
    assert_eq!(tab2_after_commit.rows[0][0], json!(1));

    drv.execute_sql_in_session("tab-1", None, "CREATE TEMP TABLE \"t_scratch\" (\"v\" TEXT);", None)
        .await
        .unwrap();
    drv.execute_sql_in_session("tab-1", None, "INSERT INTO \"t_scratch\" VALUES ('ok');", None)
        .await
        .unwrap();
    let temp_ok = drv
        .execute_sql_in_session("tab-1", None, "SELECT \"v\" FROM \"t_scratch\";", None)
        .await
        .unwrap();
    assert_eq!(temp_ok.rows[0][0], json!("ok"));

    assert!(drv
        .execute_sql_in_session("tab-2", None, "SELECT \"v\" FROM \"t_scratch\";", None)
        .await
        .is_err());

    drv.close_sql_session("tab-1").await;
    assert!(drv
        .execute_sql_in_session("tab-1", None, "SELECT \"v\" FROM \"t_scratch\";", None)
        .await
        .is_err());

    drv.close().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
