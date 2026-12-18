//! User-supplied Telegram API keys, kept in a local config file.
//!
//! Public Telegram Desktop keys are embedded for the default QR login. A user
//! can optionally replace them with their own from <https://my.telegram.org>.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const FILE_NAME: &str = "config.json";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeys {
    pub api_id: i32,
    pub api_hash: String,
}

impl ApiKeys {
    /// Checks the shape of the keys; whether Telegram accepts them is only
    /// known once the first login request is made.
    pub fn parse(api_id: i32, api_hash: &str) -> Option<Self> {
        let api_hash = api_hash.trim().to_ascii_lowercase();
        let hash_ok = api_hash.len() == 32 && api_hash.bytes().all(|b| b.is_ascii_hexdigit());
        (api_id > 0 && hash_ok).then_some(Self { api_id, api_hash })
    }
}

#[derive(Default, Deserialize)]
struct ConfigFile {
    #[serde(default, deserialize_with = "present")]
    api_id: Option<i32>,
    #[serde(default, deserialize_with = "present")]
    api_hash: Option<String>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

#[derive(Clone, PartialEq, Eq)]
pub enum LoadedKeys {
    Found(ApiKeys),
    Missing,
    Corrupt,
}

/// Inspects `config.json`, distinguishing "absent" from "unreadable or corrupt"
/// so a broken custom config does not silently swap the user's API keys for the
/// built-in Telegram Desktop ones.
pub fn load_keys_status(dir: &Path) -> LoadedKeys {
    const MAX_CONFIG_BYTES: u64 = 64 * 1024;
    let cfg_path = path(dir);
    if let Ok(meta) = fs::symlink_metadata(&cfg_path) {
        if meta.file_type().is_symlink() && fs::metadata(&cfg_path).is_err() {
            tracing::warn!("config.json is a dangling symlink; refusing built-in key fallback");
            return LoadedKeys::Corrupt;
        }
    }
    let file = match fs::File::open(&cfg_path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return LoadedKeys::Missing,
        Err(err) => {
            tracing::warn!("config.json cannot be read ({err}); refusing built-in key fallback");
            return LoadedKeys::Corrupt;
        }
    };
    let mut raw = Vec::new();
    let mut limited = std::io::Read::take(file, MAX_CONFIG_BYTES + 1);
    if let Err(err) = std::io::Read::read_to_end(&mut limited, &mut raw) {
        tracing::warn!("config.json cannot be read ({err}); refusing built-in key fallback");
        return LoadedKeys::Corrupt;
    }
    if raw.len() as u64 > MAX_CONFIG_BYTES {
        tracing::warn!("config.json exceeds {MAX_CONFIG_BYTES} bytes; refusing built-in key fallback");
        return LoadedKeys::Corrupt;
    }
    let value: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(err) => {
            tracing::warn!("config.json is corrupt ({err}); refusing built-in key fallback");
            return LoadedKeys::Corrupt;
        }
    };
    if !value.is_object() {
        tracing::warn!("config.json is not a JSON object; refusing built-in key fallback");
        return LoadedKeys::Corrupt;
    }
    let file: ConfigFile = match serde_json::from_value(value) {
        Ok(file) => file,
        Err(err) => {
            tracing::warn!("config.json is corrupt ({err}); refusing built-in key fallback");
            return LoadedKeys::Corrupt;
        }
    };
    match (file.api_id, file.api_hash) {
        (None, None) => LoadedKeys::Missing,
        (Some(id), Some(hash)) => ApiKeys::parse(id, &hash)
            .map_or(LoadedKeys::Corrupt, LoadedKeys::Found),
        _ => LoadedKeys::Corrupt,
    }
}

