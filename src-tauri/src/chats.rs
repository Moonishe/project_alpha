//! Dialog list, message history, sending and pictures: network calls plus
//! the cache.

use std::path::{Path, PathBuf};

use grammers_client::message::Message;
use grammers_client::peer::{Dialog, Peer};
use grammers_client::tl;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use rusqlite::OptionalExtension;
use serde::Serialize;

use crate::error::UiError;
use crate::media;
use crate::media_copy;
use crate::service;
use crate::store::Db;
use crate::store::chats::{self as cache, DialogRow, MessageRow, PollAnswer, PollData, Presence};
use crate::tg::{DialogCursor, Handles, Telegram};

const DIALOG_PAGE: usize = 50;
const MAX_HISTORY_PAGE: usize = 100;
/// Telegram's limit for one text message, in UTF-16 code units.
const MAX_MESSAGE_LEN: usize = 4096;
/// Telegram's fixed ID of the Archive folder.
const ARCHIVE_FOLDER: i32 = 1;

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct DialogPage {
    pub dialogs: Vec<DialogRow>,
    /// No more dialogs on the server after this page.
    pub done: bool,
    /// Index of the first returned row in this generation (0 = full resync).
    pub start: usize,
    /// Monotonic generation ID; a new full resync must replace, not merge,
    /// the previous generation's list in the window.
    pub resync_id: u64,
}

/// How a chat is presented: enough to draw its row in the list.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerSummary {
    // Same closed value set as DialogRow.kind (this fn produces it).
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub photo_id: Option<String>,
}

/// The dialog list as it was last seen, for an instant first paint.
pub async fn cached_dialogs(tg: &Telegram) -> Result<Vec<DialogRow>, UiError> {
    let Handles { db, .. } = tg.handles().await?;
    with_db(&db, |conn| cache::load_dialogs(conn))
}

/// Fetches the next page of dialogs; `reset` starts over from the top.
pub async fn load_dialogs(tg: &Telegram, reset: bool) -> Result<DialogPage, UiError> {
    let Handles { client, db, .. } = tg.handles().await?;
    let mut guard = tg.dialog_cursor.lock().await;
    if reset || guard.is_none() {
        let generation = tg.dialog_generation.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        // Capture the generation's retention semantics once: a mid-resync
        // toggle cannot change what an unfinished generation means.
        let settings = tg.settings.get();
        *guard = Some(DialogCursor {
            iter: client.iter_dialogs(),
            loaded: 0,
            generation,
            seen: Default::default(),
            preserve_removed: settings.cache_removed_chats,
            unlimited_pins: settings.unlimited_pins,
        });
    }
    let Some(cursor) = guard.as_mut() else {
        return Err(UiError::internal("dialog cursor unavailable"));
    };

    let mut rows = Vec::with_capacity(DIALOG_PAGE);
    let mut done = false;
    while rows.len() < DIALOG_PAGE {
        match cursor.iter.next().await {
            // Official clients hide groups that no longer exist as such. With
            // chat caching on, they are kept instead — archived, readable.
            Ok(Some(dialog))
                if is_defunct(&dialog) && !tg.settings.get().cache_removed_chats => {}
            Ok(Some(dialog)) => rows.push(dialog_row(&dialog)),
            Ok(None) => {
                done = true;
                break;
            }
            Err(err) => {
                // The iterator's position is unknown after a failure.
                *guard = None;
                return Err(err.into());
            }
        }
    }

    let start = cursor.loaded;
    // Save each page, but do NOT mass-delete or mass-mark the previous list.
    // A full reconcile is valid only after the server iterator is exhausted.
    if let Err(err) = with_db(&db, |conn| {
        cache::save_dialogs_generation_page(conn, start, &rows, cursor.preserve_removed, cursor.unlimited_pins)?;
        if cursor.unlimited_pins {
            // The window replaces its list with this page: reflect the
            // preserved DB pin state, or local pins vanish from the UI on
            // every full resync even though the store kept them.
            cache::overlay_local_pins(conn, &mut rows)?;
        }
        Ok(())
    }) {
        // A failed page may be replayed only from a NEW iterator; advancing
        // `loaded` here would silently skip its rows forever.
        *guard = None;
        return Err(err);
    }
    cursor.loaded += rows.len();
    cursor.seen.extend(rows.iter().map(|row| row.id));

    if done {
        if let Err(err) = with_db(&db, |conn| {
            cache::reconcile_dialog_generation(
                conn,
                &cursor.seen,
                cursor.preserve_removed,
                cursor.unlimited_pins,
            )?;
            if start == 0 {
                // A full generation has a canonical snapshot: this is what the
                // window replaces its list with, not merely the final page.
                rows = cache::load_dialogs(conn)?;
            } else {
                // The window appends the kept removed chats to the tail page.
                let kept = cache::load_removed(conn)?;
                for chat in kept {
                    if !rows.iter().any(|row| row.id == chat.id) {
                        rows.push(chat);
                    }
                }
            }
            if cursor.unlimited_pins {
                cache::overlay_local_pins(conn, &mut rows)?;
            }
            Ok(())
        }) {
            *guard = None;
            return Err(err);
        }
    }
    Ok(DialogPage {
        dialogs: rows,
        done,
        start,
        resync_id: cursor.generation,
    })
}

/// Cached messages older than `before_id`, newest first.
pub async fn cached_history(
    tg: &Telegram,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    let Handles { db, .. } = tg.handles().await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);
    with_db(&db, |conn| cache::load_messages(conn, peer_id, before_id, limit))
}

/// Fetches messages older than `before_id` from Telegram, newest first, and
/// brings the cache in line with what the server returned.
pub async fn history(
    tg: &Telegram,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    let handles = tg.handles().await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);

    // A locally kept removed chat no longer exists server-side, so the page
    // fetch either fails outright or comes back empty — and `sync_history_page`
    // would then treat that as "the server deleted everything in this span"
    // and wipe the whole cached history (or, with anti-delete on, flag every
    // row as deleted). The `removed` flag is only ever set when
    // `cache_removed_chats` was on, so checking the dialog flag alone is
    // enough: serve the local copy — for this chat it is all there is. An
    // empty page just means nothing was ever cached.
    let cached = with_db(&handles.db, |conn| {
        if cache::dialog_is_removed(conn, peer_id) {
            cache::load_messages(conn, peer_id, before_id, limit).map(Some)
        } else {
            Ok(None)
        }
    })?;
    if let Some(rows) = cached {
        return Ok(rows);
    }

    let peer = resolve_peer(&handles, peer_id).await?;

    let mut iter = handles.client.iter_messages(peer).limit(limit);
    if let Some(before_id) = before_id {
        iter = iter.offset_id(before_id);
    }
    let mut rows = Vec::with_capacity(limit);
    while let Some(message) = iter.next().await? {
        rows.push(message_row(&message, peer_id));
    }

    let save = tg.settings.get().save_deleted;
    let rows = with_db(&handles.db, |conn| {
        cache::sync_history_page(conn, save, peer_id, before_id, limit, &rows)?;
        // Return the cache span: the server rows plus any preserved-media
        // chips (burn with save_ttl / anti-delete) the hard-delete spares, so
        // a kept file stays reachable across reopens even with save_deleted off.
        cache::load_messages(conn, peer_id, before_id, limit)
    })?;
    Ok(rows)
}

/// One page of a chat's shared media of one kind ("media" = photos and
/// videos, "file", "link", "voice", "audio"), newest first, older than
/// `before_id`. Not cached: the profile panel asks for it on demand.
pub async fn shared_media(
    tg: &Telegram,
    peer_id: i64,
    kind: &str,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    use tl::enums::MessagesFilter as F;
    let filter = match kind {
        "media" => F::InputMessagesFilterPhotoVideo,
        "file" => F::InputMessagesFilterDocument,
        "link" => F::InputMessagesFilterUrl,
        "voice" => F::InputMessagesFilterRoundVoice,
        "audio" => F::InputMessagesFilterMusic,
        "pinned" => F::InputMessagesFilterPinned,
        _ => return Err(UiError::new("BAD_REQUEST", "unknown media kind")),
    };
    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);
    let mut iter = handles
        .client
        .search_messages(peer)
        .filter(filter)
        .limit(limit);
    if let Some(before_id) = before_id {
        iter = iter.offset_id(before_id);
    }
    let mut rows = Vec::with_capacity(limit);
    while let Some(message) = iter.next().await? {
        rows.push(message_row(&message, peer_id));
    }
    Ok(rows)
}

