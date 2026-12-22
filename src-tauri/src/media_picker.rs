//! Local filesystem scanner and byte reader for the media picker.
//!
//! Exposes a constrained, single-level view over standard OS media directories
//! and user-chosen custom folders without following symlinks or junctions.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use parking_lot::RwLock;
use rustc_hash::FxHashSet;

use serde::Serialize;
use tauri::Manager;

use crate::error::UiError;
use crate::tg::is_link;

pub const MAX_PICKER_MEDIA_BYTES: u64 = 100 * 1024 * 1024;
const MAX_DETECTED_SUBFOLDERS: usize = 12;
const MAX_CUSTOM_FOLDERS: usize = 20;
const DEFAULT_MEDIA_LIMIT: u32 = 180;
const MAX_MEDIA_LIMIT: u32 = 360;

#[derive(Default)]
struct PickerRoots {
    generation: u64,
    folders: Vec<PathBuf>,
}

static ALLOWED_MEDIA_ROOTS: LazyLock<RwLock<PickerRoots>> = LazyLock::new(Default::default);

impl PickerRoots {
    fn begin_scan(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn publish(&mut self, generation: u64, folders: Vec<PathBuf>) -> bool {
        if self.generation != generation {
            return false;
        }
        self.folders = folders;
        true
    }
}

fn current_allowed_roots() -> Vec<PathBuf> {
    ALLOWED_MEDIA_ROOTS.read().folders.clone()
}

fn is_unc_or_device_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    raw.starts_with(r"\\") || raw.starts_with("//")
}

fn is_path_within_roots(canon_file: &Path, roots: &[PathBuf]) -> bool {
    let clean_file = normalize_display_path(canon_file);
    #[cfg(windows)]
    let file_str = clean_file.to_string_lossy().to_lowercase();
    roots.iter().any(|root| {
        let clean_root = normalize_display_path(root);
        #[cfg(windows)]
        {
            let root_str = clean_root.to_string_lossy().to_lowercase();
            if file_str == root_str {
                return true;
            }
            let prefix = if root_str.ends_with('\\') || root_str.ends_with('/') {
                root_str
            } else {
                format!("{root_str}\\")
            };
            file_str.starts_with(&prefix)
        }
        #[cfg(not(windows))]
        {
            clean_file.starts_with(&clean_root)
        }
    })
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalMediaFolder {
    pub id: String,
    pub name: String,
    pub path: String,
    pub kind: String,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalMediaItem {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub mime: String,
    pub size: u64,
    pub modified_ms: i64,
    pub is_video: bool,
    pub folder_name: String,
}

#[derive(Clone, Debug)]
pub(crate) struct FolderCandidate {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub kind: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MediaFilter {
    All,
    Images,
    Videos,
}

impl MediaFilter {
    fn parse(raw: &str) -> Self {
        match raw {
            "images" => Self::Images,
            "videos" => Self::Videos,
            _ => Self::All,
        }
    }

    fn matches(self, is_video: bool) -> bool {
        match self {
            Self::All => true,
            Self::Images => !is_video,
            Self::Videos => is_video,
        }
    }
}

fn classify_media(ext: &str) -> Option<(&'static str, bool)> {
    if !ext.is_ascii() {
        return None;
    }
    match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => Some(("image/jpeg", false)),
        "png" => Some(("image/png", false)),
        "webp" => Some(("image/webp", false)),
        "gif" => Some(("image/gif", false)),
        "bmp" => Some(("image/bmp", false)),
        "mp4" => Some(("video/mp4", true)),
        "webm" => Some(("video/webm", true)),
        "mov" => Some(("video/quicktime", true)),
        "mkv" => Some(("video/x-matroska", true)),
        _ => None,
    }
}

fn normalize_display_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn has_linked_ancestor(path: &Path) -> bool {
    let mut cur = PathBuf::new();
    for comp in path.components() {
        cur.push(comp);
        if matches!(comp, std::path::Component::Normal(_)) {
            match fs::symlink_metadata(&cur) {
                Ok(meta) => {
                    if is_link(&meta) {
                        return true;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
                Err(_) => return true,
            }
        }
    }
    false
}

fn validate_real_dir(path: &Path) -> Option<PathBuf> {
    if is_unc_or_device_path(path) {
        return None;
    }
    path.to_str()?;
    let meta = fs::symlink_metadata(path).ok()?;
    if is_link(&meta) || !meta.is_dir() {
        return None;
    }
    let canon = normalize_display_path(&fs::canonicalize(path).ok()?);
    if has_linked_ancestor(&canon) || has_linked_ancestor(path) {
        return None;
    }
    Some(canon)
}

fn dir_dedup_key(clean_dir: &Path) -> String {
    let text = clean_dir.to_string_lossy();
    #[cfg(windows)]
    {
        text.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        text.into_owned()
    }
}

fn folder_display_name(clean_dir: &Path) -> String {
    clean_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| clean_dir.to_string_lossy().into_owned())
}

fn count_folder_media(dir: &Path) -> u32 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut count = 0u32;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if Path::new(&name).extension().and_then(|e| e.to_str()).and_then(classify_media).is_none() {
            continue;
        }
        // DirEntry metadata does not follow links. On Windows it is already
        // available from the directory enumeration. Actual reads revalidate.
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if is_link(&meta) || !meta.is_file() {
            continue;
        }
        let size = meta.len();
        if size == 0 || size > MAX_PICKER_MEDIA_BYTES {
            continue;
        }
        count = count.saturating_add(1);
    }
    count
}

pub(crate) fn scan_media_folders(
    roots: Vec<FolderCandidate>,
    custom_paths: Vec<String>,
) -> Vec<LocalMediaFolder> {
    let mut folders = Vec::new();
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut picture_roots: Vec<PathBuf> = Vec::new();

    for cand in roots {
        let Some(clean_dir) = validate_real_dir(&cand.path) else {
            continue;
        };
        let key = dir_dedup_key(&clean_dir);
        if seen.contains(&key) {
            continue;
        }
        if cand.kind == "pictures" {
            picture_roots.push(clean_dir.clone());
        }
        let count = count_folder_media(&clean_dir);
        let always_include = matches!(
            cand.kind.as_str(),
            "screenshots" | "pictures" | "downloads" | "custom"
        );
        if !always_include && count == 0 {
            continue;
        }
        seen.insert(key);
        folders.push(LocalMediaFolder {
            id: cand.id,
            name: cand.name,
            path: clean_dir.to_string_lossy().into_owned(),
            kind: cand.kind,
            count,
        });
    }

    let mut detected_added = 0usize;
    for pic_root in picture_roots {
        if detected_added >= MAX_DETECTED_SUBFOLDERS {
            break;
        }
        let remaining = MAX_DETECTED_SUBFOLDERS.saturating_sub(detected_added);
        if remaining == 0 {
            break;
        }
        let Ok(entries) = fs::read_dir(&pic_root) else {
            continue;
        };
        // Stream subdirectories keeping only the lexicographically first `remaining`
        // validated non-empty media folders in a bounded max-heap (O(remaining) RAM).
        let mut heap: std::collections::BinaryHeap<(String, String, PathBuf, u32)> =
            std::collections::BinaryHeap::with_capacity(remaining + 1);
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                continue;
            }
            let path = entry.path();
            let sort_key = path
                .file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if heap.len() >= remaining
                && heap.peek().is_some_and(|(max_key, ..)| sort_key >= *max_key)
            {
                continue;
            }
            let Some(clean_sub) = validate_real_dir(&path) else {
                continue;
            };
            let key = dir_dedup_key(&clean_sub);
            if seen.contains(&key) || heap.iter().any(|(_, k, ..)| k == &key) {
                continue;
            }
            let count = count_folder_media(&clean_sub);
            if count == 0 {
                continue;
            }
            if heap.len() >= remaining {
                heap.pop();
            }
            heap.push((sort_key, key, clean_sub, count));
        }
        for (_, key, clean_sub, count) in heap.into_sorted_vec() {
            if detected_added >= MAX_DETECTED_SUBFOLDERS {
                break;
            }
            if !seen.insert(key.clone()) {
                continue;
            }
            folders.push(LocalMediaFolder {
                id: format!("detected:{key}"),
                name: folder_display_name(&clean_sub),
                path: clean_sub.to_string_lossy().into_owned(),
                kind: "detected".to_owned(),
                count,
            });
            detected_added += 1;
        }
    }

    let mut custom_added = 0usize;
    for raw in custom_paths {
        if custom_added >= MAX_CUSTOM_FOLDERS {
            break;
        }
        let trimmed = raw.as_str();
        if trimmed.trim().is_empty() {
            continue;
        }
        let Some(clean_dir) = validate_real_dir(Path::new(trimmed)) else {
            continue;
        };
        let key = dir_dedup_key(&clean_dir);
        if !seen.insert(key.clone()) {
            continue;
        }
        let count = count_folder_media(&clean_dir);
        folders.push(LocalMediaFolder {
            id: format!("custom:{key}"),
            name: folder_display_name(&clean_dir),
            path: clean_dir.to_string_lossy().into_owned(),
            kind: "custom".to_owned(),
            count,
        });
        custom_added += 1;
    }

    folders
}

