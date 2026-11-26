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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct AppSettings {
    /// Read messages without sending read receipts to Telegram.
    pub ghost_read: bool,
    /// Never tell the other side that the user is typing.
    pub ghost_typing: bool,
    /// Hide the online status: every send is followed by an offline packet
    /// a second later, closing the window the send itself opened.
    pub ghost_online: bool,
    /// Keep messages the other side deleted (anti-delete).
    pub save_deleted: bool,
    /// Keep media past its self-destruct timer (TTL).
    pub save_ttl: bool,
    /// Keep chats that were deleted or that the user was kicked from:
    /// they move to the archive instead of vanishing, history readable.
    pub cache_removed_chats: bool,
    /// Strip tracking parameters from links before opening them (AdGuard
    /// URL Tracking Protection filter).
    pub strip_tracking_on_open: bool,
    /// Strip tracking parameters from links inside pasted text.
    pub strip_tracking_on_paste: bool,
    /// Show the original date beside a forwarded message's header.
    pub date_of_forwarded_msg: bool,
    /// Show poll results before voting when the server already sent them
    /// (UI only — never votes on the user's behalf).
    pub show_results_before_voting: bool,
    /// Pin unlimited chats locally: no server RPC, this device only.
    pub unlimited_pins: bool,
    /// Overwrite own text messages briefly before deleting for everyone.
    pub shred_before_delete: bool,
    /// Connect only the active account at startup; the other signed-in
    /// accounts stay lazy (no live connection or update task) and their
    /// unread is swept from SQLite. Opt-in RAM saving: off (the default)
    /// keeps every account fully live so all of them ring from the tray.
    pub lazy_accounts: bool,
    /// Show seconds in message timestamps.
    pub show_seconds: bool,
    /// A Socks5 proxy every connection goes through, `host:port` (empty:
    /// direct connection).
    pub proxy_url: String,
    /// Custom MTProto `initConnection` device model (empty = grammers default).
    #[serde(default)]
    pub device_model: String,
    /// Custom MTProto `initConnection` system version (empty = grammers default).
    #[serde(default)]
    pub system_version: String,
    /// Custom MTProto `initConnection` app version (empty = crate version).
    #[serde(default)]
    pub app_version: String,
}

impl Default for AppSettings {
    /// Privacy switches stay off until the user opts in; the display
    /// features ship on (tracking protection only removes junk parameters,
    /// it never changes where a link goes). Local pins stay off: they
    /// change sync semantics, so they are opt-in. Lazy accounts stay off
    /// too: trading live notifications for RAM is a power-user choice.
    fn default() -> Self {
        Self {
            ghost_read: false,
            ghost_typing: false,
            ghost_online: false,
            save_deleted: false,
            save_ttl: false,
            cache_removed_chats: false,
            strip_tracking_on_open: true,
            strip_tracking_on_paste: true,
            date_of_forwarded_msg: true,
            show_results_before_voting: true,
            unlimited_pins: false,
            shred_before_delete: false,
            lazy_accounts: false,
            show_seconds: true,
            proxy_url: String::new(),
            device_model: String::new(),
            system_version: String::new(),
            app_version: String::new(),
        }
    }
}

/// What actually goes into `settings.json`: the switches plus the account to
/// reopen into. `AppSettings` (what the commands return) carries the privacy
/// and display switches plus the proxy URL.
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
            "ghost_online" | "ghostOnline" => self.ghost_online = value,
            "save_deleted" | "saveDeleted" => self.save_deleted = value,
            "save_ttl" | "saveTtl" => self.save_ttl = value,
            "cache_removed_chats" | "cacheRemovedChats" => self.cache_removed_chats = value,
            "strip_tracking_on_open" | "stripTrackingOnOpen" => self.strip_tracking_on_open = value,
            "strip_tracking_on_paste" | "stripTrackingOnPaste" => self.strip_tracking_on_paste = value,
            "date_of_forwarded_msg" | "dateOfForwardedMsg" => self.date_of_forwarded_msg = value,
            "show_results_before_voting" | "showResultsBeforeVoting" => {
                self.show_results_before_voting = value
            }
            "unlimited_pins" | "unlimitedPins" => self.unlimited_pins = value,
            "shred_before_delete" | "shredBeforeDelete" => self.shred_before_delete = value,
            "lazy_accounts" | "lazyAccounts" => self.lazy_accounts = value,
            "show_seconds" | "showSeconds" => self.show_seconds = value,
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
    /// `Some(true)` after a corrupt/unreadable file was loaded. A missing
    /// file is a normal first run and leaves connections allowed.
    unavailable: Mutex<Option<bool>>,
    /// A syntactically corrupt file whose raw text still named a proxy. The
    /// value is unknowable, so unrelated toggles must not lift the block; only
    /// an explicit `set_proxy_url` (even empty) resolves it.
    proxy_unresolved: std::sync::atomic::AtomicBool,
}

