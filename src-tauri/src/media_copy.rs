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
use crate::media_cache::FILE_EXTENSIONS as FILE_EXTS;
use crate::store::Db;
use crate::store::session::SqliteSession;

pub fn target_path(cache_dir: &Path, peer_id: i64, id: i32, ext: &str) -> PathBuf {
    cache_dir
        .join("deleted_media")
        .join(peer_id.to_string())
        .join(format!("{id}.{ext}"))
}

/// Extensions a cached compressed thumbnail carries.
const THUMB_EXTS: [&str; 2] = ["jpg", "webp"];

#[cfg(test)]
fn preserve_from_cache(cache_dir: &Path, peer_id: i64, id: i32) -> Option<PathBuf> {
    publish_cached(cache_dir, peer_id, id).map(|file| file.path)
}

/// Only the writer that created a copy can roll it back if its row disappears.
struct PublishedFile {
    path: PathBuf,
    created: bool,
}

impl PublishedFile {
    fn existing(path: PathBuf) -> Option<Self> {
        preserved_file(&path).then_some(Self {
            path,
            created: false,
        })
    }
}

fn publish_cached(cache_dir: &Path, peer_id: i64, id: i32) -> Option<PublishedFile> {
    if has_cache_link(
        cache_dir,
        &[
            cache_dir.join("files"),
            cache_dir.join("messages"),
            cache_dir.join("deleted_media"),
        ],
    ) {
        return None;
    }
    let stem = format!("{peer_id}_{id}");
    let file_dir = cache_dir.join("files");
    let published = cache_dir.join("deleted_media").join(peer_id.to_string());
    if is_path_link(&published) {
        return None;
    }
    // Full cached files take priority. A successful publication can outlive
    // both a crash before the SQLite commit and eviction of its cache source.
    for &ext in FILE_EXTS {
        let source = file_dir.join(format!("{stem}.{ext}"));
        if preserved_file(&source) {
            let canonical = published.join(format!("{id}.{ext}"));
            let target = preservation_destination(&canonical)?;
            return publish_source(source, canonical, target);
        }
    }
    if published.is_dir() {
        for &ext in FILE_EXTS.iter().chain(["webp"].iter()) {
            let path = published.join(format!("{id}.{ext}"));
            if let Some(file) = PublishedFile::existing(path.clone())
                .or_else(|| PublishedFile::existing(path.with_extension(format!("recovered.{ext}"))))
            {
                return Some(file);
            }
        }
    }
    // Only ordinary anti-delete accepts a thumbnail as a last resort.
    for ext in THUMB_EXTS {
        let source = cache_dir.join("messages").join(format!("{stem}.{ext}"));
        if preserved_file(&source) {
            let canonical = published.join(format!("{id}.{ext}"));
            let target = preservation_destination(&canonical)?;
            return publish_source(source, canonical, target);
        }
    }
    None
}

/// A manual TTL action promises the complete attachment. Older canonical
/// paths can be compressed posters, including JPEGs with the same extension
/// as the original. Only full-file writes use this distinct destination.
fn full_target(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?;
    preservation_destination(&path.with_extension(format!("full.{ext}")))
}

fn complete_file(path: &Path, expected: Option<u64>) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        meta.is_file() && !crate::tg::is_link(&meta) && meta.len() != 0
            && expected.is_none_or(|len| len == meta.len())
    })
}

/// A burn owns its unique staging file until the last privacy check. The
/// final name may already belong to an earlier burn or a concurrent caller.
pub(crate) struct TtlOriginal {
    target: PathBuf,
    partial: Option<PathBuf>,
    expected: Option<u64>,
}