/// Turns notifications for a chat off for good, or back on.
pub async fn set_muted(tg: &Telegram, peer_id: i64, muted: bool) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::account::UpdateNotifySettings {
        peer: tl::types::InputNotifyPeer {
            peer: (&peer).into(),
        }
        .into(),
        settings: tl::types::InputPeerNotifySettings {
            show_previews: None,
            silent: None,
            // Telegram's "forever" is the largest 32-bit time.
            mute_until: Some(if muted { i32::MAX } else { 0 }),
            sound: None,
            stories_muted: None,
            stories_hide_sender: None,
            stories_sound: None,
        }
        .into(),
    };
    handles.client.invoke(&request).await?;
    with_db(&handles.db, |conn| cache::set_muted(conn, peer_id, muted))?;
    // Muting changes which chats the tray total counts.
    tg.recompute_unread();
    Ok(())
}

pub async fn send_message(
    tg: &Telegram,
    peer_id: i64,
    text: &str,
    reply_to: Option<i32>,
) -> Result<MessageRow, UiError> {
    // Validate what Telegram actually receives: markup delimiters do not count
    // toward the limit, and delimiters alone are an empty message.
    let (plain, entities) = crate::markup::parse(text.trim());
    if plain.trim().is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if plain.encode_utf16().count() > MAX_MESSAGE_LEN {
        return Err(UiError::new("MESSAGE_TOO_LONG", "message is too long"));
    }

    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    // **bold**, __italic__, `code`… as typed in Telegram Desktop.
    let message = grammers_client::message::InputMessage::new()
        .text(plain.clone())
        .fmt_entities(entities.clone())
        .reply_to(reply_to);
    let random_id = crate::actions::generate_random_ids(1)[0];
    let request = tl::functions::messages::SendMessage {
        no_webpage: false,
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: reply_to.map(crate::actions::input_reply_to),
        message: plain.clone(),
        random_id,
        reply_markup: None,
        entities: (!entities.is_empty()).then_some(entities),
        schedule_date: None,
        schedule_repeat_period: None,
        send_as: None,
        noforwards: false,
        update_stickersets_order: false,
        invert_media: false,
        quick_reply_shortcut: None,
        effect: None,
        allow_paid_floodskip: false,
        allow_paid_stars: None,
        suggested_post: None,
        rich_message: None,
    };
    // Raw invoke: grammers' send_message panics on Combined/TooLong echoes and
    // manufactures id=0. The offline hook fires before classification so no
    // echo variant can bypass ghost-online's offline packet.
    let response = crate::actions::invoke_accepted(
        || handles.client.invoke(&request),
        || crate::actions::schedule_send_offline(tg, &handles),
    )
    .await?;
    let pending = crate::actions::accepted_pending_row(peer_id, random_id, plain, reply_to);
    let row = crate::actions::resolve_single_message(
        &handles, peer, peer_id, random_id, response, message, pending,
    )
    .await;
    // The RPC already succeeded: a cache failure must not become a send error
    // (that would invite a blind retry and a duplicate); the update stream repairs.
    crate::actions::cache_sent_rows(&handles, std::slice::from_ref(&row));
    Ok(row)
}

/// Tells Telegram the chat was read, as official clients do when it is opened.
/// Ghost mode skips only the network side: the chat is still marked read
/// locally, so the unread badge disappears exactly as if it had been sent.
pub async fn mark_read(tg: &Telegram, peer_id: i64) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    let exception = with_db(&handles.db, |conn| cache::ghost_exception(conn, peer_id))?;
    let send = send_read(&tg.settings.get(), peer_id, exception);
    if send {
        let peer = resolve_peer(&handles, peer_id).await?;
        handles.client.mark_as_read(peer).await?;
    }
    with_db(&handles.db, |conn| {
        cache::clear_unread(conn, peer_id)?;
        // A ghost read is a local truth the server does not share; mark it
        // so dialog resyncs keep the badge cleared. A real receipt clears
        // the marker — the server knows, its pages are authoritative again.
        cache::set_ghost_read(conn, peer_id, !send)
    })?;
    tg.recompute_unread();
    Ok(())
}

/// Path of the picture for a message (photo thumbnail, sticker or preview
/// frame), downloading it on first use.
pub async fn message_image(tg: &Telegram, peer_id: i64, message_id: i32) -> Result<String, UiError> {
    let handles = tg.handles().await?;
    let dir = tg.cache_dir_for(&handles.slot).join("messages");
    // The format is only known once the message is fetched, so look for both.
    for ext in ["jpg", "webp"] {
        let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
        if path.is_file() {
            return Ok(path_string(path));
        }
    }

    // Coalesced per peer: a chat full of photos shares one round-trip.
    // Refetching the message also yields a fresh file reference.
    let message = tg
        .fetch_message_coalesced(&handles, peer_id, message_id)
        .await?
        .ok_or_else(no_picture)?;
    let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
    // TTL media has no `image` source by default; when the user opted into
    // keeping it, lift the TTL gate so the picture is fetched like any other.
    let allow_ttl = allow_ephemeral_download(&tg.settings.get());
    let source = media::describe_with(&message, allow_ttl).image.ok_or_else(no_picture)?;
    let path = dir.join(format!("{peer_id}_{message_id}.{}", source.ext));
    media::fetch(&handles.client, &source, &path).await?;
    Ok(path_string(path))
}

/// Path of a chat's profile photo, downloading it on first use. A new photo
/// has a new ID and therefore a new file.
pub async fn avatar(tg: &Telegram, peer_id: i64, photo_id: &str) -> Result<String, UiError> {
    let photo: i64 = photo_id.parse().map_err(|_| no_picture())?;
    let handles = tg.handles().await?;
    let path = tg
        .cache_dir_for(&handles.slot)
        .join("avatars")
        .join(format!("{peer_id}_{photo}.jpg"));
    if path.is_file() {
        return Ok(path_string(path));
    }

    let peer = resolve_peer(&handles, peer_id).await?;
    let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
    media::fetch(&handles.client, &media::avatar(peer, photo), &path).await?;
    Ok(path_string(path))
}

/// Path of a custom emoji's picture, downloading it on first use.
pub async fn custom_emoji(tg: &Telegram, id: &str) -> Result<String, UiError> {
    let document_id: i64 = id.parse().map_err(|_| no_picture())?;
    let handles = tg.handles().await?;
    let path = tg
        .cache_dir_for(&handles.slot)
        .join("emoji")
        .join(format!("{document_id}.webp"));
    if path.is_file() {
        return Ok(path_string(path));
    }

    let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
    let documents = handles
        .client
        .invoke(&tl::functions::messages::GetCustomEmojiDocuments {
            document_id: vec![document_id],
        })
        .await?;
    let source = documents
        .iter()
        .find_map(|document| match document {
            tl::enums::Document::Document(document) => media::custom_emoji(document),
            tl::enums::Document::Empty(_) => None,
        })
        .ok_or_else(no_picture)?;
    media::fetch(&handles.client, &source, &path).await?;
    Ok(path_string(path))
}

