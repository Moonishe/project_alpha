//! Hidden accounts, Rust-backed unlock PIN, and Panic PIN (`security.json`).
//!
//! Uses PBKDF2-HMAC-SHA256 (100 000 iterations, 16-byte random salt, constant-time
//! verify). Hashes and salts never cross IPC to the frontend.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(test)]
use hmac::{Hmac, KeyInit, Mac};
use parking_lot::{Mutex, MutexGuard};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use sha2::Sha256;

use crate::error::UiError;

const FILE_NAME: &str = "security.json";
const PBKDF2_ITERS: u32 = 100_000;
const MIN_PIN_LEN: usize = 4;
const MAX_PIN_LEN: usize = 32;

#[cfg(test)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pin_pepper: Option<crate::vault::SealedPepper>,
    panic_pin_hash: Option<String>,
    panic_pin_salt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    panic_pin_pepper: Option<crate::vault::SealedPepper>,
    hidden_slots: Vec<String>,
    safe_slot: Option<String>,
    auto_hide_timeout_sec: i32,
    hide_notifications: bool,
    hide_settings_when_masked: bool,
    #[serde(default)]
    failed_attempts: u32,
    #[serde(default)]
    cooldown_until_unix: u64,
}

impl Default for SecurityFile {
    fn default() -> Self {
        Self {
            pin_hash: None,
            pin_salt: None,
            pin_pepper: None,
            panic_pin_hash: None,
            panic_pin_salt: None,
            panic_pin_pepper: None,
            hidden_slots: Vec::new(),
            safe_slot: None,
            auto_hide_timeout_sec: 120,
            hide_notifications: true,
            hide_settings_when_masked: true,
            failed_attempts: 0,
            cooldown_until_unix: 0,
        }
    }
}

pub struct SecurityStore {
    path: PathBuf,
    cached: Mutex<Option<SecurityFile>>,
    revealed: AtomicBool,
    corrupt: AtomicBool,
    generation: AtomicU64,
    attempt_gate: Mutex<Option<Instant>>,
}

/// Atomic snapshot of per-slot visibility for redacting UI responses without
/// TOCTOU between checking `is_revealed()` and individual `is_slot_hidden_now()` calls.
#[derive(Debug, PartialEq, Eq)]
pub enum SlotVisibility {
    AllVisible,
    MaskSpecific(std::collections::HashSet<String>),
    MaskAll,
}

