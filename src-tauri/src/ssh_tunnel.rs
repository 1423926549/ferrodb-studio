use crate::models::SshConfig;
use anyhow::{Context, Result};
use async_trait::async_trait;
use russh::client;
use russh_keys::key::PublicKey;
use std::sync::Arc;
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

struct ClientHandler;

#[async_trait]
impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        Ok(true)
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
    ) -> Result<Self> {
        let config = Arc::new(client::Config::default());
        let addr = (ssh.host.as_str(), ssh.port);
        let mut session = client::connect(config, addr, ClientHandler)
            .await
            .with_context(|| format!("连接 SSH 跳板机 {}:{} 失败", ssh.host, ssh.port))?;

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
