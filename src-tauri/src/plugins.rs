//! Sandboxed JS plugin registry and script persistence under `<config_dir>/plugins`.
//!
//! Metadata lives in `registry.json` and plugin sources live individually in
//! `scripts/<id>.js`. Writes are atomic via `write_private_json`.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::config::write_private_json;
use crate::error::UiError;

const REGISTRY_FILE: &str = "registry.json";
const SCRIPTS_DIR: &str = "scripts";
const MAX_PLUGINS: usize = 64;
const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const MAX_BACKUP_BYTES: usize = 4 * 1024 * 1024;
const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;
const MAX_SETTING_VALUE_BYTES: usize = 16 * 1024;
const MAX_SETTING_KEY_CHARS: usize = 96;

fn validate_setting_value(value: &serde_json::Value) -> Result<(), UiError> {
    if serde_json::to_vec(value).map_err(UiError::internal)?.len() > MAX_SETTING_VALUE_BYTES {
        return Err(UiError::new(
            "PLUGIN_SETTING_LIMIT",
            "setting value exceeds size limit",
        ));
    }
    Ok(())
}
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

const DANGEROUS_PERMISSIONS: [&str; 3] = ["messages.read", "messages.send", "filters"];

const ALLOWED_BUILTINS: [&str; 0] = [];

fn is_allowed_builtin(id: &str) -> bool {
    ALLOWED_BUILTINS.contains(&id)
}