impl Drop for TtlOriginal {
    fn drop(&mut self) {
        if let Some(path) = self.partial.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl TtlOriginal {
    pub(crate) fn downloaded(partial: PathBuf, canonical: &Path, expected: Option<u64>) -> Option<Self> {
        let Some(target) = full_target(canonical) else {
            let _ = std::fs::remove_file(partial);
            return None;
        };
        let staged = Self { target, partial: Some(partial), expected };
        complete_file(staged.partial.as_deref()?, expected).then_some(staged)
    }

    /// All expensive copying happens before taking the connection lock. Only
    /// the short no-clobber publication and the row update are serialized.
    pub(crate) fn record(
        self,
        db: &Db,
        peer_id: i64,
        id: i32,
        validate: impl Fn() -> Result<(), UiError>,
    ) -> Result<String, UiError> {
        use rusqlite::OptionalExtension as _;
        let mut conn = db.lock().map_err(UiError::internal)?;
        let tx = conn.transaction()?;
        let previous: Option<String> = tx.query_row(
            "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = ?2 AND ephemeral = 1",
            params![peer_id, id], |row| row.get(0),
        ).optional()?.ok_or_else(|| UiError::new("MEDIA_ROW_MISSING", "the ephemeral message is gone"))?;
        let path = self.target.to_string_lossy().into_owned();
        if previous.as_ref().is_some_and(|saved| saved != &path) {
            return Err(UiError::new("MEDIA_PRESERVATION_FAILED", "another media copy is already recorded"));
        }
        validate()?;
        let created = match self.partial.as_deref() {
            Some(partial) => publish_noclobber(partial, &self.target)?,
            None => false,
        };
        let result = (|| -> Result<(), UiError> {
            if !complete_file(&self.target, self.expected) {
                return Err(UiError::new("MEDIA_PRESERVATION_FAILED", "incomplete media copy"));
            }
            if previous.is_none() {
                let changed = tx.execute(
                    "UPDATE messages SET media_path = ?1
                     WHERE peer_id = ?2 AND id = ?3 AND ephemeral = 1 AND media_path IS NULL",
                    params![path, peer_id, id],
                )?;
                if changed != 1 {
                    return Err(UiError::new("MEDIA_ROW_MISSING", "could not record preserved media"));
                }
            }
            validate()?;
            tx.commit()?;
            Ok(())
        })();
        if result.is_err() && created && previous.is_none() {
            // The transaction has rolled back. Never unlink a concurrent winner
            // or a copy referenced by an earlier successful operation.
            let claimed = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE media_path = ?1)",
                [&path], |row| row.get::<_, bool>(0),
            );
            if matches!(claimed, Ok(false)) {
                let _ = std::fs::remove_file(&self.target);
            }
        }
        result.map(|()| path)
    }
}

pub(crate) fn stage_cached_ttl(
    cache_dir: &Path,
    peer_id: i64,
    id: i32,
    ext: &str,
    expected: Option<u64>,
) -> Option<TtlOriginal> {
    if !safe_destination_dir(cache_dir, peer_id) || is_path_link(&cache_dir.join("files")) {
        return None;
    }
    let canonical = target_path(cache_dir, peer_id, id, ext);
    let target = full_target(&canonical)?;
    if complete_file(&target, expected) {
        return Some(TtlOriginal { target, partial: None, expected });
    }
    let source = cache_dir.join("files").join(format!("{peer_id}_{id}.{ext}"));
    if !complete_file(&source, expected) {
        return None;
    }
    let partial = media::unique_partial(&canonical);
    let file = publish_source(source, canonical, partial)?;
    if !file.created {
        return None;
    }
    Some(TtlOriginal { target, partial: Some(file.path), expected })
}

fn publish_source(source: PathBuf, canonical: PathBuf, target: PathBuf) -> Option<PublishedFile> {
    let target_parent = target.parent()?;
    if is_path_link(target_parent) || target_parent.parent().is_some_and(is_path_link) {
        return None;
    }
    if preserved_file(&target) {
        return Some(PublishedFile {
            path: target,
            created: false,
        });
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
            return preserved_file(&target).then_some(PublishedFile {
                path: target,
                created: true,
            });
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return PublishedFile::existing(target);
        }
        Err(_) => {}
    }
    // Fallback when linking fails (cross-device, an unsupported filesystem, or
    // the target appeared in a concurrent race): copy into an exclusively
    // created partial file and publish without clobbering a concurrent winner.
    // Recovery names contain an extra dot. Keep partial names compatible with
    // the strict abandoned-copy matcher even when the final target is recovered.
    let partial = media::unique_partial(&canonical);
    let mut src_file = std::fs::File::open(&source).ok()?;
    let expected = src_file.metadata().ok()?.len();
    let mut dst_file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial)
        .ok()?;
    if expected == 0 || std::io::copy(&mut src_file, &mut dst_file).ok() != Some(expected) {
        drop(dst_file);
        let _ = std::fs::remove_file(&partial);
        return None;
    }
    drop(dst_file);
    match publish_noclobber(&partial, &target) {
        Ok(created) => Some(PublishedFile {
            path: target,
            created,
        }),
        Err(_) => {
            let _ = std::fs::remove_file(&partial);
            None
        }
    }
}

fn is_path_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| crate::tg::is_link(&meta))
}

fn has_cache_link(cache_dir: &Path, dirs: &[PathBuf]) -> bool {
    is_path_link(cache_dir) || dirs.iter().any(|d| is_path_link(d))
}

fn preserved_file(path: &Path) -> bool {
    complete_file(path, None)
}

pub(crate) fn preservation_destination(path: &Path) -> Option<PathBuf> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || crate::tg::is_link(&meta) => None,
        Ok(meta) if meta.len() == 0 => {
            let ext = path.extension()?.to_str()?;
            let recovery = path.with_extension(format!("recovered.{ext}"));
            if is_path_link(&recovery) {
                None
            } else {
                Some(recovery)
            }
        }
        Ok(_) => Some(path.to_owned()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(path.to_owned()),
        Err(_) => None,
    }
}

