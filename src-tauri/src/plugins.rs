//! Sandboxed JS plugin registry and script persistence under `<config_dir>/plugins`.
//!
//! Metadata lives in `registry.json` and plugin sources live individually in
//! `scripts/<id>.js`. Writes are atomic via `write_private_json`.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::write_private_json;
use crate::error::UiError;

const REGISTRY_FILE: &str = "registry.json";
const SCRIPTS_DIR: &str = "scripts";
const MAX_PLUGINS: usize = 64;
const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const MAX_BACKUP_BYTES: usize = 4 * 1024 * 1024;
const MAX_SETTING_KEY_CHARS: usize = 96;
const MAX_SETTINGS_PER_PLUGIN: usize = 128;
const MAX_ERROR_CHARS: usize = 320;
const CRASH_STRIKE_LIMIT: u32 = 2;

const ALLOWED_PERMISSIONS: [&str; 7] = [
    "ui",
    "messages.read",
    "messages.send",
    "menus",
    "storage",
    "render",
    "filters",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RegistryMeta {
    id: String,
    name: String,
    version: String,
    author: String,
    description: String,
    enabled: bool,
    pinned: bool,
    builtin: bool,
    permissions: Vec<String>,
    granted_permissions: Vec<String>,
    settings: serde_json::Map<String, serde_json::Value>,
    crash_strikes: u32,
    last_error: Option<String>,
    installed_at: i64,
}

impl Default for RegistryMeta {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            version: "1.0.0".to_owned(),
            author: String::new(),
            description: String::new(),
            enabled: false,
            pinned: false,
            builtin: false,
            permissions: Vec::new(),
            granted_permissions: Vec::new(),
            settings: serde_json::Map::new(),
            crash_strikes: 0,
            last_error: None,
            installed_at: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RegistryFile {
    safe_mode: bool,
    plugins: Vec<RegistryMeta>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub enabled: bool,
    pub pinned: bool,
    pub builtin: bool,
    pub permissions: Vec<String>,
    pub granted_permissions: Vec<String>,
    #[ts(type = "Record<string, unknown>")]
    pub settings: serde_json::Map<String, serde_json::Value>,
    pub crash_strikes: u32,
    pub last_error: Option<String>,
    pub installed_at: i64,
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginRegistrySnapshot {
    pub safe_mode: bool,
    pub plugins: Vec<PluginRecord>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallInput {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub permissions: Vec<String>,
    pub granted_permissions: Vec<String>,
    pub source: String,
    pub enabled: bool,
    pub builtin: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginBackupFile {
    schema_version: u32,
    safe_mode: bool,
    plugins: Vec<PluginRecord>,
}

pub struct PluginStore {
    root_dir: PathBuf,
    lock: Mutex<()>,
}

fn current_unix_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

pub(crate) fn validate_plugin_id(id: &str) -> Result<String, UiError> {
    let trimmed = id.trim();
    if trimmed.len() < 2 || trimmed.len() > 48 {
        return Err(UiError::new(
            "PLUGIN_INVALID_ID",
            "plugin id must be 2..=48 characters",
        ));
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return Err(UiError::new("PLUGIN_INVALID_ID", "empty plugin id"));
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(UiError::new(
            "PLUGIN_INVALID_ID",
            "plugin id must start with a lowercase ASCII letter or digit",
        ));
    }
    if !chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
        return Err(UiError::new(
            "PLUGIN_INVALID_ID",
            "plugin id may contain only a-z, 0-9, '-' and '_'",
        ));
    }
    Ok(trimmed.to_owned())
}

fn sanitize_permissions(list: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in list {
        let perm = raw.trim();
        if ALLOWED_PERMISSIONS.contains(&perm) && seen.insert(perm.to_owned()) {
            out.push(perm.to_owned());
        }
    }
    out
}

fn sanitize_grants(requested: &[String], declared: &[String]) -> Vec<String> {
    let declared_set: HashSet<&str> = declared.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in requested {
        let perm = raw.trim();
        if perm == "ui" || (ALLOWED_PERMISSIONS.contains(&perm) && declared_set.contains(perm)) {
            if seen.insert(perm.to_owned()) {
                out.push(perm.to_owned());
            }
        }
    }
    out
}

fn validate_source(source: &str) -> Result<(), UiError> {
    if source.trim().is_empty() {
        return Err(UiError::new(
            "PLUGIN_EMPTY_SOURCE",
            "plugin source cannot be empty",
        ));
    }
    if source.len() > MAX_SCRIPT_BYTES {
        return Err(UiError::new(
            "PLUGIN_TOO_LARGE",
            format!("plugin source exceeds {} bytes limit", MAX_SCRIPT_BYTES),
        ));
    }
    Ok(())
}

fn clip_str(raw: &str, max_chars: usize, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_owned();
    }
    trimmed.chars().take(max_chars).collect()
}

impl PluginStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self {
            root_dir,
            lock: Mutex::new(()),
        }
    }

    fn registry_path(&self) -> PathBuf {
        self.root_dir.join(REGISTRY_FILE)
    }

    fn scripts_dir(&self) -> PathBuf {
        self.root_dir.join(SCRIPTS_DIR)
    }

    fn script_path(&self, id: &str) -> PathBuf {
        self.scripts_dir().join(format!("{id}.js"))
    }

    fn read_registry_locked(&self) -> Result<RegistryFile, UiError> {
        let path = self.registry_path();
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<RegistryFile>(&bytes)
                .map_err(|e| UiError::new("PLUGIN_STORE_CORRUPT", format!("corrupt plugin registry: {e}"))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(RegistryFile::default()),
            Err(err) => Err(err.into()),
        }
    }

    fn write_registry_locked(&self, reg: &RegistryFile) -> Result<(), UiError> {
        let raw = serde_json::to_vec_pretty(reg).map_err(UiError::internal)?;
        Ok(write_private_json(&self.registry_path(), &raw)?)
    }

    fn write_script_locked(&self, id: &str, source: &str) -> Result<(), UiError> {
        Ok(write_private_json(&self.script_path(id), source.as_bytes())?)
    }

    fn read_script_locked(&self, id: &str) -> (String, Option<String>) {
        match fs::read_to_string(self.script_path(id)) {
            Ok(s) => (s, None),
            Err(err) => (String::new(), Some(format!("missing script: {err}"))),
        }
    }

    fn to_record_locked(&self, meta: &RegistryMeta) -> PluginRecord {
        let (source, read_err) = self.read_script_locked(&meta.id);
        PluginRecord {
            id: meta.id.clone(),
            name: meta.name.clone(),
            version: meta.version.clone(),
            author: meta.author.clone(),
            description: meta.description.clone(),
            enabled: meta.enabled && read_err.is_none(),
            pinned: meta.pinned,
            builtin: meta.builtin,
            permissions: meta.permissions.clone(),
            granted_permissions: meta.granted_permissions.clone(),
            settings: meta.settings.clone(),
            crash_strikes: meta.crash_strikes,
            last_error: meta.last_error.clone().or(read_err),
            installed_at: meta.installed_at,
            source,
        }
    }

    fn snapshot_locked(&self, reg: &RegistryFile) -> PluginRegistrySnapshot {
        let plugins = reg.plugins.iter().map(|m| self.to_record_locked(m)).collect();
        PluginRegistrySnapshot {
            safe_mode: reg.safe_mode,
            plugins,
        }
    }

    pub fn list(&self) -> Result<PluginRegistrySnapshot, UiError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let reg = self.read_registry_locked()?;
        Ok(self.snapshot_locked(&reg))
    }

    pub fn install(&self, input: PluginInstallInput) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(&input.id)?;
        validate_source(&input.source)?;
        let permissions = sanitize_permissions(&input.permissions);
        let granted_permissions = sanitize_grants(&input.granted_permissions, &permissions);
        let name = clip_str(&input.name, 64, &id);
        let version = clip_str(&input.version, 24, "1.0.0");
        let author = clip_str(&input.author, 64, "Unknown");
        let description = clip_str(&input.description, 280, "");

        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;

        let existing_idx = reg.plugins.iter().position(|p| p.id == id);
        if existing_idx.is_none() && reg.plugins.len() >= MAX_PLUGINS {
            return Err(UiError::new(
                "PLUGIN_LIMIT_REACHED",
                format!("cannot install more than {MAX_PLUGINS} plugins"),
            ));
        }

        self.write_script_locked(&id, &input.source)?;
        let now = current_unix_sec();
        let meta = if let Some(idx) = existing_idx {
            let entry = &mut reg.plugins[idx];
            entry.name = name;
            entry.version = version;
            entry.author = author;
            entry.description = description;
            entry.enabled = input.enabled;
            entry.builtin = input.builtin;
            entry.permissions = permissions;
            entry.granted_permissions = granted_permissions;
            entry.crash_strikes = 0;
            entry.last_error = None;
            entry.clone()
        } else {
            let entry = RegistryMeta {
                id: id.clone(),
                name,
                version,
                author,
                description,
                enabled: input.enabled,
                pinned: false,
                builtin: input.builtin,
                permissions,
                granted_permissions,
                settings: serde_json::Map::new(),
                crash_strikes: 0,
                last_error: None,
                installed_at: now,
            };
            reg.plugins.push(entry.clone());
            entry
        };

        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&meta))
    }

    pub fn toggle(&self, id: &str, enabled: bool) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        if enabled {
            reg.plugins[idx].crash_strikes = 0;
            reg.plugins[idx].last_error = None;
        }
        reg.plugins[idx].enabled = enabled;
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn set_pinned(&self, id: &str, pinned: bool) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        reg.plugins[idx].pinned = pinned;
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn set_grants(&self, id: &str, grants: Vec<String>) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        let sanitized = sanitize_grants(&grants, &reg.plugins[idx].permissions);
        reg.plugins[idx].granted_permissions = sanitized;
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn set_setting(
        &self,
        id: &str,
        key: &str,
        value: serde_json::Value,
    ) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let clean_key = key.trim();
        if clean_key.is_empty() || clean_key.chars().count() > MAX_SETTING_KEY_CHARS {
            return Err(UiError::new(
                "PLUGIN_INVALID_SETTING",
                "setting key must be 1..=96 characters",
            ));
        }
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        if !reg.plugins[idx].settings.contains_key(clean_key)
            && reg.plugins[idx].settings.len() >= MAX_SETTINGS_PER_PLUGIN
        {
            return Err(UiError::new(
                "PLUGIN_SETTING_LIMIT",
                "plugin setting limit reached",
            ));
        }
        reg.plugins[idx].settings.insert(clean_key.to_owned(), value);
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn reset_settings(&self, id: &str) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        reg.plugins[idx].settings.clear();
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn remove(&self, id: &str) -> Result<bool, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let before = reg.plugins.len();
        reg.plugins.retain(|p| p.id != id);
        if reg.plugins.len() == before {
            return Ok(false);
        }
        self.write_registry_locked(&reg)?;
        match fs::remove_file(self.script_path(&id)) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        Ok(true)
    }

    pub fn set_safe_mode(&self, safe_mode: bool) -> Result<PluginRegistrySnapshot, UiError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        reg.safe_mode = safe_mode;
        self.write_registry_locked(&reg)?;
        Ok(self.snapshot_locked(&reg))
    }

    pub fn record_strike(&self, id: &str, reason: &str) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        let entry = &mut reg.plugins[idx];
        entry.crash_strikes = entry.crash_strikes.saturating_add(1);
        entry.last_error = Some(clip_str(reason, MAX_ERROR_CHARS, "plugin execution error"));
        if entry.crash_strikes >= CRASH_STRIKE_LIMIT {
            entry.enabled = false;
        }
        let updated = entry.clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn export_backup(&self) -> Result<String, UiError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let reg = self.read_registry_locked()?;
        let snap = self.snapshot_locked(&reg);
        let backup = PluginBackupFile {
            schema_version: 1,
            safe_mode: snap.safe_mode,
            plugins: snap.plugins,
        };
        serde_json::to_string_pretty(&backup).map_err(UiError::internal)
    }

    pub fn import_backup(&self, raw_json: &str) -> Result<PluginRegistrySnapshot, UiError> {
        if raw_json.len() > MAX_BACKUP_BYTES {
            return Err(UiError::new(
                "PLUGIN_BACKUP_TOO_LARGE",
                "plugin backup exceeds size limit",
            ));
        }
        let backup: PluginBackupFile = serde_json::from_str(raw_json)
            .map_err(|e| UiError::new("PLUGIN_BACKUP_INVALID", format!("invalid backup JSON: {e}")))?;
        if backup.schema_version != 1 {
            return Err(UiError::new(
                "PLUGIN_BACKUP_INVALID",
                "unsupported plugin backup schemaVersion",
            ));
        }
        if backup.plugins.len() > MAX_PLUGINS {
            return Err(UiError::new(
                "PLUGIN_LIMIT_REACHED",
                format!("backup exceeds {MAX_PLUGINS} plugins limit"),
            ));
        }

        let mut seen_ids = HashSet::new();
        let mut validated: Vec<(RegistryMeta, String)> = Vec::with_capacity(backup.plugins.len());
        for p in &backup.plugins {
            let id = validate_plugin_id(&p.id)?;
            if !seen_ids.insert(id.clone()) {
                return Err(UiError::new(
                    "PLUGIN_BACKUP_INVALID",
                    format!("duplicate plugin id in backup: {id}"),
                ));
            }
            validate_source(&p.source)?;
            if p.settings.len() > MAX_SETTINGS_PER_PLUGIN {
                return Err(UiError::new(
                    "PLUGIN_SETTING_LIMIT",
                    "plugin setting limit exceeded in backup",
                ));
            }
            let permissions = sanitize_permissions(&p.permissions);
            let granted_permissions = sanitize_grants(&p.granted_permissions, &permissions);
            let meta = RegistryMeta {
                id,
                name: clip_str(&p.name, 64, &p.id),
                version: clip_str(&p.version, 24, "1.0.0"),
                author: clip_str(&p.author, 64, "Unknown"),
                description: clip_str(&p.description, 280, ""),
                enabled: p.enabled,
                pinned: p.pinned,
                builtin: false,
                permissions,
                granted_permissions,
                settings: p.settings.clone(),
                crash_strikes: 0,
                last_error: None,
                installed_at: if p.installed_at > 0 {
                    p.installed_at
                } else {
                    current_unix_sec()
                },
            };
            validated.push((meta, p.source.clone()));
        }

        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let old_reg = self.read_registry_locked()?;
        let scripts_dir = self.scripts_dir();
        fs::create_dir_all(&scripts_dir)?;

        // Stage every validated script BEFORE touching any existing script or registry.json.
        let mut staged: Vec<(RegistryMeta, PathBuf, PathBuf)> = Vec::with_capacity(validated.len());
        let mut stage_err: Option<UiError> = None;
        for (meta, source) in validated {
            let final_path = self.script_path(&meta.id);
            let tmp_path = scripts_dir.join(format!("{}.js.import-tmp", meta.id));
            if let Err(err) = fs::write(&tmp_path, source.as_bytes()) {
                stage_err = Some(err.into());
                break;
            }
            staged.push((meta, tmp_path, final_path));
        }
        if let Some(err) = stage_err {
            for (_, tmp_path, _) in staged {
                let _ = fs::remove_file(tmp_path);
            }
            return Err(err);
        }

        // Back up overwritten scripts so any failure during commit rolls everything back cleanly.
        let mut backups: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut promoted: Vec<PathBuf> = Vec::new();
        let mut new_reg = RegistryFile {
            safe_mode: backup.safe_mode,
            plugins: Vec::with_capacity(staged.len()),
        };
        let commit_res = (|| -> Result<(), UiError> {
            for (meta, tmp_path, final_path) in &staged {
                if final_path.is_file() {
                    let bak_path = scripts_dir.join(format!("{}.js.import-bak", meta.id));
                    fs::copy(final_path, &bak_path)?;
                    backups.push((final_path.clone(), bak_path));
                }
                if final_path.exists() {
                    let _ = fs::remove_file(final_path);
                }
                fs::rename(tmp_path, final_path)?;
                promoted.push(final_path.clone());
                new_reg.plugins.push(meta.clone());
            }
            self.write_registry_locked(&new_reg)?;
            Ok(())
        })();

        if let Err(err) = commit_res {
            for (_, tmp_path, _) in staged {
                let _ = fs::remove_file(tmp_path);
            }
            for p in promoted {
                let _ = fs::remove_file(p);
            }
            for (orig_path, bak_path) in backups {
                let _ = fs::rename(bak_path, orig_path);
            }
            return Err(err);
        }

        for (_, bak_path) in backups {
            let _ = fs::remove_file(bak_path);
        }
        let new_ids: HashSet<&str> = new_reg.plugins.iter().map(|m| m.id.as_str()).collect();
        for old in &old_reg.plugins {
            if !new_ids.contains(old.id.as_str()) {
                let _ = fs::remove_file(self.script_path(&old.id));
            }
        }
        Ok(self.snapshot_locked(&new_reg))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(label: &str) -> (PathBuf, PluginStore) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "kyus_plugins_{label}_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let store = PluginStore::new(dir.clone());
        (dir, store)
    }

    fn sample_input(id: &str) -> PluginInstallInput {
        PluginInstallInput {
            id: id.to_owned(),
            name: "Sample".to_owned(),
            version: "1.0.0".to_owned(),
            author: "Tester".to_owned(),
            description: "Test plugin".to_owned(),
            permissions: vec!["ui".into(), "messages.send".into(), "unknown".into()],
            granted_permissions: vec!["ui".into(), "messages.send".into(), "filters".into()],
            source: "return { onSendMessage(ctx) { return { action: 'default' }; } };".to_owned(),
            enabled: true,
            builtin: false,
        }
    }

    #[test]
    fn install_list_toggle_and_remove_round_trip() {
        let (dir, store) = temp_store("roundtrip");
        let installed = store.install(sample_input("calc-one")).unwrap();
        assert_eq!(installed.id, "calc-one");
        assert!(installed.enabled);
        assert_eq!(installed.permissions, vec!["ui", "messages.send"]);
        assert_eq!(installed.granted_permissions, vec!["ui", "messages.send"]);

        let snap = store.list().unwrap();
        assert_eq!(snap.plugins.len(), 1);
        assert_eq!(snap.plugins[0].source, sample_input("calc-one").source);

        let toggled = store.toggle("calc-one", false).unwrap();
        assert!(!toggled.enabled);

        let pinned = store.set_pinned("calc-one", true).unwrap();
        assert!(pinned.pinned);

        assert!(store.remove("calc-one").unwrap());
        assert!(!store.remove("calc-one").unwrap());
        assert!(store.list().unwrap().plugins.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_invalid_ids_and_oversized_source() {
        let (dir, store) = temp_store("validation");
        for bad_id in ["../evil", "a/b", "UpperCase", "x", "-start"] {
            let err = store.install(sample_input(bad_id)).unwrap_err();
            assert_eq!(err.code, "PLUGIN_INVALID_ID");
        }

        let mut big = sample_input("big-plugin");
        big.source = "a".repeat(MAX_SCRIPT_BYTES + 1);
        let err = store.install(big).unwrap_err();
        assert_eq!(err.code, "PLUGIN_TOO_LARGE");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_crash_strikes_auto_disable_and_safe_mode_persists() {
        let (dir, store) = temp_store("watchdog");
        store.install(sample_input("flaky-plugin")).unwrap();

        let s1 = store.record_strike("flaky-plugin", "timeout 450ms").unwrap();
        assert_eq!(s1.crash_strikes, 1);
        assert!(s1.enabled);
        assert_eq!(s1.last_error.as_deref(), Some("timeout 450ms"));

        let s2 = store.record_strike("flaky-plugin", "second crash").unwrap();
        assert_eq!(s2.crash_strikes, 2);
        assert!(!s2.enabled);

        let reenabled = store.toggle("flaky-plugin", true).unwrap();
        assert!(reenabled.enabled);
        assert_eq!(reenabled.crash_strikes, 0);
        assert!(reenabled.last_error.is_none());

        let safe = store.set_safe_mode(true).unwrap();
        assert!(safe.safe_mode);
        assert!(store.list().unwrap().safe_mode);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_and_backup_round_trip() {
        let (dir, store) = temp_store("backup");
        store.install(sample_input("alpha_1")).unwrap();
        let after_set = store
            .set_setting("alpha_1", "rules", serde_json::json!("foo\nbar"))
            .unwrap();
        assert_eq!(
            after_set.settings.get("rules"),
            Some(&serde_json::json!("foo\nbar"))
        );

        let raw_backup = store.export_backup().unwrap();
        assert!(store.remove("alpha_1").unwrap());
        assert!(store.list().unwrap().plugins.is_empty());

        let restored = store.import_backup(&raw_backup).unwrap();
        assert_eq!(restored.plugins.len(), 1);
        assert_eq!(
            restored.plugins[0].settings.get("rules"),
            Some(&serde_json::json!("foo\nbar"))
        );

        let cleared = store.reset_settings("alpha_1").unwrap();
        assert!(cleared.settings.is_empty());

        // Invalid backup must fail before removing existing installed plugins.
        let mut invalid_backup: PluginBackupFile = serde_json::from_str(&raw_backup).unwrap();
        invalid_backup.plugins[0].id = "../bad-id".to_owned();
        let bad_json = serde_json::to_string(&invalid_backup).unwrap();
        assert!(store.import_backup(&bad_json).is_err());
        let intact = store.list().unwrap();
        assert_eq!(intact.plugins.len(), 1);
        assert_eq!(intact.plugins[0].id, "alpha_1");

        let _ = fs::remove_dir_all(&dir);
    }
}