pub(crate) fn scan_media_items(
    folder_paths: &[String],
    filter: &str,
    limit: Option<u32>,
) -> Vec<LocalMediaItem> {
    let media_filter = MediaFilter::parse(filter);
    let max_items = limit
        .unwrap_or(DEFAULT_MEDIA_LIMIT)
        .clamp(1, MAX_MEDIA_LIMIT) as usize;

    let mut seen_folders: FxHashSet<String> = FxHashSet::default();
    // Only the best max_items entries need deduplication. Once displaced,
    // an unchanged candidate cannot return as the selection gets stricter.
    let mut seen_items: FxHashSet<String> = FxHashSet::default();
    let mut items: Vec<LocalMediaItem> = Vec::new();
    let order = |a: &LocalMediaItem, b: &LocalMediaItem| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    };

    for raw_folder in folder_paths {
        let trimmed = raw_folder.as_str();
        if trimmed.trim().is_empty() {
            continue;
        }
        let Some(clean_dir) = validate_real_dir(Path::new(trimmed)) else {
            continue;
        };
        if !seen_folders.insert(dir_dedup_key(&clean_dir)) {
            continue;
        }
        let folder_name = folder_display_name(&clean_dir);
        let Ok(entries) = fs::read_dir(&clean_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let entry_path = entry.path();
            let Some(ext_raw) = entry_path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let Some((mime, is_video)) = classify_media(ext_raw) else {
                continue;
            };
            if !media_filter.matches(is_video) {
                continue;
            }
            // DirEntry::metadata does not follow links and reuses directory
            // enumeration data on Windows. Reads validate the selected file again.
            let Ok(meta) = entry.metadata() else { continue };
            let size = meta.len();
            if is_link(&meta) || !meta.is_file() || size == 0 || size > MAX_PICKER_MEDIA_BYTES {
                continue;
            }
            let modified_ms = meta.modified().ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if items.len() == max_items && modified_ms < items[max_items - 1].modified_ms {
                continue;
            }
            let Some(clean_item) = fs::canonicalize(&entry_path)
                .ok()
                .map(|p| normalize_display_path(&p))
            else {
                continue;
            };
            if !is_path_within_roots(&clean_item, std::slice::from_ref(&clean_dir)) {
                continue;
            }
            let Some(item_path_str) = clean_item.to_str() else {
                continue;
            };
            let Some(name) = clean_item.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let item = LocalMediaItem {
                path: item_path_str.to_owned(),
                name: name.to_owned(),
                ext: ext_raw.to_ascii_lowercase(),
                mime: mime.to_owned(),
                size,
                modified_ms,
                is_video,
                folder_name: folder_name.clone(),
            };
            let Err(pos) = items.binary_search_by(|other| order(other, &item)) else {
                continue;
            };
            if pos < max_items && seen_items.insert(dir_dedup_key(&clean_item)) {
                if items.len() == max_items {
                    if let Some(displaced) = items.pop() {
                        seen_items.remove(&dir_dedup_key(Path::new(&displaced.path)));
                    }
                }
                items.insert(pos, item);
            }
        }
    }

    items
}

fn read_media_exact(mut reader: impl std::io::Read, size: u64) -> Result<Vec<u8>, UiError> {
    use std::io::Read;
    if size == 0 || size > MAX_PICKER_MEDIA_BYTES {
        return Err(UiError::new("INVALID_MEDIA", "media file is empty or exceeds size limit"));
    }
    // Grow in stages in case the file shrank. Reserve at most the advertised
    // size plus one byte to detect changes since the cache key was calculated.
    let limit = size as usize + 1;
    let mut chunk = limit.min(4 * 1024 * 1024 + 1);
    let mut bytes = Vec::with_capacity(chunk);
    loop {
        let read = reader.by_ref().take(chunk as u64).read_to_end(&mut bytes)?;
        if read < chunk || bytes.len() == limit {
            break;
        }
        chunk = bytes.len().min(limit - bytes.len());
        bytes.try_reserve_exact(chunk).map_err(UiError::internal)?;
    }
    if bytes.len() as u64 != size {
        return Err(UiError::new("INVALID_MEDIA", "media size changed during read"));
    }
    Ok(bytes)
}

fn same_open_file(left: &fs::File, right: &fs::File) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (Ok(left), Ok(right)) = (left.metadata(), right.metadata()) else {
            return false;
        };
        left.dev() == right.dev() && left.ino() == right.ino()
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };

        let identity = |file: &fs::File| {
            let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
            // SAFETY: the live file handle is valid and the output is read only on success.
            let ok = unsafe {
                GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr())
            };
            if ok == 0 {
                return None;
            }
            // SAFETY: GetFileInformationByHandle initialized the structure on success.
            let info = unsafe { info.assume_init() };
            Some((
                info.dwVolumeSerialNumber,
                (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            ))
        };
        identity(left).is_some_and(|left_id| identity(right) == Some(left_id))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let (Ok(left), Ok(right)) = (left.metadata(), right.metadata()) else {
            return false;
        };
        left.len() == right.len() && left.modified().ok() == right.modified().ok()
    }
}

