//! What the context menus do to chats and messages: pin, archive, mute,
//! mark unread, clear, delete; react, reply, edit, forward, pin, delete.

use grammers_client::message::{InputReactions, Message};
use grammers_client::tl;
use grammers_session::types::{PeerKind, PeerRef};
use std::sync::{Mutex as StdMutex, OnceLock};

use crate::chats::{self, resolve_peer, with_db_async};
use rustc_hash::{FxHashMap, FxHashSet};
use crate::error::UiError;
use crate::store::chats::{self as cache, MessageRow};
use crate::search_pagination::{
    fill_page, CursorRegistry, PageBuffer, SearchOwner, SearchScan, SearchSource,
    CURSOR_CAPACITY, CURSOR_TTL, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET,
};
use crate::tg::{ReactionStateCache, Telegram};

/// Telegram's fixed ID of the Archive folder.
const ARCHIVE_FOLDER: i32 = 1;

/// The dialog-addressed form of a peer. `pub(crate)`: `chats::server_read_outbox`
/// asks for one dialog's read watermark with the same construction.
pub(crate) fn dialog_peer(peer: &PeerRef) -> tl::enums::InputDialogPeer {
    tl::types::InputDialogPeer { peer: peer.into() }.into()
}

/// Marks a send as accepted immediately after its RPC succeeds, before echo
/// repair or any database work. Transport errors do not fire the hook: their
/// ambiguity belongs to the follow-up persistent outbox design.
pub(crate) async fn invoke_accepted<F, Fut, E>(invoke: F, on_accepted: impl FnOnce()) -> Result<tl::enums::Updates, E>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<tl::enums::Updates, E>>,
{
    let response = invoke().await?;
    on_accepted();
    Ok(response)
}

/// SendVote is accepted for every Updates variant, not just the full echo.
/// Only variants that actually carry Update values can repair the poll cache;
/// the others leave that to the update stream without becoming send errors.
fn vote_response_updates(response: tl::enums::Updates) -> Vec<tl::enums::Update> {
    match response {
        tl::enums::Updates::Updates(updates) => updates.updates,
        tl::enums::Updates::Combined(combined) => combined.updates,
        tl::enums::Updates::UpdateShort(short) => vec![short.update],
        tl::enums::Updates::TooLong => {
            tracing::warn!("vote response too long; results arrive via the update stream");
            Vec::new()
        }
        tl::enums::Updates::UpdateShortSentMessage(_)
        | tl::enums::Updates::UpdateShortMessage(_)
        | tl::enums::Updates::UpdateShortChatMessage(_) => Vec::new(),
    }
}

/// The acceptance hook runs before even response classification, so a TooLong
/// or short response cannot bypass ghost-online's offline packet. The apply
/// callback is infallible: once the RPC succeeds there is no send-error path.
async fn invoke_accepted_vote<F, Fut, E>(
    invoke: F,
    on_accepted: impl FnOnce(),
    apply: impl FnOnce(Vec<tl::enums::Update>),
) -> Result<(), E>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<tl::enums::Updates, E>>,
{
    let response = invoke_accepted(invoke, on_accepted).await?;
    apply(vote_response_updates(response));
    Ok(())
}

#[cfg(test)]
fn cache_sent_rows_with(
    rows: &[MessageRow],
    save: impl FnOnce(&[MessageRow]) -> Result<(), UiError>,
) {
    // An acknowledged send usually contains only durable IDs. Borrow the
    // original rows, including their text, entities and media descriptors.
    let filtered: Vec<_>;
    let durable = if rows.iter().all(|row| row.id > 0) {
        rows
    } else {
        filtered = rows.iter().filter(|row| row.id > 0).cloned().collect();
        &filtered
    };
    if durable.is_empty() {
        return;
    }
    if let Err(err) = save(durable) {
        // The send is already accepted. Returning this error would invite a
        // blind retry and a duplicate; the update stream repairs the cache.
        tracing::warn!(
            "sent message cache sync failed; update stream will repair it: {}",
            err.message
        );
    }
}

pub(crate) async fn cache_sent_rows(handles: &crate::tg::Handles, rows: &[MessageRow]) {
    let durable: Vec<_> = rows.iter().filter(|row| row.id > 0).cloned().collect();
    if durable.is_empty() {
        return;
    }
    if let Err(err) = with_db_async(&handles.db, move |conn| {
        cache::save_messages(conn, &durable)
    })
    .await
    {
        // The send is already accepted. Returning this error would invite a
        // blind retry and a duplicate; the update stream repairs the cache.
        tracing::warn!(
            "sent message cache sync failed; update stream will repair it: {}",
            err.message
        );
    }
}

pub(crate) fn schedule_send_offline(tg: &Telegram, handles: &crate::tg::Handles) {
    if tg.settings.privacy_for(&handles.slot).ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
}

/// Legacy callers keep the active-account checkout; callers that captured an
/// account before an async UI job bind every subsequent RPC and DB write to it.
pub(crate) async fn handles_for_action(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<crate::tg::Handles, UiError> {
    match slot {
        Some(slot) => tg.handles_for(slot).await,
        None => tg.handles().await,
    }
}

/// The useful part of a successful send response. `Pending` means Telegram
/// accepted the request but did not return a usable message echo; the update
/// stream remains authoritative and the caller must not retry blindly.
#[derive(Debug, PartialEq)]
enum SendEcho {
    Ids(Vec<i32>),
    Short(Box<tl::types::UpdateShortSentMessage>),
    Pending,
}

/// A scheduled message lives in a different ID space. Never look it up in
/// regular history, even if the same response includes unrelated updates.
/// For an immediate delivery of a scheduled send, require its own live echo.
fn classify_send_response(
    response: tl::enums::Updates,
    random_ids: &[i64],
    peer_id: i64,
    scheduled: bool,
) -> SendEcho {
    let updates = match response {
        tl::enums::Updates::Updates(updates) => updates.updates,
        tl::enums::Updates::Combined(combined) => combined.updates,
        tl::enums::Updates::UpdateShortSentMessage(short) if short.id > 0 => {
            return SendEcho::Short(Box::new(short));
        }
        _ => return SendEcho::Pending,
    };
    if random_ids.is_empty() {
        return SendEcho::Pending;
    }

    let mut random_to_id = FxHashMap::default();
    let mut live_ids = Vec::new();
    for update in &updates {
        let message = match update {
            tl::enums::Update::MessageId(mapping) => {
                random_to_id.insert(mapping.random_id, mapping.id);
                continue;
            }
            tl::enums::Update::NewScheduledMessage(_) => return SendEcho::Pending,
            tl::enums::Update::NewMessage(update) => &update.message,
            tl::enums::Update::NewChannelMessage(update) => &update.message,
            _ => continue,
        };
        let peer = match message {
            tl::enums::Message::Message(m) if m.out || m.post => Some(&m.peer_id),
            tl::enums::Message::Empty(m) if !scheduled => m.peer_id.as_ref(),
            _ => continue,
        };
        if message.id() > 0 && peer.is_none_or(|peer| chats::raw_peer_dialog_id(peer) == peer_id) {
            live_ids.push(message.id());
        }
    }

    let mut seen = FxHashSet::default();
    let mut ids = Vec::new();
    if random_to_id.is_empty() && !scheduled && live_ids.len() <= random_ids.len() {
        // Some forwards and albums omit all mappings. Never mix this
        // fallback with a partial mapping or guess between extra echoes.
        ids.extend(live_ids.into_iter().filter(|&id| seen.insert(id)));
    } else {
        for id in random_ids.iter().filter_map(|key| random_to_id.get(key).copied()) {
            if id > 0 && (!scheduled || live_ids.contains(&id)) && seen.insert(id) {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() { SendEcho::Pending } else { SendEcho::Ids(ids) }
}

/// A successful RPC without an echo still needs a non-error result for the
/// single-file/voice IPC shape. Negative IDs are local-only pending markers;
/// they are never cached and are replaced by the real row from the update
/// stream. Deriving the marker from random_id keeps it stable for a future
/// persistent outbox without colliding with Telegram's positive ID space.
pub(crate) fn accepted_pending_row(
    peer_id: i64,
    random_id: i64,
    text: String,
    reply_to_id: Option<i32>,
) -> MessageRow {
    let folded = (random_id as u64) ^ ((random_id as u64) >> 32);
    let local_id = ((folded & 0x7fff_ffff) as i32).max(1);
    let date = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default();
    MessageRow {
        id: -local_id,
        peer_id,
        sender_id: None,
        sender_name: String::new(),
        date,
        text,
        kind: "text".to_owned(),
        outgoing: true,
        edited: false,
        edit_date: None,
        image_w: 0,
        image_h: 0,
        file_name: String::new(),
        file_size: 0,
        playable: false,
        duration: 0,
        grouped_id: None,
        reactions: Vec::new(),
        reply_to_id,
        entities: Vec::new(),
        web: None,
        deleted: false,
        deleted_at: None,
        media_path: None,
        media_identity: None,
        ephemeral: false,
        stripped: None,
        fwd_name: String::new(),
        fwd_date: 0,
        poll: None,
        comments: false,
        replies_count: 0,
        invert_media: false,
        forwards: 0,
        inline_keyboard: None,
        rich_content: None,
        service: None,
        media_spoiler: false,
        todo: None,
        export_protected: None,
        topic_id: None,
    }
}

fn uploaded_name(file: &grammers_client::media::Uploaded) -> String {
    match &file.raw {
        tl::enums::InputFile::File(file) => file.name.clone(),
        tl::enums::InputFile::Big(file) => file.name.clone(),
        tl::enums::InputFile::StoryDocument(_) => String::new(),
    }
}

fn raw_uploaded_document(
    file: grammers_client::media::Uploaded,
    mime_type: String,
    extra_attributes: Vec<tl::enums::DocumentAttribute>,
    spoiler: bool,
) -> tl::enums::InputMedia {
    let file_name = uploaded_name(&file);
    let mut attributes = Vec::with_capacity(1 + extra_attributes.len());
    attributes.push(tl::types::DocumentAttributeFilename { file_name }.into());
    attributes.extend(extra_attributes);
    tl::types::InputMediaUploadedDocument {
        nosound_video: false,
        force_file: false,
        spoiler,
        file: file.raw,
        thumb: None,
        mime_type,
        attributes,
        stickers: None,
        ttl_seconds: None,
        video_cover: None,
        video_timestamp: None,
    }
    .into()
}

fn raw_uploaded_photo(
    file: grammers_client::media::Uploaded,
    spoiler: bool,
) -> tl::enums::InputMedia {
    tl::types::InputMediaUploadedPhoto {
        spoiler,
        file: file.raw,
        stickers: None,
        ttl_seconds: None,
        live_photo: false,
        video: None,
    }
    .into()
}

pub(crate) fn input_reply_to(reply_to_msg_id: i32) -> tl::enums::InputReplyTo {
    tl::types::InputReplyToMessage {
        reply_to_msg_id,
        top_msg_id: None,
        reply_to_peer_id: None,
        quote_text: None,
        quote_entities: None,
        quote_offset: None,
        monoforum_peer_id: None,
        todo_item_id: None,
        poll_option: None,
        quote_rich: None,
    }
    .into()
}

/// Raw TL requests cannot call grammers' private MIME helper. Keep the same
/// octet-stream fallback and cover the media families the window can pick;
/// the filename attribute remains authoritative for ordinary documents.
fn mime_for_name(name: &str) -> String {
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "wav" => "audio/x-wav",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "txt" => "text/plain",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
    .to_owned()
}

pub async fn pin_dialog(tg: &Telegram, slot: Option<&str>, peer_id: i64, pinned: bool) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let unlimited = tg.settings.snapshot().unlimited_pins;
    if unlimited {
        // #011: Separate server pins vs local pins — unpin by source!
        let is_server_pinned =
            with_db_async(&handles.db, move |conn| cache::dialog_server_pinned(conn, peer_id))
                .await?;
        if pinned {
            if is_server_pinned {
                // Already pinned on Telegram: do not duplicate into local_pins.
                return Ok(());
            }
            with_db_async(&handles.db, move |conn| cache::set_local_pin(conn, peer_id, true))
                .await?;
            return Ok(());
        }
        if is_server_pinned {
            let peer = resolve_peer(&handles, peer_id).await?;
            let request = tl::functions::messages::ToggleDialogPin {
                pinned: false,
                peer: dialog_peer(&peer),
            };
            handles.client.invoke(&request).await?;
            with_db_async(&handles.db, move |conn| {
                cache::set_server_pin_with_mode(conn, peer_id, false, true)?;
                cache::set_local_pin(conn, peer_id, false)
            })
            .await?;
            return Ok(());
        }
        // Purely local pin: zero Telegram RPC.
        with_db_async(&handles.db, move |conn| cache::set_local_pin(conn, peer_id, false))
            .await?;
        return Ok(());
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::ToggleDialogPin {
        pinned,
        peer: dialog_peer(&peer),
    };
    handles.client.invoke(&request).await?;
    with_db_async(&handles.db, move |conn| {
        cache::set_server_pin_with_mode(conn, peer_id, pinned, false)
    })
    .await?;
    Ok(())
}

/// The "unread" mark of a chat, which official clients set by hand. The
/// mark is cached too, so the tray total knows it even with the window
/// closed (the server's own mark rides the RPC above).
pub async fn mark_unread(tg: &Telegram, slot: Option<&str>, peer_id: i64, unread: bool) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::MarkDialogUnread {
        unread,
        parent_peer: None,
        peer: dialog_peer(&peer),
    };
    handles.client.invoke(&request).await?;
    with_db_async(&handles.db, move |conn| cache::mark_dialog_unread(conn, peer_id, unread))
        .await?;
    tg.recompute_unread();
    Ok(())
}

/// Resolve a write with an unknown outcome without advancing the dialog iterator.
pub async fn dialog_archive_state(tg: &Telegram, slot: &str, peer_id: i64) -> Result<bool, UiError> {
    let handles = handles_for_action(tg, Some(slot)).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::GetPeerDialogs { peers: vec![dialog_peer(&peer)] };
    let tl::enums::messages::PeerDialogs::Dialogs(result) = handles.client.invoke(&request).await?;
    let archived = result.dialogs.into_iter().find_map(|dialog| match dialog {
        tl::enums::Dialog::Dialog(row) if chats::raw_peer_dialog_id(&row.peer) == peer_id => {
            Some(row.folder_id == Some(ARCHIVE_FOLDER))
        }
        _ => None,
    }).ok_or_else(|| UiError::new("PEER_UNKNOWN", "dialog archive state unavailable"))?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "account changed while checking archive"));
    }
    with_db_async(&handles.db, move |conn| cache::set_archived(conn, peer_id, archived)).await?;
    tg.recompute_unread();
    Ok(archived)
}

pub async fn archive(tg: &Telegram, slot: Option<&str>, peer_id: i64, archived: bool) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::folders::EditPeerFolders {
        folder_peers: vec![
            tl::types::InputFolderPeer {
                peer: (&peer).into(),
                folder_id: if archived { ARCHIVE_FOLDER } else { 0 },
            }
            .into(),
        ],
    };
    handles.client.invoke(&request).await?;
    // Cache the move so the tray total (which skips archived chats) follows
    // the UI action before the next dialog sync.
    with_db_async(&handles.db, move |conn| cache::set_archived(conn, peer_id, archived))
        .await?;
    tg.recompute_unread();
    Ok(())
}

const CLEAR_HISTORY_MAX_STEPS: usize = 256;

/// Drives Telegram's paginated clear operation to a confirmed terminal
/// offset. The bound protects against pathological servers; reaching it (or
/// seeing the same positive offset twice) is explicitly incomplete so the
/// caller cannot purge the local copy and report a false success.
async fn clear_history_until_done<F, Fut>(mut invoke: F) -> Result<(), UiError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<i32, UiError>>,
{
    let mut previous_offset = None;
    for _ in 0..CLEAR_HISTORY_MAX_STEPS {
        let offset = invoke().await?;
        if offset == 0 {
            return Ok(());
        }
        if offset < 0 || previous_offset == Some(offset) {
            return Err(UiError::new(
                "CLEAR_HISTORY_INCOMPLETE",
                "the server made no progress while clearing history",
            ));
        }
        previous_offset = Some(offset);
    }
    Err(UiError::new(
        "CLEAR_HISTORY_INCOMPLETE",
        "clearing history did not finish within the safety limit",
    ))
}

/// Empties the chat for the user only. Not available for channels.
#[allow(dead_code)]
pub async fn clear_history(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    clear_history_with_outbox(tg, None, slot, peer_id).await
}

pub(crate) async fn clear_history_with_outbox(
    tg: &Telegram,
    queue: Option<&crate::outbox::Queue>,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if peer.id.kind() == PeerKind::Channel {
        return Err(UiError::new("CHANNEL_INVALID", "channels cannot be cleared"));
    }
    let mut suppress = queue.map(|q| q.suppress_peer(&handles.slot, handles.generation, peer_id));
    let peer_mutex = queue.map(|q| q.peer_lock(&handles.slot, handles.generation, peer_id));
    let _peer_guard = match peer_mutex.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    // A delivery may have held this peer lock throughout a logout.
    tg.ensure_send_current(&handles)?;
    if queue.is_some() {
        crate::outbox::mark_peer_purge_pending_async(
            &handles.db,
            tg.slot_generation_guard(&handles.slot, handles.generation),
            peer_id,
        )
        .await?;
    }
    let request = tl::functions::messages::DeleteHistory {
        just_clear: true,
        revoke: false,
        peer: (&peer).into(),
        max_id: 0,
        min_date: None,
        max_date: None,
    };
    let any_cleared_batch = std::sync::atomic::AtomicBool::new(false);
    let clear_rpc_rejected = std::sync::atomic::AtomicBool::new(false);
    // Large chats are cleared in steps; only a terminal offset confirms that
    // the server-side wipe is complete.
    if let Err(err) = clear_history_until_done(|| {
        let current = &handles;
        let req = &request;
        let any_ref = &any_cleared_batch;
        let rpc_ref = &clear_rpc_rejected;
        async move {
            if let Err(err) = tg.ensure_send_current(current) {
                // No request was sent in this iteration. A completed previous
                // batch still keeps the hold until the user retries cleanup.
                rpc_ref.store(true, std::sync::atomic::Ordering::Relaxed);
                return Err(err);
            }
            match current.client.invoke(req).await {
                Ok(tl::enums::messages::AffectedHistory::History(done)) => {
                    any_ref.store(true, std::sync::atomic::Ordering::Relaxed);
                    Ok(done.offset)
                }
                Err(inv_err) => {
                    rpc_ref.store(
                        matches!(inv_err, grammers_client::InvocationError::Rpc(_)),
                        std::sync::atomic::Ordering::Relaxed,
                    );
                    Err(inv_err.into())
                }
            }
        }
    })
    .await
    {
        // Only clear the durable purge marker when no remote batch ran AND Telegram
        // explicitly rejected the first RPC (not on partial progress or transport ambiguity).
        if queue.is_some()
            && !any_cleared_batch.load(std::sync::atomic::Ordering::Relaxed)
            && clear_rpc_rejected.load(std::sync::atomic::Ordering::Relaxed)
        {
            if let Err(clear_err) = crate::outbox::clear_peer_purge_pending_async(
                &handles.db,
                tg.slot_generation_guard(&handles.slot, handles.generation),
                peer_id,
            )
            .await
            {
                tracing::warn!(peer_id, "failed to clear peer purge marker: {}", clear_err.message);
            }
        }
        return Err(err);
    }
    if let Some(guard) = suppress.as_mut() {
        guard.mark_remote_confirmed();
    }
    if queue.is_some() {
        if let Err(confirm_err) = crate::outbox::confirm_peer_purge_async(
            &handles.db,
            tg.slot_generation_guard(&handles.slot, handles.generation),
            peer_id,
        )
        .await
        {
            tracing::warn!(peer_id, "failed to persist peer purge confirmation: {}", confirm_err.message);
        }
    }
    let keep_cached = tg.settings.privacy_for(&handles.slot).cache_removed_chats;
    if let Some(q) = queue {
        let mut epochs = q.peer_epoch.lock().map_err(UiError::internal)?;
        let entry = epochs
            .entry((handles.slot.clone(), handles.generation, peer_id))
            .or_insert(0);
        *entry = entry.saturating_add(1);
    }
    let purged = with_db_async(&handles.db, move |conn| {
        cache::clear_or_archive_chat_with_outbox(conn, peer_id, keep_cached)
    })
    .await?;
    if let Some(guard) = suppress.as_mut() {
        guard.complete_local_cleanup();
    }
    crate::outbox::finalize_purged_peer(tg, &handles, peer_id, &purged).await;
    tg.recompute_unread();
    Ok(())
}

/// Removes the chat from the list: leaves groups and channels, deletes the
/// history of a private chat for the user (or for everyone when `revoke` is true).
#[allow(dead_code)]
pub async fn delete_chat(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    delete_chat_with_outbox(tg, None, slot, peer_id, None).await
}

fn is_already_left_dialog_error(kind: PeerKind, err: &grammers_client::InvocationError) -> bool {
    let grammers_client::InvocationError::Rpc(rpc) = err else {
        return false;
    };
    match kind {
        PeerKind::Channel => matches!(rpc.name.as_str(), "USER_NOT_PARTICIPANT" | "CHANNEL_PRIVATE"),
        PeerKind::Chat => rpc.name == "USER_NOT_PARTICIPANT",
        PeerKind::User => false,
    }
}

/// Deletes a private chat's history for both participants via `messages.deleteHistory`
/// with `revoke: true`. Returns `(Result, any_batch_succeeded)` so partial revocation
/// preserves the pending purge marker instead of clearing it blindly.
async fn delete_user_dialog_for_everyone(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer: tl::enums::InputPeer,
) -> (Result<(), UiError>, bool) {
    const MAX_BATCHES: usize = 256;
    let mut any_succeeded = false;

    for _ in 0..MAX_BATCHES {
        if let Err(err) = tg.ensure_send_current(handles) {
            return (Err(err), any_succeeded);
        }
        let response = match handles.client
            .invoke(&tl::functions::messages::DeleteHistory {
                just_clear: false,
                revoke: true,
                peer: peer.clone(),
                max_id: 0,
                min_date: None,
                max_date: None,
            })
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                // Preserve the durable purge marker after any confirmed batch OR on
                // an ambiguous transport error where Telegram may have executed the request.
                let preserve_pending =
                    any_succeeded || !matches!(err, grammers_client::InvocationError::Rpc(_));
                return (Err(err.into()), preserve_pending);
            }
        };
        any_succeeded = true;
        let tl::enums::messages::AffectedHistory::History(affected) = response;
        if affected.offset == 0 {
            return (Ok(()), true);
        }
        if affected.offset < 0 {
            return (
                Err(UiError::new(
                    "DELETE_HISTORY_BAD_OFFSET",
                    "Telegram вернул некорректное смещение при удалении истории",
                )),
                true,
            );
        }
    }

    (
        Err(UiError::new(
            "DELETE_HISTORY_INCOMPLETE",
            "Удаление истории не завершилось за лимит шагов; повторите попытку",
        )),
        true,
    )
}

/// An explicit request to revoke for everyone may never fall back to a local
/// delete/leave when the resolved peer has no second private participant.
fn chat_revoke_scope(
    revoke: Option<bool>,
    kind: PeerKind,
    peer_id: i64,
    self_id: i64,
) -> Result<bool, UiError> {
    if !revoke.unwrap_or(false) {
        return Ok(false);
    }
    if matches!(kind, PeerKind::User) && peer_id > 0 && peer_id != self_id {
        return Ok(true);
    }
    Err(UiError::new(
        "DELETE_REVOKE_UNAVAILABLE",
        "Удаление у собеседника недоступно для этого чата",
    ))
}

pub(crate) async fn delete_chat_with_outbox(
    tg: &Telegram,
    queue: Option<&crate::outbox::Queue>,
    slot: Option<&str>,
    peer_id: i64,
    revoke: Option<bool>,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let revoke_user = chat_revoke_scope(revoke, peer.id.kind(), peer_id, handles.self_id)?;
    let mut suppress = queue.map(|q| q.suppress_peer(&handles.slot, handles.generation, peer_id));
    let peer_mutex = queue.map(|q| q.peer_lock(&handles.slot, handles.generation, peer_id));
    let _peer_guard = match peer_mutex.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    // A delivery may have held this peer lock throughout a logout.
    tg.ensure_send_current(&handles)?;
    if queue.is_some() {
        crate::outbox::mark_peer_purge_pending_async(
            &handles.db,
            tg.slot_generation_guard(&handles.slot, handles.generation),
            peer_id,
        )
        .await?;
        if let Err(stale) = tg.ensure_send_current(&handles) {
            // Keep the durable marker fail-closed after the slot changes. A
            // new lifecycle may already be using the same slot database.
            return Err(stale);
        }
    }
    let (remote_result, preserve_pending_on_err): (Result<(), UiError>, bool) = if revoke_user {
        delete_user_dialog_for_everyone(tg, &handles, (&peer).into()).await
    } else {
        match handles.client.delete_dialog(peer).await {
            Ok(()) => (Ok(()), false),
            Err(err) if is_already_left_dialog_error(peer.id.kind(), &err) => {
                tracing::info!(peer_id, "delete_dialog treated as already left: {err}");
                (Ok(()), false)
            }
            Err(err) => {
                let ambiguous = !matches!(err, grammers_client::InvocationError::Rpc(_));
                (Err(err.into()), ambiguous)
            }
        }
    };
    tg.ensure_send_current(&handles)?;
    if let Err(err) = remote_result {
        if queue.is_some() && !preserve_pending_on_err {
            if let Err(clear_err) = crate::outbox::clear_peer_purge_pending_async(
                &handles.db,
                tg.slot_generation_guard(&handles.slot, handles.generation),
                peer_id,
            )
            .await
            {
                tracing::warn!(peer_id, "failed to clear peer purge marker: {}", clear_err.message);
            }
        }
        return Err(err);
    }
    if let Some(guard) = suppress.as_mut() {
        guard.mark_remote_confirmed();
    }
    if queue.is_some() {
        if let Err(confirm_err) = crate::outbox::confirm_peer_purge_async(
            &handles.db,
            tg.slot_generation_guard(&handles.slot, handles.generation),
            peer_id,
        )
        .await
        {
            tracing::warn!(peer_id, "failed to persist peer purge confirmation: {}", confirm_err.message);
        }
    }
    let keep_cached = tg.settings.privacy_for(&handles.slot).cache_removed_chats;
    if let Some(q) = queue {
        let mut epochs = q.peer_epoch.lock().map_err(UiError::internal)?;
        let entry = epochs
            .entry((handles.slot.clone(), handles.generation, peer_id))
            .or_insert(0);
        *entry = entry.saturating_add(1);
    }
    let purged = with_db_async(&handles.db, move |conn| {
        cache::clear_or_archive_chat_with_outbox(conn, peer_id, keep_cached)
    })
    .await?;
    if let Some(guard) = suppress.as_mut() {
        guard.complete_local_cleanup();
    }
    crate::outbox::finalize_purged_peer(tg, &handles, peer_id, &purged).await;
    tg.recompute_unread();
    Ok(())
}

/// Tells the other side the user is typing, as official clients do. Telegram
/// shows it for about six seconds; the window repeats it while typing. Ghost
/// mode swallows the whole call: the other side must not even suspect typing.
/// A per-chat exception lifts the ban for that one chat (mirror of the
/// ghost-read exception), so the override is read before the gate decides.
pub async fn set_typing(tg: &Telegram, slot: Option<&str>, peer_id: i64, topic_id: Option<i32>) -> Result<(), UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = handles_for_action(tg, slot).await?;
    let ghost_blocked = |handles: &crate::tg::Handles| -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, UiError>> + Send + '_>> {
        let db = handles.db.clone();
        let slot = handles.slot.clone();
        Box::pin(async move {
            if tg.settings.privacy_for(&slot).ghost_typing {
                let exception =
                    with_db_async(&db, move |conn| cache::ghost_typing_exception(conn, peer_id))
                        .await?;
                Ok(!exception)
            } else {
                Ok(false)
            }
        })
    };
    // Early gate avoids peer resolution when Ghost Mode is already active.
    if ghost_blocked(&handles).await? {
        return Ok(());
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    // Re-check immediately before invoking SetTyping in case Ghost Mode was toggled during peer resolution.
    if ghost_blocked(&handles).await? {
        return Ok(());
    }
    let request = tl::functions::messages::SetTyping {
        peer: (&peer).into(),
        top_msg_id: topic_id,
        action: tl::enums::SendMessageAction::SendMessageTypingAction,
    };
    handles.client.invoke(&request).await?;
    schedule_send_offline(tg, &handles);
    Ok(())
}

/// Adds or removes the per-chat ghost-mode exception (see `chats::send_read`).
pub async fn toggle_ghost_exception(tg: &Telegram, slot: Option<&str>, peer_id: i64, on: bool) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    with_db_async(&handles.db, move |conn| cache::set_ghost_exception(conn, peer_id, on)).await
}

/// Adds or removes the per-chat ghost-typing exception (see `set_typing`).
pub async fn toggle_ghost_typing_exception(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    with_db_async(&handles.db, move |conn| cache::set_ghost_typing_exception(conn, peer_id, on))
        .await
}

/// Sets the user's reaction to `emoji`, or removes it when `emoji` is empty.
pub async fn react(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    emoji: &str,
    topic_id: Option<i32>,
) -> Result<(), UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    // Telegram names its reactions without the "emoji presentation" mark
    // that keyboards and pickers add (the red heart is the usual victim).
    let emoji = emoji.replace('\u{fe0f}', "");
    // Custom reactions are sent as-is; the server decides whether this account
    // may use them (Premium). They are named "custom:<document ID>" (see
    // `chats::reactions`) and the picker never offers them.
    if emoji == "paid" {
        return Err(UiError::new("REACTION_INVALID", "paid reactions are not sent"));
    }
    let custom = emoji.strip_prefix("custom:").and_then(|id| id.parse::<i64>().ok());
    let reactions = match custom {
        Some(document_id) => InputReactions::custom_emoji(document_id),
        None if emoji.is_empty() => InputReactions::remove(),
        None => InputReactions::emoticon(emoji),
    };
    handles.client.send_reactions(peer, message_id, reactions).await?;
    // Ghost Read-on-Interact for reactions (opt-in `ghost_read_on_react`),
    // scoped to `topic_id` when reacting inside a forum topic.
    crate::chats::maybe_mark_read_after_react(tg, &handles, peer_id, topic_id).await;
    // A reaction may reveal online too; the packet is best-effort and
    // coalesced per account, so covering it costs at most one extra RPC.
    if tg.settings.privacy_for(&handles.slot).ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(())
}

/// Maps a chat's `available_reactions` to the picker allowlist, minus what
/// this account cannot send. `None` means "no filter applied": ChatReactionsAll
/// for a premium account (or an unknown one), or the field being absent —
/// Telegram always sends an explicit ChatReactionsNone when reactions are
/// disabled, so an absent flag means "no restriction", not "off" (treating it
/// as off wrongly hid the picker for legacy basic groups). `Some(empty)` is
/// only an explicit ChatReactionsNone; `Some(list)` is what the account may
/// offer.
///
/// `account` is the cached capability state. `None` means it could not be
/// fetched: the list is then returned exactly as the chat defines it (the
/// pre-cache behavior), so a failed RPC never empties or widens anything.
/// The returned strings are the server's own emoticon spellings (not
/// normalized): the window compares a picker choice with the message pills'
/// emoticons to decide toggle-off, so both sides must carry the same form.
fn reaction_allowlist(
    available: Option<tl::enums::ChatReactions>,
    account: Option<&ReactionStateCache>,
) -> Option<Vec<String>> {
    use tl::enums::ChatReactions;
    match available {
        Some(ChatReactions::Some(some)) => Some(
            some.reactions
                .into_iter()
                .filter_map(|reaction| match reaction {
                    tl::enums::Reaction::Emoji(emoji) => {
                        // Drop only emojis the server explicitly flags as
                        // Premium, and only for a free account (the match
                        // itself is normalized, see `ReactionStateCache`).
                        // An emoji the server list does not mention stays:
                        // the chat's admins chose it, and hiding it could
                        // remove a reaction that works. The RAW emoticon goes
                        // out: the window toggles a reaction by comparing a
                        // picker choice with the message pills' own emoticon
                        // strings.
                        let premium_only = account.is_some_and(|state| {
                            !state.premium && state.premium_only(&emoji.emoticon)
                        });
                        (!premium_only).then_some(emoji.emoticon)
                    }
                    _ => None,
                })
                .collect(),
        ),
        // Any-emoji chats (All, an absent field, and private chats, which use
        // the same semantics): a free account gets precisely the server's
        // non-premium set, a premium account keeps the unrestricted `None`.
        Some(ChatReactions::All(_)) | None => unrestricted_allowlist(account),
        Some(ChatReactions::None) => Some(Vec::new()),
    }
}

