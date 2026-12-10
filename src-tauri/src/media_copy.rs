//! Best-effort full-media copies for messages kept by anti-delete.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use grammers_client::Client;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerRef};
use rusqlite::params;
use tokio::sync::Semaphore;

use crate::chats;
use crate::error::UiError;
use crate::media;
use crate::store::Db;
use crate::store::session::SqliteSession;

pub fn target_path(cache_dir: &Path, peer_id: i64, id: i32, ext: &str) -> PathBuf {
    cache_dir
        .join("deleted_media")
        .join(peer_id.to_string())
        .join(format!("{id}.{ext}"))
}

/// Extensions a cached full file carries, most likely media kind first.
const FILE_EXTS: [&str; 8] = ["mp4", "mov", "mkv", "webm", "ogg", "mp3", "m4a", "jpg"];
/// Extensions a cached compressed thumbnail carries.
const THUMB_EXTS: [&str; 2] = ["jpg", "webp"];

/// Preserves a deleted message's media from the local cache alone: the
/// server usually does not hand a deleted message back, so the cached file
/// or thumbnail is the reliable source, and the network below stays only a
/// best-effort fallback. `None` (nothing cached, or the copy failed) lets
/// the caller try the network instead.
pub(crate) fn preserve_from_cache(cache_dir: &Path, peer_id: i64, id: i32) -> Option<PathBuf> {
    if has_cache_link(cache_dir, &[cache_dir.join("files"), cache_dir.join("messages"), cache_dir.join("deleted_media")]) {
        return None;
    }
    let stem = format!("{peer_id}_{id}");
    // A full cached file beats a compressed thumbnail.
    let mut found = None;
    for ext in FILE_EXTS {
        let path = cache_dir.join("files").join(format!("{stem}.{ext}"));
        if preserved_file(&path) {
            found = Some((path, ext));
            break;
        }
    }
    if found.is_none() {
        for ext in THUMB_EXTS {
            let path = cache_dir.join("messages").join(format!("{stem}.{ext}"));
            if preserved_file(&path) {
                found = Some((path, ext));
                break;
            }
        }
    }
    let (source, ext) = found?;
    let target = target_path(cache_dir, peer_id, id, ext);
    let target_parent = target.parent()?;
    if is_path_link(target_parent) || target_parent.parent().is_some_and(is_path_link) {
        return None;
    }
    if preserved_file(&target) {
        // Preserved on an earlier pass: no second copy of the same bytes.
        return Some(target);
    }
    std::fs::create_dir_all(target_parent).ok()?;
    if is_path_link(target_parent) {
        return None;
    }
    // Cache files are write-once immutable (unique partial + rename), so the
    // preserved copy can share the source's bytes instead of duplicating them:
    // a hard link is O(1), costs no extra disk space, and is atomic per call.
    // On NTFS removing the cache original later leaves this link's data alive
    // in deleted_media/, which is exactly the anti-delete guarantee.
    match std::fs::hard_link(&source, &target) {
        Ok(()) => {
            if preserved_file(&target) {
                return Some(target);
            }
            let _ = std::fs::remove_file(&target);
            return None;
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return preserved_file(&target).then_some(target);
        }
        Err(_) => {}
    }
    // Fallback when linking fails (cross-device, an unsupported filesystem, or
    // the target appeared in a concurrent race): copy into an exclusively
    // created partial file and publish without clobbering a concurrent winner.
    let partial = media::unique_partial(&target);
    let mut src_file = std::fs::File::open(&source).ok()?;
    let mut dst_file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial)
        .ok()?;
    if std::io::copy(&mut src_file, &mut dst_file).is_err() {
        drop(dst_file);
        let _ = std::fs::remove_file(&partial);
        return None;
    }
    drop(dst_file);
    if publish_noclobber(&partial, &target).is_err() {
        let _ = std::fs::remove_file(&partial);
        return None;
    }
    Some(target)
}

fn is_path_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| crate::tg::is_link(&meta))
}