fn open_validated_media_file(path: &Path) -> Result<fs::File, UiError> {
    if has_linked_ancestor(path) {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "symbolic links and junctions are not allowed",
        ));
    }
    let meta = fs::symlink_metadata(path)?;
    if is_link(&meta) {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "symbolic links and junctions are not allowed",
        ));
    }
    if !meta.is_file() {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "selected path is not a regular file",
        ));
    }
    if meta.len() > MAX_PICKER_MEDIA_BYTES {
        return Err(UiError::new(
            "INVALID_MEDIA",
            format!("media file exceeds {} bytes limit", MAX_PICKER_MEDIA_BYTES),
        ));
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.is_ascii())
        .ok_or_else(|| UiError::new("INVALID_MEDIA", "unsupported media file extension"))?;
    if classify_media(ext).is_none() {
        return Err(UiError::new(
            "INVALID_MEDIA",
            format!("unsupported media file extension: {ext}"),
        ));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let opened_meta = file.metadata()?;
    if !opened_meta.is_file() || is_link(&opened_meta) {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "selected path is not a regular file",
        ));
    }
    if opened_meta.len() != meta.len() {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "media file changed before read",
        ));
    }
    Ok(file)
}

#[cfg(test)]
pub(crate) fn read_validated_media_file(path: &Path) -> Result<Vec<u8>, UiError> {
    let file = open_validated_media_file(path)?;
    let size = file.metadata()?.len();
    read_media_exact(file, size)
}

pub(crate) fn read_validated_media_file_in_roots(
    path: &Path,
    roots: &[PathBuf],
) -> Result<Vec<u8>, UiError> {
    if is_unc_or_device_path(path) {
        return Err(UiError::new(
            "PATH_NOT_ALLOWED",
            "network/UNC paths are not allowed",
        ));
    }
    let file = open_validated_media_file(path)?;
    let canon = fs::canonicalize(path)?;
    if roots.is_empty() || !is_path_within_roots(&canon, roots) {
        return Err(UiError::new(
            "PATH_NOT_ALLOWED",
            "media path is outside allowed picker folders",
        ));
    }
    // The canonical path must still resolve to the exact file opened before
    // the root check. This catches a parent directory replaced with a symlink
    // between path validation and open, including same-sized files.
    let canonical_file = open_validated_media_file(&canon)?;
    if !same_open_file(&file, &canonical_file) {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "media path changed during validation",
        ));
    }
    let size = file.metadata()?.len();
    read_media_exact(file, size)
}

pub async fn list_local_media_folders(
    app: tauri::AppHandle,
    custom_folders: Vec<String>,
) -> Result<Vec<LocalMediaFolder>, UiError> {
    // Reserve the scan before any I/O. A slow previous scan must not restore
    // its folder list after a newer one has completed.
    let generation = ALLOWED_MEDIA_ROOTS.write().begin_scan();
    let mut roots = Vec::new();
    let mut screenshots_dir: Option<PathBuf> = None;
    if let Ok(pictures) = app.path().picture_dir() {
        screenshots_dir = Some(pictures.join("Screenshots"));
        roots.push(FolderCandidate {
            id: "pictures".to_owned(),
            name: "Изображения".to_owned(),
            path: pictures.clone(),
            kind: "pictures".to_owned(),
        });
        roots.push(FolderCandidate {
            id: "camera-roll".to_owned(),
            name: "Камера".to_owned(),
            path: pictures.join("Camera Roll"),
            kind: "detected".to_owned(),
        });
        roots.push(FolderCandidate {
            id: "saved-pictures".to_owned(),
            name: "Сохранённые".to_owned(),
            path: pictures.join("Saved Pictures"),
            kind: "detected".to_owned(),
        });
    }
    if let Ok(videos) = app.path().video_dir() {
        roots.push(FolderCandidate {
            id: "videos".to_owned(),
            name: "Видео".to_owned(),
            path: videos,
            kind: "videos".to_owned(),
        });
    }
    if let Ok(downloads) = app.path().download_dir() {
        roots.push(FolderCandidate {
            id: "downloads".to_owned(),
            name: "Загрузки".to_owned(),
            path: downloads,
            kind: "downloads".to_owned(),
        });
    }
    if let Ok(desktop) = app.path().desktop_dir() {
        roots.push(FolderCandidate {
            id: "desktop".to_owned(),
            name: "Рабочий стол".to_owned(),
            path: desktop,
            kind: "desktop".to_owned(),
        });
    }

    tauri::async_runtime::spawn_blocking(move || {
        if let Some(screenshots) = screenshots_dir {
            if screenshots.exists() {
                roots.insert(
                    0,
                    FolderCandidate {
                        id: "screenshots".to_owned(),
                        name: "Скриншоты".to_owned(),
                        path: screenshots,
                        kind: "screenshots".to_owned(),
                    },
                );
            }
        }
        let folders = scan_media_folders(roots, custom_folders);
        // scan_media_folders already deduplicates canonical paths. Validate
        // again after the scan, without holding the readers' lock across I/O.
        let allowed = folders
            .iter()
            .filter_map(|folder| validate_real_dir(Path::new(&folder.path)))
            .collect();
        let published = ALLOWED_MEDIA_ROOTS.write().publish(generation, allowed);
        if !published {
            return Err(UiError::new("MEDIA_SCAN_CHANGED", "the folder list was refreshed"));
        }
        Ok(folders)
    })
    .await
    .map_err(UiError::internal)?
}

pub async fn list_local_media(
    folder_paths: Vec<String>,
    filter: String,
    limit: Option<u32>,
) -> Result<Vec<LocalMediaItem>, UiError> {
    tauri::async_runtime::spawn_blocking(move || {
        let roots = current_allowed_roots();
        let allowed: Vec<String> = folder_paths
            .into_iter()
            .filter_map(|raw| validate_real_dir(Path::new(&raw)))
            .filter(|dir| is_path_within_roots(dir, &roots))
            .filter_map(|dir| dir.into_os_string().into_string().ok())
            .collect();
        scan_media_items(&allowed, &filter, limit)
    })
    .await
    .map_err(UiError::internal)
}