/// `Some(free emojis)` for a free account, `None` (anything goes) otherwise.
/// The window draws its usual QUICK row from this list first, so the common
/// reactions stay exactly where they were. The strings are the server's own
/// emoticon spellings, the same form the message pills carry.
fn unrestricted_allowlist(account: Option<&ReactionStateCache>) -> Option<Vec<String>> {
    let state = account.filter(|state| !state.premium)?;
    let mut free: Vec<String> = state
        .free_map
        .iter()
        // Same guard as `react`: "paid" is a separate TL constructor, never an
        // emoticon — a server list carrying the string would otherwise draw a
        // dead "paid" button in the reaction strip.
        .filter(|(raw, premium)| !**premium && raw.as_str() != "paid")
        .map(|(raw, _)| raw.clone())
        .collect();
    if free.is_empty() {
        // An empty server list is not a reason to hide every reaction: keep
        // the pre-cache "any emoji" answer instead of an empty picker.
        return None;
    }
    // HashMap order is random per process; the picker must not shuffle
    // between openings.
    free.sort_unstable();
    Some(free)
}

/// The reactions a chat allows: `None` when any emoji goes, otherwise the
/// list its admins chose (empty when reactions are switched off), already
/// filtered down to what this account can actually send.
pub async fn allowed_reactions(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<Option<Vec<String>>, UiError> {
    use tl::enums::ChatFull;

    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let available = match peer.id.kind() {
        // A private chat allows every standard reaction; only the account's
        // own Premium limit applies, which the cache below provides.
        PeerKind::User => None,
        PeerKind::Chat => {
            let request = tl::functions::messages::GetFullChat {
                chat_id: peer.id.bare_id().unwrap_or_default(),
            };
            let tl::enums::messages::ChatFull::Full(full) = handles.client.invoke(&request).await?;
            match full.full_chat {
                ChatFull::Full(chat) => chat.available_reactions,
                ChatFull::ChannelFull(channel) => channel.available_reactions,
                _ => None,
            }
        }
        PeerKind::Channel => {
            let request = tl::functions::channels::GetFullChannel {
                channel: (&peer).into(),
            };
            let tl::enums::messages::ChatFull::Full(full) = handles.client.invoke(&request).await?;
            match full.full_chat {
                ChatFull::Full(chat) => chat.available_reactions,
                ChatFull::ChannelFull(channel) => channel.available_reactions,
                _ => None,
            }
        }
    };
    // Reactions switched off in the chat need no account state: this keeps the
    // ChatReactionsNone answer free of extra round-trips. Everything else
    // consults the per-slot cache, which asks the server at most once per TTL.
    let account = match available {
        Some(tl::enums::ChatReactions::None) => None,
        _ => tg.reaction_state(&handles).await,
    };
    Ok(reaction_allowlist(available, account.as_deref()))
}

#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EditedText {
    pub text: String,
    pub entities: Vec<crate::store::chats::Entity>,
}

/// Compare the cached revision on both sides of the RPC. Its echo, another
/// device's edit or a deletion can reach SQLite before this call returns.
#[derive(Clone, PartialEq)]
struct EditBase {
    text: String,
    entities: String,
    edit_date: Option<i64>,
    local_rev: i64,
    kind: String,
    file_name: String,
    file_size: i64,
    image_w: i32,
    image_h: i32,
    playable: bool,
    grouped_id: Option<String>,
    duration: i32,
    ephemeral: bool,
    media_spoiler: bool,
}

#[derive(Clone, PartialEq)]
struct MediaEditBase {
    message: EditBase,
    media_path: Option<String>,
    stripped: Option<String>,
}

fn edit_base(
    conn: &rusqlite::Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<EditBase>> {
    use rusqlite::OptionalExtension;
    conn.prepare_cached(
        "SELECT text, entities, edit_date, local_rev, kind, file_name, file_size,
                image_w, image_h, playable, grouped_id, duration, ephemeral, media_spoiler
         FROM messages
         WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
    )?
    .query_row(rusqlite::params![peer_id, id], |r| {
        Ok(EditBase {
            text: r.get(0)?,
            entities: r.get(1)?,
            edit_date: r.get(2)?,
            local_rev: r.get(3)?,
            kind: r.get(4)?,
            file_name: r.get(5)?,
            file_size: r.get(6)?,
            image_w: r.get(7)?,
            image_h: r.get(8)?,
            playable: r.get(9)?,
            grouped_id: r.get(10)?,
            duration: r.get(11)?,
            ephemeral: r.get(12)?,
            media_spoiler: r.get(13)?,
        })
    })
    .optional()
}

fn media_edit_base(
    conn: &rusqlite::Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<MediaEditBase>> {
    let Some(message) = edit_base(conn, peer_id, id)? else {
        return Ok(None);
    };
    let (media_path, stripped): (Option<String>, Option<String>) = conn.query_row(
        "SELECT media_path, stripped FROM messages
         WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
        rusqlite::params![peer_id, id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(Some(MediaEditBase { message, media_path, stripped }))
}

fn retained_media_path(path: Option<&str>) -> bool {
    path.is_some_and(|path| {
        path.split(['/', '\\']).any(|component| component == "deleted_media")
    })
}

fn cache_confirmed_edit(
    conn: &rusqlite::Connection,
    peer_id: i64,
    id: i32,
    base: Option<EditBase>,
    text: &str,
    entities: &[cache::Entity],
) -> rusqlite::Result<()> {
    if base.is_some() && edit_base(conn, peer_id, id)? == base {
        cache::apply_own_edit(conn, peer_id, id, text, entities)?;
    }
    Ok(())
}

fn cache_confirmed_media_edit(
    conn: &rusqlite::Connection,
    row: &MessageRow,
    base: MediaEditBase,
) -> rusqlite::Result<()> {
    if retained_media_path(base.media_path.as_deref()) {
        return Ok(());
    }
    if media_edit_base(conn, row.peer_id, row.id)? == Some(base.clone()) {
        cache::apply_own_media_edit(conn, row, base.message.local_rev)?;
    }
    Ok(())
}

/// When Telegram accepted an edit but did not return a usable row, retire the
/// old local cache only if the complete message/media revision still matches
/// the snapshot taken before the RPC. A live echo, newer history row or
/// anti-delete tombstone wins this race and keeps its state intact.
fn clear_unresolved_media_edit_cache(
    conn: &rusqlite::Connection,
    peer_id: i64,
    message_id: i32,
    base: MediaEditBase,
) -> rusqlite::Result<()> {
    if retained_media_path(base.media_path.as_deref()) {
        return Ok(());
    }
    if media_edit_base(conn, peer_id, message_id)? == Some(base.clone()) {
        conn.execute(
            "UPDATE messages SET media_path = NULL, stripped = NULL
             WHERE peer_id = ?1 AND id = ?2 AND deleted = 0 AND outgoing = 1",
            rusqlite::params![peer_id, message_id],
        )?;
    }
    Ok(())
}

#[cfg(test)]
pub async fn edit_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    text: &str,
) -> Result<EditedText, UiError> {
    edit_message_with_preview(tg, slot, peer_id, message_id, text, None).await
}

pub async fn edit_message_with_preview(
    tg: &Telegram, slot: Option<&str>, peer_id: i64, message_id: i32, text: &str,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>,
) -> Result<EditedText, UiError> {
    if let Some(preview) = &link_preview { preview.validate()?; }
    // Validate what Telegram will actually receive: markup delimiters do not
    // count toward the text limit, and delimiters alone are an empty message.
    let (plain, entities) = crate::markup::parse(text.trim());
    if plain.trim().is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if plain.encode_utf16().count() > 4096 {
        return Err(UiError::new("MESSAGE_TOO_LONG", "message is too long"));
    }
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    // The cache form of the entities is needed for the write below; the TL
    // entities travel in the InputMessage.
    let cached_entities = chats::entities(&entities);
    let base = with_db_async(&handles.db, move |conn| edit_base(conn, peer_id, message_id))
        .await
        .unwrap_or_else(|err| {
            tracing::warn!("edit base unavailable, waiting for the live echo: {}", err.message);
            None
        });
    // Account checkout, peer resolution and SQLite may all yield. Apply the
    // current privacy setting immediately before the edit RPC is constructed.
    if !tg.settings.network_allowed() {
        return Err(UiError::new("SETTINGS_UNAVAILABLE", "Настройки недоступны: сеть заблокирована"));
    }
    crate::media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    tg.ensure_send_current(&handles)?;
    let disabled = tg.settings.snapshot().disable_link_previews
        || link_preview.as_ref().is_some_and(|preview| preview.disabled);
    let request = tl::functions::messages::EditMessage {
        no_webpage: disabled,
        invert_media: !disabled && link_preview.as_ref().is_some_and(|preview| preview.above_text),
        peer: (&peer).into(), id: message_id, message: Some(plain.clone()),
        media: link_preview.as_ref().filter(|_| !disabled).and_then(|preview| preview.media()),
        reply_markup: None, entities: Some(entities), schedule_date: None,
        schedule_repeat_period: None, quick_reply_shortcut_id: None, rich_message: None,
    };
    handles.client.invoke(&request).await?;
    // Editing reveals online just like sending (the reference classifies
    // messages.editMessage as an online request) — close the window.
    if tg.settings.privacy_for(&handles.slot).ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    // The echo `updateEditMessage` reaches the cache only with the next batch
    // (network + the 30 ms window), while the window opens "Edit history" the
    // moment the command returns. Record the accepted version now; the live
    // copy sees the same text/entities and archives nothing extra.
    let plain_bg = plain.clone();
    let entities_bg = cached_entities.clone();
    if let Err(err) = with_db_async(&handles.db, move |conn| {
        cache_confirmed_edit(conn, peer_id, message_id, base, &plain_bg, &entities_bg)
    })
    .await
    {
        // The edit is already accepted. Returning this error would invite a
        // blind retry; the update stream repairs the cache.
        tracing::warn!(
            "own edit cache sync failed; update stream will repair it: {}",
            err.message
        );
    }
    Ok(EditedText {
        text: plain,
        entities: cached_entities,
    })
}

/// Replaces one existing attachment using the same bounded staged uploader
/// and progress events as a regular file send. Only server-returned rows are
/// published; no synthetic attachment is inserted into the message cache.
fn album_media_replacement_allowed(old_kind: &str, as_photo: bool, is_video: bool) -> bool {
    match old_kind {
        // Telegram keeps document albums homogeneous as document media.
        "document" => !as_photo && !is_video,
        // Other supported media albums accept photo/video items.
        "photo" | "video" | "gif" | "animation" => as_photo || is_video,
        // Audio albums need an Audio document attribute. OutgoingFile does
        // not carry title/performer/duration metadata, so do not silently
        // turn an audio album member into a generic document.
        _ => false,
    }
}

pub async fn edit_message_media(
    tg: &Telegram, slot: &str, message_id: i32, file: OutgoingFile,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>, expected_generation: u64,
) -> Result<Option<MessageRow>, UiError> {
    if let Some(preview) = &link_preview { preview.validate()?; }
    let (caption, entities) = crate::markup::parse(file.caption.trim());
    if caption.encode_utf16().count() > 1024 { return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long")); }
    let handles = handles_for_action(tg, Some(slot)).await?;
    if handles.generation != expected_generation {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while staging media"));
    }
    let peer_id = file.peer_id;
    let target = with_db_async(&handles.db, move |conn| {
        Ok((cache::get_message_checked(conn, peer_id, message_id)?, media_edit_base(conn, peer_id, message_id)?))
    }).await?;
    let (Some(old), Some(base)) = target else { return Err(UiError::new("MESSAGE_NOT_FOUND", "message is not cached")); };
    if !old.outgoing || old.deleted || old.ephemeral || !matches!(old.kind.as_str(), "photo" | "video" | "document" | "animation" | "gif") {
        return Err(UiError::new("MEDIA_EDIT_INVALID", "this attachment cannot be replaced"));
    }
    // Album replacements must keep Telegram's album media category: documents
    // in a document album, and photos/videos in a visual album.
    if old.grouped_id.is_some()
        && !album_media_replacement_allowed(&old.kind, file.as_photo, file.video.is_some())
    {
        return Err(UiError::new(
            "MEDIA_EDIT_ALBUM",
            "replacement media must match the album type",
        ));
    }
    let path = staging_path_for_generation(slot, &file.token, handles.generation)?;
    let metadata = tokio::fs::symlink_metadata(&path).await?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 || metadata.len() > MAX_SEND_BYTES {
        return Err(UiError::new("BAD_UPLOAD", "invalid staged attachment"));
    }
    crate::media::ensure_account_current(tg, slot, handles.generation)?;
    tg.ensure_send_current(&handles)?;
    let lease = tg.lock_message_media_edit(slot, peer_id, message_id)?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let uploaded = upload_source(&handles, &file.name, &file.token,
        UploadSource::Staged { path: &path, size: metadata.len() }, tg.settings.snapshot().download_boost).await?;
    let media = file.uploaded_media(uploaded);
    if !tg.settings.network_allowed() { return Err(UiError::new("SETTINGS_UNAVAILABLE", "network is blocked")); }
    crate::media::ensure_account_current(tg, slot, handles.generation)?;
    tg.ensure_send_current(&handles)?;
    let disabled = tg.settings.snapshot().disable_link_previews || link_preview.as_ref().is_some_and(|p| p.disabled);
    let request = tl::functions::messages::EditMessage {
        no_webpage: disabled, invert_media: !disabled && link_preview.as_ref().is_some_and(|p| p.above_text),
        peer: (&peer).into(), id: message_id, message: Some(caption), media: Some(media),
        reply_markup: None, entities: Some(entities), schedule_date: None, schedule_repeat_period: None,
        quick_reply_shortcut_id: None, rich_message: None,
    };
    // Commit the durable stale marker immediately before the RPC. Any local
    // preparation failure above leaves the previous cache usable; an invoke
    // error is retained as ambiguous because Telegram may have accepted it.
    tg.mark_message_media_edit_pending(slot, peer_id, message_id)
        .await?;
    let response = handles.client.invoke(&request).await?;
    schedule_send_offline(tg, &handles);
    // The RPC has already changed Telegram's attachment. Clear the old cache
    // while the eviction lease is still held, even if a later lifecycle check
    // rejects publishing this response into the current account view.
    if let Err(error) = tg.finish_message_media_edit(slot, peer_id, message_id, lease).await {
        tracing::warn!("accepted media edit invalidation failed: {}", error.message);
    }
    crate::media::ensure_account_current(tg, slot, handles.generation)?;
    tg.ensure_send_current(&handles)?;
    let mut row = vote_response_updates(response).into_iter().find_map(|update| {
        let raw = match update {
            tl::enums::Update::EditMessage(u) => u.message,
            tl::enums::Update::EditChannelMessage(u) => u.message,
            _ => return None,
        };
        let result = chats::raw_message_row(&raw, peer_id, &std::collections::HashMap::new());
        result.filter(|r| r.id == message_id && r.peer_id == peer_id)
    });
    if row.is_none() { row = fetch_message_rows(&handles, peer, &[message_id], peer_id).await.into_iter().next(); }
    crate::media::ensure_account_current(tg, slot, handles.generation)?;
    tg.ensure_send_current(&handles)?;
    if let Some(ref mut row) = row {
        row.sender_name = old.sender_name;
        row.media_path = None;
        row.edited = true;
        let saved = row.clone();
        let base = base.clone();
        if let Err(error) = with_db_async(&handles.db, move |conn| cache_confirmed_media_edit(conn, &saved, base)).await {
            tracing::warn!("accepted media edit cache sync failed: {}", error.message);
        }
    } else {
        if let Err(error) = with_db_async(&handles.db, move |conn| {
            clear_unresolved_media_edit_cache(conn, peer_id, message_id, base)
        }).await {
            tracing::warn!("accepted media edit cache invalidation failed: {}", error.message);
        }
    }
    Ok(row)
}

fn shred_edit_requests(peer: &PeerRef, id: i32) -> [tl::functions::messages::EditMessage; 3] {
    [".", ",", "777"].map(|text| tl::functions::messages::EditMessage {
        no_webpage: true,
        invert_media: false,
        peer: peer.into(),
        id,
        message: Some(text.to_owned()),
        media: None,
        reply_markup: None,
        entities: Some(Vec::new()),
        schedule_date: None,
        schedule_repeat_period: None,
        quick_reply_shortcut_id: None,
        rich_message: None,
    })
}

async fn shred_before_delete(
    handles: &crate::tg::Handles,
    peer: &PeerRef,
    peer_id: i64,
    ids: &[i32],
    ghost_offline_tg: Option<&Telegram>,
) -> bool {
    let mut seen = FxHashSet::default();
    let ids: Vec<i32> = ids.iter().copied().filter(|&id| id > 0 && seen.insert(id)).collect();
    let ids_bg = ids.clone();
    let (mut targets, missing) = with_db_async(&handles.db, move |conn| {
        let mut targets = Vec::new();
        let mut missing = Vec::new();
        for &id in &ids_bg {
            match cache::get_message_checked(conn, peer_id, id)? {
                Some(row) if row.outgoing && !row.deleted && row.kind == "text" && !row.text.is_empty() => {
                    targets.push(id);
                }
                Some(_) => (),
                None => missing.push(id),
            }
        }
        Ok((targets, missing))
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), ids));

    for chunk in missing.chunks(100) {
        // get_messages_by_id filters account-wide IDs by the resolved peer.
        let Ok(messages) = handles.client.get_messages_by_id(*peer, chunk).await else {
            break;
        };
        for message in messages.into_iter().flatten() {
            if let tl::enums::Message::Message(raw) = message.raw
                && raw.out
                && !raw.message.is_empty()
                && matches!(raw.media, None | Some(tl::enums::MessageMedia::Empty | tl::enums::MessageMedia::WebPage(_)))
            {
                targets.push(raw.id);
            }
        }
    }

    let mut attempted = false;
    'messages: for id in targets {
        for request in shred_edit_requests(peer, id) {
            if attempted {
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            }
            attempted = true;
            match handles.client.invoke(&request).await {
                Ok(_) => {
                    // Schedule offline immediately after every accepted edit so
                    // ghost_online is not exposed across the 60ms pauses or remaining edits.
                    if let Some(tg) = ghost_offline_tg {
                        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
                    }
                }
                Err(grammers_client::InvocationError::Rpc(err)) if err.name == "MESSAGE_NOT_MODIFIED" => (),
                // Skip the remaining edits on this message after a rejection.
                Err(grammers_client::InvocationError::Rpc(err)) if err.code != 420 => continue 'messages,
                Err(_) => break 'messages,
            }
        }
    }
    attempted
}

/// Commit the confirmed prefix even when a later RPC failed. A local
/// opt-in must start preservation without waiting for a Telegram echo.
pub(crate) async fn commit_confirmed_deletion(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    ids: &[i32],
    save: bool,
    snapshots: &[MessageRow],
) -> Result<(), UiError> {
    let current = || tg.slot_is_current(&handles.slot, handles.generation);
    if !current() {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    handles
        .ui
        .commit_local_deletion_with_snapshots_async(&handles.db, peer_id, ids, save, snapshots)
        .await?;
    if !current() {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    if save && !ids.is_empty() {
        crate::updates::preserve_confirmed_media(tg, handles, peer_id, ids);
    }
    Ok(())
}

/// Returns `Ok(true)` if any non-channel message ID in `ids` is known in local cache
/// to belong to a different non-channel chat (`messages.DeleteMessages` is account-wide).
fn has_cross_chat_non_channel_id(
    conn: &rusqlite::Connection,
    expected_peer_id: i64,
    ids: &[i32],
) -> rusqlite::Result<bool> {
    use rusqlite::OptionalExtension;
    if ids.is_empty() {
        return Ok(false);
    }
    let mut stmt = conn.prepare_cached(
        "SELECT m.peer_id
         FROM messages m
         LEFT JOIN dialogs d ON d.peer_id = m.peer_id
         WHERE m.id = ?1
           AND m.peer_id != ?2
           AND COALESCE(d.kind, '') != 'channel'
           AND m.peer_id > -1000000000000
         LIMIT 1",
    )?;
    for &id in ids {
        let foreign: Option<i64> = stmt
            .query_row(rusqlite::params![id, expected_peer_id], |r| r.get(0))
            .optional()?;
        if foreign.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

const MAX_TG_BATCH_IDS: usize = 100;
const BATCH_PACE_MS: u64 = 160;
const MAX_AUTO_FLOOD_WAIT_SECS: u32 = 10;

/// Validates positive message IDs and deduplicates while preserving order.
/// Rejects non-positive IDs explicitly so invalid caller input never silently succeeds.
fn normalize_batch_ids(ids: &[i32]) -> Result<Vec<i32>, UiError> {
    let mut seen = FxHashSet::with_capacity_and_hasher(ids.len(), Default::default());
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if id <= 0 {
            return Err(UiError::new(
                "INVALID_MESSAGE_ID",
                format!("Некорректный ID сообщения: {id}"),
            ));
        }
        if seen.insert(id) {
            out.push(id);
        }
    }
    Ok(out)
}

fn flood_wait_seconds(err: &grammers_client::InvocationError) -> Option<u32> {
    match err {
        grammers_client::InvocationError::Rpc(rpc) if rpc.name == "FLOOD_WAIT" => rpc.value,
        _ => None,
    }
}

/// Deletes messages for everyone or only for the user. In channels and
/// supergroups deletion is always for everyone.
pub async fn delete_messages(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    ids: &[i32],
    for_everyone: bool,
    keep_locally: Option<bool>,
) -> Result<(), UiError> {
    let clean_ids = normalize_batch_ids(ids)?;
    if clean_ids.is_empty() {
        return Ok(());
    }
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let clean_ids_bg = clean_ids.clone();
    if peer.id.kind() != PeerKind::Channel
        && with_db_async(&handles.db, move |conn| {
            has_cross_chat_non_channel_id(conn, peer_id, &clean_ids_bg)
        })
        .await?
    {
        return Err(UiError::new(
            "INVALID_MESSAGE_PEER",
            "message does not belong to this chat",
        ));
    }
    let snapshot = tg.settings.snapshot();
    let slot_privacy = tg.settings.privacy_for(&handles.slot);
    if snapshot.shred_before_delete
        && for_everyone
        && matches!(peer.id.kind(), PeerKind::User | PeerKind::Chat)
    {
        let ghost_tg = slot_privacy.ghost_online.then_some(tg);
        shred_before_delete(&handles, &peer, peer_id, &clean_ids, ghost_tg).await;
    }
    let save = keep_locally.unwrap_or(slot_privacy.save_deleted);
    let total_chunks = clean_ids.len().div_ceil(MAX_TG_BATCH_IDS);
    let mut confirmed_deleted: Vec<i32> = Vec::with_capacity(clean_ids.len());
    // Protect only requests actually sent, until the confirmed prefix is durable.
    let mut pending = Vec::with_capacity(total_chunks);
    for (idx, chunk) in clean_ids.chunks(MAX_TG_BATCH_IDS).enumerate() {
        let guard = handles.ui.track_local_deletion(peer_id, chunk, save);
        let mut attempt = 0u8;
        loop {
            // Logout may also happen during the flood-wait before a retry.
            if !tg.slot_is_current(&handles.slot, handles.generation) {
                return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
            }
            let res: Result<(), grammers_client::InvocationError> =
                if peer.id.kind() == PeerKind::Channel {
                    handles
                        .client
                        .delete_messages(peer, chunk)
                        .await
                        .map(|_| ())
                } else {
                    let request = tl::functions::messages::DeleteMessages {
                        revoke: for_everyone,
                        id: chunk.to_vec(),
                    };
                    handles.client.invoke(&request).await.map(|_| ())
                };
            match res {
                Ok(()) => break,
                Err(err)
                    if attempt == 0
                        && flood_wait_seconds(&err)
                            .is_some_and(|secs| secs <= MAX_AUTO_FLOOD_WAIT_SECS) =>
                {
                    let wait = flood_wait_seconds(&err).unwrap_or(1).max(1);
                    attempt += 1;
                    tokio::time::sleep(std::time::Duration::from_secs(u64::from(wait))).await;
                }
                Err(err) => {
                    let ui_err: UiError = err.into();
                    drop(guard);
                    if !confirmed_deleted.is_empty() {
                        if let Err(db_err) = commit_confirmed_deletion(
                            tg, &handles, peer_id, &confirmed_deleted, save, &[],
                        )
                        .await
                        {
                            return Err(UiError::new(
                                "PARTIAL_DELETE_CACHE_FAILED",
                                format!(
                                    "Удалено {} из {} сообщений, но не удалось обновить локальный кэш ({}) после ошибки: {}",
                                    confirmed_deleted.len(),
                                    clean_ids.len(),
                                    db_err.message,
                                    ui_err.message
                                ),
                            ));
                        }
                        return Err(UiError::new(
                            "PARTIAL_DELETE",
                            format!(
                                "Удалено {} из {} сообщений: {}",
                                confirmed_deleted.len(),
                                clean_ids.len(),
                                ui_err.message
                            ),
                        ));
                    }
                    return Err(ui_err);
                }
            }
        }
        pending.push(guard);
        confirmed_deleted.extend_from_slice(chunk);
        if idx + 1 < total_chunks {
            tokio::time::sleep(std::time::Duration::from_millis(BATCH_PACE_MS)).await;
        }
    }
    commit_confirmed_deletion(tg, &handles, peer_id, &confirmed_deleted, save, &[]).await
}

pub async fn pin_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    pinned: bool,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if pinned {
        handles.client.pin_message(peer, message_id).await?;
    } else {
        handles.client.unpin_message(peer, message_id).await?;
    }
    // Same online-window closure as reactions (best effort, coalesced).
    if tg.settings.privacy_for(&handles.slot).ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(())
}

/// Outcome of a forward. `rows` are the messages that landed; `skipped` counts
/// messages a cross-account copy could not reproduce (polls, service messages,
/// TTL media) or messages left after a partial mid-batch error (in which case
/// `partial_error` carries the reason and `forwarded_source_ids` lists only
/// the IDs confirmed forwarded).
#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForwardResult {
    pub rows: Vec<MessageRow>,
    pub skipped: u32,
    #[serde(default)]
    pub forwarded_source_ids: Vec<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partial_error: Option<String>,
}

/// Forwards messages into another chat and returns them as they appear there.
/// Automatically chunks selections larger than Telegram's 100-message TL limit
/// sequentially, preserves order, handles short flood-waits, and surfaces
/// partial completion. A Telegram noforwards rejection is returned unchanged;
/// it must never trigger a copy-and-resend bypass.
pub async fn forward(
    tg: &Telegram,
    slot: Option<&str>,
    from_peer_id: i64,
    ids: &[i32],
    to_peer_id: i64,
    drop_author: bool,
    drop_caption: bool,
    topic_id: Option<i32>,
) -> Result<ForwardResult, UiError> {
    crate::forum::validate_optional_topic(to_peer_id, topic_id)?;
    let clean_ids = normalize_batch_ids(ids)?;
    if clean_ids.is_empty() {
        return Ok(ForwardResult {
            rows: Vec::new(),
            skipped: 0,
            forwarded_source_ids: Vec::new(),
            partial_error: None,
        });
    }
    let handles = handles_for_action(tg, slot).await?;
    let source = resolve_peer(&handles, from_peer_id).await?;
    let destination = resolve_peer(&handles, to_peer_id).await?;
    // Telegram requires `drop_author` whenever `drop_media_captions` is set.
    let effective_drop_author = drop_author || drop_caption;
    let total_chunks = clean_ids.len().div_ceil(MAX_TG_BATCH_IDS);

    let mut all_rows: Vec<MessageRow> = Vec::new();
    let mut all_skipped: u32 = 0;
    let mut all_forwarded_source_ids: Vec<i32> = Vec::with_capacity(clean_ids.len());
    let mut partial_error: Option<String> = None;

    for (chunk_idx, chunk) in clean_ids.chunks(MAX_TG_BATCH_IDS).enumerate() {
        let offset = chunk_idx * MAX_TG_BATCH_IDS;
        let random_ids = generate_random_ids(chunk.len());
        let mut attempt = 0u8;
        let response = loop {
            let request = tl::functions::messages::ForwardMessages {
                silent: false,
                background: false,
                with_my_score: false,
                drop_author: effective_drop_author,
                drop_media_captions: drop_caption,
                noforwards: false,
                allow_paid_floodskip: false,
                from_ephemeral: false,
                from_peer: (&source).into(),
                id: chunk.to_vec(),
                random_id: random_ids.clone(),
                to_peer: (&destination).into(),
                top_msg_id: topic_id.filter(|id| *id != crate::forum::GENERAL_TOPIC),
                reply_to: None,
                schedule_date: None,
                schedule_repeat_period: None,
                send_as: None,
                quick_reply_shortcut: None,
                effect: None,
                video_timestamp: None,
                allow_paid_stars: None,
                suggested_post: None,
            };
            tg.ensure_send_current(&handles)?;
            match handles.client.invoke(&request).await {
                Ok(resp) => {
                    schedule_send_offline(tg, &handles);
                    break Some(resp);
                }
                Err(err)
                    if attempt == 0
                        && flood_wait_seconds(&err)
                            .is_some_and(|secs| secs <= MAX_AUTO_FLOOD_WAIT_SECS) =>
                {
                    let wait = flood_wait_seconds(&err).unwrap_or(1).max(1);
                    attempt += 1;
                    tokio::time::sleep(std::time::Duration::from_secs(u64::from(wait))).await;
                }
                Err(err) => {
                    let error = forwarding_error(err);
                    if all_forwarded_source_ids.is_empty() {
                        return Err(error);
                    }
                    let remaining = (clean_ids.len().saturating_sub(offset)) as u32;
                    all_skipped = all_skipped.saturating_add(remaining);
                    partial_error = Some(error.message);
                    break None;
                }
            }
        };

        let Some(response) = response else {
            break;
        };

        let echoed_ids = match classify_send_response(response, &random_ids, to_peer_id, false) {
            SendEcho::Ids(ids) => ids,
            SendEcho::Short(short) => vec![short.id],
            SendEcho::Pending => Vec::new(),
        };
        let rows = fetch_message_rows(&handles, destination, &echoed_ids, to_peer_id).await;
        cache_sent_rows(&handles, &rows).await;
        all_rows.extend(rows);
        all_forwarded_source_ids.extend_from_slice(chunk);

        if chunk_idx + 1 < total_chunks {
            tokio::time::sleep(std::time::Duration::from_millis(BATCH_PACE_MS)).await;
        }
    }

    schedule_send_offline(tg, &handles);
    crate::chats::maybe_mark_read_after_send(
        tg,
        &handles,
        to_peer_id,
        topic_id,
        all_rows.last().map(|r| r.id),
        false,
    )
    .await;
    Ok(ForwardResult {
        rows: all_rows,
        skipped: all_skipped,
        forwarded_source_ids: all_forwarded_source_ids,
        partial_error,
    })
}

fn forwards_restricted(err: &grammers_client::InvocationError) -> bool {
    matches!(
        err,
        grammers_client::InvocationError::Rpc(rpc) if rpc.name == "CHAT_FORWARDS_RESTRICTED"
    )
}

fn forwarding_error(err: grammers_client::InvocationError) -> UiError {
    if forwards_restricted(&err) {
        UiError::new(
            "MEDIA_PROTECTED",
            "Telegram does not allow forwarding content from this chat",
        )
    } else {
        UiError::from(err)
    }
}

enum CopyPlan {
    Row(Box<MessageRow>),
    Unsupported,
}

/// Copy-and-resend for a channel that forbids forwarding. Telegram refuses the
/// forward RPC but still lets a member read the messages, so each one is
/// downloaded and sent as a NEW message (no forward header). Re-uploading with
/// the source document's own attributes keeps the kind (voice stays voice, a
/// round note stays round, sticker and audio tags survive), and the text /
/// caption carries its original entities verbatim instead of a lossy markup
/// re-parse. Content with no re-sendable media (polls, locations, contacts,
/// dice, service messages) is skipped and reported, never silently dropped.
/// RAII guard that schedules temporary-file removal off the async worker on
/// early return or cancellation. Normal completion uses `remove().await`.
struct TempFileGuard {
    path: std::path::PathBuf,
    armed: bool,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let path = self.path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = std::fs::remove_file(path);
        });
    }
}

impl TempFileGuard {
    async fn remove(mut self) {
        if tokio::fs::remove_file(&self.path).await.is_ok() {
            self.armed = false;
        }
    }
}

