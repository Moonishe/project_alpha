//! Read-only, account-local disk inventory. Unknown files stay in `documents`;
//! extensions alone never decide a message's media kind or eviction policy.

use crate::error::UiError;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Default, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CacheBreakdown {
    pub total_bytes: u64,
    pub photos_bytes: u64,
    pub videos_bytes: u64,
    pub audio_bytes: u64,
    pub stickers_bytes: u64,
    pub documents_bytes: u64,
    pub avatars_bytes: u64,
    pub db_bytes: u64,
    pub anti_delete_bytes: u64,
}

/// Only redownloadable categories are representable in a clear request.
/// SQLite and anti-delete retention deliberately have no enum variant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CacheCategory {
    Photos,
    Videos,
    Audio,
    Stickers,
    Documents,
    Avatars,
}

impl CacheBreakdown {
    pub(crate) fn clearable_bytes(&self) -> u64 {
        self.total_bytes
            .saturating_sub(self.db_bytes)
            .saturating_sub(self.anti_delete_bytes)
    }
}

#[derive(Default)]
pub(crate) struct CacheIndex {
    messages: HashMap<(i64, i32), (String, bool)>,
    preserved: HashSet<PathBuf>,
}

fn path_key(path: &Path) -> PathBuf {
    // Legacy rows may use `.` or `..`; normalize lexically without following
    // any link or reading outside the account's cache tree.
    let mut key = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                key.pop();
            }
            other => key.push(other.as_os_str()),
        }
    }
    #[cfg(windows)]
    {
        PathBuf::from(key.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        key
    }
}

fn message_key(root: &Path, path: &Path) -> Option<(i64, i32)> {
    let relative = path.strip_prefix(root).ok()?;
    let mut parts = relative.components();
    let directory = parts.next()?.as_os_str().to_str()?;
    if !matches!(directory, "messages" | "files" | "stream_chunks") {
        return None;
    }
    let name = parts.next()?.as_os_str().to_str()?;
    if parts.next().is_some() {
        return None;
    }
    let mut stem = name.split('.').next()?.split('_');
    Some((stem.next()?.parse().ok()?, stem.next()?.parse().ok()?))
}

impl CacheIndex {
    pub(crate) fn load(conn: &Connection) -> Result<Self, UiError> {
        let mut statement = conn
            .prepare("SELECT peer_id, id, kind, deleted, media_path FROM messages")
            .map_err(UiError::internal)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(UiError::internal)?;
        let mut result = Self::default();
        for row in rows {
            let (peer, id, kind, deleted, preserved) = row.map_err(UiError::internal)?;
            let protected = deleted || preserved.is_some();
            if let Some(path) = preserved {
                result.preserved.insert(path_key(Path::new(&path)));
            }
            result.messages.insert((peer, id), (kind, protected));
        }
        Ok(result)
    }

    pub(crate) fn protects(&self, root: &Path, path: &Path) -> bool {
        path.strip_prefix(root).is_ok_and(|relative| {
            relative
                .components()
                .any(|part| part.as_os_str() == "deleted_media")
        }) || self.preserved.contains(&path_key(path))
            || message_key(root, path)
                .and_then(|key| self.messages.get(&key))
                .is_some_and(|(_, protected)| *protected)
    }

    pub(crate) fn preserves_under(&self, directory: &Path) -> bool {
        let directory = path_key(directory);
        self.preserved
            .iter()
            .any(|path| path.starts_with(&directory))
    }

    pub(crate) fn category(&self, root: &Path, path: &Path) -> Option<CacheCategory> {
        if self.protects(root, path) {
            return None;
        }
        let first = path
            .strip_prefix(root)
            .ok()
            .and_then(|p| p.components().next())
            .and_then(|p| p.as_os_str().to_str());
        let kind = message_key(root, path)
            .and_then(|key| self.messages.get(&key))
            .map(|(kind, _)| kind.as_str());
        Some(match (first, kind) {
            (Some("avatars" | "profile"), _) => CacheCategory::Avatars,
            (Some("emoji" | "stickers"), _) | (_, Some("sticker" | "gif")) => {
                CacheCategory::Stickers
            }
            (_, Some("photo")) => CacheCategory::Photos,
            (_, Some("video" | "round")) => CacheCategory::Videos,
            (_, Some("audio" | "voice")) => CacheCategory::Audio,
            _ => CacheCategory::Documents,
        })
    }
}

