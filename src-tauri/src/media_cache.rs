//! Per-message disk eviction. These are the generated cache names under
//! `media/<slot>/{messages,files}`. Exported and preserved files live elsewhere.

pub(crate) mod breakdown;
pub use breakdown::{CacheBreakdown, CacheCategory};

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
            fixture.file("media/111/files/-1000000000007_5.pdf"),
            fixture.file("media/111/files/-1000000000007_5.mp4.part"),
            fixture.file("media/111/files/-1000000000007_5.preview.ts"),
            fixture.file("media/111/files/-1000000000007_5.preview.v123-1.txt"),
            fixture.file("media/111/files/-1000000000007_6.preview.v123-2.123.0.json.part"),
            fixture.file("media/111/files/-1000000000007_6.preview.123.0.json.part"),
        ];
        let preserved = [
            fixture.file("media/111/messages/-1000000000007_50.jpg"),
            fixture.file("media/111/messages/-1000000000007_5.manual.jpg"),
            fixture.file("media/111/files/-1000000000007_5.note"),
            fixture.file("media/111/files/-1000000000007_5.preview.vmanual-2.txt"),
            fixture.file("media/111/files/-1000000000008_5.mp4"),
            fixture.file("media/222/files/-1000000000007_5.mp4"),
            fixture.file("media/111/deleted/-1000000000007_5.mp4"),
            fixture.file("Downloads/-1000000000007_5.mp4"),
        ];

        let result = remove(&cache, "111", -1000000000007, vec![5, 6]).unwrap();

        assert_eq!(result.removed_files, targets.len() as u32);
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

    #[test]
    fn pdf_cache_path_can_be_published_and_evicted() {
        let fixture = CacheFixture::new();
        let registry = Registry::with_marker_root(fixture.0.join("accounts"));
        fs::create_dir_all(fixture.0.join("accounts/111")).unwrap();
        let lease = registry.access("111", 7, 5).unwrap();
        let pdf = PathBuf::from("files/7_5.pdf");
        registry.start_edit("111", 7, 5).unwrap();
        registry.reload_stale("111", 7, 5).unwrap();
        assert!(lease.cache_path_is_stale(&pdf));
        lease.mark_cache_path_fresh(&pdf).unwrap();
        assert!(!lease.cache_path_is_stale(&pdf));

        let cache = fixture.0.join("media");
        let target = fixture.file("media/111/files/7_5.pdf");
        let removed = remove(&cache, "111", 7, vec![5]).unwrap();
        assert_eq!(removed.removed_files, 1);
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn partial_edit_eviction_bypasses_old_cache_until_refetch_succeeds() {
        let registry = Registry::default();
        let eviction = registry.evict("111", 7, &[5]).unwrap();
        let partial = MediaCacheEviction {
            message_ids: vec![5],
            removed_files: 1,
            failed_paths: 1,
        };

        assert!(finish_edit_eviction(&registry, "111", 7, 5, &partial).is_err());
        drop(eviction);

        let request = registry.access("111", 7, 5).unwrap();
        let jpg = PathBuf::from("messages/7_5.jpg");
        let webp = PathBuf::from("messages/7_5.webp");
        let mp4 = PathBuf::from("files/7_5.mp4");
        assert!(request.cache_path_is_stale(&jpg));
        assert!(request.cache_path_is_stale(&webp));
        assert!(request.cache_path_is_stale(&mp4));
        // Replacing one variant makes only that exact path safe; other old
        // variants remain hidden until a complete cleanup succeeds.
        request.mark_cache_path_fresh(&webp).unwrap();
        assert!(request.cache_path_is_stale(&jpg));
        assert!(!request.cache_path_is_stale(&webp));
        assert!(request.cache_path_is_stale(&mp4));
        request.mark_cache_path_fresh(&mp4).unwrap();
        assert!(!request.cache_path_is_stale(&mp4));
        assert!(request.cache_path_is_stale(&jpg));
        drop(request);

        let clean = MediaCacheEviction {
            message_ids: vec![5],
            removed_files: 1,
            failed_paths: 0,
        };
        let eviction = registry.evict("111", 7, &[5]).unwrap();
        finish_edit_eviction(&registry, "111", 7, 5, &clean).unwrap();
        drop(eviction);
        let request = registry.access("111", 7, 5).unwrap();
        assert!(!request.cache_path_is_stale(&webp));
    }

    #[tokio::test]
    async fn stale_marker_survives_registry_restart_and_is_scoped_to_slot() {
        let fixture = CacheFixture::new();
        let accounts = fixture.0.join("accounts");
        fs::create_dir_all(accounts.join("111")).unwrap();
        fs::create_dir_all(accounts.join("222")).unwrap();
        let jpg = fixture.0.join("media/111/messages/7_5.jpg");
        let webp = fixture.0.join("media/111/messages/7_5.webp");

        // The edit marker is committed before the RPC begins.
        let first = Registry::with_marker_root(accounts.clone());
        first.start_edit("111", 7, 5).unwrap();
        drop(first);

        // A cold Registry reloads the tombstone and bypasses all old variants.
        let second = Registry::with_marker_root(accounts.clone());
        let lease = second.access("111", 7, 5).unwrap();
        second.reload_stale("111", 7, 5).unwrap();
        assert!(lease.cache_path_is_stale(&jpg));
        assert!(lease.cache_path_is_stale(&webp));
        // A path fetched after the edit is allowlisted for later accesses in
        // this process. The disk marker remains key-only across restarts.
        lease.mark_cache_path_fresh(&webp).unwrap();
        drop(lease);

        // Every access reloads the disk marker. That reload must not discard
        // the in-memory allowlist and trigger a redundant download.
        let lease = second.access("111", 7, 5).unwrap();
        second.reload_stale("111", 7, 5).unwrap();
        assert!(lease.cache_path_is_stale(&jpg));
        assert!(!lease.cache_path_is_stale(&webp));
        drop(lease);
        drop(second);

        let third = Registry::with_marker_root(accounts.clone());
        let lease = third.access("111", 7, 5).unwrap();
        third.reload_stale("111", 7, 5).unwrap();
        assert!(lease.cache_path_is_stale(&jpg));
        // The durable tombstone is intentionally key-only: after a restart,
        // every surviving variant is fetched again until full cleanup.
        assert!(lease.cache_path_is_stale(&webp));
        drop(lease);

        // Same peer/message in another account has no marker.
        let other = third.access("222", 7, 5).unwrap();
        third.reload_stale("222", 7, 5).unwrap();
        assert!(!other.cache_path_is_stale(&jpg));

        // A complete eviction removes the durable marker. Account-directory
        // erasure (including Panic PIN wipe) also removes it with the slot.
        third.clear_after_eviction("111", 7, &[5]).unwrap();
        drop(other);
        drop(third);
        let after_cleanup = Registry::with_marker_root(accounts.clone());
        let lease = after_cleanup.access("111", 7, 5).unwrap();
        after_cleanup.reload_stale("111", 7, 5).unwrap();
        assert!(!lease.cache_path_is_stale(&jpg));
        drop(lease);
        drop(after_cleanup);

        fs::remove_dir_all(accounts.join("111")).unwrap();
        assert!(!accounts.join("111/.message-media-cache").exists());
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
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(crate) const FILE_EXTENSIONS: &[&str] =
    &["mp4", "mov", "mkv", "webm", "ogg", "mp3", "m4a", "jpg", "pdf"];

type Key = (String, i64, i32);

#[derive(Clone)]
struct StaleState {
    fresh_paths: FxHashSet<PathBuf>,
}

enum Access {
    InUse(usize),
    Evicting,
}

#[derive(Clone)]
pub(crate) struct Registry {
    active: Arc<Mutex<FxHashMap<Key, Access>>>,
    // Per-message markers are also persisted under the account data directory,
    // so cache invalidation survives process restarts and cache-only sweeps.
    stale: Arc<Mutex<FxHashMap<Key, StaleState>>>,
    marker_root: Option<Arc<PathBuf>>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            active: Arc::new(Mutex::new(FxHashMap::default())),
            stale: Arc::new(Mutex::new(FxHashMap::default())),
            marker_root: None,
        }
    }
}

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
        let mut active = self.registry.active.lock();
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