impl Settings {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            path: config_dir.join(FILE_NAME),
            cached: Mutex::new(None),
            active_slot: Mutex::new(None),
            unavailable: Mutex::new(None),
            proxy_unresolved: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn ensure_loaded_locked(
        &self,
        cached: &mut Option<AppSettings>,
    ) -> AppSettings {
        if let Some(current) = cached {
            return current.clone();
        }
        let (file, unavailable, proxy_unresolved) = load_with_status(&self.path);
        *self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(unavailable);
        self.proxy_unresolved
            .store(proxy_unresolved, std::sync::atomic::Ordering::Relaxed);
        cached.insert(file.values).clone()
    }

    pub fn get(&self) -> AppSettings {
        let mut cached = self.lock();
        self.ensure_loaded_locked(&mut cached)
    }

    /// Whether Telegram connections may be opened. A corrupt or unreadable
    /// settings file blocks them instead of silently dropping the user's
    /// proxy and privacy switches and dialing direct.
    pub fn network_allowed(&self) -> bool {
        let _ = self.get();
        !self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .unwrap_or(false)
    }

    pub fn set(&self, key: &str, value: bool) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.set_value(key, value)?;
        self.persist(&current, cached)?;
        Ok(current)
    }

    /// Sets the proxy URL. An empty value clears the proxy; a malformed one
    /// is rejected (nothing is written).
    pub fn set_proxy_url(&self, url: &str) -> Result<AppSettings, UiError> {
        let url = url.trim();
        // Store the normalized form, so `proxy_url()` and the file agree.
        let normalized = if url.is_empty() {
            String::new()
        } else {
            parse_proxy_url(url).ok_or_else(|| {
                UiError::new("PROXY_INVALID", "expected socks5://host:port or host:port")
            })?
        };
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.proxy_url = normalized;
        self.persist(&current, cached)?;
        // An explicit proxy choice (including clearing it) resolves whatever
        // value a corrupt file may have held.
        self.proxy_unresolved
            .store(false, std::sync::atomic::Ordering::Relaxed);
        *self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some(proxy_blocks_network(&current.proxy_url));
        Ok(current)
    }

    /// The proxy Telegram connections dial through, ready for
    /// `ConnectionParams`: `socks5://host:port` or empty.
    pub fn proxy_url(&self) -> String {
        parse_proxy_url(&self.get().proxy_url).unwrap_or_default()
    }

    /// Sets custom MTProto `initConnection` fingerprint strings (empty clears
    /// back to defaults). Values are trimmed and clamped to 128 characters.
    pub fn set_device_fingerprint(
        &self,
        device_model: &str,
        system_version: &str,
        app_version: &str,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.device_model = sanitize_fingerprint(device_model);
        current.system_version = sanitize_fingerprint(system_version);
        current.app_version = sanitize_fingerprint(app_version);
        self.persist(&current, cached)?;
        Ok(current)
    }

    fn persist(
        &self,
        current: &AppSettings,
        mut cached: std::sync::MutexGuard<'_, Option<AppSettings>>,
    ) -> Result<(), UiError> {
        save(&self.path, current, &*self.slot_lock())?;
        *cached = Some(current.clone());
        // A valid replacement file is an explicit recovery — but only if the
        // proxy itself is usable. Re-saving an invalid proxy (any unrelated
        // toggle) must NOT lift the fail-closed block, or the next connect
        // dials direct behind the user's back (final-accept #1).
        *self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some(proxy_blocks_network(&current.proxy_url) || {
                // A corrupted file whose proxy was unreadable keeps the block
                // until the user names a proxy explicitly.
                self.proxy_unresolved
                    .load(std::sync::atomic::Ordering::Relaxed)
            });
        Ok(())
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
        // Lock order cached → active_slot (same as persist): hold cached
        // ACROSS the slot acquisition and read the snapshot under it, so a
        // concurrent set() cannot persist between the snapshot and the save
        // (lost toggle) and the order never inverts (ABBA deadlock).
        let mut cached = self.lock();
        let current = self.ensure_loaded_locked(&mut cached);
        let unresolved = self
            .proxy_unresolved
            .load(std::sync::atomic::Ordering::Relaxed);
        let mut remembered = self.slot_lock();
        if unresolved {
            *remembered = Some(slot.to_owned());
            return;
        }
        if save(&self.path, &current, &Some(slot.to_owned())).is_ok() {
            *remembered = Some(slot.to_owned());
            // Same recovery rule as persist: an invalid proxy keeps the block
            // even though the file was just rewritten (final-accept #1).
            *self
                .unavailable
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                Some(proxy_blocks_network(&current.proxy_url) || unresolved);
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

pub fn sanitize_fingerprint(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().chars().take(128).collect()
}

/// Normalizes a user-typed proxy into `socks5://[user:pass@]host:port`.
/// Accepts a bare `host:port` too (socks5 is the only scheme the client
/// speaks); `None` when the shape is wrong.
fn parse_proxy_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let rest = raw
        .strip_prefix("socks5://")
        .or_else(|| raw.strip_prefix("socks5h://"))
        .unwrap_or(raw);
    // Optional credentials, then host:port with no path.
    let (credentials, rest) = match rest.rsplit_once('@') {
        // Only when it looks like user:pass or user (no colons in the host
        // part that could be mistaken for credentials).
        Some((user, host)) if !user.contains(']') && host.contains(':') => {
            // A raw URL-breaking character would make grammers' own Url parse
            // fail later, after `set_proxy_url` already said Ok.
            if user.is_empty()
                || user.chars().any(|c| {
                    c.is_whitespace() || matches!(c, '/' | '?' | '#' | '[' | ']' | '@')
                })
            {
                return None;
            }
            (format!("{user}@"), host)
        }
        _ => (String::new(), rest),
    };
    let (host, port) = rest.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    if host.starts_with('[') {
        // A bracketed IPv6 literal must be a real address.
        let inner = host.strip_prefix('[')?.strip_suffix(']')?;
        inner.parse::<std::net::Ipv6Addr>().ok()?;
    } else if host.chars().any(|c| {
        // A bare IPv6 has several colons and must be bracketed; the rest would
        // break the URL grammers builds.
        c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@' | '[' | ']' | ':')
    }) {
        return None;
    }
    Some(format!("socks5://{credentials}{host}:{port}"))
}

/// Whether a persisted proxy string must keep the network blocked: it is
/// present but not a usable socks5 address. An empty proxy is a deliberate
/// direct connection and does not block.
fn proxy_blocks_network(raw: &str) -> bool {
    !raw.trim().is_empty() && parse_proxy_url(raw).is_none()
}

/// Tolerates unknown fields so an older binary still opens a newer file.
/// A MISSING file is a first run (normal defaults); a CORRUPT or UNREADABLE
/// file fails CLOSED — privacy and preservation switches turn ON and
/// `network_allowed()` becomes false, so the app cannot dial direct.
fn load(path: &Path) -> SettingsFile {
    load_with_status(path).0
}

/// Whether a corrupt file's raw text still names a non-empty proxy. The value
/// itself is unknowable; the block stays until `set_proxy_url` resolves it.
fn raw_mentions_proxy(raw: &[u8]) -> bool {
    let text = String::from_utf8_lossy(raw);
    let Some(at) = text.find("\"proxyUrl\"") else {
        return false;
    };
    let tail = text[at + "\"proxyUrl\"".len()..].trim_start();
    let Some(tail) = tail.strip_prefix(':') else {
        return false;
    };
    let tail = tail.trim_start();
    !(tail.is_empty() || tail.starts_with("\"\""))
}

fn load_with_status(path: &Path) -> (SettingsFile, bool, bool) {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (SettingsFile::default(), false, false);
        }
        Err(err) => {
            tracing::warn!("settings.json cannot be read ({err}); failing closed");
            return (fail_closed_file(), true, false);
        }
    };
    match serde_json::from_slice::<SettingsFile>(&raw) {
        Ok(file) => {
            // Syntactically valid JSON can still carry a semantically invalid
            // proxy. Silently dropping it would dial direct behind the user's
            // back (B12), so treat it like a corrupt file and fail closed.
            if proxy_blocks_network(&file.values.proxy_url) {
                tracing::warn!("settings.json has an invalid proxyUrl; failing closed");
                // Keep the user's recoverable switches; only block the network.
                // Replacing them with fail-closed defaults would let a later
                // toggle persist privacy=on and silently clear the proxy (F-3).
                (file, true, false)
            } else {
                (file, false, false)
            }
        }
        Err(err) => {
            tracing::warn!("settings.json is corrupt ({err}); failing closed (privacy on)");
            (fail_closed_file(), true, raw_mentions_proxy(&raw))
        }
    }
}