pub(crate) fn inventory(index: &CacheIndex, root: &Path, database: &Path) -> CacheBreakdown {
    let mut result = CacheBreakdown::default();
    let mut pending = vec![root.to_owned()];
    while let Some(directory) = pending.pop() {
        let Ok(meta) = fs::symlink_metadata(&directory) else {
            continue;
        };
        if crate::tg::is_link(&meta) || !meta.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if crate::tg::is_link(&meta) {
                continue;
            }
            if meta.is_dir() {
                pending.push(path);
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let bytes = meta.len();
            let category = match index.category(root, &path) {
                None => &mut result.anti_delete_bytes,
                Some(CacheCategory::Photos) => &mut result.photos_bytes,
                Some(CacheCategory::Videos) => &mut result.videos_bytes,
                Some(CacheCategory::Audio) => &mut result.audio_bytes,
                Some(CacheCategory::Stickers) => &mut result.stickers_bytes,
                Some(CacheCategory::Avatars) => &mut result.avatars_bytes,
                Some(CacheCategory::Documents) => &mut result.documents_bytes,
            };
            *category = category.saturating_add(bytes);
            result.total_bytes = result.total_bytes.saturating_add(bytes);
        }
    }
    // SQLite pages contain mixed live and retained rows: show the complete DB
    // as a locked category instead of pretending retained row bytes are known.
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let path = PathBuf::from(format!("{}{suffix}", database.to_string_lossy()));
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.is_file() && !crate::tg::is_link(&meta) {
                result.db_bytes = result.db_bytes.saturating_add(meta.len());
            }
        }
    }
    result.total_bytes = result.total_bytes.saturating_add(result.db_bytes);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            use std::sync::atomic::{AtomicU32, Ordering};
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let path = std::env::temp_dir().join(format!(
                "alpha-cache-breakdown-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn database() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE messages(peer_id INTEGER, id INTEGER, kind TEXT, deleted INTEGER, media_path TEXT);").unwrap();
        conn
    }

    #[test]
    fn db_kind_controls_classification_and_retained_files_are_separate() {
        let root = Fixture::new();
        let media = root.path().join("media");
        let conn = database();
        let preserved = media.join("files/7_4.mp4");
        conn.execute_batch("INSERT INTO messages VALUES(7,1,'round',0,NULL),(7,2,'voice',0,NULL),(7,3,'photo',1,NULL),(7,4,'video',0,NULL);").unwrap();
        conn.execute(
            "UPDATE messages SET media_path=?1 WHERE id=4",
            [preserved.to_string_lossy().as_ref()],
        )
        .unwrap();
        let files = [
            ("files/7_1.mp4", 11),
            ("messages/7_1.jpg", 2),
            ("files/7_2.ogg", 5),
            ("messages/7_3.jpg", 7),
            ("files/7_4.mp4", 13),
            ("deleted_media/x.jpg", 17),
            ("files/unknown.mp4", 3),
            ("avatars/face.jpg", 19),
            ("emoji/123.webp", 23),
        ];
        for (name, size) in files {
            let path = media.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, vec![0; size]).unwrap();
        }
        let db = root.path().join("project_alpha.db");
        fs::write(&db, [0; 29]).unwrap();
        fs::write(root.path().join("project_alpha.db-wal"), [0; 31]).unwrap();
        let before = fs::read(&preserved).unwrap();
        let value = inventory(&CacheIndex::load(&conn).unwrap(), &media, &db);
        assert_eq!(value.videos_bytes, 13);
        assert_eq!(value.audio_bytes, 5);
        assert_eq!(value.anti_delete_bytes, 37);
        assert_eq!(value.documents_bytes, 3);
        assert_eq!(value.avatars_bytes, 19);
        assert_eq!(value.stickers_bytes, 23);
        assert_eq!(value.db_bytes, 60);
        assert_eq!(value.total_bytes, 160);
        assert_eq!(
            fs::read(preserved).unwrap(),
            before,
            "inventory never edits retained media"
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM messages WHERE deleted=1", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            1
        );
    }

    #[test]
    fn partial_names_and_stream_chunks_of_deleted_messages_stay_protected() {
        let root = Path::new("media");
        let conn = database();
        conn.execute_batch("INSERT INTO messages VALUES(-7,5,'video',1,NULL)")
            .unwrap();
        let index = CacheIndex::load(&conn).unwrap();
        for name in [
            "files/-7_5.123.2.mp4.part",
            "stream_chunks/-7_5_456_0.bin",
            "nested/deleted_media/final.part",
        ] {
            assert!(index.protects(root, &root.join(name)), "{name}");
        }
        assert!(!index.protects(root, &root.join("files/-7_6.mp4")));
        assert!(!index.protects(root, &root.join("files/-70_5.mp4")));
    }

    #[test]
    fn protected_categories_cannot_be_deserialized_as_clear_requests() {
        for category in ["anti_delete", "antiDeleteBytes", "db", "dbBytes", "unknown"] {
            assert!(serde_json::from_str::<CacheCategory>(&format!("\"{category}\"")).is_err());
        }
        assert_eq!(
            serde_json::from_str::<CacheCategory>("\"videos\"").unwrap(),
            CacheCategory::Videos
        );
    }

    #[cfg(unix)]
    #[test]
    fn inventory_does_not_follow_directory_or_file_links() {
        let root = Fixture::new();
        let outside = Fixture::new();
        fs::write(outside.path().join("secret"), [0; 41]).unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("avatars")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), root.path().join("leak"))
            .unwrap();
        let result = inventory(
            &CacheIndex::default(),
            root.path(),
            &root.path().join("absent.db"),
        );
        assert_eq!(result.total_bytes, 0);
    }
}
