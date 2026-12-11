//! Local filesystem scanner and byte reader for the media picker.
//!
//! Exposes a constrained, single-level view over standard OS media directories
//! and user-chosen custom folders without following symlinks or junctions.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::Manager;

use crate::error::UiError;
use crate::tg::is_link;

pub const MAX_PICKER_MEDIA_BYTES: u64 = 100 * 1024 * 1024;
const MAX_DETECTED_SUBFOLDERS: usize = 12;
const MAX_CUSTOM_FOLDERS: usize = 20;
const DEFAULT_MEDIA_LIMIT: u32 = 180;
const MAX_MEDIA_LIMIT: u32 = 360;

static ALLOWED_MEDIA_ROOTS: LazyLock<RwLock<Vec<PathBuf>>> = LazyLock::new(|| RwLock::new(Vec::new()));

fn record_allowed_roots(folders: &[LocalMediaFolder]) {
    let Ok(mut guard) = ALLOWED_MEDIA_ROOTS.write() else {
        return;
    };
    let mut next = Vec::new();
    let mut existing: HashSet<String> = HashSet::new();
    for folder in folders {
        if let Some(clean) = validate_real_dir(Path::new(&folder.path)) {
            if existing.insert(dir_dedup_key(&clean)) {
                next.push(clean);
            }
        }
    }
    *guard = next;
}

fn current_allowed_roots() -> Vec<PathBuf> {
    ALLOWED_MEDIA_ROOTS
        .read()
        .map(|g| g.clone())
        .unwrap_or_default()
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
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_link(&meta) || !meta.is_file() {
            continue;
        }
        let size = meta.len();
        if size == 0 || size > MAX_PICKER_MEDIA_BYTES {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if classify_media(ext).is_some() {
            count = count.saturating_add(1);
        }
    }
    count
}

pub(crate) fn scan_media_folders(
    roots: Vec<FolderCandidate>,
    custom_paths: Vec<String>,
) -> Vec<LocalMediaFolder> {
    let mut folders = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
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
        let mut root_seen: HashSet<String> = HashSet::new();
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
            if seen.contains(&key) || !root_seen.insert(key.clone()) {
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

    let mut seen_folders: HashSet<String> = HashSet::new();
    let mut seen_items: HashSet<String> = HashSet::new();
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
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if is_link(&meta) || !meta.is_file() {
                continue;
            }
            let size = meta.len();
            if size == 0 || size > MAX_PICKER_MEDIA_BYTES {
                continue;
            }
            let Some(ext_raw) = entry_path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let Some((mime, is_video)) = classify_media(ext_raw) else {
                continue;
            };
            if !media_filter.matches(is_video) {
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
            let item_key = dir_dedup_key(&clean_item);
            if !seen_items.insert(item_key) {
                continue;
            }
            let Some(name) = clean_item.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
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
            if pos < max_items {
                if items.len() == max_items {
                    items.pop();
                }
                items.insert(pos, item);
            }
        }
    }

    items
}

