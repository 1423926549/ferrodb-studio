use crate::models::SshConfig;
use crate::storage::write_file_atomic;
use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono::Utc;
use russh::client;
use russh_keys::key::PublicKey;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

static KNOWN_HOSTS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostEntry {
    pub algorithm: String,
    pub fingerprint_sha256: String,
    pub first_seen_at: String,
}

pub struct SshKnownHostsStore {
    path: PathBuf,
}

impl SshKnownHostsStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn verify_or_trust(
        &self,
        host_id: &str,
        algorithm: &str,
        fingerprint_sha256: &str,
    ) -> Result<()> {
        verify_or_trust_host_key(&self.path, host_id, algorithm, fingerprint_sha256)
    }
}

pub fn verify_or_trust_host_key(
    known_hosts_path: &Path,
    host_id: &str,
    algorithm: &str,
    fingerprint_sha256: &str,
) -> Result<()> {
    let _guard = KNOWN_HOSTS_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("SSH known_hosts 锁状态异常"))?;

    let mut entries: BTreeMap<String, KnownHostEntry> = if known_hosts_path.exists() {
        let raw = fs::read_to_string(known_hosts_path)
            .with_context(|| format!("读取 SSH known_hosts 失败: {}", known_hosts_path.display()))?;
        if raw.trim().is_empty() {
            BTreeMap::new()
        } else {
            serde_json::from_str(&raw).with_context(|| {
                format!("解析 SSH known_hosts 失败: {}", known_hosts_path.display())
            })?
        }
    } else {
        BTreeMap::new()
    };

    if let Some(existing) = entries.get(host_id) {
        if existing.fingerprint_sha256 == fingerprint_sha256 {
            return Ok(());
        }
        anyhow::bail!(
            "SSH 主机公钥指纹不匹配，已拒绝连接！\n\
             目标主机: {host_id}\n\
             已记录指纹: {} ({})\n\
             服务端当前指纹: {} ({})\n\
             如确认服务器已重装或更换密钥，请检查并更新文件: {}",
            existing.fingerprint_sha256,
            existing.algorithm,
            fingerprint_sha256,
            algorithm,
            known_hosts_path.display()
        );
    }

    entries.insert(
        host_id.to_string(),
        KnownHostEntry {
            algorithm: algorithm.to_string(),
            fingerprint_sha256: fingerprint_sha256.to_string(),
            first_seen_at: Utc::now().to_rfc3339(),
        },
    );

    let json = serde_json::to_string_pretty(&entries)?;
    write_file_atomic(known_hosts_path, json.as_bytes())
        .with_context(|| format!("保存 SSH known_hosts 失败: {}", known_hosts_path.display()))?;
    Ok(())
}

struct ClientHandler {
    host_id: String,
    known_hosts_path: PathBuf,
    verify_error: Arc<Mutex<Option<String>>>,
}

#[async_trait]
impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        let algorithm = server_public_key.name();
        let fingerprint = server_public_key.fingerprint();
        match verify_or_trust_host_key(&self.known_hosts_path, &self.host_id, algorithm, &fingerprint) {
            Ok(()) => Ok(true),
            Err(e) => {
                if let Ok(mut guard) = self.verify_error.lock() {
                    *guard = Some(format!("{e:#}"));
                }
                Ok(false)
            }
        }
    }
}

pub struct ActiveTunnel {
    pub local_port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task_handle: JoinHandle<()>,
}

impl ActiveTunnel {
    pub async fn start(
        ssh: &SshConfig,
        remote_host: &str,
        remote_port: u16,
        known_hosts_path: &Path,
    ) -> Result<Self> {
        let config = Arc::new(client::Config::default());
        let addr = (ssh.host.as_str(), ssh.port);
        let host_id = format!("{}:{}", ssh.host.trim(), ssh.port);
        let verify_error = Arc::new(Mutex::new(None));
        let handler = ClientHandler {
            host_id,
            known_hosts_path: known_hosts_path.to_path_buf(),
            verify_error: verify_error.clone(),
        };

        let mut session = match client::connect(config, addr, handler).await {
            Ok(s) => s,
            Err(err) => {
                if let Ok(guard) = verify_error.lock() {
                    if let Some(msg) = guard.as_ref() {
                        anyhow::bail!("{msg}");
                    }
                }
                return Err(err)
                    .with_context(|| format!("连接 SSH 跳板机 {}:{} 失败", ssh.host, ssh.port));
            }
        };

        let auth_ok = if ssh.auth_type == "key" {
            let key_path = ssh
                .private_key_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .context("已选择密钥认证，但未指定私钥文件路径")?;
            let pass = ssh
                .passphrase
                .as_deref()
                .filter(|s| !s.is_empty());
            let key_pair = russh_keys::load_secret_key(key_path, pass)
                .with_context(|| format!("加载 SSH 私钥失败: {key_path}"))?;
            session
                .authenticate_publickey(&ssh.username, Arc::new(key_pair))
                .await
                .context("SSH 公钥认证过程出错")?
        } else {
            let password = ssh.password.as_deref().unwrap_or("");
            session
                .authenticate_password(&ssh.username, password)
                .await
                .context("SSH 密码认证过程出错")?
        };

        if !auth_ok {
            anyhow::bail!("SSH 认证被服务器拒绝，请检查用户名或密码/私钥");
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("绑定本地 SSH 隧道转发端口失败")?;
        let local_port = listener.local_addr()?.port();

        let session = Arc::new(tokio::sync::Mutex::new(session));
        let target_host = remote_host.to_string();
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

        let task_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accepted = listener.accept() => {
                        let Ok((mut inbound, peer)) = accepted else {
                            break;
                        };
                        let sess_clone = session.clone();
                        let host_clone = target_host.clone();
                        tokio::spawn(async move {
                            let channel_res = {
                                let guard = sess_clone.lock().await;
                                guard.channel_open_direct_tcpip(
                                    host_clone,
                                    remote_port as u32,
                                    peer.ip().to_string(),
                                    peer.port() as u32,
                                ).await
                            };
                            if let Ok(channel) = channel_res {
                                let mut stream = channel.into_stream();
                                let _ = copy_bidirectional(&mut inbound, &mut stream).await;
                            }
                        });
                    }
                }
            }
        });

        Ok(Self {
            local_port,
            shutdown_tx: Some(shutdown_tx),
            task_handle,
        })
    }

    pub fn close(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        self.task_handle.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_known_hosts_tofu_match_and_mismatch() {
        let dir = std::env::temp_dir().join(format!("ferrodb-ssh-kh-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let kh_path = dir.join("ssh_known_hosts.json");
        let store = SshKnownHostsStore::new(&kh_path);

        // 1. First connection trusts and persists host key (TOFU)
        store
            .verify_or_trust("bastion.example.com:22", "ssh-ed25519", "SHA256:abc123")
            .unwrap();
        assert!(kh_path.exists());

        // 2. Subsequent connection with matching fingerprint succeeds
        store
            .verify_or_trust("bastion.example.com:22", "ssh-ed25519", "SHA256:abc123")
            .unwrap();

        // 3. Mismatched fingerprint is rejected with clear warning
        let err = store
            .verify_or_trust("bastion.example.com:22", "ssh-ed25519", "SHA256:tampered999")
            .unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("指纹不匹配"));
        assert!(msg.contains("SHA256:abc123"));
        assert!(msg.contains("SHA256:tampered999"));

        let _ = fs::remove_dir_all(&dir);
    }
}