fn is_dangerous_permission(perm: &str) -> bool {
    DANGEROUS_PERMISSIONS.contains(&perm)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RegistryMeta {
    id: String,
    #[serde(default)]
    script_rev: u64,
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
            script_rev: 0,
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

/// Derive the permission ceiling from the persisted source instead of trusting
/// the `permissions` field supplied over IPC or inside an imported backup.
/// Keep this in sync with `parsePluginManifest` in the frontend: the source
/// manifest is a declaration, while grants are still committed separately by
/// `set_grants` after the user approves them.
fn permissions_from_source(source: &str) -> Vec<String> {
    let declared_text = Regex::new(r"(?i)@permissions\s+([^\r\n*]+)")
        .expect("constant permissions regex")
        .captures(source)
        .and_then(|captures| captures.get(1).map(|m| m.as_str()))
        .or_else(|| {
            Regex::new(r"(?i)(?:const|let|var)\s+__permissions__\s*=\s*\[([^\]]*)\]")
                .expect("constant permissions array regex")
                .captures(source)
                .and_then(|captures| captures.get(1).map(|m| m.as_str()))
        });

    let declared: Vec<String> = declared_text
        .map(|raw| {
            raw.split(|c: char| c.is_whitespace() || ",;|".contains(c))
                .map(|token| token.trim_matches(['\'', '"']).trim().to_owned())
                .collect()
        })
        .unwrap_or_default();
    let mut permissions: HashSet<String> = sanitize_permissions(&declared).into_iter().collect();

    let has = |pattern: &str| {
        Regex::new(pattern)
            .expect("constant plugin capability regex")
            .is_match(source)
    };
    if has(r"\bonSendMessage\b|\bonComposerChange\b") {
        permissions.insert("messages.send".to_owned());
    }
    if has(r"\bonIncomingMessage\b|\bonNotification\b") {
        permissions.insert("messages.read".to_owned());
        permissions.insert("filters".to_owned());
    }
    if has(r"\bonRenderMessage\b|\bonProfileRender\b") {
        permissions.insert("messages.read".to_owned());
        permissions.insert("render".to_owned());
    }
    if has(r"\bregisterMenu\b|\bonMenuAction\b") {
        permissions.insert("menus".to_owned());
    }
    if has(r"\bgetSetting\b|\bsetSetting\b|\bcreateSettings\b") {
        permissions.insert("storage".to_owned());
    }
    if has(r"\bshowToast\b|\bcopyText\b|\bonLinkClick\b|\bonCopyText\b")
        || permissions.is_empty()
    {
        permissions.insert("ui".to_owned());
    }

    ALLOWED_PERMISSIONS
        .iter()
        .filter(|permission| permissions.contains(**permission))
        .map(|permission| (*permission).to_owned())
        .collect()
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

fn validate_source_id(id: &str, source: &str) -> Result<(), UiError> {
    let declared_id = Regex::new(r"(?i)@id\s+([^\r\n*]+)")
        .expect("constant plugin id regex")
        .captures(source)
        .and_then(|captures| captures.get(1).map(|m| m.as_str().trim().to_ascii_lowercase()))
        .or_else(|| {
            Regex::new(r#"(?i)(?:const|let|var)\s+__id__\s*=\s*["'`]([^"'`\r\n]+)["'`]"#)
                .expect("constant plugin id variable regex")
                .captures(source)
                .and_then(|captures| captures.get(1).map(|m| m.as_str().trim().to_ascii_lowercase()))
        });
    let declared_id = declared_id.ok_or_else(|| {
        UiError::new(
            "PLUGIN_ID_MISSING",
            "plugin source must declare an ID matching its registry entry",
        )
    })?;
    let declared_id = validate_plugin_id(&declared_id)?;
    if declared_id != id {
        return Err(UiError::new(
            "PLUGIN_ID_MISMATCH",
            "plugin source ID does not match the registry ID",
        ));
    }
    Ok(())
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

    fn script_path_for(&self, id: &str, rev: u64) -> PathBuf {
        if rev == 0 {
            self.scripts_dir().join(format!("{id}.js"))
        } else {
            self.scripts_dir().join(format!("{id}.v{rev}.js"))
        }
    }

    fn next_script_rev(old: u64) -> Result<u64, UiError> {
        let next = old.saturating_add(1);
        if next == old {
            return Err(UiError::new(
                "PLUGIN_REV_EXHAUSTED",
                "no unused script revision",
            ));
        }
        Ok(next)
    }

    fn read_registry_locked(&self) -> Result<RegistryFile, UiError> {
        let path = self.registry_path();
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() > MAX_REGISTRY_BYTES as u64 {
                return Err(UiError::new(
                    "PLUGIN_REGISTRY_TOO_LARGE",
                    "plugin registry exceeds size limit",
                ));
            }
        }
        match fs::read(&path) {
            Ok(bytes) => {
                let reg = serde_json::from_slice::<RegistryFile>(&bytes).map_err(|e| {
                    UiError::new("PLUGIN_STORE_CORRUPT", format!("corrupt plugin registry: {e}"))
                })?;
                if reg.plugins.len() > MAX_PLUGINS {
                    return Err(UiError::new(
                        "PLUGIN_REGISTRY_TOO_LARGE",
                        format!("too many plugins in registry (max {MAX_PLUGINS})"),
                    ));
                }
                let mut seen = HashSet::new();
                for meta in &reg.plugins {
                    let id = validate_plugin_id(&meta.id)
                        .map_err(|_| UiError::new("PLUGIN_STORE_CORRUPT", "invalid plugin id"))?;
                    if id != meta.id || !seen.insert(id) {
                        return Err(UiError::new(
                            "PLUGIN_STORE_CORRUPT",
                            "noncanonical or duplicate plugin id",
                        ));
                    }
                }
                Ok(reg)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(RegistryFile::default()),
            Err(err) => Err(err.into()),
        }
    }

    fn write_registry_locked(&self, reg: &RegistryFile) -> Result<(), UiError> {
        let raw = serde_json::to_vec_pretty(reg).map_err(UiError::internal)?;
        if raw.len() > MAX_REGISTRY_BYTES {
            return Err(UiError::new(
                "PLUGIN_REGISTRY_TOO_LARGE",
                "plugin registry exceeds size limit",
            ));
        }
        Ok(write_private_json(&self.registry_path(), &raw)?)
    }

    fn is_symlink_or_reparse(path: &std::path::Path) -> bool {
        fs::symlink_metadata(path).is_ok_and(|meta| crate::tg::is_link(&meta))
    }

    fn verify_scripts_dir_safe(&self) -> Result<(), UiError> {
        let dir = self.scripts_dir();
        if Self::is_symlink_or_reparse(&self.root_dir) || Self::is_symlink_or_reparse(&dir) {
            return Err(UiError::new(
                "PLUGIN_PATH_UNSAFE",
                "refusing to access symlinked plugin scripts directory",
            ));
        }
        Ok(())
    }

    fn write_script_locked(&self, id: &str, rev: u64, source: &str) -> Result<(), UiError> {
        self.verify_scripts_dir_safe()?;
        fs::create_dir_all(self.scripts_dir())?;
        self.verify_scripts_dir_safe()?;
        let path = self.script_path_for(id, rev);
        if Self::is_symlink_or_reparse(&path) {
            return Err(UiError::new(
                "PLUGIN_PATH_UNSAFE",
                "refusing to overwrite symlinked plugin script",
            ));
        }
        Ok(write_private_json(&path, source.as_bytes())?)
    }

    fn read_script_locked(&self, id: &str, rev: u64) -> (String, Option<String>) {
        use std::io::Read;
        if let Err(err) = self.verify_scripts_dir_safe() {
            return (String::new(), Some(err.message));
        }
        let path = self.script_path_for(id, rev);
        match fs::symlink_metadata(&path) {
            Ok(meta) if crate::tg::is_link(&meta) || !meta.is_file() => {
                return (
                    String::new(),
                    Some("refusing to read symlinked plugin script".to_owned()),
                );
            }
            Ok(_) => {}
            Err(err) => return (String::new(), Some(format!("missing script: {err}"))),
        }
        let file = match fs::File::open(&path) {
            Ok(f) => f,
            Err(err) => return (String::new(), Some(format!("missing script: {err}"))),
        };
        let mut buf = Vec::new();
        let limit = (MAX_SCRIPT_BYTES as u64).saturating_add(1);
        if let Err(err) = file.take(limit).read_to_end(&mut buf) {
            return (String::new(), Some(format!("missing script: {err}")));
        }
        if buf.len() > MAX_SCRIPT_BYTES {
            return (
                String::new(),
                Some(format!("script exceeds {MAX_SCRIPT_BYTES} byte limit")),
            );
        }
        match String::from_utf8(buf) {
            Ok(s) => (s, None),
            Err(err) => (String::new(), Some(format!("invalid UTF-8 script: {err}"))),
        }
    }

    fn to_record_locked(&self, meta: &RegistryMeta) -> PluginRecord {
        let (source, read_err) = self.read_script_locked(&meta.id, meta.script_rev);
        Self::record_from_script(meta, source, read_err)
    }

    fn record_from_script(
        meta: &RegistryMeta,
        source: String,
        read_err: Option<String>,
    ) -> PluginRecord {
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
        let _guard = self.lock.lock();
        let reg = self.read_registry_locked()?;
        Ok(self.snapshot_locked(&reg))
    }

    pub fn install(&self, input: PluginInstallInput) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(&input.id)?;
        validate_source(&input.source)?;
        validate_source_id(&id, &input.source)?;
        // `permissions` in PluginInstallInput is retained for IPC compatibility
        // but is untrusted. Only source-derived capabilities can become the
        // ceiling checked by set_grants.
        let permissions = permissions_from_source(&input.source);
        // Never trust installer-supplied builtin flag for arbitrary IDs.
        let is_builtin = input.builtin && is_allowed_builtin(&id);
        let name = clip_str(&input.name, 64, &id);
        let version = clip_str(&input.version, 24, "1.0.0");
        let author = clip_str(&input.author, 64, "Unknown");
        let description = clip_str(&input.description, 280, "");

        let _guard = self.lock.lock();
        let mut reg = self.read_registry_locked()?;

        let existing_idx = reg.plugins.iter().position(|p| p.id == id);
        if existing_idx.is_none() && reg.plugins.len() >= MAX_PLUGINS {
            return Err(UiError::new(
                "PLUGIN_LIMIT_REACHED",
                format!("cannot install more than {MAX_PLUGINS} plugins"),
            ));
        }

        let old_rev = existing_idx.map(|idx| reg.plugins[idx].script_rev);
        let new_rev = Self::next_script_rev(old_rev.unwrap_or(0))?;
        self.write_script_locked(&id, new_rev, &input.source)?;
        let now = current_unix_sec();
        let meta = if let Some(idx) = existing_idx {
            let entry = &mut reg.plugins[idx];
            // On update, keep ONLY the intersection of previously user-approved grants
            // with the newly declared permissions; never auto-grant newly declared ones.
            let retained_grants = sanitize_grants(&entry.granted_permissions, &permissions);
            entry.script_rev = new_rev;
            entry.name = name;
            entry.version = version;
            entry.author = author;
            entry.description = description;
            entry.enabled = input.enabled;
            entry.builtin = entry.builtin && is_allowed_builtin(&id);
            entry.permissions = permissions;
            entry.granted_permissions = retained_grants;
            entry.crash_strikes = 0;
            entry.last_error = None;
            entry.clone()
        } else {
            // Newly installed non-builtin plugins ALWAYS start with zero granted permissions.
            let entry = RegistryMeta {
                id: id.clone(),
                script_rev: new_rev,
                name,
                version,
                author,
                description,
                enabled: input.enabled,
                pinned: false,
                builtin: is_builtin,
                permissions,
                granted_permissions: Vec::new(),
                settings: serde_json::Map::new(),
                crash_strikes: 0,
                last_error: None,
                installed_at: now,
            };
            reg.plugins.push(entry.clone());
            entry
        };

        if let Err(err) = self.write_registry_locked(&reg) {
            let _ = fs::remove_file(self.script_path_for(&id, new_rev));
            return Err(err);
        }
        if let Some(rev) = old_rev {
            let _ = fs::remove_file(self.script_path_for(&id, rev));
        }
        Ok(Self::record_from_script(&meta, input.source, None))
    }

    pub fn toggle(&self, id: &str, enabled: bool) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock();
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
        let _guard = self.lock.lock();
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
        let _guard = self.lock.lock();
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Err(UiError::new("PLUGIN_NOT_FOUND", "plugin not found"));
        };
        let declared_set: HashSet<&str> = reg.plugins[idx]
            .permissions
            .iter()
            .map(String::as_str)
            .collect();
        let mut seen = HashSet::new();
        let mut validated = Vec::new();
        for raw in &grants {
            let perm = raw.trim();
            if perm.is_empty() {
                continue;
            }
            if !ALLOWED_PERMISSIONS.contains(&perm) {
                return Err(UiError::new(
                    "FORBIDDEN",
                    format!("unknown plugin permission: {perm}"),
                ));
            }
            if perm != "ui" && !declared_set.contains(perm) {
                return Err(UiError::new(
                    "FORBIDDEN",
                    format!("permission was not declared by plugin: {perm}"),
                ));
            }
            if reg.safe_mode && is_dangerous_permission(perm) {
                return Err(UiError::new(
                    "FORBIDDEN",
                    format!("cannot grant dangerous permission in safe mode: {perm}"),
                ));
            }
            if seen.insert(perm.to_owned()) {
                validated.push(perm.to_owned());
            }
        }
        reg.plugins[idx].granted_permissions = validated;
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
        let _guard = self.lock.lock();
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
        validate_setting_value(&value)?;
        reg.plugins[idx].settings.insert(clean_key.to_owned(), value);
        let updated = reg.plugins[idx].clone();
        self.write_registry_locked(&reg)?;
        Ok(self.to_record_locked(&updated))
    }

    pub fn reset_settings(&self, id: &str) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock();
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
        let _guard = self.lock.lock();
        let mut reg = self.read_registry_locked()?;
        let Some(idx) = reg.plugins.iter().position(|p| p.id == id) else {
            return Ok(false);
        };
        let removed = reg.plugins.remove(idx);
        self.write_registry_locked(&reg)?;
        if self.verify_scripts_dir_safe().is_ok() {
            let script_path = self.script_path_for(&id, removed.script_rev);
            if !Self::is_symlink_or_reparse(&script_path) {
                match fs::remove_file(script_path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        tracing::warn!(
                            plugin_id = %id,
                            rev = removed.script_rev,
                            ?err,
                            "plugin removed from registry, but deleting script file failed"
                        );
                    }
                }
            }
        }
        Ok(true)
    }

    pub fn set_safe_mode(&self, safe_mode: bool) -> Result<PluginRegistrySnapshot, UiError> {
        let _guard = self.lock.lock();
        let mut reg = self.read_registry_locked()?;
        reg.safe_mode = safe_mode;
        self.write_registry_locked(&reg)?;
        Ok(self.snapshot_locked(&reg))
    }

    pub fn record_strike(&self, id: &str, reason: &str) -> Result<PluginRecord, UiError> {
        let id = validate_plugin_id(id)?;
        let _guard = self.lock.lock();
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
        let _guard = self.lock.lock();
        let reg = self.read_registry_locked()?;
        let mut plugins = Vec::with_capacity(reg.plugins.len());
        for meta in &reg.plugins {
            let (source, read_err) = self.read_script_locked(&meta.id, meta.script_rev);
            if let Some(err) = read_err {
                return Err(UiError::new(
                    "PLUGIN_SCRIPT_READ_FAILED",
                    format!("{}: {err}", meta.id),
                ));
            }
            plugins.push(Self::record_from_script(meta, source, None));
        }
        let backup = PluginBackupFile {
            schema_version: 1,
            safe_mode: reg.safe_mode,
            plugins,
        };
        let raw = serde_json::to_string_pretty(&backup).map_err(UiError::internal)?;
        if raw.len() > MAX_BACKUP_BYTES {
            return Err(UiError::new(
                "PLUGIN_BACKUP_TOO_LARGE",
                "plugin backup exceeds size limit",
            ));
        }
        Ok(raw)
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
            validate_source_id(&id, &p.source)?;
            let mut clean_settings = serde_json::Map::new();
            for (key, value) in &p.settings {
                let clean_key = key.trim();
                if clean_key.is_empty() || clean_key.chars().count() > MAX_SETTING_KEY_CHARS {
                    return Err(UiError::new(
                        "PLUGIN_INVALID_SETTING",
                        "setting key must be 1..=96 characters",
                    ));
                }
                validate_setting_value(value)?;
                if clean_settings.insert(clean_key.to_owned(), value.clone()).is_some() {
                    return Err(UiError::new(
                        "PLUGIN_BACKUP_INVALID",
                        "duplicate setting key after trimming whitespace",
                    ));
                }
            }
            if clean_settings.len() > MAX_SETTINGS_PER_PLUGIN {
                return Err(UiError::new(
                    "PLUGIN_SETTING_LIMIT",
                    "plugin setting limit exceeded in backup",
                ));
            }
            // Backup metadata is untrusted. Re-derive permission declarations
            // from the script and require a fresh grant after restore.
            let permissions = permissions_from_source(&p.source);
            // Untrusted backups must never auto-grant dangerous permissions.
            let granted_permissions = Vec::new();
            let meta = RegistryMeta {
                id,
                name: clip_str(&p.name, 64, &p.id),
                version: clip_str(&p.version, 24, "1.0.0"),
                author: clip_str(&p.author, 64, "Unknown"),
                description: clip_str(&p.description, 280, ""),
                // Restored scripts are not executed until the user reviews and
                // enables them from the plugin manager.
                enabled: false,
                pinned: p.pinned,
                builtin: false,
                permissions,
                granted_permissions,
                settings: clean_settings,
                script_rev: 0,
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

        let _guard = self.lock.lock();
        let old_reg = self.read_registry_locked()?;
        let max_old_rev = old_reg.plugins.iter().map(|p| p.script_rev).max().unwrap_or(0);
        let mut new_reg = RegistryFile {
            // A backup may turn safety on, but it must not silently turn off a
            // locally enabled Safe Mode. The user can explicitly disable it in
            // the plugin manager after the restore.
            safe_mode: old_reg.safe_mode || backup.safe_mode,
            plugins: Vec::with_capacity(validated.len()),
        };
        let commit_res = (|| -> Result<(), UiError> {
            for (mut meta, source) in validated {
                meta.script_rev = Self::next_script_rev(max_old_rev)?;
                self.write_script_locked(&meta.id, meta.script_rev, &source)?;
                new_reg.plugins.push(meta);
            }
            self.write_registry_locked(&new_reg)
        })();

        if let Err(err) = commit_res {
            for staged in &new_reg.plugins {
                let _ = fs::remove_file(self.script_path_for(&staged.id, staged.script_rev));
            }
            return Err(err);
        }
        for old in &old_reg.plugins {
            let _ = fs::remove_file(self.script_path_for(&old.id, old.script_rev));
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
            "project_alpha_plugins_{label}_{}_{}",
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
            source: format!(
                "// @id {id}\n// @permissions ui, messages.send\nreturn {{ onSendMessage(ctx) {{ return {{ action: 'default' }}; }} }};"
            ),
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
        // Newly installed plugins must NEVER self-grant permissions via IPC.
        assert!(installed.granted_permissions.is_empty());
        let granted = store.set_grants("calc-one", vec!["ui".into(), "messages.send".into()]).unwrap();
        assert_eq!(granted.granted_permissions, vec!["ui", "messages.send"]);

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

        let mut mismatched_source_id = sample_input("registry-plugin");
        mismatched_source_id.source = "// @id source-plugin\nreturn {};".to_owned();
        let err = store.install(mismatched_source_id).unwrap_err();
        assert_eq!(err.code, "PLUGIN_ID_MISMATCH");

        let mut missing_source_id = sample_input("registry-plugin");
        missing_source_id.source = "return {};".to_owned();
        let err = store.install(missing_source_id).unwrap_err();
        assert_eq!(err.code, "PLUGIN_ID_MISSING");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_ceiling_is_derived_from_source_manifest_and_hooks() {
        assert_eq!(
            permissions_from_source("// @permissions ui\nreturn { onSendMessage() {} };"),
            vec!["ui", "messages.send"]
        );
        assert_eq!(
            permissions_from_source("const __permissions__ = ['menus']; return {};"),
            vec!["menus"]
        );
        assert_eq!(permissions_from_source("return {};"), vec!["ui"]);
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

    #[test]
    fn import_rejects_colliding_normalized_keys_before_replacing_installed_plugins() {
        let (dir, store) = temp_store("key_collision");
        store.install(sample_input("original")).unwrap();
        let before = store.export_backup().unwrap();
        let mut backup: PluginBackupFile = serde_json::from_str(&before).unwrap();
        let plugin = &mut backup.plugins[0];
        plugin.id = "replacement".to_owned();
        plugin.settings.insert("theme".into(), serde_json::json!(1));
        plugin.settings.insert(" theme ".into(), serde_json::json!(2));
        let result = store.import_backup(&serde_json::to_string(&backup).unwrap());
        let unchanged = store.export_backup().unwrap() == before;
        let _ = fs::remove_dir_all(&dir);
        assert!(result.is_err() && unchanged);
    }

    #[test]
    fn setting_limit_counts_json_quotes_and_escapes() {
        let mut s = "\n".repeat((MAX_SETTING_VALUE_BYTES - 2) / 2);
        assert!(validate_setting_value(&serde_json::Value::String(s.clone())).is_ok());
        s.push('x');
        assert!(validate_setting_value(&serde_json::Value::String(s)).is_err());
    }

    #[test]
    fn versioned_update_preserves_committed_script_and_grants_on_failure() {
        let (dir, store) = temp_store("versioned_update");
        let id = "sample";
        store.install(sample_input(id)).unwrap();
        store.set_grants(id, vec!["ui".into()]).unwrap();

        let mut update = sample_input(id);
        update.source = "// @id sample\nreturn { version: 2 };".into();
        update.granted_permissions = vec!["ui".into(), "messages.send".into()];
        let committed = store.install(update).unwrap();
        assert_eq!(committed.source, "// @id sample\nreturn { version: 2 };");
        assert_eq!(committed.granted_permissions, vec!["ui"]);
        assert!(!store.script_path_for(id, 1).exists());

        let mut reg = store.read_registry_locked().unwrap();
        assert_eq!(reg.plugins[0].script_rev, 2);
        let key = "padding";
        reg.plugins[0]
            .settings
            .insert(key.into(), serde_json::Value::String(String::new()));
        let padding = MAX_REGISTRY_BYTES - serde_json::to_vec_pretty(&reg).unwrap().len();
        reg.plugins[0]
            .settings
            .insert(key.into(), serde_json::Value::String("x".repeat(padding)));
        store.write_registry_locked(&reg).unwrap();
        let before = fs::read(store.registry_path()).unwrap();

        let mut rejected = sample_input(id);
        rejected.source = "// @id sample\nreturn { version: 3 };".into();
        rejected.description = "A slightly longer description to exceed MAX_REGISTRY_BYTES".into();
        rejected.granted_permissions = vec!["ui".into(), "messages.send".into()];
        assert!(store.install(rejected).is_err());

        assert_eq!(fs::read(store.registry_path()).unwrap(), before);
        let persisted = store.read_registry_locked().unwrap();
        let record = store.to_record_locked(&persisted.plugins[0]);
        assert_eq!(record.source, committed.source);
        assert_eq!(record.granted_permissions, committed.granted_permissions);
        assert!(!store.script_path_for(id, 3).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn install_rejects_self_granted_and_forged_builtin_and_set_grants_enforces_policy() {
        let (dir, store) = temp_store("perm_hardening");
        let mut forged = sample_input("evil-plugin");
        forged.builtin = true;
        forged.permissions = vec!["ui".into(), "messages.send".into()];
        forged.granted_permissions = vec!["ui".into(), "messages.send".into(), "messages.read".into()];

        let installed = store.install(forged).unwrap();
        assert!(!installed.builtin, "arbitrary IPC install must not forge builtin: true");
        assert!(
            installed.granted_permissions.is_empty(),
            "installer must not self-assign granted_permissions"
        );

        // Undeclared permission must fail with FORBIDDEN.
        assert_eq!(
            store.set_grants("evil-plugin", vec!["filters".into()]).unwrap_err().code,
            "FORBIDDEN"
        );
        // Unknown permission must fail with FORBIDDEN.
        assert_eq!(
            store.set_grants("evil-plugin", vec!["root.exec".into()]).unwrap_err().code,
            "FORBIDDEN"
        );

        // Safe mode blocks dangerous grants with FORBIDDEN.
        store.set_safe_mode(true).unwrap();
        assert_eq!(
            store.set_grants("evil-plugin", vec!["messages.send".into()]).unwrap_err().code,
            "FORBIDDEN"
        );
        // Non-dangerous ui grant still works in safe mode.
        let ui_only = store.set_grants("evil-plugin", vec!["ui".into()]).unwrap();
        assert_eq!(ui_only.granted_permissions, vec!["ui"]);

        // Updating with new declared permissions must not auto-grant them.
        let mut expanded = sample_input("evil-plugin");
        expanded.permissions = vec!["ui".into(), "messages.send".into(), "filters".into()];
        expanded.granted_permissions = vec!["ui".into(), "messages.send".into(), "filters".into()];
        let updated = store.install(expanded).unwrap();
        assert_eq!(updated.granted_permissions, vec!["ui"]);

        // Caller-supplied permission metadata cannot widen the source-derived
        // ceiling. A source with no sensitive hooks stays UI-only even if IPC
        // asks to declare and grant messages.send.
        let mut forged_ceiling = sample_input("forged-ceiling");
        forged_ceiling.source = "// @id forged-ceiling\nreturn {};".into();
        forged_ceiling.permissions = vec!["ui".into(), "messages.send".into()];
        forged_ceiling.granted_permissions = vec!["messages.send".into()];
        let ceiling = store.install(forged_ceiling).unwrap();
        assert_eq!(ceiling.permissions, vec!["ui"]);
        assert_eq!(
            store
                .set_grants("forged-ceiling", vec!["messages.send".into()])
                .unwrap_err()
                .code,
            "FORBIDDEN"
        );

        // Importing a backup resets granted_permissions to empty.
        let backup = serde_json::json!({
            "schemaVersion": 1,
            "safeMode": false,
            "plugins": [{
                "id": "backed-up",
                "name": "Backed Up",
                "version": "1.0.0",
                "author": "A",
                "description": "",
                "enabled": true,
                "pinned": false,
                "builtin": false,
                "permissions": ["ui", "messages.send"],
                "grantedPermissions": ["ui", "messages.send"],
                "settings": {},
                "crashStrikes": 0,
                "lastError": null,
                "source": "// @id backed-up\nreturn {};",
                "installedAt": 1
            }]
        });
        let imported = store.import_backup(&backup.to_string()).unwrap();
        let bp = imported.plugins.iter().find(|p| p.id == "backed-up").unwrap();
        assert!(!bp.enabled, "restored plugins require explicit re-enable");
        assert_eq!(bp.permissions, vec!["ui"]);
        assert!(bp.granted_permissions.is_empty());

        // Import cannot silently disable a locally active Safe Mode.
        store.set_safe_mode(true).unwrap();
        let restored_safe = store.import_backup(&backup.to_string()).unwrap();
        assert!(restored_safe.safe_mode);

        fs::remove_dir_all(dir).unwrap();
    }
}