fn has_cache_link(cache_dir: &Path, dirs: &[PathBuf]) -> bool {
    is_path_link(cache_dir) || dirs.iter().any(|d| is_path_link(d))
}

fn preserved_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| meta.is_file() && !crate::tg::is_link(&meta))
}

fn publish_noclobber(partial: &Path, target: &Path) -> std::io::Result<()> {
    static FALLBACK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    match std::fs::hard_link(partial, target) {
        Ok(()) => {
            let _ = std::fs::remove_file(partial);
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && preserved_file(target) => {
            let _ = std::fs::remove_file(partial);
            Ok(())
        }
        Err(_) => {
            // Filesystems without hard links: serialize check-and-rename so the
            // target is published atomically (never half-written) and concurrent
            // preservation within the process cannot clobber a winner.
            let _guard = FALLBACK_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            if preserved_file(target) {
                let _ = std::fs::remove_file(partial);
                return Ok(());
            }
            std::fs::rename(partial, target)
        }
    }
}

fn preserve_non_ephemeral(
    db: &Db,
    peer_id: i64,
    id: i32,
    publish: impl FnOnce() -> Result<Option<PathBuf>, UiError>,
) -> Result<Option<PathBuf>, UiError> {
    use rusqlite::OptionalExtension as _;

    // Phase 1: fast eligibility check without holding a write transaction across file I/O.
    let eligible: bool = {
        let conn = db.lock().map_err(UiError::internal)?;
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages
             WHERE peer_id = ?1 AND id = ?2 AND ephemeral = 0 AND media_path IS NULL)",
            params![peer_id, id],
            |row| row.get(0),
        )?
    };
    if !eligible {
        return Ok(None);
    }

    // Phase 2: publish/copy media with no SQLite lock held.
    let Some(path) = publish()? else {
        return Ok(None);
    };

    // Phase 3: guarded UPDATE re-checks eligibility atomically.
    let path_str = path.to_string_lossy().into_owned();
    let conn = db.lock().map_err(UiError::internal)?;
    let changed = conn.execute(
        "UPDATE messages SET media_path = ?1
         WHERE peer_id = ?2 AND id = ?3 AND ephemeral = 0 AND media_path IS NULL",
        params![path_str, peer_id, id],
    )?;
    if changed == 1 {
        return Ok(Some(path));
    }
    let current: Option<Option<String>> = conn
        .query_row(
            "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = ?2",
            params![peer_id, id],
            |row| row.get(0),
        )
        .optional()?;
    match current {
        Some(Some(recorded)) if recorded == path_str => Ok(None),
        Some(_) => {
            let _ = std::fs::remove_file(&path);
            Ok(None)
        }
        None => {
            let _ = std::fs::remove_file(&path);
            Err(UiError::new(
                "MEDIA_ROW_MISSING",
                "the message row is gone; cannot record preserved media",
            ))
        }
    }
}

/// Records the preserved file's path on the cached message row. The UI
/// opens preserved media through `media_path`, so every preservation path
/// (anti-delete copy AND the TTL burn) must record it.
pub(crate) fn mark_preserved(db: &Db, path: &Path, peer_id: i64, id: i32) -> Result<(), UiError> {
    let path = path.to_string_lossy().into_owned();
    let conn = db.lock().map_err(UiError::internal)?;
    let changed = conn.execute(
        "UPDATE messages SET media_path = ?1 WHERE peer_id = ?2 AND id = ?3",
        params![path, peer_id, id],
    )?;
    // A 0-row UPDATE means the row is gone: reporting success would let a
    // burn destroy the message with no durable chip to open the file from.
    if changed != 1 {
        return Err(UiError::new(
            "MEDIA_ROW_MISSING",
            "the message row is gone; cannot record preserved media",
        ));
    }
    Ok(())
}

/// A durable preservation result that the caller can turn into an account-tagged
/// `mediaPreserved` UI event after `copy_deleted_media` completes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreservedMedia {
    pub peer_id: i64,
    pub id: i32,
    pub path: PathBuf,
}