pub(crate) fn read_validated_media_file(path: &Path) -> Result<Vec<u8>, UiError> {
    use std::io::Read;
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
    let file = fs::File::open(path)?;
    let opened_meta = file.metadata()?;
    if !opened_meta.is_file() || is_link(&opened_meta) {
        return Err(UiError::new(
            "INVALID_MEDIA",
            "selected path is not a regular file",
        ));
    }
    let mut bytes = Vec::with_capacity((opened_meta.len() as usize).min(4 * 1024 * 1024));
    file.take(MAX_PICKER_MEDIA_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_PICKER_MEDIA_BYTES {
        return Err(UiError::new(
            "INVALID_MEDIA",
            format!("media file exceeds {} bytes limit", MAX_PICKER_MEDIA_BYTES),
        ));
    }
    Ok(bytes)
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
    let canon = fs::canonicalize(path)?;
    if roots.is_empty() || !is_path_within_roots(&canon, roots) {
        return Err(UiError::new(
            "PATH_NOT_ALLOWED",
            "media path is outside allowed picker folders",
        ));
    }
    read_validated_media_file(&canon)
}

pub async fn list_local_media_folders(
    app: tauri::AppHandle,
    custom_folders: Vec<String>,
) -> Result<Vec<LocalMediaFolder>, UiError> {
    let mut roots = Vec::new();
    if let Ok(pictures) = app.path().picture_dir() {
        let screenshots = pictures.join("Screenshots");
        if screenshots.exists() {
            roots.push(FolderCandidate {
                id: "screenshots".to_owned(),
                name: "Скриншоты".to_owned(),
                path: screenshots,
                kind: "screenshots".to_owned(),
            });
        }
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
        let folders = scan_media_folders(roots, custom_folders);
        record_allowed_roots(&folders);
        folders
    })
    .await
    .map_err(UiError::internal)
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
    use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, Rgb, RgbImage};
    use sha2::{Digest, Sha256};
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Cursor, Read, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::Manager;
    use tokio::sync::Semaphore;

    const LOCAL_THUMBS_SUBDIR: &str = "local-thumbs";
    const THUMB_CACHE_VERSION: &str = "v1";
    const THUMB_MAX_DIM: u32 = 280;
    const THUMB_JPEG_QUALITY: u8 = 78;
    const THUMB_MAX_INPUT_DIM: u32 = 16_384;
    const THUMB_MAX_PIXELS: u64 = 36_000_000;
    const THUMB_MAX_ALLOC_BYTES: u64 = 192 * 1024 * 1024;
    const MAX_LOCAL_THUMB_FILES: usize = 400;
    const MAX_LOCAL_THUMB_BYTES: u64 = 12 * 1024 * 1024;

    static THUMB_SEM: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(3)));
    static THUMB_CACHE_LOCK: Mutex<u64> = Mutex::new(0);
    static TEMP_ID: AtomicU64 = AtomicU64::new(0);

    fn lock_epoch() -> MutexGuard<'static, u64> {
        THUMB_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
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
        let mut epoch = lock_epoch();
        *epoch = epoch.wrapping_add(1);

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
            if let Ok(meta) = fs::symlink_metadata(&path) {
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
        for (_, len, path) in candidates {
            if remaining_others <= max_other_files && total_bytes <= MAX_LOCAL_THUMB_BYTES {
                break;
            }
            if fs::remove_file(&path).is_ok() {
                remaining_others -= 1;
                total_bytes = total_bytes.saturating_sub(len);
            }
        }
    }

    fn flatten_to_rgb8(img: &DynamicImage) -> RgbImage {
        if !img.color().has_alpha() {
            return img.to_rgb8();
        }
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        let (mr, mg, mb) = (26u16, 29u16, 36u16);
        let mut out = RgbImage::new(w, h);
        for (x, y, px) in rgba.enumerate_pixels() {
            let a = u16::from(px[3]);
            let inv = 255u16 - a;
            let r = ((u16::from(px[0]) * a + mr * inv + 127) / 255) as u8;
            let g = ((u16::from(px[1]) * a + mg * inv + 127) / 255) as u8;
            let b = ((u16::from(px[2]) * a + mb * inv + 127) / 255) as u8;
            out.put_pixel(x, y, Rgb([r, g, b]));
        }
        out
    }

    fn encode_thumb_jpeg(bytes: &[u8], fallback_format: ImageFormat) -> Result<Vec<u8>, UiError> {
        let mut reader = ImageReader::new(Cursor::new(bytes))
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
        let mut img = DynamicImage::from_decoder(decoder).map_err(UiError::internal)?;
        img.apply_orientation(orientation);
        let thumb = img.thumbnail(THUMB_MAX_DIM, THUMB_MAX_DIM);
        let rgb = flatten_to_rgb8(&thumb);
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, THUMB_JPEG_QUALITY)
            .encode_image(&rgb)
            .map_err(UiError::internal)?;
        Ok(jpeg)
    }

    fn publish_thumb(
        media_cache_root: &Path,
        name: &str,
        start_epoch: u64,
        jpeg: &[u8],
    ) -> io::Result<Option<PathBuf>> {
        let epoch = lock_epoch();
        if *epoch != start_epoch {
            return Ok(None);
        }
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
        let start_epoch = *lock_epoch();
        generate_local_media_thumb_in_roots_at_epoch(media_cache_root, path, roots, start_epoch)
    }

    pub(crate) fn generate_local_media_thumb_in_roots_at_epoch(
        media_cache_root: &Path,
        path: &Path,
        roots: &[PathBuf],
        start_epoch: u64,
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
        let modified_ms = file_meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        let clean_canon = normalize_display_path(&canon);
        let mut hasher = Sha256::new();
        hasher.update(THUMB_CACHE_VERSION.as_bytes());
        hasher.update(b"\0");
        hasher.update(clean_canon.to_string_lossy().as_bytes());
        hasher.update(b"\0");
        hasher.update(size.to_le_bytes());
        hasher.update(modified_ms.to_le_bytes());
        let digest = hex::encode(hasher.finalize());
        let name = format!("{}.jpg", &digest[..32]);

        {
            let epoch = lock_epoch();
            if *epoch != start_epoch {
                return Ok(None);
            }
            let dir = ensure_dirs(media_cache_root)?;
            let dest = dir.join(&name);
            if hit(&dest)? {
                return Ok(Some(normalize_display_path(&dest)));
            }
        }

        let mut bytes = Vec::with_capacity((size as usize).min(4 * 1024 * 1024));
        file.take(MAX_PICKER_MEDIA_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() as u64 > MAX_PICKER_MEDIA_BYTES {
            return Err(UiError::new(
                "INVALID_MEDIA",
                "media file is empty or exceeds size limit",
            ));
        }

        let jpeg = encode_thumb_jpeg(&bytes, fallback_format)?;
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
        let start_epoch = *lock_epoch();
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

            let start_epoch = *lock_epoch();
            clear_local_thumbs_dir(&cache_root);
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
    fn read_validated_media_file_rejects_bad_extension_and_oversize() {
        let root = make_temp_dir("read");
        let valid = root.join("photo.PNG");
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
