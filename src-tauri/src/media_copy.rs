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

/// Copies every cached attachment that does not have a preserved file yet.
/// A deletion must never lose the message itself just because its media failed.
/// The session is the connection's own instance — a second `SqliteSession`
/// on the same database would keep a second DC/peer cache that drifts.
pub async fn copy_deleted_media(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    session: &SqliteSession,
    downloads: &Semaphore,
    peer_id: i64,
    message_ids: &[i32],
) {
    let candidates = {
        let conn = match db.lock() {
            Ok(conn) => conn,
            Err(err) => {
                tracing::warn!("deleted media lookup failed for {peer_id}: {err}");
                return;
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
    if candidates.is_empty() {
        return;
    }

    let Some(id) = PeerId::from_bot_api_dialog_id(peer_id) else {
        tracing::warn!("deleted media peer is invalid: {peer_id}");
        return;
    };
    let peer = match session.peer_ref(id).await {
        Ok(Some(peer)) => peer,
        Ok(None) => {
            tracing::warn!("deleted media peer is unknown: {peer_id}");
            return;
        }
        Err(err) => {
            tracing::warn!("deleted media peer lookup failed for {peer_id}: {err}");
            return;
        }
    };

    for id in candidates {
        let _permit = match downloads.acquire().await {
            Ok(permit) => permit,
            Err(err) => {
                tracing::warn!("deleted media download lock failed for {peer_id}/{id}: {err}");
                return;
            }
        };
        if let Err(err) = copy_one(client, cache_dir, db, peer, peer_id, id).await {
            tracing::warn!(
                "deleted media copy failed for {peer_id}/{id}: {} ({})",
                err.message, err.code
            );
        }
    }
}

async fn copy_one(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    peer: PeerRef,
    peer_id: i64,
    id: i32,
) -> Result<(), UiError> {
    // A deleted message is usually gone server-side, so the cached copy is
    // the reliable source; the network below is only a best-effort fallback.
    if let Some(path) = preserve_from_cache(cache_dir, peer_id, id) {
        return mark_preserved(db, &path, peer_id, id);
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
        return Ok(());
    }
    let Some(media) = message.media() else {
        return Ok(());
    };
    // Anti-delete is separate from the TTL switch: ephemeral media stays unpreserved.
    if media::is_ephemeral(&media) {
        return Ok(());
    }
    let ext = info.file_ext.unwrap_or(match info.kind {
        "photo" => "jpg",
        "video" | "gif" | "round" => "mp4",
        "voice" => "ogg",
        "audio" => "mp3",
        "sticker" => "webp",
        _ => return Ok(()),
    });
    let path = target_path(cache_dir, peer_id, id, ext);
    if !path.is_file() {
        let dir = path
            .parent()
            .ok_or_else(|| UiError::internal("deleted media path has no parent"))?;
        std::fs::create_dir_all(dir)?;
        // A partial download must never be served as a preserved attachment.
        let partial = path.with_extension("part");
        if let Err(err) = chats::download_to(client, &media, &partial, |_| {}).await {
            let _ = std::fs::remove_file(&partial);
            return Err(err);
        }
        std::fs::rename(&partial, &path)?;
    }

    mark_preserved(db, &path, peer_id, id)
}

#[cfg(test)]
mod tests {
    use super::{mark_preserved, preserve_from_cache, target_path};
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
