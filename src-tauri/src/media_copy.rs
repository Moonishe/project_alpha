//! Best-effort full-media copies for messages kept by anti-delete.

use std::path::{Path, PathBuf};

use grammers_client::Client;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerRef};
use rusqlite::{OptionalExtension, params};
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
const FILE_EXTS: [&str; 6] = ["mp4", "webm", "ogg", "mp3", "m4a", "jpg"];
/// Extensions a cached compressed thumbnail carries.
const THUMB_EXTS: [&str; 2] = ["jpg", "webp"];

/// Preserves a deleted message's media from the local cache alone: the
/// server usually does not hand a deleted message back, so the cached file
/// or thumbnail is the reliable source, and the network below stays only a
/// best-effort fallback. `None` (nothing cached, or the copy failed) lets
/// the caller try the network instead.
pub(crate) fn preserve_from_cache(cache_dir: &Path, peer_id: i64, id: i32) -> Option<PathBuf> {
    let stem = format!("{peer_id}_{id}");
    // A full cached file beats a compressed thumbnail.
    let mut found = None;
    for ext in FILE_EXTS {
        let path = cache_dir.join("files").join(format!("{stem}.{ext}"));
        if path.is_file() {
            found = Some((path, ext));
            break;
        }
    }
    if found.is_none() {
        for ext in THUMB_EXTS {
            let path = cache_dir.join("messages").join(format!("{stem}.{ext}"));
            if path.is_file() {
                found = Some((path, ext));
                break;
            }
        }
    }
    let (source, ext) = found?;
    let target = target_path(cache_dir, peer_id, id, ext);
    if target.is_file() {
        // Preserved on an earlier pass: no second copy of the same bytes.
        return Some(target);
    }
    std::fs::create_dir_all(target.parent()?).ok()?;
    // A partial copy must never be served as a preserved attachment.
    let partial = target.with_extension("part");
    if std::fs::copy(&source, &partial).is_err() || std::fs::rename(&partial, &target).is_err() {
        let _ = std::fs::remove_file(&partial);
        return None;
    }
    Some(target)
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
        message_ids
            .iter()
            .filter_map(|id| {
                let found = conn
                    .query_row(
                        "SELECT id FROM messages
                         WHERE peer_id = ?1 AND id = ?2 AND media_path IS NULL AND ephemeral = 0
                           AND kind IN ('photo', 'video', 'voice', 'audio', 'sticker', 'gif', 'round')",
                        params![peer_id, id],
                        |row| row.get::<_, i32>(0),
                    )
                    .optional();
                match found {
                    Ok(Some(id)) => Some(id),
                    Ok(None) => None,
                    Err(err) => {
                        tracing::warn!("deleted media lookup failed for {peer_id}/{id}: {err}");
                        None
                    }
                }
            })
            .collect::<Vec<_>>()
    };

    let mut result = LocalPreservation { preserved: Vec::new(), misses: Vec::new() };
    for id in candidates {
        let Some(path) = preserve_from_cache(cache_dir, peer_id, id) else {
            result.misses.push(id);
            continue;
        };
        match mark_preserved(db, &path, peer_id, id) {
            Ok(()) => result.preserved.push(PreservedMedia { peer_id, id, path }),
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
    downloads: &Semaphore,
    peer_id: i64,
    message_ids: &[i32],
) -> Vec<PreservedMedia> {
    let LocalPreservation { mut preserved, misses } =
        preserve_cached_candidates(db, cache_dir, peer_id, message_ids);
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

    for id in misses {
        let _permit = match downloads.acquire().await {
            Ok(permit) => permit,
            Err(err) => {
                tracing::warn!("deleted media download lock failed for {peer_id}/{id}: {err}");
                return preserved;
            }
        };
        match copy_one(client, cache_dir, db, peer, peer_id, id).await {
            Ok(Some(path)) => preserved.push(path),
            Ok(None) => {}
            Err(err) => tracing::warn!(
                "deleted media copy failed for {peer_id}/{id}: {} ({})",
                err.message, err.code
            ),
        }
    }
    preserved
}

async fn copy_one(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    peer: PeerRef,
    peer_id: i64,
    id: i32,
) -> Result<Option<PreservedMedia>, UiError> {
    // A deleted message is usually gone server-side, so the cached copy is
    // the reliable source; the network below is only a best-effort fallback.
    if let Some(path) = preserve_from_cache(cache_dir, peer_id, id) {
        mark_preserved(db, &path, peer_id, id)?;
        return Ok(Some(PreservedMedia { peer_id, id, path }));
    }
    let message = client
        .get_messages_by_id(peer, &[id])
        .await?
        .into_iter()
        .next()
        .flatten()
        .ok_or_else(|| UiError::new("MEDIA_EMPTY", "message is not available"))?;
    let info = media::describe(&message);
    if !matches!(
        info.kind,
        "photo" | "video" | "voice" | "audio" | "sticker" | "gif" | "round"
    ) {
        return Ok(None);
    }
    let Some(media) = message.media() else {
        return Ok(None);
    };
    // Anti-delete is separate from the TTL switch: ephemeral media stays unpreserved.
    if media::is_ephemeral(&media) {
        return Ok(None);
    }
    let ext = match &media {
        grammers_client::media::Media::Photo(_) => "jpg".to_owned(),
        grammers_client::media::Media::Document(document) => match &document.raw.document {
            Some(grammers_client::tl::enums::Document::Document(document)) => {
                media::document_preservation_ext(document)
            }
            _ => return Ok(None),
        },
        grammers_client::media::Media::Sticker(sticker) => match &sticker.document.raw.document {
            Some(grammers_client::tl::enums::Document::Document(document)) => {
                media::document_preservation_ext(document)
            }
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    let path = target_path(cache_dir, peer_id, id, &ext);
    if !path.is_file() {
        let dir = path
            .parent()
            .ok_or_else(|| UiError::internal("deleted media path has no parent"))?;
        std::fs::create_dir_all(dir)?;
        // A partial download must never be served as a preserved attachment.
        let partial = path.with_extension("part");
        let download_client = client.clone();
        let refresh_client = client.clone();
        let download_partial = partial.clone();
        let result = media::with_fresh_reference(
            media,
            move |media| {
                let client = download_client.clone();
                let partial = download_partial.clone();
                async move { chats::download_to(&client, &media, &partial, |_| {}).await }
            },
            move |_| {
                let client = refresh_client.clone();
                async move {
                    let message = client
                        .get_messages_by_id(peer, &[id])
                        .await?
                        .into_iter()
                        .next()
                        .flatten();
                    Ok(message.and_then(|message| message.media()))
                }
            },
        )
        .await;
        if let Err(err) = result {
            let _ = std::fs::remove_file(&partial);
            return Err(err);
        }
        std::fs::rename(&partial, &path)?;
    }

    mark_preserved(db, &path, peer_id, id)?;
    Ok(Some(PreservedMedia { peer_id, id, path }))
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
            "oxigram-media-copy-{name}-{}",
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
}