/// Forwards messages from one logged-in account slot directly into a chat on
/// another logged-in account slot, downloading any media to an RAII-guarded
/// temporary file and re-uploading it under the target session (zero temp leaks).
pub async fn cross_account_forward(
    tg: &Telegram,
    from_slot: Option<&str>,
    from_peer_id: i64,
    ids: &[i32],
    to_slot: &str,
    to_peer_id: i64,
    drop_author: bool,
    topic_id: Option<i32>,
) -> Result<ForwardResult, UiError> {
    crate::forum::validate_optional_topic(to_peer_id, topic_id)?;
    if ids.is_empty() {
        return Ok(ForwardResult {
            rows: Vec::new(),
            skipped: 0,
            forwarded_source_ids: Vec::new(),
            partial_error: None,
        });
    }
    let from_handles = handles_for_action(tg, from_slot).await?;
    let to_handles = handles_for_action(tg, Some(to_slot)).await?;
    if from_handles.slot == to_handles.slot {
        if from_handles.generation != to_handles.generation
            || !tg.slot_is_current(&from_handles.slot, from_handles.generation)
        {
            return Err(UiError::new(
                "ACCOUNT_GONE",
                "account slot changed during forward",
            ));
        }
        return Box::pin(forward(
            tg,
            Some(&from_handles.slot),
            from_peer_id,
            ids,
            to_peer_id,
            drop_author,
            false,
            topic_id,
        ))
        .await;
    }
    let capped = &ids[..ids.len().min(50)];
    let source = resolve_peer(&from_handles, from_peer_id).await?;
    let destination = resolve_peer(&to_handles, to_peer_id).await?;
    let allow_ttl = tg.settings.privacy_for(&from_handles.slot).save_ttl;
    let disable_link_previews = tg.settings.snapshot().disable_link_previews;

    let mut source_messages = Vec::new();
    for chunk in capped.chunks(100) {
        match from_handles.client.get_messages_by_id(source, chunk).await {
            Ok(list) => source_messages.extend(list),
            Err(err) => return Err(UiError::from(err)),
        }
    }
    ensure_copy_resend_unprotected(&from_handles, source, from_peer_id, capped, &source_messages)
        .await?;
    let mut rows = Vec::new();
    let mut forwarded_source_ids = Vec::new();
    let mut first_error: Option<UiError> = None;
    for message in source_messages.into_iter().flatten() {
        match copy_resend_one(
            tg,
            &from_handles,
            &to_handles,
            &message,
            to_peer_id,
            destination,
            allow_ttl,
            topic_id,
            disable_link_previews,
            false,
        )
        .await
        {
            Ok(CopyPlan::Row(row)) => {
                schedule_send_offline(tg, &to_handles);
                forwarded_source_ids.push(message.id());
                rows.push(*row);
            }
            Ok(CopyPlan::Unsupported) => {}
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
    }
    if rows.is_empty() {
        if let Some(err) = first_error {
            return Err(err);
        }
        return Err(UiError::new(
            "FORWARD_UNSUPPORTED",
            "выбранные сообщения нельзя переслать на другой аккаунт",
        ));
    }
    let skipped = ids.len().saturating_sub(rows.len()) as u32;
    crate::chats::maybe_mark_read_after_send(
        tg,
        &to_handles,
        to_peer_id,
        topic_id,
        rows.last().map(|r| r.id),
        false,
    )
    .await;
    Ok(ForwardResult {
        rows,
        skipped,
        forwarded_source_ids,
        partial_error: first_error.map(|e| e.message),
    })
}

/// Parses duration in seconds from an MP4 `mvhd` box (clamped to 1.0..=60.0)
/// using bounded seeking reads without loading the whole file into memory.
fn parse_mp4_duration_secs(path: &std::path::Path) -> f64 {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut file) = std::fs::File::open(path) else {
        return 1.0;
    };
    let Ok(file_len) = file.metadata().map(|m| m.len()) else {
        return 1.0;
    };
    let mut pos = 0u64;
    let mut hdr = [0u8; 8];
    while pos.saturating_add(8) <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() || file.read_exact(&mut hdr).is_err() {
            break;
        }
        let raw_size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let kind = &hdr[4..8];
        let (box_size, header_len) = if raw_size == 1 {
            let mut ext = [0u8; 8];
            if file.read_exact(&mut ext).is_err() {
                break;
            }
            (u64::from_be_bytes(ext), 16u64)
        } else if raw_size == 0 {
            (file_len.saturating_sub(pos), 8u64)
        } else {
            (raw_size, 8u64)
        };
        if box_size < header_len {
            break;
        }
        if kind == b"moov" {
            let moov_end = pos.saturating_add(box_size).min(file_len);
            let mut sub_pos = pos.saturating_add(header_len);
            while sub_pos.saturating_add(8) <= moov_end {
                if file.seek(SeekFrom::Start(sub_pos)).is_err() || file.read_exact(&mut hdr).is_err() {
                    break;
                }
                let sub_size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
                let sub_kind = &hdr[4..8];
                if sub_size < 8 {
                    break;
                }
                if sub_kind == b"mvhd" && sub_size <= 256 {
                    let payload_len = (sub_size - 8) as usize;
                    let mut buf = vec![0u8; payload_len];
                    if file.read_exact(&mut buf).is_ok() && !buf.is_empty() {
                        let version = buf[0];
                        if version == 0 && buf.len() >= 20 {
                            let timescale = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
                            let duration = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
                            if timescale > 0 {
                                return (f64::from(duration) / f64::from(timescale)).clamp(1.0, 60.0);
                            }
                        } else if version == 1 && buf.len() >= 32 {
                            let timescale = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
                            let duration = u64::from_be_bytes([
                                buf[24], buf[25], buf[26], buf[27], buf[28], buf[29], buf[30], buf[31],
                            ]);
                            if timescale > 0 {
                                return (duration as f64 / f64::from(timescale)).clamp(1.0, 60.0);
                            }
                        }
                    }
                    break;
                }
                sub_pos = sub_pos.saturating_add(sub_size);
            }
            break;
        }
        pos = pos.saturating_add(box_size);
    }
    1.0
}

trait SupervisedChild {
    fn poll_exit(&mut self) -> std::io::Result<Option<bool>>;
    fn terminate(&mut self) -> std::io::Result<()>;
    fn reap(&mut self) -> std::io::Result<()>;
}

impl SupervisedChild for std::process::Child {
    fn poll_exit(&mut self) -> std::io::Result<Option<bool>> {
        self.try_wait().map(|opt| opt.map(|s| s.success()))
    }

    fn terminate(&mut self) -> std::io::Result<()> {
        self.kill()
    }

    fn reap(&mut self) -> std::io::Result<()> {
        self.wait().map(|_| ())
    }
}

async fn supervise_round_video_launch<F, C, G>(
    launch: F,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
) -> Result<G, UiError>
where
    F: FnOnce() -> Result<(C, G), UiError> + Send + 'static,
    C: SupervisedChild + Send + 'static,
    G: Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<G, UiError>>();
    let _supervisor = tokio::task::spawn_blocking(move || {
        if tx.is_closed() {
            return;
        }
        let (mut child, guard) = match launch() {
            Ok(pair) => pair,
            Err(err) => {
                let _ = tx.send(Err(err));
                return;
            }
        };
        let deadline = std::time::Instant::now() + timeout;
        let finish_cleanup = |child: &mut C, guard: G| {
            let _ = child.terminate();
            let _ = child.reap();
            drop(guard);
        };
        loop {
            if tx.is_closed() {
                finish_cleanup(&mut child, guard);
                return;
            }
            match child.poll_exit() {
                Ok(Some(true)) => {
                    if let Err(Ok(returned_guard)) = tx.send(Ok(guard)) {
                        drop(returned_guard);
                    }
                    return;
                }
                Ok(Some(false)) => {
                    let _ = tx.send(Err(UiError::new(
                        "FFMPEG_FAILED",
                        "ffmpeg не смог сконвертировать видео в кружок",
                    )));
                    drop(guard);
                    return;
                }
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let kill_res = child.terminate();
                        let _ = tx.send(Err(UiError::new(
                            "FFMPEG_TIMEOUT",
                            "превышен лимит времени конвертации видео (90 сек)",
                        )));
                        if kill_res.is_err() {
                            let _ = child.terminate();
                        }
                        let _ = child.reap();
                        drop(guard);
                        return;
                    }
                    std::thread::sleep(poll_interval);
                }
                Err(err) => {
                    let _ = tx.send(Err(UiError::new("FFMPEG_FAILED", err.to_string())));
                    finish_cleanup(&mut child, guard);
                    return;
                }
            }
        }
    });
    rx.await
        .map_err(|_| UiError::new("FFMPEG_FAILED", "процесс конвертации неожиданно завершился"))?
}

#[cfg(test)]
async fn supervise_round_video_child<C, G>(
    child: C,
    guard: G,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
) -> Result<G, UiError>
where
    C: SupervisedChild + Send + 'static,
    G: Send + 'static,
{
    supervise_round_video_launch(move || Ok((child, guard)), timeout, poll_interval).await
}

/// Converts a Telegram video message (resolved safely from Kyus's own cache via
/// `chats::message_file`, never trusting arbitrary IPC paths) to a 480x480 square
/// H.264/AAC video note using system `ffmpeg` on PATH with strict `-protocol_whitelist file`
/// and a 90-second kill-on-timeout guard.
fn reject_unc_path(raw: &str) -> Result<(), UiError> {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("\\\\?\\unc\\")
        || lower.starts_with("\\\\.\\unc\\")
        || lower.starts_with("//")
        || (lower.starts_with("\\\\") && !lower.starts_with("\\\\?\\"))
    {
        return Err(UiError::new("INVALID_PATH", "сетевые пути UNC запрещены"));
    }
    Ok(())
}

pub async fn send_video_as_round(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    source_peer_id: i64,
    source_message_id: i32,
    reply_to: Option<i32>,
    silent: bool,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = handles_for_action(tg, slot).await?;
    let resolved_path = crate::chats::message_file(
        tg,
        Some(&handles.slot),
        source_peer_id,
        source_message_id,
        |_| {},
    )
    .await?;
    // Reject UNC paths and symlinks/reparse points BEFORE canonicalize() so Windows
    // never initiates an SMB/NTLM handshake to `\\attacker\share` during resolution.
    // Metadata and canonicalization can block on slow or remote filesystems, so keep
    // the whole validation sequence off Tokio's async workers.
    let (src, src_str) = tauri::async_runtime::spawn_blocking(move || {
        reject_unc_path(&resolved_path)?;
        if std::fs::symlink_metadata(&resolved_path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(UiError::new("INVALID_PATH", "символические ссылки запрещены"));
        }
        let src = std::fs::canonicalize(&resolved_path)
            .map_err(|_| UiError::new("FILE_NOT_FOUND", "исходный видеофайл не найден"))?;
        let src_str = src.to_string_lossy().into_owned();
        // Re-check after canonicalize() in case an ancestor junction pointed to a UNC share.
        reject_unc_path(&src_str)?;
        let meta = std::fs::metadata(&src)
            .map_err(|_| UiError::new("FILE_NOT_FOUND", "исходный видеофайл не найден"))?;
        if !meta.is_file() || meta.len() == 0 {
            return Err(UiError::new("FILE_EMPTY", "видеофайл пуст"));
        }
        if meta.len() > 200 * 1024 * 1024 {
            return Err(UiError::new("FILE_TOO_BIG", "видеофайл превышает 200 МБ"));
        }
        Ok((src, src_str))
    })
    .await
    .map_err(UiError::internal)??;

    let peer = resolve_peer(&handles, peer_id).await?;

    // Strip Windows extended verbatim prefix for ffmpeg `file:` URI compatibility.
    let clean_src = src_str.strip_prefix("\\\\?\\").unwrap_or(&src_str).to_owned();
fn resolve_safe_ffmpeg_path() -> Result<std::path::PathBuf, UiError> {
    let bin_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let cwd_canon = std::env::current_dir()
        .ok()
        .and_then(|d| std::fs::canonicalize(d).ok());
    let Some(path_var) = std::env::var_os("PATH") else {
        return Err(UiError::new("FFMPEG_NOT_FOUND", "ffmpeg не найден в PATH"));
    };
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        if dir.to_str().is_some_and(|s| reject_unc_path(s).is_err()) {
            continue;
        }
        if let (Some(cwd), Ok(dir_c)) = (cwd_canon.as_ref(), std::fs::canonicalize(&dir)) {
            if &dir_c == cwd {
                continue;
            }
        }
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(UiError::new(
        "FFMPEG_NOT_FOUND",
        "ffmpeg не найден в доверенных системных каталогах PATH",
    ))
}

    let ffmpeg_input = format!("file:{clean_src}");

    let guard = supervise_round_video_launch(
        move || {
            use std::io::Read;
            use std::process::{Command, Stdio};

            let mut header = [0u8; 12];
            std::fs::File::open(&src)
                .and_then(|mut file| file.read_exact(&mut header))
                .map_err(|err| UiError::new("FFMPEG_FAILED", err.to_string()))?;
            let demuxer = round_video_demuxer(&header)
                .ok_or_else(|| UiError::new("FFMPEG_FAILED", "неподдерживаемый видеоконтейнер"))?;
            let guard = RoundVideoTemp::create()?;

            let ffmpeg_bin = resolve_safe_ffmpeg_path()?;
            let mut cmd = Command::new(ffmpeg_bin);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .args([
                    "-nostdin",
                    "-n",
                    "-v",
                    "error",
                    "-protocol_whitelist",
                    "file",
                    "-f",
                    demuxer,
                    "-i",
                    &ffmpeg_input,
                    "-t",
                    "60",
                    "-vf",
                    "crop='min(iw,ih)':'min(iw,ih)',scale=480:480,format=yuv420p",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "26",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "96k",
                    "-movflags",
                    "+faststart",
                ])
                .arg(&guard.path);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    return Err(UiError::new(
                        "FFMPEG_NOT_FOUND",
                        "ffmpeg не найден в PATH — установите ffmpeg для отправки видео как кружка",
                    ));
                }
                Err(err) => return Err(UiError::new("FFMPEG_FAILED", err.to_string())),
            };
            Ok((child, guard))
        },
        std::time::Duration::from_secs(90),
        std::time::Duration::from_millis(50),
    )
    .await?;

    let probe_path = guard.path.clone();
    let (size, duration_secs) = tauri::async_runtime::spawn_blocking(move || {
        let size = std::fs::metadata(&probe_path).map(|m| m.len()).unwrap_or(0);
        let duration = if size > 0 {
            parse_mp4_duration_secs(&probe_path)
        } else {
            1.0
        };
        (size, duration)
    })
    .await
    .map_err(UiError::internal)?;
    if size == 0 {
        return Err(UiError::new("FFMPEG_FAILED", "сконвертированный кружок пуст"));
    }

    let token = format!("round-{}", generate_random_id().unsigned_abs());
    let uploaded = upload_source(
        &handles,
        "video_note.mp4",
        &token,
        UploadSource::Staged { path: &guard.path, size },
        0,
    )
    .await?;
    // Delete temp file immediately after upload finishes, before SendMedia RPC.
    guard.remove().await;
    let attributes = vec![tl::enums::DocumentAttribute::Video(
        tl::types::DocumentAttributeVideo {
            round_message: true,
            supports_streaming: true,
            nosound: false,
            duration: duration_secs,
            w: 480,
            h: 480,
            preload_prefix_size: None,
            video_start_ts: None,
            video_codec: None,
        },
    )];
    let raw_media = raw_uploaded_document(uploaded, "video/mp4".to_owned(), attributes, false);
    let random_id = generate_random_id();
    let mut request = send_media_request(&peer, raw_media, random_id, topic_id, reply_to);
    request.silent = silent;
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(peer_id, random_id, String::new(), reply_to);
    pending.kind = "round".to_owned();
    pending.file_name = "video_note.mp4".to_owned();
    pending.file_size = size as i64;
    pending.playable = true;
    pending.duration = duration_secs.round() as i32;
    pending.image_w = 480;
    pending.image_h = 480;
    let input = grammers_client::message::InputMessage::new().reply_to(reply_to.or(topic_id));
    let row = resolve_single_message(
        &handles, peer, false, random_id, response, input, pending,
    )
    .await;
    cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
    crate::chats::maybe_mark_read_after_send(
        tg,
        &handles,
        peer_id,
        topic_id,
        Some(row.id),
        reply_to.is_some(),
    )
    .await;
    Ok(row)
}

/// Re-sends selected messages into the same chat as fresh authorless copies.
/// Strictly refuses `noforwards` / export-protected messages or chats.
pub async fn repeat_as_copy(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    ids: &[i32],
    topic_id: Option<i32>,
) -> Result<ForwardResult, UiError> {
    if ids.is_empty() || ids.len() > 100 {
        return Err(UiError::new(
            "BAD_REQUEST",
            "Select between 1 and 100 messages to copy",
        ));
    }
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    Box::pin(copy_resend(tg, &handles, peer, ids, peer_id, peer, topic_id, false)).await
}

async fn ensure_copy_resend_unprotected(
    handles: &crate::tg::Handles,
    peer: PeerRef,
    peer_id: i64,
    ids: &[i32],
    fetched: &[Option<Message>],
) -> Result<(), UiError> {
    chats::check_cached_export_denials_async(&handles.db, peer_id, ids.to_vec()).await?;
    // Fail closed against Layer 233 DM and min-channel export protection.
    match chats::live_peer_export_protection(handles, peer).await? {
        Some(false) => {}
        Some(true) => {
            return Err(UiError::new(
                "MEDIA_PROTECTED",
                "Protected chats do not allow repeating messages as a copy",
            ));
        }
        None => {
            return Err(UiError::new(
                "MEDIA_PROTECTION_UNKNOWN",
                "Could not verify chat export protection policy",
            ));
        }
    }
    for msg in fetched.iter().flatten() {
        if chats::raw_message_export_protection(&msg.raw) != Some(false) {
            return Err(UiError::new(
                "MEDIA_PROTECTED",
                "Protected messages cannot be copied",
            ));
        }
    }
    Ok(())
}

/// Synced Telegram cloud draft entry.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDraft {
    pub peer_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<i32>,
    pub text: String,
    pub date: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<i32>,
    pub no_webpage: bool,
}

/// Saves (or clears, when `text` is empty) a Telegram cloud draft via Layer 233
/// `messages.saveDraft`, honoring `ghost_online` via `schedule_send_offline`.
pub async fn save_cloud_draft(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    topic_id: Option<i32>,
    text: &str,
    reply_to_id: Option<i32>,
    no_webpage: bool,
) -> Result<(), UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let trimmed = text.trim();
    let (message, entities) = if trimmed.is_empty() {
        (String::new(), None)
    } else {
        let (plain, parsed) = crate::markup::parse(text);
        let entities = (!parsed.is_empty()).then_some(parsed);
        (plain, entities)
    };
    let reply_to = crate::forum::topic_reply_to(topic_id, reply_to_id);
    crate::download::timed(
        "save cloud draft",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::messages::SaveDraft {
                    no_webpage,
                    invert_media: false,
                    reply_to,
                    peer: (&peer).into(),
                    message,
                    entities,
                    media: None,
                    effect: None,
                    suggested_post: None,
                    rich_message: None,
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    schedule_send_offline(tg, &handles);
    Ok(())
}

/// Fetches all non-empty server cloud drafts across dialogs via `messages.getAllDrafts`.
pub async fn get_cloud_drafts(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<Vec<CloudDraft>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let response = crate::download::timed(
        "get cloud drafts",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::messages::GetAllDrafts {})
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let mut drafts = Vec::new();
    for upd in vote_response_updates(response) {
        if let tl::enums::Update::DraftMessage(dm) = upd {
            if dm.saved_peer_id.is_some() {
                continue;
            }
            if let tl::enums::DraftMessage::Message(d) = dm.draft {
                if d.message.trim().is_empty() {
                    continue;
                }
                let reply_to_id = match d.reply_to {
                    Some(tl::enums::InputReplyTo::Message(r))
                        if dm.top_msg_id != Some(r.reply_to_msg_id) =>
                    {
                        Some(r.reply_to_msg_id)
                    }
                    _ => None,
                };
                drafts.push(CloudDraft {
                    peer_id: chats::dialog_id(grammers_session::types::PeerId::from(dm.peer)),
                    topic_id: dm.top_msg_id,
                    text: d.message,
                    date: d.date,
                    reply_to_id,
                    no_webpage: d.no_webpage,
                });
            }
        }
    }
    Ok(drafts)
}

/// Similar public channel returned by `channels.getChannelRecommendations`.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendedChannel {
    pub id: i64,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub photo_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participants_count: Option<i32>,
}

/// Lists Telegram-recommended channels similar to `peer_id` (or general ones when `None`).
pub async fn channel_recommendations(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: Option<i64>,
) -> Result<Vec<RecommendedChannel>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let channel = match peer_id {
        Some(id) => {
            let peer = resolve_peer(&handles, id).await?;
            match tl::enums::InputPeer::from(&peer) {
                tl::enums::InputPeer::Channel(ch) => Some(tl::enums::InputChannel::Channel(
                    tl::types::InputChannel {
                        channel_id: ch.channel_id,
                        access_hash: ch.access_hash,
                    },
                )),
                _ => {
                    return Err(UiError::new(
                        "BAD_REQUEST",
                        "Recommendations require a channel peer",
                    ));
                }
            }
        }
        None => None,
    };
    let response = crate::download::timed(
        "channel recommendations",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::channels::GetChannelRecommendations { channel })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let chats_vec = match response {
        tl::enums::messages::Chats::Chats(c) => c.chats,
        tl::enums::messages::Chats::Slice(c) => c.chats,
    };
    let peer_infos: Vec<grammers_session::types::PeerInfo> = chats_vec
        .iter()
        .cloned()
        .map(grammers_session::types::PeerInfo::from)
        .collect();
    if !peer_infos.is_empty() {
        let _ = grammers_session::Session::cache_peers(handles.session.as_ref(), peer_infos).await;
    }
    let mut out = Vec::new();
    for chat in chats_vec {
        if let tl::enums::Chat::Channel(ch) = chat {
            let Some(pid) = grammers_session::types::PeerId::channel(ch.id) else {
                continue;
            };
            let photo_id = match ch.photo {
                tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id.to_string()),
                _ => None,
            };
            let username = ch
                .username
                .filter(|u| !u.is_empty())
                .or_else(|| {
                    ch.usernames.as_ref().and_then(|list| {
                        list.iter().find_map(|item| {
                            let tl::enums::Username::Username(u) = item;
                            u.active.then(|| u.username.clone())
                        })
                    })
                });
            out.push(RecommendedChannel {
                id: chats::dialog_id(pid),
                title: ch.title,
                username,
                photo_id,
                participants_count: ch.participants_count,
            });
        }
    }
    Ok(out)
}

async fn copy_resend(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    source: PeerRef,
    ids: &[i32],
    to_peer_id: i64,
    destination: PeerRef,
    topic_id: Option<i32>,
    drop_caption: bool,
) -> Result<ForwardResult, UiError> {
    let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
    let disable_link_previews = tg.settings.snapshot().disable_link_previews;
    // get_messages_by_id takes at most 100 ids per request; pace multi-chunk fetches.
    let mut source_messages = Vec::new();
    let total_fetch_chunks = ids.len().div_ceil(MAX_TG_BATCH_IDS);
    for (idx, chunk) in ids.chunks(MAX_TG_BATCH_IDS).enumerate() {
        match handles.client.get_messages_by_id(source, chunk).await {
            Ok(list) => source_messages.extend(list),
            Err(err) => return Err(UiError::from(err)),
        }
        if idx + 1 < total_fetch_chunks {
            tokio::time::sleep(std::time::Duration::from_millis(BATCH_PACE_MS)).await;
        }
    }
    ensure_copy_resend_unprotected(handles, source, to_peer_id, ids, &source_messages).await?;
    let mut rows = Vec::new();
    let mut forwarded_source_ids = Vec::new();
    let mut first_error: Option<UiError> = None;
    for message in source_messages.into_iter().flatten() {
        match copy_resend_one(
            tg,
            handles,
            handles,
            &message,
            to_peer_id,
            destination,
            allow_ttl,
            topic_id,
            disable_link_previews,
            drop_caption,
        )
        .await {
            Ok(CopyPlan::Row(row)) => {
                schedule_send_offline(tg, handles);
                forwarded_source_ids.push(message.id());
                rows.push(*row);
            }
            // Skipped kinds (polls, service, TTL media with saving off) are
            // reported by the caller as a row-count shortfall; a per-message
            // failure must not abort copies that already went out, or a retry
            // would duplicate them.
            Ok(CopyPlan::Unsupported) => {}
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
    }
    if rows.is_empty() {
        if let Some(err) = first_error {
            return Err(err);
        }
        return Err(UiError::new(
            "FORWARD_UNSUPPORTED",
            "the selected messages cannot be copied",
        ));
    }
    let skipped = ids.len().saturating_sub(rows.len()) as u32;
    crate::chats::maybe_mark_read_after_send(
        tg,
        handles,
        to_peer_id,
        topic_id,
        rows.last().map(|r| r.id),
        false,
    )
    .await;
    Ok(ForwardResult {
        rows,
        skipped,
        forwarded_source_ids,
        partial_error: first_error.map(|e| e.message),
    })
}

/// Download one source message (or none, for text) via `from_handles` and
/// re-send it to `destination` via `to_handles` as a new message.
async fn copy_resend_one(
    tg: &Telegram,
    from_handles: &crate::tg::Handles,
    to_handles: &crate::tg::Handles,
    message: &Message,
    to_peer_id: i64,
    destination: PeerRef,
    allow_ttl: bool,
    topic_id: Option<i32>,
    disable_link_previews: bool,
    drop_caption: bool,
) -> Result<CopyPlan, UiError> {
    let tl::enums::Message::Message(raw) = &message.raw else {
        // MessageEmpty / MessageService (pins, joins, calls) are not content.
        return Ok(CopyPlan::Unsupported);
    };
    if chats::raw_message_export_protection(&message.raw) != Some(false) {
        return Err(UiError::new(
            "MEDIA_PROTECTED",
            "Protected messages cannot be copied",
        ));
    }
    // A view-once item must not become a permanent message while the user's
    // "save disappearing media" switch is off.
    let ephemeral = message
        .media()
        .is_some_and(|media| crate::media::is_ephemeral(&media));
    if ephemeral && !allow_ttl {
        return Ok(CopyPlan::Unsupported);
    }
    let text = raw.message.clone();
    let entities: Vec<tl::enums::MessageEntity> = raw.entities.clone().unwrap_or_default();

    // A link preview is still an ordinary text message; the preview itself is
    // not copied (Telegram rebuilds it).
    let media = match raw.media.as_ref() {
        None | Some(tl::enums::MessageMedia::WebPage(_)) => None,
        Some(tl::enums::MessageMedia::Photo(photo)) => {
            let Some(media) = message.media() else {
                return Ok(CopyPlan::Unsupported);
            };
            Some(MediaCopy::Photo {
                media,
                spoiler: photo.spoiler,
            })
        }
        Some(tl::enums::MessageMedia::Document(doc)) => {
            let Some(tl::enums::Document::Document(document)) = doc.document.as_ref() else {
                return Ok(CopyPlan::Unsupported);
            };
            // Re-use the source's own attributes (minus the filename, which the
            // upload helper derives from the uploaded name) so voice/round/
            // sticker/audio identity survives the re-upload.
            let attributes: Vec<tl::enums::DocumentAttribute> = document
                .attributes
                .iter()
                .filter(|attribute| !matches!(attribute, tl::enums::DocumentAttribute::Filename(_)))
                .cloned()
                .collect();
            let Some(media) = message.media() else {
                return Ok(CopyPlan::Unsupported);
            };
            Some(MediaCopy::Document {
                media,
                mime: document.mime_type.clone(),
                attributes,
                spoiler: doc.spoiler,
            })
        }
        // Polls, locations, contacts, dice, games: no re-sendable media.
        _ => return Ok(CopyPlan::Unsupported),
    };

    let Some(media) = media else {
        return send_text_copy(
            tg,
            from_handles,
            to_handles,
            destination,
            to_peer_id,
            text,
            entities,
            topic_id,
            disable_link_previews,
        )
        .await;
    };
    let info = crate::media::describe_with(message, allow_ttl);
    let kind = info.kind;
    if media.size().map(|size| size as u64).unwrap_or(0) > MAX_SEND_BYTES {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    let ext = info.file_ext.unwrap_or("bin");
    let guard = TempFileGuard {
        path: copy_temp_path(i64::from(raw.id), ext),
        armed: true,
    };
    let downloaded = match &media {
        MediaCopy::Photo { media: inner, .. } | MediaCopy::Document { media: inner, .. } => {
            crate::chats::download_to(from_handles.media_client(), inner, &guard.path, |_| {}, None).await
        }
    };
    downloaded?;
    let size = tokio::fs::metadata(&guard.path)
        .await
        .map(|meta| meta.len())
        .unwrap_or(0);
    if size == 0 {
        return Err(UiError::new("FILE_EMPTY", "the media could not be downloaded"));
    }
    let name = if info.file_name.is_empty() {
        format!("file.{ext}")
    } else {
        info.file_name.clone()
    };
    let token = format!("copy-{}-{}", raw.id, generate_random_id());
    let uploaded = upload_source(
        to_handles,
        &name,
        &token,
        UploadSource::Staged { path: &guard.path, size },
        0,
    )
    .await?;
    guard.remove().await;
    let raw_media = match media {
        MediaCopy::Photo { spoiler, .. } => raw_uploaded_photo(uploaded, spoiler),
        MediaCopy::Document {
            mime,
            attributes,
            spoiler,
            ..
        } => raw_uploaded_document(uploaded, mime, attributes, spoiler),
    };
    let (cap_text, cap_entities) = if drop_caption {
        (String::new(), Vec::new())
    } else {
        (text, entities)
    };
    let random_id = generate_random_id();
    let mut request = send_media_request(&destination, raw_media, random_id, topic_id, None);
    request.message = cap_text;
    request.entities = (!cap_entities.is_empty()).then_some(cap_entities);
    tg.ensure_send_current(from_handles)?;
    tg.ensure_send_current(to_handles)?;
    if ephemeral && !tg.settings.privacy_for(&from_handles.slot).save_ttl {
        return Ok(CopyPlan::Unsupported);
    }
    let response = to_handles.client.invoke(&request).await.map_err(UiError::from)?;
    let cap_text = request.message;
    let cap_entities = request.entities.unwrap_or_default();
    let (image_w, image_h) = info
        .image
        .as_ref()
        .map_or((0, 0), |image| (image.width, image.height));
    let mut pending = accepted_pending_row(to_peer_id, random_id, cap_text.clone(), None);
    pending.kind = kind.to_owned();
    pending.image_w = image_w;
    pending.image_h = image_h;
    pending.file_name = info.file_name.clone();
    pending.file_size = info.file_size;
    pending.playable = info.file_ext.is_some();
    pending.duration = info.duration;
    pending.entities = chats::entities(&cap_entities);
    let input = grammers_client::message::InputMessage::new()
        .text(cap_text)
        .fmt_entities(cap_entities);
    let row = resolve_single_message(
        to_handles, destination, false, random_id, response, input, pending,
    )
    .await;
    cache_sent_rows(to_handles, std::slice::from_ref(&row)).await;
    Ok(CopyPlan::Row(Box::new(row)))
}

/// Which preserved file a copy needs, plus what makes it a document.
enum MediaCopy {
    Photo {
        media: grammers_client::media::Media,
        spoiler: bool,
    },
    Document {
        media: grammers_client::media::Media,
        mime: String,
        attributes: Vec<tl::enums::DocumentAttribute>,
        spoiler: bool,
    },
}

impl MediaCopy {
    fn size(&self) -> Option<usize> {
        match self {
            MediaCopy::Photo { media, .. } | MediaCopy::Document { media, .. } => media.size(),
        }
    }
}

/// A text-only copy: the exact text and entities, no forward header.
async fn send_text_copy(
    tg: &Telegram,
    from_handles: &crate::tg::Handles,
    handles: &crate::tg::Handles,
    destination: PeerRef,
    to_peer_id: i64,
    text: String,
    entities: Vec<tl::enums::MessageEntity>,
    topic_id: Option<i32>,
    disable_link_previews: bool,
) -> Result<CopyPlan, UiError> {
    let random_id = generate_random_id();
    let request = tl::functions::messages::SendMessage {
        no_webpage: disable_link_previews,
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&destination).into(),
        reply_to: crate::forum::topic_reply_to(topic_id, None),
        message: text.clone(),
        random_id,
        reply_markup: None,
        entities: (!entities.is_empty()).then_some(entities.clone()),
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
    tg.ensure_send_current(from_handles)?;
    tg.ensure_send_current(handles)?;
    let response = handles.client.invoke(&request).await.map_err(UiError::from)?;
    let pending = accepted_pending_row(to_peer_id, random_id, text.clone(), None);
    let input = grammers_client::message::InputMessage::new()
        .text(text)
        .fmt_entities(entities);
    let row = resolve_single_message(
        handles, destination, false, random_id, response, input, pending,
    )
    .await;
    cache_sent_rows(handles, std::slice::from_ref(&row)).await;
    Ok(CopyPlan::Row(Box::new(row)))
}

struct RoundVideoTemp {
    path: std::path::PathBuf,
    armed: bool,
}

impl RoundVideoTemp {
    fn create() -> Result<Self, UiError> {
        #[allow(unused_mut)]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        loop {
            let token = generate_random_id().unsigned_abs();
            let dir = std::env::temp_dir().join(format!("project_alpha-round-{token}"));
            match builder.create(&dir) {
                Ok(()) => {
                    return Ok(Self {
                        path: dir.join("video_note.mp4"),
                        armed: true,
                    });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(UiError::new("FFMPEG_FAILED", err.to_string())),
            }
        }
    }

    async fn remove(mut self) {
        let file_removed = tokio::fs::remove_file(&self.path).await.is_ok();
        let dir_removed = if let Some(dir) = self.path.parent() {
            tokio::fs::remove_dir(dir).await.is_ok()
        } else {
            true
        };
        if file_removed && dir_removed {
            self.armed = false;
        }
    }
}

impl Drop for RoundVideoTemp {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let path = self.path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = std::fs::remove_file(&path);
            if let Some(dir) = path.parent() {
                let _ = std::fs::remove_dir(dir);
            }
        });
    }
}

fn round_video_demuxer(header: &[u8; 12]) -> Option<&'static str> {
    if header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        Some("matroska")
    } else if &header[..4] == b"RIFF" && &header[8..] == b"AVI " {
        Some("avi")
    } else if matches!(
        &header[4..8],
        b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip"
    ) {
        Some("mov")
    } else {
        None
    }
}

