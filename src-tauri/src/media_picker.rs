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
    let mut existing: HashSet<String> = guard.iter().map(|p| dir_dedup_key(p)).collect();
    for folder in folders {
        if let Some(clean) = validate_real_dir(Path::new(&folder.path)) {
            if existing.insert(dir_dedup_key(&clean)) {
                guard.push(clean);
            }
        }
    }
}

fn current_allowed_roots() -> Vec<PathBuf> {
    ALLOWED_MEDIA_ROOTS
        .read()
        .map(|g| g.clone())
        .unwrap_or_default()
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

fn validate_real_dir(path: &Path) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(path).ok()?;
    if is_link(&meta) || !meta.is_dir() {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    Some(normalize_display_path(&canon))
}

fn dir_dedup_key(clean_dir: &Path) -> String {
    clean_dir.to_string_lossy().to_lowercase()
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
        if !seen.insert(key) {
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
        let Ok(entries) = fs::read_dir(&pic_root) else {
            continue;
        };
        let mut subdirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        subdirs.sort_by(|a, b| {
            a.file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .cmp(&b.file_name().map(|n| n.to_string_lossy().to_lowercase()))
        });
        for sub_path in subdirs {
            if detected_added >= MAX_DETECTED_SUBFOLDERS {
                break;
            }
            let Some(clean_sub) = validate_real_dir(&sub_path) else {
                continue;
            };
            let key = dir_dedup_key(&clean_sub);
            if !seen.insert(key.clone()) {
                continue;
            }
            let count = count_folder_media(&clean_sub);
            if count == 0 {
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
        let trimmed = raw.trim();
        if trimmed.is_empty() {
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

    for raw_folder in folder_paths {
        let trimmed = raw_folder.trim();
        if trimmed.is_empty() {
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
            let clean_item = fs::canonicalize(&entry_path)
                .map(|p| normalize_display_path(&p))
                .unwrap_or_else(|_| normalize_display_path(&entry_path));
            let item_key = clean_item.to_string_lossy().to_lowercase();
            if !seen_items.insert(item_key) {
                continue;
            }
            let name = clean_item
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            items.push(LocalMediaItem {
                path: clean_item.to_string_lossy().into_owned(),
                name,
                ext: ext_raw.to_ascii_lowercase(),
                mime: mime.to_owned(),
                size,
                modified_ms,
                is_video,
                folder_name: folder_name.clone(),
            });
        }
    }

    items.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    });
    items.truncate(max_items);
    items
}

pub(crate) fn read_validated_media_file(path: &Path) -> Result<Vec<u8>, UiError> {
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
    let bytes = fs::read(path)?;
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
    tauri::async_runtime::spawn_blocking(move || scan_media_items(&folder_paths, &filter, limit))
        .await
        .map_err(UiError::internal)
}

pub async fn read_local_media_bytes(path: String) -> Result<Vec<u8>, UiError> {
    let trimmed = path.trim().to_owned();
    if trimmed.is_empty() {
        return Err(UiError::new("INVALID_MEDIA", "empty media path"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let roots = current_allowed_roots();
        read_validated_media_file_in_roots(Path::new(&trimmed), &roots)
    })
    .await
    .map_err(UiError::internal)?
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
            "kyus_media_picker_{label}_{}_{}",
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

        let _ = fs::remove_dir_all(&root);
    }
}
