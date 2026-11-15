//! Privacy-related switches (ghost mode, anti-delete), kept beside the keys
//! in `settings.json`.
//!
//! All values default to off: the app behaves like plain Telegram until the
//! user opts into each feature. The whole struct is rewritten on every change;
//! the frontend never sees the file, only the `AppSettings` values.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::error::UiError;

const FILE_NAME: &str = "settings.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// Read messages without sending read receipts to Telegram.
    pub ghost_read: bool,
    /// Never tell the other side that the user is typing.
    pub ghost_typing: bool,
    /// Keep messages the other side deleted (anti-delete).
    pub save_deleted: bool,
    /// Keep media past its self-destruct timer (TTL).
    pub save_ttl: bool,
}

/// What actually goes into `settings.json`: the switches plus the account to
/// reopen into. `AppSettings` (what the commands return) stays four booleans.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFile {
    #[serde(flatten)]
    values: AppSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_slot: Option<String>,
}

impl AppSettings {
    /// The key crosses the IPC boundary, where the same switch is spelled
    /// both ways: the file on disk (and so the frontend's `AppSettings`)
    /// says camelCase, while Rust code says snake_case. Both name the same
    /// switch; anything else is `SETTING_UNKNOWN`.
    fn set_value(&mut self, key: &str, value: bool) -> Result<(), UiError> {
        match key {
            "ghost_read" | "ghostRead" => self.ghost_read = value,
            "ghost_typing" | "ghostTyping" => self.ghost_typing = value,
            "save_deleted" | "saveDeleted" => self.save_deleted = value,
            "save_ttl" | "saveTtl" => self.save_ttl = value,
            _ => return Err(UiError::new("SETTING_UNKNOWN", "unknown setting")),
        }
        Ok(())
    }
}

pub struct Settings {
    path: PathBuf,
    /// Read from disk once, then kept here; the file only changes through
    /// this app, so the copy stays valid.
    cached: Mutex<Option<AppSettings>>,
    /// The account the app reopens into (multi-account). Persisted in the
    /// file beside the switches; commands never see it.
    active_slot: Mutex<Option<String>>,
}

impl Settings {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            path: config_dir.join(FILE_NAME),
            cached: Mutex::new(None),
            active_slot: Mutex::new(None),
        }
    }

    pub fn get(&self) -> AppSettings {
        let mut cached = self.lock();
        if cached.is_none() {
            // A missing or corrupt file is not an error: everything is off,
            // exactly like a first run, and the next `set` rewrites the file.
            *cached = Some(load(&self.path).values);
        }
        cached.unwrap()
    }

    pub fn set(&self, key: &str, value: bool) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = cached.unwrap_or_else(|| load(&self.path).values);
        current.set_value(key, value)?;
        save(&self.path, &current, &*self.slot_lock())?;
        *cached = Some(current);
        Ok(current)
    }

    /// The account the app last showed; `None` until the first switch.
    pub fn active_slot(&self) -> Option<String> {
        let mut slot = self.slot_lock();
        if slot.is_none() {
            // Reads the whole small file; the switches ride along in memory.
            *slot = load(&self.path).active_slot;
        }
        slot.clone()
    }

    /// Remembers `slot` as the account to reopen into.
    pub fn set_active_slot(&self, slot: &str) {
        let mut remembered = self.slot_lock();
        let current = self.get();
        if save(&self.path, &current, &Some(slot.to_owned())).is_ok() {
            *remembered = Some(slot.to_owned());
        }
    }

    fn slot_lock(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.active_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<AppSettings>> {
        // A panic in a setter leaves the settings unchanged on disk, so the
        // only cost of a poisoned lock is reading the file again.
        self.cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Tolerates unknown fields (and a corrupt file), so an older binary still
/// opens a newer file and defaults apply where values are missing.
fn load(path: &Path) -> SettingsFile {
    fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

fn save(path: &Path, values: &AppSettings, active_slot: &Option<String>) -> Result<(), UiError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = SettingsFile {
        values: *values,
        active_slot: active_slot.clone(),
    };
    let raw = serde_json::to_vec_pretty(&file).map_err(UiError::internal)?;
    fs::write(path, raw)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory per test: the defaults test reads the disk, so it must not
    /// race the roundtrip's file in the same folder (tests run in parallel).
    fn dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("oxigram-settings-test-{}-{}", std::process::id(), name))
    }

    #[test]
    fn defaults_are_all_off() {
        let settings = Settings::new(dir("defaults"));
        let fresh = settings.get();
        assert!(!fresh.ghost_read);
        assert!(!fresh.ghost_typing);
        assert!(!fresh.save_deleted);
        assert!(!fresh.save_ttl);
    }

    #[test]
    fn roundtrip_and_unknown_key() {
        let dir = dir("roundtrip");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        let changed = settings.set("ghost_read", true).expect("valid key");
        assert!(changed.ghost_read);

        // A fresh instance must read the value back from disk, not memory.
        let reloaded = Settings::new(dir.clone());
        assert!(reloaded.get().ghost_read);
        assert!(!reloaded.get().ghost_typing);

        // The camelCase spelling names the same switch.
        let camel = settings.set("ghostTyping", true).expect("camelCase key");
        assert!(camel.ghost_typing);

        let err = settings.set("no_such_key", true).expect_err("unknown key");
        assert_eq!(err.code, "SETTING_UNKNOWN");

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