struct LocalPreservation {
    preserved: Vec<PreservedMedia>,
    misses: Vec<i32>,
}

/// Batched queries (chunked under SQLite's variable limit) instead of one
/// SELECT per id: returns the ids that still need preservation (media_path
/// NULL, not ephemeral, a preservable kind), in the input order.
fn preservable_ids(conn: &rusqlite::Connection, peer_id: i64, ids: &[i32]) -> Vec<i32> {
    if ids.is_empty() {
        return Vec::new();
    }
    let mut found: std::collections::HashSet<i32> = std::collections::HashSet::new();
    // Chunk the IN list well under SQLite's variable limit; a failed chunk is
    // logged and skipped rather than dropping the whole batch silently.
    for chunk in ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id FROM messages
             WHERE peer_id = ? AND id IN ({placeholders}) AND media_path IS NULL AND ephemeral = 0
               AND kind IN ('photo', 'video', 'voice', 'audio', 'sticker', 'gif', 'round')"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params.push(&peer_id);
        for id in chunk {
            params.push(id);
        }
        match conn.prepare(&sql) {
            Ok(mut stmt) => match stmt.query_map(params.as_slice(), |row| row.get::<_, i32>(0)) {
                Ok(rows) => {
                    for row in rows.flatten() {
                        found.insert(row);
                    }
                }
                Err(err) => tracing::warn!("deleted media batch lookup failed for {peer_id}: {err}"),
            },
            Err(err) => tracing::warn!("deleted media batch lookup failed for {peer_id}: {err}"),
        }
    }
    // C-4: a batch may name the same id twice (a retry, overlapping update
    // windows). Keep only its FIRST occurrence, so one message costs one
    // preservation and the window one mediaPreserved event — not one per
    // input occurrence.
    let mut seen: std::collections::HashSet<i32> = std::collections::HashSet::new();
    ids.iter()
        .copied()
        .filter(|id| found.contains(id) && seen.insert(*id))
        .collect()
}

/// Performs the complete local anti-delete pass. No peer resolution, semaphore
/// or network client is needed: kicked chats and unknown peers keep their cached
/// bytes, while only genuine cache misses are returned for the network fallback.
fn preserve_cached_candidates(
    db: &Db,
    cache_dir: &Path,
    peer_id: i64,
    message_ids: &[i32],
) -> LocalPreservation {
    let candidates = {
        let conn = match db.lock() {
            Ok(conn) => conn,
            Err(err) => {
                tracing::warn!("deleted media lookup failed for {peer_id}: {err}");
                return LocalPreservation { preserved: Vec::new(), misses: Vec::new() };
            }
        };
        preservable_ids(&conn, peer_id, message_ids)
    };

    let mut result = LocalPreservation { preserved: Vec::new(), misses: Vec::new() };
    for id in candidates {
        match preserve_non_ephemeral(db, peer_id, id, || {
            Ok(preserve_from_cache(cache_dir, peer_id, id))
        }) {
            Ok(Some(path)) => result.preserved.push(PreservedMedia { peer_id, id, path }),
            Ok(None) => result.misses.push(id),
            Err(err) => tracing::warn!(
                "deleted media DB mark failed for {peer_id}/{id}: {} ({})",
                err.message, err.code
            ),
        }
    }
    result
}