/// A unique temp path for one downloaded copy.
fn copy_temp_path(id: i64, ext: &str) -> std::path::PathBuf {
    let token = generate_random_id().unsigned_abs();
    std::env::temp_dir().join(format!("project_alpha-copy-{id}-{token}.{ext}"))
}

/// Common defaults for media sends. The caller owns the id across retries.
pub(crate) fn send_media_request(
    destination: &PeerRef,
    media: tl::enums::InputMedia,
    random_id: i64,
    topic_id: Option<i32>,
    reply_to: Option<i32>,
) -> tl::functions::messages::SendMedia {
    tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: destination.into(),
        reply_to: crate::forum::topic_reply_to(topic_id, reply_to),
        media,
        message: String::new(),
        random_id,
        reply_markup: None,
        entities: None,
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
    }
}

/// Same scheme as grammers' private random-id generator: a nanosecond stamp
/// bumped per ID, unique enough for the server's random_id echo.
pub(crate) fn generate_random_id() -> i64 {
    use std::sync::LazyLock;
    use std::sync::atomic::{AtomicI64, Ordering};

    static NEXT: LazyLock<AtomicI64> = LazyLock::new(|| {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as i64)
            .unwrap_or(1);
        AtomicI64::new(now)
    });
    NEXT.fetch_add(1, Ordering::SeqCst)
}

pub(crate) fn generate_random_ids(count: usize) -> Vec<i64> {
    (0..count).map(|_| generate_random_id()).collect()
}

/// Fetches concrete rows only when the accepted response supplied real IDs.
/// Fetching is an echo-repair optimization, not a second send: once the send
/// RPC succeeded, a fetch failure becomes accepted-pending instead of a
/// retryable send error.
async fn fetch_message_rows(
    handles: &crate::tg::Handles,
    destination: PeerRef,
    ids: &[i32],
    peer_id: i64,
) -> Vec<MessageRow> {
    if ids.is_empty() {
        return Vec::new();
    }
    match handles.client.get_messages_by_id(destination, ids).await {
        Ok(messages) => messages
            .into_iter()
            .flatten()
            .filter(|message| message.id() > 0)
            .map(|message| chats::message_row(&message, peer_id))
            .collect(),
        Err(err) => {
            tracing::warn!("sent message echo fetch failed; rows arrive via updates: {err}");
            Vec::new()
        }
    }
}

/// Resolves one accepted SendMedia response without a fallible post-send
/// step. Only the initial RPC can return an error to the caller.
pub(crate) async fn resolve_single_message(
    handles: &crate::tg::Handles,
    peer: PeerRef,
    scheduled: bool,
    random_id: i64,
    response: tl::enums::Updates,
    input: grammers_client::message::InputMessage,
    pending: MessageRow,
) -> MessageRow {
    let peer_id = pending.peer_id;
    match classify_send_response(response, &[random_id], peer_id, scheduled) {
        SendEcho::Short(short) => {
            let message = Message::from_raw_short_updates(&handles.client, *short, input, peer);
            chats::message_row(&message, peer_id)
        }
        SendEcho::Ids(ids) => {
            let mut rows = fetch_message_rows(handles, peer, &ids, peer_id).await;
            if rows.len() == 1 {
                rows.remove(0)
            } else {
                if !rows.is_empty() {
                    tracing::warn!("single send returned several echoes; using the update stream");
                }
                pending
            }
        }
        SendEcho::Pending if scheduled => pending,
        SendEcho::Pending => {
            tracing::warn!("send accepted without a message echo; using a local pending row");
            pending
        }
    }
}

/// Votes in a poll. `options` are the base64 option bytes the payload
/// carries (one for single choice, several for multiple choice). The
/// response updates go through the live-update path, so the results land
/// in the cache and the window exactly like a server push.
pub async fn send_vote(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    message_id: i32,
    options: Vec<String>,
) -> Result<(), UiError> {
    use base64::Engine as _;
    let handles = tg.handles_for(slot).await?;
    let ui = handles.ui.clone();
    let self_id = handles.self_id;
    let peer = resolve_peer(&handles, peer_id).await?;
    let options = options
        .iter()
        .map(|option| base64::engine::general_purpose::STANDARD.decode(option))
        .collect::<Result<Vec<Vec<u8>>, _>>()
        .map_err(|_| UiError::new("VOTE_INVALID", "the poll option is not valid base64"))?;

    let request = tl::functions::messages::SendVote {
        peer: (&peer).into(),
        msg_id: message_id,
        options,
    };
    invoke_accepted_vote(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
        |updates| {
            crate::updates::apply_raw_updates(&handles.db, &ui, &tg.settings, self_id, updates);
        },
    )
    .await?;
    // The echo may carry read-inbox updates: keep the tray in step without
    // waiting for the next stream event.
    tg.recompute_unread();
    Ok(())
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BotCallbackAnswer {
    pub message: Option<String>,
    pub alert: bool,
    pub url: Option<String>,
}

/// Triggers an inline bot button callback query and returns its toast/alert/url payload.
pub async fn bot_callback_answer(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    data_b64: &str,
) -> Result<BotCallbackAnswer, UiError> {
    use base64::Engine as _;
    if data_b64.len() > 512 {
        return Err(UiError::new("BAD_REQUEST", "callback button payload is too large"));
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|_| UiError::new("BAD_REQUEST", "invalid callback button payload"))?;
    if data.len() > 256 {
        return Err(UiError::new("BAD_REQUEST", "callback button payload is too large"));
    }
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::GetBotCallbackAnswer {
        game: false,
        peer: (&peer).into(),
        msg_id: message_id,
        data: Some(data),
        password: None,
    };
    let tl::enums::messages::BotCallbackAnswer::Answer(answer) = crate::download::timed(
        "bot callback",
        crate::download::METADATA_TIMEOUT,
        async { Ok(handles.client.invoke(&request).await?) },
    )
    .await?;
    Ok(BotCallbackAnswer {
        message: answer.message.filter(|s| !s.is_empty()),
        alert: answer.alert,
        url: answer.url.filter(|s| !s.is_empty()),
    })
}

pub(crate) fn validate_poll_input(
    question: &str,
    options: &[String],
    quiz: bool,
    correct_option: Option<usize>,
) -> Result<(String, Vec<String>, Option<i32>), UiError> {
    if options.len() > 32 {
        return Err(UiError::new("POLL_INVALID", "too many poll options"));
    }
    let clean_q = question.trim().to_owned();
    let q_len = clean_q.encode_utf16().count();
    if q_len == 0 || q_len > 300 {
        return Err(UiError::new(
            "POLL_INVALID",
            "poll question must be between 1 and 300 characters",
        ));
    }
    let clean_opts: Vec<String> = options
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    if clean_opts.len() < 2 || clean_opts.len() > 10 {
        return Err(UiError::new(
            "POLL_INVALID",
            "poll must have between 2 and 10 non-empty options",
        ));
    }
    for opt in &clean_opts {
        let len = opt.encode_utf16().count();
        if len == 0 || len > 100 {
            return Err(UiError::new(
                "POLL_INVALID",
                "poll option must be between 1 and 100 characters",
            ));
        }
    }
    let mapped_correct = if quiz {
        let Some(idx) = correct_option else {
            return Err(UiError::new("POLL_INVALID", "quiz requires a correct option"));
        };
        if idx >= options.len() {
            return Err(UiError::new(
                "POLL_INVALID",
                "correct quiz option index out of range",
            ));
        }
        if options[idx].trim().is_empty() {
            return Err(UiError::new(
                "POLL_INVALID",
                "correct quiz option cannot be empty",
            ));
        }
        let remapped = options[..idx]
            .iter()
            .filter(|s| !s.trim().is_empty())
            .count();
        Some(remapped as i32)
    } else {
        None
    };
    Ok((clean_q, clean_opts, mapped_correct))
}

#[allow(clippy::too_many_arguments)]
pub async fn send_poll(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    question: String,
    options: Vec<String>,
    anonymous: bool,
    multiple_choice: bool,
    quiz: bool,
    correct_option: Option<usize>,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let (clean_q, clean_opts, mapped_correct) =
        validate_poll_input(&question, &options, quiz, correct_option)?;
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let answers = clean_opts
        .into_iter()
        .map(|opt| {
            tl::enums::PollAnswer::InputPollAnswer(tl::types::InputPollAnswer {
                text: tl::enums::TextWithEntities::Entities(tl::types::TextWithEntities {
                    text: opt,
                    entities: Vec::new(),
                }),
                media: None,
            })
        })
        .collect();
    let random_id = generate_random_id();
    let poll = tl::types::Poll {
        id: random_id,
        closed: false,
        public_voters: !anonymous,
        multiple_choice: !quiz && multiple_choice,
        quiz,
        open_answers: false,
        revoting_disabled: false,
        shuffle_answers: false,
        hide_results_until_close: false,
        creator: true,
        subscribers_only: false,
        question: tl::enums::TextWithEntities::Entities(tl::types::TextWithEntities {
            text: clean_q.clone(),
            entities: Vec::new(),
        }),
        answers,
        close_period: None,
        close_date: None,
        countries_iso2: None,
        hash: 0,
    };
    let media: tl::enums::InputMedia = tl::types::InputMediaPoll {
        poll: tl::enums::Poll::Poll(poll),
        correct_answers: mapped_correct.map(|idx| vec![idx]),
        attached_media: None,
        solution: None,
        solution_entities: None,
        solution_media: None,
    }
    .into();
    let request = send_media_request(&peer, media, random_id, topic_id, reply_to);
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(peer_id, random_id, clean_q, reply_to);
    pending.kind = "poll".to_owned();
    let input = grammers_client::message::InputMessage::new().reply_to(reply_to);
    let row = resolve_single_message(&handles, peer, false, random_id, response, input, pending).await;
    cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
    crate::chats::maybe_mark_read_after_send(
        tg,
        &handles,
        peer_id,
        topic_id,
        Some(row.id),
        reply_to.is_some(),
    )
    .await;
    Ok(row)
}

/// One row of the contacts list.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Contact {
    /// Also the ID of the private chat with them.
    pub id: i64,
    pub title: String,
    pub photo_id: Option<String>,
    pub presence: Option<cache::Presence>,
    /// Phone number when Telegram exposes it on the contact (#023).
    pub phone: Option<String>,
    /// Primary username (or first active alias) when present (#023).
    pub username: Option<String>,
}

fn extract_user_username(user: &tl::types::User) -> Option<String> {
    user.username
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            user.usernames.as_ref().and_then(|list| {
                list.iter().find_map(|item| {
                    let tl::enums::Username::Username(un) = item;
                    let trimmed = un.username.trim();
                    (un.active && !trimmed.is_empty()).then(|| trimmed.to_owned())
                })
            })
        })
}

/// The user's contacts, online ones first, then by name. Their peers are
/// remembered in the session so a chat with any of them can be opened even
/// when there is no conversation yet.
pub async fn contacts(tg: &Telegram, slot: Option<&str>) -> Result<Vec<Contact>, UiError> {
    use grammers_session::Session;
    use grammers_session::types::{PeerId, PeerInfo};

    let handles = handles_for_action(tg, slot).await?;
    let request = tl::functions::contacts::GetContacts { hash: 0 };
    let tl::enums::contacts::Contacts::Contacts(found) = handles.client.invoke(&request).await?
    else {
        return Ok(Vec::new());
    };
    handles
        .session
        .cache_peers(found.users.iter().cloned().map(PeerInfo::from).collect())
        .await
        .map_err(UiError::internal)?;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    let mut list: Vec<Contact> = found
        .users
        .into_iter()
        .filter_map(|user| match user {
            tl::enums::User::User(user) if !user.is_self && !user.deleted => Some(user),
            _ => None,
        })
        .filter_map(|user| {
            let id = chats::dialog_id(PeerId::user(user.id)?);
            let title = [user.first_name.as_deref(), user.last_name.as_deref()]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let photo_id = match &user.photo {
                Some(tl::enums::UserProfilePhoto::Photo(photo)) => Some(photo.photo_id.to_string()),
                _ => None,
            };
            let presence = user.status.as_ref().map(chats::presence);
            let phone = user
                .phone
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_owned);
            let username = extract_user_username(&user);
            Some(Contact {
                id,
                title,
                photo_id,
                presence,
                phone,
                username,
            })
        })
        .collect();
    let online = |contact: &Contact| {
        contact
            .presence
            .as_ref()
            .is_some_and(|p| p.kind == "online" && p.at > now)
    };
    list.sort_by(|a, b| {
        online(b)
            .cmp(&online(a))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    Ok(list)
}

/// Largest file Telegram accepts from standard accounts (2 GiB; chunked
/// streaming keeps RAM bounded to a few 512 KB part buffers).
const MAX_SEND_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const BIG_FILE_THRESHOLD: u64 = 10 * 1024 * 1024;
const UPLOAD_PART_SIZE: usize = 512 * 1024;
const MAX_BIG_FILE_PARTS: i32 = 4096;

/// The non-staged raw-IPC fallback is a legacy path (the window always stages
/// large files in chunks); cap it so a caller cannot push a half-gigabyte body
/// whole into Rust memory.
pub const RAW_FALLBACK_CAP: usize = 8 * 1024 * 1024;

pub fn raw_body_within_cap(bytes: &[u8]) -> Result<(), UiError> {
    if bytes.len() > RAW_FALLBACK_CAP {
        return Err(UiError::new("RAW_BODY_TOO_BIG", "stage large files in chunks"));
    }
    Ok(())
}

/// Counts bytes as the uploader reads them, to report progress.
struct Counting<R> {
    inner: R,
    read: u64,
    reported: u64,
    report: Box<dyn Fn(u64) + Send>,
}

impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for Counting<R> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let poll = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        let now = buf.filled().len();
        if now > before {
            self.read += (now - before) as u64;
            // Every 256 KB is plenty for a smooth bar.
            if self.read - self.reported >= 256 * 1024 {
                self.reported = self.read;
                (self.report)(self.read);
            }
        }
        poll
    }
}

/// What the window asks for when sending a file.
pub struct OutgoingFile {
    pub peer_id: i64,
    pub name: String,
    pub caption: String,
    pub reply_to: Option<i32>,
    pub topic_id: Option<i32>,
    /// Send a picture compressed as a photo rather than as a file.
    pub as_photo: bool,
    pub spoiler: bool,
    /// Ties upload progress events to this file.
    pub token: String,
    /// For a video the window could read: seconds, width, height. With it
    /// the file is sent as a playable video rather than as a plain file.
    pub video: Option<(u64, i32, i32)>,
    pub silent: bool,
    pub schedule_date: Option<i32>,
}

impl OutgoingFile {
    fn uploaded_media(&self, uploaded: grammers_client::media::Uploaded) -> tl::enums::InputMedia {
        if self.as_photo {
            return raw_uploaded_photo(uploaded, self.spoiler);
        }
        let attributes = self.video.map(|(seconds, w, h)| {
            vec![grammers_client::media::Attribute::Video {
                round_message: false,
                supports_streaming: true,
                duration: std::time::Duration::from_secs(seconds),
                w,
                h,
            }.into()]
        }).unwrap_or_default();
        raw_uploaded_document(uploaded, mime_for_name(&self.name), attributes, self.spoiler)
    }
}

/// Uploads `bytes` and sends them as a photo or a document.
async fn send_file_inner(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    source: UploadSource<'_>,
    replay: Option<crate::outbox::Replay>,
    expected_generation: Option<u64>,
) -> Result<MessageRow, UiError> {
    crate::forum::validate_optional_topic(file.peer_id, file.topic_id)?;
    use grammers_client::message::InputMessage;

    let (caption, entities) = crate::markup::parse(file.caption.trim());
    if caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    schedule_staging_prune();
    let handles = tg.handles_for(slot).await?;
    if expected_generation.is_some_and(|generation| generation != handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while staging media"));
    }
    crate::outbox::check_replay(tg, &handles, replay)?;
    let schedule_date = crate::chats::validate_schedule_date(file.schedule_date)?;
    let peer = resolve_peer(&handles, file.peer_id).await?;
    tg.ensure_send_current(&handles)?;
    let size = source.size();
    let boost = tg.settings.snapshot().download_boost;
    let uploaded = upload_source(&handles, &file.name, &file.token, source, boost).await?;

    let raw_media = file.uploaded_media(uploaded);
    let message = InputMessage::new()
        .text(caption.clone())
        .fmt_entities(entities.clone())
        .reply_to(file.reply_to)
        .media(raw_media.clone());

    let schedule_date = crate::chats::validate_schedule_date(schedule_date)?;
    let random_id = replay.map_or_else(generate_random_id, |replay| replay.random_id);
    let mut request = send_media_request(&peer, raw_media, random_id, file.topic_id, file.reply_to);
    request.silent = file.silent;
    request.message = caption;
    request.entities = (!entities.is_empty()).then_some(entities);
    request.schedule_date = schedule_date;
    crate::outbox::check_replay(tg, &handles, replay)?;
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(file.peer_id, random_id, request.message, file.reply_to);
    pending.kind = if file.as_photo {
        "photo"
    } else if file.video.is_some() {
        "video"
    } else {
        "document"
    }
    .to_owned();
    pending.file_name = file.name;
    pending.file_size = size as i64;
    pending.playable = file.video.is_some();
    pending.media_spoiler = file.spoiler;
    if let Some((seconds, w, h)) = file.video {
        pending.duration = seconds.try_into().unwrap_or(i32::MAX);
        pending.image_w = w;
        pending.image_h = h;
    }
    let row = resolve_single_message(
        &handles,
        peer,
        schedule_date.is_some(),
        random_id,
        response,
        message,
        pending,
    )
    .await;
    if schedule_date.is_none() || row.id > 0 {
        cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
        crate::chats::maybe_mark_read_after_send(
            tg,
            &handles,
            file.peer_id,
            file.topic_id,
            Some(row.id),
            file.reply_to.is_some(),
        )
        .await;
    }
    Ok(row)
}

/// Sends a file from the raw IPC body (the bytes are already in memory).
pub async fn send_file(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    bytes: &[u8],
) -> Result<MessageRow, UiError> {
    send_file_inner(tg, slot, file, UploadSource::Bytes(bytes), None, None).await
}

/// Sends a file staged chunk-by-chunk to a temp file: `upload_stream` reads it
/// back in chunks, so a large file never sits whole in Rust memory.
pub async fn send_file_staged(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    path: &std::path::Path,
    size: u64,
    expected_generation: u64,
) -> Result<MessageRow, UiError> {
    send_file_inner(tg, slot, file, UploadSource::Staged { path, size }, None, Some(expected_generation)).await
}

pub(crate) async fn resend_staged_file(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    path: &std::path::Path,
    size: u64,
    replay: crate::outbox::Replay,
) -> Result<MessageRow, UiError> {
    send_file_inner(tg, slot, file, UploadSource::Staged { path, size }, Some(replay), None).await
}

/// Stream the source directly and report progress under `token`. Never copy the entire upload.
async fn upload<S: tokio::io::AsyncRead + Unpin>(
    handles: &crate::tg::Handles,
    name: &str,
    token: &str,
    inner: S,
    size: usize,
) -> Result<grammers_client::media::Uploaded, UiError> {
    if size == 0 {
        return Err(UiError::new("FILE_EMPTY", "the file is empty"));
    }
    if (size as u64) > MAX_SEND_BYTES {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    let ui = handles.ui.clone();
    let token = token.to_owned();
    let mut reader = Counting {
        inner,
        read: 0,
        reported: 0,
        report: Box::new(move |done| ui.upload_progress(&token, done)),
    };
    handles
        .media_client()
        .upload_stream(&mut reader, size, name.to_owned())
        .await
        .map_err(upload_stream_error)
}

fn upload_stream_error(error: std::io::Error) -> UiError {
    let message = error.to_string();
    // Grammers wraps Telegram invocation errors in io::Error::other.
    match error.into_inner().and_then(|inner| inner.downcast::<grammers_client::InvocationError>().ok()) {
        Some(invocation) => (*invocation).into(),
        None => UiError::new("UPLOAD_FAILED", message),
    }
}

#[cfg(windows)]
fn read_exact_at(file: &std::fs::File, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut read_total = 0usize;
    while read_total < buf.len() {
        let n = file.seek_read(&mut buf[read_total..], offset + read_total as u64)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "staged file truncated mid-upload",
            ));
        }
        read_total += n;
    }
    Ok(())
}

#[cfg(unix)]
fn read_exact_at(file: &std::fs::File, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(buf, offset)
}

fn read_part_at(file: &std::fs::File, offset: u64, len: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    read_exact_at(file, offset, &mut buf)?;
    Ok(buf)
}

fn big_file_total_parts(size: u64) -> Result<i32, UiError> {
    if size == 0 {
        return Err(UiError::new("FILE_EMPTY", "the file is empty"));
    }
    if size > MAX_SEND_BYTES {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    let parts = size.div_ceil(UPLOAD_PART_SIZE as u64);
    let parts = i32::try_from(parts).map_err(|_| UiError::new("FILE_TOO_BIG", "the file is too big"))?;
    if parts > MAX_BIG_FILE_PARTS {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    Ok(parts)
}

async fn upload_staged_parallel(
    handles: &crate::tg::Handles,
    path: &std::path::Path,
    size: u64,
    name: &str,
    token: &str,
    boost: u8,
) -> Result<grammers_client::media::Uploaded, UiError> {
    use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};

    let total_parts = big_file_total_parts(size)?;
    let path_owned = path.to_path_buf();
    let file = tauri::async_runtime::spawn_blocking(move || std::fs::File::open(&path_owned))
        .await
        .map_err(UiError::internal)?
        .map_err(|err| UiError::new("UPLOAD_FAILED", err.to_string()))?;
    let file = std::sync::Arc::new(file);
    let file_id = generate_random_id();
    let next_part = std::sync::Arc::new(AtomicI32::new(0));
    let uploaded_bytes = std::sync::Arc::new(AtomicU64::new(0));
    let reported_bytes = std::sync::Arc::new(AtomicU64::new(0));

    let worker_count = crate::download::boost_worker_count(boost)
        .min(total_parts.max(1) as usize)
        .max(1);
    let mut set = tokio::task::JoinSet::new();

    for _ in 0..worker_count {
        let client = handles.media_client().clone();
        let ui = handles.ui.clone();
        let token = token.to_owned();
        let file = std::sync::Arc::clone(&file);
        let next_part = std::sync::Arc::clone(&next_part);
        let uploaded_bytes = std::sync::Arc::clone(&uploaded_bytes);
        let reported_bytes = std::sync::Arc::clone(&reported_bytes);
        set.spawn(async move {
            loop {
                let part = next_part.fetch_add(1, Ordering::Relaxed);
                if part >= total_parts {
                    return Ok::<(), UiError>(());
                }
                let offset = (part as u64) * (UPLOAD_PART_SIZE as u64);
                let part_len = ((size - offset).min(UPLOAD_PART_SIZE as u64)) as usize;
                let f = std::sync::Arc::clone(&file);
                let bytes = tauri::async_runtime::spawn_blocking(move || {
                    read_part_at(&f, offset, part_len)
                })
                .await
                .map_err(UiError::internal)?
                .map_err(|err| UiError::new("UPLOAD_FAILED", err.to_string()))?;
                let ok = crate::download::timed(
                    "upload file part",
                    crate::download::FILE_CHUNK_TIMEOUT,
                    async {
                        client
                            .invoke(&tl::functions::upload::SaveBigFilePart {
                                file_id,
                                file_part: part,
                                file_total_parts: total_parts,
                                bytes,
                            })
                            .await
                            .map_err(UiError::from)
                    },
                )
                .await?;
                if !ok {
                    return Err(UiError::new(
                        "UPLOAD_FAILED",
                        "Telegram rejected uploaded file part",
                    ));
                }
                let total_done =
                    uploaded_bytes.fetch_add(part_len as u64, Ordering::Relaxed) + part_len as u64;
                let prev_rep = reported_bytes.load(Ordering::Relaxed);
                if (total_done.saturating_sub(prev_rep) >= 256 * 1024 || total_done >= size)
                    && reported_bytes
                        .compare_exchange(prev_rep, total_done, Ordering::Relaxed, Ordering::Relaxed)
                        .is_ok()
                {
                    ui.upload_progress(&token, total_done);
                }
            }
        });
    }

    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                set.abort_all();
                while set.join_next().await.is_some() {}
                return Err(err);
            }
            Err(join_err) => {
                set.abort_all();
                while set.join_next().await.is_some() {}
                return Err(UiError::internal(join_err));
            }
        }
    }

    Ok(grammers_client::media::Uploaded::from_raw(
        tl::enums::InputFile::Big(tl::types::InputFileBig {
            id: file_id,
            parts: total_parts,
            name: name.to_owned(),
        }),
    ))
}

/// Where an upload's bytes come from: the raw IPC body (voice, or a fallback)
/// or a staged temp file written chunk-by-chunk, so a large file never sits
/// whole in WebView or Rust memory — `upload_stream` / `upload_staged_parallel`
/// reads it back in chunks.
#[derive(Clone, Copy)]
pub enum UploadSource<'a> {
    Bytes(&'a [u8]),
    Staged { path: &'a std::path::Path, size: u64 },
}

impl UploadSource<'_> {
    fn size(&self) -> u64 {
        match self {
            UploadSource::Bytes(bytes) => bytes.len() as u64,
            UploadSource::Staged { size, .. } => *size,
        }
    }
}

async fn upload_source(
    handles: &crate::tg::Handles,
    name: &str,
    token: &str,
    source: UploadSource<'_>,
    boost: u8,
) -> Result<grammers_client::media::Uploaded, UiError> {
    match source {
        UploadSource::Bytes(bytes) => {
            upload(handles, name, token, std::io::Cursor::new(bytes), bytes.len()).await
        }
        UploadSource::Staged { path, size } => {
            if size > BIG_FILE_THRESHOLD {
                return upload_staged_parallel(handles, path, size, name, token, boost).await;
            }
            let file = tokio::fs::File::open(path)
                .await
                .map_err(|err| UiError::new("UPLOAD_FAILED", err.to_string()))?;
            upload(handles, name, token, file, size as usize).await
        }
    }
}

/// Temp file holding a chunk-staged upload, keyed by account + token. Both are
/// restricted to filename-safe characters so neither can escape the temp dir.
#[cfg(test)]
pub fn staging_path(slot: &str, token: &str) -> Result<std::path::PathBuf, UiError> {
    staging_path_for_generation(slot, token, 0)
}

/// Isolates staged bytes by the lifecycle of the owning slot. A stale upload
/// request can therefore never reopen bytes staged after an account switch.
pub fn staging_path_for_generation(
    slot: &str,
    token: &str,
    generation: u64,
) -> Result<std::path::PathBuf, UiError> {
    staging_path_for_generation_in(&std::env::temp_dir(), slot, token, generation)
}

fn staging_path_for_generation_in(
    directory: &std::path::Path,
    slot: &str,
    token: &str,
    generation: u64,
) -> Result<std::path::PathBuf, UiError> {
    if !valid_staging_key(slot.as_bytes()) || !valid_staging_key(token.as_bytes()) {
        return Err(UiError::new("BAD_REQUEST", "invalid upload staging key"));
    }
    let slot_hex = hex::encode(slot);
    let token_hex = hex::encode(token);
    let name = format!("project_alpha-upload-{slot_hex}-g{generation}.{token_hex}.part");
    Ok(directory.join(name))
}

fn valid_staging_key(key: &[u8]) -> bool {
    !key.is_empty() && key.iter().all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_'))
}

// The temp directory is shared. Require the writer's complete filename format
// before charging quota or deleting anything. Older uploads had no generation.
fn upload_owner(name: &str) -> Option<(&str, Option<u64>)> {
    if let Some(legacy) = name.strip_prefix("kyus-upload-") {
        let (slot, token) = legacy.strip_suffix(".part")?.split_once('.')?;
        return (valid_encoded_key(slot) && valid_encoded_key(token)).then_some((slot, None));
    }
    let body = name.strip_prefix("project_alpha-upload-")?.strip_suffix(".part")?;
    let (owner, token) = body.split_once('.')?;
    let (slot, generation) = match owner.split_once("-g") {
        Some((slot, raw)) => {
            let generation = raw.parse::<u64>().ok()?;
            if generation.to_string() != raw {
                return None;
            }
            (slot, Some(generation))
        }
        None => (owner, None),
    };
    if valid_encoded_key(slot) && valid_encoded_key(token) {
        Some((slot, generation))
    } else {
        None
    }
}

fn valid_encoded_key(key: &str) -> bool {
    !key.bytes().any(|b| b.is_ascii_uppercase())
        && hex::decode(key).is_ok_and(|bytes| valid_staging_key(&bytes))
}

fn is_staged_upload(name: &str) -> bool {
    if upload_owner(name).is_some() {
        return true;
    }
    let Some(legacy) = name.strip_prefix("kyus-upload-") else {
        return false;
    };
    let Some(body) = legacy.strip_suffix(".part") else { return false };
    // The earliest kyus names joined two unencoded keys with a hyphen.
    let bytes = body.as_bytes();
    valid_staging_key(bytes) && bytes.len() >= 3 && bytes[1..bytes.len() - 1].contains(&b'-')
}

fn is_staged_copy(name: &str) -> bool {
    let Some(body) = name.strip_prefix("project_alpha-copy-").or_else(|| name.strip_prefix("kyus-copy-")) else {
        return false;
    };
    let Some((stem, ext)) = body.split_once('.') else { return false };
    let Some((id, token)) = stem.rsplit_once('-') else { return false };
    // copy_temp_path uses the message id, an unsigned_abs i64 and MediaInfo::file_ext.
    matches!(ext, "bin" | "jpg" | "mp4" | "mov" | "mkv" | "webm" | "ogg" | "mp3" | "m4a")
        && id.parse::<i32>().is_ok_and(|n| n.to_string() == id)
        && token.parse::<u64>().is_ok_and(|n| n <= i64::MIN.unsigned_abs() && n.to_string() == token)
}

type StageLock = std::sync::Arc<std::sync::Mutex<()>>;

const MAX_STAGING_AGGREGATE_BYTES: u64 = 4 * 1024 * 1024 * 1024;

fn staging_quota_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn staging_aggregate_bytes(directory: &std::path::Path) -> u64 {
    std::fs::read_dir(directory)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if !is_staged_upload(name) {
                return None;
            }
            let meta = entry.metadata().ok()?;
            meta.is_file().then_some(meta.len())
        })
        .fold(0u64, u64::saturating_add)
}

/// Slot-wide lock serializes chunk writes with lifecycle cleanup. Chunk writes
/// are short and already run on the blocking pool.
fn staging_slot_lock_for(slot: &str) -> StageLock {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, StageLock>>,
    > = std::sync::OnceLock::new();
    let map = LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    if guard.len() > 256 {
        guard.retain(|_, v| std::sync::Arc::strong_count(v) > 1);
    }
    std::sync::Arc::clone(
        guard
            .entry(slot.to_owned())
            .or_insert_with(|| std::sync::Arc::new(std::sync::Mutex::new(()))),
    )
}

static STAGING_GENERATIONS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, u64>>> =
    std::sync::OnceLock::new();

fn staging_generation_is_current(slot: &str, generation: u64) -> bool {
    STAGING_GENERATIONS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(slot)
        .copied()
        .unwrap_or(0)
        == generation
}

/// Invalidates stale chunk writers immediately and deletes files from retired
/// lifecycles off the Tokio worker. The slot lock closes the scan/write race.
pub(crate) fn forget_staged_slot(slot: &str, generation: u64) {
    {
        let mut generations = STAGING_GENERATIONS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let current = generations.entry(slot.to_owned()).or_default();
        *current = (*current).max(generation);
    }
    let slot = slot.to_owned();
    let lock = staging_slot_lock_for(&slot);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        purge_staged_files(&slot, generation);
    });
}

fn purge_staged_files(slot: &str, generation: u64) {
    let slot_hex = hex::encode(slot);
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let retired = upload_owner(name).is_some_and(|(owner, file_generation)| {
            owner == slot_hex && file_generation.is_none_or(|g| g < generation)
        });
        if !retired { continue }
        let path = entry.path();
        if std::fs::symlink_metadata(&path)
            .is_ok_and(|meta| meta.is_file() || meta.file_type().is_symlink())
        {
            if let Err(error) = std::fs::remove_file(&path) {
                tracing::debug!(?path, %error, "could not purge retired staged upload");
            }
        }
    }
}

#[cfg(test)]
pub fn stage_chunk(slot: &str, token: &str, bytes: &[u8], offset: u64) -> Result<u64, UiError> {
    stage_chunk_for_generation(slot, token, bytes, offset, 0)
}

pub fn stage_chunk_for_generation(
    slot: &str,
    token: &str,
    bytes: &[u8],
    offset: u64,
    generation: u64,
) -> Result<u64, UiError> {
    stage_chunk_for_generation_with_quota(
        slot,
        token,
        bytes,
        offset,
        generation,
        MAX_STAGING_AGGREGATE_BYTES,
        &std::env::temp_dir(),
        || {},
    )
}

