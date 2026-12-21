use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::config::{self, ApiKeys, LoadedKeys};
use crate::error::UiError;

pub const LEGACY_APP_ID: &str = "app.kyus.desktop";
pub const LEGACY_APP_IDS: [(&str, &str); 1] = [
    (LEGACY_APP_ID, ".legacy_profile_migrated_kyus"),
];
#[cfg(test)]
const MARKER_FILE: &str = ".legacy_profile_migrated";
const MARKER_VERSION: &str = "4";
const EXCLUDED_SLOTS_FILE: &str = ".migration_excluded_slots.json";
const FLAT_MIGRATED_MARKER: &str = ".legacy_flat_migrated";
const TARGET_DB: &str = "project_alpha.db";
const ALL_DB_NAMES: [&str; 3] = ["project_alpha.db", "kyus.db", "session.sqlite3"];
const CONFIG_FILES: [&str; 4] = ["config.json", "keys.json", "settings.json", "security.json"];

#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    pub migrated_slots: Vec<String>,
    pub skipped_existing_slots: Vec<String>,
    pub copied_configs: Vec<String>,
    pub copied_flat_session: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SecurityHiddenOnly {
    hidden_slots: Vec<String>,
}

static EXCLUDED_SLOTS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn read_excluded_slots(config_dir: &Path) -> Result<HashSet<String>, UiError> {
    let path = config_dir.join(EXCLUDED_SLOTS_FILE);
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(err) => {
            return Err(UiError::new(
                "MIGRATION_EXCLUDED_UNREADABLE",
                format!("failed reading migration exclusions: {err}"),
            ));
        }
    };
    let slots: Vec<String> = serde_json::from_slice(&raw).map_err(|err| {
        UiError::new(
            "MIGRATION_EXCLUDED_CORRUPT",
            format!("corrupt migration exclusions file: {err}"),
        )
    })?;
    Ok(slots
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect())
}

/// Persists a slot name so legacy profile migration never re-imports a panic-wiped account.
pub fn exclude_slot_from_migration(config_dir: &Path, slot: &str) -> Result<(), UiError> {
    let clean = slot.trim();
    if clean.is_empty() {
        return Ok(());
    }
    let _guard = EXCLUDED_SLOTS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    fs::create_dir_all(config_dir)?;
    let mut set = read_excluded_slots(config_dir)?;
    if !set.insert(clean.to_owned()) {
        return Ok(());
    }
    let mut sorted: Vec<String> = set.into_iter().collect();
    sorted.sort();
    let payload = serde_json::to_vec_pretty(&sorted).map_err(UiError::internal)?;
    crate::config::write_private_json(&config_dir.join(EXCLUDED_SLOTS_FILE), &payload)?;
    Ok(())
}

fn sibling_dir(current: &Path, legacy_id: &str) -> Option<PathBuf> {
    let parent = current.parent()?;
    Some(parent.join(legacy_id))
}

fn is_db_artifact(file_name: &str) -> bool {
    for base in ALL_DB_NAMES {
        if file_name == base
            || file_name == format!("{base}-wal")
            || file_name == format!("{base}-shm")
            || file_name == format!("{base}-journal")
        {
            return true;
        }
    }
    false
}

fn copy_missing_dir_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with(".migrating-") || name_str.starts_with(".snap-") {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if file_type.is_dir() {
            copy_missing_dir_tree(&from, &to)?;
        } else if file_type.is_file() && !to.exists() {
            let _ = copy_if_missing(&from, &to)?;
        }
    }
    Ok(())
}

fn copy_missing_non_db_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if is_db_artifact(&name_str) || name_str.starts_with(".snap-") || name_str.starts_with(".migrating-") {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if file_type.is_dir() {
            copy_missing_non_db_tree(&from, &to)?;
        } else if file_type.is_file() && !to.exists() {
            let _ = copy_if_missing(&from, &to)?;
        }
    }
    Ok(())
}

fn find_db_in<'a>(dir: &Path, priority: &[&'a str]) -> Option<&'a str> {
    for &name in priority {
        if dir.join(name).is_file() {
            return Some(name);
        }
    }
    None
}

fn is_sqlite_file(path: &Path) -> bool {
    let mut magic = [0u8; 16];
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    f.read_exact(&mut magic).is_ok() && &magic == b"SQLite format 3\0"
}

fn rewrite_media_paths_conn(
    conn: &rusqlite::Connection,
    src_cache: &Path,
    dst_cache: &Path,
) -> rusqlite::Result<()> {
    if src_cache == dst_cache {
        return Ok(());
    }
    let has_messages: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages')",
        [],
        |row| row.get(0),
    )?;
    if !has_messages {
        return Ok(());
    }

    let mut pairs: Vec<(String, String)> = Vec::new();
    let src_native = src_cache
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_owned();
    let dst_native = dst_cache
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_owned();
    if !src_native.is_empty() && src_native != dst_native {
        pairs.push((src_native.clone(), dst_native.clone()));
    }
    let src_fwd = src_native.replace('\\', "/");
    let dst_fwd = dst_native.replace('\\', "/");
    if !src_fwd.is_empty() && src_fwd != src_native && src_fwd != dst_fwd {
        pairs.push((src_fwd, dst_fwd));
    }
    if pairs.is_empty() {
        return Ok(());
    }

    let tx = conn.unchecked_transaction()?;
    let has_path: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages')
                       WHERE name = 'media_path' COLLATE NOCASE)",
        [],
        |row| row.get(0),
    )?;
    if !has_path {
        return Ok(());
    }
    let rewrite_path = |path: &str| -> Option<String> {
        for (from, to) in &pairs {
            if let Some(rest) = path.strip_prefix(from.as_str()) {
                if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
                    return Some(format!("{to}{rest}"));
                }
            }
        }
        None
    };

    if let Ok(mut select) = tx.prepare(
        "SELECT rowid, media_path FROM messages WHERE media_path IS NOT NULL AND media_path != ''",
    ) {
        let rows = select.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        let mut updates = Vec::new();
        for row in rows {
            let (rowid, path) = row?;
            if let Some(next_path) = rewrite_path(&path) {
                updates.push((rowid, next_path));
            }
        }
        drop(select);
        for (rowid, next_path) in updates {
            tx.execute(
                "UPDATE messages SET media_path = ?1 WHERE rowid = ?2",
                rusqlite::params![next_path, rowid],
            )?;
        }
    } else {
        // WITHOUT ROWID messages tables key rows by (peer_id, id).
        let mut select = tx.prepare(
            "SELECT peer_id, id, media_path FROM messages WHERE media_path IS NOT NULL AND media_path != ''",
        )?;
        let rows = select.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
        })?;
        let mut updates = Vec::new();
        for row in rows {
            let (peer_id, id, path) = row?;
            if let Some(next_path) = rewrite_path(&path) {
                updates.push((peer_id, id, next_path));
            }
        }
        drop(select);
        for (peer_id, id, next_path) in updates {
            tx.execute(
                "UPDATE messages SET media_path = ?1 WHERE peer_id = ?2 AND id = ?3",
                rusqlite::params![next_path, peer_id, id],
            )?;
        }
    }
    tx.commit()
}