fn fail_closed_file() -> SettingsFile {
    SettingsFile {
        values: AppSettings {
            ghost_read: true,
            ghost_typing: true,
            ghost_online: true,
            save_deleted: true,
            save_ttl: true,
            cache_removed_chats: true,
            ..AppSettings::default()
        },
        active_slot: None,
    }
}

fn save(path: &Path, values: &AppSettings, active_slot: &Option<String>) -> Result<(), UiError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = SettingsFile {
        values: values.clone(),
        active_slot: active_slot.clone(),
    };
    let raw = serde_json::to_vec_pretty(&file).map_err(UiError::internal)?;
    // Atomic replace keeps a crash from truncating the last good settings;
    // the helper also makes the file owner-only on Unix.
    crate::config::write_private_json(path, &raw)?;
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
    fn privacy_defaults_off_display_defaults_on() {
        let settings = Settings::new(dir("defaults"));
        let fresh = settings.get();
        assert!(settings.network_allowed(), "a missing file is a normal first run");
        assert!(!fresh.ghost_read);
        assert!(!fresh.ghost_typing);
        assert!(!fresh.ghost_online);
        assert!(!fresh.save_deleted);
        assert!(!fresh.save_ttl);
        assert!(!fresh.cache_removed_chats);
        assert!(!fresh.unlimited_pins);
        assert!(!fresh.lazy_accounts, "lazy accounts are opt-in: off keeps every account live");
        assert!(fresh.strip_tracking_on_open);
        assert!(fresh.strip_tracking_on_paste);
        assert!(fresh.date_of_forwarded_msg);
        assert!(fresh.show_results_before_voting);
        assert!(fresh.show_seconds);
        assert_eq!(fresh.proxy_url, "");
    }

    #[test]
    fn corrupt_settings_fail_closed() {
        let dir = dir("corrupt");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"{ not json").unwrap();
        let s = Settings::new(dir.clone()).get();
        assert!(s.ghost_read && s.ghost_typing && s.ghost_online && s.save_deleted);
        assert!(s.save_ttl, "a broken file must not disarm TTL preservation");
        assert!(s.cache_removed_chats, "a broken file must not disarm removed-chat retention");
        assert!(!Settings::new(dir.clone()).network_allowed(), "corrupt settings forbid direct dialing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unreadable_settings_also_fail_closed() {
        let dir = dir("unreadable");
        let _ = std::fs::remove_dir_all(&dir);
        // `settings.json` is a directory, so fs::read fails on every OS.
        std::fs::create_dir_all(dir.join(FILE_NAME)).unwrap();
        let s = Settings::new(dir.clone()).get();
        assert!(s.ghost_read && s.save_deleted && s.save_ttl && s.cache_removed_chats);
        assert!(!Settings::new(dir.clone()).network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repairing_corrupt_settings_allows_network_again() {
        let dir = dir("repair");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"truncated").unwrap();
        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        settings.set("ghost_read", true).expect("write a valid replacement file");
        assert!(settings.network_allowed(), "a successfully persisted valid file lifts the block");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_older_file_keeps_its_values_and_gains_the_new_defaults() {
        let dir = dir("upgrade");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // A pre-wave-D file: six privacy keys, none of the new ones.
        std::fs::write(
            dir.join(FILE_NAME),
            r#"{"ghostRead":true,"saveDeleted":true,"proxyUrl":"socks5://127.0.0.1:9050"}"#,
        )
        .unwrap();
        let settings = Settings::new(dir.clone());
        let loaded = settings.get();
        assert!(loaded.ghost_read, "the user's privacy choice survives");
        assert!(loaded.save_deleted);
        assert_eq!(loaded.proxy_url, "socks5://127.0.0.1:9050");
        assert!(loaded.show_seconds, "missing new keys take their defaults");
        assert!(loaded.strip_tracking_on_open);
        assert!(!loaded.unlimited_pins);
        assert!(!loaded.lazy_accounts, "an older file gains lazyAccounts off (full connect)");
        let _ = std::fs::remove_dir_all(&dir);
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

        // Ghost online accepts both spellings as well.
        let online = settings.set("ghostOnline", true).expect("camelCase key");
        assert!(online.ghost_online);

        // The chat-cache switch rides along in the same file.
        let cached_chats = settings.set("cacheRemovedChats", true).expect("camelCase key");
        assert!(cached_chats.cache_removed_chats);

        // Wave-D display switches accept both spellings too.
        let seconds = settings.set("showSeconds", false).expect("camelCase key");
        assert!(!seconds.show_seconds);
        let pins = settings.set("unlimited_pins", true).expect("snake_case key");
        assert!(pins.unlimited_pins);
        // Lazy accounts accept both spellings and persist like the rest.
        let lazy = settings.set("lazyAccounts", true).expect("camelCase key");
        assert!(lazy.lazy_accounts);
        assert!(Settings::new(dir.clone()).get().lazy_accounts, "the choice survives a reload");
        let lazy_off = settings.set("lazy_accounts", false).expect("snake_case key");
        assert!(!lazy_off.lazy_accounts);
        let tracking = settings.set("stripTrackingOnPaste", false).expect("camelCase key");
        assert!(!tracking.strip_tracking_on_paste);

        assert!(!reloaded.get().shred_before_delete);
        let shred = settings.set("shredBeforeDelete", true).expect("camelCase key");
        assert!(shred.shred_before_delete);
        assert!(Settings::new(dir.clone()).get().shred_before_delete);
        let shred_off = settings.set("shred_before_delete", false).expect("snake_case key");
        assert!(!shred_off.shred_before_delete);

        let err = settings.set("no_such_key", true).expect_err("unknown key");
        assert_eq!(err.code, "SETTING_UNKNOWN");

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proxy_url_rejects_shapes_grammers_cannot_parse() {
        for bad in [
            "::1:1080",             // bare IPv6 must be bracketed
            "user:p/ss@host:1080",  // a slash in the password breaks the URL
            "user:p#ss@host:1080",  // as does a fragment marker
            "host:0",               // no usable port
            "[::1]x:1080",          // malformed brackets
            "host/path:1080",
        ] {
            assert!(parse_proxy_url(bad).is_none(), "{bad} must be rejected");
        }
        assert_eq!(
            parse_proxy_url("[::1]:1080").as_deref(),
            Some("socks5://[::1]:1080")
        );
    }

    #[test]
    fn a_corrupt_file_with_a_proxy_stays_blocked_until_set_explicitly() {
        let dir = dir("corrupt-proxy");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Truncated JSON: unparseable, but the proxy was clearly configured.
        std::fs::write(
            dir.join(FILE_NAME),
            br#"{"ghostRead":true,"proxyUrl":"socks5://127.0.0.1:9050""#,
        )
        .unwrap();
        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        // An unrelated toggle must not silently dial direct.
        settings.set("ghost_read", true).unwrap();
        assert!(
            !settings.network_allowed(),
            "a toggle must not clear an unresolved proxy"
        );
        // Naming a proxy explicitly (even empty = direct) is the way out.
        settings.set_proxy_url("").unwrap();
        assert!(settings.network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proxy_url_validation_and_persistence() {
        let dir = dir("proxy");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        // Bare host:port is accepted and normalized to socks5://.
        let changed = settings.set_proxy_url(" 127.0.0.1:9050 ").expect("bare host:port");
        assert_eq!(changed.proxy_url, "socks5://127.0.0.1:9050");
        assert_eq!(settings.proxy_url(), "socks5://127.0.0.1:9050");

        // A full URL passes through unchanged (after trimming).
        settings.set_proxy_url("socks5://proxy.local:1080").unwrap();
        assert_eq!(settings.proxy_url(), "socks5://proxy.local:1080");

        // Credentials ride along (tokio-socks speaks user:pass).
        settings.set_proxy_url("user:secret@10.0.0.2:1080").unwrap();
        assert_eq!(settings.proxy_url(), "socks5://user:secret@10.0.0.2:1080");

        // Garbage is rejected with a stable code.
        for bad in ["127.0.0.1", "no-port", ":9050", "host:99999", "a b:1", "socks5://h:1/x"] {
            assert!(settings.set_proxy_url(bad).is_err(), "{bad} must be rejected");
        }

        // Empty clears the proxy, both in memory and on disk.
        settings.set_proxy_url("").unwrap();
        assert_eq!(settings.proxy_url(), "");
        Settings::new(dir.clone()).proxy_url();

        // The proxy survives a reload, and does not clobber the switches.
        settings.set_proxy_url("10.0.0.1:1080").unwrap();
        settings.set("ghost_read", true).unwrap();
        let reloaded = Settings::new(dir.clone());
        assert_eq!(reloaded.proxy_url(), "socks5://10.0.0.1:1080");
        assert!(reloaded.get().ghost_read);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_semantically_invalid_proxy_file_fails_closed() {
        let dir = dir("bad-proxy-file");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(FILE_NAME),
            r#"{"ghostRead":false,"saveDeleted":false,"proxyUrl":"garbage"}"#,
        )
        .unwrap();

        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed(), "an invalid proxy must not silently dial direct");
        // The user's recoverable switches survive; only the network is blocked.
        assert!(!settings.get().ghost_read);
        assert!(!settings.get().save_deleted);

        // A valid replacement is an explicit recovery and lifts the block
        // without clobbering the user's switches or silently clearing proxy.
        settings.set_proxy_url("127.0.0.1:9050").unwrap();
        assert!(settings.network_allowed());
        assert!(!settings.get().ghost_read);
        assert!(!settings.get().save_deleted);
        assert_eq!(settings.proxy_url(), "socks5://127.0.0.1:9050");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_proxy_block_survives_unrelated_writes() {
        // Final-accept #1: persist/set_active_slot used to clear the fail-closed
        // flag unconditionally, so ANY toggle or account switch lifted the block
        // while the invalid proxy stayed in the file → silent direct dial.
        let dir = dir("invalid-proxy-persist");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), r#"{"ghostRead":false,"proxyUrl":"garbage"}"#).unwrap();

        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        settings.set("show_seconds", false).unwrap();
        assert!(!settings.network_allowed(), "a toggle must not lift the invalid-proxy block");
        settings.set_active_slot("111");
        assert!(!settings.network_allowed(), "an account switch must not lift it either");

        // Only an explicit valid proxy (or clearing it) is a recovery.
        settings.set_proxy_url("127.0.0.1:9050").unwrap();
        assert!(settings.network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn device_fingerprint_trims_clamps_and_persists() {
        let dir = dir("fingerprint");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        let defaults = settings.get();
        assert_eq!(defaults.device_model, "");
        assert_eq!(defaults.system_version, "");
        assert_eq!(defaults.app_version, "");

        let long_model = "X".repeat(200);
        let updated = settings
            .set_device_fingerprint(&format!("  {long_model}  "), " Windows 11\n", " 5.10.0 ")
            .expect("valid fingerprint");
        assert_eq!(updated.device_model.chars().count(), 128);
        assert_eq!(updated.system_version, "Windows 11");
        assert_eq!(updated.app_version, "5.10.0");

        let reloaded = Settings::new(dir.clone()).get();
        assert_eq!(reloaded.device_model.chars().count(), 128);
        assert_eq!(reloaded.system_version, "Windows 11");
        assert_eq!(reloaded.app_version, "5.10.0");

        let cleared = settings.set_device_fingerprint("  ", "", "").unwrap();
        assert_eq!(cleared.device_model, "");
        assert_eq!(cleared.system_version, "");
        assert_eq!(cleared.app_version, "");

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