/// Returns true only when this call created the destination. A zero-byte file
/// must never be accepted as proof that a message is safe to burn.
pub(crate) fn publish_noclobber(partial: &Path, target: &Path) -> std::io::Result<bool> {
    if !preserved_file(partial) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing or empty media",
        ));
    }
    static FALLBACK_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    match std::fs::hard_link(partial, target) {
        Ok(()) => {
            let _ = std::fs::remove_file(partial);
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && preserved_file(target) => {
            let _ = std::fs::remove_file(partial);
            Ok(false)
        }
        Err(_) => {
            // Filesystems without hard links: serialize check-and-rename so the
            // target is published atomically (never half-written) and concurrent
            // preservation within the process cannot clobber a winner.
            let _guard = FALLBACK_LOCK.lock();
            if preserved_file(target) {
                let _ = std::fs::remove_file(partial);
                return Ok(false);
            }
            match std::fs::symlink_metadata(target) {
                Ok(_) => Err(std::io::ErrorKind::AlreadyExists.into()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::rename(partial, target).map(|()| true)
                }
                Err(err) => Err(err),
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Preservation {
    Recorded(PathBuf),
    Miss,
    Skipped,
}

/// A stored path is never trusted as a file-system input. Only the exact name
/// generated for this slot, peer and message is eligible for local recovery.
fn recorded_target(cache_dir: &Path, peer_id: i64, id: i32, recorded: &str) -> Option<PathBuf> {
    let ext = Path::new(recorded).extension()?.to_str()?;
    if !FILE_EXTS.contains(&ext) && !THUMB_EXTS.contains(&ext) {
        return None;
    }
    let path = target_path(cache_dir, peer_id, id, ext);
    (path.as_os_str() == std::ffi::OsStr::new(recorded)).then_some(path)
}

fn safe_destination_dir(cache_dir: &Path, peer_id: i64) -> bool {
    let parent = cache_dir.join("deleted_media");
    !is_path_link(cache_dir)
        && !is_path_link(&parent)
        && !is_path_link(&parent.join(peer_id.to_string()))
}

pub(crate) fn prepare_destination_dir(cache_dir: &Path, peer_id: i64) -> std::io::Result<()> {
    let invalid =
        || std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid media directory");
    if !safe_destination_dir(cache_dir, peer_id) {
        return Err(invalid());
    }
    std::fs::create_dir_all(cache_dir.join("deleted_media").join(peer_id.to_string()))?;
    if !safe_destination_dir(cache_dir, peer_id) {
        return Err(invalid());
    }
    Ok(())
}

fn preserve_non_ephemeral(
    db: &Db,
    peer_id: i64,
    id: i32,
    previous: Option<&str>,
    publish: impl FnOnce() -> Result<Option<PublishedFile>, UiError>,
) -> Result<Preservation, UiError> {
    use rusqlite::OptionalExtension as _;

    // Recheck the snapshot immediately before publication. The previous value
    // is non-null only for a verified empty canonical file in the local pass.
    let eligible: bool = {
        let conn = db.lock().map_err(UiError::internal)?;
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages
             WHERE peer_id = ?1 AND id = ?2 AND ephemeral = 0 AND media_path IS ?3)",
            params![peer_id, id, previous],
            |row| row.get(0),
        )?
    };
    if !eligible {
        return Ok(Preservation::Skipped);
    }
    let Some(PublishedFile { path, created }) = publish()? else {
        // Repair attempts are local only. Do not redownload a recorded attachment.
        return Ok(if previous.is_some() {
            Preservation::Skipped
        } else {
            Preservation::Miss
        });
    };

    // No DB lock spans the potentially large copy. A concurrent write wins.
    let path_str = path.to_string_lossy();
    let conn = db.lock().map_err(UiError::internal)?;
    let changed = conn.execute(
        "UPDATE messages SET media_path = ?1
         WHERE peer_id = ?2 AND id = ?3 AND ephemeral = 0 AND media_path IS ?4",
        params![path_str, peer_id, id, previous],
    )?;
    if changed == 1 {
        return Ok(Preservation::Recorded(path));
    }
    let current: Option<Option<String>> = conn
        .query_row(
            "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = ?2",
            params![peer_id, id],
            |row| row.get(0),
        )
        .optional()?;
    if created && current.as_ref().and_then(|x| x.as_deref()) != Some(path_str.as_ref()) {
        // A stale worker can only discard its own unclaimed file. Keep the row
        // locked for this single unlink so a writer cannot claim it mid-cleanup.
        let _ = std::fs::remove_file(&path);
    }
    if current.is_none() {
        return Err(UiError::new(
            "MEDIA_ROW_MISSING",
            "the message row is gone; cannot record preserved media",
        ));
    }
    Ok(Preservation::Skipped)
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

/// One batched snapshot, preserving the original order. No filesystem calls
/// under the DB lock. A canonical recorded file may need local repair.
fn preservation_candidates(
    conn: &rusqlite::Connection,
    cache_dir: &Path,
    peer_id: i64,
    ids: &[i32],
) -> Vec<(i32, Option<String>)> {
    let mut found = rustc_hash::FxHashMap::default();
    // Chunk the IN list well under SQLite's variable limit; a failed chunk is
    // logged and skipped rather than dropping the whole batch silently.
    for chunk in ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, media_path FROM messages
             WHERE peer_id = ? AND id IN ({placeholders}) AND ephemeral = 0
               AND kind IN ('photo', 'video', 'voice', 'audio', 'sticker', 'gif', 'round')"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        params.push(&peer_id);
        for id in chunk {
            params.push(id);
        }
        match conn.prepare(&sql) {
            Ok(mut stmt) => match stmt.query_map(params.as_slice(), |row| {
                Ok((row.get::<_, i32>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                Ok(rows) => {
                    for (id, previous) in rows.flatten() {
                        if previous
                            .as_deref()
                            .is_none_or(|p| recorded_target(cache_dir, peer_id, id, p).is_some())
                        {
                            found.insert(id, previous);
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!("deleted media batch lookup failed for {peer_id}: {err}")
                }
            },
            Err(err) => tracing::warn!("deleted media batch lookup failed for {peer_id}: {err}"),
        }
    }
    // Removing the entry deduplicates retries without a separate seen set.
    ids.iter()
        .filter_map(|id| found.remove(id).map(|path| (*id, path)))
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
                return LocalPreservation {
                    preserved: Vec::new(),
                    misses: Vec::new(),
                };
            }
        };
        preservation_candidates(&conn, cache_dir, peer_id, message_ids)
    };

    let mut result = LocalPreservation {
        preserved: Vec::new(),
        misses: Vec::new(),
    };
    if !safe_destination_dir(cache_dir, peer_id) {
        return result;
    }
    for (id, previous) in candidates {
        let mut recovered = None;
        if let Some(recorded) = previous.as_deref() {
            let Some(path) = recorded_target(cache_dir, peer_id, id, recorded) else {
                continue;
            };
            let Some(destination) = preservation_destination(&path) else {
                continue;
            };
            if destination == path {
                continue;
            }
            // A previous run may have published the recovery before DB commit.
            recovered = PublishedFile::existing(destination);
        }
        match preserve_non_ephemeral(db, peer_id, id, previous.as_deref(), || {
            Ok(recovered.or_else(|| publish_cached(cache_dir, peer_id, id)))
        }) {
            Ok(Preservation::Recorded(path)) => {
                result.preserved.push(PreservedMedia { peer_id, id, path })
            }
            Ok(Preservation::Miss) => result.misses.push(id),
            Ok(Preservation::Skipped) => {}
            Err(err) => tracing::warn!(
                "deleted media DB mark failed for {peer_id}/{id}: {} ({})",
                err.message,
                err.code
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

fn eligible_media(
    message: &grammers_client::message::Message,
    block_dangerous: bool,
    block_archives: bool,
) -> Option<(grammers_client::media::Media, String)> {
    let media = message.media()?;
    let info = media::describe_media(message, Some(&media), false);
    if !matches!(
        info.kind,
        "photo" | "video" | "voice" | "audio" | "sticker" | "gif" | "round"
    ) || crate::download::is_auto_download_blocked_with_mime(
        &info.file_name,
        media::document_mime(&media),
        block_dangerous,
        block_archives,
    ) {
        return None;
    }
    if media::is_ephemeral(&media) {
        return None;
    }
    let ext = preservation_ext(&media)?;
    Some((media, ext))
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
    let Some((media, ext)) = eligible_media(
        &message,
        block_dangerous_auto_download,
        block_archive_auto_download,
    ) else {
        return Ok(None);
    };
    drop(message);
    let path = target_path(cache_dir, peer_id, id, &ext);
    let cached_db = Arc::clone(db);
    let cached_dir = cache_dir.to_owned();
    let existing = path.clone();
    let cached = tauri::async_runtime::spawn_blocking(move || {
        if !safe_destination_dir(&cached_dir, peer_id) {
            return Ok(Preservation::Skipped);
        }
        preserve_non_ephemeral(&cached_db, peer_id, id, None, || {
            Ok(publish_cached(&cached_dir, peer_id, id)
                .or_else(|| PublishedFile::existing(preservation_destination(&existing)?)))
        })
    })
    .await
    .map_err(UiError::internal)??;
    match cached {
        Preservation::Recorded(path) => return Ok(Some(PreservedMedia { peer_id, id, path })),
        Preservation::Skipped => return Ok(None),
        Preservation::Miss => {}
    }

    let dir = cache_dir.to_owned();
    tauri::async_runtime::spawn_blocking(move || prepare_destination_dir(&dir, peer_id))
        .await
        .map_err(UiError::internal)??;

    // A partial download must never be served as a preserved attachment.
    // Unique per attempt so a concurrent preserve/retry cannot collide.
    struct PartialGuard(Option<PathBuf>);
    impl Drop for PartialGuard {
        fn drop(&mut self) {
            if let Some(p) = self.0.take() {
                drop(tauri::async_runtime::spawn_blocking(move || {
                    let _ = std::fs::remove_file(p);
                }));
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
                Ok(eligible_media(
                    &message,
                    block_dangerous_auto_download,
                    block_archive_auto_download,
                )
                .and_then(|(media, ext)| (ext == expected_ext).then_some(media)))
            }
        },
    )
    .await;
    result?;

    let db = Arc::clone(db);
    let published = tauri::async_runtime::spawn_blocking(move || {
        let res = preserve_non_ephemeral(&db, peer_id, id, None, || {
            let Some(path) = preservation_destination(&path) else {
                return Ok(None);
            };
            let created = publish_noclobber(&partial, &path)?;
            Ok(Some(PublishedFile { path, created }))
        });
        let _ = std::fs::remove_file(&partial);
        res
    })
    .await
    .map_err(UiError::internal)??;
    partial_guard.0 = None;
    Ok(match published {
        Preservation::Recorded(path) => Some(PreservedMedia { peer_id, id, path }),
        Preservation::Skipped | Preservation::Miss => None,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        LocalPreservation, PreservedMedia, TtlOriginal, preserve_cached_candidates,
        preserve_from_cache, target_path,
    };
    use crate::store;
    use std::path::{Path, PathBuf};

    #[tokio::test]
    async fn eligible_media_excludes_timed_media_and_respects_both_download_filters() {
        use grammers_client::{Client, SenderPool, message::{InputMessage, Message}, tl};
        use grammers_session::{storages::MemorySession, types::PeerId};

        // Only construct local messages. No sender runner or network connection is needed.
        let pool = SenderPool::new(std::sync::Arc::new(MemorySession::default()), 12345);
        let client = Client::new(pool.handle);
        let video = |name: &str, ttl_seconds| {
            let document = tl::types::Document {
                id: 5,
                access_hash: 7,
                file_reference: vec![],
                date: 1,
                mime_type: "video/mp4".into(),
                size: 8,
                thumbs: None,
                video_thumbs: None,
                dc_id: 2,
                attributes: vec![tl::types::DocumentAttributeFilename { file_name: name.into() }.into()],
            };
            let media = tl::types::MessageMediaDocument {
                nopremium: false,
                spoiler: false,
                video: true,
                round: false,
                voice: false,
                document: Some(document.into()),
                alt_documents: None,
                ttl_seconds,
                video_cover: None,
                video_timestamp: None,
            };
            Message::from_raw_short_updates(
                &client,
                tl::types::UpdateShortSentMessage {
                    out: true,
                    id: 5,
                    pts: 1,
                    pts_count: 1,
                    date: 1,
                    media: Some(media.into()),
                    entities: None,
                    ttl_period: None,
                },
                InputMessage::new(),
                PeerId::user(7).unwrap().to_ambient_ref(),
            )
        };
        let regular = video("clip.mp4", None);
        let (_, ext) = super::eligible_media(&regular, true, true).unwrap();
        assert_eq!(ext, "mp4");
        assert!(super::eligible_media(&video("clip.mp4", Some(1)), false, false).is_none());
        let executable = video("clip.exe", None);
        let archive = video("clip.zip", None);
        assert!(super::eligible_media(&executable, true, false).is_none());
        assert!(super::eligible_media(&archive, false, true).is_none());
        assert!(super::eligible_media(&executable, false, true).is_some());
        assert!(super::eligible_media(&archive, true, false).is_some());
    }

    fn ttl_db() -> store::Db {
        let db = store::open(":memory:").unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral)
             VALUES(8,5,'',0,'','video',0,0,0,0,'x.mp4',8,1,'[]','[]',0,1)", [],
        ).unwrap();
        db
    }

    fn staged_download(dir: &Path) -> TtlOriginal {
        super::prepare_destination_dir(dir, 8).unwrap();
        let canonical = target_path(dir, 8, 5, "mp4");
        let partial = super::media::unique_partial(&canonical);
        std::fs::write(&partial, b"original").unwrap();
        TtlOriginal::downloaded(partial, &canonical, Some(8)).unwrap()
    }

    #[test]
    fn downloaded_ttl_requires_a_durable_message_row() {
        let dir = temp_cache("ttl-no-row");
        let db = store::open(":memory:").unwrap();
        let file = staged_download(&dir);
        let partial = file.partial.clone().unwrap();
        let target = file.target.clone();
        let err = file.record(&db, 8, 5, || Ok(())).unwrap_err();
        assert_eq!(err.code, "MEDIA_ROW_MISSING");
        assert!(!partial.exists() && !target.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ttl_privacy_change_before_publication_or_commit_rolls_back_only_owned_files() {
        let dir = temp_cache("ttl-privacy");
        let db = ttl_db();
        for cached in [false, true] {
            for fail_on in [1, 2] {
                let file = if cached {
                    std::fs::create_dir_all(dir.join("files")).unwrap();
                    std::fs::write(dir.join("files/8_5.mp4"), b"original").unwrap();
                    super::stage_cached_ttl(&dir, 8, 5, "mp4", Some(8)).unwrap()
                } else {
                    staged_download(&dir)
                };
                let partial = file.partial.clone().unwrap();
                let target = file.target.clone();
                let calls = std::cell::Cell::new(0);
                let err = file.record(&db, 8, 5, || {
                    calls.set(calls.get() + 1);
                    if calls.get() == fail_on {
                        Err(super::UiError::new("SETTINGS_CHANGED", "disabled"))
                    } else { Ok(()) }
                }).unwrap_err();
                assert_eq!(err.code, "SETTINGS_CHANGED");
                assert!(!partial.exists() && !target.exists());
                assert!(db.lock().unwrap().query_row(
                    "SELECT media_path IS NULL FROM messages WHERE peer_id = 8 AND id = 5",
                    [], |row| row.get::<_, bool>(0),
                ).unwrap());
                if cached {
                    assert_eq!(std::fs::read(dir.join("files/8_5.mp4")).unwrap(), b"original");
                }
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ttl_failure_keeps_a_concurrent_winner_and_never_replaces_a_recorded_path() {
        let dir = temp_cache("ttl-winner");
        let db = ttl_db();
        let loser = staged_download(&dir);
        let winner = staged_download(&dir);
        std::fs::write(winner.partial.as_ref().unwrap(), b"existing").unwrap();
        let saved = winner.record(&db, 8, 5, || Ok(())).unwrap();
        let calls = std::cell::Cell::new(0);
        let err = loser.record(&db, 8, 5, || {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                return Err(super::UiError::new("SETTINGS_CHANGED", "disabled"));
            }
            Ok(())
        }).unwrap_err();
        assert_eq!(err.code, "SETTINGS_CHANGED");
        assert_eq!(std::fs::read(&saved).unwrap(), b"existing");
        let mut different = staged_download(&dir);
        let other = different.target.with_extension("jpg");
        different.target = other.clone();
        assert!(different.record(&db, 8, 5, || Ok(())).is_err());
        assert!(!other.exists());
        assert_eq!(db.lock().unwrap().query_row(
            "SELECT media_path FROM messages WHERE peer_id = 8 AND id = 5",
            [], |row| row.get::<_, String>(0),
        ).unwrap(), saved);
        std::fs::remove_dir_all(dir).unwrap();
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
    fn ttl_requires_the_full_file_even_when_a_poster_has_the_same_extension() {
        let dir = temp_cache("ttl-full-file");
        super::prepare_destination_dir(&dir, 8).unwrap();
        std::fs::create_dir_all(dir.join("messages")).unwrap();
        std::fs::create_dir_all(dir.join("files")).unwrap();
        let thumb = dir.join("messages").join("8_5.jpg");
        let legacy = target_path(&dir, 8, 5, "jpg");
        std::fs::write(&thumb, b"poster").unwrap();
        std::fs::write(&legacy, b"poster").unwrap();
        for ext in ["mp4", "jpg"] {
            assert!(super::stage_cached_ttl(&dir, 8, 5, ext, None).is_none());
            let file = dir.join("files").join(format!("8_5.{ext}"));
            std::fs::write(&file, b"short").unwrap();
            assert!(super::stage_cached_ttl(&dir, 8, 5, ext, Some(8)).is_none());
            std::fs::write(&file, b"original").unwrap();
            let db = ttl_db();
            let saved = super::stage_cached_ttl(&dir, 8, 5, ext, Some(8)).unwrap()
                .record(&db, 8, 5, || Ok(())).unwrap();
            assert_eq!(std::fs::read(&saved).unwrap(), b"original");
            std::fs::remove_file(&file).unwrap();
            let reopened = super::stage_cached_ttl(&dir, 8, 5, ext, Some(8)).unwrap();
            assert_eq!(reopened.record(&db, 8, 5, || Ok(())).unwrap(), saved);
        }
        assert_eq!(std::fs::read(&legacy).unwrap(), b"poster");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ttl_rejects_short_downloads_and_incomplete_concurrent_destinations() {
        let dir = temp_cache("ttl-incomplete");
        super::prepare_destination_dir(&dir, 8).unwrap();
        let canonical = target_path(&dir, 8, 5, "mp4");
        let target = super::full_target(&canonical).unwrap();
        let partial = super::media::unique_partial(&canonical);
        std::fs::write(&partial, b"short").unwrap();
        assert!(TtlOriginal::downloaded(partial.clone(), &canonical, Some(8)).is_none());
        assert!(!target.exists());
        std::fs::write(&partial, b"original").unwrap();
        std::fs::write(&target, b"short").unwrap();
        let file = TtlOriginal::downloaded(partial, &canonical, Some(8)).unwrap();
        assert!(file.record(&ttl_db(), 8, 5, || Ok(())).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"short");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn no_cached_files_fall_back_to_none() {
        let dir = temp_cache("empty");
        assert_eq!(preserve_from_cache(&dir, 9, 9), None);
    }

    #[test]
    fn empty_file_does_not_displace_a_real_thumbnail_or_become_preserved_media() {
        let dir = temp_cache("empty-full");
        let full = dir.join("files").join("8_4.mp4");
        let thumb = dir.join("messages").join("8_4.jpg");
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::create_dir_all(thumb.parent().unwrap()).unwrap();
        std::fs::write(&full, []).unwrap();
        std::fs::write(&thumb, b"thumbnail").unwrap();
        let preserved = preserve_from_cache(&dir, 8, 4).unwrap();
        assert_eq!(std::fs::read(preserved).unwrap(), b"thumbnail");
        let target = target_path(&dir, 8, 4, "mp4");
        assert!(super::publish_noclobber(&full, &target).is_err());
        assert!(!target.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_recheck_recovers_empty_target_without_replacing_saved_media() {
        let dir = temp_cache("empty-target");
        let source = dir.join("files").join("8_4.mp4");
        let target = target_path(&dir, 8, 4, "mp4");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&source, b"cached").unwrap();
        std::fs::write(&target, []).unwrap();
        let recovered = preserve_from_cache(&dir, 8, 4).unwrap();
        assert_ne!(recovered, target);
        assert_eq!(std::fs::metadata(&target).unwrap().len(), 0);
        std::fs::remove_file(&source).unwrap();
        std::fs::write(&source, b"new cache").unwrap();
        assert_eq!(preserve_from_cache(&dir, 8, 4).unwrap(), recovered);
        assert_eq!(std::fs::read(&recovered).unwrap(), b"cached");
        std::fs::write(&target, b"working copy").unwrap();
        assert_eq!(preserve_from_cache(&dir, 8, 4).unwrap(), target);
        assert_eq!(std::fs::read(&target).unwrap(), b"working copy");
        assert_eq!(std::fs::read(&recovered).unwrap(), b"cached");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_recheck_repairs_a_recorded_empty_file_only_for_its_own_row() {
        let dir = temp_cache("empty-recorded");
        let db = store::open(":memory:").unwrap();
        let original = target_path(&dir, 8, 4, "mp4");
        std::fs::create_dir_all(original.parent().unwrap()).unwrap();
        std::fs::create_dir_all(dir.join("files")).unwrap();
        let conn = db.lock().unwrap();
        for id in 4..=7 {
            let mut path = target_path(&dir, 8, id, "mp4");
            if id == 6 {
                path = dir.join("unrelated.mp4");
            }
            let data: &[u8] = if id == 5 { b"valid" } else { b"" };
            std::fs::write(&path, data).unwrap();
            std::fs::write(dir.join("files").join(format!("8_{id}.mp4")), b"cache").unwrap();
            conn.execute(
                "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path,deleted)
                 VALUES(8,?1,'',0,'','video',0,0,0,0,'',0,0,'[]','[]',0,?2,?3,1)",
                rusqlite::params![id, id == 7, path.to_string_lossy()],
            ).unwrap();
        }
        drop(conn);
        let result = preserve_cached_candidates(&db, &dir, 8, &[4, 4, 5, 6, 7]);
        assert_eq!(result.preserved.len(), 1);
        assert!(result.misses.is_empty());
        let path = &result.preserved[0].path;
        assert_eq!(path, &original.with_extension("recovered.mp4"));
        assert_eq!(std::fs::read(path).unwrap(), b"cache");
        assert_eq!(std::fs::metadata(&original).unwrap().len(), 0);
        assert_eq!(
            std::fs::read(target_path(&dir, 8, 5, "mp4")).unwrap(),
            b"valid"
        );
        assert_eq!(
            std::fs::metadata(dir.join("unrelated.mp4")).unwrap().len(),
            0
        );
        let stored: String = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT media_path FROM messages WHERE peer_id=8 AND id=4 AND deleted=1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, path.to_string_lossy());
        let repeat = preserve_cached_candidates(&db, &dir, 8, &[4, 5, 6, 7]);
        assert!(repeat.preserved.is_empty() && repeat.misses.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_recheck_finds_published_original_after_cache_eviction() {
        let dir = temp_cache("recover-null-path");
        let db = store::open(":memory:").unwrap();
        super::prepare_destination_dir(&dir, 8).unwrap();
        std::fs::create_dir_all(dir.join("messages")).unwrap();
        for id in 4..=7 {
            let path = target_path(&dir, 8, id, "mp4");
            if id == 4 {
                std::fs::write(path, b"published video").unwrap();
            } else if id == 5 || id == 6 {
                std::fs::write(path.with_extension("recovered.mp4"), b"published video").unwrap();
                if id == 5 {
                    std::fs::write(path, b"").unwrap();
                }
            }
            if id != 6 {
                std::fs::write(dir.join("messages").join(format!("8_{id}.jpg")), b"poster").unwrap();
            }
            db.lock().unwrap().execute(
                "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,deleted)
                 VALUES(8,?1,'',0,'','video',0,0,0,0,'',0,0,'[]','[]',0,0,1)",
                [id],
            ).unwrap();
        }
        let result = preserve_cached_candidates(&db, &dir, 8, &[4, 5, 6, 7]);
        assert_eq!(result.misses, Vec::<i32>::new());
        assert_eq!(result.preserved.len(), 4);
        for row in result.preserved {
            let expected: &[u8] = if row.id == 7 { b"poster" } else { b"published video" };
            assert_eq!(std::fs::read(&row.path).unwrap(), expected);
            let value: String = db.lock().unwrap().query_row(
                "SELECT media_path FROM messages WHERE peer_id = 8 AND id = ?1",
                [row.id], |row| row.get(0),
            ).unwrap();
            assert_eq!(value, row.path.to_string_lossy());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_recheck_recovers_after_interruption_without_downloading_again() {
        let dir = temp_cache("recover-interrupted");
        let db = store::open(":memory:").unwrap();
        super::prepare_destination_dir(&dir, 8).unwrap();
        for id in 4..=6 {
            let original = target_path(&dir, 8, id, "mp4");
            std::fs::write(&original, b"").unwrap();
            if id == 4 {
                std::fs::write(original.with_extension("recovered.mp4"), b"committed").unwrap();
            }
            // A record for message 6 must not adopt a file belonging to 4.
            let recorded = if id == 6 {
                target_path(&dir, 8, 4, "mp4")
            } else {
                original
            };
            db.lock().unwrap().execute(
                "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path,deleted)
                 VALUES(8,?1,'',0,'','video',0,0,0,0,'',0,0,'[]','[]',0,0,?2,1)",
                rusqlite::params![id, recorded.to_string_lossy()],
            ).unwrap();
        }
        let result = preserve_cached_candidates(&db, &dir, 8, &[4, 5, 6]);
        assert!(result.misses.is_empty());
        assert_eq!(
            result.preserved,
            [PreservedMedia {
                peer_id: 8,
                id: 4,
                path: target_path(&dir, 8, 4, "mp4").with_extension("recovered.mp4"),
            }]
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_recheck_concurrent_writer_wins_without_losing_existing_media() {
        use super::{Preservation, PublishedFile, preserve_non_ephemeral};
        let dir = temp_cache("concurrent-writer");
        let db = store::open(":memory:").unwrap();
        super::prepare_destination_dir(&dir, 8).unwrap();
        for (id, created, claim_same, gone) in [
            (1, false, false, false),
            (2, true, true, false),
            (3, true, false, false),
            (4, false, false, true),
            (5, true, false, true),
        ] {
            let original = target_path(&dir, 8, id, "mp4");
            let path = original.with_extension("recovered.mp4");
            db.lock().unwrap().execute(
                "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path,deleted)
                 VALUES(8,?1,'',0,'','video',0,0,0,0,'',0,0,'[]','[]',0,0,?2,1)",
                rusqlite::params![id, original.to_string_lossy()],
            ).unwrap();
            let next = if claim_same {
                path.clone()
            } else {
                original.with_extension("jpg")
            };
            let result = preserve_non_ephemeral(&db, 8, id, original.to_str(), || {
                std::fs::write(&path, b"preserved")?;
                // The copy must not own the SQLite mutex while doing file I/O.
                let conn = db.try_lock().unwrap();
                if gone {
                    conn.execute("DELETE FROM messages WHERE peer_id=8 AND id=?1", [id])?;
                } else {
                    conn.execute(
                        "UPDATE messages SET media_path=?1 WHERE peer_id=8 AND id=?2",
                        rusqlite::params![next.to_string_lossy(), id],
                    )?;
                }
                Ok(Some(PublishedFile {
                    path: path.clone(),
                    created,
                }))
            });
            if gone {
                assert_eq!(result.unwrap_err().code, "MEDIA_ROW_MISSING");
            } else {
                assert_eq!(result.unwrap(), Preservation::Skipped);
                let stored: String = db
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT media_path FROM messages WHERE peer_id=8 AND id=?1",
                        [id],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(stored, next.to_string_lossy());
            }
            assert_eq!(path.exists(), !created || claim_same);
        }
        std::fs::remove_dir_all(dir).unwrap();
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
        let got = super::preservation_candidates(&conn, Path::new("cache"), peer, &[5, 1, 5, 1, 5]);
        assert_eq!(
            got,
            vec![(5, None), (1, None)],
            "duplicates collapse, first occurrence wins"
        );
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