/// Copies `src_db` (+ `-wal` / `-shm`) into a temporary snapshot beside `dst_db`,
/// checkpoints WAL frames inside the temporary copy (never touching `src_db`),
/// rewrites cached `media_path` prefixes, and atomically publishes to `dst_db`.
fn snapshot_sqlite_db(
    src_db: &Path,
    dst_db: &Path,
    src_cache: &Path,
    dst_cache: &Path,
) -> Result<(), UiError> {
    let parent = dst_db
        .parent()
        .ok_or_else(|| UiError::internal("missing parent dir for db snapshot"))?;
    fs::create_dir_all(parent)?;

    if !is_sqlite_file(src_db) {
        fs::copy(src_db, dst_db)?;
        if let (Some(src_name), Some(dst_name)) = (
            src_db.file_name().and_then(|n| n.to_str()),
            dst_db.file_name().and_then(|n| n.to_str()),
        ) {
            if let Some(src_parent) = src_db.parent() {
                for suffix in ["-wal", "-shm"] {
                    let s = src_parent.join(format!("{src_name}{suffix}"));
                    let d = parent.join(format!("{dst_name}{suffix}"));
                    if s.is_file() && !d.exists() {
                        fs::copy(&s, &d)?;
                    }
                }
            }
        }
        return Ok(());
    }

    let snap = parent.join(format!(".snap-{}.db", std::process::id()));
    let snap_wal = parent.join(format!(".snap-{}.db-wal", std::process::id()));
    let snap_shm = parent.join(format!(".snap-{}.db-shm", std::process::id()));
    for p in [&snap, &snap_wal, &snap_shm] {
        let _ = fs::remove_file(p);
    }

    let mut header = [0u8; 16];
    let is_sqlite = fs::File::open(src_db)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut header))
        .is_ok()
        && &header == b"SQLite format 3\0";

    if is_sqlite {
        let rw_flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let ro_flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let src_conn = rusqlite::Connection::open_with_flags(src_db, rw_flags)
            .or_else(|_| rusqlite::Connection::open_with_flags(src_db, ro_flags))
            .map_err(UiError::internal)?;
        let _ = src_conn.busy_timeout(std::time::Duration::from_secs(5));
        let snap_str = snap.to_string_lossy().into_owned();
        if let Err(err) = src_conn.execute("VACUUM INTO ?1", [&snap_str]) {
            let _ = fs::remove_file(&snap);
            return Err(UiError::internal(err));
        }
        drop(src_conn);

        let rewrite_res = (|| -> Result<(), UiError> {
            let conn = rusqlite::Connection::open(&snap).map_err(UiError::internal)?;
            rewrite_media_paths_conn(&conn, src_cache, dst_cache).map_err(UiError::internal)
        })();
        if let Err(err) = rewrite_res {
            for p in [&snap, &snap_wal, &snap_shm] {
                let _ = fs::remove_file(p);
            }
            return Err(err);
        }
    } else {
        fs::copy(src_db, &snap)?;
    }

    let _ = fs::remove_file(&snap_wal);
    let _ = fs::remove_file(&snap_shm);
    if let Err(err) = fs::rename(&snap, dst_db) {
        let _ = fs::remove_file(&snap);
        return Err(err.into());
    }
    Ok(())
}

#[cfg(windows)]
fn publish_no_clobber_fallback(tmp: &Path, dst: &Path) -> std::io::Result<bool> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let src_wide: Vec<u16> = tmp
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: both pointers are valid null-terminated UTF-16 buffers alive across the call.
    // flags = 0 omits MOVEFILE_REPLACE_EXISTING so Windows refuses to overwrite an existing dst.
    let ok = unsafe { MoveFileExW(src_wide.as_ptr(), dst_wide.as_ptr(), 0) };
    if ok != 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    if matches!(
        err.raw_os_error().map(|c| c as u32),
        Some(ERROR_ALREADY_EXISTS | ERROR_FILE_EXISTS)
    ) {
        return Ok(false);
    }
    Err(err)
}

