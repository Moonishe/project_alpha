//! What the context menus do to chats and messages: pin, archive, mute,
//! mark unread, clear, delete; react, reply, edit, forward, pin, delete.

use grammers_client::message::{InputReactions, Message};
use grammers_client::tl;
use grammers_session::types::{PeerKind, PeerRef};

use crate::chats::{self, resolve_peer, with_db};
use crate::error::UiError;
use crate::store::chats::{self as cache, MessageRow};
use crate::tg::Telegram;

/// Telegram's fixed ID of the Archive folder.
const ARCHIVE_FOLDER: i32 = 1;

fn dialog_peer(peer: &PeerRef) -> tl::enums::InputDialogPeer {
    tl::types::InputDialogPeer { peer: peer.into() }.into()
}

pub async fn pin_dialog(tg: &Telegram, peer_id: i64, pinned: bool) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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
    Ok(())
}

/// The "unread" mark of a chat, which official clients set by hand. The
/// mark is cached too, so the tray total knows it even with the window
/// closed (the server's own mark rides the RPC above).
pub async fn mark_unread(tg: &Telegram, peer_id: i64, unread: bool) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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

pub async fn archive(tg: &Telegram, peer_id: i64, archived: bool) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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
pub async fn clear_history(tg: &Telegram, peer_id: i64) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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
pub async fn delete_chat(tg: &Telegram, peer_id: i64) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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
pub async fn set_typing(tg: &Telegram, peer_id: i64) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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
pub async fn toggle_ghost_exception(tg: &Telegram, peer_id: i64, on: bool) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    with_db(&handles.db, |conn| cache::set_ghost_exception(conn, peer_id, on))
}

/// Adds or removes the per-chat ghost-typing exception (see `set_typing`).
pub async fn toggle_ghost_typing_exception(
    tg: &Telegram,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    with_db(&handles.db, |conn| cache::set_ghost_typing_exception(conn, peer_id, on))
}

/// Sets the user's reaction to `emoji`, or removes it when `emoji` is empty.
pub async fn react(tg: &Telegram, peer_id: i64, message_id: i32, emoji: &str) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    // Telegram names its reactions without the "emoji presentation" mark
    // that keyboards and pickers add (the red heart is the usual victim).
    let emoji = emoji.replace('\u{fe0f}', "");
    // A custom emoji already under the message can be added by anyone; it
    // is named "custom:<document ID>" (see `chats::reactions`).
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

