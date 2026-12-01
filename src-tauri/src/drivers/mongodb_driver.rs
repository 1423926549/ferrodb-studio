use crate::drivers::effective_host_port;
use crate::models::{
    ConnectionConfig, DatabaseNode, DbDriver, MongoCommandResult, MongoFindResult, MongoIndexInfo,
    ObjectTree, TableObject,
};
use anyhow::{Context, Result};
use futures::TryStreamExt;
use mongodb::bson::{doc, Bson, Document};
use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
use mongodb::Client;
use serde_json::Value;
use std::time::{Duration, Instant};

pub struct MongoDriver {
    client: Client,
    default_db: Option<String>,
}

impl MongoDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let raw_host = cfg.host.as_deref().map(str::trim).unwrap_or("");
        let default_db = cfg
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        let mut opts = if tunnel_port.is_none()
            && (raw_host.starts_with("mongodb://") || raw_host.starts_with("mongodb+srv://"))
        {
            ClientOptions::parse(raw_host)
                .await
                .with_context(|| "解析 MongoDB 连接 URI 失败")?
        } else {
            let (host, port) = effective_host_port(cfg, tunnel_port);
            let mut o = ClientOptions::default();
            o.hosts = vec![ServerAddress::Tcp {
                host,
                port: Some(port),
            }];
            o.direct_connection = Some(true);
            o.default_database = default_db.clone();
            o
        };

        if let Some(user) = cfg.username.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let mut cred = Credential::default();
            cred.username = Some(user.to_string());
            cred.password = cfg.password.clone();
            cred.source = Some(
                default_db
                    .clone()
                    .unwrap_or_else(|| "admin".to_string()),
            );
            opts.credential = Some(cred);
        }

        if cfg.use_tls && opts.tls.is_none() {
            opts.tls = Some(Tls::Enabled(TlsOptions::default()));
        }
        if opts.connect_timeout.is_none() {
            opts.connect_timeout = Some(Duration::from_secs(10));
        }
        if opts.server_selection_timeout.is_none() {
            opts.server_selection_timeout = Some(Duration::from_secs(10));
        }

        let resolved_default = default_db.or_else(|| opts.default_database.clone());
        let client = Client::with_options(opts).with_context(|| "初始化 MongoDB 客户端失败")?;

        let ping_db = resolved_default.as_deref().unwrap_or("admin");
        client
            .database(ping_db)
            .run_command(doc! { "ping": 1 })
            .await
            .with_context(|| format!("MongoDB 握手或鉴权失败（库: {ping_db}）"))?;

        Ok(Self {
            client,
            default_db: resolved_default,
        })
    }

    pub async fn test_ping(&self) -> Result<String> {
        let ping_db = self.default_db.as_deref().unwrap_or("admin");
        let res = self
            .client
            .database(ping_db)
            .run_command(doc! { "buildInfo": 1 })
            .await;
        match res {
            Ok(doc) => {
                if let Ok(ver) = doc.get_str("version") {
                    return Ok(format!("MongoDB {ver}"));
                }
                Ok("MongoDB".to_string())
            }
            Err(_) => {
                self.client
                    .database(ping_db)
                    .run_command(doc! { "ping": 1 })
                    .await?;
                Ok("MongoDB".to_string())
            }
        }
    }

    pub async fn list_object_tree(&self, connection_id: &str) -> Result<ObjectTree> {
        let db_names: Vec<String> = match self.client.list_database_names().await {
            Ok(list) => list,
            Err(err) => {
                if let Some(def) = &self.default_db {
                    vec![def.clone()]
                } else {
                    return Err(err.into());
                }
            }
        };

        let mut dbs = Vec::with_capacity(db_names.len());
        let mut sorted = db_names;
        sorted.sort_by(|a, b| {
            let a_def = self.default_db.as_deref() == Some(a.as_str());
            let b_def = self.default_db.as_deref() == Some(b.as_str());
            b_def.cmp(&a_def).then_with(|| a.cmp(b))
        });

        for name in sorted {
            let should_preload = self.default_db.as_deref() == Some(name.as_str());
            if should_preload {
                let tables = self.list_collections(&name).await.unwrap_or_default();
                dbs.push(DatabaseNode {
                    name,
                    tables,
                    tables_loaded: true,
                });
            } else {
                dbs.push(DatabaseNode {
                    name,
                    tables: Vec::new(),
                    tables_loaded: false,
                });
            }
        }

        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Mongodb,
            databases: dbs,
        })
    }

    pub async fn list_collections(&self, database: &str) -> Result<Vec<TableObject>> {
        let mut names = self
            .client
            .database(database)
            .list_collection_names()
            .await
            .with_context(|| format!("读取数据库 {database} 集合清单失败"))?;
        names.sort();
        Ok(names
            .into_iter()
            .map(|name| TableObject {
                name,
                kind: "collection".to_string(),
                row_estimate: None,
                comment: None,
            })
            .collect())
    }

    fn parse_json_doc(raw: Option<&str>, label: &str) -> Result<Document> {
        let trimmed = raw.map(str::trim).unwrap_or("");
        if trimmed.is_empty() {
            return Ok(Document::new());
        }
        let val: Value =
            serde_json::from_str(trimmed).with_context(|| format!("{label} 不是合法的 JSON"))?;
        let bson = Bson::try_from(val).with_context(|| format!("{label} 无法转换为 BSON"))?;
        match bson {
            Bson::Document(d) => Ok(d),
            _ => anyhow::bail!("{label} 必须是 JSON 对象 {{...}}"),
        }
    }

    fn value_to_doc(val: Value, label: &str) -> Result<Document> {
        let bson = Bson::try_from(val).with_context(|| format!("{label} 无法转换为 BSON"))?;
        match bson {
            Bson::Document(d) => Ok(d),
            _ => anyhow::bail!("{label} 必须是 JSON 对象"),
        }
    }

    fn value_to_bson(val: Value, label: &str) -> Result<Bson> {
        Bson::try_from(val).with_context(|| format!("{label} 无法转换为 BSON"))
    }

    pub async fn find_documents(
        &self,
        database: &str,
        collection: &str,
        filter_json: Option<&str>,
        sort_json: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> Result<MongoFindResult> {
        let start = Instant::now();
        let filter = Self::parse_json_doc(filter_json, "过滤条件 (Filter)")?;
        let sort = Self::parse_json_doc(sort_json, "排序条件 (Sort)")?;
        let coll = self.client.database(database).collection::<Document>(collection);

        let total = coll.count_documents(filter.clone()).await?;
        let skip = ((page.saturating_sub(1)) * page_size) as u64;
        let limit = page_size.max(1) as i64;

        let mut action = coll.find(filter).skip(skip).limit(limit);
        if !sort.is_empty() {
            action = action.sort(sort);
        }

        let mut cursor = action.await?;
        let mut docs = Vec::new();
        while let Some(d) = cursor.try_next().await? {
            docs.push(Bson::Document(d).into_relaxed_extjson());
        }

        let ms = start.elapsed().as_millis() as u64;
        Ok(MongoFindResult {
            documents: docs,
            total_count: total,
            execution_ms: ms,
            message: format!("共 {total} 篇文档（耗时 {ms}ms）"),
        })
    }

    pub async fn insert_document(
        &self,
        database: &str,
        collection: &str,
        document: Value,
    ) -> Result<Value> {
        let doc = Self::value_to_doc(document, "文档内容")?;
        let coll = self.client.database(database).collection::<Document>(collection);
        let res = coll.insert_one(doc).await?;
        Ok(res.inserted_id.into_relaxed_extjson())
    }

    pub async fn update_document(
        &self,
        database: &str,
        collection: &str,
        document_id: Value,
        document: Value,
    ) -> Result<u64> {
        let id_bson = Self::value_to_bson(document_id, "文档 _id")?;
        let mut doc = Self::value_to_doc(document, "更新文档")?;
        doc.insert("_id", id_bson.clone());
        let coll = self.client.database(database).collection::<Document>(collection);
        let res = coll.replace_one(doc! { "_id": id_bson }, doc).await?;
        Ok(res.modified_count)
    }

    pub async fn delete_document(
        &self,
        database: &str,
        collection: &str,
        document_id: Value,
    ) -> Result<u64> {
        let id_bson = Self::value_to_bson(document_id, "文档 _id")?;
        let coll = self.client.database(database).collection::<Document>(collection);
        let res = coll.delete_one(doc! { "_id": id_bson }).await?;
        Ok(res.deleted_count)
    }

    pub async fn list_indexes(&self, database: &str, collection: &str) -> Result<Vec<MongoIndexInfo>> {
        let coll = self.client.database(database).collection::<Document>(collection);
        let mut cursor = coll.list_indexes().await?;
        let mut out = Vec::new();
        while let Some(idx) = cursor.try_next().await? {
            let name = idx
                .options
                .as_ref()
                .and_then(|o| o.name.clone())
                .unwrap_or_else(|| "unnamed".to_string());
            let unique = idx.options.as_ref().and_then(|o| o.unique).unwrap_or(false);
            let key = Bson::Document(idx.keys).into_relaxed_extjson();
            out.push(MongoIndexInfo { name, key, unique });
        }
        Ok(out)
    }

    pub async fn run_command(&self, database: &str, command_json: &str) -> Result<MongoCommandResult> {
        let start = Instant::now();
        let cmd = Self::parse_json_doc(Some(command_json), "MongoDB 命令")?;
        if cmd.is_empty() {
            anyhow::bail!("MongoDB 命令 JSON 不能为空");
        }
        let doc = self.client.database(database).run_command(cmd).await?;
        Ok(MongoCommandResult {
            output: Bson::Document(doc).into_relaxed_extjson(),
            execution_ms: start.elapsed().as_millis() as u64,
        })
    }

    pub async fn create_collection(&self, database: &str, collection: &str) -> Result<()> {
        let trimmed = collection.trim();
        if trimmed.is_empty() {
            anyhow::bail!("集合名称不能为空");
        }
        self.client
            .database(database)
            .create_collection(trimmed)
            .await?;
        Ok(())
    }

    pub async fn drop_collection(&self, database: &str, collection: &str) -> Result<()> {
        self.client
            .database(database)
            .collection::<Document>(collection)
            .drop()
            .await?;
        Ok(())
    }
}
