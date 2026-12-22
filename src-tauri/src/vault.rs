//! DPAPI-encrypted local secret vault and Rust-enforced application passcode store.
//!
//! Secrets (`p2pCrypto` ECDH private keys, external transcription/LLM keys) are
//! encrypted per-Windows-user via `CryptProtectData` (`CRYPTPROTECT_UI_FORBIDDEN`)
//! with domain-separation entropy, zeroizing plaintext buffers on drop, and
//! written atomically with owner-only permissions via [`crate::config::write_private_json`].
//!
//! `AppPasscodeStore` replaces the `localStorage`-only passcode lock with a
//! backend 100k-iteration PBKDF2-HMAC-SHA256 verifier, an anti-strip marker
//! (`.app-passcode-provisioned`), and a persistent brute-force cooldown that
//! survives app restarts.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use hmac::{Hmac, KeyInit, Mac};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::error::UiError;

type HmacSha256 = Hmac<Sha256>;

const VAULT_FILE: &str = "secrets.vault.json";
const PASSCODE_FILE: &str = "app-passcode.json";
const PASSCODE_MARKER: &str = ".app-passcode-provisioned";
const MAX_KEY_LEN: usize = 128;
const MAX_SECRET_BYTES: usize = 128 * 1024;
const MAX_VAULT_ENTRIES: usize = 512;
const MAX_VAULT_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PASSCODE_FILE_BYTES: u64 = 64 * 1024;
const PBKDF2_ITERS: u32 = 100_000;
const SALT_BYTES: usize = 16;
const PEPPER_BYTES: usize = 32;
const MIN_PASSCODE_LEN: usize = 4;
const MAX_PASSCODE_LEN: usize = 32;
const ALLOWED_AUTOLOCK: &[u16] = &[0, 1, 5, 15, 30, 60];
#[cfg(not(windows))]
const FILE0600_ENC: &str = "file0600";
#[cfg(target_os = "linux")]
const LINUX_ENC: &str = "aes256gcm-v1";
#[cfg(target_os = "linux")]
const LINUX_AAD: &[u8] = b"project_alpha.secret_vault.linux.v1";

#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"project_alpha.secret_vault.v1";

trait MasterKeyProvider: Send + Sync {
    #[allow(dead_code)]
    fn load_or_create_key(&self) -> Result<[u8; 32], UiError>;
}

struct UnusedMasterKeyProvider;

impl MasterKeyProvider for UnusedMasterKeyProvider {
    fn load_or_create_key(&self) -> Result<[u8; 32], UiError> {
        Err(UiError::new(
            "VAULT_KEYSTORE_UNAVAILABLE",
            "platform secret storage is unavailable",
        ))
    }
}

#[cfg(target_os = "linux")]
struct SecretServiceMasterKeyProvider;

#[cfg(target_os = "linux")]
impl MasterKeyProvider for SecretServiceMasterKeyProvider {
    fn load_or_create_key(&self) -> Result<[u8; 32], UiError> {
        use std::sync::OnceLock;

        static INIT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        let _guard = INIT_LOCK.get_or_init(|| Mutex::new(())).lock();
        let entry = keyring::Entry::new("project_alpha", "secret-vault-master-key-v1")
            .map_err(|_| key_store_unavailable())?;
        match entry.get_secret() {
            Ok(secret) => {
                if secret.len() != 32 {
                    let mut secret = secret;
                    zeroize_bytes(&mut secret);
                    return Err(UiError::new(
                        "VAULT_KEYSTORE_CORRUPT",
                        "stored vault master key has an invalid length",
                    ));
                }
                let mut key = [0u8; 32];
                key.copy_from_slice(&secret);
                let mut secret = secret;
                zeroize_bytes(&mut secret);
                Ok(key)
            }
            Err(keyring::Error::NoEntry) => {
                let mut key = [0u8; 32];
                rand::fill(&mut key);
                if entry.set_secret(&key).is_err() {
                    zeroize_bytes(&mut key);
                    return Err(key_store_unavailable());
                }
                Ok(key)
            }
            Err(_) => Err(key_store_unavailable()),
        }
    }
}

#[cfg(target_os = "linux")]
fn key_store_unavailable() -> UiError {
    UiError::new(
        "VAULT_KEYSTORE_UNAVAILABLE",
        "Linux Secret Service is unavailable or locked",
    )
}

#[cfg(all(test, target_os = "linux"))]
struct TestMasterKeyProvider {
    key: [u8; 32],
    available: bool,
}

#[cfg(all(test, target_os = "linux"))]
impl TestMasterKeyProvider {
    fn available() -> Self {
        Self {
            key: [0x5a; 32],
            available: true,
        }
    }

    fn unavailable() -> Self {
        Self {
            key: [0; 32],
            available: false,
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
impl MasterKeyProvider for TestMasterKeyProvider {
    fn load_or_create_key(&self) -> Result<[u8; 32], UiError> {
        if self.available {
            Ok(self.key)
        } else {
            Err(key_store_unavailable())
        }
    }
}

fn default_master_key_provider() -> Arc<dyn MasterKeyProvider> {
    #[cfg(all(test, target_os = "linux"))]
    {
        use std::sync::OnceLock;
        static PROVIDER: OnceLock<Arc<TestMasterKeyProvider>> = OnceLock::new();
        return PROVIDER
            .get_or_init(|| Arc::new(TestMasterKeyProvider::available()))
            .clone();
    }
    #[cfg(all(not(test), target_os = "linux"))]
    {
        return Arc::new(SecretServiceMasterKeyProvider);
    }
    #[cfg(not(target_os = "linux"))]
    {
        Arc::new(UnusedMasterKeyProvider)
    }
}

fn now_unix_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // Volatile write prevents the optimizer from eliding buffer scrubbing.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn pbkdf2_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut block = Vec::with_capacity(salt.len() + 4);
    block.extend_from_slice(salt);
    block.extend_from_slice(&1u32.to_be_bytes());

    let base_mac = HmacSha256::new_from_slice(password).expect("HMAC accepts any key");
    let mut mac = base_mac.clone();
    mac.update(&block);
    let mut u = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&u);

    for _ in 1..iterations {
        let mut mac = base_mac.clone();
        mac.update(&u);
        u = mac.finalize().into_bytes();
        for (dst, src) in out.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SealedPepper {
    pub enc: String,
    pub data: String,
}

fn create_sealed_pepper_with_provider(
    provider: &dyn MasterKeyProvider,
) -> Result<(Vec<u8>, SealedPepper), UiError> {
    let mut pepper = vec![0u8; PEPPER_BYTES];
    rand::fill(pepper.as_mut_slice());
    let (enc, data) = match seal_bytes_with_provider(&pepper, provider) {
        Ok(pair) => pair,
        Err(err) => {
            zeroize_bytes(&mut pepper);
            return Err(err);
        }
    };
    Ok((
        pepper,
        SealedPepper {
            enc: enc.to_owned(),
            data,
        },
    ))
}

pub(crate) fn derive_peppered_pin_hash(
    candidate: &[u8],
    salt: &[u8],
    pepper: &[u8],
    iterations: u32,
) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(pepper).expect("HMAC accepts any key");
    mac.update(candidate);
    let mut key_material = mac.finalize().into_bytes();
    let out = pbkdf2_sha256(&key_material, salt, iterations);
    zeroize_bytes(&mut key_material);
    out
}

pub(crate) fn verify_optional_peppered_hash(
    candidate: &[u8],
    salt: &[u8],
    expected: &[u8],
    pepper: Option<&SealedPepper>,
    iterations: u32,
) -> Result<bool, UiError> {
    try_verify_optional_peppered_hash_with_provider(
        candidate,
        salt,
        expected,
        pepper,
        iterations,
        default_master_key_provider().as_ref(),
    )
}

fn try_verify_optional_peppered_hash_with_provider(
    candidate: &[u8],
    salt: &[u8],
    expected: &[u8],
    pepper: Option<&SealedPepper>,
    iterations: u32,
    provider: &dyn MasterKeyProvider,
) -> Result<bool, UiError> {
    if expected.len() != 32 {
        return Ok(false);
    }
    let derived = match pepper {
        Some(sp) => {
            let mut raw_pepper = unseal_bytes_with_provider(&sp.enc, &sp.data, provider)?;
            if raw_pepper.len() != PEPPER_BYTES {
                zeroize_bytes(&mut raw_pepper);
                return Err(UiError::new(
                    "PASSCODE_CORRUPT",
                    "stored passcode pepper has an invalid length",
                ));
            }
            let dk = derive_peppered_pin_hash(candidate, salt, &raw_pepper, iterations);
            zeroize_bytes(&mut raw_pepper);
            dk
        }
        None => pbkdf2_sha256(candidate, salt, iterations),
    };
    Ok(constant_time_eq(&derived, expected))
}

fn migrate_legacy_pepper_with_provider(
    pepper: &mut Option<SealedPepper>,
    provider: &dyn MasterKeyProvider,
) -> Result<(), UiError> {
    #[cfg(target_os = "linux")]
    if let Some(sealed) = pepper.as_mut()
        && sealed.enc == FILE0600_ENC
    {
        let mut raw = unseal_bytes_with_provider(&sealed.enc, &sealed.data, provider)?;
        if raw.len() != PEPPER_BYTES {
            zeroize_bytes(&mut raw);
            return Err(UiError::new(
                "PASSCODE_CORRUPT",
                "stored passcode pepper has an invalid length",
            ));
        }
        let encrypted = seal_bytes_with_provider(&raw, provider);
        zeroize_bytes(&mut raw);
        let (enc, data) = encrypted?;
        sealed.enc = enc.to_owned();
        sealed.data = data;
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pepper, provider);
    }
    Ok(())
}

pub(crate) fn hash_pin_with_sealed_pepper(
    candidate: &[u8],
    salt: &[u8],
    iterations: u32,
) -> Result<([u8; 32], SealedPepper), UiError> {
    hash_pin_with_sealed_pepper_using_provider(
        candidate,
        salt,
        iterations,
        default_master_key_provider().as_ref(),
    )
}

fn hash_pin_with_sealed_pepper_using_provider(
    candidate: &[u8],
    salt: &[u8],
    iterations: u32,
    provider: &dyn MasterKeyProvider,
) -> Result<([u8; 32], SealedPepper), UiError> {
    let (mut pepper, sealed) = create_sealed_pepper_with_provider(provider)?;
    let dk = derive_peppered_pin_hash(candidate, salt, &pepper, iterations);
    zeroize_bytes(&mut pepper);
    Ok((dk, sealed))
}

fn random_salt_hex() -> String {
    let mut bytes = [0u8; SALT_BYTES];
    rand::fill(&mut bytes);
    hex::encode(bytes)
}

fn validate_key(key: &str) -> Result<(), UiError> {
    if key.is_empty()
        || key.len() > MAX_KEY_LEN
        || key.contains("..")
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err(UiError::new("VAULT_INVALID_KEY", "invalid secret key"));
    }
    // Reserve the scoped namespace. A malformed `slot:` key must never fall
    // through to the global-key path and bypass hidden-account gating.
    if let Some(rest) = key.strip_prefix("slot:") {
        let Some((slot, name)) = rest.split_once(':') else {
            return Err(UiError::new("VAULT_INVALID_KEY", "invalid secret key"));
        };
        if name.is_empty() || crate::tg::validate_slot(slot).is_err() {
            return Err(UiError::new("VAULT_INVALID_KEY", "invalid secret key"));
        }
    }
    Ok(())
}