/// Copies every cached attachment that does not have a preserved file yet.
/// A deletion must never lose the message itself just because its media failed.
/// The session is the connection's own instance — a second `SqliteSession`
/// on the same database would keep a second DC/peer cache that drifts.
///
/// Returns every path whose DB row was marked successfully so the updates layer
/// can emit `mediaPreserved` events without guessing which fallbacks succeeded.
pub async fn copy_deleted_media(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    session: &SqliteSession,
    downloads: &Arc<Semaphore>,
    peer_id: i64,
    message_ids: &[i32],
    block_dangerous_auto_download: bool,
    block_archive_auto_download: bool,
) -> Vec<PreservedMedia> {
    // The local pass copies whole cached files and locks SQLite: blocking disk
// I/O must not run on the async workers that also serve updates/IPC.
    let cached_db = Arc::clone(db);
    let cached_dir = cache_dir.to_path_buf();
    let cached_ids = message_ids.to_vec();
    let LocalPreservation { mut preserved, misses } =
        match tauri::async_runtime::spawn_blocking(move || {
            preserve_cached_candidates(&cached_db, &cached_dir, peer_id, &cached_ids)
        })
        .await
        {
            Ok(result) => result,
            Err(err) => {
                // A panicked task must not lose the messages: let the network
                // fallback try every id.
                tracing::warn!("cached preservation task failed: {err}");
                LocalPreservation {
                    preserved: Vec::new(),
                    misses: message_ids.to_vec(),
                }
            }
        };
    if misses.is_empty() {
        return preserved;
    }

    let Some(id) = PeerId::from_bot_api_dialog_id(peer_id) else {
        tracing::warn!("deleted media peer is invalid: {peer_id}");
        return preserved;
    };
    let peer = match session.peer_ref(id).await {
        Ok(Some(peer)) => peer,
        Ok(None) => {
            tracing::warn!("deleted media peer is unknown: {peer_id}");
            return preserved;
        }
        Err(err) => {
            tracing::warn!("deleted media peer lookup failed for {peer_id}: {err}");
            return preserved;
        }
    };

    // Fetch metadata and download in bounded chunks so we never hold a large
    // Vec<Option<Message>> in memory before acquiring download permits.
    const MEDIA_COPY_CHUNK: usize = 16;
    for chunk in misses.chunks(MEDIA_COPY_CHUNK) {
        let batch = crate::download::timed(
            "deleted media metadata",
            crate::download::METADATA_TIMEOUT,
            async { Ok(client.get_messages_by_id(peer, chunk).await?) },
        )
        .await;
        let messages = match batch {
            Ok(messages) => messages,
            Err(err) => {
                tracing::warn!(
                    "deleted media batch fetch failed for {peer_id}: {} ({})",
                    err.message,
                    err.code
                );
                continue;
            }
        };

        // Bounded workers: download + mark concurrently, capped by the semaphore.
        let mut tasks = tokio::task::JoinSet::new();
        let mut lock_failed = false;
        for (id, message) in chunk.iter().copied().zip(messages) {
            let Some(message) = message else { continue };
            let permit = match downloads.clone().acquire_owned().await {
                Ok(permit) => permit,
                Err(err) => {
                    tracing::warn!("deleted media download lock failed for {peer_id}: {err}");
                    lock_failed = true;
                    break;
                }
            };
            let client = client.clone();
            let db = Arc::clone(db);
            let cache_dir = cache_dir.to_path_buf();
            tasks.spawn(async move {
                let _permit = permit;
                let result = preserve_message(
                    &client,
                    &cache_dir,
                    &db,
                    peer,
                    peer_id,
                    id,
                    message,
                    block_dangerous_auto_download,
                    block_archive_auto_download,
                )
                .await;
                (id, result)
            });
        }
        while let Some(joined) = tasks.join_next().await {
            match joined {
                Ok((_id, Ok(Some(path)))) => preserved.push(path),
                Ok((_id, Ok(None))) => {}
                Ok((id, Err(err))) => tracing::warn!(
                    "deleted media copy failed for {peer_id}/{id}: {} ({})",
                    err.message, err.code
                ),
                Err(err) => tracing::warn!("deleted media task failed for {peer_id}: {err}"),
            }
        }
        if lock_failed {
            break;
        }
    }
    preserved
}