/// The reactions a chat allows: `None` when any emoji goes, otherwise the
/// list its admins chose (empty when reactions are switched off).
pub async fn allowed_reactions(tg: &Telegram, peer_id: i64) -> Result<Option<Vec<String>>, UiError> {
    use tl::enums::{ChatFull, ChatReactions};

    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let available = match peer.id.kind() {
        PeerKind::User => return Ok(None),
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
    Ok(match available {
        Some(ChatReactions::All(_)) => None,
        Some(ChatReactions::Some(some)) => Some(
            some.reactions
                .into_iter()
                .filter_map(|reaction| match reaction {
                    tl::enums::Reaction::Emoji(emoji) => Some(emoji.emoticon),
                    _ => None,
                })
                .collect(),
        ),
        Some(ChatReactions::None) | None => Some(Vec::new()),
    })
}

pub async fn edit_message(
    tg: &Telegram,
    peer_id: i64,
    message_id: i32,
    text: &str,
) -> Result<(), UiError> {
    // Validate what Telegram will actually receive: markup delimiters do not
    // count toward the text limit, and delimiters alone are an empty message.
    let (plain, entities) = crate::markup::parse(text.trim());
    if plain.trim().is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if plain.encode_utf16().count() > 4096 {
        return Err(UiError::new("MESSAGE_TOO_LONG", "message is too long"));
    }
    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let message = grammers_client::message::InputMessage::new()
        .text(plain)
        .fmt_entities(entities);
    handles.client.edit_message(peer, message_id, message).await?;
    // Editing reveals online just like sending (the reference classifies
    // messages.editMessage as an online request) — close the window.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(())
}

/// Deletes messages, for everyone or only for the user. In channels and
/// supergroups deletion is always for everyone.
pub async fn delete_messages(
    tg: &Telegram,
    peer_id: i64,
    ids: &[i32],
    for_everyone: bool,
) -> Result<(), UiError> {
    let handles = tg.handles().await?;
    let peer = resolve_peer(&handles, peer_id).await?;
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
    peer_id: i64,
    message_id: i32,
    pinned: bool,
) -> Result<(), UiError> {
    let handles = tg.handles().await?;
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

/// Forwards messages into another chat and returns them as they appear there.
/// `drop_author` hides the original sender ("forward without author"); the
/// default keeps the usual grammers path.
pub async fn forward(
    tg: &Telegram,
    from_peer_id: i64,
    ids: &[i32],
    to_peer_id: i64,
    drop_author: bool,
) -> Result<Vec<MessageRow>, UiError> {
    let handles = tg.handles().await?;
    let source = resolve_peer(&handles, from_peer_id).await?;
    let destination = resolve_peer(&handles, to_peer_id).await?;
    let sent = if drop_author {
        forward_without_author(&handles, source, destination, ids).await?
    } else {
        handles.client.forward_messages(destination, ids, source).await?
    };
    let rows: Vec<MessageRow> = sent
        .into_iter()
        .flatten()
        .map(|message| chats::message_row(&message, to_peer_id))
        .collect();
    with_db(&handles.db, |conn| cache::save_messages(conn, &rows))?;
    // Ghost online: forwarding reveals online just like sending does.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(rows)
}

/// grammers 0.12 hardcodes `drop_author: false` inside `forward_messages`,
/// so the "without author" variant builds the raw TL request itself. The
/// response only carries raw updates, and grammers keeps its peer-map
/// machinery private — instead of duplicating the whole `Message`/row
/// mapping, the forwarded messages are fetched back by ID (one extra RPC
/// on this path only) so the normal row pipeline applies unchanged.
async fn forward_without_author(
    handles: &crate::tg::Handles,
    source: PeerRef,
    destination: PeerRef,
    ids: &[i32],
) -> Result<Vec<Option<Message>>, UiError> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicI64, Ordering};

    // Same scheme as grammers' private generate_random_ids: a nanosecond
    // stamp bumped per ID, unique enough for the server's random_id echo.
    static LAST_RANDOM: AtomicI64 = AtomicI64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(1);
    let _ = LAST_RANDOM.compare_exchange(0, now, Ordering::SeqCst, Ordering::SeqCst);
    let random_id: Vec<i64> = (0..ids.len())
        .map(|_| LAST_RANDOM.fetch_add(1, Ordering::SeqCst))
        .collect();

    let request = tl::functions::messages::ForwardMessages {
        silent: false,
        background: false,
        with_my_score: false,
        drop_author: true,
        drop_media_captions: false,
        noforwards: false,
        allow_paid_floodskip: false,
        from_ephemeral: false,
        from_peer: (&source).into(),
        id: ids.to_vec(),
        random_id: random_id.clone(),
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
    let updates = match handles.client.invoke(&request).await? {
        tl::enums::Updates::Updates(updates) => updates.updates,
        tl::enums::Updates::Combined(combined) => combined.updates,
        tl::enums::Updates::TooLong => {
            // The forward HAPPENED, but the echo is too long to carry the
            // ids; the rows arrive through the update stream. Returning
            // Err here would make the UI retry and double-forward.
            tracing::warn!("forward response too long; rows arrive via the update stream");
            return Ok(Vec::new());
        }
        _ => return Err(UiError::internal("unexpected forward response")),
    };

    // The server echoes random_id -> new message ID in UpdateMessageId;
    // keep the caller's order so failed forwards stay missing, as grammers
    // does. Some responses omit the echo — fall back to the IDs carried by
    // the new-message updates themselves.
    let rnd_to_id: HashMap<i64, i32> = updates
        .iter()
        .filter_map(|update| match update {
            tl::enums::Update::MessageId(u) => Some((u.random_id, u.id)),
            _ => None,
        })
        .collect();
    let mut new_ids: Vec<i32> = random_id
        .iter()
        .filter_map(|rnd| rnd_to_id.get(rnd).copied())
        .collect();
    if new_ids.is_empty() {
        new_ids = updates
            .iter()
            .filter_map(|update| match update {
                tl::enums::Update::NewMessage(u) => Some(u.message.id()),
                tl::enums::Update::NewChannelMessage(u) => Some(u.message.id()),
                _ => None,
            })
            .collect();
    }
    Ok(handles
        .client
        .get_messages_by_id(destination, &new_ids)
        .await?)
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
    let updates = match handles.client.invoke(&request).await? {
        tl::enums::Updates::Updates(updates) => updates.updates,
        tl::enums::Updates::Combined(combined) => combined.updates,
        tl::enums::Updates::TooLong => {
            // The vote HAPPENED; the echo is too long to carry results.
            // They arrive through the update stream — an Err here would
            // make the UI retry and double-vote (the forward F16 pattern).
            tracing::warn!("vote response too long; results arrive via the update stream");
            return Ok(());
        }
        _ => return Err(UiError::internal("unexpected vote response")),
    };
    crate::updates::apply_raw_updates(
        &handles.db,
        &ui,
        &tg.settings,
        self_id,
        updates,
    );
    // The echo may carry read-inbox updates: keep the tray in step without
    // waiting for the next stream event.
    tg.recompute_unread();
    // Ghost online: voting reveals online just like sending does.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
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
pub async fn contacts(tg: &Telegram) -> Result<Vec<Contact>, UiError> {
    use grammers_session::Session;
    use grammers_session::types::{PeerId, PeerInfo};

    let handles = tg.handles().await?;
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
pub async fn send_file(
    tg: &Telegram,
    slot: &str,
    file: OutgoingFile,
    bytes: &[u8],
) -> Result<MessageRow, UiError> {
    use grammers_client::message::InputMessage;

    if file.caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    let handles = tg.handles_for(slot).await?;
    let peer = resolve_peer(&handles, file.peer_id).await?;
    let uploaded = upload(&handles, &file.name, &file.token, bytes).await?;

    let (caption, entities) = crate::markup::parse(file.caption.trim());
    let message = InputMessage::new()
        .text(caption)
        .fmt_entities(entities)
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
    let sent = handles.client.send_message(peer, message).await?;
    let row = chats::message_row(&sent, file.peer_id);
    with_db(&handles.db, |conn| cache::save_messages(conn, std::slice::from_ref(&row)))?;
    // Ghost online: close the online window the send itself opened.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(row)
}

/// Uploads `bytes` to Telegram, reporting progress under `token`. The bytes
/// are only borrowed: a 512 MB upload must not be duplicated in memory.
async fn upload(
    handles: &crate::tg::Handles,
    name: &str,
    token: &str,
    bytes: &[u8],
) -> Result<grammers_client::media::Uploaded, UiError> {
    if bytes.is_empty() {
        return Err(UiError::new("FILE_EMPTY", "the file is empty"));
    }
    if bytes.len() > MAX_SEND_BYTES {
        return Err(UiError::new("FILE_TOO_BIG", "the file is too big"));
    }
    let size = bytes.len();
    let ui = handles.ui.clone();
    let token = token.to_owned();
    let mut reader = Counting {
        inner: std::io::Cursor::new(bytes),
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

/// Uploads one file of an album and keeps it until `send_album` asks for it.
pub async fn upload_file(
    tg: &Telegram,
    slot: &str,
    name: &str,
    token: &str,
    bytes: &[u8],
) -> Result<(), UiError> {
    let handles = tg.handles_for(slot).await?;
    let uploaded = upload(&handles, name, token, bytes).await?;
    tg.uploads
        .lock()
        .map_err(|_| UiError::internal("uploads lock is poisoned"))?
        .insert(crate::tg::upload_key(&handles.slot, token), uploaded);
    Ok(())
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
    use grammers_client::media::{Attribute, InputMedia};

    // Validate BEFORE draining the waiting room: a too-long caption must
    // leave the uploads in place so the user can retry with the same tokens
    // instead of orphaning already-uploaded files.
    if caption.encode_utf16().count() > 1024 {
        return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
    }
    // Check out before touching the waiting room: only this account's tokens
    // may be drained, even if the active account changes during the send.
    let handles = tg.handles_for(slot).await?;
    // Whatever happens next, the uploads leave the waiting room.
    let mut uploaded = Vec::with_capacity(items.len());
    {
        let mut waiting = tg
            .uploads
            .lock()
            .map_err(|_| UiError::internal("uploads lock is poisoned"))?;
        for item in &items {
            uploaded.push(waiting.remove(&crate::tg::upload_key(&handles.slot, &item.token)));
        }
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let (caption, entities) = crate::markup::parse(caption.trim());

    let mut medias = Vec::with_capacity(items.len());
    for (index, (item, file)) in items.iter().zip(uploaded).enumerate() {
        let file = file.ok_or_else(|| UiError::new("UPLOAD_FAILED", "the upload is gone"))?;
        let mut media = InputMedia::new();
        if index == 0 {
            media = media.caption(caption.clone()).fmt_entities(entities.clone()).reply_to(reply_to);
        }
        media = if item.as_photo {
            media.photo(file)
        } else if let Some((seconds, w, h)) = parse_video(&item.video) {
            media.document(file).attribute(Attribute::Video {
                round_message: false,
                supports_streaming: true,
                duration: std::time::Duration::from_secs(seconds),
                w,
                h,
            })
        } else {
            media.document(file)
        };
        medias.push(media);
    }

    let sent = handles.client.send_album(peer, medias).await?;
    let rows: Vec<MessageRow> = sent
        .iter()
        .flatten()
        .map(|message| chats::message_row(message, peer_id))
        .collect();
    with_db(&handles.db, |conn| cache::save_messages(conn, &rows))?;
    // Ghost online: close the online window the send itself opened.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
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
    let converted = tauri::async_runtime::spawn_blocking(move || crate::voice::convert(&recording))
        .await
        .map_err(UiError::internal)??;
    let peer = resolve_peer(&handles, peer_id).await?;
    let uploaded = upload(&handles, "voice.ogg", "voice", &converted.ogg).await?;

    // grammers 0.12's `Attribute::Voice` carries both `duration` and
    // `waveform` (media/attributes.rs), so the plain builder is enough — no
    // raw `messages.sendMedia` needed for the waveform to reach Telegram.
    // `mime_type` must be set before `document`, or the OGG guess from the
    // name would not apply.
    let message = grammers_client::message::InputMessage::new()
        .reply_to(reply_to)
        .mime_type("audio/ogg")
        .document(uploaded)
        .attribute(grammers_client::media::Attribute::Voice {
            duration: std::time::Duration::from_secs(u64::from(converted.duration)),
            waveform: Some(converted.waveform),
        });
    let sent = handles.client.send_message(peer, message).await?;
    let row = chats::message_row(&sent, peer_id);
    with_db(&handles.db, |conn| cache::save_messages(conn, std::slice::from_ref(&row)))?;
    // Ghost online: close the online window the send itself opened.
    if tg.settings.get().ghost_online {
        tg.schedule_offline_packet(handles.client.clone(), &handles.slot);
    }
    Ok(row)
}

/// "seconds,width,height" of a video, as the window measured them.
pub fn parse_video(value: &str) -> Option<(u64, i32, i32)> {
    let mut parts = value.split(',');
    let seconds = parts.next()?.parse().ok()?;
    let width: i32 = parts.next()?.parse().ok()?;
    let height: i32 = parts.next()?.parse().ok()?;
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
pub async fn resolve_username(tg: &Telegram, username: &str) -> Result<FoundChat, UiError> {
    use grammers_session::Session;
    use grammers_session::types::{PeerId, PeerInfo};

    let username = username.trim().trim_start_matches('@');
    if username.is_empty() {
        return Err(UiError::new("USERNAME_INVALID", "empty username"));
    }
    let handles = tg.handles().await?;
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

/// Messages in one chat containing `query`, newest first.
pub async fn search_chat(
    tg: &Telegram,
    peer_id: i64,
    query: &str,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let handles = tg.handles().await?;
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
    query: &str,
    limit: usize,
) -> Result<Vec<FoundMessage>, UiError> {
    let query = query.trim();
    if query.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let handles = tg.handles().await?;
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

#[cfg(test)]
mod tests {
    use super::{clear_history_until_done, edit_message, send_voice};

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
    async fn edit_rejects_markup_whose_plain_text_is_empty() {
        let dir = std::env::temp_dir().join(format!("oxigram-edit-empty-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = edit_message(&tg, 1, 1, "****")
            .await
            .expect_err("markup-only input has no message text");
        assert_eq!(err.code, "MESSAGE_EMPTY");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edit_checks_the_utf16_length_of_plain_text() {
        let dir = std::env::temp_dir().join(format!("oxigram-edit-length-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let too_long = "😀".repeat(2049);
        let err = edit_message(&tg, 1, 1, &too_long)
            .await
            .expect_err("4098 UTF-16 units exceed Telegram's limit");
        assert_eq!(err.code, "MESSAGE_TOO_LONG");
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
        let dir = std::env::temp_dir().join(format!("oxigram-voice-test-{}", std::process::id()));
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
        let dir = std::env::temp_dir().join(format!("oxigram-voice-slot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let err = send_voice(&tg, "missing", 1, None, b"not an opus recording")
            .await
            .expect_err("the unavailable account is rejected");
        assert_eq!(err.code, "NOT_AUTHORIZED");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