/// Path of the full file behind a message (video, audio, original photo),
/// downloading it on first use.
/// Downloads the full file behind a message into the cache, reporting the
/// bytes received so far through `progress`.
pub async fn message_file(
    tg: &Telegram,
    peer_id: i64,
    message_id: i32,
    progress: impl Fn(u64),
) -> Result<String, UiError> {
    let handles = tg.handles().await?;
    let dir = tg.cache_dir_for(&handles.slot).join("files");
    for ext in ["mp4", "webm", "ogg", "mp3", "m4a", "jpg"] {
        let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
        if path.is_file() {
            // A hit is a use: `trim_cache` evicts by mtime, so reads must
            // refresh it or the most-played files are evicted first.
            touch(&path);
            return Ok(path_string(path));
        }
    }

    let peer = resolve_peer(&handles, peer_id).await?;
    let message = handles
        .client
        .get_messages_by_id(peer, &[message_id])
        .await?
        .into_iter()
        .next()
        .flatten()
        .ok_or_else(no_picture)?;
    // Lift the TTL gate when the user opted into keeping self-destructing media.
    let allow_ttl = allow_ephemeral_download(&tg.settings.get());
    let ext = media::describe_with(&message, allow_ttl).file_ext.ok_or_else(no_picture)?;
    let media = message.media().ok_or_else(no_picture)?;

    // Full-file downloads share the thumbnail semaphore so opening many videos
    // at once cannot stack unbounded 4-worker chunk pumps.
    let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
    // A logout during the fetch must not let this task recreate the erased tree.
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
    // Download under another name so an interrupted file is never played.
    let partial = path.with_extension("part");
    let result = download_to(&handles.client, &media, &partial, progress).await;
    if result.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    result?;
    std::fs::rename(&partial, &path)?;
    // The eviction walk stats every file in `files/`; that must not run on
    // the async worker right after each download, so it goes to the
    // blocking pool (fire and forget: a missed trim is caught by the next).
    let keep = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Single-flight + debounce: skip if a walk is already running; the next
        // download's trim catches up, so concurrent downloads don't stack walks.
        // Recover a poisoned lock so one panic cannot disable eviction forever.
        let _guard = match TRIM_RUNNING.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return,
        };
        trim_cache(&dir, FILE_CACHE_LIMIT, &keep);
    });
    Ok(path_string(path))
}

/// Manually destroys a self-destructing message ("burn"). With `save_ttl`
/// on, the media is preserved FIRST (local cache, then a best-effort
/// download) so the user keeps a copy; then the server-side destroy is
/// triggered: incoming media burns through the read receipt that starts its
/// timer, own messages are revoked outright. Irreversible — the UI confirms
/// before calling this.
/// Records a successfully downloaded TTL file through the same affected-rows
/// guard as cache preservation: without the message row there is no durable
/// chip to open it from, so the burn must not proceed.
fn record_preserved_download(db: &Db, path: &Path, peer_id: i64, message_id: i32) -> Result<(), UiError> {
    media_copy::mark_preserved(db, path, peer_id, message_id)
}