/// The preserved-file extension this media would get, or None when anti-delete
/// does not keep it. Shared by the first pass and the retry, so a message
/// edited between attempts cannot change the target path (C-5).
fn preservation_ext(media: &grammers_client::media::Media) -> Option<String> {
    match media {
        grammers_client::media::Media::Photo(_) => Some("jpg".to_owned()),
        grammers_client::media::Media::Document(document) => match &document.raw.document {
            Some(grammers_client::tl::enums::Document::Document(document)) => {
                Some(media::document_preservation_ext(document))
            }
            _ => None,
        },
        grammers_client::media::Media::Sticker(sticker) => match &sticker.document.raw.document {
            Some(grammers_client::tl::enums::Document::Document(document)) => {
                Some(media::document_preservation_ext(document))
            }
            _ => None,
        },
        _ => None,
    }
}

fn eligible_ext(
    message: &grammers_client::message::Message,
    block_dangerous: bool,
    block_archives: bool,
) -> Option<String> {
    let info = media::describe(message);
    let mime = media::document_mime(message);
    if !matches!(
        info.kind,
        "photo" | "video" | "voice" | "audio" | "sticker" | "gif" | "round"
    ) || crate::download::is_auto_download_blocked_with_mime(
        &info.file_name,
        mime.as_deref(),
        block_dangerous,
        block_archives,
    ) {
        return None;
    }
    let media = message.media()?;
    if media::is_ephemeral(&media) {
        return None;
    }
    preservation_ext(&media)
}

async fn preserve_message(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    peer: PeerRef,
    peer_id: i64,
    id: i32,
    message: grammers_client::message::Message,
    block_dangerous_auto_download: bool,
    block_archive_auto_download: bool,
) -> Result<Option<PreservedMedia>, UiError> {
    let Some(ext) = eligible_ext(
        &message,
        block_dangerous_auto_download,
        block_archive_auto_download,
    ) else {
        return Ok(None);
    };
    let Some(media) = message.media() else {
        return Ok(None);
    };
    let path = target_path(cache_dir, peer_id, id, &ext);
    let cached_db = Arc::clone(db);
    let cached_dir = cache_dir.to_owned();
    let existing = path.clone();
    let cached = tauri::async_runtime::spawn_blocking(move || {
        preserve_non_ephemeral(&cached_db, peer_id, id, || {
            Ok(preserve_from_cache(&cached_dir, peer_id, id)
                .or_else(|| preserved_file(&existing).then_some(existing)))
        })
    })
    .await
    .map_err(UiError::internal)??;
    if let Some(path) = cached {
        return Ok(Some(PreservedMedia { peer_id, id, path }));
    }

    let dir = path
        .parent()
        .ok_or_else(|| UiError::internal("deleted media path has no parent"))?
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || std::fs::create_dir_all(&dir))
        .await
        .map_err(UiError::internal)??;

    // A partial download must never be served as a preserved attachment.
    // Unique per attempt so a concurrent preserve/retry cannot collide.
    struct PartialGuard(Option<PathBuf>);
    impl Drop for PartialGuard {
        fn drop(&mut self) {
            if let Some(p) = self.0.take() {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let _ = std::fs::remove_file(p);
                });
            }
        }
    }

    let partial = media::unique_partial(&path);
    let mut partial_guard = PartialGuard(Some(partial.clone()));
    let download_client = client.clone();
    let refresh_client = client.clone();
    let download_partial = partial.clone();
    let expected_ext = ext.clone();
    let result = media::with_fresh_reference(
        media,
        move |media| {
            let client = download_client.clone();
            let partial = download_partial.clone();
            async move { chats::download_to(&client, &media, &partial, |_| {}, None).await }
        },
        move |_| {
            let client = refresh_client.clone();
            let expected_ext = expected_ext.clone();
            async move {
                let message = crate::download::timed(
                    "deleted media metadata",
                    crate::download::METADATA_TIMEOUT,
                    async { Ok(client.get_messages_by_id(peer, &[id]).await?) },
                )
                .await?
                .into_iter()
                .next()
                .flatten();
                let Some(message) = message else {
                    return Ok(None);
                };
                if eligible_ext(
                    &message,
                    block_dangerous_auto_download,
                    block_archive_auto_download,
                )
                .as_deref()
                    != Some(expected_ext.as_str())
                {
                    return Ok(None);
                }
                Ok(message.media())
            }
        },
    )
    .await;
    result?;

    let db = Arc::clone(db);
    let published = tauri::async_runtime::spawn_blocking(move || {
        let res = preserve_non_ephemeral(&db, peer_id, id, || {
            publish_noclobber(&partial, &path)?;
            Ok(Some(path))
        });
        let _ = std::fs::remove_file(&partial);
        res
    })
    .await
    .map_err(UiError::internal)??;
    partial_guard.0 = None;
    Ok(published.map(|path| PreservedMedia { peer_id, id, path }))
}

