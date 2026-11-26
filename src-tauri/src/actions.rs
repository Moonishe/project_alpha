//! What the context menus do to chats and messages: pin, archive, mute,
//! mark unread, clear, delete; react, reply, edit, forward, pin, delete.

use grammers_client::message::{InputReactions, Message};
use grammers_client::tl;
use grammers_session::types::{PeerKind, PeerRef};

use crate::chats::{self, resolve_peer, with_db};
use crate::error::UiError;
use crate::store::chats::{self as cache, MessageRow};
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

fn cache_sent_rows_with(
    rows: &[MessageRow],
    save: impl FnOnce(&[MessageRow]) -> Result<(), UiError>,
) {
    let durable: Vec<MessageRow> = rows.iter().filter(|row| row.id > 0).cloned().collect();
    if durable.is_empty() {
        return;
    }
    if let Err(err) = save(&durable) {
        // The send is already accepted. Returning this error would invite a
        // blind retry and a duplicate; the update stream repairs the cache.
        tracing::warn!(
            "sent message cache sync failed; update stream will repair it: {}",
            err.message
        );
    }
}

pub(crate) fn cache_sent_rows(handles: &crate::tg::Handles, rows: &[MessageRow]) {
    cache_sent_rows_with(rows, |durable| {
        with_db(&handles.db, |conn| cache::save_messages(conn, durable))
    });
}