pub async fn read_local_media_bytes(path: String) -> Result<Vec<u8>, UiError> {
    let trimmed = path;
    if trimmed.trim().is_empty() {
        return Err(UiError::new("INVALID_MEDIA", "empty media path"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let roots = current_allowed_roots();
        read_validated_media_file_in_roots(Path::new(&trimmed), &roots)
    })
    .await
    .map_err(UiError::internal)?
}

pub use local_thumb_cache::{clear_local_thumbs_dir, local_media_thumb, local_thumbs_dir};

mod local_thumb_cache {
    use super::{
        classify_media, current_allowed_roots, is_path_within_roots, normalize_display_path,
        MAX_PICKER_MEDIA_BYTES,
    };
    use crate::error::UiError;
    use crate::tg::is_link;
    use image::codecs::jpeg::JpegEncoder;
    use image::metadata::Orientation;
    #[cfg(test)]
    use image::Rgb;
    use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbImage};
    use parking_lot::{Mutex, MutexGuard};
    use rustc_hash::FxHashMap;
    use sha2::{Digest, Sha256};
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::Manager;
    use tokio::sync::Semaphore;

    const LOCAL_THUMBS_SUBDIR: &str = "local-thumbs";
    const THUMB_CACHE_VERSION: &str = "v1";
    const THUMB_MAX_DIM: u32 = 280;
    const THUMB_INPUT_BUFFER: usize = 64 * 1024;
    const THUMB_JPEG_QUALITY: u8 = 78;
    const THUMB_MAX_INPUT_DIM: u32 = 16_384;
    const THUMB_MAX_PIXELS: u64 = 36_000_000;
    const THUMB_MAX_ALLOC_BYTES: u64 = 192 * 1024 * 1024;
    const MAX_LOCAL_THUMB_FILES: usize = 400;
    const MAX_LOCAL_THUMB_BYTES: u64 = 12 * 1024 * 1024;

    static THUMB_SEM: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(3)));
    static TEMP_ID: AtomicU64 = AtomicU64::new(0);

    // A cache clear retires only work started for that directory. Weak entries
    // keep no directory alive between jobs, even with many temporary roots.
    type Epochs = FxHashMap<String, std::sync::Weak<()>>;
    static THUMB_CACHE_LOCK: LazyLock<Mutex<Epochs>> = LazyLock::new(Default::default);

    fn lock_epochs() -> MutexGuard<'static, Epochs> {
        THUMB_CACHE_LOCK.lock()
    }

    fn epoch_key(root: &Path) -> String {
        super::dir_dedup_key(&normalize_display_path(root))
    }

    fn start_job(root: &Path) -> Arc<()> {
        let key = epoch_key(root);
        let mut epochs = lock_epochs();
        if let Some(current) = epochs.get(&key).and_then(std::sync::Weak::upgrade) {
            return current;
        }
        epochs.retain(|_, job| job.strong_count() != 0);
        let job = Arc::new(());
        epochs.insert(key, Arc::downgrade(&job));
        job
    }

    fn lock_current(root: &Path, job: &Arc<()>) -> Option<MutexGuard<'static, Epochs>> {
        let epochs = lock_epochs();
        let current = epochs.get(&epoch_key(root))?.upgrade()?;
        Arc::ptr_eq(&current, job).then_some(epochs)
    }

    fn plain_dir(path: &Path) -> io::Result<()> {
        let meta = fs::symlink_metadata(path)?;
        if meta.is_dir() && !is_link(&meta) {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "thumbnail cache path is not a plain directory",
            ))
        }
    }

    pub fn local_thumbs_dir(media_cache_root: &Path) -> PathBuf {
        media_cache_root.join(LOCAL_THUMBS_SUBDIR)
    }

    fn ensure_dirs(media_cache_root: &Path) -> io::Result<PathBuf> {
        if fs::symlink_metadata(media_cache_root).is_ok() {
            plain_dir(media_cache_root)?;
        } else {
            fs::create_dir_all(media_cache_root)?;
            plain_dir(media_cache_root)?;
        }
        let dir = local_thumbs_dir(media_cache_root);
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        plain_dir(&dir)?;
        Ok(dir)
    }

    pub fn clear_local_thumbs_dir(media_cache_root: &Path) {
        let mut epochs = lock_epochs();
        epochs.remove(&epoch_key(media_cache_root));

        let dir = media_cache_root.join(LOCAL_THUMBS_SUBDIR);
        if plain_dir(media_cache_root).is_err() || plain_dir(&dir).is_err() {
            return;
        }
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                if plain_dir(media_cache_root).is_err() || plain_dir(&dir).is_err() {
                    return;
                }
                let path = entry.path();
                if fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && !is_link(&m)) {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }

    fn hit(dest: &Path) -> io::Result<bool> {
        match fs::symlink_metadata(dest) {
            Ok(m) if m.is_file() && !is_link(&m) => {
                if m.len() > 0 {
                    Ok(true)
                } else {
                    let _ = fs::remove_file(dest);
                    Ok(false)
                }
            }
            Ok(_) => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unexpected thumbnail cache entry",
            )),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    fn prune(dir: &Path, keep: &Path) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut total_bytes: u64 = fs::symlink_metadata(keep).map(|m| m.len()).unwrap_or(0);
        let mut candidates: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path == keep {
                continue;
            }
            let ext = path.extension().and_then(|s| s.to_str());
            if ext == Some("tmp") {
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    let stale = meta
                        .modified()
                        .ok()
                        .and_then(|m| SystemTime::now().duration_since(m).ok())
                        .is_some_and(|age| age > std::time::Duration::from_secs(300));
                    if stale && meta.is_file() && !is_link(&meta) {
                        let _ = fs::remove_file(&path);
                    }
                }
                continue;
            }
            if ext != Some("jpg") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() && !is_link(&meta) {
                    let len = meta.len();
                    total_bytes = total_bytes.saturating_add(len);
                    candidates.push((
                        meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                        len,
                        path,
                    ));
                }
            }
        }

        let max_other_files = MAX_LOCAL_THUMB_FILES.saturating_sub(1);
        if candidates.len() <= max_other_files && total_bytes <= MAX_LOCAL_THUMB_BYTES {
            return;
        }
        candidates.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
        let mut remaining_others = candidates.len();
        for (modified, len, path) in candidates {
            if remaining_others <= max_other_files && total_bytes <= MAX_LOCAL_THUMB_BYTES {
                break;
            }
            // Enumeration metadata can be stale. Recheck before removing a file.
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.is_file()
                || is_link(&meta)
                || meta.len() != len
                || meta.modified().ok() != Some(modified)
            {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                remaining_others -= 1;
                total_bytes = total_bytes.saturating_sub(len);
            }
        }
    }

    fn flatten_to_rgb8(img: DynamicImage) -> RgbImage {
        if !img.color().has_alpha() {
            return img.into_rgb8();
        }
        let rgba = img.into_rgba8();
        let (w, h) = rgba.dimensions();
        let (mr, mg, mb) = (26u16, 29u16, 36u16);
        let mut raw = Vec::with_capacity(rgba.as_raw().len() / 4 * 3);
        for px in rgba.as_raw().chunks_exact(4) {
            let a = u16::from(px[3]);
            let inv = 255u16 - a;
            raw.push(((u16::from(px[0]) * a + mr * inv + 127) / 255) as u8);
            raw.push(((u16::from(px[1]) * a + mg * inv + 127) / 255) as u8);
            raw.push(((u16::from(px[2]) * a + mb * inv + 127) / 255) as u8);
        }
        RgbImage::from_raw(w, h, raw).expect("flattened RGB buffer size matches dimensions")
    }

    // Keep the decoder within the validated length even if a file grows during
    // decoding. Image formats can seek, including relative to the original EOF.
    struct ThumbInput<R> {
        inner: R,
        len: u64,
        pos: u64,
    }

    impl<R: Read> Read for ThumbInput<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let limit = buf.len().min(self.len.saturating_sub(self.pos) as usize);
            let n = self.inner.read(&mut buf[..limit])?;
            self.pos += n as u64;
            Ok(n)
        }
    }

    impl<R: Seek> Seek for ThumbInput<R> {
        fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
            let target = match from {
                SeekFrom::End(d) => SeekFrom::Start(self.len.checked_add_signed(d)
                    .ok_or(io::ErrorKind::InvalidInput)?),
                other => other,
            };
            self.pos = self.inner.seek(target)?;
            Ok(self.pos)
        }
    }

    fn encode_thumb_jpeg(input: impl io::BufRead + Seek, fallback_format: ImageFormat) -> Result<Vec<u8>, UiError> {
        let mut reader = ImageReader::new(input)
            .with_guessed_format()
            .map_err(UiError::internal)?;
        if reader.format().is_none() {
            reader.set_format(fallback_format);
        }
        let mut limits = Limits::default();
        limits.max_image_width = Some(THUMB_MAX_INPUT_DIM);
        limits.max_image_height = Some(THUMB_MAX_INPUT_DIM);
        limits.max_alloc = Some(THUMB_MAX_ALLOC_BYTES);
        reader.limits(limits);

        let mut decoder = reader.into_decoder().map_err(UiError::internal)?;
        let (width, height) = decoder.dimensions();
        if width == 0
            || height == 0
            || u64::from(width).saturating_mul(u64::from(height)) > THUMB_MAX_PIXELS
        {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "unsupported image dimensions for thumbnail",
            ));
        }

        let orientation = decoder
            .orientation()
            .unwrap_or(Orientation::NoTransforms);
        let img = DynamicImage::from_decoder(decoder).map_err(UiError::internal)?;
        let mut thumb = img.thumbnail(THUMB_MAX_DIM, THUMB_MAX_DIM);
        drop(img);
        thumb.apply_orientation(orientation);
        let rgb = flatten_to_rgb8(thumb);
        let mut jpeg = Vec::with_capacity(16 * 1024);
        JpegEncoder::new_with_quality(&mut jpeg, THUMB_JPEG_QUALITY)
            .encode_image(&rgb)
            .map_err(UiError::internal)?;
        Ok(jpeg)
    }

    fn publish_thumb(
        media_cache_root: &Path,
        name: &str,
        start_epoch: Arc<()>,
        jpeg: &[u8],
    ) -> io::Result<Option<PathBuf>> {
        let Some(_guard) = lock_current(media_cache_root, &start_epoch) else {
            return Ok(None);
        };
        let dir = ensure_dirs(media_cache_root)?;
        let dest = dir.join(name);
        if !hit(&dest)? {
            let (tmp, mut file) = loop {
                let id = TEMP_ID.fetch_add(1, Ordering::Relaxed);
                let tmp = dir.join(format!("{name}.{}.{id}.tmp", std::process::id()));
                match OpenOptions::new().write(true).create_new(true).open(&tmp) {
                    Ok(f) => break (tmp, f),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e),
                }
            };
            let write_res = file.write_all(jpeg).and_then(|()| file.flush());
            drop(file);
            if let Err(e) = write_res.and_then(|()| fs::rename(&tmp, &dest)) {
                let _ = fs::remove_file(&tmp);
                if hit(&dest).unwrap_or(false) {
                    return Ok(Some(normalize_display_path(&dest)));
                }
                return Err(e);
            }
            prune(&dir, &dest);
        }
        Ok(Some(normalize_display_path(&dest)))
    }

    #[cfg(test)]
    pub(crate) fn generate_local_media_thumb_in_roots(
        media_cache_root: &Path,
        path: &Path,
        roots: &[PathBuf],
    ) -> Result<Option<PathBuf>, UiError> {
        let start_epoch = start_job(media_cache_root);
        generate_local_media_thumb_in_roots_at_epoch(media_cache_root, path, roots, start_epoch)
    }

    pub(crate) fn generate_local_media_thumb_in_roots_at_epoch(
        media_cache_root: &Path,
        path: &Path,
        roots: &[PathBuf],
        start_epoch: Arc<()>,
    ) -> Result<Option<PathBuf>, UiError> {
        let raw_path = path.to_string_lossy();
        if raw_path.starts_with("\\\\") || raw_path.starts_with("//") {
            return Err(UiError::new(
                "PATH_NOT_ALLOWED",
                "network and device paths are not allowed",
            ));
        }
        if super::has_linked_ancestor(path) {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "symbolic links and junctions are not allowed",
            ));
        }
        let meta = fs::symlink_metadata(path)?;
        if is_link(&meta) || !meta.is_file() {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "selected path is not a regular media file",
            ));
        }
        if meta.len() == 0 || meta.len() > MAX_PICKER_MEDIA_BYTES {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "media file is empty or exceeds size limit",
            ));
        }
        let canon = fs::canonicalize(path)?;
        if roots.is_empty() || !is_path_within_roots(&canon, roots) {
            return Err(UiError::new(
                "PATH_NOT_ALLOWED",
                "media path is outside allowed picker folders",
            ));
        }
        let ext = canon
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| s.is_ascii())
            .ok_or_else(|| UiError::new("INVALID_MEDIA", "unsupported media file extension"))?
            .to_ascii_lowercase();
        let Some((_, is_video)) = classify_media(&ext) else {
            return Err(UiError::new(
                "INVALID_MEDIA",
                format!("unsupported media file extension: {ext}"),
            ));
        };
        if is_video {
            return Ok(None);
        }
        let fallback_format = match ext.as_str() {
            "jpg" | "jpeg" => ImageFormat::Jpeg,
            "png" => ImageFormat::Png,
            "webp" => ImageFormat::WebP,
            "gif" => ImageFormat::Gif,
            "bmp" => ImageFormat::Bmp,
            _ => return Ok(None),
        };

        let file = File::open(&canon)?;
        let file_meta = file.metadata()?;
        let size = file_meta.len();
        if !file_meta.is_file() || size == 0 || size > MAX_PICKER_MEDIA_BYTES {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "media file is invalid or exceeds size limit",
            ));
        }
        // Keep the native timestamp precision. Equal-sized edits can share a millisecond.
        let modified_ns = file_meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);

        let clean_canon = normalize_display_path(&canon);
        let mut hasher = Sha256::new();
        hasher.update(THUMB_CACHE_VERSION.as_bytes());
        hasher.update(b"\0");
        hasher.update(clean_canon.to_string_lossy().as_bytes());
        hasher.update(b"\0");
        hasher.update(size.to_le_bytes());
        hasher.update(modified_ns.to_le_bytes());
        let digest = hex::encode(hasher.finalize());
        let name = format!("{}.jpg", &digest[..32]);

        {
            let Some(_guard) = lock_current(media_cache_root, &start_epoch) else {
                return Ok(None);
            };
            let dir = ensure_dirs(media_cache_root)?;
            let dest = dir.join(&name);
            if hit(&dest)? {
                return Ok(Some(normalize_display_path(&dest)));
            }
        }

        // Avoid holding an additional full input file (up to 100 MiB per job)
        // alongside the decoded pixels. Always use the same validated handle.
        let input = ThumbInput { inner: &file, len: size, pos: 0 };
        let jpeg = encode_thumb_jpeg(BufReader::with_capacity(THUMB_INPUT_BUFFER, input), fallback_format)?;
        let after = file.metadata()?;
        if after.len() != size || after.modified().ok() != file_meta.modified().ok() {
            return Err(UiError::new("INVALID_MEDIA", "media changed during thumbnail generation"));
        }
        publish_thumb(media_cache_root, &name, start_epoch, &jpeg).map_err(UiError::internal)
    }

    pub async fn local_media_thumb(
        app: tauri::AppHandle,
        path: String,
    ) -> Result<Option<String>, UiError> {
        let trimmed = path;
        if trimmed.trim().is_empty() {
            return Err(UiError::new("INVALID_MEDIA", "empty media path"));
        }
        let media_cache_root = app
            .path()
            .app_cache_dir()
            .map_err(UiError::internal)?
            .join("media");
        let start_epoch = start_job(&media_cache_root);
        let permit = THUMB_SEM
            .clone()
            .acquire_owned()
            .await
            .map_err(UiError::internal)?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let roots = current_allowed_roots();
            generate_local_media_thumb_in_roots_at_epoch(
                &media_cache_root,
                Path::new(&trimmed),
                &roots,
                start_epoch,
            )
            .map(|opt| opt.map(|p| p.to_string_lossy().into_owned()))
        })
        .await
        .map_err(UiError::internal)?
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use image::{Rgba, RgbaImage};
        use std::time::Duration;

        fn make_temp_dir(label: &str) -> PathBuf {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "project_alpha_local_thumbs_{label}_{}_{}",
                std::process::id(),
                nanos
            ));
            fs::create_dir_all(&dir).unwrap();
            dir
        }

        #[test]
        fn thumbnail_input_keeps_the_validated_eof_across_seeks() {
            let mut input = ThumbInput { inner: io::Cursor::new(b"12345extra"), len: 5, pos: 0 };
            let mut buf = [0; 10];
            assert_eq!(input.read(&mut buf).unwrap(), 5);
            assert_eq!(input.read(&mut buf).unwrap(), 0);
            assert_eq!(input.seek(SeekFrom::End(-2)).unwrap(), 3);
            assert_eq!(input.read(&mut buf).unwrap(), 2);
            assert_eq!(&buf[..2], b"45");
            assert!(input.seek(SeekFrom::End(-6)).is_err());
            input.seek(SeekFrom::Start(6)).unwrap();
            assert_eq!(input.read(&mut buf).unwrap(), 0);
        }

        #[test]
        fn streaming_thumbnail_matches_buffered_jpeg_without_reading_the_full_input() {
            struct Counted<'a>(io::Cursor<&'a [u8]>, usize);
            impl Read for Counted<'_> {
                fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                    let n = self.0.read(buf)?;
                    self.1 += n;
                    Ok(n)
                }
            }
            impl Seek for Counted<'_> {
                fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
                    self.0.seek(from)
                }
            }
            let mut data = io::Cursor::new(Vec::new());
            RgbImage::from_pixel(8, 8, Rgb([3, 100, 50])).write_to(&mut data, ImageFormat::Bmp).unwrap();
            data.get_mut().resize(4 * 1024 * 1024, 0);
            let expected = encode_thumb_jpeg(io::Cursor::new(data.get_ref()), ImageFormat::Bmp).unwrap();
            let len = data.get_ref().len() as u64;
            let mut source = Counted(io::Cursor::new(data.get_ref()), 0);
            let input = ThumbInput { inner: &mut source, len, pos: 0 };
            let jpeg = encode_thumb_jpeg(BufReader::with_capacity(THUMB_INPUT_BUFFER, input), ImageFormat::Bmp).unwrap();
            assert_eq!(jpeg, expected);
            assert!(source.1 < len as usize / 10, "{} bytes read for a small bitmap", source.1);
        }

        #[test]
        fn thumbnail_maintenance_respects_same_size_edits_within_one_millisecond() {
            let root = make_temp_dir("quick-edit");
            let cache = root.join("cache");
            let roots = [normalize_display_path(&fs::canonicalize(&root).unwrap())];
            let path = root.join("current.bmp");
            let write = |color, micros| {
                RgbImage::from_pixel(4, 4, Rgb(color)).save(&path).unwrap();
                let file = File::options().write(true).open(&path).unwrap();
                let time = UNIX_EPOCH + Duration::from_secs(1_000_000_000) + Duration::from_micros(micros);
                file.set_modified(time).unwrap();
                drop(file);
                let meta = fs::metadata(&path).unwrap();
                (meta.modified().unwrap(), meta.len())
            };
            let generate = || generate_local_media_thumb_in_roots(&cache, &path, &roots).unwrap().unwrap();
            let (red_time, red_len) = write([255, 0, 0], 100);
            let red = generate();
            let (blue_time, blue_len) = write([0, 0, 255], 900);
            assert_eq!(red_len, blue_len);
            if red_time != blue_time {
                let blue = generate();
                let pixel = image::open(&blue).unwrap().to_rgb8().get_pixel(0, 0).0;
                assert!(pixel[2] > pixel[0], "the cached thumbnail shows the previous image");
                assert_ne!(red, blue);
            }
            fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn generates_flattens_caches_and_invalidates_on_mtime_change() {
            let root = make_temp_dir("gen");
            let media_dir = root.join("Pictures");
            let cache_root = root.join("cache").join("media");
            fs::create_dir_all(&media_dir).unwrap();

            let png_path = media_dir.join("alpha.png");
            let mut img = RgbaImage::new(600, 300);
            for pixel in img.pixels_mut() {
                *pixel = Rgba([255, 0, 0, 128]);
            }
            img.save_with_format(&png_path, ImageFormat::Png).unwrap();
            let roots = vec![normalize_display_path(&fs::canonicalize(&media_dir).unwrap())];

            let first = generate_local_media_thumb_in_roots(&cache_root, &png_path, &roots)
                .unwrap()
                .expect("png should produce thumb");
            assert!(first.is_file());
            assert_eq!(
                first.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()),
                Some(LOCAL_THUMBS_SUBDIR)
            );
            let decoded = ImageReader::open(&first).unwrap().decode().unwrap();
            assert!(decoded.width() <= THUMB_MAX_DIM && decoded.height() <= THUMB_MAX_DIM);

            let second = generate_local_media_thumb_in_roots(&cache_root, &png_path, &roots)
                .unwrap()
                .expect("cache hit");
            assert_eq!(first, second);

            // Bumping mtime must produce a different cache key.
            let f = fs::OpenOptions::new().write(true).open(&png_path).unwrap();
            f.set_modified(SystemTime::now() + Duration::from_secs(60))
                .unwrap();
            drop(f);
            let third = generate_local_media_thumb_in_roots(&cache_root, &png_path, &roots)
                .unwrap()
                .expect("updated mtime");
            assert_ne!(first, third);

            let _ = fs::remove_dir_all(&root);
        }

        #[test]
        fn rejects_outside_roots_and_returns_none_for_video() {
            let root = make_temp_dir("guard");
            let allowed = root.join("allowed");
            let outside = root.join("outside");
            let cache_root = root.join("cache").join("media");
            fs::create_dir_all(&allowed).unwrap();
            fs::create_dir_all(&outside).unwrap();

            let video = allowed.join("clip.mp4");
            let outside_img = outside.join("secret.jpg");
            fs::write(&video, b"mp4").unwrap();
            fs::write(&outside_img, b"jpg").unwrap();

            let roots = vec![normalize_display_path(&fs::canonicalize(&allowed).unwrap())];
            assert!(generate_local_media_thumb_in_roots(&cache_root, &video, &roots)
                .unwrap()
                .is_none());
            let err = generate_local_media_thumb_in_roots(&cache_root, &outside_img, &roots)
                .unwrap_err();
            assert_eq!(err.code, "PATH_NOT_ALLOWED");

            let _ = fs::remove_dir_all(&root);
        }

        #[test]
        fn clear_removes_thumbs_preserves_slot_and_blocks_stale_publish() {
            let root = make_temp_dir("clear");
            let cache_root = root.join("media");
            let thumbs = ensure_dirs(&cache_root).unwrap();
            fs::write(thumbs.join("old.jpg"), b"old").unwrap();
            fs::write(thumbs.join("old.tmp"), b"tmp").unwrap();
            fs::create_dir_all(cache_root.join("111")).unwrap();
            fs::write(cache_root.join("111").join("keep.bin"), b"keep").unwrap();

            let start_epoch = start_job(&cache_root);
            let other = root.join("other");
            let other_epoch = start_job(&other);
            clear_local_thumbs_dir(&cache_root);
            assert!(publish_thumb(&other, "keep.jpg", other_epoch, b"keep")
                .unwrap()
                .is_some());
            assert!(publish_thumb(&cache_root, "late.jpg", start_epoch, b"late")
                .unwrap()
                .is_none());
            assert!(!thumbs.join("late.jpg").exists());
            assert!(!thumbs.join("old.jpg").exists());
            assert!(!thumbs.join("old.tmp").exists());
            assert_eq!(
                fs::read(cache_root.join("111").join("keep.bin")).unwrap(),
                b"keep"
            );

            let _ = fs::remove_dir_all(&root);
        }

        #[test]
        fn prune_enforces_file_cap_and_preserves_keep() {
            let root = make_temp_dir("prune");
            let keep = root.join("000.jpg");
            fs::write(&keep, b"keep").unwrap();
            for n in 0..MAX_LOCAL_THUMB_FILES {
                fs::write(root.join(format!("other-{n}.jpg")), b"x").unwrap();
            }
            prune(&root, &keep);
            assert!(keep.is_file());
            assert_eq!(fs::read_dir(&root).unwrap().count(), MAX_LOCAL_THUMB_FILES);
            let _ = fs::remove_dir_all(&root);
        }

        #[test]
        fn prune_obeys_byte_limit_and_ignores_non_cache_entries() {
            let root = make_temp_dir("bytes");
            let keep = root.join("keep.jpg");
            let old = root.join("old.jpg");
            fs::write(&keep, b"keep").unwrap();
            File::create(&old).unwrap().set_len(MAX_LOCAL_THUMB_BYTES).unwrap();
            fs::create_dir(root.join("dir.jpg")).unwrap();
            fs::write(root.join("fresh.tmp"), b"in progress").unwrap();
            fs::write(root.join("other.bin"), b"unrelated").unwrap();
            prune(&root, &keep);
            assert!(!old.exists());
            assert_eq!(fs::read(&keep).unwrap(), b"keep");
            assert!(root.join("dir.jpg").is_dir());
            assert!(root.join("fresh.tmp").is_file());
            assert!(root.join("other.bin").is_file());
            let _ = fs::remove_dir_all(&root);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_media_picker_{label}_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_file_with_time(path: &Path, bytes: &[u8], mtime: SystemTime) {
        let file = fs::File::create(path).unwrap();
        use std::io::Write;
        (&file).write_all(bytes).unwrap();
        file.set_modified(mtime).unwrap();
    }

    #[test]
    fn late_scan_cannot_restore_a_folder_the_user_removed() {
        let mut roots = PickerRoots::default();
        let older = roots.begin_scan();
        let current = roots.begin_scan();
        let kept = PathBuf::from("pictures");
        assert!(roots.publish(current, vec![kept.clone()]));
        assert!(!roots.publish(older, vec![PathBuf::from("removed")]));
        assert_eq!(roots.folders, [kept]);
        let empty = roots.begin_scan();
        assert!(roots.publish(empty, Vec::new()));
        assert!(roots.folders.is_empty());
    }

    #[test]
    fn scan_media_folders_discovers_subfolders_and_custom_folders() {
        let root = make_temp_dir("folders");
        let pictures = root.join("Pictures");
        let screenshots = pictures.join("Screenshots");
        let camera_roll = pictures.join("Camera Roll");
        let telegram_sub = pictures.join("Telegram");
        let empty_sub = pictures.join("EmptySub");
        let videos = root.join("Videos");
        let downloads = root.join("Downloads");
        let custom_empty = root.join("CustomEmpty");
        let custom_with_media = root.join("CustomMedia");

        for dir in [
            &screenshots,
            &camera_roll,
            &telegram_sub,
            &empty_sub,
            &videos,
            &downloads,
            &custom_empty,
            &custom_with_media,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        // Camera Roll has 1 image, Telegram subfolder has 1 video, Downloads is empty,
        // Videos only has an invalid .txt and a 0-byte .png (so count == 0 and excluded).
        fs::write(camera_roll.join("cam.jpg"), b"jpg").unwrap();
        fs::write(telegram_sub.join("clip.mp4"), b"mp4").unwrap();
        fs::write(videos.join("readme.txt"), b"txt").unwrap();
        fs::write(videos.join("zero.png"), b"").unwrap();
        fs::write(custom_with_media.join("shot.webp"), b"webp").unwrap();

        let candidates = vec![
            FolderCandidate {
                id: "screenshots".into(),
                name: "Скриншоты".into(),
                path: screenshots.clone(),
                kind: "screenshots".into(),
            },
            FolderCandidate {
                id: "pictures".into(),
                name: "Изображения".into(),
                path: pictures.clone(),
                kind: "pictures".into(),
            },
            FolderCandidate {
                id: "camera-roll".into(),
                name: "Камера".into(),
                path: camera_roll.clone(),
                kind: "detected".into(),
            },
            FolderCandidate {
                id: "videos".into(),
                name: "Видео".into(),
                path: videos.clone(),
                kind: "videos".into(),
            },
            FolderCandidate {
                id: "downloads".into(),
                name: "Загрузки".into(),
                path: downloads.clone(),
                kind: "downloads".into(),
            },
        ];

        let custom = vec![
            "".to_owned(),
            root.join("DoesNotExist").to_string_lossy().into_owned(),
            custom_empty.to_string_lossy().into_owned(),
            custom_with_media.to_string_lossy().into_owned(),
            // Duplicate of custom_with_media should be ignored
            custom_with_media.to_string_lossy().into_owned(),
        ];

        let result = scan_media_folders(candidates, custom);
        let ids: Vec<&str> = result.iter().map(|f| f.id.as_str()).collect();
        assert!(ids.contains(&"screenshots"), "empty screenshots included");
        assert!(ids.contains(&"pictures"), "empty pictures included");
        assert!(ids.contains(&"downloads"), "empty downloads included");
        assert!(ids.contains(&"camera-roll"), "non-empty camera roll included");
        assert!(!ids.contains(&"videos"), "empty/non-media videos excluded");

        let detected: Vec<&LocalMediaFolder> =
            result.iter().filter(|f| f.kind == "detected").collect();
        assert_eq!(detected.len(), 2, "camera-roll + Telegram only: {detected:?}");
        assert!(detected.iter().any(|f| f.name == "Telegram" && f.count == 1));
        assert!(!detected.iter().any(|f| f.name == "EmptySub"));

        let customs: Vec<&LocalMediaFolder> =
            result.iter().filter(|f| f.kind == "custom").collect();
        assert_eq!(customs.len(), 2);
        assert!(customs.iter().any(|f| f.name == "CustomEmpty" && f.count == 0));
        assert!(customs.iter().any(|f| f.name == "CustomMedia" && f.count == 1));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scan_media_items_filters_and_sorts_newest_first() {
        let root = make_temp_dir("items");
        let dir_a = root.join("A");
        let dir_b = root.join("B");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        let base = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        write_file_with_time(&dir_a.join("old.jpg"), b"a", base + Duration::from_secs(10));
        write_file_with_time(&dir_a.join("vid.MKV"), b"b", base + Duration::from_secs(30));
        write_file_with_time(&dir_b.join("new.png"), b"c", base + Duration::from_secs(50));
        write_file_with_time(&dir_b.join("tie_b.gif"), b"d", base + Duration::from_secs(40));
        write_file_with_time(&dir_a.join("tie_a.webp"), b"e", base + Duration::from_secs(40));
        write_file_with_time(&dir_a.join("ignore.txt"), b"f", base + Duration::from_secs(60));
        write_file_with_time(&dir_a.join("empty.jpg"), b"", base + Duration::from_secs(60));

        let paths = vec![
            dir_a.to_string_lossy().into_owned(),
            dir_b.to_string_lossy().into_owned(),
            dir_a.to_string_lossy().into_owned(),
        ];

        let all = scan_media_items(&paths, "all", None);
        let names: Vec<&str> = all.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["new.png", "tie_a.webp", "tie_b.gif", "vid.MKV", "old.jpg"]
        );
        assert_eq!(all[3].ext, "mkv");
        assert_eq!(all[3].mime, "video/x-matroska");
        assert!(all[3].is_video);

        let images = scan_media_items(&paths, "images", Some(2));
        let image_names: Vec<&str> = images.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(image_names, vec!["new.png", "tie_a.webp"]);

        let videos = scan_media_items(&paths, "videos", None);
        assert_eq!(videos.len(), 1);
        assert_eq!(videos[0].name, "vid.MKV");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bounded_picker_keeps_the_same_top_results_across_folders_and_ties() {
        let root = make_temp_dir("picker-limit");
        let mut paths = Vec::new();
        for index in 0..3 {
            let dir = root.join(format!("folder-{index}"));
            fs::create_dir_all(&dir).unwrap();
            for n in 0..20 {
                let stamp = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + (n + index) % 5);
                write_file_with_time(&dir.join(format!("{n:02}.jpg")), b"x", stamp);
            }
            paths.push(dir.to_string_lossy().into_owned());
        }
        let names = |limit| scan_media_items(&paths, "images", limit).into_iter()
            .map(|i| i.path).collect::<Vec<_>>();
        let all = names(None);
        assert_eq!(all.len(), 60);
        for limit in [1, 7, 13, 21] {
            assert_eq!(names(Some(limit)), all[..limit as usize]);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_reader_rejects_shrink_and_stops_after_one_extra_byte() {
        assert!(read_media_exact(&b"a"[..], 2).is_err());
        let mut growing = &b"abcdef"[..];
        assert!(read_media_exact(&mut growing, 2).is_err());
        assert_eq!(growing, b"def");
    }

    #[test]
    fn media_reader_bounds_large_allocations_and_rejects_partial_reads() {
        use std::io::{self, Read};
        let size = 4 * 1024 * 1024 + 17;
        let input = || io::repeat(39).take(size);
        let bytes = read_media_exact(input(), size).unwrap();
        assert_eq!(bytes.len(), size as usize);
        assert!(bytes.capacity() <= size as usize + 1);
        assert!(bytes.iter().all(|&b| b == 39));
        drop(bytes);
        assert!(read_media_exact(input(), size + 1).is_err());
        let mut growing = input();
        assert!(read_media_exact(&mut growing, size - 5).is_err());
        assert_eq!(growing.limit(), 4);
        struct FailingReader;
        impl Read for FailingReader {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::UnexpectedEof.into())
            }
        }
        assert!(read_media_exact(input().chain(FailingReader), size).is_err());
    }

    #[test]
    fn read_validated_media_file_rejects_bad_extension_and_oversize() {
        let root = make_temp_dir("read");
        let valid = root.join("photo.PNG");
        let empty = root.join("empty.jpg");
        fs::write(&empty, []).unwrap();
        let empty_result = read_validated_media_file(&empty);
        let bad_ext = root.join("script.txt");
        let no_ext = root.join("README");
        let oversize = root.join("huge.mp4");

        fs::write(&valid, b"png-bytes").unwrap();
        fs::write(&bad_ext, b"hello").unwrap();
        fs::write(&no_ext, b"hello").unwrap();
        {
            let f = fs::File::create(&oversize).unwrap();
            f.set_len(MAX_PICKER_MEDIA_BYTES + 1).unwrap();
        }

        assert_eq!(read_validated_media_file(&valid).unwrap(), b"png-bytes");

        let err_ext = read_validated_media_file(&bad_ext).unwrap_err();
        assert_eq!(err_ext.code, "INVALID_MEDIA");

        let err_no_ext = read_validated_media_file(&no_ext).unwrap_err();
        assert_eq!(err_no_ext.code, "INVALID_MEDIA");

        let err_dir = read_validated_media_file(&root).unwrap_err();
        assert_eq!(err_dir.code, "INVALID_MEDIA");

        let err_big = read_validated_media_file(&oversize).unwrap_err();
        assert_eq!(err_big.code, "INVALID_MEDIA");

        let err_missing = read_validated_media_file(&root.join("missing.jpg")).unwrap_err();
        assert_eq!(err_missing.code, "STORAGE");

        let _ = fs::remove_dir_all(&root);
        assert_eq!(empty_result.unwrap_err().code, "INVALID_MEDIA");
    }

    #[test]
    fn same_open_file_rejects_same_sized_replacement() {
        let root = make_temp_dir("replacement");
        let checked = root.join("checked.jpg");
        let replacement = root.join("replacement.jpg");
        fs::write(&checked, b"same size").unwrap();
        fs::write(&replacement, b"same size").unwrap();
        let checked_file = fs::File::open(&checked).unwrap();
        let replacement_file = fs::File::open(&replacement).unwrap();

        assert_eq!(
            checked_file.metadata().unwrap().len(),
            replacement_file.metadata().unwrap().len()
        );
        assert!(!same_open_file(&checked_file, &replacement_file));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_validated_media_file_in_roots_enforces_allowed_boundaries() {
        let root = make_temp_dir("roots");
        let allowed_dir = root.join("allowed");
        let outside_dir = root.join("outside");
        fs::create_dir_all(&allowed_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let in_file = allowed_dir.join("ok.jpg");
        let out_file = outside_dir.join("secret.jpg");
        fs::write(&in_file, b"ok-bytes").unwrap();
        fs::write(&out_file, b"out-bytes").unwrap();

        let allowed_canon = vec![normalize_display_path(&fs::canonicalize(&allowed_dir).unwrap())];
        assert_eq!(
            read_validated_media_file_in_roots(&in_file, &allowed_canon).unwrap(),
            b"ok-bytes"
        );

        let err_out = read_validated_media_file_in_roots(&out_file, &allowed_canon).unwrap_err();
        assert_eq!(err_out.code, "PATH_NOT_ALLOWED");

        let err_empty = read_validated_media_file_in_roots(&in_file, &[]).unwrap_err();
        assert_eq!(err_empty.code, "PATH_NOT_ALLOWED");

        // Top-level registered folder itself must pass root containment (needed by list_local_media).
        assert!(is_path_within_roots(&allowed_canon[0], &allowed_canon));
        // Sibling prefix must still be rejected.
        let sibling = allowed_canon[0].with_file_name("allowed2");
        assert!(!is_path_within_roots(&sibling, &allowed_canon));

        // Windows UNC / network paths must be rejected before any filesystem access.
        assert!(validate_real_dir(Path::new(r"\\attacker\share")).is_none());
        let unc_err = read_validated_media_file_in_roots(
            Path::new(r"\\attacker\share\photo.jpg"),
            &allowed_canon,
        )
        .unwrap_err();
        assert_eq!(unc_err.code, "PATH_NOT_ALLOWED");

        let _ = fs::remove_dir_all(&root);
    }
}