fn stage_chunk_for_generation_with_quota(
    slot: &str,
    token: &str,
    bytes: &[u8],
    offset: u64,
    generation: u64,
    aggregate_limit: u64,
    staging_dir: &std::path::Path,
    after_quota_scan: impl FnOnce(),
) -> Result<u64, UiError> {
    use std::io::Write;
    let path = staging_path_for_generation_in(staging_dir, slot, token, generation)?;
    let lock = staging_slot_lock_for(slot);
    let _stage_guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !staging_generation_is_current(slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while staging media"));
    }
    // checked_add: a crafted x-offset header must not wrap past the cap.
    offset
        .checked_add(bytes.len() as u64)
        .filter(|end| *end <= MAX_SEND_BYTES)
        .ok_or_else(|| UiError::new("FILE_TOO_BIG", "the file is too big"))?;
    // The aggregate applies across accounts, so the process-wide guard stays
    // held from measurement through the write; per-slot locks cannot prevent
    // two different accounts from both admitting the same remaining budget.
    let _quota_guard = staging_quota_lock().lock().unwrap_or_else(|p| p.into_inner());
    let existing_len = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|meta| meta.is_file())
        .map_or(0, |meta| meta.len());
    let aggregate = staging_aggregate_bytes(staging_dir);
    after_quota_scan();
    let projected_len = offset + bytes.len() as u64;
    aggregate
        .saturating_sub(existing_len)
        .saturating_add(projected_len)
        .le(&aggregate_limit)
        .then_some(())
        .ok_or_else(|| UiError::new("STAGING_QUOTA", "upload staging quota exceeded"))?;
    let previous = match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => Some(meta),
        Ok(_) => return Err(UiError::new("BAD_REQUEST", "not a regular staging file")),
        Err(err) if offset == 0 && err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let mut options = std::fs::OpenOptions::new();
    let mut file = if offset == 0 {
        if previous.is_some() {
            std::fs::remove_file(&path)?;
        }
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.write(true).create_new(true).open(&path)?
    } else {
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, 0x0020_0000);
        let file = options.append(true).open(&path)?;
        let meta = file.metadata()?;
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
            return Err(UiError::new("BAD_REQUEST", "staging file is a reparse point"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let previous = previous.unwrap();
            if (meta.dev(), meta.ino()) != (previous.dev(), previous.ino()) {
                return Err(UiError::new("BAD_REQUEST", "staging file changed"));
            }
        }
        if meta.len() != offset {
            return Err(UiError::new("STAGING_OFFSET", "upload chunks arrived out of order"));
        }
        file
    };
    file.write_all(bytes)?;
    Ok(file.metadata()?.len())
}

/// Removes a staged upload's temp file (best effort, after send or on error).
#[cfg(test)]
pub async fn discard_staged(slot: &str, token: &str) {
    discard_staged_for_generation(slot, token, 0).await;
}

pub async fn discard_staged_for_generation(slot: &str, token: &str, generation: u64) {
    let Ok(path) = staging_path_for_generation(slot, token, generation) else {
        return;
    };
    let slot = slot.to_owned();
    let lock = staging_slot_lock_for(&slot);
    let _ = tokio::task::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let _ = std::fs::remove_file(path);
    })
    .await;
}

// Uploading every member of an album used to enqueue a full walk of the
// process temp directory. Reserve before spawning, including on failure, so
// the next upload can retry after a minute without flooding the worker pool.
const STAGING_PRUNE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

fn claim_staging_prune(
    last: &std::sync::Mutex<Option<std::time::Instant>>,
    now: std::time::Instant,
) -> bool {
    let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if last.is_some_and(|t| now.saturating_duration_since(t) < STAGING_PRUNE_INTERVAL) {
        return false;
    }
    *last = Some(now);
    true
}

pub(crate) fn schedule_staging_prune() {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    if claim_staging_prune(&LAST, std::time::Instant::now()) {
        tauri::async_runtime::spawn_blocking(|| {
            prune_staging(&std::env::temp_dir(), std::time::SystemTime::now());
        });
    }
}

/// Reclaims staging temp files abandoned by a window that died mid-upload.
fn prune_staging(folder: &std::path::Path, now: std::time::SystemTime) {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_staged_upload(name) && !is_staged_copy(name) {
            continue;
        }
        let stale = std::fs::symlink_metadata(entry.path())
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= std::time::Duration::from_secs(60 * 60));
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

const WAITING_UPLOAD_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);
const WAITING_UPLOAD_MAX_FILES: usize = 64;
// Ten maximum-size album files fit; the bound stops unrelated abandoned
// batches from accumulating without rejecting a valid largest album.
const WAITING_UPLOAD_MAX_BYTES: u64 = 6 * 1024 * 1024 * 1024;

#[derive(Clone, Copy)]
struct WaitingUploadMeta {
    inserted: std::time::Instant,
    bytes: u64,
}

fn upload_metadata(
) -> &'static std::sync::Mutex<std::collections::HashMap<(String, String), WaitingUploadMeta>> {
    static METADATA: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, String), WaitingUploadMeta>>,
    > = std::sync::OnceLock::new();
    METADATA.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Chooses expired entries first, then the oldest live entries until both
/// bounds hold. Policy is separate from the Uploaded map so adversarial ages
/// and sizes are unit-testable without network uploads.
fn select_upload_evictions(
    metadata: &std::collections::HashMap<(String, String), WaitingUploadMeta>,
    now: std::time::Instant,
    ttl: std::time::Duration,
    max_files: usize,
    max_bytes: u64,
) -> Vec<(String, String)> {
    let mut evicted = std::collections::HashSet::new();
    for (key, meta) in metadata {
        if now
            .checked_duration_since(meta.inserted)
            .is_some_and(|age| age >= ttl)
        {
            evicted.insert(key.clone());
        }
    }
    let mut live: Vec<_> = metadata
        .iter()
        .filter(|(key, _)| !evicted.contains(*key))
        .collect();
    live.sort_by(|(key_a, meta_a), (key_b, meta_b)| {
        meta_a.inserted.cmp(&meta_b.inserted).then_with(|| key_a.cmp(key_b))
    });
    let mut bytes = live
        .iter()
        .fold(0_u64, |total, (_, meta)| total.saturating_add(meta.bytes));
    let mut files = live.len();
    let mut overflow = Vec::new();
    for (key, meta) in live {
        if files <= max_files && bytes <= max_bytes {
            break;
        }
        files -= 1;
        bytes = bytes.saturating_sub(meta.bytes);
        overflow.push(key.clone());
    }
    evicted.extend(overflow.iter().cloned());
    let mut ordered: Vec<_> = evicted.into_iter().collect();
    ordered.sort_by(|a, b| {
        metadata
            .get(a)
            .map(|meta| meta.inserted)
            .cmp(&metadata.get(b).map(|meta| meta.inserted))
            .then_with(|| a.cmp(b))
    });
    ordered
}

fn prune_uploads(tg: &Telegram) -> Result<(), UiError> {
    let mut waiting = tg
        .uploads
        .lock()
        .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
    let mut metadata = upload_metadata()
        .lock()
        .map_err(|_| UiError::internal("upload metadata lock is poisoned"))?;
    // Entries inserted outside upload_file have no honest age/size. Discard
    // them rather than letting untracked uploads bypass every bound.
    let untracked: Vec<_> = waiting
        .keys()
        .filter(|key| !metadata.contains_key(*key))
        .cloned()
        .collect();
    for key in untracked {
        waiting.remove(&key);
    }
    metadata.retain(|key, _| waiting.contains_key(key));
    for key in select_upload_evictions(
        &metadata,
        std::time::Instant::now(),
        WAITING_UPLOAD_TTL,
        WAITING_UPLOAD_MAX_FILES,
        WAITING_UPLOAD_MAX_BYTES,
    ) {
        waiting.remove(&key);
        metadata.remove(&key);
    }
    Ok(())
}

/// Uploads one file of an album and keeps it until `send_album` asks for it.
async fn upload_file_inner(
    tg: &Telegram,
    slot: &str,
    name: &str,
    token: &str,
    source: UploadSource<'_>,
    expected_generation: Option<u64>,
) -> Result<(), UiError> {
    let handles = tg.handles_for(slot).await?;
    if expected_generation.is_some_and(|generation| generation != handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while staging media"));
    }
    tg.ensure_send_current(&handles)?;
    prune_uploads(tg)?;
    schedule_staging_prune();
    let size = source.size();
    let boost = tg.settings.snapshot().download_boost;
    let uploaded = upload_source(&handles, name, token, source, boost).await?;
    let key = crate::tg::upload_key(&handles.slot, token);
    {
        let mut waiting = tg
            .uploads
            .lock()
            .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
        // Logout invalidates the generation before purging this map.
        tg.ensure_send_current(&handles)?;
        let mut metadata = upload_metadata()
            .lock()
            .map_err(|_| UiError::internal("upload metadata lock is poisoned"))?;
        waiting.insert(key.clone(), uploaded);
        metadata.insert(
            key,
            WaitingUploadMeta {
                inserted: std::time::Instant::now(),
                bytes: size,
            },
        );
    }
    prune_uploads(tg)?;
    Ok(())
}

/// Uploads one album file from the raw IPC body (bytes already in memory).
pub async fn upload_file(
    tg: &Telegram,
    slot: &str,
    name: &str,
    token: &str,
    bytes: &[u8],
) -> Result<(), UiError> {
    upload_file_inner(tg, slot, name, token, UploadSource::Bytes(bytes), None).await
}

/// Uploads one album file staged chunk-by-chunk to a temp file.
pub async fn upload_file_staged(
    tg: &Telegram,
    slot: &str,
    name: &str,
    token: &str,
    path: &std::path::Path,
    size: u64,
    expected_generation: u64,
) -> Result<(), UiError> {
    upload_file_inner(tg, slot, name, token, UploadSource::Staged { path, size }, Some(expected_generation)).await
}

/// One file of an album, already uploaded under `token`.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumItem {
    pub token: String,
    pub as_photo: bool,
    /// "seconds,width,height" for a video, empty otherwise.
    #[serde(default)]
    pub video: String,
    #[serde(default)]
    pub spoiler: bool,
}

/// Remove the complete album and its metadata atomically. From this point
/// the send future owns its files. A late cancellation must never delete a
/// new upload that reused the same slot and token after the drain.
fn take_album_uploads(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    items: &[AlbumItem],
) -> Result<Vec<grammers_client::media::Uploaded>, UiError> {
    let mut waiting = tg
        .uploads
        .lock()
        .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
    tg.ensure_send_current(handles)?;
    let mut metadata = upload_metadata()
        .lock()
        .map_err(|_| UiError::internal("upload metadata lock is poisoned"))?;
    let uploaded = drain_ready_uploads(&mut waiting, &handles.slot, items)?;
    for item in items {
        metadata.remove(&crate::tg::upload_key(&handles.slot, &item.token));
    }
    Ok(uploaded)
}

/// Test teardown for unclaimed uploads. Production cancellation also checks
/// the lifetime of the owning upload job.
#[cfg(test)]
fn discard_uploads(tg: &Telegram, slot: &str, tokens: &[String]) -> Result<(), UiError> {
    let mut waiting = tg
        .uploads
        .lock()
        .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
    let mut metadata = upload_metadata()
        .lock()
        .map_err(|_| UiError::internal("upload metadata lock is poisoned"))?;
    for token in tokens {
        let key = crate::tg::upload_key(slot, token);
        waiting.remove(&key);
        metadata.remove(&key);
    }
    Ok(())
}

fn validate_album_items(items: &[AlbumItem]) -> Result<(), UiError> {
    if !(2..=10).contains(&items.len()) || items.iter().any(|item| item.token.trim().is_empty()) {
        return Err(UiError::new(
            "ALBUM_INVALID",
            "an album needs 2 to 10 non-empty upload tokens",
        ));
    }
    let mut tokens = std::collections::HashSet::with_capacity(items.len());
    if items.iter().any(|item| !tokens.insert(item.token.as_str())) {
        return Err(UiError::new(
            "ALBUM_DUPLICATE_TOKEN",
            "each album upload token must be unique",
        ));
    }
    Ok(())
}

/// Validates the complete token set under one lock before removing anything.
/// A missing token therefore leaves every valid upload available for retry.
fn drain_ready_uploads(
    waiting: &mut std::collections::HashMap<
        (String, String),
        grammers_client::media::Uploaded,
    >,
    slot: &str,
    items: &[AlbumItem],
) -> Result<Vec<grammers_client::media::Uploaded>, UiError> {
    validate_album_items(items)?;
    if items
        .iter()
        .any(|item| !waiting.contains_key(&crate::tg::upload_key(slot, &item.token)))
    {
        return Err(UiError::new("UPLOAD_FAILED", "the upload is gone"));
    }
    Ok(items
        .iter()
        .map(|item| {
            waiting
                .remove(&crate::tg::upload_key(slot, &item.token))
                .expect("the complete token set was checked under this lock")
        })
        .collect())
}

/// Sends files uploaded with `upload_file` as one album (2 to 10 photos and
/// videos, or 2 to 10 files). The caption goes under the first one.
pub async fn send_album(
    tg: &Telegram,
    slot: &str,
    expected_generation: u64,
    peer_id: i64,
    items: Vec<AlbumItem>,
    caption: &str,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;

    // Validate BEFORE draining the waiting room: a too-long caption must
    // leave the uploads in place so the user can retry with the same tokens
    // instead of orphaning already-uploaded files.
    let (caption, entities) = crate::markup::parse(caption.trim());
    if caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    validate_album_items(&items)?;
    // Resolve the peer before touching the waiting room. Unknown peers and
    // account-checkout errors are Ready-state failures: every token remains
    // available for a corrected retry.
    let handles = tg.handles_for(slot).await?;
    if handles.generation != expected_generation {
        return Err(UiError::new(
            "ACCOUNT_GONE",
            "account lifecycle changed before sending the album",
        ));
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    tg.ensure_send_current(&handles)?;
    prune_uploads(tg)?;
    let uploaded = take_album_uploads(tg, &handles, &items)?;
    let random_ids = generate_random_ids(items.len());
    send_uploaded_album(
        tg, &handles, peer, peer_id, &items, uploaded, &caption, &entities, reply_to, topic_id, &random_ids,
    ).await
}

pub(crate) struct StagedAlbumFile {
    pub item: AlbumItem,
    pub name: String,
    pub path: std::path::PathBuf,
    pub size: u64,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn resend_staged_album(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    files: Vec<StagedAlbumFile>,
    caption: &str,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
    random_ids: &[i64],
) -> Result<Vec<MessageRow>, UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let (caption, entities) = crate::markup::parse(caption.trim());
    if caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    if !(2..=10).contains(&files.len()) {
        return Err(UiError::new(
            "BAD_REQUEST",
            "albums must contain between 2 and 10 files",
        ));
    }
    let mut seen_tokens = std::collections::HashSet::with_capacity(files.len());
    if files
        .iter()
        .any(|f| f.item.token.is_empty() || !seen_tokens.insert(f.item.token.as_str()))
    {
        return Err(UiError::new("BAD_REQUEST", "invalid album item tokens"));
    }
    let mut seen = std::collections::HashSet::new();
    if files.len() != random_ids.len()
        || random_ids.iter().any(|&id| id == 0 || !seen.insert(id))
    {
        return Err(UiError::new("BAD_REQUEST", "invalid album random IDs"));
    }
    let peer = resolve_peer(handles, peer_id).await?;
    let mut uploads = Vec::with_capacity(files.len());
    let mut items = Vec::with_capacity(files.len());
    let boost = tg.settings.snapshot().download_boost;
    for file in files {
        tg.ensure_send_current(handles)?;
        let uploaded = upload_source(handles, &file.name, &file.item.token,
            UploadSource::Staged { path: &file.path, size: file.size }, boost).await?;
        uploads.push(uploaded);
        items.push(file.item);
    }
    send_uploaded_album(tg, handles, peer, peer_id, &items, uploads, &caption, &entities, reply_to, topic_id, random_ids).await
}

fn album_media_reference(
    media: grammers_client::media::Media,
    spoiler: bool,
) -> Option<tl::enums::InputMedia> {
    let mut reference = media.to_raw_input_media()?;
    // The library resets the spoiler when it builds a photo/document reference.
    match &mut reference {
        tl::enums::InputMedia::Photo(photo) => photo.spoiler = spoiler,
        tl::enums::InputMedia::Document(document) => document.spoiler = spoiler,
        _ => return None,
    }
    Some(reference)
}

#[allow(clippy::too_many_arguments)]
async fn send_uploaded_album(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer: PeerRef,
    peer_id: i64,
    items: &[AlbumItem],
    uploaded: Vec<grammers_client::media::Uploaded>,
    caption: &str,
    entities: &[tl::enums::MessageEntity],
    reply_to: Option<i32>,
    topic_id: Option<i32>,
    random_ids: &[i64],
) -> Result<Vec<MessageRow>, UiError> {
    use grammers_client::media::Attribute;
    let mut multi_media = Vec::with_capacity(items.len());
    for (index, ((item, file), random_id)) in items
        .iter()
        .zip(uploaded)
        .zip(random_ids.iter().copied())
        .enumerate()
    {
        tg.ensure_send_current(handles)?;
        let name = uploaded_name(&file);
        let media = if item.as_photo {
            raw_uploaded_photo(file, item.spoiler)
        } else {
            let attributes = parse_video(&item.video)
                .map(|(seconds, w, h)| {
                    vec![Attribute::Video {
                        round_message: false,
                        supports_streaming: true,
                        duration: std::time::Duration::from_secs(seconds),
                        w,
                        h,
                    }
                    .into()]
                })
                .unwrap_or_default();
            raw_uploaded_document(file, mime_for_name(&name), attributes, item.spoiler)
        };
        // Match grammers' album preparation: uploaded media is first turned
        // into a server-side reference, then SendMultiMedia carries that
        // reference with our own random ID.
        let media = handles
            .client
            .upload_media(peer, media)
            .await?
            .and_then(|media| album_media_reference(media, item.spoiler))
            .ok_or_else(|| UiError::new("UPLOAD_FAILED", "the media could not be prepared"))?;
        multi_media.push(
            tl::types::InputSingleMedia {
                media,
                random_id,
                message: if index == 0 { caption.to_owned() } else { String::new() },
                entities: (index == 0 && !entities.is_empty()).then(|| entities.to_vec()),
            }
            .into(),
        );
    }

    let request = tl::functions::messages::SendMultiMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: crate::forum::topic_reply_to(topic_id, reply_to),
        multi_media,
        schedule_date: None,
        send_as: None,
        noforwards: false,
        update_stickersets_order: false,
        invert_media: false,
        quick_reply_shortcut: None,
        effect: None,
        allow_paid_floodskip: false,
        allow_paid_stars: None,
    };
    tg.ensure_send_current(handles)?;
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, handles),
    )
    .await?;
    let ids = match classify_send_response(response, random_ids, peer_id, false) {
        SendEcho::Ids(ids) => ids,
        SendEcho::Short(short) => vec![short.id],
        SendEcho::Pending => Vec::new(),
    };
    let rows = fetch_message_rows(handles, peer, &ids, peer_id).await;
    cache_sent_rows(handles, &rows).await;
    crate::chats::maybe_mark_read_after_send(
        tg,
        handles,
        peer_id,
        topic_id,
        rows.last().map(|r| r.id),
        reply_to.is_some(),
    )
    .await;
    Ok(rows)
}

/// Sends a recorded voice note: converts the recording to OGG/Opus, uploads
/// it, and marks it a voice message so every client draws the bubble with
/// the waveform and the play button.
pub async fn send_voice(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    reply_to: Option<i32>,
    bytes: &[u8],
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    send_voice_with_replay(tg, slot, peer_id, reply_to, bytes.into(), topic_id, None).await
}

pub(crate) async fn send_voice_with_replay(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    reply_to: Option<i32>,
    bytes: std::borrow::Cow<'_, [u8]>,
    topic_id: Option<i32>,
    replay: Option<crate::outbox::Replay>,
) -> Result<MessageRow, UiError> {
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    if bytes.is_empty() {
        return Err(UiError::new("VOICE_EMPTY", "the recording is empty"));
    }
    // Capture the recording's account before the CPU-bound conversion. The
    // window supplies the slot it captured before Blob.arrayBuffer(), so the
    // whole frontend/backend await chain stays on that one account.
    let handles = tg.handles_for(slot).await?;
    crate::outbox::check_replay(tg, &handles, replay)?;
    // The queued file is already owned. Only a borrowed IPC body needs a copy
    // for the 'static blocking task, after validation and the account checks.
    let recording = bytes.into_owned();
    let bitrate_kbps = tg.settings.snapshot().voice_bitrate_kbps;
    let converted = tauri::async_runtime::spawn_blocking(move || {
        crate::voice::convert_with_bitrate(recording, bitrate_kbps)
    })
    .await
    .map_err(UiError::internal)??;
    let peer = resolve_peer(&handles, peer_id).await?;
    tg.ensure_send_current(&handles)?;
    // The upload owns the encoded audio so it is released before the send RPC.
    let ogg_len = converted.ogg.len();
    let uploaded = upload(
        &handles,
        "voice.ogg",
        "voice",
        std::io::Cursor::new(converted.ogg),
        ogg_len,
    )
    .await?;

    // grammers 0.12's `Attribute::Voice` carries both `duration` and
    // `waveform`; build equivalent raw media for SendMedia and retain the
    // high-level input solely for UpdateShortSentMessage row conversion.
    let voice_attribute = |waveform| {
        grammers_client::media::Attribute::Voice {
            duration: std::time::Duration::from_secs(u64::from(converted.duration)),
            waveform,
        }
    };
    let raw_media = raw_uploaded_document(
        uploaded.clone(),
        "audio/ogg".to_owned(),
        vec![voice_attribute(Some(converted.waveform.clone())).into()],
        false,
    );
    let message = grammers_client::message::InputMessage::new()
        .reply_to(reply_to)
        .mime_type("audio/ogg")
        .document(uploaded)
        .attribute(voice_attribute(Some(converted.waveform)));
    let random_id = replay.map_or_else(generate_random_id, |replay| replay.random_id);
    let request = send_media_request(&peer, raw_media, random_id, topic_id, reply_to);
    crate::outbox::check_replay(tg, &handles, replay)?;
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(peer_id, random_id, String::new(), reply_to);
    pending.kind = "voice".to_owned();
    pending.file_name = "voice.ogg".to_owned();
    pending.file_size = ogg_len as i64;
    pending.playable = true;
    pending.duration = converted.duration as i32;
    let row = resolve_single_message(
        &handles,
        peer,
        false,
        random_id,
        response,
        message,
        pending,
    )
    .await;
    cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
    crate::chats::maybe_mark_read_after_send(
        tg,
        &handles,
        peer_id,
        topic_id,
        Some(row.id),
        reply_to.is_some(),
    )
    .await;
    Ok(row)
}

fn channel_of(peer: &PeerRef) -> Option<tl::enums::InputChannel> {
    let input: tl::enums::InputPeer = peer.into();
    match input {
        tl::enums::InputPeer::Channel(c) => Some(
            tl::types::InputChannel {
                channel_id: c.channel_id,
                access_hash: c.access_hash,
            }
            .into(),
        ),
        _ => None,
    }
}

fn full_ban_rights(banned: bool, until_date: i32) -> tl::enums::ChatBannedRights {
    tl::types::ChatBannedRights {
        view_messages: banned,
        send_messages: banned,
        send_media: banned,
        send_stickers: banned,
        send_gifs: banned,
        send_games: banned,
        send_inline: banned,
        embed_links: banned,
        send_polls: banned,
        change_info: banned,
        invite_users: banned,
        pin_messages: banned,
        manage_topics: banned,
        send_photos: banned,
        send_videos: banned,
        send_roundvideos: banned,
        send_audios: banned,
        send_voices: banned,
        send_docs: banned,
        send_plain: banned,
        edit_rank: banned,
        send_reactions: banned,
        manage_linked_peers: banned,
        until_date,
    }
    .into()
}

pub async fn ban_member(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    user_id: i64,
    banned: bool,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let participant_ref = resolve_peer(&handles, user_id).await?;
    let tl_peer: tl::enums::InputPeer = (&peer).into();
    let tl_participant: tl::enums::InputPeer = (&participant_ref).into();
    if let Some(channel) = channel_of(&peer) {
        handles
            .client
            .invoke(&tl::functions::channels::EditBanned {
                channel,
                participant: tl_participant,
                banned_rights: full_ban_rights(banned, 0),
            })
            .await?;
        Ok(())
    } else if banned {
        if let (tl::enums::InputPeer::Chat(chat), tl::enums::InputPeer::User(u)) =
            (tl_peer, tl_participant)
        {
            handles
                .client
                .invoke(&tl::functions::messages::DeleteChatUser {
                    revoke_history: false,
                    chat_id: chat.chat_id,
                    user_id: tl::types::InputUser {
                        user_id: u.user_id,
                        access_hash: u.access_hash,
                    }
                    .into(),
                })
                .await?;
            return Ok(());
        }
        Err(UiError::new("ADMIN_UNSUPPORTED", "действие доступно только в группах"))
    } else {
        Err(UiError::new("ADMIN_UNSUPPORTED", "разбан доступен только в супергруппах и каналах"))
    }
}

pub async fn restrict_member(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    user_id: i64,
    until_date: i32,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let channel = channel_of(&peer)
        .ok_or_else(|| UiError::new("ADMIN_UNSUPPORTED", "ограничения доступны в супергруппах и каналах"))?;
    let participant: tl::enums::InputPeer = (&resolve_peer(&handles, user_id).await?).into();
    let mut rights = full_ban_rights(true, until_date);
    let tl::enums::ChatBannedRights::Rights(ref mut r) = rights;
    r.view_messages = false;
    r.change_info = false;
    r.invite_users = false;
    r.pin_messages = false;
    r.manage_topics = false;
    r.edit_rank = false;
    r.manage_linked_peers = false;
    handles
        .client
        .invoke(&tl::functions::channels::EditBanned {
            channel,
            participant,
            banned_rights: rights,
        })
        .await?;
    Ok(())
}

pub async fn kick_member(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    user_id: i64,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let participant_ref = resolve_peer(&handles, user_id).await?;
    let tl_peer: tl::enums::InputPeer = (&peer).into();
    let tl_participant: tl::enums::InputPeer = (&participant_ref).into();
    if let Some(channel) = channel_of(&peer) {
        let until_date = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            .min(i32::MAX as u64) as i32)
            .saturating_add(60);
        handles
            .client
            .invoke(&tl::functions::channels::EditBanned {
                channel: channel.clone(),
                participant: tl_participant.clone(),
                banned_rights: full_ban_rights(true, until_date),
            })
            .await?;
        handles
            .client
            .invoke(&tl::functions::channels::EditBanned {
                channel,
                participant: tl_participant,
                banned_rights: full_ban_rights(false, 0),
            })
            .await?;
        Ok(())
    } else if let (tl::enums::InputPeer::Chat(chat), tl::enums::InputPeer::User(u)) =
        (tl_peer, tl_participant)
    {
        handles
            .client
            .invoke(&tl::functions::messages::DeleteChatUser {
                revoke_history: false,
                chat_id: chat.chat_id,
                user_id: tl::types::InputUser {
                    user_id: u.user_id,
                    access_hash: u.access_hash,
                }
                .into(),
            })
            .await?;
        Ok(())
    } else {
        Err(UiError::new(
            "ADMIN_UNSUPPORTED",
            "действие доступно только в группах",
        ))
    }
}

pub async fn delete_user_messages(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    user_id: i64,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let channel = channel_of(&peer)
        .ok_or_else(|| UiError::new("ADMIN_UNSUPPORTED", "удаление сообщений участника доступно в супергруппах"))?;
    let participant: tl::enums::InputPeer = (&resolve_peer(&handles, user_id).await?).into();
    let request = tl::functions::channels::DeleteParticipantHistory { channel, participant };
    clear_history_until_done(|| async {
        tg.ensure_send_current(&handles)?;
        let tl::enums::messages::AffectedHistory::History(done) =
            handles.client.invoke(&request).await?;
        Ok(done.offset)
    })
    .await?;
    Ok(())
}

/// "seconds,width,height" of a video, as the window measured them.
pub fn parse_video(value: &str) -> Option<(u64, i32, i32)> {
    let mut parts = value.split(',');
    let seconds: u64 = parts.next()?.parse().ok()?;
    let width: i32 = parts.next()?.parse().ok()?;
    let height: i32 = parts.next()?.parse().ok()?;
    // The window measures real videos; a crafted header must not push an
    // absurd duration into the upload attributes (N-14).
    if seconds > 86_400 {
        return None;
    }
    (width > 0 && height > 0).then_some((seconds, width, height))
}

/// A chat found by its public @username.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FoundChat {
    pub id: i64,
    // Same closed value set as DialogRow.kind.
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub photo_id: Option<String>,
}

/// Finds a user, group or channel by @username (as in mentions and t.me
/// links) and remembers it, so its chat can be opened right away.
pub async fn resolve_username(tg: &Telegram, slot: Option<&str>, username: &str) -> Result<FoundChat, UiError> {
    use grammers_session::Session;
    use grammers_session::types::{PeerId, PeerInfo};

    let username = username.trim().trim_start_matches('@');
    if username.is_empty() {
        return Err(UiError::new("USERNAME_INVALID", "empty username"));
    }
    let handles = handles_for_action(tg, slot).await?;
    let request = tl::functions::contacts::ResolveUsername {
        username: username.to_owned(),
        referer: None,
    };
    let tl::enums::contacts::ResolvedPeer::Peer(found) = handles.client.invoke(&request).await?;
    let mut peers: Vec<PeerInfo> = found.users.into_iter().map(PeerInfo::from).collect();
    peers.extend(found.chats.into_iter().map(PeerInfo::from));
    handles
        .session
        .cache_peers(peers)
        .await
        .map_err(UiError::internal)?;

    let id = chats::dialog_id(PeerId::from(found.peer));
    let peer_ref = resolve_peer(&handles, id).await?;
    let peer = handles.client.resolve_peer(peer_ref).await?;
    let summary = chats::peer_summary(Some(&peer));
    Ok(FoundChat {
        id,
        kind: summary.kind,
        title: summary.title,
        photo_id: summary.photo_id,
    })
}

/// Global search by name: people, groups and channels (v0.3). Caches the
/// returned peers so a result can be opened even without an existing chat.
pub async fn search_people(tg: &Telegram, slot: Option<&str>, query: &str, limit: u32) -> Result<Vec<FoundChat>, UiError> {
    use grammers_session::Session;
    use grammers_session::types::{PeerId, PeerInfo};

    let q = query.trim();
    if q.len() > 256 {
        return Err(UiError::new("BAD_REQUEST", "search query is too long"));
    }
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let handles = handles_for_action(tg, slot).await?;
    let request = tl::functions::contacts::Search {
        q: q.to_owned(),
        limit: limit.clamp(1, 100) as i32,
        bots: false,
        broadcasts: true,
    };
    let tl::enums::contacts::Found::Found(found) = handles.client.invoke(&request).await?;
    let mut peers: Vec<PeerInfo> = found.users.iter().cloned().map(PeerInfo::from).collect();
    peers.extend(found.chats.iter().cloned().map(PeerInfo::from));
    handles.session.cache_peers(peers).await.map_err(UiError::internal)?;

    let mut rows = std::collections::HashMap::new();
    for user in found.users {
        if let tl::enums::User::User(u) = user {
            if u.is_self || u.deleted {
                continue;
            }
            let Some(pid) = PeerId::user(u.id) else { continue };
            let title = [u.first_name.as_deref(), u.last_name.as_deref()]
                .into_iter()
                .flatten()
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let photo_id = match &u.photo {
                Some(tl::enums::UserProfilePhoto::Photo(p)) => Some(p.photo_id.to_string()),
                _ => None,
            };
            rows.insert(pid, FoundChat { id: chats::dialog_id(pid), kind: "user".to_owned(), title, photo_id });
        }
    }
    for chat in found.chats {
        let (pid, kind, title, photo) = match chat {
            tl::enums::Chat::Chat(c) => (PeerId::chat(c.id), "group", c.title, c.photo),
            tl::enums::Chat::Channel(c) => (PeerId::channel(c.id), "channel", c.title, c.photo),
            _ => continue,
        };
        let Some(pid) = pid else { continue };
        let photo_id = match photo {
            tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id.to_string()),
            _ => None,
        };
        rows.insert(pid, FoundChat { id: chats::dialog_id(pid), kind: kind.to_owned(), title, photo_id });
    }
    Ok(found
        .my_results
        .into_iter()
        .chain(found.results)
        .filter_map(|peer| {
            let pid = match peer {
                tl::enums::Peer::User(p) => PeerId::user(p.user_id),
                tl::enums::Peer::Chat(p) => PeerId::chat(p.chat_id),
                tl::enums::Peer::Channel(p) => PeerId::channel(p.channel_id),
            }?;
            rows.remove(&pid)
        })
        .take(limit as usize)
        .collect())
}

/// A page of chat-search results. `next_cursor` is opaque to the frontend and
/// is bound to the account lifecycle, peer and query that created it.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchChatPage {
    pub messages: Vec<MessageRow>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

/// A page of global-search results. The cursor keeps the Telegram iterator
/// alive, including its offset rate and offset peer, which cannot be expressed
/// by grammers' public global-search builder methods.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchGlobalPage {
    pub messages: Vec<FoundMessage>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

/// A message found by global search, paired with its chat.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FoundMessage {
    pub message: MessageRow,
    pub peer: chats::PeerSummary,
}

enum SearchCursorIter {
    Chat(grammers_client::client::SearchIter),
    Global(grammers_client::client::GlobalSearchIter),
}

enum SearchCursorRow {
    Chat(MessageRow),
    Global(FoundMessage),
}