#[cfg(not(windows))]
fn publish_no_clobber_fallback(tmp: &Path, dst: &Path) -> std::io::Result<bool> {
    use std::ffi::CString;
    use std::io::{self, ErrorKind};
    use std::os::unix::ffi::OsStrExt;

    let src_c = CString::new(tmp.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(ErrorKind::InvalidInput, "interior NUL in source path"))?;
    let dst_c = CString::new(dst.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(ErrorKind::InvalidInput, "interior NUL in destination path"))?;

    #[cfg(target_os = "macos")]
    {
        const RENAME_EXCL: u32 = 0x0000_0004;
        unsafe extern "C" {
            fn renamex_np(
                from: *const core::ffi::c_char,
                to: *const core::ffi::c_char,
                flags: u32,
            ) -> core::ffi::c_int;
        }
        let rc = unsafe { renamex_np(src_c.as_ptr(), dst_c.as_ptr(), RENAME_EXCL) };
        if rc == 0 {
            return Ok(true);
        }
        let err = io::Error::last_os_error();
        if err.kind() == ErrorKind::AlreadyExists {
            return Ok(false);
        }
        return Err(err);
    }

    #[cfg(target_os = "linux")]
    {
        const AT_FDCWD: core::ffi::c_int = -100;
        const RENAME_NOREPLACE: core::ffi::c_uint = 1;
        unsafe extern "C" {
            fn renameat2(
                olddirfd: core::ffi::c_int,
                oldpath: *const core::ffi::c_char,
                newdirfd: core::ffi::c_int,
                newpath: *const core::ffi::c_char,
                flags: core::ffi::c_uint,
            ) -> core::ffi::c_int;
        }
        let rc = unsafe {
            renameat2(
                AT_FDCWD,
                src_c.as_ptr(),
                AT_FDCWD,
                dst_c.as_ptr(),
                RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            return Ok(true);
        }
        let err = io::Error::last_os_error();
        if err.kind() == ErrorKind::AlreadyExists {
            return Ok(false);
        }
        return Err(err);
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (src_c, dst_c);
        Err(io::Error::new(
            ErrorKind::Unsupported,
            "atomic no-clobber publish unsupported on this platform/filesystem",
        ))
    }
}

fn is_hard_link_unsupported(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(err.kind(), ErrorKind::Unsupported | ErrorKind::PermissionDenied) {
        return true;
    }
    // On Windows exFAT/FAT32, CreateHardLinkW returns ERROR_INVALID_FUNCTION (1).
    #[cfg(windows)]
    if err.raw_os_error() == Some(1) {
        return true;
    }
    false
}

fn copy_if_missing(src: &Path, dst: &Path) -> std::io::Result<bool> {
    use std::io::{self, ErrorKind};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let mut input = fs::File::open(src)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let (tmp, mut out) = loop {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = dst.with_file_name(format!(".migrating-config-{}-{id}", std::process::id()));
        match options.open(&tmp) {
            Ok(out) => break (tmp, out),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    let written = io::copy(&mut input, &mut out).and_then(|_| out.sync_all());
    drop(out);
    let published = written.and_then(|_| match fs::hard_link(&tmp, dst) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(e) if is_hard_link_unsupported(&e) => publish_no_clobber_fallback(&tmp, dst),
        Err(e) => Err(e),
    });
    let cleanup = match fs::remove_file(&tmp) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    };
    published.and_then(|copied| cleanup.map(|_| copied))
}

fn legacy_keys_json(config_dir: &Path) -> Result<Option<ApiKeys>, UiError> {
    let path = config_dir.join("keys.json");
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read(&path).map_err(|_| {
        UiError::new(
            "MIGRATION_KEYS_CONFLICT",
            "legacy keys.json cannot be read; refusing legacy profile migration",
        )
    })?;
    let val = serde_json::from_slice::<serde_json::Value>(&raw).map_err(|_| {
        UiError::new(
            "MIGRATION_KEYS_CONFLICT",
            "corrupt legacy keys.json; refusing legacy profile migration",
        )
    })?;
    let Some(obj) = val.as_object() else {
        return Err(UiError::new(
            "MIGRATION_KEYS_CONFLICT",
            "corrupt legacy keys.json; refusing legacy profile migration",
        ));
    };
    if !obj.contains_key("api_id") && !obj.contains_key("api_hash") {
        // Non-key auxiliary file (e.g. test/legacy metadata) — ignore for API key resolution.
        return Ok(None);
    }
    let id = obj
        .get("api_id")
        .and_then(|v| v.as_i64())
        .and_then(|v| i32::try_from(v).ok())
        .unwrap_or(0);
    let hash = obj.get("api_hash").and_then(|v| v.as_str()).unwrap_or("");
    ApiKeys::parse(id, hash)
        .map(Some)
        .ok_or_else(|| {
            UiError::new(
                "MIGRATION_KEYS_CONFLICT",
                "corrupt legacy keys.json; refusing legacy profile migration",
            )
        })
}

fn effective_keys(config_dir: &Path) -> Result<ApiKeys, UiError> {
    match config::load_keys_status(config_dir) {
        LoadedKeys::Found(k) => Ok(k),
        LoadedKeys::Missing => {
            if let Some(legacy) = legacy_keys_json(config_dir)? {
                return Ok(legacy);
            }
            Ok(config::default_keys())
        }
        LoadedKeys::Corrupt => Err(UiError::new(
            "MIGRATION_KEYS_CONFLICT",
            "corrupt API keys config; refusing legacy profile migration",
        )),
    }
}

fn read_hidden_slots(config_dir: &Path) -> Result<HashSet<String>, UiError> {
    let path = config_dir.join("security.json");
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(_) => {
            return Err(UiError::new(
                "MIGRATION_SECURITY_CONFLICT",
                "security.json cannot be read; refusing legacy profile migration",
            ));
        }
    };
    let parsed: SecurityHiddenOnly = serde_json::from_slice(&raw).map_err(|_| {
        UiError::new(
            "MIGRATION_SECURITY_CONFLICT",
            "security.json is corrupt; refusing legacy profile migration",
        )
    })?;
    Ok(parsed.hidden_slots.into_iter().collect())
}

fn migration_db(dirs: &[&Path]) -> Result<Option<std::path::PathBuf>, UiError> {
    for dir in dirs {
        let target = dir.join(TARGET_DB);
        if target.is_file() {
            return Ok(Some(target));
        }
        let legacy_found: Vec<PathBuf> = ["kyus.db", "session.sqlite3"]
            .into_iter()
            .map(|name| dir.join(name))
            .filter(|p| p.is_file())
            .collect();
        match legacy_found.len() {
            0 => {}
            1 => return Ok(Some(legacy_found.into_iter().next().unwrap())),
            _ => {
                return Err(UiError::new(
                    "MIGRATION_DB_CONFLICT",
                    "multiple legacy session databases exist; refusing to choose",
                ));
            }
        }
    }
    Ok(None)
}