/// Extracts the owning slot from a `slot:<slot>:<name>` key, if scoped to a slot.
pub fn slot_from_key(key: &str) -> Option<&str> {
    let rest = key.strip_prefix("slot:")?;
    let (slot, name) = rest.split_once(':')?;
    if name.is_empty() || crate::tg::validate_slot(slot).is_err() {
        None
    } else {
        Some(slot)
    }
}

#[cfg(windows)]
fn seal_bytes(plain: &[u8]) -> Result<(&'static str, String), UiError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    };

    if plain.len() > u32::MAX as usize {
        return Err(UiError::new(
            "VAULT_TOO_LARGE",
            "secret exceeds DPAPI limit",
        ));
    }
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &data_in,
            std::ptr::null(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pbData.is_null() {
        return Err(UiError::new(
            "VAULT_CRYPTO_ERROR",
            "DPAPI CryptProtectData failed",
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize) };
    let encoded = B64.encode(slice);
    unsafe {
        LocalFree(data_out.pbData as *mut core::ffi::c_void);
    }
    Ok(("dpapi", encoded))
}

#[cfg(windows)]
fn unseal_bytes(enc: &str, data_b64: &str) -> Result<Vec<u8>, UiError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
    };

    if enc != "dpapi" {
        return Err(UiError::new(
            "VAULT_UNSUPPORTED_ENC",
            "unsupported vault encoding",
        ));
    }
    let cipher = B64
        .decode(data_b64)
        .map_err(|_| UiError::new("VAULT_CORRUPT", "invalid base64 vault entry"))?;
    if cipher.len() > u32::MAX as usize {
        return Err(UiError::new("VAULT_CORRUPT", "vault entry too large"));
    }
    let data_in = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &data_in,
            std::ptr::null_mut(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pbData.is_null() {
        return Err(UiError::new(
            "VAULT_CRYPTO_ERROR",
            "DPAPI CryptUnprotectData failed",
        ));
    }
    let out_slice =
        unsafe { std::slice::from_raw_parts_mut(data_out.pbData, data_out.cbData as usize) };
    let plain = out_slice.to_vec();
    zeroize_bytes(out_slice);
    unsafe {
        LocalFree(data_out.pbData as *mut core::ffi::c_void);
    }
    Ok(plain)
}

#[cfg(not(windows))]
fn seal_bytes(plain: &[u8]) -> Result<(&'static str, String), UiError> {
    seal_bytes_with_provider(plain, default_master_key_provider().as_ref())
}

#[cfg(not(windows))]
fn unseal_bytes(enc: &str, data_b64: &str) -> Result<Vec<u8>, UiError> {
    unseal_bytes_with_provider(enc, data_b64, default_master_key_provider().as_ref())
}

fn seal_bytes_with_provider(
    plain: &[u8],
    provider: &dyn MasterKeyProvider,
) -> Result<(&'static str, String), UiError> {
    #[cfg(windows)]
    {
        let _ = provider;
        seal_bytes(plain)
    }
    #[cfg(target_os = "linux")]
    {
        use aes_gcm::aead::{Aead, KeyInit, Payload};
        use aes_gcm::{Aes256Gcm, Key, Nonce};
        if plain.len() > MAX_SECRET_BYTES {
            return Err(UiError::new("VAULT_TOO_LARGE", "secret exceeds size limit"));
        }
        let key_bytes = provider.load_or_create_key()?;
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
        let mut nonce = [0u8; 12];
        rand::fill(&mut nonce);
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: LINUX_AAD,
                },
            )
            .map_err(|_| UiError::new("VAULT_CRYPTO_ERROR", "AES-GCM encryption failed"))?;
        let mut blob = Vec::with_capacity(nonce.len() + ciphertext.len());
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ciphertext);
        Ok((LINUX_ENC, B64.encode(blob)))
    }
    #[cfg(all(not(windows), not(target_os = "linux")))]
    {
        let _ = provider;
        Ok((FILE0600_ENC, B64.encode(plain)))
    }
}