pub async fn burn_ephemeral(tg: &Telegram, slot: &str, peer_id: i64, message_id: i32) -> Result<Option<String>, UiError> {
    // Bind to the account the window captured: a burn is irreversible, so it
    // must never land on whichever account happens to be active at RPC time.
    let handles = tg.handles_for(slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let message = handles
        .client
        .get_messages_by_id(peer, &[message_id])
        .await?
        .into_iter()
        .next()
        .flatten()
        .ok_or_else(|| UiError::new("MEDIA_EMPTY", "the message is not available"))?;
    let media = message
        .media()
        .ok_or_else(|| UiError::new("MEDIA_NOT_EPHEMERAL", "the message has no media"))?;
    if !media::is_ephemeral(&media) {
        return Err(UiError::new("MEDIA_NOT_EPHEMERAL", "the message is not self-destructing"));
    }
    // Incoming channel posts burn from their post date, not from a read
    // receipt — "burning" one would only hide the row until the next sync.
    if !message.outgoing() && peer.id.kind() == PeerKind::Channel {
        return Err(UiError::new("MEDIA_NOT_BURNABLE", "channel posts cannot be burned manually"));
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let mut preserved_path: Option<String> = None;
    if tg.settings.get().save_ttl {
        let dir = tg.cache_dir_for(&handles.slot);
        let mut preserved = false;
        if let Some(path) = media_copy::preserve_from_cache(&dir, peer_id, message_id) {
            // Record the path too: without it the UI cannot open the file
            // the Confirm dialog just promised to keep.
            preserved =
                media_copy::mark_preserved(&handles.db, &path, peer_id, message_id).is_ok();
            if preserved {
                preserved_path = Some(path.to_string_lossy().into_owned());
            }
        }
        if !preserved {
            // No local copy: try the network before the message is gone.
            let info = media::describe_with(&message, true);
            if let Some(ext) = info.file_ext {
                let target = media_copy::target_path(&dir, peer_id, message_id, ext);
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let partial = target.with_extension("part");
                let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
                if download_to(&handles.client, &media, &partial, |_| {}).await.is_ok()
                    && std::fs::rename(&partial, &target).is_ok()
                {
                    let path = target.to_string_lossy().into_owned();
                    preserved = record_preserved_download(&handles.db, &target, peer_id, message_id).is_ok();
                    if preserved {
                        preserved_path = Some(path);
                    }
                } else {
                    let _ = std::fs::remove_file(&partial);
                }
            }
        }
        // The user opted into keeping TTL media: destroying it without a
        // copy would silently break that promise — abort the burn instead.
        if !preserved {
            return Err(UiError::new(
                "MEDIA_PRESERVATION_FAILED",
                "the media could not be preserved; burn aborted",
            ));
        }
    }
    if message.outgoing() {
        if peer.id.kind() == PeerKind::Channel {
            handles.client.delete_messages(peer, &[message_id]).await?;
        } else {
            handles
                .client
                .invoke(&tl::functions::messages::DeleteMessages { revoke: true, id: vec![message_id] })
                .await?;
        }
    } else {
        // The read receipt starts the server's destroy timer for the media.
        handles
            .client
            .invoke(&tl::functions::messages::ReadMessageContents { id: vec![message_id] })
            .await?;
    }
    // With save_ttl the media was preserved: keep the row as a local chip so
    // the file stays reachable from the chat even when save_deleted is off
    // (the hard-delete path spares rows carrying a preserved media_path).
    if tg.settings.get().save_ttl {
        let _ = with_db(&handles.db, |conn| {
            cache::mark_messages_deleted_inner(conn, Some(peer_id), &[message_id])
        });
    }
    Ok(preserved_path)
}

/// Returns only an already-preserved copy: Telegram cannot supply the original
/// after deletion, and this command must never trigger a network download.
pub async fn deleted_media_path(
    tg: &Telegram,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    use rusqlite::{OptionalExtension, params};

    let Handles { db, .. } = tg.handles().await?;
    with_db(&db, |conn| {
        conn.query_row(
            "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = ?2",
            params![peer_id, message_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
    })?
    .flatten()
    .ok_or_else(|| UiError::new("MEDIA_EMPTY", "not saved"))
}

/// Videos and audio kept for replay; beyond this the oldest go first.
const FILE_CACHE_LIMIT: u64 = 500 * 1024 * 1024;

/// Refreshes a cached file's modification time (best effort: a locked or
/// vanished file just keeps its old mtime). Opens the file for writing
/// without truncating — the content is untouched, only the timestamp moves.
fn touch(path: &std::path::Path) {
    let _ = std::fs::File::options()
        .write(true)
        .open(path)
        .and_then(|file| file.set_modified(std::time::SystemTime::now()));
}

/// An abandoned partial download older than this is reclaimed; a fresher one
/// is still downloading and must never be evicted.
const STALE_PART_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// Single-flight guard: only one cache eviction walk runs at a time. A download
/// that arrives mid-walk skips its trim (the next one catches up — a missed
/// trim is harmless, the cache converges), so rapid downloads don't stack walks.
static TRIM_RUNNING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Deletes the least recently written files in `dir` until it holds at most
/// `limit` bytes. `keep` (the file just fetched) is never deleted. In-flight
/// partial downloads (`.part`/`.oxipart`) are spared from eviction; only ones
/// abandoned past `STALE_PART_AGE` are reclaimed.
fn trim_cache(dir: &std::path::Path, limit: u64, keep: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    let mut files: Vec<(std::time::SystemTime, u64, std::path::PathBuf)> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else { continue };
        let path = entry.path();
        let is_partial = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext == "part" || ext == "oxipart");
        if is_partial {
            // Reclaim only abandoned partials; a fresh one is still downloading.
            if now.duration_since(modified).is_ok_and(|age| age >= STALE_PART_AGE) {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        files.push((modified, meta.len(), path));
    }
    let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, len, path) in files {
        if total <= limit {
            break;
        }
        if path != keep && std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// Downloads `media` to `path`, several 512 KB chunks at a time (as
/// official clients do: one request after another is slow on a far data
/// centre), reporting the bytes received so far. Memory stays at a few chunks.
pub(crate) async fn download_to(
    client: &grammers_client::Client,
    media: &grammers_client::media::Media,
    path: &std::path::Path,
    progress: impl Fn(u64),
) -> Result<(), UiError> {
    use std::io::{Seek, SeekFrom, Write};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};

    /// grammers' chunk size for `iter_download`.
    const CHUNK: u64 = 512 * 1024;

    let file = std::fs::File::create(path)?;
    let Some(size) = media.size().map(|size| size as u64).filter(|size| *size > CHUNK) else {
        // Small or of unknown size: one request after another is fine.
        let mut file = std::io::BufWriter::new(file);
        let mut download = client.iter_download(media);
        let mut done = 0;
        while let Some(chunk) = download.next().await? {
            file.write_all(&chunk)?;
            done += chunk.len() as u64;
            progress(done);
        }
        file.flush()?;
        return Ok(());
    };

    file.set_len(size)?;
    let file = Mutex::new(file);
    let parts = size.div_ceil(CHUNK) as i32;
    let next = AtomicI32::new(0);
    let done = AtomicU64::new(0);

    // Each worker takes the next chunk index and fetches just that chunk.
    // A fresh iterator per chunk lets grammers handle data-centre moves and
    // authorization there, as it does for whole files.
    let worker = || async {
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            if index >= parts {
                return Ok::<(), UiError>(());
            }
            let chunk = client
                .iter_download(media)
                .skip_chunks(index)
                .next()
                .await?
                // An early end is an error, not a zero-filled hole: a silent
                // short write would corrupt the cached (or preserved) file.
                .ok_or_else(|| UiError::new("MEDIA_EMPTY", "the download ended early"))?;
            {
                let mut file = file.lock().map_err(|_| UiError::new("STORAGE", "file lock"))?;
                file.seek(SeekFrom::Start(u64::from(index as u32) * CHUNK))?;
                file.write_all(&chunk)?;
            }
            let total = done.fetch_add(chunk.len() as u64, Ordering::Relaxed) + chunk.len() as u64;
            progress(total);
        }
    };
    tokio::try_join!(worker(), worker(), worker(), worker())?;
    Ok(())
}

/// Finds a locally available attachment and its TTL flag, without asking
/// Telegram. Preserved rows win; the ordinary full-file cache is next.
fn local_attachment(db: &Db, cache_dir: &Path, peer_id: i64, message_id: i32) -> Option<(PathBuf, bool)> {
    let cached = db.lock().ok()?.query_row(
        "SELECT media_path, ephemeral FROM messages WHERE peer_id = ?1 AND id = ?2",
        rusqlite::params![peer_id, message_id],
        |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, bool>(1)?)),
    ).optional().ok()?;
    if let Some((media_path, ephemeral)) = cached {
        if let Some(path) = media_path {
            let path = PathBuf::from(path);
            if path.is_file() {
                return Some((path, ephemeral));
            }
        }
        let files = cache_dir.join("files");
        for ext in ["mp4", "webm", "ogg", "mp3", "m4a", "jpg"] {
            let path = files.join(format!("{peer_id}_{message_id}.{ext}"));
            if path.is_file() {
                return Some((path, ephemeral));
            }
        }
    }
    None
}

/// Copies the attachment of a message into `dir` under its own name (made
/// unique) and returns the full path. Self-destructing media is refused, as
/// official clients do.
pub async fn save_file(
    tg: &Telegram,
    peer_id: i64,
    message_id: i32,
    dir: PathBuf,
) -> Result<String, UiError> {
    let handles = tg.handles().await?;
    // Local-first: preserved/deleted media and already played files can be
    // exported offline. Only a miss is worth a Telegram fetch.
    if let Some((source, ephemeral)) = local_attachment(&handles.db, &tg.cache_dir_for(&handles.slot), peer_id, message_id) {
        if ephemeral && !allow_ephemeral_download(&tg.settings.get()) {
            return Err(UiError::new(
                "MEDIA_EPHEMERAL",
                "self-destructing media cannot be saved",
            ));
        }
        std::fs::create_dir_all(&dir)?;
        let name = source
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let path = unique_path(&dir, &name);
        let partial = path.with_extension(format!(
            "{}oxipart",
            path.extension()
                .map(|ext| format!("{}.", ext.to_string_lossy()))
                .unwrap_or_default()
        ));
        let copied = (|| {
            std::fs::copy(&source, &partial)?;
            std::fs::rename(&partial, &path)
        })();
        if copied.is_err() {
            let _ = std::fs::remove_file(&partial);
        }
        copied?;
        return Ok(path_string(path));
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let message = handles
        .client
        .get_messages_by_id(peer, &[message_id])
        .await?
        .into_iter()
        .next()
        .flatten()
        .ok_or_else(no_file)?;
    let media = message.media().ok_or_else(no_file)?;
    // TTL media is only blocked when the user has NOT opted into keeping it.
    if media::is_ephemeral(&media) && !allow_ephemeral_download(&tg.settings.get()) {
        return Err(UiError::new(
            "MEDIA_EPHEMERAL",
            "self-destructing media cannot be saved",
        ));
    }
    let info = media::describe_with(&message, allow_ephemeral_download(&tg.settings.get()));
    let name = file_name(&info.file_name, info.kind, info.file_ext, message_id);

    let _permit = tg.downloads.acquire().await.map_err(UiError::internal)?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    std::fs::create_dir_all(&dir)?;
    let path = unique_path(&dir, &name);
    let partial = path.with_extension(format!(
        "{}oxipart",
        path.extension()
            .map(|ext| format!("{}.", ext.to_string_lossy()))
            .unwrap_or_default()
    ));
    if let Err(err) = download_to(&handles.client, &media, &partial, |_| {}).await {
        let _ = std::fs::remove_file(&partial);
        return Err(err);
    }
    std::fs::rename(&partial, &path)?;
    Ok(path_string(path))
}

/// A safe file name: the sender's name with characters Windows refuses
/// replaced, or a made-up one from the message ID.
fn file_name(original: &str, kind: &str, ext: Option<&str>, message_id: i32) -> String {
    let cleaned: String = original
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_owned();
    if !cleaned.is_empty() {
        return cleaned;
    }
    let base = match kind {
        "photo" => "photo",
        "video" | "gif" | "round" => "video",
        "voice" => "voice",
        "audio" => "audio",
        _ => "file",
    };
    format!("{base}_{message_id}.{}", ext.unwrap_or("bin"))
}

/// `name`, or `name (1)`, `name (2)`… if a file of that name already exists.
fn unique_path(dir: &std::path::Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, format!(".{ext}")),
        _ => (name, String::new()),
    };
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|path| !path.exists())
        .expect("some name is free")
}

fn no_file() -> UiError {
    UiError::new("MEDIA_EMPTY", "the file is not available")
}

