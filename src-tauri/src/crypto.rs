use aes_gcm::{
    aead::{Aead, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rand::RngCore;
use std::fs;
use std::path::Path;

const ENC_PREFIX: &str = "enc:v1:";

#[derive(Clone)]
pub struct VaultCrypto {
    key: [u8; 32],
}

impl VaultCrypto {
    pub fn load_or_create(key_path: &Path) -> Result<Self> {
        if key_path.exists() {
            let raw = fs::read_to_string(key_path)
                .with_context(|| format!("读取密钥文件失败: {}", key_path.display()))?;
            let bytes = B64
                .decode(raw.trim())
                .context("密钥文件 Base64 解码失败")?;
            if bytes.len() != 32 {
                anyhow::bail!("无效的密钥长度: {}", bytes.len());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            return Ok(Self { key });
        }

        if let Some(parent) = key_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        fs::write(key_path, B64.encode(key))
            .with_context(|| format!("写入密钥文件失败: {}", key_path.display()))?;
        Ok(Self { key })
    }

    pub fn from_raw_key(key: [u8; 32]) -> Self {
        Self { key }
    }

    pub fn encrypt_opt(&self, plain: &Option<String>) -> Result<Option<String>> {
        match plain {
            None => Ok(None),
            Some(s) if s.is_empty() => Ok(Some(String::new())),
            Some(s) if s.starts_with(ENC_PREFIX) => Ok(Some(s.clone())),
            Some(s) => Ok(Some(self.encrypt(s)?)),
        }
    }

    pub fn decrypt_opt(&self, cipher: &Option<String>) -> Result<Option<String>> {
        match cipher {
            None => Ok(None),
            Some(s) if s.is_empty() => Ok(Some(String::new())),
            Some(s) if s.starts_with(ENC_PREFIX) => Ok(Some(self.decrypt(s)?)),
            Some(s) => Ok(Some(s.clone())),
        }
    }

    pub fn encrypt(&self, plaintext: &str) -> Result<String> {
        let cipher = Aes256Gcm::new_from_slice(&self.key)?;
        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|e| anyhow::anyhow!("加密失败: {e}"))?;

        let mut payload = Vec::with_capacity(12 + ciphertext.len());
        payload.extend_from_slice(&nonce_bytes);
        payload.extend_from_slice(&ciphertext);
        Ok(format!("{ENC_PREFIX}{}", B64.encode(payload)))
    }

    pub fn decrypt(&self, encoded: &str) -> Result<String> {
        let stripped = encoded
            .strip_prefix(ENC_PREFIX)
            .unwrap_or(encoded);
        let payload = B64.decode(stripped).context("密文 Base64 解码失败")?;
        if payload.len() < 13 {
            anyhow::bail!("密文长度异常");
        }
        let (nonce_bytes, ct) = payload.split_at(12);
        let cipher = Aes256Gcm::new_from_slice(&self.key)?;
        let nonce = Nonce::from_slice(nonce_bytes);
        let plain_bytes = cipher
            .decrypt(nonce, ct)
            .map_err(|e| anyhow::anyhow!("解密失败: {e}"))?;
        String::from_utf8(plain_bytes).context("解密内容非有效 UTF-8")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_aes_gcm() {
        let vault = VaultCrypto::from_raw_key([42u8; 32]);
        let secret = "P@ssw0rd_测试密码!";
        let encrypted = vault.encrypt(secret).unwrap();
        assert!(encrypted.starts_with(ENC_PREFIX));
        assert_ne!(encrypted, secret);
        let decrypted = vault.decrypt(&encrypted).unwrap();
        assert_eq!(decrypted, secret);
    }
}