fn dir_has_entries(dir: &Path) -> std::io::Result<bool> {
    if !dir.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_file() || (ft.is_dir() && dir_has_entries(&entry.path())?) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn slot_has_db(dir: &Path) -> Result<bool, UiError> {
    if !dir.is_dir() {
        return Ok(false);
    }
    Ok(migration_db(&[dir])?.is_some())
}

fn slot_has_payload(dir: &Path) -> Result<bool, UiError> {
    if !dir.is_dir() {
        return Ok(false);
    }
    if migration_db(&[dir])?.is_some() {
        return Ok(true);
    }
    Ok(dir_has_entries(dir)?)
}

/// Checks whether `accounts_dir` contains any actual SQLite session slot (#008).
/// Auxiliary-only directories (e.g. a stray `appearance.json` or `.local-only`)
/// do NOT count as existing sessions and must not block flat DB import.
fn dir_has_session_slots(accounts_dir: &Path) -> Result<bool, UiError> {
    if !accounts_dir.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(accounts_dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        if slot_has_db(&entry.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn destination_has_expected_sessions(
    src_data: &Path,
    dst_data: &Path,
    src_hidden: &HashSet<String>,
    dst_hidden: &HashSet<String>,
    excluded_slots: &HashSet<String>,
) -> Result<bool, UiError> {
    let src_accounts = src_data.join("accounts");
    let dst_accounts = dst_data.join("accounts");
    let mut found_src_db_slot = false;
    let mut any_visible_src_db_slot = false;
    if src_accounts.is_dir() {
        for entry in fs::read_dir(&src_accounts)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with('.') || !slot_has_db(&entry.path())? {
                continue;
            }
            found_src_db_slot = true;
            if excluded_slots.contains(&name)
                || (src_hidden.contains(&name) && !dst_hidden.contains(&name))
            {
                continue;
            }
            any_visible_src_db_slot = true;
            if !dst_accounts.join(&name).join(TARGET_DB).is_file() {
                return Ok(false);
            }
        }
    }
    if found_src_db_slot {
        return Ok(any_visible_src_db_slot || true);
    }
    if migration_db(&[src_data])?.is_some() {
        let flat_previously_migrated = dst_data.join(FLAT_MIGRATED_MARKER).is_file();
        return Ok((flat_previously_migrated && !excluded_slots.is_empty())
            || dst_data.join(TARGET_DB).is_file()
            || dir_has_session_slots(&dst_accounts)?);
    }
    // No source DB existed: never treat a marker as proof that future legacy DBs were migrated.
    Ok(false)
}

pub fn migrate_legacy_profile(
    config_dir: &Path,
    data_dir: &Path,
    cache_dir: &Path,
) -> Result<MigrationReport, UiError> {
    for (legacy_id, marker_name) in LEGACY_APP_IDS {
        let Some(src_config) = sibling_dir(config_dir, legacy_id) else {
            continue;
        };
        let Some(src_data) = sibling_dir(data_dir, legacy_id) else {
            continue;
        };
        let Some(src_cache) = sibling_dir(cache_dir, legacy_id) else {
            continue;
        };
        let data_exists = dir_has_entries(&src_data)
            .map_err(|e| UiError::new("MIGRATION_IO_ERROR", format!("failed inspecting {legacy_id} data: {e}")))?;
        let cfg_exists = dir_has_entries(&src_config)
            .map_err(|e| UiError::new("MIGRATION_IO_ERROR", format!("failed inspecting {legacy_id} config: {e}")))?;
        if !data_exists && !cfg_exists {
            continue;
        }
        // Stop at the newest populated legacy root: never fall through on error
        // (would swallow conflicts and shadow newer DBs with stale data) and never
        // merge an older root (would resurrect accounts/configs deleted in newer root).
        return migrate_from_roots_with_marker(
            &src_config,
            &src_data,
            &src_cache,
            config_dir,
            data_dir,
            cache_dir,
            marker_name,
        );
    }
    Ok(MigrationReport::default())
}

#[cfg(test)]
pub fn migrate_from_roots(
    src_config: &Path,
    src_data: &Path,
    src_cache: &Path,
    dst_config: &Path,
    dst_data: &Path,
    dst_cache: &Path,
) -> Result<MigrationReport, UiError> {
    migrate_from_roots_with_marker(
        src_config,
        src_data,
        src_cache,
        dst_config,
        dst_data,
        dst_cache,
        MARKER_FILE,
    )
}

fn migrate_from_roots_with_marker(
    src_config: &Path,
    src_data: &Path,
    src_cache: &Path,
    dst_config: &Path,
    dst_data: &Path,
    dst_cache: &Path,
    marker_name: &str,
) -> Result<MigrationReport, UiError> {
    if src_data == dst_data || !src_data.is_dir() {
        return Ok(MigrationReport::default());
    }
    let excluded_slots = read_excluded_slots(dst_config)?;
    let marker = dst_data.join(marker_name);
    if fs::read_to_string(&marker).ok().as_deref() == Some(MARKER_VERSION) {
        // #006: Never blindly trust the marker when expected destination DBs are missing.
        let src_hidden = read_hidden_slots(src_config).unwrap_or_default();
        let dst_hidden = read_hidden_slots(dst_config).unwrap_or_default();
        if destination_has_expected_sessions(
            src_data,
            dst_data,
            &src_hidden,
            &dst_hidden,
            &excluded_slots,
        )? {
            return Ok(MigrationReport::default());
        }
    }

    fs::create_dir_all(dst_config)?;
    fs::create_dir_all(dst_data)?;

    let mut report = MigrationReport::default();
    let dst_accounts = dst_data.join("accounts");
    let has_dst_accounts = dir_has_session_slots(&dst_accounts)?;

    // Check API keys & security rules BEFORE copying or publishing any session.
    // Runtime stores custom API keys in `config.json` (see `config::load_keys_status`).
    let src_keys = effective_keys(src_config)?;
    let old_keys = effective_keys(dst_config)?;
    let has_sessions = has_dst_accounts || find_db_in(dst_data, &ALL_DB_NAMES).is_some();
    let dst_has_config =
        dst_config.join("config.json").try_exists()? || legacy_keys_json(dst_config)?.is_some();
    let src_has_config =
        src_config.join("config.json").is_file() || legacy_keys_json(src_config)?.is_some();
    let proposed_keys = if !dst_has_config && src_has_config {
        &src_keys
    } else {
        &old_keys
    };
    let conflict = || {
        UiError::new(
            "MIGRATION_KEYS_CONFLICT",
            "legacy and current API keys differ; refusing to mix sessions",
        )
    };
    if proposed_keys != &src_keys || (has_sessions && proposed_keys != &old_keys) {
        return Err(conflict());
    }
    let src_hidden = read_hidden_slots(src_config)?;
    let _ = read_hidden_slots(dst_config)?;

    for name in std::iter::once("config.json").chain(CONFIG_FILES.into_iter().filter(|n| *n != "config.json")) {
        if name == "config.json" && has_sessions {
            continue;
        }
        if name == "keys.json" && has_sessions && legacy_keys_json(src_config)?.is_some() {
            continue;
        }
        let from = src_config.join(name);
        let to = dst_config.join(name);
        if from.is_file() && !to.try_exists()? && copy_if_missing(&from, &to)? {
            report.copied_configs.push(name.to_owned());
        }
        if name == "config.json" && src_config.join("config.json").is_file() && effective_keys(dst_config)? != src_keys {
            return Err(conflict());
        }
    }
    // Runtime reads API keys from `config.json`: if custom keys were adopted from legacy `keys.json`,
    // materialize `config.json` in dst_config so migrated sessions use the same credentials.
    if !dst_config.join("config.json").try_exists()?
        && !has_sessions
        && src_keys != config::default_keys()
    {
        let payload = serde_json::to_vec(&src_keys).map_err(UiError::internal)?;
        config::write_private_json(&dst_config.join("config.json"), &payload)?;
        report.copied_configs.push("config.json".to_owned());
    }
    if effective_keys(dst_config)? != src_keys {
        return Err(conflict());
    }
    let dst_hidden = read_hidden_slots(dst_config)?;

    let src_accounts = src_data.join("accounts");
    let mut slot_names: Vec<String> = Vec::new();
    let mut src_has_session_slots = false;
    if src_accounts.is_dir() {
        for entry in fs::read_dir(&src_accounts)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                if let Some(name) = entry.file_name().to_str() {
                    if !name.starts_with('.') && slot_has_payload(&entry.path())? {
                        if slot_has_db(&entry.path())? {
                            src_has_session_slots = true;
                        }
                        slot_names.push(name.to_owned());
                    }
                }
            }
        }
        slot_names.sort();
    }

    let src_media = src_cache.join("media");
    let dst_media = dst_cache.join("media");

    if !slot_names.is_empty() {
        fs::create_dir_all(&dst_accounts)?;
        for slot in slot_names {
            if excluded_slots.contains(&slot)
                || (src_hidden.contains(&slot) && !dst_hidden.contains(&slot))
            {
                report.skipped_existing_slots.push(slot);
                continue;
            }
            let src_slot = src_accounts.join(&slot);
            let dst_slot = dst_accounts.join(&slot);
            if dst_slot.exists() {
                if !dst_slot.join(TARGET_DB).is_file() {
                    let from_media = src_media.join(&slot);
                    if from_media.is_dir() {
                        copy_missing_dir_tree(&from_media, &dst_media.join(&slot))?;
                    }
                    copy_missing_non_db_tree(&src_slot, &dst_slot)?;
                    if let Some(db_src) = migration_db(&[&dst_slot, &src_slot])? {
                        let temp_target = dst_slot.join(".migrating-project_alpha.db");
                        let _ = fs::remove_file(&temp_target);
                        snapshot_sqlite_db(&db_src, &temp_target, src_cache, dst_cache)?;
                        let target_db = dst_slot.join(TARGET_DB);
                        fs::rename(&temp_target, &target_db)?;
                        if db_src.parent() == Some(dst_slot.as_path()) && db_src != target_db {
                            for suffix in ["", "-wal", "-shm", "-journal"] {
                                let mut path = db_src.as_os_str().to_owned();
                                path.push(suffix);
                                let _ = fs::remove_file(path);
                            }
                        }
                        report.migrated_slots.push(slot);
                    } else {
                        report.skipped_existing_slots.push(slot);
                    }
                } else {
                    report.skipped_existing_slots.push(slot);
                }
                continue;
            }

            let from_media = src_media.join(&slot);
            if from_media.is_dir() {
                copy_missing_dir_tree(&from_media, &dst_media.join(&slot))?;
            }

            let staging = dst_accounts.join(format!(".migrating-{slot}"));
            if staging.exists() {
                let _ = fs::remove_dir_all(&staging);
            }
            copy_missing_non_db_tree(&src_slot, &staging)?;
            if let Some(db_src) = migration_db(&[&src_slot])? {
                snapshot_sqlite_db(
                    &db_src,
                    &staging.join(TARGET_DB),
                    src_cache,
                    dst_cache,
                )?;
            }
            if let Err(err) = fs::rename(&staging, &dst_slot) {
                let _ = fs::remove_dir_all(&staging);
                return Err(err.into());
            }
            report.migrated_slots.push(slot);
        }
    }
    // #008: If legacy `accounts/` had no actual session DBs (e.g. only stray aux files)
    // and destination has neither a flat DB (new or legacy filename) nor any session slot,
    // still import legacy flat DB!
    if !src_has_session_slots {
        let dst_flat_db = dst_data.join(TARGET_DB);
        let dst_has_flat_db = dst_flat_db.exists() || migration_db(&[dst_data])?.is_some();
        let flat_marker = dst_data.join(FLAT_MIGRATED_MARKER);
        let flat_excluded = flat_marker.is_file() && !excluded_slots.is_empty();
        if !dst_has_flat_db && !has_dst_accounts && !flat_excluded {
            if let Some(flat_src) = migration_db(&[src_data])? {
                if let Ok(entries) = fs::read_dir(&dst_accounts) {
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        if name.to_string_lossy().starts_with('.') {
                            continue;
                        }
                        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
                            && !slot_has_payload(&entry.path())?
                        {
                            // #007: Non-recursive remove_dir preserves hidden files like `.local-only`.
                            let _ = fs::remove_dir(entry.path());
                        }
                    }
                }
                if src_media.is_dir() {
                    copy_missing_dir_tree(&src_media, &dst_media)?;
                }
                let staged_flat = dst_data.join(".migrating-flat-project_alpha.db");
                let _ = fs::remove_file(&staged_flat);
                snapshot_sqlite_db(&flat_src, &staged_flat, src_cache, dst_cache)?;
                crate::config::write_private_json(&flat_marker, b"1")?;
                fs::rename(&staged_flat, &dst_flat_db)?;
                report.copied_flat_session = true;
            }
        }
    }

    // #006: Write completion marker atomically ONLY when expected session DBs are actually present.
    if destination_has_expected_sessions(
        src_data,
        dst_data,
        &src_hidden,
        &dst_hidden,
        &excluded_slots,
    )? {
        crate::config::write_private_json(&marker, MARKER_VERSION.as_bytes())?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("project_alpha-mig-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_messages_db(path: &Path, media_path: &str) {
        let conn = rusqlite::Connection::open(path).unwrap();
        let _: String = conn
            .query_row("PRAGMA journal_mode=WAL;", [], |r| r.get(0))
            .unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (peer_id INTEGER, id INTEGER, media_path TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, media_path) VALUES (1, 10, ?1)",
            [media_path],
        )
        .unwrap();
    }

    #[test]
    fn imports_legacy_slots_with_uncheckpointed_wal_and_rewrites_media_paths() {
        let root = tmp_dir("disjoint-wal");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("app.kyus.desktop");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("app.project-alpha.desktop");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::write(src_cfg.join("config.json"), br#"{"api_id":123,"api_hash":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        fs::write(src_cfg.join("keys.json"), br#"{"k":1}"#).unwrap();
        fs::write(src_cfg.join("settings.json"), br#"{"legacy":true}"#).unwrap();

        fs::create_dir_all(&dst_cfg).unwrap();
        fs::write(dst_cfg.join("config.json"), br#"{"api_id":123,"api_hash":"0123456789abcdef0123456789abcdef"}"#).unwrap();
        fs::write(dst_cfg.join("settings.json"), br#"{"project_alpha":true}"#).unwrap();

        fs::create_dir_all(src_data.join("accounts/slot1")).unwrap();
        let legacy_media = src_cache
            .join("media/slot1/deleted_media/1/10.jpg")
            .to_string_lossy()
            .into_owned();
        let wal_media = src_cache
            .join("media/slot1/deleted_media/1/11.jpg")
            .to_string_lossy()
            .into_owned();
        let db_path = src_data.join("accounts/slot1/kyus.db");
        create_messages_db(&db_path, &legacy_media);

        // Hold a reader open and disable autocheckpoint so row id=11 lives ONLY inside kyus.db-wal.
        let writer = rusqlite::Connection::open(&db_path).unwrap();
        let reader = rusqlite::Connection::open(&db_path).unwrap();
        let _: i64 = reader.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        writer.execute_batch("PRAGMA wal_autocheckpoint=0;").unwrap();
        writer
            .execute(
                "INSERT INTO messages (peer_id, id, media_path) VALUES (1, 11, ?1)",
                [wal_media],
            )
            .unwrap();
        assert!(src_data.join("accounts/slot1/kyus.db-wal").is_file());

        fs::create_dir_all(src_data.join("accounts/slot_raw")).unwrap();
        fs::write(src_data.join("accounts/slot_raw/kyus.db"), b"raw-db").unwrap();
        fs::write(src_data.join("accounts/slot_raw/kyus.db-wal"), b"wal-bytes").unwrap();

        fs::create_dir_all(src_data.join("accounts/slot2")).unwrap();
        fs::write(src_data.join("accounts/slot2/kyus.db"), b"stale-slot2").unwrap();

        fs::create_dir_all(dst_data.join("accounts/slot2")).unwrap();
        fs::write(dst_data.join("accounts/slot2/project_alpha.db"), b"existing-slot2").unwrap();

        fs::create_dir_all(src_cache.join("media/slot1")).unwrap();
        fs::write(src_cache.join("media/slot1/pic.jpg"), b"img1").unwrap();

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();

        drop(reader);
        drop(writer);

        assert_eq!(
            report.migrated_slots,
            vec!["slot1".to_string(), "slot_raw".to_string()]
        );
        assert_eq!(report.skipped_existing_slots, vec!["slot2".to_string()]);
        assert_eq!(report.copied_configs, vec!["keys.json".to_string()]);

        assert!(dst_data.join("accounts/slot1/project_alpha.db").is_file());
        assert!(!dst_data.join("accounts/slot1/kyus.db").exists());
        assert_eq!(
            fs::read(dst_data.join("accounts/slot_raw/project_alpha.db-wal")).unwrap(),
            b"wal-bytes"
        );
        assert_eq!(fs::read(dst_cache.join("media/slot1/pic.jpg")).unwrap(), b"img1");

        let conn = rusqlite::Connection::open(dst_data.join("accounts/slot1/project_alpha.db")).unwrap();
        let migrated_wal_media: String = conn
            .query_row("SELECT media_path FROM messages WHERE id = 11", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            migrated_wal_media,
            dst_cache
                .join("media/slot1/deleted_media/1/11.jpg")
                .to_string_lossy()
                .into_owned()
        );
        drop(conn);

        assert_eq!(fs::read(dst_cfg.join("settings.json")).unwrap(), br#"{"project_alpha":true}"#);
        assert_eq!(
            fs::read(dst_data.join("accounts/slot2/project_alpha.db")).unwrap(),
            b"existing-slot2"
        );

        let repeat =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert_eq!(repeat, MigrationReport::default());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn media_copy_failure_does_not_mark_done_and_resumes_cleanly_after_fix() {
        let root = tmp_dir("resume-after-media-err");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(src_data.join("accounts/slot1")).unwrap();
        fs::write(src_data.join("accounts/slot1/kyus.db"), b"slot1-db").unwrap();
        fs::create_dir_all(src_cache.join("media/slot1")).unwrap();
        fs::write(src_cache.join("media/slot1/pic.jpg"), b"img1").unwrap();

        // Force copy_missing_dir_tree to fail by placing a regular file where dst_cache/media/slot1 dir belongs.
        fs::create_dir_all(dst_cache.join("media")).unwrap();
        fs::write(dst_cache.join("media/slot1"), b"blocker").unwrap();

        let err = migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
            .unwrap_err();
        assert!(!dst_data.join(MARKER_FILE).exists(), "marker must NOT be written after error: {}", err.message);
        assert!(!dst_data.join("accounts/slot1").exists());

        // Remove blocker and retry — migration resumes and finishes completely.
        fs::remove_file(dst_cache.join("media/slot1")).unwrap();
        let report = migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache).unwrap();
        assert_eq!(report.migrated_slots, vec!["slot1".to_string()]);
        assert_eq!(fs::read(dst_cache.join("media/slot1/pic.jpg")).unwrap(), b"img1");
        assert!(dst_data.join("accounts/slot1/project_alpha.db").is_file());
        assert_eq!(fs::read_to_string(dst_data.join(MARKER_FILE)).unwrap(), MARKER_VERSION);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_migration_when_api_keys_conflict() {
        let root = tmp_dir("keys-conflict");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::write(
            src_cfg.join("config.json"),
            br#"{"api_id":111,"api_hash":"11111111111111111111111111111111"}"#,
        )
        .unwrap();
        fs::create_dir_all(&dst_cfg).unwrap();
        fs::write(
            dst_cfg.join("config.json"),
            br#"{"api_id":222,"api_hash":"22222222222222222222222222222222"}"#,
        )
        .unwrap();
        fs::create_dir_all(src_data.join("accounts/101")).unwrap();
        fs::write(src_data.join("accounts/101/kyus.db"), b"old").unwrap();

        let err = migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
            .unwrap_err();
        assert_eq!(err.code, "MIGRATION_KEYS_CONFLICT");
        assert!(!dst_data.join("accounts/101").exists());
        assert!(!dst_data.join(MARKER_FILE).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn imports_flat_legacy_db_and_upgrades_broken_v1_marker_slots() {
        let root = tmp_dir("flat-and-v1");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(&src_data).unwrap();
        fs::create_dir_all(&dst_data).unwrap();
        fs::write(dst_data.join(MARKER_FILE), b"1").unwrap();

        let flat_media = src_cache.join("media/deleted_media/2/9.jpg").to_string_lossy().into_owned();
        create_messages_db(&src_data.join("kyus.db"), &flat_media);
        fs::create_dir_all(src_cache.join("media/files")).unwrap();
        fs::write(src_cache.join("media/files/a.bin"), b"payload").unwrap();

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(report.copied_flat_session);
        assert!(dst_data.join("project_alpha.db").is_file());
        assert_eq!(fs::read(dst_cache.join("media/files/a.bin")).unwrap(), b"payload");

        let conn = rusqlite::Connection::open(dst_data.join("project_alpha.db")).unwrap();
        let migrated_media: String = conn
            .query_row("SELECT media_path FROM messages WHERE id = 10", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            migrated_media,
            dst_cache
                .join("media/deleted_media/2/9.jpg")
                .to_string_lossy()
                .into_owned()
        );
        drop(conn);

        let root2 = tmp_dir("v1-slot-upgrade");
        let src2_cfg = root2.join("sc");
        let src2_data = root2.join("sd");
        let src2_cache = root2.join("sm");
        let dst2_cfg = root2.join("dc");
        let dst2_data = root2.join("dd");
        let dst2_cache = root2.join("dm");
        fs::create_dir_all(src2_data.join("accounts/777")).unwrap();
        fs::create_dir_all(&src2_cfg).unwrap();
        fs::create_dir_all(&src2_cache).unwrap();
        fs::create_dir_all(dst2_data.join("accounts/777")).unwrap();
        fs::write(src2_data.join("accounts/777/kyus.db"), b"slot777").unwrap();
        fs::write(dst2_data.join("accounts/777/kyus.db"), b"slot777").unwrap();
        fs::write(dst2_data.join(MARKER_FILE), b"1").unwrap();

        let rep2 = migrate_from_roots(
            &src2_cfg,
            &src2_data,
            &src2_cache,
            &dst2_cfg,
            &dst2_data,
            &dst2_cache,
        )
        .unwrap();
        assert_eq!(rep2.migrated_slots, vec!["777".to_string()]);
        assert!(dst2_data.join("accounts/777/project_alpha.db").is_file());
        assert!(!dst2_data.join("accounts/777/kyus.db").exists());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&root2);
    }

    #[test]
    fn snapshot_captures_uncheckpointed_wal_rows_under_live_connection() {
        let root = tmp_dir("live-wal-snapshot");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(src_data.join("accounts/live1")).unwrap();
        fs::create_dir_all(&src_cache).unwrap();

        let src_db = src_data.join("accounts/live1/kyus.db");
        let live_conn = rusqlite::Connection::open(&src_db).unwrap();
        live_conn
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA wal_autocheckpoint=0;
                 CREATE TABLE messages (id INTEGER PRIMARY KEY, media_path TEXT);",
            )
            .unwrap();
        let src_media = src_cache
            .join("media/live1/photo.jpg")
            .to_string_lossy()
            .into_owned();
        live_conn
            .execute(
                "INSERT INTO messages (id, media_path) VALUES (42, ?1)",
                [&src_media],
            )
            .unwrap();
        assert!(
            src_data.join("accounts/live1/kyus.db-wal").is_file(),
            "committed row should live in WAL before snapshot"
        );

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert_eq!(report.migrated_slots, vec!["live1".to_string()]);
        drop(live_conn);

        let dst_db = dst_data.join("accounts/live1/project_alpha.db");
        let check = rusqlite::Connection::open(&dst_db).unwrap();
        let migrated_media: String = check
            .query_row("SELECT media_path FROM messages WHERE id = 42", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            migrated_media,
            dst_cache
                .join("media/live1/photo.jpg")
                .to_string_lossy()
                .into_owned()
        );
        drop(check);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn media_rewrite_skips_missing_schema_but_rolls_back_failed_updates() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let rewrite = || rewrite_media_paths_conn(&conn, Path::new("/old"), Path::new("/new"));
        assert!(rewrite().is_ok());
        conn.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY);")
            .unwrap();
        assert!(rewrite().is_ok());
        conn.execute_batch(
            "ALTER TABLE messages ADD COLUMN media_path TEXT;
             INSERT INTO messages VALUES (1, '/old/a'), (2, '/old/b');
             CREATE TRIGGER reject_b BEFORE UPDATE ON messages WHEN OLD.id = 2
             BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
        )
        .unwrap();
        assert!(rewrite().is_err());
        let unchanged: i64 = conn
            .query_row(
                "SELECT count(*) FROM messages WHERE media_path IN ('/old/a', '/old/b')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(unchanged, 2);
    }

    #[test]
    fn media_rewrite_handles_without_rowid_messages_table() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages(peer_id INTEGER NOT NULL, id INTEGER NOT NULL, media_path TEXT, PRIMARY KEY(peer_id, id)) WITHOUT ROWID;
             INSERT INTO messages VALUES (100, 1, '/old/media/a.jpg'), (100, 2, '/other/b.jpg');",
        )
        .unwrap();
        rewrite_media_paths_conn(&conn, Path::new("/old"), Path::new("/new")).unwrap();
        let a: String = conn
            .query_row("SELECT media_path FROM messages WHERE peer_id = 100 AND id = 1", [], |r| r.get(0))
            .unwrap();
        let b: String = conn
            .query_row("SELECT media_path FROM messages WHERE peer_id = 100 AND id = 2", [], |r| r.get(0))
            .unwrap();
        assert_eq!(a, "/new/media/a.jpg");
        assert_eq!(b, "/other/b.jpg");
    }

    #[test]
    fn config_publication_never_replaces_an_existing_file() -> std::io::Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "project-alpha-config-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir)?;
        let src = dir.join("legacy.json");
        let dst = dir.join("keys.json");
        fs::write(&src, b"first")?;
        assert!(copy_if_missing(&src, &dst)?);
        fs::write(&src, b"second")?;
        assert!(!copy_if_missing(&src, &dst)?);
        assert_eq!(fs::read(&dst)?, b"first");
        assert_eq!(fs::read_dir(&dir)?.count(), 2);
        fs::remove_dir_all(dir)
    }

    #[test]
    fn publish_no_clobber_fallback_never_overwrites_existing_dst() -> std::io::Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "project-alpha-fallback-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir)?;
        let tmp1 = dir.join("tmp1.json");
        let tmp2 = dir.join("tmp2.json");
        let dst = dir.join("settings.json");
        fs::write(&tmp1, b"initial")?;
        assert!(publish_no_clobber_fallback(&tmp1, &dst)?);
        assert_eq!(fs::read(&dst)?, b"initial");

        fs::write(&tmp2, b"overwrite-attempt")?;
        assert!(!publish_no_clobber_fallback(&tmp2, &dst)?);
        assert_eq!(fs::read(&dst)?, b"initial");
        fs::remove_dir_all(dir)
    }

    #[test]
    fn clean_install_migrates_custom_api_keys_from_config_json_without_keys_json() {
        let root = tmp_dir("clean-custom-config-json");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(&src_data).unwrap();
        fs::write(
            src_cfg.join("config.json"),
            br#"{"api_id":123456,"api_hash":"0123456789abcdef0123456789abcdef"}"#,
        )
        .unwrap();
        create_messages_db(&src_data.join("kyus.db"), "/old/m.jpg");

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(report.copied_flat_session);
        assert!(report.copied_configs.iter().any(|c| c == "config.json"));
        assert!(matches!(
            config::load_keys_status(&dst_cfg),
            LoadedKeys::Found(k)
                if k.api_id == 123456 && k.api_hash == "0123456789abcdef0123456789abcdef"
        ));
        assert!(dst_data.join(TARGET_DB).is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn empty_accounts_zero_dir_does_not_block_flat_legacy_db_migration() {
        let root = tmp_dir("empty-accounts-0");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(src_data.join("accounts/0")).unwrap();
        fs::create_dir_all(dst_data.join("accounts/0")).unwrap();
        create_messages_db(&src_data.join("kyus.db"), "/old/m.jpg");

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(report.copied_flat_session);
        assert!(report.migrated_slots.is_empty());
        assert!(dst_data.join(TARGET_DB).is_file());
        assert!(!dst_data.join("accounts/0").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wave3_stale_v2_marker_hidden_files_and_stray_appearance_do_not_block_or_wipe() {
        let root = tmp_dir("wave3-migration");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(&src_data).unwrap();
        fs::create_dir_all(dst_data.join("accounts/0")).unwrap();
        fs::create_dir_all(dst_data.join("accounts/1")).unwrap();
        // #006: Stale v2 marker written before destination DB existed.
        fs::write(dst_data.join(MARKER_FILE), b"2").unwrap();
        // #007: Hidden file in empty slot 0 must survive flat import.
        fs::write(dst_data.join("accounts/0/.local-only"), b"keep-me").unwrap();
        // #008: Stray appearance.json in slot 1 must not block flat DB import.
        fs::write(dst_data.join("accounts/1/appearance.json"), b"{}").unwrap();
        create_messages_db(&src_data.join("kyus.db"), "/old/m.jpg");

        let report =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(report.copied_flat_session, "flat DB must import despite v2 marker and stray appearance.json");
        assert!(dst_data.join(TARGET_DB).is_file());
        assert!(dst_data.join("accounts/0/.local-only").is_file(), "hidden file must not be wiped");
        assert!(dst_data.join("accounts/1/appearance.json").is_file(), "stray appearance.json must survive");
        assert_eq!(
            fs::read_to_string(dst_data.join(MARKER_FILE)).unwrap(),
            MARKER_VERSION
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn migrates_legacy_kyus_profile_to_project_alpha_app_id() {
        let root = tmp_dir("kyus-to-project-alpha");
        let cfg_root = root.join("cfg");
        let data_root = root.join("data");
        let cache_root = root.join("cache");

        let kyus_cfg = cfg_root.join("app.kyus.desktop");
        let kyus_data = data_root.join("app.kyus.desktop");
        let kyus_cache = cache_root.join("app.kyus.desktop");
        let dst_cfg = cfg_root.join("app.project-alpha.desktop");
        let dst_data = data_root.join("app.project-alpha.desktop");
        let dst_cache = cache_root.join("app.project-alpha.desktop");

        fs::create_dir_all(&kyus_cfg).unwrap();
        fs::create_dir_all(kyus_data.join("accounts/42")).unwrap();
        fs::create_dir_all(kyus_cache.join("media/42")).unwrap();
        fs::write(kyus_cache.join("media/42/pic.jpg"), b"img-bytes").unwrap();
        let old_media = kyus_cache.join("media/42/pic.jpg").to_string_lossy().into_owned();
        create_messages_db(&kyus_data.join("accounts/42/kyus.db"), &old_media);

        let report = migrate_legacy_profile(&dst_cfg, &dst_data, &dst_cache).unwrap();
        assert_eq!(report.migrated_slots, vec!["42"]);
        let target_db = dst_data.join("accounts/42/project_alpha.db");
        assert!(target_db.is_file());
        let conn = rusqlite::Connection::open(&target_db).unwrap();
        let rewritten: String = conn
            .query_row("SELECT media_path FROM messages WHERE id = 10", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            rewritten,
            dst_cache.join("media/42/pic.jpg").to_string_lossy()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn kyus_db_conflict_rejects_migration_cleanly() {
        // Multiple legacy DBs in the same slot must propagate MIGRATION_DB_CONFLICT.
        let root = tmp_dir("kyus-conflict-no-fallthrough");
        let cfg_root = root.join("cfg");
        let data_root = root.join("data");
        let cache_root = root.join("cache");
        let kyus_data = data_root.join("app.kyus.desktop");
        fs::create_dir_all(kyus_data.join("accounts/1")).unwrap();
        create_messages_db(&kyus_data.join("accounts/1/kyus.db"), "/k.jpg");
        create_messages_db(&kyus_data.join("accounts/1/session.sqlite3"), "/s.jpg");

        let dst_cfg = cfg_root.join("app.project-alpha.desktop");
        let dst_data = data_root.join("app.project-alpha.desktop");
        let dst_cache = cache_root.join("app.project-alpha.desktop");
        let err = migrate_legacy_profile(&dst_cfg, &dst_data, &dst_cache).unwrap_err();
        assert_eq!(err.code, "MIGRATION_DB_CONFLICT");
        assert!(!dst_data.join("accounts/1/project_alpha.db").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_missing_dir_tree_publishes_atomically_without_clobber_or_temp_leak() {
        let root = std::env::temp_dir().join(format!(
            "project_alpha_copy_tree_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let src = root.join("src");
        let dst = root.join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("a.bin"), b"from-src").unwrap();
        fs::write(src.join("keep.bin"), b"old-src").unwrap();
        fs::write(src.join(".migrating-config-1-0"), b"stray-tmp").unwrap();
        fs::write(dst.join("keep.bin"), b"existing-dst").unwrap();

        copy_missing_dir_tree(&src, &dst).unwrap();

        assert_eq!(fs::read(dst.join("a.bin")).unwrap(), b"from-src");
        assert_eq!(fs::read(dst.join("keep.bin")).unwrap(), b"existing-dst");
        assert!(!dst.join(".migrating-config-1-0").exists());
        let left_temps = fs::read_dir(&dst)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".migrating-"))
            .count();
        assert_eq!(left_temps, 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn excluded_slot_is_not_resurrected_after_panic_wipe() {
        let root = tmp_dir("panic-wipe-exclusion");
        let src_cfg = root.join("src_cfg");
        let src_data = root.join("src_data");
        let src_cache = root.join("src_cache");
        let dst_cfg = root.join("dst_cfg");
        let dst_data = root.join("dst_data");
        let dst_cache = root.join("dst_cache");

        fs::create_dir_all(&src_cfg).unwrap();
        fs::create_dir_all(src_data.join("accounts/victim")).unwrap();
        fs::create_dir_all(&src_cache).unwrap();
        create_messages_db(&src_data.join("accounts/victim/kyus.db"), "/old/p.jpg");

        let first =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert_eq!(first.migrated_slots, vec!["victim".to_string()]);
        assert!(dst_data.join("accounts/victim/project_alpha.db").is_file());

        // Simulate panic wipe: record exclusion, remove destination DB, and re-run migration.
        exclude_slot_from_migration(&dst_cfg, "victim").unwrap();
        fs::remove_dir_all(dst_data.join("accounts/victim")).unwrap();

        let second =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(second.migrated_slots.is_empty());
        assert!(
            !dst_data.join("accounts/victim/project_alpha.db").exists(),
            "panic-wiped slot must never be resurrected from legacy profile"
        );

        // Even if the completion marker is removed, exclusion must still block re-import.
        let _ = fs::remove_file(dst_data.join(MARKER_FILE));
        let third =
            migrate_from_roots(&src_cfg, &src_data, &src_cache, &dst_cfg, &dst_data, &dst_cache)
                .unwrap();
        assert!(third.migrated_slots.is_empty());
        assert!(!dst_data.join("accounts/victim/project_alpha.db").exists());

        let _ = fs::remove_dir_all(&root);
    }
}
