use crate::crypto::VaultCrypto;
use crate::models::{ConnectionConfig, ConnectionInput, QueryHistoryEntry};
use anyhow::{Context, Result};
use chrono::Utc;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

pub fn write_file_atomic(path: &Path, contents: &[u8]) -> Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));

    let write_res = (|| -> Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .with_context(|| format!("创建临时文件失败: {}", tmp_path.display()))?;
        f.write_all(contents)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp_path, path)
            .with_context(|| format!("原子替换文件失败: {}", path.display()))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

pub struct AppStorage {
    data_dir: PathBuf,
    vault: VaultCrypto,
    io_lock: Mutex<()>,
}

impl AppStorage {
    pub fn new(data_dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&data_dir)?;
        let vault = VaultCrypto::load_or_create(&data_dir.join("vault.key"))?;
        Ok(Self {
            data_dir,
            vault,
            io_lock: Mutex::new(()),
        })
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

    fn lock_io(&self) -> Result<std::sync::MutexGuard<'_, ()>> {
        self.io_lock
            .lock()
            .map_err(|_| anyhow::anyhow!("本地存储互斥锁状态异常"))
    }

    fn list_connections_unlocked(&self) -> Result<Vec<ConnectionConfig>> {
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

    fn write_connections_unlocked(&self, items: &[ConnectionConfig]) -> Result<()> {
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
        write_file_atomic(&self.connections_file(), json.as_bytes())?;
        Ok(())
    }

    fn list_history_unlocked(&self) -> Result<Vec<QueryHistoryEntry>> {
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

    /// Clean up legacy auto-seeded sample SQLite DB and sample connection entry while keeping real user connections intact.
    pub fn cleanup_legacy_sample(&self) -> Result<()> {
        let _guard = self.lock_io()?;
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
            let items = self.list_connections_unlocked()?;
            let original_len = items.len();
            let filtered: Vec<ConnectionConfig> = items
                .into_iter()
                .filter(|c| c.id != "conn-sample-sqlite")
                .collect();
            if filtered.len() != original_len {
                self.write_connections_unlocked(&filtered)?;
            }
        }
        Ok(())
    }

    pub fn list_connections(&self) -> Result<Vec<ConnectionConfig>> {
        let _guard = self.lock_io()?;
        self.list_connections_unlocked()
    }

    pub fn get_connection(&self, id: &str) -> Result<ConnectionConfig> {
        self.list_connections()?
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("找不到指定连接: {id}"))
    }

    pub fn save_connection(&self, input: ConnectionInput) -> Result<ConnectionConfig> {
        let _guard = self.lock_io()?;
        let mut items = self.list_connections_unlocked()?;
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

        self.write_connections_unlocked(&items)?;
        Ok(cfg)
    }

    pub fn delete_connection(&self, id: &str) -> Result<()> {
        let _guard = self.lock_io()?;
        let mut items = self.list_connections_unlocked()?;
        items.retain(|c| c.id != id);
        self.write_connections_unlocked(&items)?;
        Ok(())
    }

    pub fn list_history(&self) -> Result<Vec<QueryHistoryEntry>> {
        let _guard = self.lock_io()?;
        self.list_history_unlocked()
    }

    pub fn append_history(&self, entry: QueryHistoryEntry) -> Result<()> {
        let _guard = self.lock_io()?;
        let mut list = self.list_history_unlocked().unwrap_or_default();
        list.insert(0, entry);
        list.truncate(200);
        let json = serde_json::to_string_pretty(&list)?;
        write_file_atomic(&self.history_file(), json.as_bytes())?;
        Ok(())
    }

    pub fn clear_history(&self) -> Result<()> {
        let _guard = self.lock_io()?;
        write_file_atomic(&self.history_file(), b"[]")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{DbDriver, EnvKind};
    use std::sync::Arc;

    #[test]
    fn concurrent_save_connection_and_append_history_remain_valid() {
        let dir = std::env::temp_dir().join(format!("ferrodb-storage-test-{}", Uuid::new_v4()));
        let storage = Arc::new(AppStorage::new(dir.clone()).unwrap());

        let mut handles = Vec::new();
        for idx in 0..8 {
            let st = storage.clone();
            handles.push(std::thread::spawn(move || {
                for j in 0..5 {
                    st.save_connection(ConnectionInput {
                        id: Some(format!("conn-{idx}-{j}")),
                        name: format!("Conn {idx}-{j}"),
                        group: "test".into(),
                        driver: DbDriver::Sqlite,
                        env: EnvKind::Dev,
                        host: None,
                        port: None,
                        database: None,
                        username: None,
                        password: Some("secret".into()),
                        file_path: Some("test.db".into()),
                        use_tls: false,
                        ssh: None,
                    })
                    .unwrap();

                    st.append_history(QueryHistoryEntry {
                        id: format!("h-{idx}-{j}"),
                        connection_id: "c1".into(),
                        connection_name: "C1".into(),
                        driver: DbDriver::Sqlite,
                        database: None,
                        sql: format!("SELECT {idx}, {j};"),
                        execution_ms: 1,
                        row_count: 1,
                        success: true,
                        error: None,
                        executed_at: Utc::now().to_rfc3339(),
                    })
                    .unwrap();
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        let conns = storage.list_connections().unwrap();
        assert_eq!(conns.len(), 40);
        let history = storage.list_history().unwrap();
        assert_eq!(history.len(), 40);

        let _ = fs::remove_dir_all(&dir);
    }
}