fn unseal_bytes_with_provider(
    enc: &str,
    data_b64: &str,
    provider: &dyn MasterKeyProvider,
) -> Result<Vec<u8>, UiError> {
    #[cfg(windows)]
    {
        let _ = provider;
        unseal_bytes(enc, data_b64)
    }
    #[cfg(target_os = "linux")]
    {
        use aes_gcm::aead::{Aead, KeyInit, Payload};
        use aes_gcm::{Aes256Gcm, Key, Nonce};
        let blob = B64
            .decode(data_b64)
            .map_err(|_| UiError::new("VAULT_CORRUPT", "invalid base64 vault entry"))?;
        if enc == FILE0600_ENC {
            return Ok(blob);
        }
        if enc != LINUX_ENC || blob.len() < 12 + 16 {
            return Err(UiError::new(
                "VAULT_UNSUPPORTED_ENC",
                "unsupported vault encoding",
            ));
        }
        let key_bytes = provider.load_or_create_key()?;
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
        cipher
            .decrypt(
                Nonce::from_slice(&blob[..12]),
                Payload {
                    msg: &blob[12..],
                    aad: LINUX_AAD,
                },
            )
            .map_err(|_| UiError::new("VAULT_CRYPTO_ERROR", "AES-GCM authentication failed"))
    }
    #[cfg(all(not(windows), not(target_os = "linux")))]
    {
        let _ = provider;
        if enc != FILE0600_ENC {
            return Err(UiError::new(
                "VAULT_UNSUPPORTED_ENC",
                "unsupported vault encoding",
            ));
        }
        B64.decode(data_b64)
            .map_err(|_| UiError::new("VAULT_CORRUPT", "invalid base64 vault entry"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VaultEntry {
    enc: String,
    data: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct VaultFile {
    version: u8,
    entries: BTreeMap<String, VaultEntry>,
}

pub struct SecretVault {
    path: PathBuf,
    lock: Mutex<()>,
    provider: Arc<dyn MasterKeyProvider>,
}

fn open_regular_nofollow(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT opens the link itself instead of following it,
        // closing the symlink/junction swap window between metadata check and open.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts.open(path)
}

fn read_regular_file_bounded(
    path: &Path,
    max_bytes: u64,
    corrupt_code: &'static str,
    io_code: &'static str,
) -> Result<Option<Vec<u8>>, UiError> {
    match fs::symlink_metadata(path) {
        Ok(meta)
            if meta.file_type().is_symlink() || !meta.is_file() || crate::tg::is_link(&meta) =>
        {
            return Err(UiError::new(corrupt_code, "vault file path is invalid"));
        }
        Ok(meta) if meta.len() > max_bytes => {
            return Err(UiError::new(corrupt_code, "vault file exceeds size limit"));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(UiError::new(io_code, err.to_string())),
    }
    let file = match open_regular_nofollow(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(UiError::new(io_code, err.to_string())),
    };
    let meta = file
        .metadata()
        .map_err(|err| UiError::new(io_code, err.to_string()))?;
    if !meta.is_file() || meta.file_type().is_symlink() || crate::tg::is_link(&meta) {
        return Err(UiError::new(corrupt_code, "vault file handle is invalid"));
    }
    let mut raw = Vec::with_capacity(meta.len().min(max_bytes) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|err| UiError::new(io_code, err.to_string()))?;
    if raw.len() as u64 > max_bytes {
        return Err(UiError::new(corrupt_code, "vault file exceeds size limit"));
    }
    Ok(Some(raw))
}

impl SecretVault {
    pub fn new(config_dir: PathBuf) -> Self {
        Self::with_provider(config_dir, default_master_key_provider())
    }

    fn with_provider(config_dir: PathBuf, provider: Arc<dyn MasterKeyProvider>) -> Self {
        Self {
            path: config_dir.join(VAULT_FILE),
            lock: Mutex::new(()),
            provider,
        }
    }

    fn read_locked(&self) -> Result<VaultFile, UiError> {
        let Some(raw) = read_regular_file_bounded(
            &self.path,
            MAX_VAULT_FILE_BYTES,
            "VAULT_CORRUPT",
            "VAULT_IO_ERROR",
        )?
        else {
            return Ok(VaultFile {
                version: 1,
                entries: BTreeMap::new(),
            });
        };
        if raw.is_empty() {
            return Err(UiError::new("VAULT_CORRUPT", "secrets vault file is empty"));
        }
        let file: VaultFile = serde_json::from_slice(&raw)
            .map_err(|_| UiError::new("VAULT_CORRUPT", "secrets vault file is corrupt"))?;
        if file.version != 1 {
            return Err(UiError::new(
                "VAULT_CORRUPT",
                "unsupported secrets vault version",
            ));
        }
        Ok(file)
    }

    fn write_locked(&self, file: &VaultFile) -> Result<(), UiError> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| UiError::new("VAULT_IO_ERROR", e.to_string()))?;
        }
        let raw = serde_json::to_vec(file).map_err(UiError::internal)?;
        if raw.len() as u64 > MAX_VAULT_FILE_BYTES {
            return Err(UiError::new(
                "VAULT_FULL",
                "secrets vault exceeds maximum file size limit",
            ));
        }
        crate::config::write_private_json(&self.path, &raw)
            .map_err(|e| UiError::new("VAULT_IO_ERROR", e.to_string()))
    }

    fn read_and_migrate_locked(&self) -> Result<VaultFile, UiError> {
        let file = self.read_locked()?;
        #[cfg(target_os = "linux")]
        {
            let mut file = file;
            let legacy_keys: Vec<String> = file
                .entries
                .iter()
                .filter(|(_, entry)| entry.enc == FILE0600_ENC)
                .map(|(key, _)| key.clone())
                .collect();
            if !legacy_keys.is_empty() {
                let mut migrated = file.clone();
                for key in legacy_keys {
                    let entry = migrated
                        .entries
                        .get(&key)
                        .expect("legacy key was collected from this file");
                    let mut plain = unseal_bytes_with_provider(
                        &entry.enc,
                        &entry.data,
                        self.provider.as_ref(),
                    )?;
                    let sealed = seal_bytes_with_provider(&plain, self.provider.as_ref());
                    zeroize_bytes(&mut plain);
                    let (enc, data) = sealed?;
                    migrated.entries.insert(
                        key,
                        VaultEntry {
                            enc: enc.to_owned(),
                            data,
                        },
                    );
                }
                self.write_locked(&migrated)?;
                file = migrated;
            }
            return Ok(file);
        }
        #[cfg(not(target_os = "linux"))]
        Ok(file)
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, UiError> {
        validate_key(key)?;
        let _guard = self.lock.lock();
        let file = self.read_and_migrate_locked()?;
        let Some(entry) = file.entries.get(key) else {
            return Ok(None);
        };
        let plain = unseal_bytes_with_provider(&entry.enc, &entry.data, self.provider.as_ref())?;
        match String::from_utf8(plain) {
            Ok(s) => Ok(Some(s)),
            Err(err) => {
                let mut bytes = err.into_bytes();
                zeroize_bytes(&mut bytes);
                Err(UiError::new("VAULT_CORRUPT", "secret is not valid UTF-8"))
            }
        }
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), UiError> {
        validate_key(key)?;
        if value.len() > MAX_SECRET_BYTES {
            return Err(UiError::new(
                "VAULT_TOO_LARGE",
                format!("secret exceeds {MAX_SECRET_BYTES} byte limit"),
            ));
        }
        let _guard = self.lock.lock();
        let mut file = self.read_and_migrate_locked()?;
        if !file.entries.contains_key(key) && file.entries.len() >= MAX_VAULT_ENTRIES {
            return Err(UiError::new(
                "VAULT_FULL",
                "secret vault entry limit reached",
            ));
        }
        let (enc, data) = seal_bytes_with_provider(value.as_bytes(), self.provider.as_ref())?;
        file.version = 1;
        file.entries.insert(
            key.to_owned(),
            VaultEntry {
                enc: enc.to_owned(),
                data,
            },
        );
        self.write_locked(&file)
    }

    pub fn delete(&self, key: &str) -> Result<bool, UiError> {
        validate_key(key)?;
        let _guard = self.lock.lock();
        let mut file = self.read_and_migrate_locked()?;
        let removed = file.entries.remove(key).is_some();
        if removed {
            self.write_locked(&file)?;
        }
        Ok(removed)
    }

    pub fn wipe_slot(&self, slot: &str) -> Result<usize, UiError> {
        crate::tg::validate_slot(slot)?;
        let prefix = format!("slot:{slot}:");
        let _guard = self.lock.lock();
        let mut file = self.read_and_migrate_locked()?;
        let before = file.entries.len();
        file.entries.retain(|k, _| !k.starts_with(&prefix));
        let removed = before - file.entries.len();
        if removed > 0 {
            self.write_locked(&file)?;
        }
        Ok(removed)
    }
}

// ---------------------------------------------------------------------------
// Rust-enforced App Passcode (PBKDF2-HMAC-SHA256 + persistent lockout + marker)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppPasscodeFile {
    version: u8,
    salt_hex: Option<String>,
    pin_hash_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pin_pepper: Option<SealedPepper>,
    panic_salt_hex: Option<String>,
    panic_hash_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    panic_pepper: Option<SealedPepper>,
    #[serde(default)]
    auto_lock_minutes: u16,
    #[serde(default)]
    failed_attempts: u32,
    #[serde(default)]
    cooldown_until_unix: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppPasscodeStatus {
    pub enabled: bool,
    pub has_panic_code: bool,
    pub auto_lock_minutes: u16,
    pub failed_attempts: u32,
    pub cooldown_remaining_sec: u64,
    pub corrupt: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppPasscodeVerifyResult {
    /// `"ok" | "panic" | "wrong" | "cooldown"`
    pub outcome: String,
    pub failed_attempts: u32,
    pub cooldown_remaining_sec: u64,
}

fn is_valid_hex_bounded(s: &str, min_bytes: usize, max_bytes: usize) -> bool {
    let min_len = min_bytes * 2;
    let max_len = max_bytes * 2;
    s.len() >= min_len
        && s.len() <= max_len
        && s.len() % 2 == 0
        && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn normalize_autolock(minutes: u16) -> u16 {
    if ALLOWED_AUTOLOCK.contains(&minutes) {
        minutes
    } else {
        0
    }
}

fn cooldown_for_failures(failures: u32) -> u64 {
    match failures {
        0..=4 => 0,
        5 => 10,
        6 => 30,
        7 => 60,
        8 => 120,
        _ => 300,
    }
}

fn validate_passcode_input(raw: &str, label: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if !(MIN_PASSCODE_LEN..=MAX_PASSCODE_LEN).contains(&len) {
        return Err(UiError::new(
            "PASSCODE_INVALID",
            format!(
                "{label} должен содержать от {MIN_PASSCODE_LEN} до {MAX_PASSCODE_LEN} символов"
            ),
        ));
    }
    Ok(trimmed.to_owned())
}

#[derive(Default)]
struct PasscodeRuntimeState {
    unlocked: bool,
    mem_failed_attempts: u32,
    mem_cooldown_until_unix: u64,
    mem_cooldown_deadline: Option<Instant>,
}

impl PasscodeRuntimeState {
    fn clear_failures(&mut self) {
        self.mem_failed_attempts = 0;
        self.mem_cooldown_until_unix = 0;
        self.mem_cooldown_deadline = None;
    }

    fn cooldown_remaining(&self, file_until_unix: u64, now_unix: u64) -> u64 {
        let wall_rem = file_until_unix
            .max(self.mem_cooldown_until_unix)
            .saturating_sub(now_unix);
        let mono_rem = self
            .mem_cooldown_deadline
            .map(|deadline| {
                let dur = deadline.saturating_duration_since(Instant::now());
                if dur.is_zero() {
                    0
                } else {
                    dur.as_secs() + u64::from(dur.subsec_nanos() > 0)
                }
            })
            .unwrap_or(0);
        wall_rem.max(mono_rem)
    }
}

pub struct AppPasscodeStore {
    path: PathBuf,
    marker: PathBuf,
    state: Mutex<PasscodeRuntimeState>,
    provider: Arc<dyn MasterKeyProvider>,
}

enum LoadedPasscode {
    Missing,
    Corrupt,
    Ok(Box<AppPasscodeFile>),
}

impl AppPasscodeStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self::with_provider(config_dir, default_master_key_provider())
    }

    fn with_provider(config_dir: PathBuf, provider: Arc<dyn MasterKeyProvider>) -> Self {
        Self {
            path: config_dir.join(PASSCODE_FILE),
            marker: config_dir.join(PASSCODE_MARKER),
            state: Mutex::new(PasscodeRuntimeState::default()),
            provider,
        }
    }

    /// Explicitly re-locks the backend passcode store so mutating IPC calls
    /// require a successful `verify()` before modifying or clearing the PIN.
    pub fn lock(&self) {
        let mut rt = self.state.lock();
        rt.unlocked = false;
    }

    pub fn is_locked(&self) -> bool {
        let rt = self.state.lock();
        match self.load_locked() {
            LoadedPasscode::Missing => false,
            LoadedPasscode::Corrupt => true,
            LoadedPasscode::Ok(_) => !rt.unlocked,
        }
    }

    fn marker_present(marker: &Path) -> Result<bool, UiError> {
        match fs::symlink_metadata(marker) {
            Ok(meta) if meta.is_file() && !crate::tg::is_link(&meta) => Ok(true),
            Ok(_) => Err(UiError::new("PASSCODE_CORRUPT", "invalid passcode marker")),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(err) => Err(UiError::new("PASSCODE_IO_ERROR", err.to_string())),
        }
    }

    fn load_locked(&self) -> LoadedPasscode {
        let marker_exists = match Self::marker_present(&self.marker) {
            Ok(v) => v,
            Err(_) => return LoadedPasscode::Corrupt,
        };
        let raw = match read_regular_file_bounded(
            &self.path,
            MAX_PASSCODE_FILE_BYTES,
            "PASSCODE_CORRUPT",
            "PASSCODE_IO_ERROR",
        ) {
            Ok(Some(r)) => r,
            Ok(None) => {
                // Fail closed if the anti-strip marker is present without app-passcode.json.
                return if marker_exists {
                    LoadedPasscode::Corrupt
                } else {
                    LoadedPasscode::Missing
                };
            }
            Err(_) => return LoadedPasscode::Corrupt,
        };
        let Ok(file) = serde_json::from_slice::<AppPasscodeFile>(&raw) else {
            return LoadedPasscode::Corrupt;
        };
        if file.version != 1 && file.version != 2 {
            return LoadedPasscode::Corrupt;
        }
        if file.version == 2 && file.pin_hash_hex.is_some() && file.pin_pepper.is_none() {
            return LoadedPasscode::Corrupt;
        }
        let panic_valid = match (&file.panic_salt_hex, &file.panic_hash_hex) {
            (None, None) => file.panic_pepper.is_none(),
            (Some(ps), Some(ph)) => {
                is_valid_hex_bounded(ps, 8, 32) && is_valid_hex_bounded(ph, 32, 32)
            }
            _ => false,
        };
        if !panic_valid {
            return LoadedPasscode::Corrupt;
        }
        match (&file.salt_hex, &file.pin_hash_hex) {
            (Some(s), Some(h))
                if is_valid_hex_bounded(s, 8, 32) && is_valid_hex_bounded(h, 32, 32) =>
            {
                if !marker_exists {
                    let _ = crate::config::write_private_json(&self.marker, b"1");
                }
                LoadedPasscode::Ok(Box::new(file))
            }
            (None, None) if !marker_exists => LoadedPasscode::Missing,
            _ => LoadedPasscode::Corrupt,
        }
    }

    fn save_locked(&self, file: &AppPasscodeFile) -> Result<(), UiError> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| UiError::new("PASSCODE_IO_ERROR", e.to_string()))?;
        }
        let raw = serde_json::to_vec(file).map_err(UiError::internal)?;
        crate::config::write_private_json(&self.path, &raw)
            .map_err(|e| UiError::new("PASSCODE_IO_ERROR", e.to_string()))
    }

    fn status_from(&self, loaded: &LoadedPasscode, rt: &PasscodeRuntimeState) -> AppPasscodeStatus {
        let now = now_unix_sec();
        match loaded {
            LoadedPasscode::Missing => AppPasscodeStatus {
                enabled: false,
                has_panic_code: false,
                auto_lock_minutes: 0,
                failed_attempts: 0,
                cooldown_remaining_sec: 0,
                corrupt: false,
            },
            LoadedPasscode::Corrupt => AppPasscodeStatus {
                enabled: true,
                has_panic_code: false,
                auto_lock_minutes: 0,
                failed_attempts: 0,
                cooldown_remaining_sec: 0,
                corrupt: true,
            },
            LoadedPasscode::Ok(f) => AppPasscodeStatus {
                enabled: true,
                has_panic_code: f
                    .panic_salt_hex
                    .as_deref()
                    .is_some_and(|s| is_valid_hex_bounded(s, 8, 32))
                    && f.panic_hash_hex
                        .as_deref()
                        .is_some_and(|h| is_valid_hex_bounded(h, 32, 32)),
                auto_lock_minutes: normalize_autolock(f.auto_lock_minutes),
                failed_attempts: f.failed_attempts.max(rt.mem_failed_attempts),
                cooldown_remaining_sec: rt.cooldown_remaining(f.cooldown_until_unix, now),
                corrupt: false,
            },
        }
    }

    pub fn status(&self) -> AppPasscodeStatus {
        let rt = self.state.lock();
        let loaded = self.load_locked();
        self.status_from(&loaded, &rt)
    }

    pub fn set(
        &self,
        pin: &str,
        auto_lock_minutes: u16,
        panic_pin: Option<&str>,
    ) -> Result<AppPasscodeStatus, UiError> {
        let clean_pin = validate_passcode_input(pin, "Код-пароль")?;
        let clean_panic = match panic_pin.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => {
                let valid = validate_passcode_input(p, "Panic-код")?;
                if valid == clean_pin {
                    return Err(UiError::new(
                        "PASSCODE_CONFLICT",
                        "Panic-код должен отличаться от основного кода",
                    ));
                }
                Some(valid)
            }
            None => None,
        };
        let salt_hex = random_salt_hex();
        let salt_bytes = hex::decode(&salt_hex).expect("valid hex salt");
        let (pin_hash, pin_pepper) = hash_pin_with_sealed_pepper_using_provider(
            clean_pin.as_bytes(),
            &salt_bytes,
            PBKDF2_ITERS,
            self.provider.as_ref(),
        )?;
        let pin_hash_hex = hex::encode(pin_hash);

        let (panic_salt_hex, panic_hash_hex, panic_pepper) = if let Some(ref p) = clean_panic {
            let ps_hex = random_salt_hex();
            let ps_bytes = hex::decode(&ps_hex).expect("valid hex salt");
            let (ph, pp) = hash_pin_with_sealed_pepper_using_provider(
                p.as_bytes(),
                &ps_bytes,
                PBKDF2_ITERS,
                self.provider.as_ref(),
            )?;
            (Some(ps_hex), Some(hex::encode(ph)), Some(pp))
        } else {
            (None, None, None)
        };

        let mut rt = self.state.lock();
        let mut existing = self.load_locked();
        if !matches!(existing, LoadedPasscode::Missing) && !rt.unlocked {
            return Err(UiError::new(
                "PASSCODE_LOCKED",
                "Сначала разблокируйте приложение код-паролем",
            ));
        }
        if let LoadedPasscode::Ok(ref mut prev) = existing {
            migrate_legacy_pepper_with_provider(&mut prev.pin_pepper, self.provider.as_ref())
                .and_then(|_| {
                    migrate_legacy_pepper_with_provider(
                        &mut prev.panic_pepper,
                        self.provider.as_ref(),
                    )
                })?;
        }
        let (final_ps, final_ph, final_pp) = if panic_pin.is_none() {
            if let LoadedPasscode::Ok(ref prev) = existing {
                if let (Some(ps_hex), Some(ph_hex)) = (&prev.panic_salt_hex, &prev.panic_hash_hex) {
                    if let (Ok(ps_bytes), Ok(ph_bytes)) = (hex::decode(ps_hex), hex::decode(ph_hex))
                    {
                        if try_verify_optional_peppered_hash_with_provider(
                            clean_pin.as_bytes(),
                            &ps_bytes,
                            &ph_bytes,
                            prev.panic_pepper.as_ref(),
                            PBKDF2_ITERS,
                            self.provider.as_ref(),
                        )? {
                            return Err(UiError::new(
                                "PASSCODE_CONFLICT",
                                "Основной код не может совпадать с сохранённым Panic-кодом",
                            ));
                        }
                    }
                }
                (
                    prev.panic_salt_hex.clone(),
                    prev.panic_hash_hex.clone(),
                    prev.panic_pepper.clone(),
                )
            } else {
                (None, None, None)
            }
        } else {
            (panic_salt_hex, panic_hash_hex, panic_pepper)
        };
        if let LoadedPasscode::Ok(ref prev) = existing {
            if rt.cooldown_remaining(prev.cooldown_until_unix, now_unix_sec()) > 0 {
                return Err(UiError::new(
                    "PASSCODE_COOLDOWN",
                    "Слишком много неверных попыток — дождитесь окончания блокировки",
                ));
            }
        }
        let file = AppPasscodeFile {
            version: 2,
            salt_hex: Some(salt_hex),
            pin_hash_hex: Some(pin_hash_hex),
            pin_pepper: Some(pin_pepper),
            panic_salt_hex: final_ps,
            panic_hash_hex: final_ph,
            panic_pepper: final_pp,
            auto_lock_minutes: normalize_autolock(auto_lock_minutes),
            failed_attempts: 0,
            cooldown_until_unix: 0,
        };
        self.save_locked(&file)?;
        crate::config::write_private_json(&self.marker, b"1")
            .map_err(|e| UiError::new("PASSCODE_IO_ERROR", e.to_string()))?;
        rt.unlocked = true;
        rt.clear_failures();
        Ok(self.status_from(&LoadedPasscode::Ok(Box::new(file)), &rt))
    }

    /// Migrates an already-hashed legacy `localStorage` record without knowing the plaintext PIN.
    pub fn migrate_legacy(
        &self,
        salt_hex: &str,
        pin_hash_hex: &str,
        panic_salt_hex: Option<&str>,
        panic_hash_hex: Option<&str>,
        auto_lock_minutes: u16,
    ) -> Result<AppPasscodeStatus, UiError> {
        self.migrate_legacy_with_marker(
            salt_hex,
            pin_hash_hex,
            panic_salt_hex,
            panic_hash_hex,
            auto_lock_minutes,
            |marker| {
                crate::config::write_private_json(marker, b"1")
                    .map_err(|e| UiError::new("PASSCODE_IO_ERROR", e.to_string()))
            },
        )
    }

    fn migrate_legacy_with_marker(
        &self,
        salt_hex: &str,
        pin_hash_hex: &str,
        panic_salt_hex: Option<&str>,
        panic_hash_hex: Option<&str>,
        auto_lock_minutes: u16,
        write_marker: impl FnOnce(&Path) -> Result<(), UiError>,
    ) -> Result<AppPasscodeStatus, UiError> {
        if !is_valid_hex_bounded(salt_hex, 8, 32) || !is_valid_hex_bounded(pin_hash_hex, 32, 32) {
            return Err(UiError::new(
                "PASSCODE_INVALID",
                "invalid legacy passcode hash",
            ));
        }
        let valid_panic = match (panic_salt_hex, panic_hash_hex) {
            (None, None) => (None, None),
            (Some(s), Some(h))
                if is_valid_hex_bounded(s, 8, 32) && is_valid_hex_bounded(h, 32, 32) =>
            {
                (Some(s.to_ascii_lowercase()), Some(h.to_ascii_lowercase()))
            }
            _ => {
                return Err(UiError::new(
                    "PASSCODE_INVALID",
                    "invalid legacy panic hash",
                ));
            }
        };
        let mut rt = self.state.lock();
        let existing = self.load_locked();
        if !matches!(existing, LoadedPasscode::Missing) {
            return Ok(self.status_from(&existing, &rt));
        }
        let file = AppPasscodeFile {
            version: 1,
            salt_hex: Some(salt_hex.to_ascii_lowercase()),
            pin_hash_hex: Some(pin_hash_hex.to_ascii_lowercase()),
            pin_pepper: None,
            panic_salt_hex: valid_panic.0,
            panic_hash_hex: valid_panic.1,
            panic_pepper: None,
            auto_lock_minutes: normalize_autolock(auto_lock_minutes),
            failed_attempts: 0,
            cooldown_until_unix: 0,
        };
        // Drop `unlocked` BEFORE mutating persistent storage so a marker-write failure
        // after `save_locked()` succeeds can never leave the migrated passcode unlocked.
        rt.unlocked = false;
        rt.clear_failures();
        self.save_locked(&file)?;
        write_marker(&self.marker)?;
        Ok(self.status_from(&LoadedPasscode::Ok(Box::new(file)), &rt))
    }

    pub fn set_autolock(&self, minutes: u16) -> Result<AppPasscodeStatus, UiError> {
        let rt = self.state.lock();
        let mut file = match self.load_locked() {
            LoadedPasscode::Ok(f) => {
                if !rt.unlocked {
                    return Err(UiError::new(
                        "PASSCODE_LOCKED",
                        "Сначала разблокируйте приложение код-паролем",
                    ));
                }
                f
            }
            LoadedPasscode::Missing => return Ok(self.status_from(&LoadedPasscode::Missing, &rt)),
            LoadedPasscode::Corrupt => {
                return Err(UiError::new(
                    "PASSCODE_CORRUPT",
                    "passcode store is corrupt",
                ));
            }
        };
        file.auto_lock_minutes = normalize_autolock(minutes);
        self.save_locked(&file)?;
        Ok(self.status_from(&LoadedPasscode::Ok(file), &rt))
    }

    pub fn clear_panic(&self) -> Result<AppPasscodeStatus, UiError> {
        let rt = self.state.lock();
        let mut file = match self.load_locked() {
            LoadedPasscode::Ok(f) => {
                if !rt.unlocked {
                    return Err(UiError::new(
                        "PASSCODE_LOCKED",
                        "Сначала разблокируйте приложение код-паролем",
                    ));
                }
                f
            }
            LoadedPasscode::Missing => return Ok(self.status_from(&LoadedPasscode::Missing, &rt)),
            LoadedPasscode::Corrupt => {
                return Err(UiError::new(
                    "PASSCODE_CORRUPT",
                    "passcode store is corrupt",
                ));
            }
        };
        file.panic_salt_hex = None;
        file.panic_hash_hex = None;
        file.panic_pepper = None;
        self.save_locked(&file)?;
        Ok(self.status_from(&LoadedPasscode::Ok(file), &rt))
    }

    pub fn clear(&self) -> Result<AppPasscodeStatus, UiError> {
        let mut rt = self.state.lock();
        let existing = self.load_locked();
        if matches!(existing, LoadedPasscode::Missing) {
            rt.clear_failures();
            return Ok(self.status_from(&LoadedPasscode::Missing, &rt));
        }
        if !rt.unlocked {
            return Err(UiError::new(
                "PASSCODE_LOCKED",
                "Сначала разблокируйте приложение код-паролем",
            ));
        }
        // Remove marker first so a crash leaves the passcode valid instead of bricked.
        let marker_existed = self.marker.exists();
        match fs::remove_file(&self.marker) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(UiError::new("PASSCODE_IO_ERROR", err.to_string())),
        }
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                if marker_existed {
                    let _ = crate::config::write_private_json(&self.marker, b"1");
                }
                return Err(UiError::new("PASSCODE_IO_ERROR", err.to_string()));
            }
        }
        rt.clear_failures();
        Ok(self.status_from(&LoadedPasscode::Missing, &rt))
    }

    pub fn verify(&self, input: &str) -> AppPasscodeVerifyResult {
        let candidate = input.trim();
        let mut rt = self.state.lock();
        let now = now_unix_sec();
        let mut file = match self.load_locked() {
            LoadedPasscode::Missing => {
                rt.unlocked = true;
                rt.clear_failures();
                return AppPasscodeVerifyResult {
                    outcome: "ok".to_owned(),
                    failed_attempts: 0,
                    cooldown_remaining_sec: 0,
                };
            }
            LoadedPasscode::Corrupt => {
                return AppPasscodeVerifyResult {
                    outcome: "wrong".to_owned(),
                    failed_attempts: 0,
                    cooldown_remaining_sec: 0,
                };
            }
            LoadedPasscode::Ok(f) => *f,
        };
        let active_cooldown = rt.cooldown_remaining(file.cooldown_until_unix, now);
        let cur_attempts = file.failed_attempts.max(rt.mem_failed_attempts);
        if active_cooldown > 0 {
            return AppPasscodeVerifyResult {
                outcome: "cooldown".to_owned(),
                failed_attempts: cur_attempts,
                cooldown_remaining_sec: active_cooldown,
            };
        }
        if candidate.is_empty() {
            return AppPasscodeVerifyResult {
                outcome: "wrong".to_owned(),
                failed_attempts: cur_attempts,
                cooldown_remaining_sec: 0,
            };
        }

        if migrate_legacy_pepper_with_provider(&mut file.pin_pepper, self.provider.as_ref())
            .and_then(|_| {
                migrate_legacy_pepper_with_provider(&mut file.panic_pepper, self.provider.as_ref())
            })
            .is_err()
        {
            return AppPasscodeVerifyResult {
                outcome: "io_error".to_owned(),
                failed_attempts: cur_attempts,
                cooldown_remaining_sec: 0,
            };
        }

        let (Some(salt_hex), Some(pin_hash_hex)) = (&file.salt_hex, &file.pin_hash_hex) else {
            return AppPasscodeVerifyResult {
                outcome: "wrong".to_owned(),
                failed_attempts: cur_attempts,
                cooldown_remaining_sec: 0,
            };
        };
        let (Ok(salt), Ok(expected_pin)) = (hex::decode(salt_hex), hex::decode(pin_hash_hex))
        else {
            return AppPasscodeVerifyResult {
                outcome: "wrong".to_owned(),
                failed_attempts: cur_attempts,
                cooldown_remaining_sec: 0,
            };
        };
        let pin_ok = match try_verify_optional_peppered_hash_with_provider(
            candidate.as_bytes(),
            &salt,
            &expected_pin,
            file.pin_pepper.as_ref(),
            PBKDF2_ITERS,
            self.provider.as_ref(),
        ) {
            Ok(v) => v,
            Err(_) => {
                return AppPasscodeVerifyResult {
                    outcome: "io_error".to_owned(),
                    failed_attempts: cur_attempts,
                    cooldown_remaining_sec: 0,
                };
            }
        };

        // Always derive panic hash when configured so PIN vs panic timing stays symmetric.
        let mut panic_ok = false;
        if let (Some(ps_hex), Some(ph_hex)) = (&file.panic_salt_hex, &file.panic_hash_hex) {
            if let (Ok(ps), Ok(expected_panic)) = (hex::decode(ps_hex), hex::decode(ph_hex)) {
                panic_ok = match try_verify_optional_peppered_hash_with_provider(
                    candidate.as_bytes(),
                    &ps,
                    &expected_panic,
                    file.panic_pepper.as_ref(),
                    PBKDF2_ITERS,
                    self.provider.as_ref(),
                ) {
                    Ok(v) => v,
                    Err(_) => {
                        return AppPasscodeVerifyResult {
                            outcome: "io_error".to_owned(),
                            failed_attempts: cur_attempts,
                            cooldown_remaining_sec: 0,
                        };
                    }
                };
            }
        }

        if pin_ok || panic_ok {
            // Panic PIN MUST take precedence if legacy verifiers ever collide,
            // and explicitly revoke any prior unlocked state so protected
            // passcode mutations (`set`, `clear`, `clear_panic`) stay locked.
            let effective_ok = pin_ok && !panic_ok;
            if panic_ok {
                rt.unlocked = false;
            }
            file.failed_attempts = 0;
            file.cooldown_until_unix = 0;
            // Transparently upgrade legacy unpeppered v1 verifiers to OS-sealed v2 on match.
            if effective_ok && file.pin_pepper.is_none() {
                let new_salt_hex = random_salt_hex();
                if let Ok(new_salt) = hex::decode(&new_salt_hex) {
                    let Ok((new_hash, new_pepper)) = hash_pin_with_sealed_pepper_using_provider(
                        candidate.as_bytes(),
                        &new_salt,
                        PBKDF2_ITERS,
                        self.provider.as_ref(),
                    ) else {
                        return AppPasscodeVerifyResult {
                            outcome: "io_error".to_owned(),
                            failed_attempts: cur_attempts,
                            cooldown_remaining_sec: 0,
                        };
                    };
                    file.version = 2;
                    file.salt_hex = Some(new_salt_hex);
                    file.pin_hash_hex = Some(hex::encode(new_hash));
                    file.pin_pepper = Some(new_pepper);
                }
            } else if panic_ok && file.panic_pepper.is_none() {
                let new_ps_hex = random_salt_hex();
                if let Ok(new_ps) = hex::decode(&new_ps_hex) {
                    let Ok((new_ph, new_pp)) = hash_pin_with_sealed_pepper_using_provider(
                        candidate.as_bytes(),
                        &new_ps,
                        PBKDF2_ITERS,
                        self.provider.as_ref(),
                    ) else {
                        return AppPasscodeVerifyResult {
                            outcome: "io_error".to_owned(),
                            failed_attempts: cur_attempts,
                            cooldown_remaining_sec: 0,
                        };
                    };
                    file.panic_salt_hex = Some(new_ps_hex);
                    file.panic_hash_hex = Some(hex::encode(new_ph));
                    file.panic_pepper = Some(new_pp);
                }
            }
            let save_res = self.save_locked(&file);
            if panic_ok {
                rt.clear_failures();
                return AppPasscodeVerifyResult {
                    outcome: "panic".to_owned(),
                    failed_attempts: 0,
                    cooldown_remaining_sec: 0,
                };
            }
            if save_res.is_err() {
                // Apply identical runtime failure accounting and response metadata
                // as a wrong-PIN persistence failure so read-only storage cannot
                // act as a PIN oracle.
                let next_attempts = cur_attempts.saturating_add(1);
                rt.mem_failed_attempts = next_attempts;
                let wait = cooldown_for_failures(next_attempts);
                let until = if wait > 0 {
                    now.saturating_add(wait)
                } else {
                    0
                };
                rt.mem_cooldown_until_unix = until;
                rt.mem_cooldown_deadline = if wait > 0 {
                    Some(Instant::now() + std::time::Duration::from_secs(wait))
                } else {
                    None
                };
                return AppPasscodeVerifyResult {
                    outcome: "io_error".to_owned(),
                    failed_attempts: next_attempts,
                    cooldown_remaining_sec: wait,
                };
            }
            rt.unlocked = true;
            rt.clear_failures();
            return AppPasscodeVerifyResult {
                outcome: "ok".to_owned(),
                failed_attempts: 0,
                cooldown_remaining_sec: 0,
            };
        }

        let next_attempts = cur_attempts.saturating_add(1);
        file.failed_attempts = next_attempts;
        rt.mem_failed_attempts = next_attempts;
        let wait = cooldown_for_failures(next_attempts);
        let until = if wait > 0 {
            now_unix_sec().saturating_add(wait)
        } else {
            0
        };
        file.cooldown_until_unix = until;
        rt.mem_cooldown_until_unix = until;
        rt.mem_cooldown_deadline = if wait > 0 {
            Some(Instant::now() + std::time::Duration::from_secs(wait))
        } else {
            None
        };
        if self.save_locked(&file).is_err() {
            return AppPasscodeVerifyResult {
                outcome: "io_error".to_owned(),
                failed_attempts: next_attempts,
                cooldown_remaining_sec: wait,
            };
        }
        AppPasscodeVerifyResult {
            outcome: if wait > 0 { "cooldown" } else { "wrong" }.to_owned(),
            failed_attempts: next_attempts,
            cooldown_remaining_sec: wait,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_vault_{tag}_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn vault_roundtrip_and_slot_wipe() {
        let dir = tmp_dir("roundtrip");
        let vault = SecretVault::new(dir.clone());
        assert_eq!(vault.get("groq_api_key").unwrap(), None);
        vault.set("groq_api_key", "gsk_test_12345").unwrap();
        vault.set("slot:42:p2p", r#"{"d":"secret"}"#).unwrap();
        vault.set("slot:99:p2p", r#"{"d":"other"}"#).unwrap();

        // Raw file must not store plaintext on Windows (DPAPI-sealed).
        #[cfg(windows)]
        {
            let disk = fs::read_to_string(dir.join(VAULT_FILE)).unwrap();
            assert!(!disk.contains("gsk_test_12345"));
            assert!(!disk.contains("secret"));
            assert!(disk.contains("\"dpapi\""));
        }

        assert_eq!(
            vault.get("groq_api_key").unwrap().as_deref(),
            Some("gsk_test_12345")
        );
        assert_eq!(vault.wipe_slot("42").unwrap(), 1);
        assert_eq!(vault.get("slot:42:p2p").unwrap(), None);
        assert_eq!(
            vault.get("slot:99:p2p").unwrap().as_deref(),
            Some(r#"{"d":"other"}"#)
        );
        assert!(vault.set("../escape", "bad").is_err());
        for malformed in ["slot::p2p", "slot:../escape:p2p", "slot:42:", "slot:42"] {
            assert_eq!(
                vault.set(malformed, "bad").unwrap_err().code,
                "VAULT_INVALID_KEY",
                "malformed scoped key {malformed:?} must not be treated as global"
            );
        }
        assert_eq!(slot_from_key("slot:42:p2p").as_deref(), Some("42"));
        assert_eq!(slot_from_key("slot::p2p"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_passcode_persists_cooldown_and_anti_strip_marker() {
        let dir = tmp_dir("passcode");
        let store = AppPasscodeStore::new(dir.clone());
        assert!(!store.status().enabled);

        let st = store.set("1234", 5, Some("9999")).unwrap();
        assert!(st.enabled && st.has_panic_code && st.auto_lock_minutes == 5);
        assert_eq!(store.verify("9999").outcome, "panic");
        assert_eq!(store.verify("1234").outcome, "ok");

        // 5 wrong attempts trigger a persisted cooldown surviving store reload.
        for _ in 0..4 {
            assert_eq!(store.verify("0000").outcome, "wrong");
        }
        let fifth = store.verify("0000");
        assert_eq!(fifth.outcome, "cooldown");
        assert!(fifth.cooldown_remaining_sec > 0);
        let reloaded = AppPasscodeStore::new(dir.clone());
        assert!(reloaded.status().cooldown_remaining_sec > 0);
        assert_eq!(reloaded.verify("1234").outcome, "cooldown");

        // Locked reloaded store must refuse clear/set/set_autolock/clear_panic.
        assert_eq!(reloaded.clear().unwrap_err().code, "PASSCODE_LOCKED");
        assert_eq!(
            reloaded.set("5678", 0, None).unwrap_err().code,
            "PASSCODE_LOCKED"
        );
        assert_eq!(
            reloaded.set_autolock(15).unwrap_err().code,
            "PASSCODE_LOCKED"
        );
        assert_eq!(reloaded.clear_panic().unwrap_err().code, "PASSCODE_LOCKED");

        // Deleting app-passcode.json while marker stays must fail closed!
        fs::remove_file(dir.join(PASSCODE_FILE)).unwrap();
        assert!(reloaded.status().corrupt);
        assert_eq!(reloaded.verify("1234").outcome, "wrong");
        assert_eq!(reloaded.clear().unwrap_err().code, "PASSCODE_LOCKED");
        assert_eq!(
            reloaded.set("5678", 0, None).unwrap_err().code,
            "PASSCODE_LOCKED"
        );

        // Already-unlocked session can explicitly clear both cleanly.
        store.clear().unwrap();
        assert!(!reloaded.status().enabled && !reloaded.status().corrupt);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_rejects_empty_file_and_oversized_write() {
        let dir = tmp_dir("corrupt_and_full");
        let vault = SecretVault::new(dir.clone());
        fs::write(dir.join(VAULT_FILE), b"").unwrap();
        assert_eq!(vault.get("groq_api_key").unwrap_err().code, "VAULT_CORRUPT");
        fs::remove_file(dir.join(VAULT_FILE)).unwrap();

        // Synthesize a VaultFile whose serialized JSON exceeds MAX_VAULT_FILE_BYTES.
        let mut entries = BTreeMap::new();
        let big = "A".repeat(200 * 1024);
        for i in 0..90 {
            entries.insert(
                format!("k{i}"),
                VaultEntry {
                    enc: "file0600".to_owned(),
                    data: big.clone(),
                },
            );
        }
        let err = vault
            .write_locked(&VaultFile {
                version: 1,
                entries,
            })
            .unwrap_err();
        assert_eq!(err.code, "VAULT_FULL");
        assert!(!dir.join(VAULT_FILE).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_legacy_enforces_exact_hex_bounds_and_panic_collision() {
        let dir = tmp_dir("migrate_bounds");
        let store = AppPasscodeStore::new(dir.clone());
        let salt_ok = "aa".repeat(16);
        let hash_ok = "bb".repeat(32);
        let salt_too_long = "aa".repeat(33);
        let hash_too_long = "bb".repeat(33);

        assert_eq!(
            store
                .migrate_legacy(&salt_too_long, &hash_ok, None, None, 5)
                .unwrap_err()
                .code,
            "PASSCODE_INVALID"
        );
        assert_eq!(
            store
                .migrate_legacy(&salt_ok, &hash_too_long, None, None, 5)
                .unwrap_err()
                .code,
            "PASSCODE_INVALID"
        );
        assert_eq!(
            store
                .migrate_legacy(&salt_ok, &hash_ok, Some(&salt_ok), None, 5)
                .unwrap_err()
                .code,
            "PASSCODE_INVALID"
        );

        // Even if `verify()` previously succeeded while the store was Missing,
        // migrating a protected legacy record MUST drop `unlocked` back to false.
        assert_eq!(store.verify("anything").outcome, "ok");
        let st = store
            .migrate_legacy(&salt_ok, &hash_ok, None, None, 5)
            .unwrap();
        assert!(st.enabled && !st.corrupt);
        assert!(!store.status().corrupt);
        // Migrated store starts locked until verified.
        assert_eq!(store.clear().unwrap_err().code, "PASSCODE_LOCKED");

        // Fresh store: panic PIN collision when preserving existing panic PIN.
        let dir2 = tmp_dir("panic_collision");
        let s2 = AppPasscodeStore::new(dir2.clone());
        s2.set("1234", 5, Some("9999")).unwrap();
        assert_eq!(
            s2.set("9999", 5, None).unwrap_err().code,
            "PASSCODE_CONFLICT"
        );
        // Locking via `lock()` requires verify("1234"), while verify("9999") (panic) keeps it locked.
        s2.lock();
        assert_eq!(s2.verify("9999").outcome, "panic");
        assert_eq!(s2.clear().unwrap_err().code, "PASSCODE_LOCKED");
        assert_eq!(s2.verify("1234").outcome, "ok");
        s2.clear().unwrap();

        // Fault injection: if `save_locked()` succeeds after `verify()` on Missing,
        // but writing the anti-strip marker fails, the store MUST still be locked.
        let dir_fault = tmp_dir("migrate_marker_fail");
        let s_fault = AppPasscodeStore::new(dir_fault.clone());
        assert_eq!(s_fault.verify("anything").outcome, "ok");
        let err = s_fault
            .migrate_legacy_with_marker(&salt_ok, &hash_ok, None, None, 5, |_| {
                Err(UiError::new(
                    "PASSCODE_IO_ERROR",
                    "simulated marker disk full",
                ))
            })
            .unwrap_err();
        assert_eq!(err.code, "PASSCODE_IO_ERROR");
        assert!(dir_fault.join(PASSCODE_FILE).is_file());
        assert_eq!(s_fault.clear().unwrap_err().code, "PASSCODE_LOCKED");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
        let _ = fs::remove_dir_all(&dir_fault);
    }

    #[test]
    fn panic_pin_revokes_unlocked_state_and_v1_migrates_to_peppered_v2() {
        let dir = tmp_dir("panic_revokes_and_v2");
        let store = AppPasscodeStore::new(dir.clone());
        store.set("1234", 5, Some("9999")).unwrap();
        // Verify main PIN -> unlocked; then verify Panic PIN -> MUST re-lock store.
        assert_eq!(store.verify("1234").outcome, "ok");
        assert_eq!(store.verify("9999").outcome, "panic");
        assert_eq!(store.clear().unwrap_err().code, "PASSCODE_LOCKED");
        assert_eq!(
            store.set("5678", 5, None).unwrap_err().code,
            "PASSCODE_LOCKED"
        );
        assert_eq!(store.clear_panic().unwrap_err().code, "PASSCODE_LOCKED");
        // Verify stored file is v2 with OS-sealed pepper (not plain PBKDF2).
        let raw = fs::read_to_string(dir.join(PASSCODE_FILE)).unwrap();
        let parsed: AppPasscodeFile = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.version, 2);
        assert!(parsed.pin_pepper.is_some());
        assert!(parsed.panic_pepper.is_some());

        // Legacy v1 migration -> transparently upgrades to v2 on first valid verify.
        let dir_v1 = tmp_dir("v1_upgrade");
        let store_v1 = AppPasscodeStore::new(dir_v1.clone());
        let salt = "11223344556677881122334455667788";
        let hash = hex::encode(pbkdf2_sha256(
            b"2468",
            &hex::decode(salt).unwrap(),
            PBKDF2_ITERS,
        ));
        store_v1.migrate_legacy(salt, &hash, None, None, 5).unwrap();
        assert_eq!(store_v1.verify("2468").outcome, "ok");
        let upgraded: AppPasscodeFile =
            serde_json::from_slice(&fs::read(dir_v1.join(PASSCODE_FILE)).unwrap()).unwrap();
        assert_eq!(upgraded.version, 2);
        assert!(upgraded.pin_pepper.is_some());
        assert_eq!(store_v1.verify("2468").outcome, "ok");
        assert_eq!(store_v1.verify("0000").outcome, "wrong");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir_v1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_vault_encrypts_authenticates_and_migrates_legacy_atomically() {
        let dir = tmp_dir("linux_encrypted");
        let provider: Arc<dyn MasterKeyProvider> = Arc::new(TestMasterKeyProvider::available());
        let vault = SecretVault::with_provider(dir.clone(), provider.clone());
        vault.set("groq_api_key", "private-token-123").unwrap();
        assert_eq!(
            vault.get("groq_api_key").unwrap().as_deref(),
            Some("private-token-123")
        );
        let raw = fs::read_to_string(dir.join(VAULT_FILE)).unwrap();
        assert!(!raw.contains("private-token-123"));
        let mut file: VaultFile = serde_json::from_str(&raw).unwrap();
        assert_eq!(file.entries["groq_api_key"].enc, LINUX_ENC);
        let mut blob = B64.decode(&file.entries["groq_api_key"].data).unwrap();
        *blob.last_mut().unwrap() ^= 0x80;
        file.entries.get_mut("groq_api_key").unwrap().data = B64.encode(blob);
        fs::write(dir.join(VAULT_FILE), serde_json::to_vec(&file).unwrap()).unwrap();
        assert_eq!(
            vault.get("groq_api_key").unwrap_err().code,
            "VAULT_CRYPTO_ERROR"
        );

        let dir_legacy = tmp_dir("linux_legacy_migration");
        let legacy = VaultFile {
            version: 1,
            entries: BTreeMap::from([(
                "old_secret".to_owned(),
                VaultEntry {
                    enc: FILE0600_ENC.to_owned(),
                    data: B64.encode("legacy-private-value"),
                },
            )]),
        };
        let original = serde_json::to_vec(&legacy).unwrap();
        fs::write(dir_legacy.join(VAULT_FILE), &original).unwrap();
        let unavailable: Arc<dyn MasterKeyProvider> =
            Arc::new(TestMasterKeyProvider::unavailable());
        let blocked = SecretVault::with_provider(dir_legacy.clone(), unavailable);
        assert_eq!(
            blocked.get("old_secret").unwrap_err().code,
            "VAULT_KEYSTORE_UNAVAILABLE"
        );
        assert_eq!(fs::read(dir_legacy.join(VAULT_FILE)).unwrap(), original);

        let migrated = SecretVault::with_provider(dir_legacy.clone(), provider);
        assert_eq!(
            migrated.get("old_secret").unwrap().as_deref(),
            Some("legacy-private-value")
        );
        let migrated_file: VaultFile =
            serde_json::from_slice(&fs::read(dir_legacy.join(VAULT_FILE)).unwrap()).unwrap();
        assert_eq!(migrated_file.entries["old_secret"].enc, LINUX_ENC);
        assert!(
            !fs::read_to_string(dir_legacy.join(VAULT_FILE))
                .unwrap()
                .contains("legacy-private-value")
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir_legacy);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_passcode_keyring_failure_is_not_counted_and_peppers_migrate() {
        let dir = tmp_dir("linux_passcode_pepper");
        let provider: Arc<dyn MasterKeyProvider> = Arc::new(TestMasterKeyProvider::available());
        let store = AppPasscodeStore::with_provider(dir.clone(), provider.clone());
        store.set("2468", 0, None).unwrap();

        let path = dir.join(PASSCODE_FILE);
        let mut file: AppPasscodeFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let mut pepper = file.pin_pepper.take().unwrap();
        let mut raw_pepper =
            unseal_bytes_with_provider(&pepper.enc, &pepper.data, provider.as_ref()).unwrap();
        pepper.enc = FILE0600_ENC.to_owned();
        pepper.data = B64.encode(&raw_pepper);
        zeroize_bytes(&mut raw_pepper);
        file.pin_pepper = Some(pepper);
        let legacy_bytes = serde_json::to_vec(&file).unwrap();
        fs::write(&path, &legacy_bytes).unwrap();

        let unavailable: Arc<dyn MasterKeyProvider> =
            Arc::new(TestMasterKeyProvider::unavailable());
        let blocked = AppPasscodeStore::with_provider(dir.clone(), unavailable);
        let unavailable_result = blocked.verify("0000");
        assert_eq!(unavailable_result.outcome, "io_error");
        assert_eq!(unavailable_result.failed_attempts, 0);
        assert_eq!(fs::read(&path).unwrap(), legacy_bytes);

        let migrating = AppPasscodeStore::with_provider(dir.clone(), provider);
        let wrong = migrating.verify("0000");
        assert_eq!(wrong.outcome, "wrong");
        assert_eq!(wrong.failed_attempts, 1);
        let upgraded: AppPasscodeFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(upgraded.pin_pepper.unwrap().enc, LINUX_ENC);
        assert_eq!(migrating.verify("2468").outcome, "ok");
        let _ = fs::remove_dir_all(&dir);
    }
}