/// What the profile panel shows about a chat.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerInfo {
    pub id: i64,
    // Same closed value set as DialogRow.kind.
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub photo_id: Option<String>,
    pub username: Option<String>,
    pub phone: Option<String>,
    pub about: String,
    pub members: Option<i32>,
    /// Members online now (supergroups and channels).
    pub online: Option<i32>,
    /// "13.11" or "13.11.1990".
    pub birthday: Option<String>,
    /// Groups shared with this user.
    pub common_chats: Option<i32>,
    /// The chat's invite link, when the user may see it.
    pub invite_link: Option<String>,
    pub muted: bool,
    /// Shared media, files and links in the chat, non-zero counts only.
    pub media: Vec<MediaCount>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct MediaCount {
    // Closed value set: the MEDIA_FILTERS keys below.
    #[ts(type = "\"photo\" | \"video\" | \"file\" | \"audio\" | \"link\" | \"voice\" | \"gif\"")]
    pub kind: &'static str,
    pub count: i32,
}

/// The shared-media sections of a profile, in Telegram's order.
const MEDIA_FILTERS: [(&str, tl::enums::MessagesFilter); 7] = [
    ("photo", tl::enums::MessagesFilter::InputMessagesFilterPhotos),
    ("video", tl::enums::MessagesFilter::InputMessagesFilterVideo),
    ("file", tl::enums::MessagesFilter::InputMessagesFilterDocument),
    ("audio", tl::enums::MessagesFilter::InputMessagesFilterMusic),
    ("link", tl::enums::MessagesFilter::InputMessagesFilterUrl),
    ("voice", tl::enums::MessagesFilter::InputMessagesFilterVoice),
    ("gif", tl::enums::MessagesFilter::InputMessagesFilterGif),
];

fn is_muted(settings: &tl::enums::PeerNotifySettings) -> bool {
    let tl::enums::PeerNotifySettings::Settings(settings) = settings;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    settings.mute_until.is_some_and(|until| i64::from(until) > now)
}

fn invite_link(invite: Option<tl::enums::ExportedChatInvite>) -> Option<String> {
    match invite? {
        tl::enums::ExportedChatInvite::ChatInviteExported(invite) => Some(invite.link),
        _ => None,
    }
}