impl Lease {
    /// A path left behind by a failed edit eviction stays hidden until that
    /// exact cache path has been successfully replaced after the edit.
    pub(crate) fn cache_path_is_stale(&self, path: &Path) -> bool {
        let stale = self._use.registry.stale.lock();
        self._use.keys.iter().any(|key| {
            stale.get(key).is_some_and(|state| {
                relative_cache_path(key, path)
                    .is_none_or(|relative| !state.fresh_paths.contains(&relative))
            })
        })
    }

    /// Allow this path after a successful write of replacement bytes. Keep the
    /// message stale until a complete eviction succeeds, since other variants
    /// (for example an old WebP next to a new JPEG) may still remain on disk.
    pub(crate) fn mark_cache_path_fresh(&self, path: &Path) -> Result<(), UiError> {
        let mut stale = self._use.registry.stale.lock();
        for key in &self._use.keys {
            let relative = relative_cache_path(key, path)
                .ok_or_else(|| UiError::internal("invalid replacement cache path"))?;
            if let Some(state) = stale.get_mut(key) {
                state.fresh_paths.insert(relative);
            }
        }
        Ok(())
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

fn ui_error_to_io(error: UiError) -> io::Error {
    io::Error::other(error.message)
}

fn relative_cache_path(key: &Key, path: &Path) -> Option<PathBuf> {
    let directory = path.parent()?.file_name()?.to_str()?;
    let name = path.file_name()?.to_str()?;
    let stem = format!("{}_{}", key.1, key.2);
    let suffix = name.strip_prefix(&stem)?.strip_prefix('.')?;
    let extension = suffix;
    let valid_extension = !extension.is_empty()
        && extension.len() <= 16
        && extension.bytes().all(|byte| byte.is_ascii_alphanumeric());
    let allowed = match directory {
        "messages" => matches!(extension, "jpg" | "webp"),
        "files" => valid_extension && FILE_EXTENSIONS.contains(&extension),
        _ => false,
    };
    allowed.then(|| PathBuf::from(directory).join(name))
}

impl Registry {
    pub(crate) fn with_marker_root(root: PathBuf) -> Self {
        Self {
            marker_root: Some(Arc::new(root)),
            ..Self::default()
        }
    }

    /// Reload a persisted marker while the caller holds a message access
    /// lease. This runs on the blocking pool so ordinary media reads never do
    /// filesystem work on a Tokio worker.
    pub(crate) fn reload_stale(&self, slot: &str, peer_id: i64, message_id: i32) -> io::Result<()> {
        let key = (registry_slot(slot).map_err(ui_error_to_io)?, peer_id, message_id);
        let state = match &self.marker_root {
            Some(root) => load_stale_state(root, &key)?,
            None => None,
        };
        let mut stale = self.stale.lock();
        match state {
            Some(state) => {
                // The on-disk marker records only that this message is stale.
                // Preserve paths already fetched successfully in this process
                // when each new access reloads that marker.
                stale.entry(key).or_insert(state);
            }
            None => {
                stale.remove(&key);
            }
        }
        Ok(())
    }

    /// Persist a durable tombstone before an edit RPC begins. If the application
    /// exits after Telegram accepts the edit, the next process will still
    /// bypass every old variant left in the shared media cache.
    pub(crate) fn start_edit(&self, slot: &str, peer_id: i64, message_id: i32) -> io::Result<()> {
        let key = (registry_slot(slot).map_err(ui_error_to_io)?, peer_id, message_id);
        if let Some(root) = &self.marker_root {
            write_stale_marker(root, &key)?;
        }
        self.stale.lock().insert(
            key,
            StaleState {
                fresh_paths: FxHashSet::default(),
            },
        );
        Ok(())
    }

    pub(crate) fn clear_after_eviction(
        &self,
        slot: &str,
        peer_id: i64,
        message_ids: &[i32],
    ) -> Result<(), UiError> {
        let slot = registry_slot(slot)?;
        for &message_id in message_ids {
            let key = (slot.clone(), peer_id, message_id);
            if let Some(root) = &self.marker_root {
                clear_stale_markers(root, &key).map_err(UiError::internal)?;
            }
            self.stale.lock().remove(&key);
        }
        Ok(())
    }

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
        let mut active = self.active.lock();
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
        let mut active = self.active.lock();
        if keys.iter().any(|key| active.contains_key(key)) {
            return Err(busy());
        }
        for key in &keys {
            active.insert(key.clone(), Access::Evicting);
        }
        Ok(self.lease(keys))
    }
}

/// Record the result of a post-edit cache eviction while the eviction lease
/// remains held. On partial failure, keep a marker so future image requests
/// bypass surviving old files until a replacement download succeeds.
pub(crate) fn finish_edit_eviction(
    registry: &Registry,
    slot: &str,
    peer_id: i64,
    message_id: i32,
    result: &MediaCacheEviction,
) -> Result<(), UiError> {
    if result.failed_paths > 0 {
        let key = (registry_slot(slot)?, peer_id, message_id);
        let needs_marker = !registry.stale.lock().contains_key(&key);
        if needs_marker {
            registry
                .start_edit(slot, peer_id, message_id)
                .map_err(UiError::internal)?;
        }
        tracing::warn!(
            slot,
            peer_id,
            message_id,
            failed_paths = result.failed_paths,
            "some edited message cache files could not be removed; bypassing old cache bytes"
        );
        return Err(UiError::new(
            "MEDIA_CACHE_EVICTION",
            "some old media cache files could not be removed",
        ));
    }
    registry.clear_after_eviction(slot, peer_id, &[message_id])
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
    // directories with a junction between the check and child operations.
    #[cfg(windows)]
    let handle = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        let handle = fs::OpenOptions::new()
            .read(true)
            // Prevent replacing the directory itself, while permitting atomic
            // child-file publication and deletion on Windows.
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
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

fn marker_stem(key: &Key) -> String {
    format!("{}_{}", key.1, key.2)
}

fn marker_directory(
    root: &Path,
    slot_name: &str,
    create: bool,
) -> io::Result<Option<(CacheDirectory, CacheDirectory, CacheDirectory)>> {
    let slot_name = registry_slot(slot_name).map_err(ui_error_to_io)?;
    let Some(root_dir) = open_directory(root, None)? else {
        return Ok(None);
    };
    let Some(slot_dir) = open_directory(&root_dir.path.join(slot_name), Some(&root_dir))? else {
        return Ok(None);
    };
    let marker_path = slot_dir.path.join(".message-media-cache");
    if create {
        match fs::create_dir(&marker_path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    let Some(markers) = open_directory(&marker_path, Some(&slot_dir))? else {
        return Ok(None);
    };
    Ok(Some((root_dir, slot_dir, markers)))
}

fn write_stale_marker(root: &Path, key: &Key) -> io::Result<()> {
    let Some((_, _, directory)) = marker_directory(root, &key.0, true)? else {
        return Err(io::Error::other("account marker directory is unavailable"));
    };
    let target = directory.path.join(format!("{}.stale", marker_stem(key)));
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if !meta.is_file() || crate::tg::is_link(&meta) || meta.len() > 128 {
            return Err(io::Error::other("invalid stale cache marker"));
        }
        return Ok(());
    }
    let temporary = directory.path.join(format!(".{}.tmp", marker_stem(key)));
    if let Ok(meta) = fs::symlink_metadata(&temporary) {
        if !meta.is_file() || crate::tg::is_link(&meta) || meta.len() > 128 {
            return Err(io::Error::other("invalid stale cache marker temp"));
        }
        fs::remove_file(&temporary)?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    file.write_all(b"stale")?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, &target)?;
    Ok(())
}

fn load_stale_state(root: &Path, key: &Key) -> io::Result<Option<StaleState>> {
    let Some((_, _, directory)) = marker_directory(root, &key.0, false)? else {
        return Ok(None);
    };
    let stale_name = format!("{}.stale", marker_stem(key));
    let stale_path = directory.path.join(&stale_name);
    let stale_meta = match fs::symlink_metadata(&stale_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !stale_meta.is_file() || crate::tg::is_link(&stale_meta) || stale_meta.len() > 128 {
        return Err(io::Error::other("invalid stale cache marker"));
    }
    Ok(Some(StaleState { fresh_paths: FxHashSet::default() }))
}

fn clear_stale_markers(root: &Path, key: &Key) -> io::Result<()> {
    let Some((root_dir, slot_dir, directory)) = marker_directory(root, &key.0, false)? else {
        return Ok(());
    };
    let prefix = format!("{}.", marker_stem(key));
    for entry in fs::read_dir(&directory.path)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(rest) = name.strip_prefix(&prefix) else {
            continue;
        };
        let valid = rest == "stale";
        if valid {
            remove_checked(&root_dir, &slot_dir, &directory, &entry.file_name(), |_| true)?;
        }
    }
    let _ = fs::remove_dir(&directory.path);
    Ok(())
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

fn owned_filename(name: &str, stems: &FxHashSet<String>, files: bool) -> bool {
    let Some((stem, variant)) = name.split_once('.') else {
        return false;
    };
    if !stems.contains(stem) {
        return false;
    }

    let (variant, extensions) = if files {
        if let Some(preview) = variant.strip_prefix("preview.") {
            let variant = match preview.split_once('.') {
                Some((version, rest)) if version.starts_with('v') && version.contains('-') => {
                    let Some((date, rev)) = version[1..].split_once('-') else {
                        return false;
                    };
                    let valid = |s: &str| s.parse::<i64>().is_ok_and(|n| n >= 0 && n.to_string() == s);
                    if !valid(date) || !valid(rev) {
                        return false;
                    }
                    rest
                }
                _ => preview,
            };
            (variant, crate::chats::TEXT_PREVIEW_EXTS)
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

fn owned_stream_chunk(name: &str, stems: &FxHashSet<String>) -> bool {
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
    let stems: FxHashSet<_> = ids.iter().map(|id| format!("{peer_id}_{id}")).collect();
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
