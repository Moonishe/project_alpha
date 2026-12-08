//! Per-message disk eviction. These are the generated cache names under
//! `media/<slot>/{messages,files}`. Exported and preserved files live elsewhere.

#[cfg(test)]
mod tests {
    use super::*;

    struct CacheFixture(PathBuf);

    impl CacheFixture {
        fn new() -> Self {
            use std::sync::atomic::{AtomicU32, Ordering};
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let root = std::env::temp_dir().join(format!(
                "project_alpha-message-cache-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn file(&self, relative: &str) -> PathBuf {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, b"fixture").unwrap();
            path
        }
    }

    impl Drop for CacheFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn eviction_matches_only_owned_variants_in_one_peer_and_slot() {
        let fixture = CacheFixture::new();
        let cache = fixture.0.join("media");
        let targets = [
            fixture.file("media/111/messages/-1000000000007_5.jpg"),
            fixture.file("media/111/messages/-1000000000007_5.webp"),
            fixture.file("media/111/messages/-1000000000007_6.123.2.jpg.part"),
            fixture.file("media/111/files/-1000000000007_5.mp4"),
            fixture.file("media/111/files/-1000000000007_5.mp4.part"),
            fixture.file("media/111/files/-1000000000007_5.preview.ts"),
            fixture.file("media/111/files/-1000000000007_6.preview.123.0.json.part"),
        ];
        let preserved = [
            fixture.file("media/111/messages/-1000000000007_50.jpg"),
            fixture.file("media/111/messages/-1000000000007_5.manual.jpg"),
            fixture.file("media/111/files/-1000000000007_5.note"),
            fixture.file("media/111/files/-1000000000008_5.mp4"),
            fixture.file("media/222/files/-1000000000007_5.mp4"),
            fixture.file("media/111/deleted/-1000000000007_5.mp4"),
            fixture.file("Downloads/-1000000000007_5.mp4"),
        ];

        let result = remove(&cache, "111", -1000000000007, vec![5, 6]).unwrap();

        assert_eq!(result.removed_files, 7);
        assert_eq!(result.failed_paths, 0);
        assert!(targets.iter().all(|path| !path.exists()));
        assert!(preserved.iter().all(|path| path.exists()));
    }

    #[test]
    fn active_writer_prevents_album_eviction_and_new_access_is_blocked_during_removal() {
        let registry = Registry::default();
        let writer = registry.access("111", 7, 2).unwrap();
        let blocking_rename = writer.clone();
        drop(writer);
        assert!(registry.evict("111", 7, &[1, 2]).is_err());
        drop(blocking_rename);

        let eviction = registry.evict("111", 7, &[1, 2]).unwrap();
        assert!(registry.access("111", 7, 1).is_err());
        assert!(registry.access("111", 7, 2).is_err());
        assert!(registry.access("222", 7, 1).is_ok());
        assert!(registry.access("111", 8, 1).is_ok());
        drop(eviction);
        assert!(registry.access("111", 7, 1).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_sharing_violation_reports_partial_removal() {
        use std::os::windows::fs::OpenOptionsExt;

        let fixture = CacheFixture::new();
        let locked = fixture.file("media/111/files/7_5.mp4");
        let thumbnail = fixture.file("media/111/messages/7_5.jpg");
        let handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&locked)
            .unwrap();
        let result = remove(&fixture.0.join("media"), "111", 7, vec![5]).unwrap();
        assert_eq!(result.removed_files, 1);
        assert_eq!(result.failed_paths, 1);
        assert!(!thumbnail.exists());
        assert!(locked.exists());
        drop(handle);
        assert_eq!(
            remove(&fixture.0.join("media"), "111", 7, vec![5])
                .unwrap()
                .removed_files,
            1
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_cache_tree_and_entries_do_not_touch_their_targets() {
        use std::os::unix::fs::symlink;

        let fixture = CacheFixture::new();
        let outside = fixture.file("Downloads/7_5.mp4");
        let slot = fixture.0.join("media/111");
        fs::create_dir_all(slot.join("messages")).unwrap();
        symlink(outside.parent().unwrap(), slot.join("files")).unwrap();
        symlink(&outside, slot.join("messages/7_5.jpg")).unwrap();
        let result = remove(&fixture.0.join("media"), "111", 7, vec![5]).unwrap();
        assert_eq!(result.removed_files, 0);
        assert_eq!(result.failed_paths, 2);
        assert!(outside.exists());
        assert!(slot.join("messages/7_5.jpg").is_symlink());
    }

    #[test]
    fn remove_evicts_owned_stream_chunks_without_touching_other_messages() {
        let fixture = CacheFixture::new();
        let chunks = fixture.0.join("media/111/stream_chunks");
        fs::create_dir_all(&chunks).unwrap();
        fs::write(chunks.join("-1007_5_999111_0.bin"), b"a").unwrap();
        fs::write(chunks.join("-1007_5_999111_1.bin"), b"b").unwrap();
        fs::write(chunks.join("-1007_5_0.bin"), b"legacy").unwrap();
        fs::write(chunks.join("-1007_50_999111_0.bin"), b"other-msg").unwrap();
        fs::write(chunks.join("-1007_5_999111_0.1.dead.tmp"), b"inflight").unwrap();

        let res = remove(&fixture.0.join("media"), "111", -1007, vec![5]).unwrap();
        assert_eq!(res.removed_files, 3);
        assert!(chunks.join("-1007_50_999111_0.bin").exists());
        assert!(chunks.join("-1007_5_999111_0.1.dead.tmp").exists());
    }
}
use crate::error::UiError;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub(crate) const FILE_EXTENSIONS: &[&str] =
    &["mp4", "mov", "mkv", "webm", "ogg", "mp3", "m4a", "jpg"];

type Key = (String, i64, i32);

enum Access {
    InUse(usize),
    Evicting,
}

#[derive(Clone, Default)]
pub(crate) struct Registry(Arc<Mutex<HashMap<Key, Access>>>);

/// Keep this alive in detached blocking tasks too. Dropping the async caller
/// cannot release the key while a write or publication is still running.
#[derive(Clone)]
pub(crate) struct Lease {
    _use: Arc<LeaseInner>,
}

struct LeaseInner {
    registry: Registry,
    keys: Vec<Key>,
}

impl Drop for LeaseInner {
    fn drop(&mut self) {
        let mut active = self
            .registry
            .0
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        for key in &self.keys {
            match active.get_mut(key) {
                Some(Access::InUse(count)) if *count > 1 => *count -= 1,
                _ => {
                    active.remove(key);
                }
            }
        }
    }
}

fn validate_slot(slot: &str) -> Result<(), UiError> {
    if slot.is_empty()
        || slot == "."
        || slot == ".."
        || slot.contains(['/', '\\', ':', '\0'])
        || slot.ends_with(['.', ' '])
        || Path::new(slot).file_name() != Some(std::ffi::OsStr::new(slot))
    {
        return Err(UiError::internal("invalid media cache slot"));
    }
    Ok(())
}

fn registry_slot(slot: &str) -> Result<String, UiError> {
    validate_slot(slot)?;
    #[cfg(windows)]
    return Ok(slot.to_ascii_lowercase());
    #[cfg(not(windows))]
    return Ok(slot.to_owned());
}

impl Registry {
    fn lease(&self, keys: Vec<Key>) -> Lease {
        Lease {
            _use: Arc::new(LeaseInner {
                registry: self.clone(),
                keys,
            }),
        }
    }

    pub(crate) fn access(
        &self,
        slot: &str,
        peer_id: i64,
        message_id: i32,
    ) -> Result<Lease, UiError> {
        let key = (registry_slot(slot)?, peer_id, message_id);
        let mut active = self.0.lock().unwrap_or_else(|err| err.into_inner());
        match active.entry(key.clone()).or_insert(Access::InUse(0)) {
            Access::InUse(count) => *count += 1,
            Access::Evicting => return Err(busy()),
        }
        Ok(self.lease(vec![key]))
    }

    pub(crate) fn evict(&self, slot: &str, peer_id: i64, ids: &[i32]) -> Result<Lease, UiError> {
        let slot = registry_slot(slot)?;
        let keys: Vec<_> = ids
            .iter()
            .map(|&id| (slot.clone(), peer_id, id))
            .collect();
        let mut active = self.0.lock().unwrap_or_else(|err| err.into_inner());
        if keys.iter().any(|key| active.contains_key(key)) {
            return Err(busy());
        }
        for key in &keys {
            active.insert(key.clone(), Access::Evicting);
        }
        Ok(self.lease(keys))
    }
}

fn busy() -> UiError {
    UiError::new(
        "MEDIA_CACHE_BUSY",
        "message media is being downloaded or cleared",
    )
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCacheEviction {
    pub message_ids: Vec<i32>,
    pub removed_files: u32,
    pub failed_paths: u32,
}

pub(crate) struct CacheDirectory {
    pub(crate) path: PathBuf,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(windows)]
    _handle: fs::File,
}

pub(crate) fn open_directory(
    path: &Path,
    parent: Option<&CacheDirectory>,
) -> io::Result<Option<CacheDirectory>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if !metadata.is_dir() || crate::tg::is_link(&metadata) {
        return Err(io::Error::other("invalid media cache directory"));
    }
    // Hold a non-delete-shared handle so Windows cannot replace any of these
    // directories with a junction between the check and child deletion.
    #[cfg(windows)]
    let handle = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        let handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = handle.metadata()?;
        if !metadata.is_dir() || crate::tg::is_link(&metadata) {
            return Err(io::Error::other("invalid media cache directory"));
        }
        handle
    };
    let canonical = path.canonicalize()?;
    if parent.is_some_and(|parent| {
        let same_name = match (canonical.file_name().and_then(|s| s.to_str()), path.file_name().and_then(|s| s.to_str())) {
            #[cfg(windows)]
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
            _ => canonical.file_name() == path.file_name(),
        };
        canonical.parent() != Some(parent.path.as_path()) || !same_name
    }) {
        return Err(io::Error::other("media cache directory escapes its parent"));
    }
    Ok(Some(CacheDirectory {
        path: canonical,
        #[cfg(unix)]
        identity: {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        },
        #[cfg(windows)]
        _handle: handle,
    }))
}

pub(crate) fn remove_checked(
    root: &CacheDirectory,
    slot: &CacheDirectory,
    dir: &CacheDirectory,
    name: &std::ffi::OsStr,
    eligible: impl FnOnce(&fs::Metadata) -> bool,
) -> io::Result<bool> {
    if Path::new(name).file_name() != Some(name) {
        return Err(io::Error::other("invalid cache entry name"));
    }
    for parent in [root, slot, dir] {
        let meta = fs::symlink_metadata(&parent.path)?;
        if !meta.is_dir()
            || crate::tg::is_link(&meta)
            || parent.path.canonicalize()? != parent.path
        {
            return Err(io::Error::other("media cache directory changed"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (meta.dev(), meta.ino()) != parent.identity {
                return Err(io::Error::other("media cache directory replaced"));
            }
        }
    }
    let path = dir.path.join(name);
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_file() || crate::tg::is_link(&meta) {
        return Err(io::Error::other("cache entry is not a regular file"));
    }
    if !eligible(&meta) {
        return Ok(false);
    }
    fs::remove_file(path)?;
    Ok(true)
}

fn owned_filename(name: &str, stems: &HashSet<String>, files: bool) -> bool {
    let Some((stem, variant)) = name.split_once('.') else {
        return false;
    };
    if !stems.contains(stem) {
        return false;
    }

    let (variant, extensions) = if files {
        if let Some(preview) = variant.strip_prefix("preview.") {
            (preview, crate::chats::TEXT_PREVIEW_EXTS)
        } else {
            (variant, FILE_EXTENSIONS)
        }
    } else {
        (variant, &["jpg", "webp"][..])
    };
    let mut pieces = variant.split('.');
    match (
        pieces.next(),
        pieces.next(),
        pieces.next(),
        pieces.next(),
        pieces.next(),
    ) {
        (Some(ext), None, None, None, None) | (Some(ext), Some("part"), None, None, None) => {
            extensions.contains(&ext)
        }
        (Some(pid), Some(seq), Some(ext), Some("part"), None) => {
            let decimal = |s: &str| {
                !s.is_empty()
                    && (s == "0" || !s.starts_with('0'))
                    && s.bytes().all(|b| b.is_ascii_digit())
            };
            decimal(pid)
                && pid.parse::<u32>().is_ok()
                && decimal(seq)
                && seq.parse::<u64>().is_ok()
                && extensions.contains(&ext)
        }
        _ => false,
    }
}

fn owned_stream_chunk(name: &str, stems: &HashSet<String>) -> bool {
    let Some(base) = name.strip_suffix(".bin") else {
        return false;
    };
    let is_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let is_signed_id = |s: &str| {
        let rest = s.strip_prefix('-').unwrap_or(s);
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
    };
    // Current format: `<peer>_<msg>_<doc_id>_<chunk>.bin`; legacy: `<peer>_<msg>_<chunk>.bin`.
    let Some((prefix, chunk_s)) = base.rsplit_once('_') else {
        return false;
    };
    if !is_digits(chunk_s) {
        return false;
    }
    if stems.contains(prefix) {
        return true;
    }
    prefix
        .rsplit_once('_')
        .is_some_and(|(stem, doc_s)| is_signed_id(doc_s) && stems.contains(stem))
}

pub(crate) fn remove(
    root: &Path,
    slot: &str,
    peer_id: i64,
    ids: Vec<i32>,
) -> Result<MediaCacheEviction, UiError> {
    validate_slot(slot)?;
    let stems: HashSet<_> = ids.iter().map(|id| format!("{peer_id}_{id}")).collect();
    let mut result = MediaCacheEviction {
        message_ids: ids,
        removed_files: 0,
        failed_paths: 0,
    };
    let Some(root) = open_directory(root, None)? else {
        return Ok(result);
    };
    let Some(slot) = open_directory(&root.path.join(slot), Some(&root))? else {
        return Ok(result);
    };

    for (directory, mode) in [("messages", 0u8), ("files", 1u8), ("stream_chunks", 2u8)] {
        let dir = match open_directory(&slot.path.join(directory), Some(&slot)) {
            Ok(Some(dir)) => dir,
            Ok(None) => continue,
            Err(_) => {
                result.failed_paths += 1;
                continue;
            }
        };
        let entries = match fs::read_dir(&dir.path) {
            Ok(entries) => entries,
            Err(_) => {
                result.failed_paths += 1;
                continue;
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => {
                    result.failed_paths += 1;
                    continue;
                }
            };
            if !entry.file_name().to_str().is_some_and(|name| match mode {
                2 => owned_stream_chunk(name, &stems),
                1 => owned_filename(name, &stems, true),
                _ => owned_filename(name, &stems, false),
            }) {
                continue;
            }
            let removed = remove_checked(&root, &slot, &dir, &entry.file_name(), |_| true);
            match removed {
                Ok(true) => result.removed_files += 1,
                Ok(false) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(_) => result.failed_paths += 1,
            }
        }
    }
    Ok(result)
}