#[cfg(test)]
mod tests {
    use super::{
        LocalPreservation, PreservedMedia, mark_preserved, preserve_cached_candidates,
        preserve_from_cache, target_path,
    };
    use crate::store;
    use std::path::{Path, PathBuf};

    #[test]
    fn mark_preserved_requires_a_row() {
        let db = store::open(":memory:").unwrap();
        let err = mark_preserved(&db, Path::new("/x.jpg"), 7, 99).unwrap_err();
        assert_eq!(err.code, "MEDIA_ROW_MISSING");
    }

    #[test]
    fn target_path_layout() {
        assert_eq!(
            target_path(Path::new("cache"), -1_001_234_567_890, 42, "jpg"),
            Path::new("cache")
                .join("deleted_media")
                .join("-1001234567890")
                .join("42.jpg")
        );
    }

    /// A private temp tree per test, so parallel test runs cannot collide.
    fn temp_cache(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-media-copy-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn cached_thumbnail_is_preserved_with_its_bytes() {
        let dir = temp_cache("thumb");
        let source = dir.join("messages").join("7_5.jpg");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"thumbnail bytes").unwrap();

        let preserved =
            preserve_from_cache(&dir, 7, 5).expect("the cached thumbnail is preserved");
        assert_eq!(preserved, target_path(&dir, 7, 5, "jpg"));
        assert_eq!(std::fs::read(&preserved).unwrap(), b"thumbnail bytes");

        // A second call finds the already-preserved file: same path, same
        // bytes, no second copy.
        let again = preserve_from_cache(&dir, 7, 5).expect("the preserved file is found again");
        assert_eq!(again, preserved);
        assert_eq!(std::fs::read(&again).unwrap(), b"thumbnail bytes");
    }

    #[test]
    fn local_pass_preserves_cached_rows_before_peer_resolution() {
        let dir = temp_cache("local-first");
        let peer_id = i64::MIN; // Invalid for PeerId: this pass must not resolve a peer at all.
        let db = store::open(":memory:").unwrap();
        {
            let conn = db.lock().unwrap();
            for id in [5, 6] {
                conn.execute(
                    "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral)
                     VALUES(?1,?2,'',0,'','photo',0,0,0,0,'',0,0,'[]','[]',0,0)",
                    rusqlite::params![peer_id, id],
                )
                .unwrap();
            }
        }
        let source = dir.join("messages").join(format!("{peer_id}_5.jpg"));
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"cached before deletion").unwrap();