struct SearchCursorState {
    peer_id: Option<i64>,
    iter: SearchCursorIter,
    buffer: PageBuffer<SearchCursorRow>,
}

type SearchCursor = tokio::sync::Mutex<SearchCursorState>;

static SEARCH_CURSORS: OnceLock<StdMutex<CursorRegistry<SearchCursor>>> = OnceLock::new();

fn search_cursors() -> &'static StdMutex<CursorRegistry<SearchCursor>> {
    SEARCH_CURSORS.get_or_init(|| StdMutex::new(CursorRegistry::new(CURSOR_CAPACITY, CURSOR_TTL)))
}

fn search_owner(slot: &str, generation: u64, peer_id: Option<i64>, query: &str, filter: &str) -> SearchOwner {
    SearchOwner { slot: slot.to_owned(), generation, peer_id, query: query.to_owned(), filter: filter.to_owned() }
}

fn new_search_cursor(tg: &Telegram, owner: SearchOwner, state: SearchCursorState) -> Result<(String, std::sync::Arc<SearchCursor>), UiError> {
    tg.slot_generation_guard(&owner.slot, owner.generation).run_if_current(|| {
        let mut registry = search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        registry.insert(owner, tokio::sync::Mutex::new(state), std::time::Instant::now())
            .ok_or_else(|| UiError::new("SEARCH_CURSOR_LIMIT", "too many active search cursors; close an earlier search and try again"))
    }).ok_or_else(stale_search_account)?
}

/// Only a successful rotation publishes a token. Errors and cancelled futures
/// must release the private first-page token while keeping continuations retryable.
struct UnpublishedCursor(String, std::sync::Arc<SearchCursor>);

impl Drop for UnpublishedCursor {
    fn drop(&mut self) {
        search_cursors().lock().unwrap_or_else(|p| p.into_inner()).remove(&self.0, &self.1);
    }
}

pub(crate) fn release_search_cursor(tg: &Telegram, slot: &str, peer_id: Option<i64>, query: &str, filter: Option<&str>, token: &str) {
    let filter = if peer_id.is_some() { String::new() } else { filter.unwrap_or("all").trim().to_ascii_lowercase() };
    let owner = search_owner(slot, tg.lifecycle_gen(slot), peer_id, query.trim(), &filter);
    search_cursors().lock().unwrap_or_else(|p| p.into_inner()).release(token, &owner);
}

fn lookup_search_cursor(token: &str, owner: &SearchOwner) -> Option<std::sync::Arc<SearchCursor>> {
    search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).lookup(token, owner, std::time::Instant::now())
}

fn search_cursor_is_registered(token: &str, cursor: &std::sync::Arc<SearchCursor>) -> bool {
    search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(token, cursor)
}

fn finish_search_cursor(token: &str, cursor: &std::sync::Arc<SearchCursor>, more: bool) -> Result<Option<String>, UiError> {
    let mut registry = search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if more {
        registry.rotate(token, cursor, std::time::Instant::now()).map(Some).ok_or_else(invalid_search_cursor)
    } else {
        registry.remove(token, cursor);
        Ok(None)
    }
}

fn forget_search_cursor(token: &str, slot: &str, generation: u64) {
    search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).cancel(token, slot, generation);
}

fn forget_old_search_cursors(slot: &str, generation: u64) {
    search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).forget_old_generations(slot, generation);
}

pub(crate) fn forget_search_cursors_for_slot(slot: &str) {
    search_cursors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).forget_slot(slot);
}

fn invalid_search_cursor() -> UiError {
    UiError::new("SEARCH_CURSOR_INVALID", "search cursor is stale or invalid")
}

fn stale_search_account() -> UiError {
    UiError::new("ACCOUNT_GONE", "the account changed while searching")
}

struct ChatSearchSource<'a> { iter: &'a mut grammers_client::client::SearchIter, peer_id: i64 }

impl SearchSource for ChatSearchSource<'_> {
    type Row = SearchCursorRow;
    type Error = UiError;
    async fn next(&mut self) -> Result<Option<SearchScan<Self::Row>>, Self::Error> {
        let Some(message) = self.iter.next().await.map_err(UiError::from)? else { return Ok(None); };
        let id = message.id();
        Ok(Some(SearchScan::Match((self.peer_id, id), SearchCursorRow::Chat(chats::message_row(&message, self.peer_id)))))
    }
}

struct GlobalSearchSource<'a> { iter: &'a mut grammers_client::client::GlobalSearchIter, peer_kind_filter: Option<&'a str> }

impl SearchSource for GlobalSearchSource<'_> {
    type Row = SearchCursorRow;
    type Error = UiError;
    async fn next(&mut self) -> Result<Option<SearchScan<Self::Row>>, Self::Error> {
        let Some(message) = self.iter.next().await.map_err(UiError::from)? else { return Ok(None); };
        let peer_id = chats::dialog_id(message.peer_id());
        let peer = chats::peer_summary(message.peer());
        if let Some(expected) = self.peer_kind_filter {
            let matches_kind = peer.kind == expected || (expected == "user" && peer.kind == "saved");
            if !matches_kind { return Ok(Some(SearchScan::Filtered)); }
        }
        let id = message.id();
        Ok(Some(SearchScan::Match((peer_id, id), SearchCursorRow::Global(FoundMessage { message: chats::message_row(&message, peer_id), peer }))))
    }
}

/// Paged chat search. Telegram state and uncommitted rows stay attached to an owner-bound cursor until a page is returned successfully.
pub async fn search_chat_page(tg: &Telegram, slot: Option<&str>, peer_id: i64, query: &str, limit: usize, cursor: Option<&str>) -> Result<SearchChatPage, UiError> {
    let query = query.trim().to_owned();
    if query.len() > 256 {
        return Err(UiError::new("BAD_REQUEST", "search query is too long"));
    }
    if query.is_empty() { return Ok(SearchChatPage { messages: Vec::new(), next_cursor: None, has_more: false }); }
    let page_limit = limit.clamp(1, 100);
    let handles = handles_for_action(tg, slot).await?;
    forget_old_search_cursors(&handles.slot, handles.generation);
    let owner = search_owner(&handles.slot, handles.generation, Some(peer_id), &query, "");
    let (cursor_arc, token) = if let Some(cursor_token) = cursor {
        (lookup_search_cursor(cursor_token, &owner).ok_or_else(invalid_search_cursor)?, cursor_token.to_owned())
    } else {
        let peer = resolve_peer(&handles, peer_id).await?;
        if !tg.slot_is_current(&handles.slot, handles.generation) { return Err(stale_search_account()); }
        let state = SearchCursorState { peer_id: Some(peer_id), iter: SearchCursorIter::Chat(handles.client.search_messages(peer).query(&query)), buffer: PageBuffer::default() };
        let (token, cursor_arc) = new_search_cursor(tg, owner, state)?;
        (cursor_arc, token)
    };
    let _private = cursor.is_none().then(|| UnpublishedCursor(token.clone(), cursor_arc.clone()));
    fetch_search_chat_page(tg, handles, cursor_arc, token, page_limit).await
}

async fn fetch_search_chat_page(tg: &Telegram, handles: crate::tg::Handles, cursor: std::sync::Arc<SearchCursor>, token: String, page_limit: usize) -> Result<SearchChatPage, UiError> {
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    let mut state = cursor.lock().await;
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    if !search_cursor_is_registered(&token, &cursor) { return Err(invalid_search_cursor()); }
    let peer_id = state.peer_id.ok_or_else(invalid_search_cursor)?;
    let SearchCursorState { iter: cursor_iter, buffer, .. } = &mut *state;
    let SearchCursorIter::Chat(iter) = cursor_iter else { return Err(invalid_search_cursor()); };
    let mut source = ChatSearchSource { iter, peer_id };
    let fill = fill_page(&mut source, buffer, page_limit, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || {
        if tg.slot_is_current(&handles.slot, handles.generation) { Ok(()) } else { Err(stale_search_account()) }
    }).await;
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    fill?;
    let (rows, more) = state.buffer.commit(page_limit);
    let messages = rows.into_iter().map(|row| match row { SearchCursorRow::Chat(message) => Ok(message), _ => Err(invalid_search_cursor()) }).collect::<Result<Vec<_>, _>>()?;
    let next_cursor = finish_search_cursor(&token, &cursor, more)?;
    Ok(SearchChatPage { messages, next_cursor, has_more: more })
}

fn classify_search_global_filter(
    filter: Option<&str>,
) -> (tl::enums::MessagesFilter, Option<&'static str>, bool) {
    let filter_key = filter.unwrap_or("all").trim().to_ascii_lowercase();
    match filter_key.as_str() {
        "photos" => (tl::enums::MessagesFilter::InputMessagesFilterPhotos, None, true),
        "video" => (tl::enums::MessagesFilter::InputMessagesFilterVideo, None, true),
        "files" => (tl::enums::MessagesFilter::InputMessagesFilterDocument, None, true),
        "links" => (tl::enums::MessagesFilter::InputMessagesFilterUrl, None, true),
        "voice" => (tl::enums::MessagesFilter::InputMessagesFilterRoundVoice, None, true),
        "music" => (tl::enums::MessagesFilter::InputMessagesFilterMusic, None, true),
        // grammers-client 0.12 exposes peer scopes only through local filtering.
        "channels" => (tl::enums::MessagesFilter::InputMessagesFilterEmpty, Some("channel"), false),
        "groups" => (tl::enums::MessagesFilter::InputMessagesFilterEmpty, Some("group"), false),
        "users" => (tl::enums::MessagesFilter::InputMessagesFilterEmpty, Some("user"), false),
        _ => (tl::enums::MessagesFilter::InputMessagesFilterEmpty, None, false),
    }
}

pub async fn search_global_page(tg: &Telegram, slot: Option<&str>, query: &str, limit: usize, filter: Option<&str>, cursor: Option<&str>) -> Result<SearchGlobalPage, UiError> {
    let query = query.trim().to_owned();
    if query.len() > 256 {
        return Err(UiError::new("BAD_REQUEST", "search query is too long"));
    }
    let filter_key = filter.unwrap_or("all").trim().to_ascii_lowercase();
    let (tl_filter, peer_kind_filter, allow_empty_query) = classify_search_global_filter(Some(&filter_key));
    if !allow_empty_query && query.chars().count() < 2 { return Ok(SearchGlobalPage { messages: Vec::new(), next_cursor: None, has_more: false }); }
    let page_limit = limit.clamp(1, 100);
    let handles = handles_for_action(tg, slot).await?;
    forget_old_search_cursors(&handles.slot, handles.generation);
    let owner = search_owner(&handles.slot, handles.generation, None, &query, &filter_key);
    let (cursor_arc, token) = if let Some(cursor_token) = cursor {
        (lookup_search_cursor(cursor_token, &owner).ok_or_else(invalid_search_cursor)?, cursor_token.to_owned())
    } else {
        let state = SearchCursorState { peer_id: None, iter: SearchCursorIter::Global(handles.client.search_all_messages().query(&query).filter(tl_filter)), buffer: PageBuffer::default() };
        let (token, cursor_arc) = new_search_cursor(tg, owner, state)?;
        (cursor_arc, token)
    };
    let _private = cursor.is_none().then(|| UnpublishedCursor(token.clone(), cursor_arc.clone()));
    fetch_search_global_page(tg, handles, cursor_arc, token, page_limit, peer_kind_filter).await
}

async fn fetch_search_global_page(tg: &Telegram, handles: crate::tg::Handles, cursor: std::sync::Arc<SearchCursor>, token: String, page_limit: usize, peer_kind_filter: Option<&str>) -> Result<SearchGlobalPage, UiError> {
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    let mut state = cursor.lock().await;
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    if !search_cursor_is_registered(&token, &cursor) { return Err(invalid_search_cursor()); }
    let SearchCursorState { iter: cursor_iter, buffer, .. } = &mut *state;
    let SearchCursorIter::Global(iter) = cursor_iter else { return Err(invalid_search_cursor()); };
    let mut source = GlobalSearchSource { iter, peer_kind_filter };
    let fill = fill_page(&mut source, buffer, page_limit, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || {
        if tg.slot_is_current(&handles.slot, handles.generation) { Ok(()) } else { Err(stale_search_account()) }
    }).await;
    if !tg.slot_is_current(&handles.slot, handles.generation) { forget_search_cursor(&token, &handles.slot, handles.generation); return Err(stale_search_account()); }
    fill?;
    let (rows, more) = state.buffer.commit(page_limit);
    let messages = rows.into_iter().map(|row| match row { SearchCursorRow::Global(message) => Ok(message), _ => Err(invalid_search_cursor()) }).collect::<Result<Vec<_>, _>>()?;
    let next_cursor = finish_search_cursor(&token, &cursor, more)?;
    Ok(SearchGlobalPage { messages, next_cursor, has_more: more })
}

/// A pin operation must never replace the filter with an old UI snapshot.
#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum SaveFolderInput {
    Pin {
        id: i32,
        #[serde(rename = "pinChange")]
        pin_change: FolderPinChange,
    },
    Edit(FolderEditInput),
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPinChange {
    peer_id: i64,
    pinned: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEditInput {
    pub id: Option<i32>,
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
    pub include: Vec<i64>,
    pub pinned_peers: Vec<i64>,
    pub exclude: Vec<i64>,
}

fn normalize_folder_title(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(UiError::new(
            "INVALID_FOLDER",
            "Название папки не может быть пустым",
        ));
    }
    Ok(trimmed.chars().take(12).collect())
}

fn normalize_folder_emoticon(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn dedup_i64(ids: &[i64]) -> Vec<i64> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if seen.insert(id) {
            out.push(id);
        }
    }
    out
}

fn partition_folder_peers(pinned_peers: &[i64], include: &[i64]) -> (Vec<i64>, Vec<i64>) {
    let pinned = dedup_i64(pinned_peers);
    let pinned_set: std::collections::HashSet<i64> = pinned.iter().copied().collect();
    let mut seen_include = std::collections::HashSet::new();
    let mut rest = Vec::with_capacity(include.len());
    for &id in include {
        if !pinned_set.contains(&id) && seen_include.insert(id) {
            rest.push(id);
        }
    }
    (pinned, rest)
}

fn next_available_folder_id(existing: &[chats::Folder]) -> Result<i32, UiError> {
    let used: std::collections::HashSet<i32> = existing.iter().map(|f| f.id).collect();
    (2..=255)
        .find(|id| !used.contains(id))
        .ok_or_else(|| UiError::new("INVALID_FOLDER", "Достигнут лимит папок"))
}

fn build_dialog_filters_order(order: &[i32]) -> Vec<i32> {
    let mut full_order = Vec::with_capacity(1 + order.len());
    let mut seen = std::collections::HashSet::new();
    if !order.contains(&0) {
        full_order.push(0);
    }
    for &id in order {
        if (id == 0 || id >= 2) && seen.insert(id) {
            full_order.push(id);
        }
    }
    full_order
}

async fn resolve_folder_peers(
    handles: &crate::tg::Handles,
    self_id: i64,
    ids: &[i64],
) -> Result<Vec<tl::enums::InputPeer>, UiError> {
    let mut out = Vec::with_capacity(ids.len());
    for &pid in ids {
        if pid == self_id {
            out.push(tl::enums::InputPeer::PeerSelf);
        } else {
            let peer = resolve_peer(handles, pid).await?;
            out.push((&peer).into());
        }
    }
    Ok(out)
}

pub(crate) async fn editable_folder(
    handles: &crate::tg::Handles,
    id: i32,
) -> Result<tl::types::DialogFilter, UiError> {
    let tl::enums::messages::DialogFilters::Filters(current) = handles
        .client
        .invoke(&tl::functions::messages::GetDialogFilters {})
        .await?;
    crate::folder_membership::editable_filter(current.filters, id)
}

/// Change exactly one membership in the latest Telegram filter. A repeated
/// unpin must not re-add a peer that has since been removed on another device.
fn apply_folder_pin(
    filter: &mut tl::types::DialogFilter,
    self_id: i64,
    peer_id: i64,
    pin: Option<tl::enums::InputPeer>,
) -> bool {
    let target = |p: &tl::enums::InputPeer| chats::input_peer_id(p, self_id) == Some(peer_id);
    let index = filter.pinned_peers.iter().position(target);
    if let Some(peer) = pin {
        if index.is_some() {
            return false;
        }
        filter.include_peers.retain(|p| !target(p));
        filter.exclude_peers.retain(|p| !target(p));
        filter.pinned_peers.insert(0, peer);
    } else if let Some(index) = index {
        let peer = filter.pinned_peers.remove(index);
        filter.pinned_peers.retain(|p| !target(p));
        if !filter
            .include_peers
            .iter()
            .chain(&filter.exclude_peers)
            .any(target)
        {
            filter.include_peers.push(peer);
        }
    } else {
        return false;
    }
    true
}

async fn folder_from_edit(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    self_id: i64,
    input: FolderEditInput,
) -> Result<tl::types::DialogFilter, UiError> {
    let slot = Some(handles.slot.as_str());
    let title = normalize_folder_title(&input.title)?;
    let clean_emoticon = normalize_folder_emoticon(input.emoticon.as_deref());
    let id = match input.id {
        Some(id) if id >= 2 => id,
        Some(_) => {
            return Err(UiError::new(
                "INVALID_FOLDER",
                "Некорректный идентификатор папки",
            ));
        }
        None => {
            let existing = chats::folders(tg, slot, self_id).await?;
            next_available_folder_id(&existing)?
        }
    };

    let (pinned_ids, include_ids) = partition_folder_peers(&input.pinned_peers, &input.include);
    let exclude_ids = dedup_i64(&input.exclude);

    let pinned_peers = resolve_folder_peers(handles, self_id, &pinned_ids).await?;
    let include_peers = resolve_folder_peers(handles, self_id, &include_ids).await?;
    let exclude_peers = resolve_folder_peers(handles, self_id, &exclude_ids).await?;
    let mut color = None;
    let mut title_noanimate = false;
    let mut entities = Vec::new();
    if input.id.is_some() {
        let existing = editable_folder(handles, id).await?;
        color = existing.color;
        title_noanimate = existing.title_noanimate;
        let tl::enums::TextWithEntities::Entities(old) = existing.title;
        if old.text == title {
            entities = old.entities;
        }
    }

    Ok(tl::types::DialogFilter {
        contacts: input.contacts,
        non_contacts: input.non_contacts,
        groups: input.groups,
        broadcasts: input.channels,
        bots: input.bots,
        exclude_muted: input.exclude_muted,
        exclude_read: input.exclude_read,
        exclude_archived: input.exclude_archived,
        title_noanimate,
        id,
        title: tl::enums::TextWithEntities::Entities(tl::types::TextWithEntities {
            text: title,
            entities,
        }),
        emoticon: clean_emoticon,
        color,
        pinned_peers,
        include_peers,
        exclude_peers,
    })
}

/// Creates or updates a Telegram chat folder and returns the refreshed folder list.
pub async fn save_folder(
    tg: &Telegram,
    slot: Option<&str>,
    _self_id: i64,
    input: SaveFolderInput,
) -> Result<Vec<chats::Folder>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let _folder_write = crate::folder_membership::lock_slot_write(&handles.slot).await?;
    let self_id = handles.self_id;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let slot = Some(handles.slot.as_str());
    let filter = match input {
        SaveFolderInput::Edit(input) => folder_from_edit(tg, &handles, self_id, input).await?,
        SaveFolderInput::Pin { id, pin_change } => {
            if id < 2 || pin_change.peer_id == 0 {
                return Err(UiError::new("INVALID_FOLDER", "Некорректная папка или чат"));
            }
            let peer_id = pin_change.peer_id;
            // Resolve first so no other peer lookups delay the read-modify-write.
            let pin = if pin_change.pinned {
                Some(if peer_id == handles.self_id {
                    tl::enums::InputPeer::PeerSelf
                } else {
                    (&resolve_peer(&handles, peer_id).await?).into()
                })
            } else {
                None
            };
            let mut filter = editable_folder(&handles, id).await?;
            if !apply_folder_pin(&mut filter, handles.self_id, peer_id, pin) {
                return chats::folders(tg, slot, self_id).await;
            }
            filter
        }
    };
    let updated_folder_id = filter.id;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFilter {
            id: filter.id,
            filter: Some(tl::enums::DialogFilter::Filter(filter)),
        })
        .await?;

    crate::folder_membership::note_folder_write(
        &handles.slot,
        handles.generation,
        updated_folder_id,
    );

    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    chats::folders(tg, slot, self_id).await
}

/// Deletes a Telegram chat folder and returns the refreshed folder list.
pub async fn delete_folder(
    tg: &Telegram,
    slot: Option<&str>,
    _self_id: i64,
    folder_id: i32,
) -> Result<Vec<chats::Folder>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let _folder_write = crate::folder_membership::lock_slot_write(&handles.slot).await?;
    let self_id = handles.self_id;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let resolved_slot = Some(handles.slot.as_str());
    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFilter {
            id: folder_id,
            filter: None,
        })
        .await?;
    crate::folder_membership::note_folder_write(&handles.slot, handles.generation, folder_id);
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    chats::folders(tg, resolved_slot, self_id).await
}