pub(crate) fn schedule_send_offline(tg: &Telegram, handles: &crate::tg::Handles) {
    if tg.settings.get().ghost_online {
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
    Short(tl::types::UpdateShortSentMessage),
    Pending,
}

/// Non-panicking replacement for grammers 0.12's private
/// `map_random_ids_to_messages`, which accepts only `Updates::Updates` and
/// manufactures `MessageEmpty(id=0)` when the echo is absent.
fn classify_send_response(response: tl::enums::Updates, random_ids: &[i64]) -> SendEcho {
    use std::collections::{HashMap, HashSet};

    let updates = match response {
        tl::enums::Updates::Updates(updates) => updates.updates,
        tl::enums::Updates::Combined(combined) => combined.updates,
        tl::enums::Updates::UpdateShortSentMessage(short) if short.id > 0 => {
            return SendEcho::Short(short);
        }
        tl::enums::Updates::TooLong
        | tl::enums::Updates::UpdateShortSentMessage(_)
        | tl::enums::Updates::UpdateShort(_)
        | tl::enums::Updates::UpdateShortMessage(_)
        | tl::enums::Updates::UpdateShortChatMessage(_) => return SendEcho::Pending,
    };
    if random_ids.is_empty() {
        return SendEcho::Pending;
    }

    let random_to_id: HashMap<i64, i32> = updates
        .iter()
        .filter_map(|update| match update {
            tl::enums::Update::MessageId(update) if update.id > 0 => {
                Some((update.random_id, update.id))
            }
            _ => None,
        })
        .collect();
    let new_message_ids: Vec<i32> = updates
        .iter()
        .filter_map(|update| match update {
            tl::enums::Update::NewMessage(update) => Some(update.message.id()),
            tl::enums::Update::NewChannelMessage(update) => Some(update.message.id()),
            tl::enums::Update::NewScheduledMessage(update) => Some(update.message.id()),
            _ => None,
        })
        .filter(|id| *id > 0)
        .collect();

    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for random_id in random_ids {
        let mapped = random_to_id.get(random_id).copied().or_else(|| {
            // A single new-message update is unambiguous even when the
            // server omitted UpdateMessageId.
            (new_message_ids.len() == 1).then(|| new_message_ids[0])
        });
        if let Some(id) = mapped.filter(|id| *id > 0) {
            if seen.insert(id) {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() {
        // Albums and forwards can omit every random-id echo while still
        // carrying all new-message updates. Preserve their response order.
        for id in new_message_ids {
            if seen.insert(id) {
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
        ephemeral: false,
        stripped: None,
        fwd_name: String::new(),
        fwd_date: 0,
        poll: None,
        comments: false,
        replies_count: 0,
        invert_media: false,
        forwards: 0,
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
) -> tl::enums::InputMedia {
    let file_name = uploaded_name(&file);
    let mut attributes = Vec::with_capacity(1 + extra_attributes.len());
    attributes.push(tl::types::DocumentAttributeFilename { file_name }.into());
    attributes.extend(extra_attributes);
    tl::types::InputMediaUploadedDocument {
        nosound_video: false,
        force_file: false,
        spoiler: false,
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

fn raw_uploaded_photo(file: grammers_client::media::Uploaded) -> tl::enums::InputMedia {
    tl::types::InputMediaUploadedPhoto {
        spoiler: false,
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
    if tg.settings.get().unlimited_pins {
        // Device-only pin: no RPC, no server five-pin limit. The window
        // lifts the row optimistically; resyncs preserve the local order.
        with_db(&handles.db, |conn| cache::set_local_pin(conn, peer_id, pinned))?;
        return Ok(());
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::ToggleDialogPin {
        pinned,
        peer: dialog_peer(&peer),
    };
    handles.client.invoke(&request).await?;
    let _ = with_db(&handles.db, |conn| cache::set_server_pin(conn, peer_id, pinned));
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
    with_db(&handles.db, |conn| cache::mark_dialog_unread(conn, peer_id, unread))?;
    tg.recompute_unread();
    Ok(())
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
    with_db(&handles.db, |conn| cache::set_archived(conn, peer_id, archived))?;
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
        if offset <= 0 {
            return Ok(());
        }
        if previous_offset == Some(offset) {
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
pub async fn clear_history(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if peer.id.kind() == PeerKind::Channel {
        return Err(UiError::new("CHANNEL_INVALID", "channels cannot be cleared"));
    }
    let request = tl::functions::messages::DeleteHistory {
        just_clear: true,
        revoke: false,
        peer: (&peer).into(),
        max_id: 0,
        min_date: None,
        max_date: None,
    };
    // Large chats are cleared in steps; only a terminal offset confirms that
    // the server-side wipe is complete.
    clear_history_until_done(|| async {
        let tl::enums::messages::AffectedHistory::History(done) =
            handles.client.invoke(&request).await?;
        Ok(done.offset)
    })
    .await?;
    with_db(&handles.db, |conn| {
        // Chat caching keeps the local copy: the server-side wipe must not
        // take the readable history with it.
        if tg.settings.get().cache_removed_chats {
            cache::archive_chat(conn, peer_id)
        } else {
            cache::forget_chat(conn, peer_id)
        }
    })?;
    tg.recompute_unread();
    Ok(())
}

/// Removes the chat from the list: leaves groups and channels, deletes the
/// history of a private chat for the user.
pub async fn delete_chat(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    handles.client.delete_dialog(peer).await?;
    with_db(&handles.db, |conn| {
        // Chat caching keeps the chat (archived, history readable) instead
        // of dropping it from the list entirely.
        if tg.settings.get().cache_removed_chats {
            cache::archive_chat(conn, peer_id)
        } else {
            cache::forget_chat(conn, peer_id)
        }
    })?;
    tg.recompute_unread();
    Ok(())
}

/// Tells the other side the user is typing, as official clients do. Telegram
/// shows it for about six seconds; the window repeats it while typing. Ghost
/// mode swallows the whole call: the other side must not even suspect typing.
/// A per-chat exception lifts the ban for that one chat (mirror of the
/// ghost-read exception), so the override is read before the gate decides.
pub async fn set_typing(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    // The exception lookup only matters when ghost typing is on; the
    // default path must not pay a DB read on every typing call.
    if tg.settings.get().ghost_typing {
        let exception = with_db(&handles.db, |conn| cache::ghost_typing_exception(conn, peer_id))?;
        if !exception {
            return Ok(());
        }
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::SetTyping {
        peer: (&peer).into(),
        top_msg_id: None,
        action: tl::enums::SendMessageAction::SendMessageTypingAction,
    };
    handles.client.invoke(&request).await?;
    Ok(())
}

/// Adds or removes the per-chat ghost-mode exception (see `chats::send_read`).
pub async fn toggle_ghost_exception(tg: &Telegram, slot: Option<&str>, peer_id: i64, on: bool) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    with_db(&handles.db, |conn| cache::set_ghost_exception(conn, peer_id, on))
}

/// Adds or removes the per-chat ghost-typing exception (see `set_typing`).
pub async fn toggle_ghost_typing_exception(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    with_db(&handles.db, |conn| cache::set_ghost_typing_exception(conn, peer_id, on))
}

/// Sets the user's reaction to `emoji`, or removes it when `emoji` is empty.
pub async fn react(tg: &Telegram, slot: Option<&str>, peer_id: i64, message_id: i32, emoji: &str) -> Result<(), UiError> {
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
    // A reaction may reveal online too; the packet is best-effort and
    // coalesced per account, so covering it costs at most one extra RPC.
    if tg.settings.get().ghost_online {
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
                        (!premium_only).then(|| emoji.emoticon)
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
    Ok(reaction_allowlist(available, account.as_ref()))
}

#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EditedText {
    pub text: String,
    pub entities: Vec<crate::store::chats::Entity>,
}

pub async fn edit_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    text: &str,
) -> Result<EditedText, UiError> {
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
    let message = grammers_client::message::InputMessage::new()
        .text(plain.clone())
        .fmt_entities(entities);
    handles.client.edit_message(peer, message_id, message).await?;
    // Editing reveals online just like sending (the reference classifies
    // messages.editMessage as an online request) — close the window.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    // The echo `updateEditMessage` reaches the cache only with the next batch
    // (network + the 30 ms window), while the window opens "Edit history" the
    // moment the command returns. Record the accepted version now; the live
    // copy sees the same text/entities and archives nothing extra.
    if let Err(err) = with_db(&handles.db, |conn| {
        cache::apply_own_edit(conn, peer_id, message_id, &plain, &cached_entities)
    }) {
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

async fn shred_before_delete(handles: &crate::tg::Handles, peer: &PeerRef, peer_id: i64, ids: &[i32]) -> bool {
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<i32> = ids.iter().copied().filter(|&id| id > 0 && seen.insert(id)).collect();
    let (mut targets, missing) = with_db(&handles.db, |conn| {
        let mut targets = Vec::new();
        let mut missing = Vec::new();
        for &id in &ids {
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
    .unwrap_or_else(|_| (Vec::new(), ids));

    for chunk in missing.chunks(100) {
        // get_messages_by_id filters account-wide IDs by the resolved peer.
        let Ok(messages) = handles.client.get_messages_by_id(peer.clone(), chunk).await else {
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
                Ok(_) => (),
                Err(grammers_client::InvocationError::Rpc(err)) if err.name == "MESSAGE_NOT_MODIFIED" => (),
                // Skip the remaining edits on this message after a rejection.
                Err(grammers_client::InvocationError::Rpc(err)) if err.code != 420 => continue 'messages,
                Err(_) => break 'messages,
            }
        }
    }
    attempted
}

/// Deletes messages, for everyone or only for the user. In channels and
/// supergroups deletion is always for everyone.
pub async fn delete_messages(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    ids: &[i32],
    for_everyone: bool,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let snapshot = tg.settings.get();
    if snapshot.shred_before_delete
        && for_everyone
        && matches!(peer.id.kind(), PeerKind::User | PeerKind::Chat)
        && shred_before_delete(&handles, &peer, peer_id, ids).await
        && snapshot.ghost_online
    {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    if peer.id.kind() == PeerKind::Channel {
        handles.client.delete_messages(peer, ids).await?;
    } else {
        let request = tl::functions::messages::DeleteMessages {
            revoke: for_everyone,
            id: ids.to_vec(),
        };
        handles.client.invoke(&request).await?;
    }
    let save = tg.settings.get().save_deleted;
    with_db(&handles.db, |conn| cache::delete_messages(conn, save, Some(peer_id), ids))?;
    Ok(())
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
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(())
}

/// Outcome of a forward. `rows` are the messages that landed; `skipped` is
/// non-zero only on the copy-resend path (a noforwards channel), counting the
/// selected messages that cannot be reproduced (polls, service messages, TTL
/// media with saving off, failed downloads). The normal forward path always
/// reports `skipped = 0`; its echo may legitimately be empty or short without
/// meaning anything was skipped.
#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForwardResult {
    pub rows: Vec<MessageRow>,
    pub skipped: u32,
}

/// Forwards messages into another chat and returns them as they appear there.
/// `drop_author` hides the original sender; both modes share the same raw,
/// non-panicking response path.
pub async fn forward(
    tg: &Telegram,
    slot: Option<&str>,
    from_peer_id: i64,
    ids: &[i32],
    to_peer_id: i64,
    drop_author: bool,
) -> Result<ForwardResult, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let source = resolve_peer(&handles, from_peer_id).await?;
    let destination = resolve_peer(&handles, to_peer_id).await?;
    let random_ids = generate_random_ids(ids.len());
    let request = tl::functions::messages::ForwardMessages {
        silent: false,
        background: false,
        with_my_score: false,
        drop_author,
        drop_media_captions: false,
        noforwards: false,
        allow_paid_floodskip: false,
        from_ephemeral: false,
        from_peer: (&source).into(),
        id: ids.to_vec(),
        random_id: random_ids.clone(),
        to_peer: (&destination).into(),
        top_msg_id: None,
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
    let response = match handles.client.invoke(&request).await {
        Ok(response) => response,
        // Telegram refuses the forward from a channel that forbids saving its
        // content; a member can still read it, so copy-and-resend instead.
        Err(err) if forwards_restricted(&err) => {
            return copy_resend(tg, &handles, source, ids, to_peer_id, destination).await;
        }
        Err(err) => return Err(err.into()),
    };
    schedule_send_offline(tg, &handles);
    let ids = match classify_send_response(response, &random_ids) {
        SendEcho::Ids(ids) => ids,
        SendEcho::Short(short) => vec![short.id],
        SendEcho::Pending => Vec::new(),
    };
    // No id means accepted-pending: do not manufacture id=0 and do not issue
    // get_messages_by_id(&[]) just to confirm what the update stream owns.
    let rows = fetch_message_rows(&handles, destination, &ids, to_peer_id).await;
    cache_sent_rows(&handles, &rows);
    Ok(ForwardResult { rows, skipped: 0 })
}

/// Telegram refused the forward because the source channel forbids saving its
/// content ("noforwards").
fn forwards_restricted(err: &grammers_client::InvocationError) -> bool {
    matches!(
        err,
        grammers_client::InvocationError::Rpc(rpc) if rpc.name == "CHAT_FORWARDS_RESTRICTED"
    )
}

enum CopyPlan {
    Row(MessageRow),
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
async fn copy_resend(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    source: PeerRef,
    ids: &[i32],
    to_peer_id: i64,
    destination: PeerRef,
) -> Result<ForwardResult, UiError> {
    let allow_ttl = tg.settings.get().save_ttl;
    // get_messages_by_id takes at most 100 ids per request.
    let mut source_messages = Vec::new();
    for chunk in ids.chunks(100) {
        match handles.client.get_messages_by_id(source, chunk).await {
            Ok(list) => source_messages.extend(list),
            Err(err) => return Err(UiError::from(err)),
        }
    }
    let mut rows = Vec::new();
    let mut first_error: Option<UiError> = None;
    for message in source_messages.into_iter().flatten() {
        match copy_resend_one(handles, &message, to_peer_id, destination, allow_ttl).await {
            Ok(CopyPlan::Row(row)) => {
                schedule_send_offline(tg, handles);
                rows.push(row);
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
            "this content cannot be copied out of a restricted channel",
        ));
    }
    let skipped = ids.len().saturating_sub(rows.len()) as u32;
    Ok(ForwardResult { rows, skipped })
}

/// Download one source message (or none, for text) and re-send it to the
/// destination as a new message.
async fn copy_resend_one(
    handles: &crate::tg::Handles,
    message: &Message,
    to_peer_id: i64,
    destination: PeerRef,
    allow_ttl: bool,
) -> Result<CopyPlan, UiError> {
    let tl::enums::Message::Message(raw) = &message.raw else {
        // MessageEmpty / MessageService (pins, joins, calls) are not content.
        return Ok(CopyPlan::Unsupported);
    };
    // A view-once item must not become a permanent message while the user's
    // "save disappearing media" switch is off.
    if let Some(media) = message.media() {
        if crate::media::is_ephemeral(&media) && !allow_ttl {
            return Ok(CopyPlan::Unsupported);
        }
    }
    let text = raw.message.clone();
    let entities: Vec<tl::enums::MessageEntity> = raw.entities.clone().unwrap_or_default();

    // A link preview is still an ordinary text message; the preview itself is
    // not copied (Telegram rebuilds it).
    let media = match raw.media.as_ref() {
        None | Some(tl::enums::MessageMedia::WebPage(_)) => None,
        Some(tl::enums::MessageMedia::Photo(_)) => {
            let Some(media) = message.media() else {
                return Ok(CopyPlan::Unsupported);
            };
            Some(MediaCopy::Photo(media))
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
            })
        }
        // Polls, locations, contacts, dice, games: no re-sendable media.
        _ => return Ok(CopyPlan::Unsupported),
    };

    let Some(media) = media else {
        return send_text_copy(handles, destination, to_peer_id, text, entities).await;
    };
    let info = crate::media::describe_with(message, allow_ttl);
    let kind = info.kind;
    if media.size().map(|size| size as u64).unwrap_or(0) > MAX_SEND_BYTES as u64 {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    let ext = info.file_ext.unwrap_or("bin");
    let path = copy_temp_path(i64::from(raw.id), ext);
    let downloaded = match &media {
        MediaCopy::Photo(inner) | MediaCopy::Document { media: inner, .. } => {
            crate::chats::download_to(&handles.client, inner, &path, |_| {}, None).await
        }
    };
    if let Err(err) = downloaded {
        let _ = std::fs::remove_file(&path);
        return Err(err);
    }
    let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    if size == 0 {
        let _ = std::fs::remove_file(&path);
        return Err(UiError::new("FILE_EMPTY", "the media could not be downloaded"));
    }
    let name = if info.file_name.is_empty() {
        format!("file.{ext}")
    } else {
        info.file_name.clone()
    };
    let token = format!("copy-{}-{}", raw.id, generate_random_ids(1)[0]);
    let uploaded = upload_source(
        handles,
        &name,
        &token,
        UploadSource::Staged { path: &path, size },
    )
    .await;
    let _ = std::fs::remove_file(&path);
    let uploaded = uploaded?;
    let raw_media = match media {
        MediaCopy::Photo(_) => raw_uploaded_photo(uploaded),
        MediaCopy::Document { mime, attributes, .. } => {
            raw_uploaded_document(uploaded, mime, attributes)
        }
    };
    let random_id = generate_random_ids(1)[0];
    let request = send_media_request(&destination, raw_media, &text, &entities, random_id);
    let response = handles.client.invoke(&request).await.map_err(UiError::from)?;
    let mut pending = accepted_pending_row(to_peer_id, random_id, text.clone(), None);
    pending.kind = kind.to_owned();
    pending.file_name = info.file_name.clone();
    pending.file_size = info.file_size;
    pending.playable = info.file_ext.is_some();
    pending.duration = info.duration;
    let input = grammers_client::message::InputMessage::new()
        .text(text.clone())
        .fmt_entities(entities.clone());
    let row = resolve_single_message(
        handles, destination, to_peer_id, random_id, response, input, pending,
    )
    .await;
    cache_sent_rows(handles, std::slice::from_ref(&row));
    Ok(CopyPlan::Row(row))
}

/// Which preserved file a copy needs, plus what makes it a document.
enum MediaCopy {
    Photo(grammers_client::media::Media),
    Document {
        media: grammers_client::media::Media,
        mime: String,
        attributes: Vec<tl::enums::DocumentAttribute>,
    },
}

impl MediaCopy {
    fn size(&self) -> Option<usize> {
        match self {
            MediaCopy::Photo(media) | MediaCopy::Document { media, .. } => media.size(),
        }
    }
}

/// A text-only copy: the exact text and entities, no forward header.
async fn send_text_copy(
    handles: &crate::tg::Handles,
    destination: PeerRef,
    to_peer_id: i64,
    text: String,
    entities: Vec<tl::enums::MessageEntity>,
) -> Result<CopyPlan, UiError> {
    let random_id = generate_random_ids(1)[0];
    let request = tl::functions::messages::SendMessage {
        no_webpage: false,
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&destination).into(),
        reply_to: None,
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
    let response = handles.client.invoke(&request).await.map_err(UiError::from)?;
    let pending = accepted_pending_row(to_peer_id, random_id, text.clone(), None);
    let input = grammers_client::message::InputMessage::new()
        .text(text)
        .fmt_entities(entities);
    let row = resolve_single_message(
        handles, destination, to_peer_id, random_id, response, input, pending,
    )
    .await;
    cache_sent_rows(handles, std::slice::from_ref(&row));
    Ok(CopyPlan::Row(row))
}

/// A unique temp path for one downloaded copy.
fn copy_temp_path(id: i64, ext: &str) -> std::path::PathBuf {
    let token = generate_random_ids(1)[0].unsigned_abs();
    std::env::temp_dir().join(format!("kyus-copy-{id}-{token}.{ext}"))
}

/// `messages.sendMedia` carrying the copied caption and its exact entities.
fn send_media_request(
    destination: &PeerRef,
    media: tl::enums::InputMedia,
    text: &str,
    entities: &[tl::enums::MessageEntity],
    random_id: i64,
) -> tl::functions::messages::SendMedia {
    tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: destination.into(),
        reply_to: None,
        media,
        message: text.to_owned(),
        random_id,
        reply_markup: None,
        entities: (!entities.is_empty()).then_some(entities.to_vec()),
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
pub(crate) fn generate_random_ids(count: usize) -> Vec<i64> {
    use std::sync::atomic::{AtomicI64, Ordering};

    static LAST_RANDOM: AtomicI64 = AtomicI64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as i64)
        .unwrap_or(1);
    let _ = LAST_RANDOM.compare_exchange(0, now, Ordering::SeqCst, Ordering::SeqCst);
    (0..count)
        .map(|_| LAST_RANDOM.fetch_add(1, Ordering::SeqCst))
        .collect()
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
    peer_id: i64,
    random_id: i64,
    response: tl::enums::Updates,
    input: grammers_client::message::InputMessage,
    pending: MessageRow,
) -> MessageRow {
    match classify_send_response(response, &[random_id]) {
        SendEcho::Short(short) => {
            let message = Message::from_raw_short_updates(&handles.client, short, input, peer);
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
    if options.is_empty() {
        return Err(UiError::new("VOTE_INVALID", "no poll option was chosen"));
    }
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
            Some(Contact {
                id,
                title,
                photo_id,
                presence,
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

/// Largest file sent from the window in one go. The bytes pass through
/// memory once, so this bounds the peak; Telegram itself allows 2 GB.
const MAX_SEND_BYTES: usize = 512 * 1024 * 1024;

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
    /// Send a picture compressed as a photo rather than as a file.
    pub as_photo: bool,
    /// Ties upload progress events to this file.
    pub token: String,
    /// For a video the window could read: seconds, width, height. With it
    /// the file is sent as a playable video rather than as a plain file.
    pub video: Option<(u64, i32, i32)>,
}

/// Uploads `bytes` and sends them as a photo or a document.
async fn send_file_inner(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    source: UploadSource<'_>,
) -> Result<MessageRow, UiError> {
    use grammers_client::message::InputMessage;

    let (caption, entities) = crate::markup::parse(file.caption.trim());
    if caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    tauri::async_runtime::spawn_blocking(prune_staging);
    let handles = tg.handles_for(slot).await?;
    let peer = resolve_peer(&handles, file.peer_id).await?;
    let size = source.size();
    let uploaded = upload_source(&handles, &file.name, &file.token, source).await?;

    let raw_attributes = file
        .video
        .map(|(seconds, w, h)| {
            vec![
                grammers_client::media::Attribute::Video {
                    round_message: false,
                    supports_streaming: true,
                    duration: std::time::Duration::from_secs(seconds),
                    w,
                    h,
                }
                .into(),
            ]
        })
        .unwrap_or_default();
    let raw_media = if file.as_photo {
        raw_uploaded_photo(uploaded.clone())
    } else {
        raw_uploaded_document(uploaded.clone(), mime_for_name(&file.name), raw_attributes)
    };
    let message = InputMessage::new()
        .text(caption.clone())
        .fmt_entities(entities.clone())
        .reply_to(file.reply_to);
    let message = if file.as_photo {
        message.photo(uploaded)
    } else if let Some((seconds, w, h)) = file.video {
        // Without this attribute Telegram files the upload under documents:
        // no inline player, no preview, in every client.
        message
            .document(uploaded)
            .attribute(grammers_client::media::Attribute::Video {
                round_message: false,
                supports_streaming: true,
                duration: std::time::Duration::from_secs(seconds),
                w,
                h,
            })
    } else {
        message.document(uploaded)
    };

    let random_id = generate_random_ids(1)[0];
    let request = tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: file.reply_to.map(input_reply_to),
        media: raw_media,
        message: caption.clone(),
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
    };
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(file.peer_id, random_id, caption, file.reply_to);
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
    if let Some((seconds, w, h)) = file.video {
        pending.duration = seconds.try_into().unwrap_or(i32::MAX);
        pending.image_w = w;
        pending.image_h = h;
    }
    let row = resolve_single_message(
        &handles,
        peer,
        file.peer_id,
        random_id,
        response,
        message,
        pending,
    )
    .await;
    cache_sent_rows(&handles, std::slice::from_ref(&row));
    Ok(row)
}

/// Sends a file from the raw IPC body (the bytes are already in memory).
pub async fn send_file(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    bytes: &[u8],
) -> Result<MessageRow, UiError> {
    send_file_inner(tg, slot, file, UploadSource::Bytes(bytes)).await
}

/// Sends a file staged chunk-by-chunk to a temp file: `upload_stream` reads it
/// back in chunks, so a large file never sits whole in Rust memory.
pub async fn send_file_staged(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    path: &std::path::Path,
    size: u64,
) -> Result<MessageRow, UiError> {
    send_file_inner(tg, slot, file, UploadSource::Staged { path, size }).await
}

/// Uploads `bytes` to Telegram, reporting progress under `token`. The bytes
/// are only borrowed: a 512 MB upload must not be duplicated in memory.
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
    if size > MAX_SEND_BYTES {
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
        .client
        .upload_stream(&mut reader, size, name.to_owned())
        .await
        .map_err(|err| UiError::new("UPLOAD_FAILED", err.to_string()))
}

/// Where an upload's bytes come from: the raw IPC body (voice, or a fallback)
/// or a staged temp file written chunk-by-chunk, so a large file never sits
/// whole in WebView or Rust memory — `upload_stream` reads it back in chunks.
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
) -> Result<grammers_client::media::Uploaded, UiError> {
    match source {
        UploadSource::Bytes(bytes) => {
            upload(handles, name, token, std::io::Cursor::new(bytes), bytes.len()).await
        }
        UploadSource::Staged { path, size } => {
            let file = tokio::fs::File::open(path)
                .await
                .map_err(|err| UiError::new("UPLOAD_FAILED", err.to_string()))?;
            upload(handles, name, token, file, size as usize).await
        }
    }
}

/// Temp file holding a chunk-staged upload, keyed by account + token. Both are
/// restricted to filename-safe characters so neither can escape the temp dir.
pub fn staging_path(slot: &str, token: &str) -> Result<std::path::PathBuf, UiError> {
    let safe = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !safe(slot) || !safe(token) {
        return Err(UiError::new("BAD_REQUEST", "invalid upload staging key"));
    }
    Ok(std::env::temp_dir().join(format!("kyus-upload-{slot}-{token}.part")))
}

/// Appends one chunk to a staged upload, returning the accumulated size. The
/// window sends chunks sequentially, so a plain append is race-free per token.
pub fn stage_chunk(slot: &str, token: &str, bytes: &[u8], offset: u64) -> Result<u64, UiError> {
    use std::io::Write;
    let path = staging_path(slot, token)?;
    // checked_add: a crafted x-offset header must not wrap past the cap.
    offset
        .checked_add(bytes.len() as u64)
        .filter(|end| *end <= MAX_SEND_BYTES as u64)
        .ok_or_else(|| UiError::new("FILE_TOO_BIG", "the file is too big"))?;
    let mut file = if offset == 0 {
        // The first chunk (re)creates the file, so a retry that reuses the token
        // truncates any earlier partial instead of appending to it (corruption).
        std::fs::File::create(&path)?
    } else {
        let file = std::fs::OpenOptions::new().append(true).open(&path)?;
        if file.metadata()?.len() != offset {
            return Err(UiError::new("STAGING_OFFSET", "upload chunks arrived out of order"));
        }
        file
    };
    file.write_all(bytes)?;
    Ok(file.metadata()?.len())
}

/// Removes a staged upload's temp file (best effort, after send or on error).
pub fn discard_staged(slot: &str, token: &str) {
    if let Ok(path) = staging_path(slot, token) {
        let _ = std::fs::remove_file(path);
    }
}

/// Reclaims staging temp files abandoned by a window that died mid-upload.
pub fn prune_staging() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let staging = name.starts_with("kyus-upload-") && name.ends_with(".part");
        // Copy-resend also stages a full media file in the temp dir.
        let copy = name.starts_with("kyus-copy-");
        if !staging && !copy {
            continue;
        }
        let stale = entry
            .metadata()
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
) -> Result<(), UiError> {
    let handles = tg.handles_for(slot).await?;
    prune_uploads(tg)?;
    tauri::async_runtime::spawn_blocking(prune_staging);
    let size = source.size();
    let uploaded = upload_source(&handles, name, token, source).await?;
    let key = crate::tg::upload_key(&handles.slot, token);
    {
        let mut waiting = tg
            .uploads
            .lock()
            .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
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
    upload_file_inner(tg, slot, name, token, UploadSource::Bytes(bytes)).await
}

/// Uploads one album file staged chunk-by-chunk to a temp file.
pub async fn upload_file_staged(
    tg: &Telegram,
    slot: &str,
    name: &str,
    token: &str,
    path: &std::path::Path,
    size: u64,
) -> Result<(), UiError> {
    upload_file_inner(tg, slot, name, token, UploadSource::Staged { path, size }).await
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AlbumJobState {
    Ready,
    Sending,
    Done,
}

/// Drops waiting-room state when a started album job errors or its future is
/// cancelled. Ready jobs keep uploads for correction; Done jobs own no
/// waiting-room cleanup because Telegram already accepted the send.
struct AlbumJobGuard<'a> {
    tg: &'a Telegram,
    slot: String,
    tokens: Vec<String>,
    state: AlbumJobState,
}

impl<'a> AlbumJobGuard<'a> {
    fn ready(tg: &'a Telegram, slot: &str, tokens: Vec<String>) -> Self {
        Self {
            tg,
            slot: slot.to_owned(),
            tokens,
            state: AlbumJobState::Ready,
        }
    }

    fn start_sending(&mut self) {
        self.state = AlbumJobState::Sending;
    }

    fn mark_done(&mut self) {
        self.state = AlbumJobState::Done;
    }
}

impl Drop for AlbumJobGuard<'_> {
    fn drop(&mut self) {
        if self.state == AlbumJobState::Sending {
            if let Err(err) = discard_uploads(self.tg, &self.slot, &self.tokens) {
                tracing::warn!("failed to discard cancelled album uploads: {}", err.message);
            }
        }
    }
}

/// Best-effort cancellation hook for album jobs. The slot is always explicit
/// so one account can never discard another account's identical token.
pub fn discard_uploads(tg: &Telegram, slot: &str, tokens: &[String]) -> Result<(), UiError> {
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
    peer_id: i64,
    items: Vec<AlbumItem>,
    caption: &str,
    reply_to: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    use grammers_client::media::Attribute;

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
    let peer = resolve_peer(&handles, peer_id).await?;
    prune_uploads(tg)?;
    let mut job = AlbumJobGuard::ready(
        tg,
        &handles.slot,
        items.iter().map(|item| item.token.clone()).collect(),
    );
    let uploaded = {
        let mut waiting = tg
            .uploads
            .lock()
            .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
        let mut metadata = upload_metadata()
            .lock()
            .map_err(|_| UiError::internal("upload metadata lock is poisoned"))?;
        let uploaded = drain_ready_uploads(&mut waiting, &handles.slot, &items)?;
        for item in &items {
            metadata.remove(&crate::tg::upload_key(&handles.slot, &item.token));
        }
        uploaded
    };
    job.start_sending();

    let random_ids = generate_random_ids(items.len());
    let mut multi_media = Vec::with_capacity(items.len());
    for (index, ((item, file), random_id)) in items
        .iter()
        .zip(uploaded)
        .zip(random_ids.iter().copied())
        .enumerate()
    {
        let name = uploaded_name(&file);
        let media = if item.as_photo {
            raw_uploaded_photo(file)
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
            raw_uploaded_document(file, mime_for_name(&name), attributes)
        };
        // Match grammers' album preparation: uploaded media is first turned
        // into a server-side reference, then SendMultiMedia carries that
        // reference with our own random ID.
        let media = handles
            .client
            .upload_media(peer, media)
            .await?
            .and_then(|media| media.to_raw_input_media())
            .ok_or_else(|| UiError::new("UPLOAD_FAILED", "the media could not be prepared"))?;
        multi_media.push(
            tl::types::InputSingleMedia {
                media,
                random_id,
                message: if index == 0 { caption.clone() } else { String::new() },
                entities: (index == 0 && !entities.is_empty()).then(|| entities.clone()),
            }
            .into(),
        );
    }

    let request = tl::functions::messages::SendMultiMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: reply_to.map(input_reply_to),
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
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    job.mark_done();
    let ids = match classify_send_response(response, &random_ids) {
        SendEcho::Ids(ids) => ids,
        SendEcho::Short(short) => vec![short.id],
        SendEcho::Pending => Vec::new(),
    };
    let rows = fetch_message_rows(&handles, peer, &ids, peer_id).await;
    cache_sent_rows(&handles, &rows);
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
) -> Result<MessageRow, UiError> {
    if bytes.is_empty() {
        return Err(UiError::new("VOICE_EMPTY", "the recording is empty"));
    }
    // Capture the recording's account before the CPU-bound conversion. The
    // window supplies the slot it captured before Blob.arrayBuffer(), so the
    // whole frontend/backend await chain stays on that one account.
    let handles = tg.handles_for(slot).await?;
    // The transcode is CPU-bound and must not block a tokio worker. The
    // recording is copied into the blocking task because spawn_blocking
    // needs 'static — recordings are a few MB at most, so unlike file
    // uploads this copy is cheap.
    let recording = bytes.to_vec();
    let converted = tauri::async_runtime::spawn_blocking(move || crate::voice::convert(recording))
        .await
        .map_err(UiError::internal)??;
    let peer = resolve_peer(&handles, peer_id).await?;
    let uploaded = upload(
        &handles,
        "voice.ogg",
        "voice",
        std::io::Cursor::new(&converted.ogg),
        converted.ogg.len(),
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
    );
    let message = grammers_client::message::InputMessage::new()
        .reply_to(reply_to)
        .mime_type("audio/ogg")
        .document(uploaded)
        .attribute(voice_attribute(Some(converted.waveform)));
    let random_id = generate_random_ids(1)[0];
    let request = tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: reply_to.map(input_reply_to),
        media: raw_media,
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
    };
    let response = invoke_accepted(
        || handles.client.invoke(&request),
        || schedule_send_offline(tg, &handles),
    )
    .await?;
    let mut pending = accepted_pending_row(peer_id, random_id, String::new(), reply_to);
    pending.kind = "voice".to_owned();
    pending.file_name = "voice.ogg".to_owned();
    pending.file_size = converted.ogg.len() as i64;
    pending.playable = true;
    pending.duration = converted.duration as i32;
    let row = resolve_single_message(
        &handles,
        peer,
        peer_id,
        random_id,
        response,
        message,
        pending,
    )
    .await;
    cache_sent_rows(&handles, std::slice::from_ref(&row));
    Ok(row)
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
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let handles = handles_for_action(tg, slot).await?;
    let request = tl::functions::contacts::Search {
        q: q.to_owned(),
        limit: limit.clamp(1, 100) as i32,
        bots: false,
        broadcasts: false,
    };
    let tl::enums::contacts::Found::Found(found) = handles.client.invoke(&request).await?;
    let mut peers: Vec<PeerInfo> = found.users.iter().cloned().map(PeerInfo::from).collect();
    peers.extend(found.chats.iter().cloned().map(PeerInfo::from));
    handles.session.cache_peers(peers).await.map_err(UiError::internal)?;

    let mut out = Vec::new();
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
            out.push(FoundChat { id: chats::dialog_id(pid), kind: "user".to_owned(), title, photo_id });
        }
    }
    for chat in found.chats {
        let (pid, kind, title) = match chat {
            tl::enums::Chat::Chat(c) => (PeerId::chat(c.id), "group", c.title),
            tl::enums::Chat::Channel(c) => (PeerId::channel(c.id), "channel", c.title),
            _ => continue,
        };
        let Some(pid) = pid else { continue };
        out.push(FoundChat { id: chats::dialog_id(pid), kind: kind.to_owned(), title, photo_id: None });
    }
    out.truncate(limit as usize);
    Ok(out)
}

/// Messages in one chat containing `query`, newest first.
pub async fn search_chat(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    query: &str,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let mut iter = handles
        .client
        .search_messages(peer)
        .query(query)
        .limit(limit.clamp(1, 100));
    let mut rows = Vec::new();
    while let Some(message) = iter.next().await? {
        rows.push(chats::message_row(&message, peer_id));
    }
    Ok(rows)
}

/// A message found by the global search, with the chat it is in.
#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FoundMessage {
    pub message: MessageRow,
    pub peer: chats::PeerSummary,
}

/// Messages in all chats containing `query`, newest first.
pub async fn search_global(
    tg: &Telegram,
    slot: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<FoundMessage>, UiError> {
    let query = query.trim();
    if query.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let handles = handles_for_action(tg, slot).await?;
    let mut iter = handles
        .client
        .search_all_messages()
        .query(query)
        .limit(limit.clamp(1, 100));
    let mut found = Vec::new();
    while let Some(message) = iter.next().await? {
        let peer_id = chats::dialog_id(message.peer_id());
        found.push(FoundMessage {
            message: chats::message_row(&message, peer_id),
            peer: chats::peer_summary(message.peer()),
        });
    }
    Ok(found)
}

/// Parameters for creating or updating a Telegram chat folder.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFolderInput {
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
    full_order.push(0);
    let mut seen = std::collections::HashSet::new();
    seen.insert(0);
    for &id in order {
        if id >= 2 && seen.insert(id) {
            full_order.push(id);
        }
    }
    full_order
}

async fn resolve_folder_peers(
    handles: &crate::tg::Handles,
    self_id: i64,
    ids: &[i64],
) -> Vec<tl::enums::InputPeer> {
    let mut out = Vec::with_capacity(ids.len());
    for &pid in ids {
        if pid == self_id {
            out.push(tl::enums::InputPeer::PeerSelf);
        } else if let Ok(peer) = resolve_peer(handles, pid).await {
            out.push((&peer).into());
        }
    }
    out
}

/// Creates or updates a Telegram chat folder and returns the refreshed folder list.
pub async fn save_folder(
    tg: &Telegram,
    slot: Option<&str>,
    self_id: i64,
    input: SaveFolderInput,
) -> Result<Vec<chats::Folder>, UiError> {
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

    let handles = handles_for_action(tg, slot).await?;
    let pinned_peers = resolve_folder_peers(&handles, self_id, &pinned_ids).await;
    let include_peers = resolve_folder_peers(&handles, self_id, &include_ids).await;
    let exclude_peers = resolve_folder_peers(&handles, self_id, &exclude_ids).await;

    let filter = tl::types::DialogFilter {
        contacts: input.contacts,
        non_contacts: input.non_contacts,
        groups: input.groups,
        broadcasts: input.channels,
        bots: input.bots,
        exclude_muted: input.exclude_muted,
        exclude_read: input.exclude_read,
        exclude_archived: input.exclude_archived,
        title_noanimate: false,
        id,
        title: tl::enums::TextWithEntities::Entities(tl::types::TextWithEntities {
            text: title,
            entities: Vec::new(),
        }),
        emoticon: clean_emoticon,
        color: None,
        pinned_peers,
        include_peers,
        exclude_peers,
    };

    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFilter {
            id,
            filter: Some(tl::enums::DialogFilter::Filter(filter)),
        })
        .await?;

    chats::folders(tg, slot, self_id).await
}

/// Deletes a Telegram chat folder and returns the refreshed folder list.
pub async fn delete_folder(
    tg: &Telegram,
    slot: Option<&str>,
    self_id: i64,
    folder_id: i32,
) -> Result<Vec<chats::Folder>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFilter {
            id: folder_id,
            filter: None,
        })
        .await?;
    chats::folders(tg, slot, self_id).await
}

/// Updates the server-side order of Telegram chat folders and returns the refreshed list.
pub async fn reorder_folders(
    tg: &Telegram,
    slot: Option<&str>,
    self_id: i64,
    order: Vec<i32>,
) -> Result<Vec<chats::Folder>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let full_order = build_dialog_filters_order(&order);
    handles
        .client
        .invoke(&tl::functions::messages::UpdateDialogFiltersOrder { order: full_order })
        .await?;
    chats::folders(tg, slot, self_id).await
}

#[cfg(test)]
mod tests {
    use super::{
        AlbumItem, AlbumJobGuard, AlbumJobState, SendEcho, WaitingUploadMeta, accepted_pending_row,
        archive, cache_sent_rows_with, classify_send_response, clear_history, clear_history_until_done,
        delete_messages, discard_staged, discard_uploads, drain_ready_uploads, edit_message, forward,
        invoke_accepted, invoke_accepted_vote, mark_unread, pin_dialog, pin_message, raw_uploaded_document,
        reaction_allowlist, react, select_upload_evictions, send_file, send_voice, set_typing,
        stage_chunk, staging_path, upload_metadata, validate_album_items,
        OutgoingFile,
    };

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
        let dir = std::env::temp_dir().join(format!("kyus-upload-discard-test-{}", std::process::id()));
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

    #[test]
    fn album_job_states_control_upload_cleanup() {
        let dir = std::env::temp_dir().join(format!("kyus-album-job-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        tg.uploads
            .lock()
            .unwrap()
            .insert(crate::tg::upload_key("0", "done"), uploaded_file("done.jpg"));
        let mut done = AlbumJobGuard::ready(&tg, "0", vec!["done".to_owned()]);
        assert_eq!(done.state, AlbumJobState::Ready);
        done.start_sending();
        assert_eq!(done.state, AlbumJobState::Sending);
        done.mark_done();
        assert_eq!(done.state, AlbumJobState::Done);
        drop(done);
        assert!(tg.uploads.lock().unwrap().contains_key(&crate::tg::upload_key("0", "done")));

        tg.uploads
            .lock()
            .unwrap()
            .insert(crate::tg::upload_key("0", "cancelled"), uploaded_file("cancel.jpg"));
        let mut cancelled = AlbumJobGuard::ready(&tg, "0", vec!["cancelled".to_owned()]);
        cancelled.start_sending();
        drop(cancelled);
        assert!(!tg.uploads.lock().unwrap().contains_key(&crate::tg::upload_key("0", "cancelled")));

        discard_uploads(&tg, "0", &["done".to_owned()]).unwrap();
        assert!(tg.uploads.lock().unwrap().is_empty());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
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
        cache_sent_rows_with(&rows, |_| {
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
    fn updates_echo_preserves_random_id_order() {
        use grammers_client::tl;
        let response = updates_response(vec![
            tl::types::UpdateMessageId { id: 102, random_id: 12 }.into(),
            tl::types::UpdateMessageId { id: 101, random_id: 11 }.into(),
        ]);
        assert_eq!(classify_send_response(response, &[11, 12]), SendEcho::Ids(vec![101, 102]));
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
        assert_eq!(classify_send_response(response, &[11]), SendEcho::Ids(vec![77]));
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
        let SendEcho::Short(short) = classify_send_response(response, &[11]) else {
            panic!("UpdateShortSentMessage must remain a concrete echo");
        };
        assert_eq!(short.id, 42);
    }

    #[test]
    fn too_long_is_accepted_pending() {
        assert_eq!(
            classify_send_response(grammers_client::tl::enums::Updates::TooLong, &[11]),
            SendEcho::Pending
        );
    }

    #[test]
    fn missing_echo_is_accepted_pending_not_zero_id() {
        assert_eq!(
            classify_send_response(updates_response(Vec::new()), &[11]),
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
            ),
            SendEcho::Pending
        );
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
        let dir = std::env::temp_dir().join(format!("kyus-action-slot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let forward_err = forward(&tg, Some("../x"), 1, &[1], 2, false)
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
        let dir = std::env::temp_dir().join(format!("kyus-action-slot2-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let bad = "../x";
        let pin_dialog_err = pin_dialog(&tg, Some(bad), 1, true).await.expect_err("pin_dialog must validate the slot");
        assert_eq!(pin_dialog_err.code, "SLOT_INVALID");
        let mark_unread_err = mark_unread(&tg, Some(bad), 1, true).await.expect_err("mark_unread must validate the slot");
        assert_eq!(mark_unread_err.code, "SLOT_INVALID");
        let archive_err = archive(&tg, Some(bad), 1, true).await.expect_err("archive must validate the slot");
        assert_eq!(archive_err.code, "SLOT_INVALID");
        let typing_err = set_typing(&tg, Some(bad), 1).await.expect_err("set_typing must validate the slot");
        assert_eq!(typing_err.code, "SLOT_INVALID");
        let react_err = react(&tg, Some(bad), 1, 1, "👍").await.expect_err("react must validate the slot");
        assert_eq!(react_err.code, "SLOT_INVALID");
        let delete_err = delete_messages(&tg, Some(bad), 1, &[1], false).await.expect_err("delete_messages must validate the slot");
        assert_eq!(delete_err.code, "SLOT_INVALID");
        let pin_err = pin_message(&tg, Some(bad), 1, 1, true).await.expect_err("pin_message must validate the slot");
        assert_eq!(pin_err.code, "SLOT_INVALID");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edit_rejects_markup_whose_plain_text_is_empty() {
        let dir = std::env::temp_dir().join(format!("kyus-edit-empty-test-{}", std::process::id()));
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
        let dir = std::env::temp_dir().join(format!("kyus-edit-length-test-{}", std::process::id()));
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
        let dir = std::env::temp_dir().join(format!("kyus-caption-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let file = OutgoingFile {
            peer_id: 1,
            name: "x.txt".to_owned(),
            caption: "**a**".repeat(300),
            reply_to: None,
            as_photo: false,
            token: "caption".to_owned(),
            video: None,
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
        let dir = std::env::temp_dir().join(format!("kyus-voice-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = send_voice(&tg, "0", 1, None, &[])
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
        let dir = std::env::temp_dir().join(format!("kyus-voice-slot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = send_voice(&tg, "missing", 1, None, b"not an opus recording")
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
            .starts_with("kyus-upload-"));
    }

    #[test]
    fn stage_chunk_appends_sequential_chunks_then_discards() {
        let token = format!("stage-test-{}", std::process::id());
        assert_eq!(stage_chunk("slot", &token, b"abc", 0).unwrap(), 3);
        assert_eq!(stage_chunk("slot", &token, b"defg", 3).unwrap(), 7);
        let path = staging_path("slot", &token).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdefg");
        discard_staged("slot", &token);
        assert!(!path.exists());
    }

    #[test]
    fn stage_chunk_offset_zero_resets_a_partial_and_rejects_gaps() {
        let token = format!("stage-reset-{}", std::process::id());
        stage_chunk("slot", &token, b"partial", 0).unwrap();
        // A gap (offset != accumulated size) is rejected, not blindly appended.
        assert!(stage_chunk("slot", &token, b"xx", 99).is_err());
        // A retry starts at offset 0 and TRUNCATES the partial — no corruption.
        assert_eq!(stage_chunk("slot", &token, b"fresh", 0).unwrap(), 5);
        let path = staging_path("slot", &token).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"fresh");
        discard_staged("slot", &token);
    }

    #[test]
    fn raw_fallback_cap_rejects_oversized_bodies() {
        assert!(super::raw_body_within_cap(&[0u8; 1024]).is_ok());
        assert!(super::raw_body_within_cap(&vec![0u8; super::RAW_FALLBACK_CAP + 1]).is_err());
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
}