pub async fn peer_info(tg: &Telegram, peer_id: i64) -> Result<PeerInfo, UiError> {
    let handles = tg.handles().await?;
    let peer_ref = resolve_peer(&handles, peer_id).await?;
    let peer = handles.client.resolve_peer(peer_ref).await?;
    let mut summary = peer_summary(Some(&peer));
    let phone = match &peer {
        Peer::User(user) => user.phone().map(str::to_owned),
        _ => None,
    };
    // As "Saved Messages" the own account has no name or photo; the profile
    // view needs both.
    if let Peer::User(user) = &peer {
        if user.is_self() {
            summary.title = display_name(&peer);
            summary.photo_id = user.photo().map(|photo| photo.photo_id.to_string());
        }
    }

    use tl::enums::ChatFull;
    let mut extra = Extra::default();
    // Counters are a nicety: a failure leaves the sections out. The request
    // is issued before the match so it flies out in parallel with the
    // full-info fetch below — one round trip saved on every profile open.
    let counters = tl::functions::messages::GetSearchCounters {
        peer: (&peer_ref).into(),
        saved_peer_id: None,
        top_msg_id: None,
        filters: MEDIA_FILTERS.iter().map(|(_, filter)| filter.clone()).collect(),
    };
    let counters_fut = handles.client.invoke(&counters);
    let (about, members, counters) = match peer_ref.id.kind() {
        PeerKind::User => {
            let request = tl::functions::users::GetFullUser {
                id: (&peer_ref).into(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::users::UserFull::Full(full) = full?;
            let tl::enums::UserFull::Full(user) = full.full_user;
            extra.muted = is_muted(&user.notify_settings);
            extra.common_chats = (user.common_chats_count > 0).then_some(user.common_chats_count);
            extra.birthday = user.birthday.map(|tl::enums::Birthday::Birthday(day)| match day.year {
                Some(year) => format!("{:02}.{:02}.{year}", day.day, day.month),
                None => format!("{:02}.{:02}", day.day, day.month),
            });
            (user.about.unwrap_or_default(), None, counters)
        }
        PeerKind::Chat => {
            let request = tl::functions::messages::GetFullChat {
                chat_id: peer_ref.id.bare_id().unwrap_or_default(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::messages::ChatFull::Full(full) = full?;
            match full.full_chat {
                ChatFull::Full(chat) => {
                    extra.muted = is_muted(&chat.notify_settings);
                    extra.invite_link = invite_link(chat.exported_invite);
                    let members = match chat.participants {
                        tl::enums::ChatParticipants::Participants(list) => {
                            Some(list.participants.len() as i32)
                        }
                        _ => None,
                    };
                    (chat.about, members, counters)
                }
                ChatFull::ChannelFull(channel) => {
                    (channel.about, channel.participants_count, counters)
                }
                _ => (String::new(), None, counters),
            }
        }
        PeerKind::Channel => {
            let request = tl::functions::channels::GetFullChannel {
                channel: (&peer_ref).into(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::messages::ChatFull::Full(full) = full?;
            match full.full_chat {
                ChatFull::ChannelFull(channel) => {
                    extra.muted = is_muted(&channel.notify_settings);
                    extra.online = channel.online_count.filter(|count| *count > 0);
                    extra.invite_link = invite_link(channel.exported_invite);
                    (channel.about, channel.participants_count, counters)
                }
                ChatFull::Full(chat) => (chat.about, None, counters),
                _ => (String::new(), None, counters),
            }
        }
    };

    let media = match counters {
        Ok(found) => MEDIA_FILTERS
            .iter()
            .zip(found)
            .filter_map(|((kind, _), tl::enums::messages::SearchCounter::Counter(counter))| {
                (counter.count > 0).then_some(MediaCount {
                    kind,
                    count: counter.count,
                })
            })
            .collect(),
        Err(_) => Vec::new(),
    };

    Ok(PeerInfo {
        id: peer_id,
        kind: summary.kind,
        title: summary.title,
        photo_id: summary.photo_id,
        username: peer.username().map(str::to_owned),
        phone,
        about,
        members,
        online: extra.online,
        birthday: extra.birthday,
        common_chats: extra.common_chats,
        invite_link: extra.invite_link,
        muted: extra.muted,
        media,
    })
}

/// Profile details that only some kinds of chat have.
#[derive(Default)]
struct Extra {
    online: Option<i32>,
    birthday: Option<String>,
    common_chats: Option<i32>,
    invite_link: Option<String>,
    muted: bool,
}

/// Basic groups that were upgraded to a supergroup, deleted, or left stay in
/// the dialog list forever with only a service message in them. With chat
/// caching on they are kept in the list (archived), so `dialog_row` marks
/// them instead of the caller dropping them.
fn is_defunct(dialog: &Dialog) -> bool {
    match dialog.peer() {
        Peer::Group(group) => match &group.raw {
            tl::enums::Chat::Chat(chat) => {
                chat.deactivated || chat.left || chat.migrated_to.is_some()
            }
            tl::enums::Chat::Forbidden(_) | tl::enums::Chat::ChannelForbidden(_) => true,
            _ => false,
        },
        _ => false,
    }
}

fn no_picture() -> UiError {
    UiError::new("MEDIA_EMPTY", "the picture is not available")
}

fn path_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

/// Turns a dialog ID from the frontend back into something requests can
/// address. Works for every peer the session has seen, i.e. every dialog
/// that was listed.
pub(crate) async fn resolve_peer(handles: &Handles, peer_id: i64) -> Result<PeerRef, UiError> {
    let unknown = || UiError::new("PEER_UNKNOWN", "unknown chat");
    let id = PeerId::from_bot_api_dialog_id(peer_id).ok_or_else(unknown)?;
    handles
        .session
        .peer_ref(id)
        .await
        .map_err(UiError::internal)?
        .ok_or_else(unknown)
}

pub(crate) fn with_db<T>(
    db: &Db,
    run: impl FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T>,
) -> Result<T, UiError> {
    let mut conn = db
        .lock()
        .map_err(|_| UiError::internal("database lock is poisoned"))?;
    Ok(run(&mut conn)?)
}

/// A user's first and last name (as saved in contacts, when they are one),
/// or a group's or channel's title.
pub fn display_name(peer: &Peer) -> String {
    match peer {
        Peer::User(user) => user.full_name(),
        other => other.name().unwrap_or_default().to_owned(),
    }
}

pub fn peer_summary(peer: Option<&Peer>) -> PeerSummary {
    let (kind, photo_id) = match peer {
        // The chat with oneself is "Saved Messages"; the frontend names it.
        Some(Peer::User(user)) if user.is_self() => ("saved", None),
        Some(Peer::User(user)) => ("user", user.photo().map(|photo| photo.photo_id)),
        Some(Peer::Group(group)) => ("group", group.photo().map(|photo| photo.photo_id)),
        Some(Peer::Channel(channel)) => ("channel", channel.photo().map(|photo| photo.photo_id)),
        _ => ("group", None),
    };
    PeerSummary {
        kind: kind.to_owned(),
        title: match (kind, peer) {
            ("saved", _) | (_, None) => String::new(),
            (_, Some(peer)) => display_name(peer),
        },
        photo_id: photo_id.map(|id| id.to_string()),
    }
}

fn dialog_row(dialog: &Dialog) -> DialogRow {
    let (unread, pinned, mut archived, read_outbox, unread_reactions, muted) = match &dialog.raw {
        tl::enums::Dialog::Dialog(raw) => (
            raw.unread_count,
            raw.pinned,
            raw.folder_id == Some(ARCHIVE_FOLDER),
            raw.read_outbox_max_id,
            raw.unread_reactions_count,
            is_muted(&raw.notify_settings),
        ),
        _ => (0, false, false, 0, 0, false),
    };
    // Chat caching keeps a defunct group in the list, but out of the way:
    // it lands in the archive folder until the user opens it again.
    if !archived && is_defunct(dialog) {
        archived = true;
    }
    let (contact, bot) = match dialog.peer() {
        Peer::User(user) => match &user.raw {
            tl::enums::User::User(raw) => (raw.contact, raw.bot),
            _ => (false, false),
        },
        _ => (false, false),
    };
    let presence = match dialog.peer() {
        Peer::User(user) if !user.is_self() && !user.is_bot() => Some(presence(user.status())),
        _ => None,
    };
    let summary = peer_summary(Some(dialog.peer()));
    let last = dialog.last_message.as_ref();
    DialogRow {
        id: dialog_id(dialog.peer_id()),
        kind: summary.kind,
        title: summary.title,
        last_text: last.map(preview).unwrap_or_default(),
        last_date: last.map(|m| m.date().as_second()).unwrap_or_default(),
        last_outgoing: last.is_some_and(Message::outgoing),
        last_id: last.map(Message::id).unwrap_or_default(),
        unread,
        pinned,
        archived,
        photo_id: summary.photo_id,
        read_outbox,
        unread_reactions,
        muted,
        contact,
        bot,
        presence,
        // Server rows never carry a local pin order; the store preserves
        // the device-only orders across resyncs itself.
        local_pin_order: 0,
    }
}

/// A chat folder, with the rules official clients use to fill it.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Folder {
    pub id: i32,
    pub title: String,
    pub emoticon: Option<String>,
    pub contacts: bool,
    pub non_contacts: bool,
    pub groups: bool,
    pub channels: bool,
    pub bots: bool,
    pub exclude_muted: bool,
    pub exclude_read: bool,
    pub exclude_archived: bool,
    /// Chats always in the folder, pinned ones first.
    pub include: Vec<i64>,
    pub exclude: Vec<i64>,
}

/// The dialog ID of a peer as a folder names it.
fn input_peer_id(peer: &tl::enums::InputPeer, self_id: i64) -> Option<i64> {
    use tl::enums::InputPeer as I;
    let id = match peer {
        I::PeerSelf => return Some(self_id),
        I::User(user) => PeerId::user(user.user_id)?,
        I::UserFromMessage(user) => PeerId::user(user.user_id)?,
        I::Chat(chat) => PeerId::chat(chat.chat_id)?,
        I::Channel(channel) => PeerId::channel(channel.channel_id)?,
        I::ChannelFromMessage(channel) => PeerId::channel(channel.channel_id)?,
        I::Empty => return None,
    };
    Some(dialog_id(id))
}

/// The user's chat folders, in their order.
pub async fn folders(tg: &Telegram, self_id: i64) -> Result<Vec<Folder>, UiError> {
    let handles = tg.handles().await?;
    let tl::enums::messages::DialogFilters::Filters(found) = handles
        .client
        .invoke(&tl::functions::messages::GetDialogFilters {})
        .await?;
    let ids = |peers: &[tl::enums::InputPeer]| -> Vec<i64> {
        peers.iter().filter_map(|peer| input_peer_id(peer, self_id)).collect()
    };
    Ok(found
        .filters
        .into_iter()
        .filter_map(|filter| match filter {
            tl::enums::DialogFilter::Filter(f) => {
                let tl::enums::TextWithEntities::Entities(title) = f.title;
                let mut include = ids(&f.pinned_peers);
                include.extend(ids(&f.include_peers));
                Some(Folder {
                    id: f.id,
                    title: title.text,
                    emoticon: f.emoticon,
                    contacts: f.contacts,
                    non_contacts: f.non_contacts,
                    groups: f.groups,
                    channels: f.broadcasts,
                    bots: f.bots,
                    exclude_muted: f.exclude_muted,
                    exclude_read: f.exclude_read,
                    exclude_archived: f.exclude_archived,
                    include,
                    exclude: ids(&f.exclude_peers),
                })
            }
            tl::enums::DialogFilter::Chatlist(f) => {
                let tl::enums::TextWithEntities::Entities(title) = f.title;
                let mut include = ids(&f.pinned_peers);
                include.extend(ids(&f.include_peers));
                Some(Folder {
                    id: f.id,
                    title: title.text,
                    emoticon: f.emoticon,
                    contacts: false,
                    non_contacts: false,
                    groups: false,
                    channels: false,
                    bots: false,
                    exclude_muted: false,
                    exclude_read: false,
                    exclude_archived: false,
                    include,
                    exclude: Vec::new(),
                })
            }
            tl::enums::DialogFilter::Default => None,
        })
        .collect())
}

/// Formatting spans the window knows how to draw; the rest are dropped.
fn entities(list: &[tl::enums::MessageEntity]) -> Vec<cache::Entity> {
    use tl::enums::MessageEntity as E;
    let span = |kind: &str, offset: i32, length: i32, target: Option<String>| cache::Entity {
        kind: kind.to_owned(),
        offset,
        length,
        target,
    };
    list.iter()
        .filter_map(|entity| {
            Some(match entity {
                E::Bold(e) => span("bold", e.offset, e.length, None),
                E::Italic(e) => span("italic", e.offset, e.length, None),
                E::Underline(e) => span("underline", e.offset, e.length, None),
                E::Strike(e) => span("strike", e.offset, e.length, None),
                E::Code(e) => span("code", e.offset, e.length, None),
                E::Pre(e) => span("pre", e.offset, e.length, None),
                E::Spoiler(e) => span("spoiler", e.offset, e.length, None),
                E::Blockquote(e) => span("quote", e.offset, e.length, None),
                E::Url(e) => span("url", e.offset, e.length, None),
                E::TextUrl(e) => span("textUrl", e.offset, e.length, Some(e.url.clone())),
                E::Mention(e) => span("mention", e.offset, e.length, None),
                E::MentionName(e) => {
                    let id = PeerId::user(e.user_id).map(dialog_id)?;
                    span("mentionName", e.offset, e.length, Some(id.to_string()))
                }
                E::Hashtag(e) => span("hashtag", e.offset, e.length, None),
                E::Email(e) => span("email", e.offset, e.length, None),
                E::Phone(e) => span("phone", e.offset, e.length, None),
                E::BotCommand(e) => span("command", e.offset, e.length, None),
                _ => return None,
            })
        })
        .collect()
}

fn web_preview(page: &tl::enums::WebPage) -> Option<cache::WebPreview> {
    let tl::enums::WebPage::Page(page) = page else {
        return None;
    };
    let preview = cache::WebPreview {
        url: page.url.clone(),
        site: page.site_name.clone().unwrap_or_default(),
        title: page.title.clone().unwrap_or_default(),
        description: page
            .description
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(300)
            .collect(),
    };
    // A preview with nothing to say is not worth a box.
    (!preview.site.is_empty() || !preview.title.is_empty() || !preview.description.is_empty())
        .then_some(preview)
}

/// The reactions under a message, most popular first (Telegram's order).
pub fn reactions(raw: Option<&tl::enums::MessageReactions>) -> Vec<cache::Reaction> {
    let Some(tl::enums::MessageReactions::Reactions(raw)) = raw else {
        return Vec::new();
    };
    let mut list: Vec<cache::Reaction> = Vec::new();
    for tl::enums::ReactionCount::Count(count) in &raw.results {
        let emoji = match &count.reaction {
            tl::enums::Reaction::Emoji(emoji) => emoji.emoticon.clone(),
            // A custom emoji is named by its document; the window draws its
            // picture when that is switched on, a sparkle otherwise.
            tl::enums::Reaction::CustomEmoji(custom) => format!("custom:{}", custom.document_id),
            // Telegram Stars: shown, never sent from here (they cost money).
            tl::enums::Reaction::Paid => "paid".to_owned(),
            tl::enums::Reaction::Empty => continue,
        };
        let mine = count.chosen_order.is_some();
        // One entry per emoji: the window keys the list by it.
        match list.iter_mut().find(|reaction| reaction.emoji == emoji) {
            Some(same) => {
                same.count += count.count;
                same.mine |= mine;
            }
            None => list.push(cache::Reaction { emoji, count: count.count, mine }),
        }
    }
    list
}

/// Turns Telegram's user status into what the window shows.
pub fn presence(status: &tl::enums::UserStatus) -> Presence {
    use tl::enums::UserStatus;
    let (kind, at) = match status {
        UserStatus::Online(online) => ("online", online.expires),
        UserStatus::Offline(offline) => ("offline", offline.was_online),
        UserStatus::Recently(_) => ("recently", 0),
        UserStatus::LastWeek(_) => ("week", 0),
        UserStatus::LastMonth(_) => ("month", 0),
        UserStatus::Empty => ("hidden", 0),
    };
    Presence {
        kind,
        at: at.into(),
    }
}

/// The current status of a private chat's user, fetched fresh when the chat
/// is opened (the list's copy may be minutes old).
pub async fn peer_presence(tg: &Telegram, peer_id: i64) -> Result<Option<Presence>, UiError> {
    let handles = tg.handles().await?;
    let peer_ref = resolve_peer(&handles, peer_id).await?;
    if peer_ref.id.kind() != PeerKind::User {
        return Ok(None);
    }
    let request = tl::functions::users::GetUsers {
        id: vec![(&peer_ref).into()],
    };
    let users = handles.client.invoke(&request).await?;
    Ok(users.into_iter().find_map(|user| match user {
        tl::enums::User::User(user) if !user.is_self && !user.bot => {
            Some(presence(user.status.as_ref().unwrap_or(&tl::enums::UserStatus::Empty)))
        }
        _ => None,
    }))
}

pub fn message_row(message: &Message, peer_id: i64) -> MessageRow {
    let info = media::describe(message);
    let (image_w, image_h) = info
        .image
        .as_ref()
        .map_or((0, 0), |image| (image.width, image.height));
    // Forward header: the display name folds from_name / post_author /
    // saved_from_name (whichever the server sent). Only from_id present →
    // "" stays: the UI shows the generic header; resolving the peer would
    // need a session lookup this pure mapping must not do.
    let (fwd_name, fwd_date) = match message.forward_header() {
        Some(tl::enums::MessageFwdHeader::Header(header)) => (
            header
                .from_name
                .or(header.post_author)
                .or(header.saved_from_name)
                .unwrap_or_default(),
            i64::from(header.date),
        ),
        None => (String::new(), 0),
    };
    MessageRow {
        id: message.id(),
        peer_id,
        // Short updates carry no sender; an ID of 0 means "unknown".
        sender_id: message.sender_id().map(dialog_id).filter(|id| *id != 0),
        sender_name: message.sender().map(display_name).unwrap_or_default(),
        date: message.date().as_second(),
        text: service::text(message).unwrap_or_else(|| message.text().to_owned()),
        kind: info.kind.to_owned(),
        outgoing: message.outgoing(),
        // Telegram also stamps an edit date for changes it marks hidden
        // (reactions, for one); official clients do not say "edited" then.
        edited: message.edit_date().is_some() && !message.edit_hide(),
        image_w,
        image_h,
        file_name: info.file_name,
        file_size: info.file_size,
        playable: info.file_ext.is_some(),
        duration: info.duration,
        grouped_id: message.grouped_id().map(|id| id.to_string()),
        reply_to_id: message.reply_to_message_id(),
        entities: if message.action().is_some() {
            Vec::new()
        } else {
            message.fmt_entities().map(|list| entities(list)).unwrap_or_default()
        },
        web: match message.media() {
            Some(grammers_client::media::Media::WebPage(page)) => web_preview(&page.raw.webpage),
            _ => None,
        },
        reactions: match &message.raw {
            tl::enums::Message::Message(raw) => reactions(raw.reactions.as_ref()),
            _ => Vec::new(),
        },
        // Fresh rows from the network are never pre-flagged; the local
        // anti-delete bookkeeping is owned by the cache layer.
        deleted: false,
        deleted_at: None,
        media_path: None,
        // Self-destructing (TTL / view-once) media: the chip in the UI tells
        // the user why the picture behaves differently.
        ephemeral: message.media().map(|m| media::is_ephemeral(&m)).unwrap_or(false),
        // The stripped thumbnail rides along so the window can draw an
        // instant placeholder before the real picture downloads.
        stripped: match &message.raw {
            tl::enums::Message::Message(raw) => raw.media.as_ref().and_then(|media| match media {
                tl::enums::MessageMedia::Photo(photo) => photo.photo.as_ref().and_then(|photo| match photo {
                    tl::enums::Photo::Photo(photo) => photo.sizes.iter().find_map(|size| match size {
                        tl::enums::PhotoSize::PhotoStrippedSize(stripped) => {
                            use base64::Engine as _;
                            Some(base64::engine::general_purpose::STANDARD.encode(&stripped.bytes))
                        }
                        _ => None,
                    }),
                    _ => None,
                }),
                _ => None,
            }),
            _ => None,
        },
        fwd_name,
        fwd_date,
        poll: match message.media() {
            Some(grammers_client::media::Media::Poll(poll)) => Some(poll_data(&poll.raw, &poll.raw_results)),
            _ => None,
        },
    }
}

/// Plain text of a TextWithEntities (question, answer, solution).
fn plain_text(text: &tl::enums::TextWithEntities) -> String {
    let tl::enums::TextWithEntities::Entities(text) = text;
    text.text.clone()
}

/// The poll payload for the window: question and answers as plain text,
/// per-answer counters matched by option bytes, options base64-encoded for
/// the TS boundary (a vote sends them back verbatim). Shared by the row
/// extraction and the live updateMessagePoll arm.
pub fn poll_data(poll: &tl::types::Poll, results: &tl::types::PollResults) -> PollData {
    use base64::Engine as _;
    let answers = poll
        .answers
        .iter()
        .filter_map(|answer| match answer {
            tl::enums::PollAnswer::Answer(answer) => Some(answer),
            // InputPollAnswer is an open-answer draft, not a voted option.
            tl::enums::PollAnswer::InputPollAnswer(_) => None,
        })
        .map(|answer| {
            let voters = results.results.as_ref().and_then(|list| {
                list.iter().find_map(|entry| match entry {
                    tl::enums::PollAnswerVoters::Voters(entry) if entry.option == answer.option => Some(entry),
                    _ => None,
                })
            });
            PollAnswer {
                text: plain_text(&answer.text),
                option: base64::engine::general_purpose::STANDARD.encode(&answer.option),
                voters: voters.and_then(|entry| entry.voters).unwrap_or(0),
                chosen: voters.is_some_and(|entry| entry.chosen),
                correct: voters.is_some_and(|entry| entry.correct),
            }
        })
        .collect();
    PollData {
        poll_id: poll.id,
        question: plain_text(&poll.question),
        answers,
        total_voters: results.total_voters.unwrap_or(0),
        closed: poll.closed,
        public_voters: poll.public_voters,
        multiple_choice: poll.multiple_choice,
        quiz: poll.quiz,
        hide_results_until_close: poll.hide_results_until_close,
        creator: poll.creator,
        has_results: results.results.as_ref().is_some_and(|list| !list.is_empty()),
        solution: results.solution.clone().unwrap_or_default(),
    }
}

/// Whether downloading self-destructing media is permitted: only when the
/// user opted into keeping TTL media (`save_ttl`). Plain Telegram behaviour
/// is to refuse, so the default (off) keeps the gate closed.
pub fn allow_ephemeral_download(settings: &crate::settings::AppSettings) -> bool {
    settings.save_ttl
}

pub fn dialog_id(id: PeerId) -> i64 {
    id.bot_api_dialog_id().unwrap_or_default()
}

/// One-line text for the dialog list; "[kind]" when only the kind describes it.
pub fn preview(message: &Message) -> String {
    const MAX_CHARS: usize = 120;
    let text = service::text(message).unwrap_or_else(|| message.text().to_owned());
    let mut line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(MAX_CHARS)
        .collect();
    if line.trim().is_empty() {
        line = format!("[{}]", media::describe(message).kind);
    }
    line
}

/// Whether a read receipt may be sent for `peer_id`: ghost mode keeps the
/// chat marked read locally while the server never learns about it. The
/// exception is the per-chat override the user set in the chat's menu.
pub fn send_read(settings: &crate::settings::AppSettings, peer_id: i64, exception: bool) -> bool {
    let _ = peer_id;
    !settings.ghost_read || exception
}

#[cfg(test)]
mod save_tests {
    use super::{file_name, unique_path};

    #[test]
    fn names_are_cleaned_or_made_up() {
        assert_eq!(file_name("a/b:c?.zip", "document", None, 7), "a_b_c_.zip");
        assert_eq!(file_name("  ", "photo", Some("jpg"), 7), "photo_7.jpg");
        assert_eq!(file_name("", "document", None, 9), "file_9.bin");
    }

    #[test]
    fn existing_files_are_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("oxigram-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("x.txt"), b"1").unwrap();
        std::fs::write(dir.join("x (1).txt"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "x.txt"), dir.join("x (2).txt"));
        assert_eq!(unique_path(&dir, "y"), dir.join("y"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod cache_tests {
    use super::trim_cache;

    #[test]
    fn oldest_files_go_first_and_the_new_one_stays() {
        let dir = std::env::temp_dir().join(format!("oxigram-trim-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(dir.join(name), [0u8; 10]).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        trim_cache(&dir, 15, &dir.join("c"));
        assert!(!dir.join("a").exists());
        assert!(!dir.join("b").exists());
        assert!(dir.join("c").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn touch_refreshes_mtime_so_hits_stay_in_the_lru() {
        let dir = std::env::temp_dir().join(format!("oxigram-touch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("hit");
        std::fs::write(&path, [0u8; 10]).unwrap();
        // Age the file far into the past: by mtime the LRU would evict it
        // first, so a hit must visibly bump the timestamp.
        let ancient =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(ancient)
            .unwrap();
        assert!(
            path.metadata().unwrap().modified().unwrap() < ancient + std::time::Duration::from_secs(2),
            "setup: the mtime must sit in the past"
        );
        let before_touch = std::time::SystemTime::now();
        super::touch(&path);
        let refreshed = path.metadata().unwrap().modified().unwrap();
        assert!(refreshed > ancient, "the hit must refresh the mtime");
        assert!(refreshed >= before_touch, "the refreshed mtime is fresh");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_spares_an_active_partial_download() {
        let dir = std::env::temp_dir().join(format!("oxigram-trim-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a"), [0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join("b"), [0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        // A fresh .part is an in-flight download: eviction must never touch it.
        std::fs::write(dir.join("active.part"), [0u8; 10]).unwrap();
        trim_cache(&dir, 5, &dir.join("b"));
        assert!(!dir.join("a").exists(), "the oldest final file is evicted");
        assert!(dir.join("b").exists(), "the kept file stays");
        assert!(dir.join("active.part").exists(), "an active download must survive eviction");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_reclaims_a_stale_partial_download() {
        let dir = std::env::temp_dir().join(format!("oxigram-trim-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let abandoned = dir.join("abandoned.part");
        std::fs::write(&abandoned, [0u8; 10]).unwrap();
        let ancient =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(&abandoned)
            .unwrap()
            .set_modified(ancient)
            .unwrap();
        // A high limit means no LRU eviction; the stale .part is reclaimed by age.
        trim_cache(&dir, 1000, &dir.join("none"));
        assert!(!abandoned.exists(), "an abandoned .part is reclaimed by age");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod ghost_tests {
    use super::send_read;
    use crate::settings::AppSettings;

    fn settings(ghost_read: bool) -> AppSettings {
        AppSettings { ghost_read, ..Default::default() }
    }

    #[test]
    fn ghost_read_blocks_the_read_request() {
        // Off: receipts flow as in plain Telegram.
        assert!(send_read(&settings(false), 1, false));
        // On with no exception: the server must not learn about the read.
        assert!(!send_read(&settings(true), 1, false));
        // On, but the chat is excepted by hand: the receipt goes out again.
        assert!(send_read(&settings(true), 1, true));
    }
}

#[cfg(test)]
mod ttl_tests {
    use super::{allow_ephemeral_download, local_attachment, record_preserved_download};
    use crate::settings::AppSettings;

    #[test]
    fn ephemeral_download_is_gated_by_save_ttl() {
        // Off: behave like plain Telegram — self-destructing media is refused.
        assert!(!allow_ephemeral_download(&AppSettings { save_ttl: false, ..Default::default() }));
        // On: the user opted into keeping TTL media, so the download proceeds.
        assert!(allow_ephemeral_download(&AppSettings { save_ttl: true, ..Default::default() }));
    }

    #[test]
    fn local_attachment_preserves_path_and_ephemeral_flag() {
        let dir = std::env::temp_dir().join(format!("oxigram-local-export-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("oxigram.db")).unwrap();
        let preserved = dir.join("preserved.jpg");
        std::fs::write(&preserved, b"jpeg").unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path) VALUES(1,2,'',0,'','photo',0,0,0,0,'x.jpg',1,1,'[]','[]',0,1,?1)",
            [preserved.to_string_lossy().as_ref()],
        ).unwrap();

        let (path, ephemeral) = local_attachment(&db, &dir, 1, 2).expect("preserved file is local");
        assert_eq!(path, preserved);
        assert!(ephemeral, "the TTL gate comes from the cached row, not a network fetch");
        assert!(local_attachment(&db, &dir, 99, 99).is_none());
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn downloaded_ttl_requires_a_durable_message_row() {
        let dir = std::env::temp_dir().join(format!("oxigram-burn-row-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("oxigram.db")).unwrap();
        // The file may have downloaded successfully, but its DB row was
        // evicted in the meantime. Preservation must fail rather than let the
        // burn continue with an unreachable orphan file.
        let err = record_preserved_download(&db, std::path::Path::new("preserved.jpg"), 1, 2)
            .expect_err("a missing message row cannot count as preserved");
        assert_eq!(err.code, "MEDIA_ROW_MISSING");
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