/// Updates the server-side order of Telegram chat folders and returns the refreshed list.
pub async fn reorder_folders(
    tg: &Telegram,
    slot: Option<&str>,
    _self_id: i64,
    order: Vec<i32>,
) -> Result<Vec<chats::Folder>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let _folder_write = crate::folder_membership::lock_slot_write(&handles.slot).await?;
    let self_id = handles.self_id;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let resolved_slot = Some(handles.slot.as_str());
    let full_order = build_dialog_filters_order(&order);
    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFiltersOrder { order: full_order })
        .await?;
    crate::folder_membership::note_folder_order_write(
        &handles.slot,
        handles.generation,
        &order,
    );
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    chats::folders(tg, resolved_slot, self_id).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn album_media_replacements_preserve_telegram_album_categories() {
        assert!(super::album_media_replacement_allowed("document", false, false));
        assert!(!super::album_media_replacement_allowed("document", true, false));
        assert!(!super::album_media_replacement_allowed("document", false, true));

        for old_kind in ["photo", "video"] {
            assert!(super::album_media_replacement_allowed(old_kind, true, false));
            assert!(super::album_media_replacement_allowed(old_kind, false, true));
            assert!(!super::album_media_replacement_allowed(old_kind, false, false));
        }
        assert!(!super::album_media_replacement_allowed("audio", false, false));
        assert!(!super::album_media_replacement_allowed("voice", false, false));
    }

    #[test]
    fn media_requests_keep_the_callers_id_and_forum_reply() {
        use super::tl::enums::{InputMedia, InputReplyTo};
        use grammers_session::types::{PeerAuth, PeerId, PeerRef};

        let peer = PeerRef {
            id: PeerId::user(42).unwrap(),
            auth: PeerAuth::default(),
        };
        let id = super::generate_random_id();
        for _ in 0..2 {
            let req = super::send_media_request(&peer, InputMedia::Empty, id, Some(7), Some(9));
            assert_eq!(req.random_id, id);
            let Some(InputReplyTo::Message(reply)) = req.reply_to else {
                panic!("missing reply");
            };
            assert_eq!((reply.reply_to_msg_id, reply.top_msg_id), (9, Some(7)));
            assert!(!req.silent && !req.clear_draft && !req.background);
            assert!(req.schedule_date.is_none() && req.entities.is_none() && req.message.is_empty());
        }
    }

    #[test]
    fn single_and_batch_ids_share_one_sequence_across_threads() {
        let ids = std::thread::scope(|scope| {
            let batch = scope.spawn(|| super::generate_random_ids(256));
            let singles = (0..256)
                .map(|_| super::generate_random_id())
                .collect::<Vec<_>>();
            singles
                .into_iter()
                .chain(batch.join().unwrap())
                .collect::<std::collections::HashSet<_>>()
        });
        assert_eq!(ids.len(), 512);
    }

    #[test]
    fn normalize_batch_ids_deduplicates_preserves_order_and_rejects_non_positive() {
        let out = super::normalize_batch_ids(&[42, 7, 42, 101, 7, 1]).unwrap();
        assert_eq!(out, vec![42, 7, 101, 1]);
        assert!(super::normalize_batch_ids(&[0, 1]).is_err());
        assert!(super::normalize_batch_ids(&[-5, 1]).is_err());
        let many: Vec<i32> = (1..=250).collect();
        let chunks: Vec<usize> = super::normalize_batch_ids(&many)
            .unwrap()
            .chunks(super::MAX_TG_BATCH_IDS)
            .map(|c| c.len())
            .collect();
        assert_eq!(chunks, vec![100, 100, 50]);
    }

    #[test]
    fn upload_io_preserves_network_errors_for_the_outbox() {
        let interruption = grammers_client::InvocationError::Io(std::io::Error::other("connection lost"));
        let rpc = super::upload_stream_error(std::io::Error::other(interruption));
        let file = super::upload_stream_error(std::io::Error::other("local read failed"));
        assert_eq!(rpc.code, "NETWORK");
        assert_eq!(file.code, "UPLOAD_FAILED");
    }
    use super::{
        AlbumItem, SendEcho, WaitingUploadMeta, accepted_pending_row,
        archive, cache_sent_rows_with, classify_send_response, clear_history, clear_history_until_done,
        delete_messages, discard_staged, discard_uploads, drain_ready_uploads, edit_message, forward,
        invoke_accepted, invoke_accepted_vote, mark_unread, pin_dialog, pin_message, raw_uploaded_document,
        reaction_allowlist, react, select_upload_evictions, send_file, send_voice, set_typing,
        stage_chunk, staging_path, upload_metadata, validate_album_items,
        OutgoingFile,
    };

    #[test]
    fn history_delivery_own_edit_never_overwrites_a_later_edit_or_preserved_deletion() {
        use crate::store::chats as cache;
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = accepted_pending_row(42, 100, "initial".into(), None);
        row.id = 1;
        cache::save_messages(&mut conn, &[row]).unwrap();
        let first = super::edit_base(&conn, 42, 1).unwrap();
        let second = super::edit_base(&conn, 42, 1).unwrap();
        super::cache_confirmed_edit(&conn, 42, 1, second, "newer", &[]).unwrap();
        super::cache_confirmed_edit(&conn, 42, 1, first, "late", &[]).unwrap();
        let before_delete = super::edit_base(&conn, 42, 1).unwrap();
        cache::mark_messages_deleted_inner(&conn, Some(42), &[1]).unwrap();
        super::cache_confirmed_edit(&conn, 42, 1, before_delete, "late again", &[]).unwrap();
        let latest = cache::get_message(&conn, 42, 1).unwrap();
        assert!(latest.deleted);
        assert_eq!(latest.text, "newer");
        assert_eq!(cache::load_revisions(&conn, 42, 1).unwrap().len(), 1);
    }

    #[test]
    fn accepted_media_edit_without_echo_clears_only_the_matching_old_cache() {
        use crate::store::chats as cache;
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        let mut old = accepted_pending_row(42, 100, "old attachment".into(), None);
        old.id = 1;
        old.kind = "photo".into();
        old.file_name = "old.jpg".into();
        old.media_path = Some("cache/messages/42_1.jpg".into());
        old.stripped = Some("old-thumbnail".into());
        cache::save_messages(&mut conn, &[old]).unwrap();

        let base = super::media_edit_base(&conn, 42, 1).unwrap().unwrap();
        super::clear_unresolved_media_edit_cache(&conn, 42, 1, base.clone()).unwrap();
        let saved = cache::get_message_checked(&conn, 42, 1).unwrap().unwrap();
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped, None);

        let mut next = accepted_pending_row(42, 101, "same old metadata".into(), None);
        next.id = 2;
        next.kind = "photo".into();
        next.media_path = Some("cache/messages/42_2.jpg".into());
        next.stripped = Some("old-thumbnail".into());
        cache::save_messages(&mut conn, &[next]).unwrap();
        let stale_base = super::media_edit_base(&conn, 42, 2).unwrap().unwrap();
        conn.execute(
            "UPDATE messages SET media_path = ?3, stripped = ?4 WHERE peer_id = ?1 AND id = ?2",
            rusqlite::params![42, 2, "cache/messages/42_2.jpg", "fresh-thumbnail"],
        ).unwrap();
        super::clear_unresolved_media_edit_cache(&conn, 42, 2, stale_base).unwrap();
        let saved = cache::get_message_checked(&conn, 42, 2).unwrap().unwrap();
        assert_eq!(saved.media_path.as_deref(), Some("cache/messages/42_2.jpg"));
        assert_eq!(saved.stripped.as_deref(), Some("fresh-thumbnail"));

        let mut retained = accepted_pending_row(42, 102, "retained".into(), None);
        retained.id = 3;
        retained.kind = "photo".into();
        retained.media_path = Some("deleted_media/slot/42_3.jpg".into());
        retained.stripped = Some("retained-thumbnail".into());
        cache::save_messages(&mut conn, &[retained]).unwrap();
        let retained_base = super::media_edit_base(&conn, 42, 3).unwrap().unwrap();
        super::clear_unresolved_media_edit_cache(&conn, 42, 3, retained_base).unwrap();
        let saved = cache::get_message_checked(&conn, 42, 3).unwrap().unwrap();
        assert_eq!(saved.media_path.as_deref(), Some("deleted_media/slot/42_3.jpg"));
        assert_eq!(saved.stripped.as_deref(), Some("retained-thumbnail"));
    }

    #[test]
    fn shred_edits_follow_the_requested_order_and_clear_formatting() {
        let peer = grammers_session::types::PeerRef {
            id: grammers_session::types::PeerId::user(42).unwrap(),
            auth: grammers_session::types::PeerAuth::default(),
        };
        let requests = super::shred_edit_requests(&peer, 7);
        assert_eq!(
            requests.each_ref().map(|request| request.message.as_deref()),
            [Some("."), Some(","), Some("777")],
        );
        for request in requests {
            assert_eq!(request.id, 7);
            assert_eq!(request.entities, Some(Vec::new()));
            assert!(request.no_webpage);
        }
    }

    #[test]
    fn forwards_restricted_matches_only_the_restricted_error() {
        let restricted = grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: "CHAT_FORWARDS_RESTRICTED".into(),
            value: None,
            caused_by: None,
        });
        assert!(super::forwards_restricted(&restricted));
        assert_eq!(super::forwarding_error(restricted).code, "MEDIA_PROTECTED");
        let other = grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: "MESSAGE_EMPTY".into(),
            value: None,
            caused_by: None,
        });
        assert!(!super::forwards_restricted(&other));
    }

    fn updates_response(updates: Vec<grammers_client::tl::enums::Update>) -> grammers_client::tl::enums::Updates {
        grammers_client::tl::types::Updates {
            updates,
            users: Vec::new(),
            chats: Vec::new(),
            date: 1,
            seq: 1,
        }
        .into()
    }

    fn album_item(token: &str) -> AlbumItem {
        AlbumItem {
            token: token.to_owned(),
            as_photo: true,
            video: String::new(),
            spoiler: false,
        }
    }

    fn uploaded_file(name: &str) -> grammers_client::media::Uploaded {
        grammers_client::media::Uploaded::from_raw(
            grammers_client::tl::types::InputFile {
                id: 1,
                parts: 1,
                name: name.to_owned(),
                md5_checksum: String::new(),
            }
            .into(),
        )
    }

    #[test]
    fn album_items_are_counted_and_deduplicated_before_network() {
        assert_eq!(validate_album_items(&[album_item("a")]).unwrap_err().code, "ALBUM_INVALID");
        assert_eq!(
            validate_album_items(&(0..11).map(|index| album_item(&index.to_string())).collect::<Vec<_>>())
                .unwrap_err()
                .code,
            "ALBUM_INVALID"
        );
        assert_eq!(
            validate_album_items(&[album_item("same"), album_item("same")])
                .unwrap_err()
                .code,
            "ALBUM_DUPLICATE_TOKEN"
        );
        assert!(validate_album_items(&[album_item("a"), album_item("b")]).is_ok());
    }

    #[test]
    fn one_missing_album_token_does_not_drain_the_other_uploads() {
        let mut waiting = std::collections::HashMap::new();
        waiting.insert(crate::tg::upload_key("0", "present"), uploaded_file("a.jpg"));
        let items = vec![album_item("present"), album_item("missing")];
        let err = drain_ready_uploads(&mut waiting, "0", &items)
            .expect_err("the album is not ready");
        assert_eq!(err.code, "UPLOAD_FAILED");
        assert_eq!(waiting.len(), 1);
        assert!(waiting.contains_key(&crate::tg::upload_key("0", "present")));
    }

    #[test]
    fn waiting_room_policy_evicts_ttl_then_oldest_size_overflow() {
        let now = std::time::Instant::now();
        let mut metadata = std::collections::HashMap::new();
        for (token, age, bytes) in [("expired", 120, 1), ("old", 30, 60), ("middle", 20, 50), ("new", 10, 10)] {
            metadata.insert(
                crate::tg::upload_key("0", token),
                WaitingUploadMeta {
                    inserted: now - std::time::Duration::from_secs(age),
                    bytes,
                },
            );
        }
        let evicted = select_upload_evictions(
            &metadata,
            now,
            std::time::Duration::from_secs(60),
            3,
            100,
        );
        let evicted: std::collections::HashSet<_> = evicted.into_iter().collect();
        assert_eq!(evicted.len(), 2);
        assert!(evicted.contains(&crate::tg::upload_key("0", "expired")));
        assert!(evicted.contains(&crate::tg::upload_key("0", "old")));
    }

    #[test]
    fn waiting_room_policy_enforces_the_count_bound() {
        let now = std::time::Instant::now();
        let mut metadata = std::collections::HashMap::new();
        for (token, age) in [("old", 30), ("middle", 20), ("new", 10)] {
            metadata.insert(
                crate::tg::upload_key("0", token),
                WaitingUploadMeta {
                    inserted: now - std::time::Duration::from_secs(age),
                    bytes: 1,
                },
            );
        }
        let evicted = select_upload_evictions(
            &metadata,
            now,
            std::time::Duration::from_secs(60),
            2,
            100,
        );
        assert_eq!(evicted, vec![crate::tg::upload_key("0", "old")]);
    }

    #[test]
    fn discard_uploads_removes_metadata_only_for_the_requested_slot() {
        let dir = std::env::temp_dir().join(format!("project_alpha-upload-discard-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let now = std::time::Instant::now();
        for slot in ["0", "1"] {
            let key = crate::tg::upload_key(slot, "shared");
            tg.uploads.lock().unwrap().insert(key.clone(), uploaded_file("x.jpg"));
            upload_metadata()
                .lock()
                .unwrap()
                .insert(key, WaitingUploadMeta { inserted: now, bytes: 1 });
        }
        discard_uploads(&tg, "0", &["shared".to_owned()]).unwrap();
        assert!(!tg.uploads.lock().unwrap().contains_key(&crate::tg::upload_key("0", "shared")));
        assert!(tg.uploads.lock().unwrap().contains_key(&crate::tg::upload_key("1", "shared")));
        let metadata = upload_metadata().lock().unwrap();
        assert!(!metadata.contains_key(&crate::tg::upload_key("0", "shared")));
        assert!(metadata.contains_key(&crate::tg::upload_key("1", "shared")));
        drop(metadata);
        discard_uploads(&tg, "1", &["shared".to_owned()]).unwrap();
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn album_cancel_after_drain_does_not_delete_reused_uploads() {
        let dir = std::env::temp_dir().join(format!("project_alpha-upload-reuse-{}", rand::random::<u64>()));
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let slot = "111";
        let handles = tg.test_seed_connected_slot(slot, 111).await;
        let items = [album_item("a"), album_item("b")];
        let key = crate::tg::upload_key(slot, "a");
        for item in &items {
            let key = crate::tg::upload_key(slot, &item.token);
            tg.uploads.lock().unwrap().insert(key.clone(), uploaded_file("old.jpg"));
            upload_metadata().lock().unwrap().insert(key, WaitingUploadMeta {
                inserted: std::time::Instant::now(), bytes: 1,
            });
        }
        let uploaded = super::take_album_uploads(&tg, &handles, &items).unwrap();
        assert_eq!(uploaded.len(), 2);
        assert!(tg.uploads.lock().unwrap().is_empty());
        assert!(!upload_metadata().lock().unwrap().contains_key(&key));
        tg.bump_lifecycle(slot);
        tg.uploads.lock().unwrap().insert(key.clone(), uploaded_file("new.jpg"));
        drop(uploaded);
        let stale = super::take_album_uploads(&tg, &handles, &items).unwrap_err();
        let kept = tg.uploads.lock().unwrap().contains_key(&key);
        drop((handles, tg));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(stale.code, "ACCOUNT_GONE");
        assert!(kept, "a cancelled old album consumed a new upload using the same key");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn album_validation_failure_keeps_upload_and_metadata_for_retry() {
        let dir = std::env::temp_dir().join(format!("project_alpha-upload-retry-{}", rand::random::<u64>()));
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let handles = tg.test_seed_connected_slot("222", 222).await;
        let key = crate::tg::upload_key("222", "ready");
        tg.uploads.lock().unwrap().insert(key.clone(), uploaded_file("ready.jpg"));
        upload_metadata().lock().unwrap().insert(key.clone(), WaitingUploadMeta {
            inserted: std::time::Instant::now(), bytes: 1,
        });
        let items = [album_item("ready"), album_item("absent")];
        let result = super::take_album_uploads(&tg, &handles, &items);
        assert!(tg.uploads.lock().unwrap().contains_key(&key));
        assert!(upload_metadata().lock().unwrap().contains_key(&key));
        discard_uploads(&tg, "222", &["ready".into()]).unwrap();
        drop((handles, tg));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(result.unwrap_err().code, "UPLOAD_FAILED");
    }

    #[tokio::test]
    async fn accepted_send_fires_offline_before_failed_cache_and_keeps_rows() {
        let events = std::cell::RefCell::new(Vec::new());
        let response = invoke_accepted(
            || {
                events.borrow_mut().push("rpc");
                async { Ok::<_, crate::error::UiError>(grammers_client::tl::enums::Updates::TooLong) }
            },
            || events.borrow_mut().push("offline"),
        )
        .await
        .expect("the RPC was accepted");
        assert_eq!(response, grammers_client::tl::enums::Updates::TooLong);

        let mut row = accepted_pending_row(9, 11, "sent".to_owned(), None);
        row.id = 55;
        let rows = vec![row];
        let expected = rows.clone();
        cache_sent_rows_with(&rows, |saved| {
            assert!(std::ptr::eq(saved, rows.as_slice()));
            events.borrow_mut().push("cache");
            Err(crate::error::UiError::new("STORAGE", "injected cache failure"))
        });
        assert_eq!(rows, expected, "a cache failure cannot retract an accepted send");
        assert_eq!(events.into_inner(), vec!["rpc", "offline", "cache"]);
    }

    #[tokio::test]
    async fn accepted_vote_variants_fire_offline_before_updates_without_send_errors() {
        use grammers_client::tl;

        let message_id = || {
            tl::types::UpdateMessageId {
                id: 7,
                random_id: 11,
            }
            .into()
        };
        let cases = vec![
            ("updates", updates_response(vec![message_id()]), 1),
            (
                "combined",
                tl::types::UpdatesCombined {
                    updates: vec![message_id()],
                    users: Vec::new(),
                    chats: Vec::new(),
                    date: 1,
                    seq_start: 1,
                    seq: 1,
                }
                .into(),
                1,
            ),
            (
                "short",
                tl::types::UpdateShort {
                    update: message_id(),
                    date: 1,
                }
                .into(),
                1,
            ),
            (
                "short-sent-message",
                tl::types::UpdateShortSentMessage {
                    out: true,
                    id: 7,
                    pts: 1,
                    pts_count: 1,
                    date: 1,
                    media: None,
                    entities: None,
                    ttl_period: None,
                }
                .into(),
                0,
            ),
            ("too-long", tl::enums::Updates::TooLong, 0),
            (
                "short-message",
                tl::types::UpdateShortMessage {
                    out: true,
                    mentioned: false,
                    media_unread: false,
                    silent: false,
                    id: 7,
                    user_id: 1,
                    message: String::new(),
                    pts: 1,
                    pts_count: 1,
                    date: 1,
                    fwd_from: None,
                    via_bot_id: None,
                    reply_to: None,
                    entities: None,
                    ttl_period: None,
                }
                .into(),
                0,
            ),
            (
                "short-chat-message",
                tl::types::UpdateShortChatMessage {
                    out: true,
                    mentioned: false,
                    media_unread: false,
                    silent: false,
                    id: 7,
                    from_id: 1,
                    chat_id: 2,
                    message: String::new(),
                    pts: 1,
                    pts_count: 1,
                    date: 1,
                    fwd_from: None,
                    via_bot_id: None,
                    reply_to: None,
                    entities: None,
                    ttl_period: None,
                }
                .into(),
                0,
            ),
        ];

        for (name, response, expected_updates) in cases {
            let events = std::cell::RefCell::new(Vec::new());
            let result = invoke_accepted_vote(
                || {
                    events.borrow_mut().push("rpc");
                    async move { Ok::<_, crate::error::UiError>(response) }
                },
                || events.borrow_mut().push("offline"),
                |updates| {
                    assert_eq!(updates.len(), expected_updates, "{name}");
                    events.borrow_mut().push("cache");
                },
            )
            .await;
            assert!(result.is_ok(), "accepted {name} response became a send error");
            assert_eq!(events.into_inner(), vec!["rpc", "offline", "cache"], "{name}");
        }
    }

    #[test]
    fn pending_rows_are_not_written_to_the_message_cache() {
        let rows = vec![accepted_pending_row(9, 11, "pending".to_owned(), None)];
        cache_sent_rows_with(&rows, |_| {
            panic!("a negative local id must never reach save_messages")
        });
        let mut sent = rows[0].clone();
        sent.id = 83;
        let mut zero = sent.clone();
        zero.id = 0;
        let mut saved = Vec::new();
        cache_sent_rows_with(&[rows[0].clone(), sent, zero], |confirmed| {
            saved.extend(confirmed.iter().map(|row| row.id));
            Ok(())
        });
        assert_eq!(saved, [83]);
    }

    #[test]
    fn accepted_pending_rows_have_negative_local_ids() {
        let row = accepted_pending_row(9, 11, "caption".to_owned(), Some(4));
        assert!(row.id < 0, "a local pending id cannot be mistaken for a Telegram id");
        assert_eq!(row.peer_id, 9);
        assert_eq!(row.text, "caption");
        assert_eq!(row.reply_to_id, Some(4));
        assert!(row.outgoing);
    }

    #[test]
    fn raw_document_media_keeps_its_name_mime_and_attributes() {
        use grammers_client::tl;
        let uploaded = grammers_client::media::Uploaded::from_raw(
            tl::types::InputFile {
                id: 1,
                parts: 1,
                name: "movie.mp4".to_owned(),
                md5_checksum: String::new(),
            }
            .into(),
        );
        let media = raw_uploaded_document(
            uploaded,
            "video/mp4".to_owned(),
            vec![grammers_client::media::Attribute::Video {
                round_message: false,
                supports_streaming: true,
                duration: std::time::Duration::from_secs(3),
                w: 640,
                h: 480,
            }
            .into()],
            false,
        );
        let tl::enums::InputMedia::UploadedDocument(document) = media else {
            panic!("expected an uploaded document");
        };
        assert_eq!(document.mime_type, "video/mp4");
        assert_eq!(document.attributes.len(), 2);
        assert!(matches!(
            &document.attributes[0],
            tl::enums::DocumentAttribute::Filename(name) if name.file_name == "movie.mp4"
        ));
        assert!(matches!(
            &document.attributes[1],
            tl::enums::DocumentAttribute::Video(video) if video.w == 640 && video.h == 480
        ));
    }

    #[test]
    fn uploaded_photo_and_document_keep_the_requested_spoiler_flag() {
        use grammers_client::tl;
        for spoiler in [false, true] {
            let mut file = OutgoingFile {
                peer_id: 1, name: "photo.jpg".into(), caption: String::new(),
                reply_to: None, topic_id: None, as_photo: true, spoiler,
                token: "token".into(), video: None, silent: false, schedule_date: None,
            };
            let photo = file.uploaded_media(uploaded_file(&file.name));
            assert!(matches!(photo, tl::enums::InputMedia::UploadedPhoto(m) if m.spoiler == spoiler));

            file.as_photo = false;
            file.name = "video.mp4".into();
            file.video = Some((5, 640, 480));
            let video = file.uploaded_media(uploaded_file(&file.name));
            let tl::enums::InputMedia::UploadedDocument(doc) = video else { panic!("expected video") };
            assert_eq!(doc.spoiler, spoiler);
            assert!(doc.attributes.iter().any(|a| matches!(a, tl::enums::DocumentAttribute::Video(_))));
        }
    }

    #[test]
    fn album_references_apply_each_items_spoiler_after_conversion() {
        use grammers_client::{media::Media, tl};
        let photo = tl::types::MessageMediaPhoto {
            spoiler: false, live_photo: false, ttl_seconds: None, video: None,
            photo: Some(tl::types::PhotoEmpty { id: 10 }.into()),
        };
        let video = tl::types::MessageMediaDocument {
            nopremium: false, spoiler: false, video: true, round: false, voice: false,
            document: Some(tl::types::DocumentEmpty { id: 20 }.into()), alt_documents: None,
            ttl_seconds: None, video_cover: None, video_timestamp: None,
        };
        for spoiler in [true, false] {
            let photo = Media::from_raw(photo.clone().into()).unwrap();
            let video = Media::from_raw(video.clone().into()).unwrap();
            assert!(matches!(super::album_media_reference(photo, spoiler),
                Some(tl::enums::InputMedia::Photo(m)) if m.spoiler == spoiler));
            assert!(matches!(super::album_media_reference(video, spoiler),
                Some(tl::enums::InputMedia::Document(m)) if m.spoiler == spoiler));
        }
    }

    fn new_echo(id: i32, user: i64, scheduled: bool) -> grammers_client::tl::enums::Update {
        use grammers_client::tl;
        let sender = tl::types::PeerUser { user_id: 917 }.into();
        let recipient = tl::types::PeerUser { user_id: user }.into();
        let mut message = crate::chats::test_raw_msg(id, Some(sender), recipient, "test", None);
        if let tl::enums::Message::Message(raw) = &mut message {
            raw.out = true;
        }
        if scheduled {
            tl::types::UpdateNewScheduledMessage { message }.into()
        } else {
            tl::types::UpdateNewMessage { message, pts: 1, pts_count: 1 }.into()
        }
    }

    #[test]
    fn scheduled_echo_ignores_unrelated_live_updates() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 11, random_id: 51 }.into(),
            new_echo(11, 123, true),
            new_echo(99, 123, false),
            new_echo(11, 456, false),
        ]);
        assert_eq!(classify_send_response(response, &[51], 123, true), SendEcho::Pending);
    }

    #[test]
    fn scheduled_echo_never_resolves_against_regular_history() {
        let response = updates_response(vec![new_echo(11, 123, true)]);
        assert_eq!(classify_send_response(response, &[51], 123, true), SendEcho::Pending);
    }

    #[test]
    fn foreign_echo_cannot_replace_our_mapping() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 7, random_id: 313 }.into(),
            new_echo(7, 123, false),
        ]);
        assert_eq!(classify_send_response(response, &[51], 123, false), SendEcho::Pending);
    }

    #[test]
    fn partial_echo_cannot_assign_an_unrelated_id_to_an_unmapped_album_item() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 7, random_id: 313 }.into(),
            new_echo(8, 123, false),
        ]);
        assert_eq!(classify_send_response(response, &[313, 51], 123, false), SendEcho::Ids(vec![7]));
    }

    #[test]
    fn updates_echo_preserves_random_id_order() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 102, random_id: 12 }.into(),
            tl::types::UpdateMessageId { id: 101, random_id: 11 }.into(),
        ]);
        assert_eq!(classify_send_response(response, &[11, 12], 123, false), SendEcho::Ids(vec![101, 102]));
    }

    #[test]
    fn combined_echo_falls_back_to_the_new_message_id() {
        use grammers_client::tl;
        let response = tl::types::UpdatesCombined {
            updates: vec![tl::types::UpdateNewMessage {
                message: tl::enums::Message::Empty(tl::types::MessageEmpty { id: 77, peer_id: None }),
                pts: 1,
                pts_count: 1,
            }
            .into()],
            users: Vec::new(),
            chats: Vec::new(),
            date: 1,
            seq_start: 1,
            seq: 1,
        }
        .into();
        assert_eq!(classify_send_response(response, &[11], 123, false), SendEcho::Ids(vec![77]));
    }

    #[test]
    fn short_sent_message_is_a_real_echo() {
        let response = grammers_client::tl::types::UpdateShortSentMessage {
            out: true,
            id: 42,
            pts: 1,
            pts_count: 1,
            date: 123,
            media: None,
            entities: None,
            ttl_period: None,
        }
        .into();
        let SendEcho::Short(short) = classify_send_response(response, &[11], 123, false) else {
            panic!("UpdateShortSentMessage must remain a concrete echo");
        };
        assert_eq!(short.id, 42);
    }

    #[test]
    fn too_long_is_accepted_pending() {
        assert_eq!(
            classify_send_response(grammers_client::tl::enums::Updates::TooLong, &[11], 123, false),
            SendEcho::Pending
        );
    }

    #[test]
    fn missing_echo_is_accepted_pending_not_zero_id() {
        assert_eq!(
            classify_send_response(updates_response(Vec::new()), &[11], 123, false),
            SendEcho::Pending
        );
        assert_eq!(
            classify_send_response(
                updates_response(vec![grammers_client::tl::types::UpdateMessageId {
                    id: 0,
                    random_id: 11,
                }
                .into()]),
                &[11],
                123,
                false,
            ),
            SendEcho::Pending
        );
    }

    #[test]
    fn scheduled_echo_requires_a_live_message_for_the_right_peer_and_mapping() {
        use grammers_client::tl;
        for (other_peer, other_id) in [(456, 11), (123, 99)] {
            let response = updates_response(vec![
                tl::types::UpdateMessageId { id: 11, random_id: 51 }.into(),
                new_echo(other_id, other_peer, false),
            ]);
            assert_eq!(classify_send_response(response, &[51], 123, true), SendEcho::Pending);
        }
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 11, random_id: 51 }.into(),
            new_echo(11, 123, false),
        ]);
        assert_eq!(classify_send_response(response, &[51], 123, true), SendEcho::Ids(vec![11]));
    }

    #[test]
    fn unmapped_live_echo_ignores_foreign_peers_and_ambiguous_results() {
        let response = updates_response(vec![new_echo(11, 456, false), new_echo(19, 123, false)]);
        assert_eq!(classify_send_response(response, &[51], 123, false), SendEcho::Ids(vec![19]));
        let response = updates_response(vec![new_echo(11, 123, false), new_echo(19, 123, false)]);
        assert_eq!(classify_send_response(response, &[51], 123, false), SendEcho::Pending);
    }

    #[test]
    fn scheduled_echo_rejects_a_placeholder_with_unknown_recipient() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 11, random_id: 51 }.into(),
            tl::types::UpdateNewMessage {
                message: tl::types::MessageEmpty { id: 11, peer_id: None }.into(),
                pts: 1, pts_count: 1,
            }.into(),
        ]);
        assert_eq!(classify_send_response(response, &[51], 123, true), SendEcho::Pending);
    }

    #[tokio::test]
    async fn clear_history_rejects_a_negative_terminal_offset() {
        let mut offsets = std::collections::VecDeque::from([12, -1]);
        let result = clear_history_until_done(|| {
            let offset = offsets.pop_front().unwrap();
            async move { Ok(offset) }
        }).await;
        assert_eq!(result.unwrap_err().code, "CLEAR_HISTORY_INCOMPLETE");
    }

    #[tokio::test]
    async fn clear_history_continues_beyond_fifty_steps() {
        let mut offsets: std::collections::VecDeque<i32> = (0..=51).rev().collect();
        let mut calls = 0;
        clear_history_until_done(|| {
            calls += 1;
            let offset = offsets.pop_front().expect("a response for every call");
            async move { Ok(offset) }
        })
        .await
        .expect("the final zero offset completes the clear");
        assert_eq!(calls, 52);
    }

    #[tokio::test]
    async fn clear_history_rejects_a_stagnant_offset() {
        let mut offsets = std::collections::VecDeque::from([7, 7]);
        let mut calls = 0;
        let err = clear_history_until_done(|| {
            calls += 1;
            let offset = offsets.pop_front().expect("a response for every call");
            async move { Ok(offset) }
        })
        .await
        .expect_err("an unchanged offset must not spin forever");
        assert_eq!(err.code, "CLEAR_HISTORY_INCOMPLETE");
        assert_eq!(calls, 2);
    }

    #[tokio::test]
    async fn clear_history_cap_is_an_explicit_incomplete_error() {
        let mut next = 1000;
        let err = clear_history_until_done(|| {
            next -= 1;
            let offset = next;
            async move { Ok(offset) }
        })
        .await
        .expect_err("the safety cap must not look like success");
        assert_eq!(err.code, "CLEAR_HISTORY_INCOMPLETE");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn forward_clear_and_edit_honor_the_explicit_slot() {
        let dir = std::env::temp_dir().join(format!("project_alpha-action-slot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let forward_err = Box::pin(forward(&tg, Some("../x"), 1, &[1], 2, false, false, None))
            .await
            .expect_err("forward must use handles_for for an explicit slot");
        assert_eq!(forward_err.code, "SLOT_INVALID");
        let clear_err = clear_history(&tg, Some("../x"), 1)
            .await
            .expect_err("clear must use handles_for for an explicit slot");
        assert_eq!(clear_err.code, "SLOT_INVALID");
        let edit_err = edit_message(&tg, Some("../x"), 1, 1, "hello")
            .await
            .expect_err("edit must use handles_for for an explicit slot");
        assert_eq!(edit_err.code, "SLOT_INVALID");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The dialog/message actions added by N-02/N-11 must route through
    /// handles_for (and its slot validation) when given an explicit slot,
    /// exactly like forward/clear/edit above.
    #[tokio::test(flavor = "multi_thread")]
    async fn dialog_and_message_actions_honor_the_explicit_slot() {
        let dir = std::env::temp_dir().join(format!("project_alpha-action-slot2-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let bad = "../x";
        let pin_dialog_err = pin_dialog(&tg, Some(bad), 1, true).await.expect_err("pin_dialog must validate the slot");
        assert_eq!(pin_dialog_err.code, "SLOT_INVALID");
        let mark_unread_err = mark_unread(&tg, Some(bad), 1, true).await.expect_err("mark_unread must validate the slot");
        assert_eq!(mark_unread_err.code, "SLOT_INVALID");
        let archive_err = archive(&tg, Some(bad), 1, true).await.expect_err("archive must validate the slot");
        assert_eq!(archive_err.code, "SLOT_INVALID");
        let typing_err = set_typing(&tg, Some(bad), 1, None).await.expect_err("set_typing must validate the slot");
        assert_eq!(typing_err.code, "SLOT_INVALID");
        let react_err = react(&tg, Some(bad), 1, 1, "👍", None).await.expect_err("react must validate the slot");
        assert_eq!(react_err.code, "SLOT_INVALID");
        let delete_err = delete_messages(&tg, Some(bad), 1, &[1], false, None).await.expect_err("delete_messages must validate the slot");
        assert_eq!(delete_err.code, "SLOT_INVALID");
        let pin_err = pin_message(&tg, Some(bad), 1, 1, true).await.expect_err("pin_message must validate the slot");
        assert_eq!(pin_err.code, "SLOT_INVALID");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edit_rejects_markup_whose_plain_text_is_empty() {
        let dir = std::env::temp_dir().join(format!("project_alpha-edit-empty-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        // M-1 keeps an empty marker pair ("****") literal, so the delimiters
        // around whitespace are the input whose plain text trims to nothing.
        let err = edit_message(&tg, None, 1, 1, "** **")
            .await
            .expect_err("markup around whitespace has no message text");
        assert_eq!(err.code, "MESSAGE_EMPTY");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edit_checks_the_utf16_length_of_plain_text() {
        let dir = std::env::temp_dir().join(format!("project_alpha-edit-length-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let too_long = "😀".repeat(2049);
        let err = edit_message(&tg, None, 1, 1, &too_long)
            .await
            .expect_err("4098 UTF-16 units exceed Telegram's limit");
        assert_eq!(err.code, "MESSAGE_TOO_LONG");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn file_caption_length_counts_plain_text_not_markup() {
        let dir = std::env::temp_dir().join(format!("project_alpha-caption-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let file = OutgoingFile {
            peer_id: 1,
            name: "x.txt".to_owned(),
            caption: "**a**".repeat(300),
            reply_to: None,
            topic_id: None,
            as_photo: false,
            spoiler: false,
            token: "caption".to_owned(),
            video: None,
            silent: false,
            schedule_date: None,
        };
        let err = send_file(&tg, "0", file, b"x")
            .await
            .expect_err("validation should pass and reach the unavailable account");
        assert_eq!(err.code, "NOT_AUTHORIZED");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The recording is rejected before any network is touched: a cancelled
    /// recorder must not dial Telegram. The parse-level check is the part a
    /// test can cover without a live connection.
    #[tokio::test(flavor = "multi_thread")]
    async fn send_voice_rejects_empty_bytes() {
        // A never-connected Telegram fails `handles()` with NOT_AUTHORIZED,
        // so reaching VOICE_EMPTY first proves the check precedes the dial.
        let dir = std::env::temp_dir().join(format!("project_alpha-voice-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = send_voice(&tg, "0", 1, None, &[], None)
            .await
            .expect_err("empty bytes are rejected");
        assert_eq!(err.code, "VOICE_EMPTY");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account checkout precedes the CPU-bound transcode. Otherwise a
    /// switch during conversion can upload the finished recording as Bob.
    /// Invalid input makes a post-transcode checkout return a different error,
    /// so this seam proves the ordering without a live Telegram connection.
    #[tokio::test(flavor = "multi_thread")]
    async fn send_voice_checks_out_slot_before_transcode() {
        let dir = std::env::temp_dir().join(format!("project_alpha-voice-slot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = send_voice(&tg, "missing", 1, None, b"not an opus recording", None)
            .await
            .expect_err("the unavailable account is rejected");
        assert_eq!(err.code, "NOT_AUTHORIZED");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reaction_allowlist_absent_field_means_unrestricted() {
        use grammers_client::tl::enums::ChatReactions;
        // An absent available_reactions flag means "no restriction" (full
        // picker), not "off": Telegram signals disabled with an explicit
        // ChatReactionsNone, never by omitting the field. With the account
        // state unknown the list is returned as the chat defines it.
        assert_eq!(reaction_allowlist(None, None), None);
        // Explicit chatReactionsNone => reactions switched off => empty picker.
        assert_eq!(reaction_allowlist(Some(ChatReactions::None), None), Some(Vec::new()));
    }

    /// A cached capability state for the pure filter tests; `pairs` are
    /// (emoji, requires Premium) exactly as the server lists them.
    fn reaction_account(premium: bool, pairs: &[(&str, bool)]) -> super::ReactionStateCache {
        super::ReactionStateCache {
            premium,
            free_map: pairs
                .iter()
                .map(|(emoji, premium)| ((*emoji).to_owned(), *premium))
                .collect(),
            hash: 0,
            fetched_at: std::time::Instant::now(),
        }
    }

    /// A chat-admin set of plain emoji reactions.
    fn chat_reactions_some(emojis: &[&str]) -> grammers_client::tl::enums::ChatReactions {
        use grammers_client::tl::{enums, types};
        enums::ChatReactions::Some(types::ChatReactionsSome {
            reactions: emojis
                .iter()
                .map(|emoji| {
                    enums::Reaction::Emoji(types::ReactionEmoji {
                        emoticon: (*emoji).to_owned(),
                    })
                })
                .collect(),
        })
    }

    #[test]
    fn reaction_allowlist_drops_premium_emojis_for_a_free_account() {
        let account = reaction_account(false, &[("👍", false), ("🍾", true), ("😂", false)]);
        assert_eq!(
            reaction_allowlist(
                Some(chat_reactions_some(&["👍", "🍾", "😂"])),
                Some(&account)
            ),
            Some(vec!["👍".to_owned(), "😂".to_owned()]),
            "the admin's order survives; only the premium emoji goes"
        );
    }

    #[test]
    fn reaction_allowlist_keeps_premium_emojis_for_a_premium_account() {
        let account = reaction_account(true, &[("👍", false), ("🍾", true), ("😂", false)]);
        assert_eq!(
            reaction_allowlist(
                Some(chat_reactions_some(&["👍", "🍾", "😂"])),
                Some(&account)
            ),
            Some(vec!["👍".to_owned(), "🍾".to_owned(), "😂".to_owned()])
        );
    }

    #[test]
    fn reaction_allowlist_keeps_emojis_the_server_does_not_list() {
        // The server list is a hint about Premium, not an authority on what a
        // chat's admins chose: an unknown emoji stays.
        let account = reaction_account(false, &[("👍", false)]);
        assert_eq!(
            reaction_allowlist(Some(chat_reactions_some(&["🫠"])), Some(&account)),
            Some(vec!["🫠".to_owned()])
        );
    }

    #[test]
    fn reaction_allowlist_matches_the_presentation_mark_across_spellings() {
        // The chat's copy carries U+FE0F and the server's map does not (or
        // the reverse): the normalized comparison still matches, so the
        // premium emoji is dropped instead of slipping through.
        let account = reaction_account(false, &[("\u{1F37E}", true)]);
        assert_eq!(
            reaction_allowlist(
                Some(chat_reactions_some(&["\u{1F37E}\u{fe0f}"])),
                Some(&account)
            ),
            Some(Vec::new())
        );
        let account = reaction_account(false, &[("\u{2764}\u{fe0f}", true)]);
        assert_eq!(
            reaction_allowlist(Some(chat_reactions_some(&["\u{2764}"])), Some(&account)),
            Some(Vec::new())
        );
        // But the picker keeps the server's OWN spelling: the window toggles
        // a reaction off by string-comparing a picker choice with the message
        // pills' emoticons, so normalizing here would break the heart case.
        let account = reaction_account(false, &[("\u{2764}\u{fe0f}", false)]);
        assert_eq!(
            reaction_allowlist(Some(chat_reactions_some(&["\u{2764}\u{fe0f}"])), Some(&account)),
            Some(vec!["\u{2764}\u{fe0f}".to_owned()])
        );
    }

    #[test]
    fn reaction_allowlist_filters_custom_reactions_out() {
        use grammers_client::tl::{enums, types};
        let account = reaction_account(true, &[("👍", false)]);
        let available = enums::ChatReactions::Some(types::ChatReactionsSome {
            reactions: vec![
                enums::Reaction::CustomEmoji(types::ReactionCustomEmoji { document_id: 5 }),
                enums::Reaction::Emoji(types::ReactionEmoji {
                    emoticon: "👍".to_owned(),
                }),
            ],
        });
        assert_eq!(
            reaction_allowlist(Some(available), Some(&account)),
            Some(vec!["👍".to_owned()])
        );
    }

    #[test]
    fn reaction_allowlist_falls_back_when_the_account_state_is_unknown() {
        // The RPC failed: today's behavior, never an empty picker.
        assert_eq!(
            reaction_allowlist(Some(chat_reactions_some(&["🍾", "👍"])), None),
            Some(vec!["🍾".to_owned(), "👍".to_owned()])
        );
    }

    #[test]
    fn reaction_allowlist_none_means_off() {
        let account = reaction_account(true, &[("👍", false)]);
        assert_eq!(
            reaction_allowlist(
                Some(grammers_client::tl::enums::ChatReactions::None),
                Some(&account)
            ),
            Some(Vec::new())
        );
    }

    #[test]
    fn reaction_allowlist_offers_only_free_reactions_in_unrestricted_chats() {
        use grammers_client::tl::{enums, types};
        let free = reaction_account(false, &[("👍", false), ("🍾", true), ("😂", false)]);
        // An absent field and ChatReactionsAll mean the same thing: any
        // standard emoji. A free account gets the server's free set (sorted,
        // so the picker cannot shuffle between launches); the premium one
        // stays unrestricted.
        assert_eq!(
            reaction_allowlist(None, Some(&free)),
            Some(vec!["👍".to_owned(), "😂".to_owned()])
        );
        let all = enums::ChatReactions::All(types::ChatReactionsAll { allow_custom: false });
        assert_eq!(
            reaction_allowlist(Some(all), Some(&free)),
            Some(vec!["👍".to_owned(), "😂".to_owned()])
        );
        let premium = reaction_account(true, &[("👍", false), ("🍾", true)]);
        assert_eq!(reaction_allowlist(None, Some(&premium)), None);
        // Unknown state: unrestricted, exactly as before the cache.
        assert_eq!(reaction_allowlist(None, None), None);
        // An empty server list must not empty the picker.
        let empty = reaction_account(false, &[]);
        assert_eq!(reaction_allowlist(None, Some(&empty)), None);
        // The unrestricted list carries the server's own spelling too — the
        // same raw strings the message pills compare against.
        let marked = reaction_account(false, &[("\u{2764}\u{fe0f}", false)]);
        assert_eq!(
            reaction_allowlist(None, Some(&marked)),
            Some(vec!["\u{2764}\u{fe0f}".to_owned()])
        );
        // "paid" is a separate TL constructor, never a real emoticon: a
        // hypothetical entry in the free map must not reach the strip
        // (symmetric with the `react` guard).
        let paid = reaction_account(false, &[("paid", false), ("👍", false)]);
        assert_eq!(reaction_allowlist(None, Some(&paid)), Some(vec!["👍".to_owned()]));
    }

    #[test]
    fn staging_prune_retries_after_a_failed_walk_and_skips_fresh_or_unrelated_files() {
        use std::time::{Duration, Instant, SystemTime};
        let root = std::env::temp_dir().join(format!(
            "project-alpha-prune-{}-{}", std::process::id(), rand::random::<u64>(),
        ));
        let last = std::sync::Mutex::new(None);
        let start = Instant::now();
        assert!(super::claim_staging_prune(&last, start));
        super::prune_staging(&root, SystemTime::now()); // missing directory
        for i in 0..100 {
            assert!(!super::claim_staging_prune(&last, start + Duration::from_millis(i)));
        }
        std::fs::create_dir(&root).unwrap();
        let old = root.join("project_alpha-upload-31.61.part");
        let fresh = root.join("project_alpha-upload-31.62.part");
        let queued = root.join("0000000000000065.data");
        for path in [&old, &fresh, &queued] {
            std::fs::write(path, b"test").unwrap();
        }
        let now = SystemTime::now();
        for path in [&old, &queued] {
            std::fs::File::options().write(true).open(path).unwrap()
                .set_modified(now - Duration::from_secs(7200)).unwrap();
        }
        assert!(super::claim_staging_prune(&last, start + super::STAGING_PRUNE_INTERVAL));
        super::prune_staging(&root, now);
        assert!(!old.exists());
        for path in [&fresh, &queued] {
            assert_eq!(std::fs::read(path).unwrap(), b"test");
            std::fs::remove_file(path).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn staging_scans_preserve_lookalikes_and_count_only_uploads() {
        use std::time::{Duration, SystemTime};
        let root = std::env::temp_dir().join(format!("alpha-scan-{}", rand::random::<u64>()));
        std::fs::create_dir(&root).unwrap();
        let uploads = [
            "project_alpha-upload-31-g0.61.part",
            "project_alpha-upload-31.62.part",
            "kyus-upload-31.63.part",
            "kyus-upload-slot-old_token.part",
        ];
        let copies = ["project_alpha-copy-42-123.jpg", "kyus-copy--7-456.bin"];
        let unrelated = [
            "project_alpha-upload-notes.part",
            "project_alpha-upload-31-g0.61.backup.part",
            "project_alpha-upload-31-g1.2f.part",
            "project_alpha-upload-31-g+2.61.part",
            "kyus-upload-notes.part",
            "project_alpha-copy-invoices.csv",
            "project_alpha-copy-42-123.jpg.bak",
            "kyus-copy-1-2.txt",
        ];
        for name in uploads.into_iter().chain(copies).chain(unrelated) {
            std::fs::write(root.join(name), b"x").unwrap();
        }
        let counted = super::staging_aggregate_bytes(&root);
        super::prune_staging(&root, SystemTime::now() + Duration::from_secs(7200));
        let missing = unrelated.into_iter().filter(|name| !root.join(name).exists()).collect::<Vec<_>>();
        let remaining = uploads.into_iter().chain(copies).filter(|name| root.join(name).exists()).collect::<Vec<_>>();
        std::fs::remove_dir_all(root).unwrap();
        assert!(missing.is_empty(), "removed unrelated files: {missing:?}; quota counted {counted} bytes");
        assert!(remaining.is_empty(), "missed stale files: {remaining:?}");
        assert_eq!(counted, uploads.len() as u64);
    }

    #[test]
    fn staging_rejects_keys_that_could_escape_the_temp_dir() {
        assert!(staging_path("slot", "../evil").is_err());
        assert!(staging_path("slot", "a/b").is_err());
        assert!(staging_path("slot", "").is_err());
        assert!(staging_path("../slot", "tok").is_err());
        let ok = staging_path("slot-1", "tok_2-3").unwrap();
        assert!(ok
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("project_alpha-upload-"));
    }

    #[tokio::test]
    async fn stage_chunk_appends_sequential_chunks_then_discards() {
        let token = format!("stage-test-{}", std::process::id());
        assert_eq!(stage_chunk("slot", &token, b"abc", 0).unwrap(), 3);
        assert_eq!(stage_chunk("slot", &token, b"defg", 3).unwrap(), 7);
        let path = staging_path("slot", &token).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdefg");
        discard_staged("slot", &token).await;
        assert!(!path.exists());
    }

    #[test]
    fn retired_slot_purge_removes_old_uploads_and_rejects_late_chunks() {
        let slot = format!("stage-retire-{}-{}", std::process::id(), rand::random::<u64>());
        let old_path = super::staging_path_for_generation(&slot, "old", 0).unwrap();
        let current_path = super::staging_path_for_generation(&slot, "current", 1).unwrap();
        let other_path = super::staging_path_for_generation("other-stage-slot", "same", 0).unwrap();
        super::stage_chunk_for_generation(&slot, "old", b"old bytes", 0, 0).unwrap();
        let legacy_path = std::env::temp_dir().join(format!("kyus-upload-{slot}-legacy.part"));
        std::fs::write(&legacy_path, b"legacy bytes").unwrap();
        let other_legacy = std::env::temp_dir().join("kyus-upload-other-stage-slot-legacy.part");
        std::fs::write(&other_legacy, b"keep").unwrap();
        {
            let mut generations = super::STAGING_GENERATIONS
                .get_or_init(Default::default)
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            generations.insert(slot.clone(), 1);
        }
        super::stage_chunk_for_generation(&slot, "current", b"new bytes", 0, 1).unwrap();
        super::stage_chunk_for_generation("other-stage-slot", "same", b"other bytes", 0, 0).unwrap();

        let stale = super::stage_chunk_for_generation(&slot, "old", b"late", 8, 0).unwrap_err();
        assert_eq!(stale.code, "ACCOUNT_GONE");
        let backup = old_path.with_extension("backup");
        std::fs::write(&backup, b"keep").unwrap();
        let lock = super::staging_slot_lock_for(&slot);
        {
            let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            super::purge_staged_files(&slot, 1);
        }

        assert!(!old_path.exists(), "retired upload is purged");
        assert_eq!(
            std::fs::read(&legacy_path).unwrap(),
            b"legacy bytes",
            "ambiguous unencoded legacy slot names are preserved"
        );
        assert_eq!(std::fs::read(&current_path).unwrap(), b"new bytes");
        assert_eq!(std::fs::read(&other_path).unwrap(), b"other bytes");
        assert_eq!(std::fs::read(&other_legacy).unwrap(), b"keep");
        let _ = std::fs::remove_file(current_path);
        let _ = std::fs::remove_file(other_path);
        let _ = std::fs::remove_file(other_legacy);
        let _ = std::fs::remove_file(legacy_path);
        let saved = std::fs::read(&backup);
        let _ = std::fs::remove_file(backup);
        assert_eq!(saved.unwrap(), b"keep");
    }

    #[test]
    fn retired_slot_purge_matches_generationless_hex_uploads_exactly() {
        let slot = format!("legacy-{}", rand::random::<u64>());
        let owner = hex::encode(&slot);
        let other = hex::encode(format!("{slot}-child"));
        let root = std::env::temp_dir();
        let retired = [
            root.join(format!("kyus-upload-{owner}.61.part")),
            root.join(format!("project_alpha-upload-{owner}.62.part")),
        ];
        let keep = [
            root.join(format!("kyus-upload-{other}.61.part")),
            root.join(format!("project_alpha-upload-{other}.62.part")),
            root.join(format!("kyus-upload-{owner}-g0.61.part")),
            root.join(format!("kyus-upload-{owner}.61.backup.part")),
        ];
        for path in retired.iter().chain(&keep) {
            std::fs::write(path, b"staged").unwrap();
        }
        super::purge_staged_files(&slot, 1);
        let left = retired.iter().filter(|p| p.exists()).count();
        let preserved = keep.iter().all(|p| p.exists());
        for path in retired.iter().chain(&keep) {
            let _ = std::fs::remove_file(path);
        }
        assert_eq!(left, 0);
        assert!(preserved);
    }

    #[test]
    fn retired_slot_purge_preserves_ambiguous_legacy_prefixes() {
        let suffix = format!("{}-{}", std::process::id(), rand::random::<u64>());
        let slot = format!("legacy-{suffix}");
        let longer_slot = format!("{slot}-child");
        let shorter_file = std::env::temp_dir().join(format!("kyus-upload-{slot}-token.part"));
        let longer_file = std::env::temp_dir().join(format!("kyus-upload-{longer_slot}-token.part"));
        std::fs::write(&shorter_file, b"short").unwrap();
        std::fs::write(&longer_file, b"long").unwrap();

        super::purge_staged_files(&slot, 1);

        assert_eq!(std::fs::read(&shorter_file).unwrap(), b"short");
        assert_eq!(std::fs::read(&longer_file).unwrap(), b"long");
        let _ = std::fs::remove_file(shorter_file);
        let _ = std::fs::remove_file(longer_file);
    }

    #[tokio::test]
    async fn stage_chunk_offset_zero_resets_a_partial_and_rejects_gaps() {
        let token = format!("stage-reset-{}", std::process::id());
        stage_chunk("slot", &token, b"partial", 0).unwrap();
        // A gap (offset != accumulated size) is rejected, not blindly appended.
        assert!(stage_chunk("slot", &token, b"xx", 99).is_err());
        // A retry starts at offset 0 and TRUNCATES the partial — no corruption.
        assert_eq!(stage_chunk("slot", &token, b"fresh", 0).unwrap(), 5);
        let path = staging_path("slot", &token).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"fresh");
        discard_staged("slot", &token).await;
    }

    #[test]
    fn staging_quota_ignores_symlinks_and_prune_preserves_the_target() {
        let directory = std::env::temp_dir().join(format!(
            "project-alpha-staging-symlink-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir(&directory).unwrap();
        let ordinary = directory.join("project_alpha-upload-31-g0.61.part");
        std::fs::write(&ordinary, b"12345").unwrap();
        let target = directory.join("large-target");
        std::fs::write(&target, [0; 1024]).unwrap();
        let linked = directory.join("project_alpha-upload-31-g0.62.part");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &linked).unwrap();
        #[cfg(windows)]
        if let Err(err) = std::os::windows::fs::symlink_file(&target, &linked) {
            std::fs::remove_dir_all(&directory).unwrap();
            if err.raw_os_error() == Some(1314) {
                return;
            }
            panic!("could not create staging symlink: {err}");
        }
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(7200);
        std::fs::File::options().write(true).open(&target).unwrap().set_modified(future).unwrap();
        let entry = std::fs::read_dir(&directory).unwrap().flatten().find(|e| e.path() == linked).unwrap();
        assert!(entry.metadata().unwrap().is_symlink());
        assert_eq!(entry.metadata().unwrap().modified().unwrap(), std::fs::symlink_metadata(&linked).unwrap().modified().unwrap());
        assert_eq!(super::staging_aggregate_bytes(&directory), 5);
        super::prune_staging(&directory, future);
        assert!(std::fs::symlink_metadata(&linked).is_err());
        assert_eq!(std::fs::read(target).unwrap(), [0; 1024]);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn staging_quota_is_serialized_across_slots_from_scan_through_write() {
        use std::sync::mpsc;
        use std::time::Duration;

        let directory = std::env::temp_dir().join(format!(
            "project-alpha-staging-quota-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir(&directory).unwrap();
        let (scanned_tx, scanned_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let first_dir = directory.clone();
        let first = std::thread::spawn(move || {
            super::stage_chunk_for_generation_with_quota(
                "quota-slot-a",
                "token-a",
                b"aa",
                0,
                0,
                3,
                &first_dir,
                || {
                    scanned_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                },
            )
        });
        scanned_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (second_scanned_tx, second_scanned_rx) = mpsc::channel();
        let second_dir = directory.clone();
        let second = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            super::stage_chunk_for_generation_with_quota(
                "quota-slot-b",
                "token-b",
                b"bb",
                0,
                0,
                3,
                &second_dir,
                || second_scanned_tx.send(()).unwrap(),
            )
        });
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        // The first caller still owns the process-wide quota guard while it
        // waits after the scan, so the other slot cannot admit its chunk.
        let second_scanned_while_first_holds_guard =
            second_scanned_rx.recv_timeout(Duration::from_millis(100)).is_ok();
        release_tx.send(()).unwrap();
        let first_result = first.join().unwrap();
        let second_result = second.join().unwrap();
        let first_len = first_result.unwrap();
        let second_error = second_result.unwrap_err();
        assert!(super::staging_path_for_generation_in(&directory, "quota-slot-a", "token-a", 0)
            .unwrap()
            .exists());
        assert!(!super::staging_path_for_generation_in(&directory, "quota-slot-b", "token-b", 0)
            .unwrap()
            .exists());
        std::fs::remove_dir_all(directory).unwrap();
        assert!(!second_scanned_while_first_holds_guard);
        assert_eq!(first_len, 2);
        assert_eq!(second_error.code, "STAGING_QUOTA");
    }

    #[tokio::test]
    async fn generation_scoped_discard_removes_only_the_requested_upload() {
        let slot = format!("stage-discard-{}-{}", std::process::id(), rand::random::<u64>());
        let token = "shared-token";
        let old_path = super::staging_path_for_generation(&slot, token, 0).unwrap();
        let current_path = super::staging_path_for_generation(&slot, token, 1).unwrap();

        super::stage_chunk_for_generation(&slot, token, b"old", 0, 0).unwrap();
        {
            let mut generations = super::STAGING_GENERATIONS
                .get_or_init(Default::default)
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            generations.insert(slot.clone(), 1);
        }
        super::stage_chunk_for_generation(&slot, token, b"current", 0, 1).unwrap();

        super::discard_staged_for_generation(&slot, token, 0).await;
        assert!(!old_path.exists());
        assert_eq!(std::fs::read(&current_path).unwrap(), b"current");
        super::discard_staged_for_generation(&slot, token, 1).await;
        assert!(!current_path.exists());
        super::STAGING_GENERATIONS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&slot);
    }

    #[test]
    fn raw_fallback_cap_rejects_oversized_bodies() {
        assert!(super::raw_body_within_cap(&[0u8; 1024]).is_ok());
        assert!(super::raw_body_within_cap(&vec![0u8; super::RAW_FALLBACK_CAP + 1]).is_err());
    }

    #[test]
    fn folder_pin_changes_only_one_peer_in_the_live_filter() {
        use grammers_client::tl;
        use tl::enums::InputPeer;
        let user = |id| {
            InputPeer::User(tl::types::InputPeerUser {
                user_id: id,
                access_hash: 137,
            })
        };
        let mut filter = tl::types::DialogFilter {
            contacts: false,
            non_contacts: true,
            groups: true,
            broadcasts: false,
            bots: false,
            exclude_muted: true,
            exclude_read: true,
            exclude_archived: false,
            title_noanimate: true,
            id: 8,
            title: tl::types::TextWithEntities {
                text: "Renamed".into(),
                entities: vec![],
            }
            .into(),
            emoticon: Some("🌲".into()),
            color: Some(5),
            pinned_peers: vec![user(7), user(16)],
            include_peers: vec![user(9), user(12)],
            exclude_peers: vec![InputPeer::PeerSelf, user(20)],
        };
        let ids = |peers: &[InputPeer]| {
            peers
                .iter()
                .map(|p| crate::chats::input_peer_id(p, 42).unwrap())
                .collect::<Vec<_>>()
        };
        assert!(super::apply_folder_pin(&mut filter, 42, 9, Some(user(9))));
        assert_eq!(ids(&filter.pinned_peers), [9, 7, 16]);
        assert_eq!(ids(&filter.include_peers), [12]);
        assert!(super::apply_folder_pin(
            &mut filter,
            42,
            42,
            Some(InputPeer::PeerSelf)
        ));
        assert_eq!(ids(&filter.exclude_peers), [20]);
        assert!(!super::apply_folder_pin(&mut filter, 42, 9, Some(user(9))));
        assert_eq!(ids(&filter.pinned_peers), [42, 9, 7, 16]);
        assert!(super::apply_folder_pin(&mut filter, 42, 9, None));
        assert!(!super::apply_folder_pin(&mut filter, 42, 9, None));
        assert!(!super::apply_folder_pin(&mut filter, 42, 30, None));
        assert!(!super::apply_folder_pin(&mut filter, 42, 20, None));
        assert_eq!(ids(&filter.pinned_peers), [42, 7, 16]);
        assert_eq!(ids(&filter.include_peers), [12, 9]);
        assert_eq!(ids(&filter.exclude_peers), [20]);
        assert!(
            filter.groups && filter.exclude_muted && filter.exclude_read && filter.title_noanimate
        );
        assert_eq!(filter.color, Some(5));
        assert_eq!(filter.emoticon.as_deref(), Some("🌲"));
        let tl::enums::TextWithEntities::Entities(title) = filter.title;
        assert_eq!(title.text, "Renamed");
    }

    #[test]
    fn folder_input_accepts_existing_editor_and_compact_pin_commands() {
        use super::{FolderPinChange, SaveFolderInput};
        let parse = serde_json::from_value::<SaveFolderInput>;
        let edit = serde_json::json!({
            "id": null, "title": "Work", "emoticon": null,
            "contacts": true, "nonContacts": false, "groups": false, "channels": false,
            "bots": false, "excludeMuted": false, "excludeRead": false, "excludeArchived": true,
            "include": [7], "pinnedPeers": [], "exclude": []
        });
        assert!(matches!(parse(edit).unwrap(), SaveFolderInput::Edit(_)));
        let pin = serde_json::json!({"id": 3, "pinChange": {"peerId": -123, "pinned": false}});
        assert!(matches!(
            parse(pin).unwrap(),
            SaveFolderInput::Pin {
                id: 3,
                pin_change: FolderPinChange {
                    peer_id: -123,
                    pinned: false
                }
            }
        ));
        assert!(
            parse(serde_json::json!({"id": null, "pinChange": {"peerId": 9, "pinned": true}}))
                .is_err()
        );
    }

    #[test]
    fn folder_helpers_validate_title_partition_peers_and_build_order() {
        assert_eq!(super::normalize_folder_title("   ").unwrap_err().code, "INVALID_FOLDER");
        assert_eq!(
            super::normalize_folder_title("  Работа и дом и ещё  ").unwrap(),
            "Работа и дом"
        );
        assert_eq!(super::normalize_folder_emoticon(Some("   ")), None);
        assert_eq!(
            super::normalize_folder_emoticon(Some(" 📁 ")),
            Some("📁".to_owned())
        );

        let (pinned, include) = super::partition_folder_peers(&[10, 20, 10], &[20, 30, 10, 40, 30]);
        assert_eq!(pinned, vec![10, 20]);
        assert_eq!(include, vec![30, 40]);

        assert_eq!(
            super::build_dialog_filters_order(&[0, 1, 5, 2, 5, 3, -4]),
            vec![0, 5, 2, 3]
        );
    }

    #[test]
    fn read_part_at_reads_exact_multi_part_slices() {
        let dir = std::env::temp_dir().join(format!("project_alpha-read-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("blob.bin");
        let payload: Vec<u8> = (0u8..=255).cycle().take(700_000).collect();
        std::fs::write(&path, &payload).unwrap();

        let file = std::fs::File::open(&path).unwrap();
        let first = super::read_part_at(&file, 0, super::UPLOAD_PART_SIZE).unwrap();
        let second_len = payload.len() - super::UPLOAD_PART_SIZE;
        let second = super::read_part_at(&file, super::UPLOAD_PART_SIZE as u64, second_len).unwrap();

        assert_eq!(first.as_slice(), &payload[..super::UPLOAD_PART_SIZE]);
        assert_eq!(second.as_slice(), &payload[super::UPLOAD_PART_SIZE..]);

        drop(file);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn big_file_part_count_bounds_2gib() {
        assert_eq!(super::big_file_total_parts(0).unwrap_err().code, "FILE_EMPTY");
        assert_eq!(super::big_file_total_parts(super::MAX_SEND_BYTES).unwrap(), 4096);
        assert_eq!(
            super::big_file_total_parts(super::MAX_SEND_BYTES + 1).unwrap_err().code,
            "FILE_TOO_BIG"
        );
    }

    #[test]
    fn validate_poll_input_enforces_bounds_and_quiz_answer() {
        assert_eq!(
            super::validate_poll_input("   ", &["a".into(), "b".into()], false, None)
                .unwrap_err()
                .code,
            "POLL_INVALID"
        );
        assert_eq!(
            super::validate_poll_input("Q?", &["only one".into()], false, None)
                .unwrap_err()
                .code,
            "POLL_INVALID"
        );
        assert_eq!(
            super::validate_poll_input("Q?", &["a".into(), "b".into()], true, Some(5))
                .unwrap_err()
                .code,
            "POLL_INVALID"
        );
        let (q, opts, mapped) = super::validate_poll_input(
            "  Favorite? ",
            &["  ".into(), " Rust ".into(), "  ".into(), " Go ".into()],
            true,
            Some(1),
        )
        .unwrap();
        assert_eq!(q, "Favorite?");
        assert_eq!(opts, vec!["Rust", "Go"]);
        assert_eq!(mapped, Some(0));
        assert_eq!(
            super::validate_poll_input("Q?", &["  ".into(), "Rust".into(), "Go".into()], true, Some(0))
                .unwrap_err()
                .code,
            "POLL_INVALID"
        );
    }

    #[test]
    fn refresh_deleted_dialog_preview_updates_fallback_text_and_sender() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let d = crate::store::chats::DialogRow {
            id: 77,
            kind: "group".into(),
            title: "Group".into(),
            last_text: "deleted msg".into(),
            last_date: 200,
            last_outgoing: false,
            last_id: 2,
            last_sender_id: Some(901),
            last_reply_to_id: None,
            last_reply_sender_id: None,
            unread: 0,
            unread_mark: false,
            pinned: false,
            server_pinned: false,
            server_pin_order: 0,
            local_pin_order: 0,
            archived: false,
            photo_id: None,
            read_outbox: 0,
            read_inbox_max_id: 0,
            unread_reactions: 0,
            muted: false,
            mute_until: 0,
            contact: false,
            bot: false,
            presence: None,
        };
        crate::store::chats::save_dialogs(&mut conn, 0, &[d], false).unwrap();
        let mut prev = super::accepted_pending_row(77, 1, String::new(), None);
        prev.id = 1;
        prev.sender_id = Some(555);
        prev.date = 150;
        prev.kind = "photo".into();
        prev.outgoing = false;
        let mut deleted_latest = super::accepted_pending_row(77, 2, "deleted msg".into(), None);
        deleted_latest.id = 2;
        deleted_latest.sender_id = Some(901);
        deleted_latest.date = 200;
        deleted_latest.outgoing = false;
        crate::store::chats::save_messages(&mut conn, &[prev, deleted_latest]).unwrap();
        conn.execute("UPDATE messages SET deleted = 1 WHERE peer_id = 77 AND id = 2", [])
            .unwrap();

        crate::store::chats::refresh_deleted_previews(&conn, Some(77), &[2]).unwrap();
        let dialogs = crate::store::chats::load_dialogs(&conn).unwrap();
        assert_eq!(dialogs[0].last_id, 1);
        assert_eq!(dialogs[0].last_text, "Фото");
        assert_eq!(dialogs[0].last_sender_id, Some(555));
    }

    #[test]
    fn round_video_forces_container_demuxers_only() {
        assert_eq!(
            super::round_video_demuxer(b"\0\0\0\x18ftypisom"),
            Some("mov")
        );
        assert_eq!(
            super::round_video_demuxer(b"\x1a\x45\xdf\xa3\0\0\0\0\0\0\0\0"),
            Some("matroska")
        );
        assert_eq!(
            super::round_video_demuxer(b"RIFF\0\0\0\0AVI "),
            Some("avi")
        );
        assert_eq!(super::round_video_demuxer(b"#EXTM3U\n#EXT"), None);
        assert_eq!(super::round_video_demuxer(b"ffconcat ver"), None);
    }

    #[test]
    fn staging_keys_keep_boundaries_and_case() {
        let path = |slot, token| super::staging_path(slot, token).unwrap();
        assert_ne!(path("a-b", "c"), path("a", "b-c"));
        assert_ne!(path("A", "b"), path("a", "b"));
    }

    #[test]
    fn already_left_dialog_error_matches_non_member_rpcs() {
        let rpc = |name: &str| {
            grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError {
                code: 400,
                name: name.into(),
                value: None,
                caused_by: None,
            })
        };
        assert!(super::is_already_left_dialog_error(
            grammers_session::types::PeerKind::Channel,
            &rpc("USER_NOT_PARTICIPANT")
        ));
        assert!(super::is_already_left_dialog_error(
            grammers_session::types::PeerKind::Channel,
            &rpc("CHANNEL_PRIVATE")
        ));
        assert!(super::is_already_left_dialog_error(
            grammers_session::types::PeerKind::Chat,
            &rpc("USER_NOT_PARTICIPANT")
        ));
        assert!(!super::is_already_left_dialog_error(
            grammers_session::types::PeerKind::User,
            &rpc("USER_NOT_PARTICIPANT")
        ));
        assert!(!super::is_already_left_dialog_error(
            grammers_session::types::PeerKind::Channel,
            &rpc("FLOOD_WAIT")
        ));
    }

    #[test]
    fn chat_revoke_scope_rejects_non_private_and_own_peers_without_local_fallback() {
        use grammers_session::types::PeerKind;
        assert!(super::chat_revoke_scope(Some(true), PeerKind::User, 7, 42).unwrap());
        assert!(!super::chat_revoke_scope(Some(false), PeerKind::User, 7, 42).unwrap());
        assert!(!super::chat_revoke_scope(None, PeerKind::Channel, -1000000000007, 42).unwrap());
        for (kind, id) in [(PeerKind::User, 42), (PeerKind::Chat, -7), (PeerKind::Channel, -1000000000007)] {
            let err = super::chat_revoke_scope(Some(true), kind, id, 42).unwrap_err();
            assert_eq!(err.code, "DELETE_REVOKE_UNAVAILABLE");
        }
    }

    #[test]
    fn reject_unc_path_blocks_smb_paths_before_fs_access() {
        for bad in [
            r"\\attacker\share\video.mp4",
            r"\\?\UNC\attacker\share\video.mp4",
            r"\\?\UnC\attacker\share\video.mp4",
            r"\\.\UNC\attacker\share\video.mp4",
            r"\\?\unc\attacker\share\video.mp4",
            "//attacker/share/video.mp4",
        ] {
            assert_eq!(
                super::reject_unc_path(bad).unwrap_err().code,
                "INVALID_PATH",
                "expected UNC rejection for {bad}"
            );
        }
        assert!(super::reject_unc_path(r"C:\Users\Me\cache\clip.mp4").is_ok());
        assert!(super::reject_unc_path(r"\\?\C:\Users\Me\cache\clip.mp4").is_ok());
    }

    #[tokio::test]
    async fn stage_chunk_serializes_and_rejects_duplicate_offset() {
        let slot = format!("stage-lock-{}", std::process::id());
        let token = "tok_dup_1";
        super::discard_staged(&slot, token).await;
        assert_eq!(super::stage_chunk(&slot, token, b"hello", 0).unwrap(), 5);
        assert_eq!(
            super::stage_chunk(&slot, token, b"world", 5).unwrap(),
            10
        );
        assert_eq!(
            super::stage_chunk(&slot, token, b"again", 5).unwrap_err().code,
            "STAGING_OFFSET"
        );
        super::discard_staged(&slot, token).await;
    }

    #[test]
    fn reject_cross_chat_non_channel_ids_blocks_foreign_user_message_and_allows_same_chat() {
        let db = crate::store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
             VALUES (100, 42, 100, 'Alice', 10, 'mine', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
             VALUES (200, 99, 200, 'Bob', 20, 'other', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
            [],
        )
        .unwrap();

        assert!(!super::has_cross_chat_non_channel_id(&conn, 100, &[42, 777]).unwrap());
        assert!(super::has_cross_chat_non_channel_id(&conn, 100, &[42, 99]).unwrap());
    }

    #[test]
    fn classify_search_global_filter_maps_media_and_peer_scopes() {
        use grammers_client::tl;
        let (f, kind, allow_empty) = super::classify_search_global_filter(Some("PHOTOS"));
        assert!(matches!(f, tl::enums::MessagesFilter::InputMessagesFilterPhotos));
        assert_eq!(kind, None);
        assert!(allow_empty);

        let (f, kind, allow_empty) = super::classify_search_global_filter(Some("voice"));
        assert!(matches!(f, tl::enums::MessagesFilter::InputMessagesFilterRoundVoice));
        assert_eq!(kind, None);
        assert!(allow_empty);

        let (f, kind, allow_empty) = super::classify_search_global_filter(Some("channels"));
        assert!(matches!(f, tl::enums::MessagesFilter::InputMessagesFilterEmpty));
        assert_eq!(kind, Some("channel"));
        assert!(!allow_empty);

        let (f, kind, allow_empty) = super::classify_search_global_filter(Some("unknown"));
        assert!(matches!(f, tl::enums::MessagesFilter::InputMessagesFilterEmpty));
        assert_eq!(kind, None);
        assert!(!allow_empty);
    }

    #[tokio::test]
    async fn supervise_round_video_child_cancels_and_reaps_on_caller_drop() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        struct FakeChild {
            started: Arc<AtomicBool>,
            kills: Arc<AtomicUsize>,
            reaps: Arc<AtomicUsize>,
        }
        impl super::SupervisedChild for FakeChild {
            fn poll_exit(&mut self) -> std::io::Result<Option<bool>> {
                self.started.store(true, Ordering::SeqCst);
                Ok(None)
            }
            fn terminate(&mut self) -> std::io::Result<()> {
                self.kills.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
            fn reap(&mut self) -> std::io::Result<()> {
                self.reaps.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        }

        let started = Arc::new(AtomicBool::new(false));
        let kills = Arc::new(AtomicUsize::new(0));
        let reaps = Arc::new(AtomicUsize::new(0));
        let guard_dropped = Arc::new(AtomicBool::new(false));

        let handle = tokio::spawn(super::supervise_round_video_child(
            FakeChild {
                started: Arc::clone(&started),
                kills: Arc::clone(&kills),
                reaps: Arc::clone(&reaps),
            },
            DropFlag(Arc::clone(&guard_dropped)),
            std::time::Duration::from_secs(30),
            std::time::Duration::from_millis(5),
        ));

        for _ in 0..200 {
            if started.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(started.load(Ordering::SeqCst));
        handle.abort();
        let _ = handle.await;

        for _ in 0..200 {
            if guard_dropped.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(kills.load(Ordering::SeqCst), 1);
        assert_eq!(reaps.load(Ordering::SeqCst), 1);
        assert!(guard_dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn supervise_round_video_child_reports_timeout_even_when_kill_fails_and_reap_blocks() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Condvar, Mutex,
        };

        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        struct StubbornChild {
            release: Arc<(Mutex<bool>, Condvar)>,
        }
        impl super::SupervisedChild for StubbornChild {
            fn poll_exit(&mut self) -> std::io::Result<Option<bool>> {
                Ok(None)
            }
            fn terminate(&mut self) -> std::io::Result<()> {
                Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"))
            }
            fn reap(&mut self) -> std::io::Result<()> {
                let (lock, cv) = &*self.release;
                let mut done = lock.lock().unwrap();
                while !*done {
                    done = cv.wait(done).unwrap();
                }
                Ok(())
            }
        }

        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let guard_dropped = Arc::new(AtomicBool::new(false));
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            super::supervise_round_video_child(
                StubbornChild { release: Arc::clone(&release) },
                DropFlag(Arc::clone(&guard_dropped)),
                std::time::Duration::from_millis(15),
                std::time::Duration::from_millis(5),
            ),
        )
        .await
        .expect("timeout must be reported promptly without blocking on reap")
        .err()
        .expect("expected timeout error");
        assert_eq!(err.code, "FFMPEG_TIMEOUT");
        assert!(!guard_dropped.load(Ordering::SeqCst), "temp guard must remain owned until child is reaped");

        {
            let (lock, cv) = &*release;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        for _ in 0..200 {
            if guard_dropped.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(guard_dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn search_page_types_serialize_as_camel_case_objects() {
        let chat_page = super::SearchChatPage {
            messages: Vec::new(),
            next_cursor: Some("s1".to_owned()),
            has_more: true,
        };
        let chat_json = serde_json::to_value(&chat_page).expect("SearchChatPage must serialize");
        assert!(chat_json.is_object(), "SearchChatPage must be a JSON object, not an array");
        assert_eq!(chat_json["messages"], serde_json::json!([]));
        assert_eq!(chat_json["nextCursor"], serde_json::json!("s1"));
        assert_eq!(chat_json["hasMore"], serde_json::json!(true));

        let global_page = super::SearchGlobalPage {
            messages: Vec::new(),
            next_cursor: None,
            has_more: false,
        };
        let global_json = serde_json::to_value(&global_page).expect("SearchGlobalPage must serialize");
        assert!(global_json.is_object(), "SearchGlobalPage must be a JSON object, not an array");
        assert_eq!(global_json["messages"], serde_json::json!([]));
        assert_eq!(global_json["nextCursor"], serde_json::Value::Null);
        assert_eq!(global_json["hasMore"], serde_json::json!(false));
    }

    #[test]
    fn album_item_spoiler_flags_map_individually_after_reorder() {
        let json = serde_json::json!([
            { "token": "t0", "asPhoto": true, "video": "", "spoiler": true },
            { "token": "t1", "asPhoto": true, "video": "", "spoiler": false },
            { "token": "t2", "asPhoto": false, "video": "5,640,360", "spoiler": true }
        ]);
        let mut items: Vec<super::AlbumItem> = serde_json::from_value(json).unwrap();
        assert_eq!(items.iter().map(|i| i.spoiler).collect::<Vec<_>>(), vec![true, false, true]);

        // Move item 0 to index 2 and verify spoilers stay bound to each item's token.
        let moved = items.remove(0);
        items.push(moved);
        let mapped: Vec<(&str, bool)> = items.iter().map(|i| (i.token.as_str(), i.spoiler)).collect();
        assert_eq!(mapped, vec![("t1", false), ("t2", true), ("t0", true)]);

        // Legacy payload without `spoiler` defaults to false.
        let legacy: super::AlbumItem =
            serde_json::from_value(serde_json::json!({ "token": "old", "asPhoto": true })).unwrap();
        assert!(!legacy.spoiler);
    }
}
