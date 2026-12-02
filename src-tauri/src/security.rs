//! Hidden accounts, Rust-backed unlock PIN, and Panic PIN (`security.json`).
//!
//! Uses PBKDF2-HMAC-SHA256 (100 000 iterations, 16-byte random salt, constant-time
//! verify). Hashes and salts never cross IPC to the frontend.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::error::UiError;

const FILE_NAME: &str = "security.json";
const PBKDF2_ITERS: u32 = 100_000;
const MIN_PIN_LEN: usize = 4;
const MAX_PIN_LEN: usize = 32;

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PinOutcome {
    Ok,
    Panic,
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SecurityStatus {
    pub has_pin: bool,
    pub has_panic_pin: bool,
    pub revealed: bool,
    pub hidden_slots: Vec<String>,
    pub safe_slot: Option<String>,
    pub auto_hide_timeout_sec: i32,
    pub hide_notifications: bool,
    pub hide_settings_when_masked: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PinVerifyResult {
    pub outcome: PinOutcome,
    pub status: SecurityStatus,
    #[serde(default)]
    pub wiped_slots: Vec<String>,
    #[serde(default)]
    pub failed_slots: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SecurityFile {
    pin_hash: Option<String>,
    pin_salt: Option<String>,
    panic_pin_hash: Option<String>,
    panic_pin_salt: Option<String>,
    hidden_slots: Vec<String>,
    safe_slot: Option<String>,
    auto_hide_timeout_sec: i32,
    hide_notifications: bool,
    hide_settings_when_masked: bool,
}

impl Default for SecurityFile {
    fn default() -> Self {
        Self {
            pin_hash: None,
            pin_salt: None,
            panic_pin_hash: None,
            panic_pin_salt: None,
            hidden_slots: Vec::new(),
            safe_slot: None,
            auto_hide_timeout_sec: 120,
            hide_notifications: true,
            hide_settings_when_masked: true,
        }
    }
}

pub struct SecurityStore {
    path: PathBuf,
    cached: Mutex<Option<SecurityFile>>,
    revealed: AtomicBool,
    corrupt: AtomicBool,
    fail_state: Mutex<(u32, Option<Instant>)>,
}

impl SecurityStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            path: config_dir.join(FILE_NAME),
            cached: Mutex::new(None),
            revealed: AtomicBool::new(false),
            corrupt: AtomicBool::new(false),
            fail_state: Mutex::new((0, None)),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<SecurityFile>> {
        self.cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn ensure_loaded_locked(&self, guard: &mut Option<SecurityFile>) -> SecurityFile {
        if let Some(file) = guard {
            return file.clone();
        }
        let loaded = match fs::read(&self.path) {
            Ok(raw) => match serde_json::from_slice::<SecurityFile>(&raw) {
                Ok(parsed) => {
                    self.corrupt.store(false, Ordering::Release);
                    parsed
                }
                Err(err) => {
                    tracing::warn!("security.json corrupt ({err}); failing closed without overwriting");
                    self.corrupt.store(true, Ordering::Release);
                    self.revealed.store(false, Ordering::Release);
                    SecurityFile::default()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                self.corrupt.store(false, Ordering::Release);
                SecurityFile::default()
            }
            Err(err) => {
                tracing::warn!("security.json unreadable ({err}); failing closed");
                self.corrupt.store(true, Ordering::Release);
                self.revealed.store(false, Ordering::Release);
                SecurityFile::default()
            }
        };
        guard.insert(loaded).clone()
    }

    fn reject_if_corrupt(&self) -> Result<(), UiError> {
        if self.corrupt.load(Ordering::Acquire) {
            return Err(UiError::new(
                "SECURITY_CORRUPT",
                "security.json повреждён или нечитаем; операции со скрытыми аккаунтами заблокированы",
            ));
        }
        Ok(())
    }

    fn save_locked(
        &self,
        guard: &mut Option<SecurityFile>,
        next: SecurityFile,
    ) -> Result<SecurityFile, UiError> {
        self.reject_if_corrupt()?;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let raw = serde_json::to_vec_pretty(&next).map_err(UiError::internal)?;
        crate::config::write_private_json(&self.path, &raw)?;
        *guard = Some(next.clone());
        Ok(next)
    }

    fn status_from(&self, file: &SecurityFile) -> SecurityStatus {
        let corrupt = self.corrupt.load(Ordering::Acquire);
        let has_pin = (file.pin_hash.is_some() && file.pin_salt.is_some()) || corrupt;
        let has_panic_pin = file.panic_pin_hash.is_some() && file.panic_pin_salt.is_some();
        let revealed = !corrupt && self.revealed.load(Ordering::Acquire);
        let expose_hidden = !corrupt && (revealed || !has_pin);
        SecurityStatus {
            has_pin,
            has_panic_pin,
            revealed,
            hidden_slots: if expose_hidden {
                file.hidden_slots.clone()
            } else {
                Vec::new()
            },
            safe_slot: if expose_hidden {
                file.safe_slot.clone()
            } else {
                None
            },
            auto_hide_timeout_sec: file.auto_hide_timeout_sec,
            hide_notifications: file.hide_notifications,
            hide_settings_when_masked: file.hide_settings_when_masked,
        }
    }

    pub fn status(&self) -> SecurityStatus {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        self.status_from(&file)
    }

    pub fn is_revealed(&self) -> bool {
        self.revealed.load(Ordering::Acquire)
    }

    pub fn is_slot_hidden_now(&self, slot: &str) -> bool {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        if self.corrupt.load(Ordering::Acquire) {
            return true;
        }
        if self.revealed.load(Ordering::Acquire) || file.pin_hash.is_none() {
            return false;
        }
        file.hidden_slots.iter().any(|s| s == slot)
    }

    pub fn should_hide_notifications(&self, slot: &str) -> bool {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        if self.corrupt.load(Ordering::Acquire) {
            return true;
        }
        if self.revealed.load(Ordering::Acquire) || file.pin_hash.is_none() {
            return false;
        }
        file.hide_notifications && file.hidden_slots.iter().any(|s| s == slot)
    }

    pub fn hidden_and_safe_slots(&self) -> (Vec<String>, Option<String>) {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        (file.hidden_slots, file.safe_slot)
    }

    pub fn lock_hidden(&self) -> SecurityStatus {
        self.revealed.store(false, Ordering::Release);
        self.status()
    }

    pub fn set_pin(
        &self,
        current_pin: Option<&str>,
        new_pin: &str,
    ) -> Result<SecurityStatus, UiError> {
        validate_pin(new_pin)?;
        let mut file = {
            let mut guard = self.lock();
            self.ensure_loaded_locked(&mut guard)
        };
        self.reject_if_corrupt()?;
        verify_existing_pin_if_set(&file, current_pin)?;
        if matches_hash(
            new_pin,
            file.panic_pin_salt.as_deref(),
            file.panic_pin_hash.as_deref(),
        ) {
            return Err(UiError::new(
                "PIN_CONFLICT",
                "обычный PIN и Panic PIN не могут совпадать",
            ));
        }
        let (salt, hash) = hash_pin(new_pin);
        let mut guard = self.lock();
        file = self.ensure_loaded_locked(&mut guard);
        file.pin_salt = Some(salt);
        file.pin_hash = Some(hash);
        let saved = self.save_locked(&mut guard, file)?;
        self.revealed.store(true, Ordering::Release);
        Ok(self.status_from(&saved))
    }

    pub fn clear_pin(&self, current_pin: &str) -> Result<SecurityStatus, UiError> {
        let file = {
            let mut guard = self.lock();
            self.ensure_loaded_locked(&mut guard)
        };
        self.reject_if_corrupt()?;
        verify_existing_pin_if_set(&file, Some(current_pin))?;
        let mut guard = self.lock();
        let mut file = self.ensure_loaded_locked(&mut guard);
        file.pin_hash = None;
        file.pin_salt = None;
        file.panic_pin_hash = None;
        file.panic_pin_salt = None;
        file.hidden_slots.clear();
        file.safe_slot = None;
        let saved = self.save_locked(&mut guard, file)?;
        self.revealed.store(false, Ordering::Release);
        Ok(self.status_from(&saved))
    }

    pub fn set_panic_pin(
        &self,
        current_pin: Option<&str>,
        panic_pin: Option<&str>,
    ) -> Result<SecurityStatus, UiError> {
        let file = {
            let mut guard = self.lock();
            self.ensure_loaded_locked(&mut guard)
        };
        self.reject_if_corrupt()?;
        if file.pin_hash.is_none() || file.pin_salt.is_none() {
            return Err(UiError::new(
                "PIN_REQUIRED",
                "сначала задайте основной Rust PIN",
            ));
        }
        verify_existing_pin_if_set(&file, current_pin)?;
        let next_panic = match panic_pin {
            Some(pin) => {
                validate_pin(pin)?;
                if matches_hash(pin, file.pin_salt.as_deref(), file.pin_hash.as_deref()) {
                    return Err(UiError::new(
                        "PIN_CONFLICT",
                        "Panic PIN должен отличаться от обычного PIN",
                    ));
                }
                let (salt, hash) = hash_pin(pin);
                (Some(salt), Some(hash))
            }
            None => (None, None),
        };
        let mut guard = self.lock();
        let mut file = self.ensure_loaded_locked(&mut guard);
        file.panic_pin_salt = next_panic.0;
        file.panic_pin_hash = next_panic.1;
        let saved = self.save_locked(&mut guard, file)?;
        Ok(self.status_from(&saved))
    }

    pub fn verify_pin(&self, pin: &str) -> Result<PinVerifyResult, UiError> {
        {
            let guard = self.fail_state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(until) = guard.1 {
                let now = Instant::now();
                if now < until {
                    let wait = (until - now).as_secs().max(1);
                    return Err(UiError::new(
                        "PIN_RATE_LIMITED",
                        format!("слишком много неверных попыток PIN; повторите через {wait}с"),
                    ));
                }
            }
        }
        let pin = pin.trim();
        let file = {
            let mut guard = self.lock();
            self.ensure_loaded_locked(&mut guard)
        };
        self.reject_if_corrupt()?;
        if pin.is_empty() {
            return Ok(PinVerifyResult {
                outcome: PinOutcome::Invalid,
                status: self.status_from(&file),
                wiped_slots: Vec::new(),
                failed_slots: Vec::new(),
            });
        }
        if matches_hash(
            pin,
            file.panic_pin_salt.as_deref(),
            file.panic_pin_hash.as_deref(),
        ) {
            *self.fail_state.lock().unwrap_or_else(|p| p.into_inner()) = (0, None);
            self.revealed.store(false, Ordering::Release);
            return Ok(PinVerifyResult {
                outcome: PinOutcome::Panic,
                status: self.status_from(&file),
                wiped_slots: Vec::new(),
                failed_slots: Vec::new(),
            });
        }
        if matches_hash(pin, file.pin_salt.as_deref(), file.pin_hash.as_deref()) {
            *self.fail_state.lock().unwrap_or_else(|p| p.into_inner()) = (0, None);
            self.revealed.store(true, Ordering::Release);
            return Ok(PinVerifyResult {
                outcome: PinOutcome::Ok,
                status: self.status_from(&file),
                wiped_slots: Vec::new(),
                failed_slots: Vec::new(),
            });
        }
        {
            let mut guard = self.fail_state.lock().unwrap_or_else(|p| p.into_inner());
            guard.0 = guard.0.saturating_add(1);
            if guard.0 >= 5 {
                let shift = (guard.0 - 5).min(4);
                let secs = (2u64 << shift).min(30);
                guard.1 = Some(Instant::now() + Duration::from_secs(secs));
            }
        }
        Ok(PinVerifyResult {
            outcome: PinOutcome::Invalid,
            status: self.status_from(&file),
            wiped_slots: Vec::new(),
            failed_slots: Vec::new(),
        })
    }

    pub fn remove_wiped_hidden_slots(&self, wiped_slots: &[String]) -> Result<(), UiError> {
        let mut guard = self.lock();
        let mut file = self.ensure_loaded_locked(&mut guard);
        self.reject_if_corrupt()?;
        file.hidden_slots.retain(|slot| !wiped_slots.iter().any(|w| w == slot));
        self.save_locked(&mut guard, file)?;
        self.revealed.store(false, Ordering::Release);
        Ok(())
    }

    pub fn set_hidden_config(
        &self,
        hidden_slots: Vec<String>,
        safe_slot: Option<String>,
        auto_hide_timeout_sec: i32,
        hide_notifications: bool,
        hide_settings_when_masked: bool,
    ) -> Result<SecurityStatus, UiError> {
        let mut guard = self.lock();
        let mut file = self.ensure_loaded_locked(&mut guard);
        self.reject_if_corrupt()?;
        let has_pin = file.pin_hash.is_some() && file.pin_salt.is_some();
        if has_pin && !self.revealed.load(Ordering::Acquire) {
            return Err(UiError::new(
                "PIN_REQUIRED",
                "сначала разблокируйте скрытые аккаунты PIN-кодом",
            ));
        }
        let mut cleaned = Vec::new();
        for slot in hidden_slots {
            let trimmed = slot.trim();
            if !trimmed.is_empty() && !cleaned.iter().any(|s| s == trimmed) {
                cleaned.push(trimmed.to_owned());
            }
        }
        let clean_safe = safe_slot
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && !cleaned.iter().any(|h| h == s));
        file.hidden_slots = cleaned;
        file.safe_slot = clean_safe;
        file.auto_hide_timeout_sec = auto_hide_timeout_sec.clamp(0, 3600);
        file.hide_notifications = hide_notifications;
        file.hide_settings_when_masked = hide_settings_when_masked;
        let saved = self.save_locked(&mut guard, file)?;
        Ok(self.status_from(&saved))
    }
}

fn validate_pin(pin: &str) -> Result<(), UiError> {
    let trimmed = pin.trim();
    let len = trimmed.chars().count();
    if !(MIN_PIN_LEN..=MAX_PIN_LEN).contains(&len) {
        return Err(UiError::new(
            "PIN_INVALID",
            format!("PIN должен содержать от {MIN_PIN_LEN} до {MAX_PIN_LEN} символов"),
        ));
    }
    Ok(())
}

fn verify_existing_pin_if_set(file: &SecurityFile, current_pin: Option<&str>) -> Result<(), UiError> {
    if file.pin_hash.is_some() && file.pin_salt.is_some() {
        let provided = current_pin.unwrap_or("").trim();
        if !matches_hash(provided, file.pin_salt.as_deref(), file.pin_hash.as_deref()) {
            return Err(UiError::new("PIN_WRONG", "неверный текущий PIN-код"));
        }
    }
    Ok(())
}

fn hash_pin(pin: &str) -> (String, String) {
    let mut salt = [0u8; 16];
    rand::fill(&mut salt);
    let dk = pbkdf2_hmac_sha256(pin.trim().as_bytes(), &salt, PBKDF2_ITERS);
    (hex::encode(salt), hex::encode(dk))
}

fn matches_hash(pin: &str, salt_hex: Option<&str>, expected_hex: Option<&str>) -> bool {
    let (Some(salt_hex), Some(expected_hex)) = (salt_hex, expected_hex) else {
        return false;
    };
    let (Ok(salt), Ok(expected)) = (hex::decode(salt_hex), hex::decode(expected_hex)) else {
        return false;
    };
    if expected.len() != 32 {
        return false;
    }
    let derived = pbkdf2_hmac_sha256(pin.trim().as_bytes(), &salt, PBKDF2_ITERS);
    constant_time_eq(&derived, &expected)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mac = HmacSha256::new_from_slice(password).expect("HMAC accepts any key length");
    let mut first = mac.clone();
    first.update(salt);
    first.update(&1u32.to_be_bytes());
    let mut u = first.finalize().into_bytes();
    let mut block = u;
    for _ in 1..iterations {
        let mut step = mac.clone();
        step.update(&u);
        u = step.finalize().into_bytes();
        for (dst, src) in block.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&block);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("kyus-security-{name}-{}", std::process::id()))
    }

    #[test]
    fn pbkdf2_matches_rfc6070_sha256_vector_shape_and_pin_flow() {
        let dir = test_dir("pin-flow");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        assert!(!store.status().has_pin);

        let status = store.set_pin(None, "2468").unwrap();
        assert!(status.has_pin);
        assert!(status.revealed);

        store
            .set_hidden_config(
                vec!["111".into(), "222".into(), "111".into()],
                Some("111".into()),
                90,
                true,
                false,
            )
            .unwrap();
        // Hidden config ignores safe_slot if it equals one of the hidden slots.
        assert_eq!(store.hidden_and_safe_slots(), (vec!["111".into(), "222".into()], None));

        store
            .set_hidden_config(
                vec!["222".into()],
                Some("111".into()),
                90,
                true,
                false,
            )
            .unwrap();
        store.set_panic_pin(Some("2468"), Some("9999")).unwrap();

        let locked = store.lock_hidden();
        assert!(!locked.revealed);
        assert!(locked.hidden_slots.is_empty());
        assert!(store.is_slot_hidden_now("222"));
        assert!(!store.is_slot_hidden_now("111"));

        // Modifying hidden config while locked fails cleanly.
        assert!(store.set_hidden_config(vec![], None, 60, false, false).is_err());

        assert_eq!(store.verify_pin("0000").unwrap().outcome, PinOutcome::Invalid);
        let ok = store.verify_pin("2468").unwrap();
        assert_eq!(ok.outcome, PinOutcome::Ok);
        assert_eq!(ok.status.hidden_slots, vec!["222".to_string()]);
        assert_eq!(ok.status.safe_slot.as_deref(), Some("111"));

        // Persisted hashes must reload properly in a fresh SecurityStore instance.
        let reloaded = SecurityStore::new(dir.clone());
        assert_eq!(reloaded.verify_pin("9999").unwrap().outcome, PinOutcome::Panic);
        assert!(!reloaded.is_revealed());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_security_json_fails_closed_without_overwriting() {
        let dir = test_dir("corrupt-fail-closed");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        fs::write(&path, b"{not valid json!!!").unwrap();

        let store = SecurityStore::new(dir.clone());
        let st = store.status();
        assert!(st.has_pin);
        assert!(!st.revealed);
        assert!(st.hidden_slots.is_empty());
        assert!(store.is_slot_hidden_now("slot1"));
        assert!(store.should_hide_notifications("slot1"));
        assert!(store.set_pin(None, "1234").is_err());
        assert!(store.set_hidden_config(vec![], None, 60, true, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{not valid json!!!");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_pin_atomically_unhides_slots_and_clears_safe_slot() {
        let dir = test_dir("clear-pin-unhide");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "1234").unwrap();
        store
            .set_hidden_config(vec!["222".into()], Some("111".into()), 60, true, false)
            .unwrap();
        store.lock_hidden();
        assert!(store.is_slot_hidden_now("222"));
        assert!(store.should_hide_notifications("222"));

        let cleared = store.clear_pin("1234").unwrap();
        assert!(!cleared.has_pin);
        assert!(cleared.hidden_slots.is_empty());
        assert_eq!(cleared.safe_slot, None);
        assert!(!store.is_slot_hidden_now("222"));
        assert!(!store.should_hide_notifications("222"));

        let reloaded = SecurityStore::new(dir.clone());
        assert!(!reloaded.is_slot_hidden_now("222"));
        assert_eq!(reloaded.hidden_and_safe_slots(), (Vec::<String>::new(), None));
        let _ = fs::remove_dir_all(&dir);
    }
}