#[cfg(test)]
#[test]
fn partial_key_pairs_are_corrupt() {
    let dir = std::env::temp_dir().join(format!(
        "project_alpha-partial-keys-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    fs::create_dir(&dir).unwrap();
    for raw in [
        r#"{"api_id":2040}"#,
        r#"{"api_hash":"b18441a1ff607e10a989891a5462e627"}"#,
        r#"{"api_id":null}"#,
    ] {
        fs::write(path(&dir), raw).unwrap();
        assert!(matches!(load_keys_status(&dir), LoadedKeys::Corrupt), "{raw}");
    }
    fs::write(path(&dir), "{}").unwrap();
    assert!(matches!(load_keys_status(&dir), LoadedKeys::Missing));
    fs::remove_dir_all(dir).unwrap();
}

/// Returns the user's saved keys when present and valid.
pub fn load_keys(dir: &Path) -> Option<ApiKeys> {
    match load_keys_status(dir) {
        LoadedKeys::Found(keys) => Some(keys),
        LoadedKeys::Missing | LoadedKeys::Corrupt => None,
    }
}

/// Built-in keys used when the user has not supplied their own. These are the
/// public Telegram Desktop keys (api_id 2040 / hash b18441a1…), the canonical
/// open-source client pair. Telegram can still refuse a published pair on a
/// given account (API_ID_INVALID / API_ID_PUBLISHED_FLOOD); the login screen
/// then offers the user's own keys from my.telegram.org.
pub const DEFAULT_API_ID: i32 = 2040;
pub const DEFAULT_API_HASH: &str = "b18441a1ff607e10a989891a5462e627";

pub fn default_keys() -> ApiKeys {
    ApiKeys {
        api_id: DEFAULT_API_ID,
        api_hash: DEFAULT_API_HASH.to_owned(),
    }
}

/// Writes a small private JSON file without exposing a partially written
/// document on crash. The temporary file lives beside the destination, is
/// flushed to disk and atomically replaces it; on Unix it is owner-only from
/// the moment it is created (no chmod window).
pub fn write_private_json(path: &Path, raw: &[u8]) -> io::Result<()> {
    use std::io::Write;

    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    fs::create_dir_all(parent)?;
    restrict_dir_to_owner(parent)?;

    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file_name = path.file_name().unwrap_or_default().to_string_lossy();
    let temp = parent.join(format!(".{file_name}.{}.{nonce}.{seq}.tmp", std::process::id()));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(raw)?;
        file.flush()?;
        file.sync_all()?;
        replace_file(&temp, path)?;
        #[cfg(unix)]
        sync_parent_dir(parent)?;
        restrict_to_owner(path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(unix)]
fn sync_parent_dir(dir: &Path) -> io::Result<()> {
    let dir = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
    fs::File::open(dir)?.sync_all()
}

#[cfg(not(windows))]
pub(crate) fn replace_file(temp: &Path, path: &Path) -> io::Result<()> {
    fs::rename(temp, path)
}

#[cfg(windows)]
pub(crate) fn replace_file(temp: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let existing: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // The replacement itself, not just the temp contents, is written through.
    let ok = unsafe {
        MoveFileExW(
            existing.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn restrict_dir_to_owner(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn restrict_dir_to_owner(_path: &Path) -> io::Result<()> {
    Ok(())
}

pub fn save_keys(dir: &Path, keys: &ApiKeys) -> io::Result<()> {
    let raw = serde_json::to_vec_pretty(keys).map_err(io::Error::other)?;
    write_private_json(&path(dir), &raw)
}

pub fn clear_keys(dir: &Path) -> io::Result<()> {
    match fs::remove_file(path(dir)) {
        Ok(()) => {
            #[cfg(unix)]
            sync_parent_dir(dir)?;
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(unix)]
fn restrict_to_owner(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

// On Windows the per-user app data directory is already private to the account.
#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_validates_shape() {
        let hash = "0123456789abcdef0123456789ABCDEF";
        let keys = ApiKeys::parse(12345, &format!("  {hash} ")).expect("valid keys");
        assert_eq!(keys.api_hash, hash.to_ascii_lowercase());

        assert!(ApiKeys::parse(0, hash).is_none());
        assert!(ApiKeys::parse(-1, hash).is_none());
        assert!(ApiKeys::parse(1, "abc").is_none());
        assert!(ApiKeys::parse(1, "z123456789abcdef0123456789abcdef").is_none());
    }

    #[test]
    fn private_json_replaces_existing_file_and_cleans_temp() {
        let dir = std::env::temp_dir().join(format!("project_alpha-private-json-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        write_private_json(&path, br#"{"first":true}"#).unwrap();
        write_private_json(&path, br#"{"second":true}"#).unwrap();
        assert_eq!(fs::read(&path).unwrap(), br#"{"second":true}"#);
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| {
                let name = entry.unwrap().file_name();
                (name != "settings.json").then_some(name)
            })
            .collect();
        assert!(leftovers.is_empty(), "no temporary files survive replacement: {leftovers:?}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_load_clear_roundtrip() {
        let dir = std::env::temp_dir().join(format!("project_alpha-config-test-{}", std::process::id()));
        let keys = ApiKeys::parse(42, "0123456789abcdef0123456789abcdef").unwrap();

        assert!(load_keys(&dir).is_none());
        save_keys(&dir, &keys).unwrap();
        assert!(load_keys(&dir) == Some(keys));
        clear_keys(&dir).unwrap();
        assert!(load_keys(&dir).is_none());
        clear_keys(&dir).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn webview_args_cap_memory_and_trim_processes() {
        let conf = include_str!("../tauri.conf.json");
        assert!(conf.contains("--js-flags=--max-old-space-size="), "V8 heap cap");
        assert!(conf.contains("--renderer-process-limit=1"), "single renderer");
        assert!(conf.contains("BackForwardCache"), "disable back/forward cache");
        assert!(conf.contains("NetworkServiceInProcess"), "fold network service");
    }
}