impl SecurityStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            path: config_dir.join(FILE_NAME),
            cached: Mutex::new(None),
            revealed: AtomicBool::new(false),
            corrupt: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            attempt_gate: Mutex::new(None),
        }
    }

    fn provisioned_path(&self) -> PathBuf {
        self.path.with_file_name(".security-provisioned")
    }

    fn marker_state(marker: &std::path::Path) -> std::io::Result<bool> {
        use std::io::{Error, ErrorKind};

        match fs::symlink_metadata(marker) {
            Ok(meta) if meta.is_file() => Ok(true),
            Ok(_) => Err(Error::new(ErrorKind::InvalidData, "invalid PIN marker")),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
            Err(err) => Err(err),
        }
    }

    fn ensure_marker_at(marker: &std::path::Path, strict: bool) -> Result<bool, UiError> {
        match Self::marker_state(marker) {
            Ok(true) => Ok(false),
            Ok(false) => {
                if let Err(err) = crate::config::write_private_json(marker, b"true") {
                    tracing::warn!(?err, "failed to write .security-provisioned marker");
                    if strict {
                        return Err(err.into());
                    }
                    return Ok(false);
                }
                Ok(true)
            }
            Err(err) if err.kind() == std::io::ErrorKind::InvalidData => Err(err.into()),
            Err(err) => {
                if strict {
                    return Err(err.into());
                }
                tracing::warn!(
                    ?err,
                    "cannot stat .security-provisioned marker; trusting loaded security.json"
                );
                Ok(false)
            }
        }
    }

    fn provisioned_marker_exists(&self) -> std::io::Result<bool> {
        Self::marker_state(&self.provisioned_path())
    }

    fn validate_pin_pair(
        salt: Option<&str>,
        hash: Option<&str>,
        label: &str,
    ) -> Result<(), UiError> {
        match (salt, hash) {
            (None, None) => Ok(()),
            (Some(salt_hex), Some(hash_hex)) => {
                let salt_bytes = hex::decode(salt_hex).map_err(|_| {
                    UiError::new("SECURITY_CORRUPT", format!("invalid hex in {label} salt"))
                })?;
                let hash_bytes = hex::decode(hash_hex).map_err(|_| {
                    UiError::new("SECURITY_CORRUPT", format!("invalid hex in {label} hash"))
                })?;
                if salt_bytes.len() != 16 || hash_bytes.len() != 32 {
                    return Err(UiError::new(
                        "SECURITY_CORRUPT",
                        format!("unexpected length in {label} hash/salt"),
                    ));
                }
                Ok(())
            }
            _ => Err(UiError::new(
                "SECURITY_CORRUPT",
                format!("incomplete {label} hash/salt pair"),
            )),
        }
    }

    fn validate_pin_pairs(file: &SecurityFile) -> Result<(), UiError> {
        Self::validate_pin_pair(file.pin_salt.as_deref(), file.pin_hash.as_deref(), "PIN")?;
        Self::validate_pin_pair(
            file.panic_pin_salt.as_deref(),
            file.panic_pin_hash.as_deref(),
            "panic PIN",
        )?;
        Ok(())
    }

    fn ensure_provisioned_marker(&self, strict: bool) -> Result<bool, UiError> {
        Self::ensure_marker_at(&self.provisioned_path(), strict)
    }

    fn validate_and_mark_pinned(&self, file: &SecurityFile) -> Result<(), UiError> {
        for slot in &file.hidden_slots {
            crate::tg::validate_slot(slot).map_err(|_| {
                UiError::new(
                    "SECURITY_CORRUPT",
                    "security.json contains an invalid account slot",
                )
            })?;
        }
        if file
            .safe_slot
            .as_deref()
            .is_some_and(|slot| crate::tg::validate_slot(slot).is_err())
        {
            return Err(UiError::new(
                "SECURITY_CORRUPT",
                "security.json contains an invalid safe account slot",
            ));
        }
        Self::validate_pin_pairs(file)?;
        if file.pin_hash.is_some() {
            let _ = self.ensure_provisioned_marker(false)?;
        } else {
            match self.provisioned_marker_exists() {
                Ok(false) => {}
                Ok(true) => {
                    return Err(UiError::new(
                        "SECURITY_CORRUPT",
                        "security.json lacks PIN while .security-provisioned marker is present",
                    ));
                }
                Err(e) => {
                    return Err(UiError::new(
                        "SECURITY_CORRUPT",
                        format!("cannot verify .security-provisioned marker: {e}"),
                    ));
                }
            }
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, Option<SecurityFile>> {
        self.cached.lock()
    }

    fn ensure_loaded_locked<'a>(&self, guard: &'a mut Option<SecurityFile>) -> &'a SecurityFile {
        if let Some(file) = guard {
            return file;
        }
        let loaded = match fs::read(&self.path) {
            Ok(raw) => match serde_json::from_slice::<SecurityFile>(&raw)
                .map_err(UiError::internal)
                .and_then(|parsed| {
                    self.validate_and_mark_pinned(&parsed)?;
                    Ok(parsed)
                }) {
                Ok(mut parsed) => {
                    parsed.auto_hide_timeout_sec = parsed.auto_hide_timeout_sec.clamp(0, 3600);
                    self.corrupt.store(false, Ordering::Release);
                    parsed
                }
                Err(err) => {
                    tracing::warn!(
                        ?err,
                        "cannot trust security.json or PIN marker; failing closed without overwriting"
                    );
                    self.corrupt.store(true, Ordering::Release);
                    self.revealed.store(false, Ordering::Release);
                    SecurityFile::default()
                }
            },
            Err(err)
                if err.kind() == std::io::ErrorKind::NotFound
                    && match self.provisioned_marker_exists() {
                        Ok(false) => true,
                        // An obstructed marker path (e.g. a directory where the marker file
                        // should be) when no security.json exists yet is not a deleted-PIN
                        // tamper; let save_locked fail cleanly before writing security.json.
                        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => true,
                        _ => false,
                    } =>
            {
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
        guard.insert(loaded)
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
        Self::validate_pin_pairs(&next)?;
        let raw = serde_json::to_vec_pretty(&next).map_err(UiError::internal)?;
        let created_marker = if next.pin_hash.is_some() {
            self.ensure_provisioned_marker(true)?
        } else {
            false
        };
        if let Err(err) = crate::config::write_private_json(&self.path, &raw) {
            if created_marker {
                if let Err(rm_err) = fs::remove_file(self.provisioned_path()) {
                    tracing::warn!(
                        ?rm_err,
                        "failed to roll back newly created .security-provisioned marker"
                    );
                }
            }
            return Err(err.into());
        }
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
        self.status_from(file)
    }

    pub fn is_revealed(&self) -> bool {
        self.revealed.load(Ordering::Acquire)
    }

    /// Captures lock/corrupt/hidden-slot state atomically under one mutex acquire.
    pub fn slot_visibility(&self) -> SlotVisibility {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        if self.corrupt.load(Ordering::Acquire) {
            return SlotVisibility::MaskAll;
        }
        if self.revealed.load(Ordering::Acquire) || file.pin_hash.is_none() {
            return SlotVisibility::AllVisible;
        }
        SlotVisibility::MaskSpecific(file.hidden_slots.iter().cloned().collect())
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
        (file.hidden_slots.clone(), file.safe_slot.clone())
    }

    fn ceil_secs(d: Duration) -> u64 {
        d.as_secs().saturating_add(u64::from(d.subsec_nanos() != 0))
    }

    // Lock order: attempt_gate, then cached. Return cached still locked so
    // the caller cannot race a lock/PIN change between validation and commit.
    fn checked_attempt<T>(
        &self,
        check: impl FnOnce(&SecurityFile) -> Result<(bool, T), UiError>,
    ) -> Result<(MutexGuard<'_, Option<SecurityFile>>, SecurityFile, T), UiError> {
        const MAX_DELAY: Duration = Duration::from_secs(30);

        let mut deadline = self.attempt_gate.lock();
        let previous_deadline = *deadline;
        let (generation, snapshot, delay, previous_attempt_state) = {
            let mut guard = self.lock();
            let mut f = self.ensure_loaded_locked(&mut guard).clone();
            self.reject_if_corrupt()?;
            let previous_attempt_state = (f.failed_attempts, f.cooldown_until_unix);

            let now = Instant::now();
            let wall = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();

            if deadline.is_none() && f.cooldown_until_unix != 0 {
                let cap = Self::ceil_secs(wall + MAX_DELAY);
                if f.cooldown_until_unix > cap {
                    f.cooldown_until_unix = cap;
                    f = self.save_locked(&mut guard, f)?;
                }
                let left = Duration::from_secs(f.cooldown_until_unix)
                    .saturating_sub(wall)
                    .min(MAX_DELAY);
                *deadline = Some(now + left);
            }

            if let Some(until) = *deadline {
                let left = until.saturating_duration_since(now);
                if !left.is_zero() {
                    let wait = Self::ceil_secs(left);
                    return Err(UiError::new(
                        "PIN_RATE_LIMITED",
                        format!("слишком много неверных попыток PIN; повторите через {wait}с"),
                    ));
                }
            }

            let mut delay = Duration::ZERO;
            if f.pin_hash.is_some() || f.panic_pin_hash.is_some() {
                f.failed_attempts = f.failed_attempts.saturating_add(1);
                let secs = if f.failed_attempts < 5 {
                    0
                } else {
                    (2u64 << (f.failed_attempts - 5).min(4)).min(30)
                };
                delay = Duration::from_secs(secs);
                f.cooldown_until_unix = if secs == 0 {
                    0
                } else {
                    Self::ceil_secs(wall + delay)
                };
                f = self.save_locked(&mut guard, f)?;
                *deadline = (secs != 0).then(|| now + delay);
            }

            (
                self.generation.load(Ordering::Relaxed),
                f,
                delay,
                previous_attempt_state,
            )
        };

        let (authenticated, value) = match check(&snapshot) {
            Ok(result) => result,
            Err(err) => {
                if snapshot.pin_hash.is_some() || snapshot.panic_pin_hash.is_some() {
                    let mut guard = self.lock();
                    let mut f = self.ensure_loaded_locked(&mut guard).clone();
                    self.reject_if_corrupt()?;
                    if self.generation.load(Ordering::Relaxed) != generation {
                        return Err(UiError::new(
                            "PIN_STATE_CHANGED",
                            "состояние PIN изменилось; повторите попытку",
                        ));
                    }
                    f.failed_attempts = previous_attempt_state.0;
                    f.cooldown_until_unix = previous_attempt_state.1;
                    self.save_locked(&mut guard, f)?;
                }
                *deadline = previous_deadline;
                return Err(err);
            }
        };
        let mut guard = self.lock();
        let mut f = self.ensure_loaded_locked(&mut guard).clone();
        self.reject_if_corrupt()?;
        if self.generation.load(Ordering::Relaxed) != generation {
            return Err(UiError::new(
                "PIN_STATE_CHANGED",
                "состояние PIN изменилось; повторите попытку",
            ));
        }
        if authenticated {
            if f.failed_attempts != 0 || f.cooldown_until_unix != 0 {
                f.failed_attempts = 0;
                f.cooldown_until_unix = 0;
                f = self.save_locked(&mut guard, f)?;
            }
            *deadline = None;
        } else if !delay.is_zero() {
            // Reserve the attempt on disk before checking, then start the actual
            // cooldown after the check. Slow verification must not consume it.
            *deadline = Some(Instant::now() + delay);
            let wall = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            let until = Self::ceil_secs(wall + delay);
            if until > f.cooldown_until_unix {
                f.cooldown_until_unix = until;
                f = self.save_locked(&mut guard, f)?;
            }
        }
        Ok((guard, f, value))
    }

    fn current_pin_locked(
        &self,
        pin: Option<&str>,
    ) -> Result<(MutexGuard<'_, Option<SecurityFile>>, SecurityFile), UiError> {
        let (mut guard, mut file, result) =
            self.checked_attempt(|f| match verify_existing_pin_if_set(f, pin)? {
                true => Ok((true, Ok(()))),
                false => Ok((
                    false,
                    Err(UiError::new("PIN_WRONG", "неверный текущий PIN-код")),
                )),
            })?;
        result?;
        if file.pin_hash.is_some() && file.pin_pepper.is_none() {
            if let Some(provided) = pin.map(str::trim).filter(|s| !s.is_empty()) {
                if let Ok((salt, hash, pepper)) = hash_pin(provided) {
                    file.pin_salt = Some(salt);
                    file.pin_hash = Some(hash);
                    file.pin_pepper = Some(pepper);
                    if let Ok(saved) = self.save_locked(&mut guard, file.clone()) {
                        file = saved;
                    }
                }
            }
        }
        Ok((guard, file))
    }

    pub fn lock_hidden(&self) -> SecurityStatus {
        let mut guard = self.lock();
        let file = self.ensure_loaded_locked(&mut guard);
        self.generation.fetch_add(1, Ordering::Relaxed);
        self.revealed.store(false, Ordering::Release);
        self.status_from(file)
    }

    pub fn set_pin(
        &self,
        current_pin: Option<&str>,
        new_pin: &str,
    ) -> Result<SecurityStatus, UiError> {
        validate_pin(new_pin)?;
        let (mut guard, mut file) = self.current_pin_locked(current_pin)?;
        if matches_hash(
            new_pin,
            file.panic_pin_salt.as_deref(),
            file.panic_pin_hash.as_deref(),
            file.panic_pin_pepper.as_ref(),
        )? {
            return Err(UiError::new(
                "PIN_CONFLICT",
                "обычный PIN и Panic PIN не могут совпадать",
            ));
        }
        let (salt, hash, pepper) = hash_pin(new_pin)?;
        file.pin_salt = Some(salt);
        file.pin_hash = Some(hash);
        file.pin_pepper = Some(pepper);
        let saved = self.save_locked(&mut guard, file)?;
        self.generation.fetch_add(1, Ordering::Relaxed);
        self.revealed.store(true, Ordering::Release);
        Ok(self.status_from(&saved))
    }

    pub fn clear_pin(&self, current_pin: &str) -> Result<SecurityStatus, UiError> {
        let (mut guard, mut file) = self.current_pin_locked(Some(current_pin))?;
        file.pin_hash = None;
        file.pin_salt = None;
        file.pin_pepper = None;
        file.panic_pin_hash = None;
        file.panic_pin_salt = None;
        file.panic_pin_pepper = None;
        file.hidden_slots.clear();
        file.safe_slot = None;
        // Remove the anti-strip marker *before* writing pinless security.json so
        // a crash between the two operations leaves a valid PIN (and re-provisions
        // the marker on reload) instead of bricking the store as SECURITY_CORRUPT.
        let marker_path = self.provisioned_path();
        let marker_removed = match fs::remove_file(&marker_path) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => {
                return Err(UiError::new(
                    "SECURITY_IO_ERROR",
                    format!("failed to remove security marker before clearing PIN: {err}"),
                ));
            }
        };
        let saved = match self.save_locked(&mut guard, file) {
            Ok(saved) => saved,
            Err(err) => {
                if marker_removed {
                    let _ = Self::ensure_marker_at(&marker_path, false);
                }
                return Err(err);
            }
        };
        self.generation.fetch_add(1, Ordering::Relaxed);
        self.revealed.store(false, Ordering::Release);
        Ok(self.status_from(&saved))
    }

    pub fn set_panic_pin(
        &self,
        current_pin: Option<&str>,
        panic_pin: Option<&str>,
    ) -> Result<SecurityStatus, UiError> {
        let (mut guard, mut file) = self.current_pin_locked(current_pin)?;
        if file.pin_hash.is_none() || file.pin_salt.is_none() {
            return Err(UiError::new(
                "PIN_REQUIRED",
                "сначала задайте основной Rust PIN",
            ));
        }
        let next_panic = match panic_pin {
            Some(pin) => {
                validate_pin(pin)?;
                if matches_hash(
                    pin,
                    file.pin_salt.as_deref(),
                    file.pin_hash.as_deref(),
                    file.pin_pepper.as_ref(),
                )? {
                    return Err(UiError::new(
                        "PIN_CONFLICT",
                        "Panic PIN должен отличаться от обычного PIN",
                    ));
                }
                let (salt, hash, pepper) = hash_pin(pin)?;
                (Some(salt), Some(hash), Some(pepper))
            }
            None => (None, None, None),
        };
        file.panic_pin_salt = next_panic.0;
        file.panic_pin_hash = next_panic.1;
        file.panic_pin_pepper = next_panic.2;
        let saved = self.save_locked(&mut guard, file)?;
        self.generation.fetch_add(1, Ordering::Relaxed);
        Ok(self.status_from(&saved))
    }

    pub fn verify_pin(&self, pin: &str) -> Result<PinVerifyResult, UiError> {
        let pin = pin.trim();
        if pin.is_empty() {
            let mut guard = self.lock();
            let file = self.ensure_loaded_locked(&mut guard);
            self.reject_if_corrupt()?;
            return Ok(PinVerifyResult {
                outcome: PinOutcome::Invalid,
                status: self.status_from(file),
                wiped_slots: Vec::new(),
                failed_slots: Vec::new(),
            });
        }
        let (mut guard, mut file, outcome) = self.checked_attempt(|f| {
            // Compute both hashes unconditionally to avoid a timing oracle
            // distinguishing panic PIN from main/wrong PINs.
            let is_panic = matches_hash(
                pin,
                f.panic_pin_salt.as_deref(),
                f.panic_pin_hash.as_deref(),
                f.panic_pin_pepper.as_ref(),
            )?;
            let is_main = matches_hash(
                pin,
                f.pin_salt.as_deref(),
                f.pin_hash.as_deref(),
                f.pin_pepper.as_ref(),
            )?;
            let outcome = if is_panic {
                PinOutcome::Panic
            } else if is_main {
                PinOutcome::Ok
            } else {
                PinOutcome::Invalid
            };
            Ok((outcome != PinOutcome::Invalid, outcome))
        })?;

        // Transparently upgrade legacy unpeppered v1 PINs to OS-sealed pepper on match.
        if outcome == PinOutcome::Ok && file.pin_pepper.is_none() {
            if let Ok((salt, hash, pepper)) = hash_pin(pin) {
                file.pin_salt = Some(salt);
                file.pin_hash = Some(hash);
                file.pin_pepper = Some(pepper);
                if let Ok(saved) = self.save_locked(&mut guard, file.clone()) {
                    file = saved;
                }
            }
        } else if outcome == PinOutcome::Panic && file.panic_pin_pepper.is_none() {
            if let Ok((salt, hash, pepper)) = hash_pin(pin) {
                file.panic_pin_salt = Some(salt);
                file.panic_pin_hash = Some(hash);
                file.panic_pin_pepper = Some(pepper);
                if let Ok(saved) = self.save_locked(&mut guard, file.clone()) {
                    file = saved;
                }
            }
        }

        match outcome {
            PinOutcome::Ok => self.revealed.store(true, Ordering::Release),
            PinOutcome::Panic => self.revealed.store(false, Ordering::Release),
            PinOutcome::Invalid => {}
        }
        Ok(PinVerifyResult {
            outcome,
            status: self.status_from(&file),
            wiped_slots: Vec::new(),
            failed_slots: Vec::new(),
        })
    }

    pub fn remove_wiped_hidden_slots(&self, wiped_slots: &[String]) -> Result<(), UiError> {
        let mut guard = self.lock();
        let mut file = self.ensure_loaded_locked(&mut guard).clone();
        self.reject_if_corrupt()?;
        file.hidden_slots
            .retain(|slot| !wiped_slots.iter().any(|w| w == slot));
        if file
            .safe_slot
            .as_deref()
            .is_some_and(|safe| wiped_slots.iter().any(|w| w == safe))
        {
            file.safe_slot = None;
        }
        self.save_locked(&mut guard, file)?;
        self.generation.fetch_add(1, Ordering::Relaxed);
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
        let mut file = self.ensure_loaded_locked(&mut guard).clone();
        self.reject_if_corrupt()?;
        let has_pin = file.pin_hash.is_some() && file.pin_salt.is_some();
        if has_pin && !self.revealed.load(Ordering::Acquire) {
            return Err(UiError::new(
                "PIN_REQUIRED",
                "сначала разблокируйте скрытые аккаунты PIN-кодом",
            ));
        }
        let mut cleaned = Vec::with_capacity(hidden_slots.len());
        for slot in hidden_slots {
            let trimmed = slot.trim();
            crate::tg::validate_slot(trimmed)?;
            if !cleaned.iter().any(|existing| existing == trimmed) {
                cleaned.push(trimmed.to_owned());
            }
        }
        let clean_safe = match safe_slot {
            Some(slot) => {
                let trimmed = slot.trim();
                crate::tg::validate_slot(trimmed)?;
                (!cleaned.iter().any(|hidden| hidden == trimmed)).then(|| trimmed.to_owned())
            }
            None => None,
        };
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

fn verify_existing_pin_if_set(
    file: &SecurityFile,
    current_pin: Option<&str>,
) -> Result<bool, UiError> {
    if file.pin_hash.is_some() && file.pin_salt.is_some() {
        let provided = current_pin.unwrap_or("").trim();
        if !matches_hash(
            provided,
            file.pin_salt.as_deref(),
            file.pin_hash.as_deref(),
            file.pin_pepper.as_ref(),
        )? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn hash_pin(pin: &str) -> Result<(String, String, crate::vault::SealedPepper), UiError> {
    let mut salt = [0u8; 16];
    rand::fill(&mut salt);
    let (dk, pepper) =
        crate::vault::hash_pin_with_sealed_pepper(pin.trim().as_bytes(), &salt, PBKDF2_ITERS)?;
    Ok((hex::encode(salt), hex::encode(dk), pepper))
}

fn matches_hash(
    pin: &str,
    salt_hex: Option<&str>,
    expected_hex: Option<&str>,
    pepper: Option<&crate::vault::SealedPepper>,
) -> Result<bool, UiError> {
    let (Some(salt_hex), Some(expected_hex)) = (salt_hex, expected_hex) else {
        return Ok(false);
    };
    let (Ok(salt), Ok(expected)) = (hex::decode(salt_hex), hex::decode(expected_hex)) else {
        return Ok(false);
    };
    crate::vault::verify_optional_peppered_hash(
        pin.trim().as_bytes(),
        &salt,
        &expected,
        pepper,
        PBKDF2_ITERS,
    )
}

#[cfg(test)]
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
        std::env::temp_dir().join(format!(
            "project_alpha-security-{name}-{}",
            std::process::id()
        ))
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
        assert_eq!(
            store.hidden_and_safe_slots(),
            (vec!["111".into(), "222".into()], None)
        );

        store
            .set_hidden_config(vec!["222".into()], Some("111".into()), 90, true, false)
            .unwrap();
        store.set_panic_pin(Some("2468"), Some("9999")).unwrap();

        let locked = store.lock_hidden();
        assert!(!locked.revealed);
        assert!(locked.hidden_slots.is_empty());
        assert!(store.is_slot_hidden_now("222"));
        assert!(!store.is_slot_hidden_now("111"));

        // Modifying hidden config while locked fails cleanly.
        assert!(
            store
                .set_hidden_config(vec![], None, 60, false, false)
                .is_err()
        );

        assert_eq!(
            store.verify_pin("0000").unwrap().outcome,
            PinOutcome::Invalid
        );
        let ok = store.verify_pin("2468").unwrap();
        assert_eq!(ok.outcome, PinOutcome::Ok);
        assert_eq!(ok.status.hidden_slots, vec!["222".to_string()]);
        assert_eq!(ok.status.safe_slot.as_deref(), Some("111"));

        // Persisted hashes must reload properly in a fresh SecurityStore instance.
        let reloaded = SecurityStore::new(dir.clone());
        assert_eq!(
            reloaded.verify_pin("9999").unwrap().outcome,
            PinOutcome::Panic
        );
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
        assert!(
            store
                .set_hidden_config(vec![], None, 60, true, true)
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), b"{not valid json!!!");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_persisted_slot_ids_fail_closed_without_overwriting() {
        let dir = test_dir("invalid-slot");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        fs::write(&path, br#"{"hiddenSlots":["../outside"],"safeSlot":"42"}"#).unwrap();

        let store = SecurityStore::new(dir.clone());
        assert!(store.status().has_pin);
        assert!(!store.status().revealed);
        assert!(store.is_slot_hidden_now("42"));
        assert!(
            store
                .set_hidden_config(vec![], None, 60, true, true)
                .is_err()
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            br#"{"hiddenSlots":["../outside"],"safeSlot":"42"}"#
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_persisted_safe_slot_fails_closed_without_overwriting() {
        let dir = test_dir("invalid-safe-slot");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        let raw = br#"{"hiddenSlots":["42"],"safeSlot":"../outside"}"#;
        fs::write(&path, raw).unwrap();

        let store = SecurityStore::new(dir.clone());
        assert!(store.status().has_pin);
        assert!(!store.status().revealed);
        assert!(store.is_slot_hidden_now("42"));
        assert!(
            store
                .set_hidden_config(vec![], None, 60, true, true)
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), raw);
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
        assert_eq!(
            reloaded.hidden_and_safe_slots(),
            (Vec::<String>::new(), None)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn half_populated_pin_pair_fails_closed() {
        let dir = test_dir("half-pair");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(FILE_NAME),
            br#"{"pinSalt":"00112233445566778899aabbccddeeff","hiddenSlots":["slot1"]}"#,
        )
        .unwrap();

        let store = SecurityStore::new(dir.clone());
        let st = store.status();
        assert!(st.has_pin);
        assert!(!st.revealed);
        assert!(store.is_slot_hidden_now("slot1"));
        assert!(store.set_pin(None, "1234").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_security_json_after_provisioned_fails_closed() {
        let dir = test_dir("missing-after-provisioned");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();
        assert!(dir.join(".security-provisioned").is_file());
        fs::remove_file(dir.join(FILE_NAME)).unwrap();

        let reloaded = SecurityStore::new(dir.clone());
        assert!(reloaded.status().has_pin);
        assert!(reloaded.is_slot_hidden_now("slot1"));
        assert!(reloaded.set_pin(None, "9999").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rate_limit_interval_starts_after_verification() {
        let dir = test_dir("rate-limit-interval");
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();
        for _ in 0..4 {
            drop(store.checked_attempt(|_| Ok((false, ()))).unwrap());
        }
        let (guard, _, finished) = store
            .checked_attempt(|_| Ok((false, Instant::now())))
            .unwrap();
        let returned = Instant::now();
        drop(guard);
        let deadline =
            (*store.attempt_gate.lock()).expect("a failed fifth attempt must start the cooldown");
        assert!(deadline >= finished + Duration::from_secs(2));
        assert!(deadline <= returned + Duration::from_secs(2));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verifier_error_does_not_consume_or_start_a_pin_attempt() {
        let dir = test_dir("verifier-error-attempt");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();

        let error = store
            .checked_attempt::<()>(|_| {
                Err(UiError::new(
                    "VAULT_KEYSTORE_UNAVAILABLE",
                    "key store unavailable",
                ))
            })
            .unwrap_err();
        assert_eq!(error.code, "VAULT_KEYSTORE_UNAVAILABLE");

        let saved: SecurityFile =
            serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(saved.failed_attempts, 0);
        assert_eq!(saved.cooldown_until_unix, 0);

        // A genuine mismatch still follows the existing persistent lockout path.
        drop(store.checked_attempt(|_| Ok((false, ()))).unwrap());
        let saved: SecurityFile =
            serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(saved.failed_attempts, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_pin_pepper_is_not_reported_as_a_wrong_pin_or_counted() {
        let dir = test_dir("corrupt-pin-pepper");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();

        let path = dir.join(FILE_NAME);
        let mut saved: SecurityFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        saved.pin_pepper.as_mut().unwrap().enc = "unsupported-test-encoding".to_owned();
        fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();

        let reloaded = SecurityStore::new(dir.clone());
        let error = reloaded.verify_pin("2468").unwrap_err();
        assert_eq!(error.code, "VAULT_UNSUPPORTED_ENC");

        let saved: SecurityFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.failed_attempts, 0);
        assert_eq!(saved.cooldown_until_unix, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rate_limit_applies_to_pin_management_and_persists_across_reload() {
        let dir = test_dir("rate-limit-mgmt");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();
        for _ in 0..5 {
            assert_eq!(
                store.verify_pin("0000").unwrap().outcome,
                PinOutcome::Invalid
            );
        }
        assert_eq!(
            store.set_pin(Some("2468"), "1357").unwrap_err().code,
            "PIN_RATE_LIMITED"
        );
        assert_eq!(
            store.clear_pin("2468").unwrap_err().code,
            "PIN_RATE_LIMITED"
        );

        let reloaded = SecurityStore::new(dir.clone());
        assert_eq!(
            reloaded.verify_pin("2468").unwrap_err().code,
            "PIN_RATE_LIMITED"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_security_json_write_on_first_pin_setup_leaves_no_provisioned_marker() {
        let dir = test_dir("failed-first-pin-write");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        assert!(!store.status().has_pin);

        fs::create_dir_all(dir.join(FILE_NAME)).unwrap();
        assert!(store.set_pin(None, "2468").is_err());
        assert!(!dir.join(".security-provisioned").exists());

        fs::remove_dir(dir.join(FILE_NAME)).unwrap();
        let reloaded = SecurityStore::new(dir.clone());
        assert!(!reloaded.status().has_pin);
        assert!(reloaded.set_pin(None, "2468").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_wiped_hidden_slots_clears_dangling_safe_slot_and_clamps_timeout() {
        let dir = test_dir("wiped-safe-slot-clamp");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "1234").unwrap();
        let _ = store.verify_pin("1234").unwrap();
        store
            .set_hidden_config(
                vec!["hidden1".into()],
                Some("hidden1".into()),
                60,
                true,
                false,
            )
            .unwrap();

        // Corrupt timeout above 3600 on disk and verify clamp on reload.
        let path = dir.join(FILE_NAME);
        let mut raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        raw["autoHideTimeoutSec"] = serde_json::json!(99_999);
        fs::write(&path, serde_json::to_string_pretty(&raw).unwrap()).unwrap();

        let reloaded = SecurityStore::new(dir.clone());
        assert_eq!(reloaded.status().auto_hide_timeout_sec, 3600);

        reloaded
            .remove_wiped_hidden_slots(&["hidden1".to_string()])
            .unwrap();
        assert_eq!(reloaded.status().safe_slot, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_hidden_config_rejects_invalid_slot_ids_without_changing_saved_config() {
        let dir = test_dir("hidden-config-slot-validation");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store
            .set_hidden_config(
                vec!["hidden-1".into()],
                Some("safe_1".into()),
                60,
                true,
                false,
            )
            .unwrap();
        let before = store.hidden_and_safe_slots();

        for invalid in ["", "  ", "..", "hidden/1", "hidden\\\\1"] {
            let err = store
                .set_hidden_config(vec![invalid.into()], None, 60, true, false)
                .unwrap_err();
            assert_eq!(err.code, "SLOT_INVALID", "hidden slot {invalid:?}");
            assert_eq!(store.hidden_and_safe_slots(), before);
        }

        for invalid in ["", "..", "safe/1", "safe\\\\1"] {
            let err = store
                .set_hidden_config(
                    vec!["hidden-1".into()],
                    Some(invalid.into()),
                    60,
                    true,
                    false,
                )
                .unwrap_err();
            assert_eq!(err.code, "SLOT_INVALID", "safe slot {invalid:?}");
            assert_eq!(store.hidden_and_safe_slots(), before);
        }

        let reloaded = SecurityStore::new(dir.clone());
        assert_eq!(reloaded.hidden_and_safe_slots(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_pin_does_not_write_security_json_when_marker_path_is_blocked() {
        let dir = test_dir("marker-dir-no-write");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".security-provisioned")).unwrap();

        let store = SecurityStore::new(dir.clone());
        assert!(store.set_pin(None, "1234").is_err());
        assert!(!dir.join(FILE_NAME).exists());
        assert!(!store.status().has_pin);

        // Removing the obstructing directory allows clean reload with no SECURITY_CORRUPT.
        fs::remove_dir(dir.join(".security-provisioned")).unwrap();
        let reloaded = SecurityStore::new(dir.clone());
        assert!(!reloaded.status().has_pin);
        assert!(reloaded.set_pin(None, "1234").is_ok());
        assert!(reloaded.status().has_pin);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_json_with_provisioned_marker_fails_closed() {
        let dir = test_dir("empty-json-tamper");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();
        store
            .set_hidden_config(vec!["secret".into()], None, 60, true, false)
            .unwrap();
        assert!(dir.join(".security-provisioned").is_file());

        // Attacker replaces security.json with valid empty JSON to strip the PIN.
        fs::write(dir.join(FILE_NAME), b"{}").unwrap();

        let reloaded = SecurityStore::new(dir.clone());
        let st = reloaded.status();
        assert!(st.has_pin, "tampered empty security.json must fail closed");
        assert!(!st.revealed);
        assert!(reloaded.is_slot_hidden_now("secret"));
        assert!(reloaded.should_hide_notifications("secret"));
        assert_eq!(
            reloaded.set_pin(None, "9999").unwrap_err().code,
            "SECURITY_CORRUPT"
        );

        // Replacing the marker file with a directory while security.json is `{}` must ALSO fail closed.
        fs::remove_file(dir.join(".security-provisioned")).unwrap();
        fs::create_dir_all(dir.join(".security-provisioned")).unwrap();
        let reloaded_dir_tamper = SecurityStore::new(dir.clone());
        assert!(reloaded_dir_tamper.status().has_pin);
        assert!(reloaded_dir_tamper.is_slot_hidden_now("secret"));
        assert_eq!(
            reloaded_dir_tamper.set_pin(None, "9999").unwrap_err().code,
            "SECURITY_CORRUPT"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_hex_pin_hash_or_salt_fails_closed() {
        let dir = test_dir("bad-hex-pin");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(FILE_NAME),
            br#"{"pinSalt":"zzzz","pinHash":"deadbeef","hiddenSlots":["slot1"]}"#,
        )
        .unwrap();

        let store = SecurityStore::new(dir.clone());
        let st = store.status();
        assert!(st.has_pin);
        assert!(!st.revealed);
        assert!(store.is_slot_hidden_now("slot1"));
        assert_eq!(
            store.verify_pin("1234").unwrap_err().code,
            "SECURITY_CORRUPT"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hidden_slots_stay_masked_across_restart_and_lock_cycles() {
        let dir = test_dir("masked-restart-cycle");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "2468").unwrap();
        store
            .set_hidden_config(
                vec!["hidden-a".into(), "hidden-b".into()],
                Some("safe-1".into()),
                120,
                true,
                true,
            )
            .unwrap();

        let locked = store.lock_hidden();
        assert!(locked.has_pin);
        assert!(!locked.revealed);
        assert!(locked.hidden_slots.is_empty());
        assert_eq!(locked.safe_slot, None);
        assert!(store.is_slot_hidden_now("hidden-a"));
        assert!(!store.is_slot_hidden_now("safe-1"));
        assert!(store.should_hide_notifications("hidden-a"));
        assert!(!store.should_hide_notifications("safe-1"));

        // Reloading from disk must start masked and reject hidden-config mutation until unlocked.
        let reloaded = SecurityStore::new(dir.clone());
        let st = reloaded.status();
        assert!(st.has_pin);
        assert!(!st.revealed);
        assert!(st.hidden_slots.is_empty());
        assert_eq!(st.safe_slot, None);
        assert!(reloaded.is_slot_hidden_now("hidden-b"));
        assert!(
            reloaded
                .set_hidden_config(vec![], None, 0, false, false)
                .is_err(),
            "mutating hidden config while masked must fail closed"
        );

        // Unlocking reveals hidden slots; locking again masks them immediately.
        let unlocked = reloaded.verify_pin("2468").unwrap();
        assert_eq!(unlocked.outcome, PinOutcome::Ok);
        assert!(unlocked.status.revealed);
        assert_eq!(unlocked.status.hidden_slots, vec!["hidden-a", "hidden-b"]);
        assert_eq!(unlocked.status.safe_slot.as_deref(), Some("safe-1"));
        assert!(!reloaded.is_slot_hidden_now("hidden-a"));

        let relocked = reloaded.lock_hidden();
        assert!(!relocked.revealed);
        assert!(relocked.hidden_slots.is_empty());
        assert!(reloaded.is_slot_hidden_now("hidden-a"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_pin_stays_masked_and_partial_wipe_keeps_failed_slots() {
        let dir = test_dir("panic-partial-wipe");
        let _ = fs::remove_dir_all(&dir);
        let store = SecurityStore::new(dir.clone());
        store.set_pin(None, "1234").unwrap();
        store.set_panic_pin(Some("1234"), Some("9999")).unwrap();
        store
            .set_hidden_config(
                vec!["hidden-a".into(), "hidden-b".into()],
                Some("safe-1".into()),
                60,
                true,
                false,
            )
            .unwrap();
        store.lock_hidden();

        let res = store.verify_pin("9999").unwrap();
        assert_eq!(res.outcome, PinOutcome::Panic);
        assert!(
            !res.status.revealed,
            "panic PIN must never reveal hidden slots"
        );
        assert!(res.status.hidden_slots.is_empty());

        // Simulate partial wipe where only hidden-a succeeded and hidden-b failed.
        store
            .remove_wiped_hidden_slots(&["hidden-a".to_string()])
            .unwrap();

        let reloaded = SecurityStore::new(dir.clone());
        assert!(!reloaded.is_slot_hidden_now("hidden-a"));
        assert!(
            reloaded.is_slot_hidden_now("hidden-b"),
            "failed slot must stay hidden and protected across reload"
        );
        let (hidden, safe) = reloaded.hidden_and_safe_slots();
        assert_eq!(hidden, vec!["hidden-b"]);
        assert_eq!(safe.as_deref(), Some("safe-1"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_v1_security_pin_migrates_to_os_sealed_pepper() {
        let dir = test_dir("v1_pepper_upgrade");
        fs::create_dir_all(&dir).unwrap();
        let salt = "aabbccddeeff00112233445566778899";
        let hash = hex::encode(pbkdf2_hmac_sha256(
            b"4321",
            &hex::decode(salt).unwrap(),
            PBKDF2_ITERS,
        ));
        let legacy_json = serde_json::json!({
            "pinHash": hash,
            "pinSalt": salt,
            "hiddenSlots": [],
            "autoHideTimeoutSec": 120,
            "hideNotifications": true,
            "hideSettingsWhenMasked": true
        });
        fs::write(
            dir.join(FILE_NAME),
            serde_json::to_vec(&legacy_json).unwrap(),
        )
        .unwrap();

        let store = SecurityStore::new(dir.clone());
        let res = store.verify_pin("4321").unwrap();
        assert_eq!(res.outcome, PinOutcome::Ok);

        let updated: SecurityFile =
            serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert!(
            updated.pin_pepper.is_some(),
            "v1 PIN must migrate to sealed pepper"
        );
        assert_eq!(store.verify_pin("4321").unwrap().outcome, PinOutcome::Ok);
        assert_eq!(
            store.verify_pin("0000").unwrap().outcome,
            PinOutcome::Invalid
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
