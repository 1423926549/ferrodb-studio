use crate::storage::write_file_atomic;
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
const DPAPI_PREFIX: &str = "dpapi:v1:";

#[cfg(target_os = "windows")]
mod win_dpapi {
    use anyhow::{Context, Result};

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut core::ffi::c_void,
            p_prompt_struct: *mut core::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    pub fn protect(plain: &[u8]) -> Result<Vec<u8>> {
        let len_u32 = u32::try_from(plain.len()).context("DPAPI 输入长度溢出")?;
        let in_blob = DataBlob {
            cb_data: len_u32,
            pb_data: plain.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                core::ptr::null(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            anyhow::bail!("DPAPI 加密密钥失败: {err}");
        }

        let out_bytes = unsafe {
            let slice = core::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize);
            let vec = slice.to_vec();
            LocalFree(out_blob.pb_data.cast());
            vec
        };
        Ok(out_bytes)
    }

    pub fn unprotect(cipher: &[u8]) -> Result<Vec<u8>> {
        let len_u32 = u32::try_from(cipher.len()).context("DPAPI 密文长度溢出")?;
        let in_blob = DataBlob {
            cb_data: len_u32,
            pb_data: cipher.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };

        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                core::ptr::null_mut(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            anyhow::bail!("DPAPI 解密密钥失败: {err}");
        }

        let out_bytes = unsafe {
            let slice = core::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize);
            let vec = slice.to_vec();
            LocalFree(out_blob.pb_data.cast());
            vec
        };
        Ok(out_bytes)
    }
}

fn encode_key_file_payload(raw_key: &[u8; 32]) -> Result<String> {
    #[cfg(target_os = "windows")]
    {
        let protected = win_dpapi::protect(raw_key)?;
        Ok(format!("{DPAPI_PREFIX}{}", B64.encode(protected)))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(B64.encode(raw_key))
    }
}

fn decode_key_file_payload(raw: &str) -> Result<([u8; 32], bool)> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(DPAPI_PREFIX) {
        #[cfg(target_os = "windows")]
        {
            let cipher_bytes = B64.decode(rest).context("DPAPI 密钥文件 Base64 解码失败")?;
            let plain_bytes = win_dpapi::unprotect(&cipher_bytes)?;
            if plain_bytes.len() != 32 {
                anyhow::bail!("无效的 DPAPI 密钥长度: {}", plain_bytes.len());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&plain_bytes);
            return Ok((key, false));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = rest;
            anyhow::bail!("当前平台不支持读取 Windows DPAPI 保护的密钥文件");
        }
    }

    let bytes = B64
        .decode(trimmed)
        .context("密钥文件 Base64 解码失败")?;
    if bytes.len() != 32 {
        anyhow::bail!("无效的密钥长度: {}", bytes.len());
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes);
    Ok((key, cfg!(target_os = "windows")))
}

#[derive(Clone)]
pub struct VaultCrypto {
    key: [u8; 32],
}

impl VaultCrypto {
    pub fn load_or_create(key_path: &Path) -> Result<Self> {
        if key_path.exists() {
            let raw = fs::read_to_string(key_path)
                .with_context(|| format!("读取密钥文件失败: {}", key_path.display()))?;
            let (key, needs_dpapi_migration) = decode_key_file_payload(&raw)?;
            if needs_dpapi_migration {
                let upgraded = encode_key_file_payload(&key)?;
                write_file_atomic(key_path, upgraded.as_bytes())
                    .with_context(|| format!("迁移密钥文件至 DPAPI 失败: {}", key_path.display()))?;
            }
            return Ok(Self { key });
        }

        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        let payload = encode_key_file_payload(&key)?;
        write_file_atomic(key_path, payload.as_bytes())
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

    #[cfg(target_os = "windows")]
    #[test]
    fn dpapi_roundtrip_and_legacy_key_migration() {
        let dir = std::env::temp_dir().join(format!("ferrodb-dpapi-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key_path = dir.join("vault.key");

        // 1. Fresh key creation uses DPAPI prefix
        let v1 = VaultCrypto::load_or_create(&key_path).unwrap();
        let content1 = fs::read_to_string(&key_path).unwrap();
        assert!(content1.starts_with(DPAPI_PREFIX));
        let enc = v1.encrypt("secret-val").unwrap();
        let v1_reloaded = VaultCrypto::load_or_create(&key_path).unwrap();
        assert_eq!(v1_reloaded.decrypt(&enc).unwrap(), "secret-val");

        // 2. Legacy plain Base64 key is accepted and automatically migrated to DPAPI
        let legacy_path = dir.join("legacy.key");
        let legacy_raw = [99u8; 32];
        let legacy_vault = VaultCrypto::from_raw_key(legacy_raw);
        let legacy_cipher = legacy_vault.encrypt("legacy-secret").unwrap();
        fs::write(&legacy_path, B64.encode(legacy_raw)).unwrap();

        let migrated = VaultCrypto::load_or_create(&legacy_path).unwrap();
        let upgraded_content = fs::read_to_string(&legacy_path).unwrap();
        assert!(upgraded_content.starts_with(DPAPI_PREFIX));
        assert_eq!(migrated.decrypt(&legacy_cipher).unwrap(), "legacy-secret");

        let _ = fs::remove_dir_all(&dir);
    }
}
