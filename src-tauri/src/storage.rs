use crate::crypto::VaultCrypto;
use crate::models::{ConnectionConfig, ConnectionInput, QueryHistoryEntry};
use anyhow::Result;
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub struct AppStorage {
    data_dir: PathBuf,
    vault: VaultCrypto,
}

impl AppStorage {
    pub fn new(data_dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&data_dir)?;
        let vault = VaultCrypto::load_or_create(&data_dir.join("vault.key"))?;
        Ok(Self { data_dir, vault })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn connections_file(&self) -> PathBuf {
        self.data_dir.join("connections.json")
    }

    fn history_file(&self) -> PathBuf {
        self.data_dir.join("history.json")
    }

    /// Clean up legacy auto-seeded sample SQLite DB and sample connection entry while keeping real user connections intact.
    pub fn cleanup_legacy_sample(&self) -> Result<()> {
        for filename in [
            "sample_ecommerce.db",
            "sample_ecommerce.db-wal",
            "sample_ecommerce.db-shm",
        ] {
            let p = self.data_dir.join(filename);
            if p.exists() {
                let _ = fs::remove_file(p);
            }
        }

        if self.connections_file().exists() {
            let items = self.list_connections()?;
            let original_len = items.len();
            let filtered: Vec<ConnectionConfig> = items
                .into_iter()
                .filter(|c| c.id != "conn-sample-sqlite")
                .collect();
            if filtered.len() != original_len {
                self.write_connections_raw(&filtered)?;
            }
        }
        Ok(())
    }

    pub fn list_connections(&self) -> Result<Vec<ConnectionConfig>> {
        let path = self.connections_file();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)?;
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        let mut items: Vec<ConnectionConfig> = serde_json::from_str(&raw)?;
        for c in &mut items {
            c.password = self.vault.decrypt_opt(&c.password)?;
            if let Some(ssh) = &mut c.ssh {
                ssh.password = self.vault.decrypt_opt(&ssh.password)?;
                ssh.passphrase = self.vault.decrypt_opt(&ssh.passphrase)?;
            }
        }
        Ok(items)
    }

    pub fn get_connection(&self, id: &str) -> Result<ConnectionConfig> {
        self.list_connections()?
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("找不到指定连接: {id}"))
    }

    pub fn save_connection(&self, input: ConnectionInput) -> Result<ConnectionConfig> {
        let mut items = self.list_connections()?;
        let now = Utc::now().to_rfc3339();
        let id = input
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("conn-{}", Uuid::new_v4().simple()));

        let created_at = items
            .iter()
            .find(|c| c.id == id)
            .map(|c| c.created_at.clone())
            .unwrap_or(now);

        let cfg = ConnectionConfig {
            id: id.clone(),
            name: input.name,
            group: if input.group.trim().is_empty() {
                "默认分组".to_string()
            } else {
                input.group
            },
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
            created_at,
        };

        if let Some(slot) = items.iter_mut().find(|c| c.id == id) {
            *slot = cfg.clone();
        } else {
            items.push(cfg.clone());
        }

        self.write_connections_raw(&items)?;
        Ok(cfg)
    }

    pub fn delete_connection(&self, id: &str) -> Result<()> {
        let mut items = self.list_connections()?;
        items.retain(|c| c.id != id);
        self.write_connections_raw(&items)?;
        Ok(())
    }

    fn write_connections_raw(&self, items: &[ConnectionConfig]) -> Result<()> {
        let mut encrypted = Vec::with_capacity(items.len());
        for item in items {
            let mut copy = item.clone();
            copy.password = self.vault.encrypt_opt(&copy.password)?;
            if let Some(ssh) = &mut copy.ssh {
                ssh.password = self.vault.encrypt_opt(&ssh.password)?;
                ssh.passphrase = self.vault.encrypt_opt(&ssh.passphrase)?;
            }
            encrypted.push(copy);
        }
        let json = serde_json::to_string_pretty(&encrypted)?;
        fs::write(self.connections_file(), json)?;
        Ok(())
    }

    pub fn list_history(&self) -> Result<Vec<QueryHistoryEntry>> {
        let path = self.history_file();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path)?;
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        Ok(serde_json::from_str(&raw)?)
    }

    pub fn append_history(&self, entry: QueryHistoryEntry) -> Result<()> {
        let mut list = self.list_history().unwrap_or_default();
        list.insert(0, entry);
        list.truncate(200);
        fs::write(self.history_file(), serde_json::to_string_pretty(&list)?)?;
        Ok(())
    }

    pub fn clear_history(&self) -> Result<()> {
        fs::write(self.history_file(), "[]")?;
        Ok(())
    }
}