        // This is the complete local stage used by copy_deleted_media. It has
        // no Client, Session or Semaphore, so an unknown peer and a forbidden
        // network cannot prevent durable cache preservation.
        let LocalPreservation { preserved, misses } =
            preserve_cached_candidates(&db, &dir, peer_id, &[5, 6]);
        let path = target_path(&dir, peer_id, 5, "jpg");
        assert_eq!(misses, [6]);
        assert_eq!(
            preserved,
            [PreservedMedia { peer_id, id: 5, path: path.clone() }]
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"cached before deletion");
        let stored: String = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = 5",
                [peer_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, path.to_string_lossy());
    }

    #[test]
    fn no_cached_files_fall_back_to_none() {
        let dir = temp_cache("empty");
        assert_eq!(preserve_from_cache(&dir, 9, 9), None);
    }

    #[test]
    fn full_file_beats_cached_thumbnail() {
        let dir = temp_cache("priority");
        let full = dir.join("files").join("8_4.mp4");
        let thumb = dir.join("messages").join("8_4.jpg");
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::create_dir_all(thumb.parent().unwrap()).unwrap();
        std::fs::write(&full, b"full video").unwrap();
        std::fs::write(&thumb, b"thumbnail").unwrap();

        let preserved = preserve_from_cache(&dir, 8, 4).expect("the full file is preserved");
        assert_eq!(preserved, target_path(&dir, 8, 4, "mp4"));
        assert_eq!(std::fs::read(&preserved).unwrap(), b"full video");
    }

    /// Anti-delete survival: the preserved file must outlive the cache original.
    /// Cache files are write-once immutable, so `preserve_from_cache` hard-links
    /// them when the filesystem allows; removing the source then leaves the
    /// link (and its bytes) intact in `deleted_media/`. The copy fallback
    /// survives the same removal, so this holds on every filesystem.
    #[test]
    fn preserved_link_survives_source_removal() {
        let dir = temp_cache("link-survive");
        let source = dir.join("files").join("7_5.mp4");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let bytes = b"immutable cached media bytes";
        std::fs::write(&source, bytes).unwrap();

        let preserved = preserve_from_cache(&dir, 7, 5).expect("the cached file is preserved");
        assert_eq!(preserved, target_path(&dir, 7, 5, "mp4"));
        assert_eq!(std::fs::read(&preserved).unwrap(), bytes);

        // Where the platform exposes the inode, prove the bytes are shared by a
        // hard link rather than duplicated by the copy fallback.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                std::fs::metadata(&source).unwrap().ino(),
                std::fs::metadata(&preserved).unwrap().ino(),
                "preserve must hard-link the immutable cache file, not copy it"
            );
        }

        // The cache trimmer removes the original; the preserved file must keep
        // the bytes alive (on NTFS a hard link holds the data after remove_file).
        std::fs::remove_file(&source).unwrap();
        assert!(preserved.is_file(), "the preserved file survives the source removal");
        assert_eq!(std::fs::read(&preserved).unwrap(), bytes);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Windows counterpart of the inode check above: the preserved file must
    /// share its data with the cache original through an NTFS hard link.
    /// `GetFileInformationByHandle` proves it — the two names expose the same
    /// volume/file index and the file has more than one link. The copy fallback
    /// would keep the index distinct (nNumberOfLinks stays 1).
    #[cfg(windows)]
    #[test]
    fn preserved_file_is_a_hard_link_on_windows() {
        use std::mem::zeroed;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };

        fn info(path: &Path) -> BY_HANDLE_FILE_INFORMATION {
            let file = std::fs::File::open(path).unwrap();
            // SAFETY: the handle is open for the duration of the call and the
            // out-struct is a properly sized, zeroed BY_HANDLE_FILE_INFORMATION.
            unsafe {
                let mut out: BY_HANDLE_FILE_INFORMATION = zeroed();
                let ok = GetFileInformationByHandle(file.as_raw_handle() as _, &mut out);
                assert_ne!(ok, 0, "GetFileInformationByHandle failed for {}", path.display());
                out
            }
        }

        let dir = temp_cache("win-hardlink");
        let source = dir.join("files").join("7_5.mp4");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"immutable cached media bytes").unwrap();

        // The temp volume must support hard links (NTFS). On FAT/exFAT the
        // preserve path falls back to the copy by design, so there is nothing
        // to assert about linking there — say so instead of failing.
        let probe = dir.join("probe.link");
        if std::fs::hard_link(&source, &probe).is_err() {
            eprintln!(
                "skip: {} does not support hard links; preserve falls back to copy",
                dir.display()
            );
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        std::fs::remove_file(&probe).unwrap();

        let preserved = preserve_from_cache(&dir, 7, 5).expect("the cached file is preserved");
        let original = info(&source);
        let link = info(&preserved);
        assert_eq!(original.dwVolumeSerialNumber, link.dwVolumeSerialNumber);
        assert_eq!(original.nFileIndexHigh, link.nFileIndexHigh);
        assert_eq!(original.nFileIndexLow, link.nFileIndexLow);
        assert!(
            link.nNumberOfLinks > 1,
            "preserve must hard-link the cache file, not copy it ({} link(s))",
            link.nNumberOfLinks
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batched_candidate_lookup_filters_a_mixed_batch() {
        let db = store::open(":memory:").unwrap();
        let peer = 7i64;
        {
            let conn = db.lock().unwrap();
            // (id, kind, ephemeral, media_path): only 1 and 5 are preservable.
            let rows: [(i32, &str, i32, Option<&str>); 5] = [
                (1, "photo", 0, None),
                (2, "text", 0, None),
                (3, "photo", 1, None),
                (4, "video", 0, Some("/already-preserved")),
                (5, "voice", 0, None),
            ];
            for (id, kind, eph, mp) in rows {
                conn.execute(
                    "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path)
                     VALUES(?1,?2,'',0,'',?3,0,0,0,0,'',0,0,'[]','[]',0,?4,?5)",
                    rusqlite::params![peer, id, kind, eph, mp],
                )
                .unwrap();
            }
        }
        let conn = db.lock().unwrap();
        // id 6 is absent; the result keeps the input order, not the row order.
        let got = super::preservable_ids(&conn, peer, &[5, 1, 2, 3, 4, 6]);
        assert_eq!(got, vec![5, 1]);
        assert_eq!(super::preservable_ids(&conn, peer, &[]), Vec::<i32>::new());
    }

    /// C-4: a deletion batch may name the same id twice (a retry, overlapping
    /// update windows). The candidate lookup must collapse duplicates to their
    /// FIRST occurrence, or the local pass preserves the same message twice and
    /// the window receives two mediaPreserved events for one attachment.
    #[test]
    fn duplicate_ids_collapse_to_first_occurrence() {
        let db = store::open(":memory:").unwrap();
        let peer = 7i64;
        {
            let conn = db.lock().unwrap();
            for id in [5, 1] {
                conn.execute(
                    "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral)
                     VALUES(?1,?2,'',0,'','photo',0,0,0,0,'',0,0,'[]','[]',0,0)",
                    rusqlite::params![peer, id],
                )
                .unwrap();
            }
        }
        let conn = db.lock().unwrap();
        let got = super::preservable_ids(&conn, peer, &[5, 1, 5, 1, 5]);
        assert_eq!(got, vec![5, 1], "duplicates collapse, first occurrence wins");
    }

    /// C-4 end to end: the local preservation pass over a batch with duplicate
    /// ids yields ONE PreservedMedia per id (one mediaPreserved event) and one
    /// miss per uncached id — not one per input occurrence.
    #[test]
    fn duplicate_batch_ids_preserve_once() {
        let dir = temp_cache("dup-local");
        let peer_id = 7i64;
        let db = store::open(":memory:").unwrap();
        {
            let conn = db.lock().unwrap();
            for id in [5, 6] {
                conn.execute(
                    "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral)
                     VALUES(?1,?2,'',0,'','photo',0,0,0,0,'',0,0,'[]','[]',0,0)",
                    rusqlite::params![peer_id, id],
                )
                .unwrap();
            }
        }
        let source = dir.join("messages").join(format!("{peer_id}_5.jpg"));
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, b"cached bytes").unwrap();

        let LocalPreservation { preserved, misses } =
            preserve_cached_candidates(&db, &dir, peer_id, &[5, 6, 5, 6]);
        assert_eq!(
            preserved,
            [PreservedMedia { peer_id, id: 5, path: target_path(&dir, peer_id, 5, "jpg") }],
            "one preservation per id, not per input occurrence"
        );
        assert_eq!(misses, [6], "one network-fallback miss per uncached id");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
