//! Best-effort full-media copies for messages kept by anti-delete.

use std::path::{Path, PathBuf};
use std::sync::Arc;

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

/// Copies every cached attachment that does not have a preserved file yet.
/// A deletion must never lose the message itself just because its media failed.
pub async fn copy_deleted_media(
    client: &Client,
    cache_dir: &Path,
    db: &Db,
    downloads: &Semaphore,
    peer_id: i64,
    message_ids: &[i32],
) {
    let candidates = {
        let conn = match db.lock() {
            Ok(conn) => conn,
            Err(err) => {
                eprintln!("deleted media lookup failed for {peer_id}: {err}");
                return;
            }
        };
        message_ids
            .iter()
            .filter_map(|id| {
                let found = conn
                    .query_row(
                        "SELECT id FROM messages
                         WHERE peer_id = ?1 AND id = ?2 AND media_path IS NULL
                           AND kind IN ('photo', 'video', 'voice', 'audio', 'sticker', 'gif', 'round')",
                        params![peer_id, id],
                        |row| row.get::<_, i32>(0),
                    )
                    .optional();
                match found {
                    Ok(Some(id)) => Some(id),
                    Ok(None) => None,
                    Err(err) => {
                        eprintln!("deleted media lookup failed for {peer_id}/{id}: {err}");
                        None
                    }
                }
            })
            .collect::<Vec<_>>()
    };
    if candidates.is_empty() {
        return;
    }

    let session = match SqliteSession::load(Arc::clone(db)) {
        Ok(session) => session,
        Err(err) => {
            eprintln!("deleted media session failed for {peer_id}: {err}");
            return;
        }
    };
    let Some(id) = PeerId::from_bot_api_dialog_id(peer_id) else {
        eprintln!("deleted media peer is invalid: {peer_id}");
        return;
    };
    let peer = match session.peer_ref(id).await {
        Ok(Some(peer)) => peer,
        Ok(None) => {
            eprintln!("deleted media peer is unknown: {peer_id}");
            return;
        }
        Err(err) => {
            eprintln!("deleted media peer lookup failed for {peer_id}: {err}");
            return;
        }
    };

    for id in candidates {
        let _permit = match downloads.acquire().await {
            Ok(permit) => permit,
            Err(err) => {
                eprintln!("deleted media download lock failed for {peer_id}/{id}: {err}");
                return;
            }
        };
        if let Err(err) = copy_one(client, cache_dir, db, peer, peer_id, id).await {
            eprintln!(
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

    let path = path.to_string_lossy().into_owned();
    let conn = db.lock().map_err(UiError::internal)?;
    conn.execute(
        "UPDATE messages SET media_path = ?1 WHERE peer_id = ?2 AND id = ?3",
        params![path, peer_id, id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::target_path;
    use std::path::Path;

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
}
