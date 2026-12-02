//! Live, account-addressed ephemeral messages. The templates used to edit a
//! chat's welcome pack never enter this path.

use std::time::{SystemTime, UNIX_EPOCH};

use grammers_client::{peer::Peer, tl};
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use serde::Serialize;
use tauri::State;

use crate::actions::generate_random_ids;
use crate::chats::{dialog_id, resolve_peer};
use crate::commands::ensure_main_window;
use crate::error::UiError;
use crate::tg::{Handles, Telegram};
use crate::updates::UiEvent;

const MAX_AGE_SECONDS: i64 = 5 * 60;
const MAX_TEXT_CHARS: usize = 4096;

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EphemeralChatMessage {
    id: i32,
    peer_id: i64,
    sender_id: i64,
    topic_id: Option<i32>,
    anchor_message_id: Option<i32>,
    sent_at: i32,
    text: String,
    has_media: bool,
    has_rich_content: bool,
}

fn checked_peer(peer: &tl::enums::Peer) -> Option<i64> {
    match peer {
        tl::enums::Peer::User(user) => PeerId::user(user.user_id),
        tl::enums::Peer::Chat(group) => PeerId::chat(group.chat_id),
        tl::enums::Peer::Channel(channel) => PeerId::channel(channel.channel_id),
    }
    .map(dialog_id)
}

fn decode(
    raw: tl::enums::EphemeralMessage,
    self_id: i64,
    now: i64,
) -> Option<EphemeralChatMessage> {
    let tl::enums::EphemeralMessage::Message(raw) = raw;
    let date = i64::from(raw.date);
    if self_id <= 0
        || raw.receiver_id != self_id
        || raw.out
        || raw.welcome_template
        || raw.id == 0
        || date <= 0
        || date > now + 60
        || date < now - MAX_AGE_SECONDS
    {
        return None;
    }
    let sender_id = checked_peer(&raw.from_id)?;
    if sender_id == self_id {
        return None;
    }
    let peer_id = match raw.peer_id.as_ref() {
        Some(peer) => match checked_peer(peer)? {
            id if id < 0 || id == sender_id => id,
            id if id == self_id && sender_id > 0 => sender_id,
            _ => return None,
        },
        None if sender_id > 0 => sender_id,
        None => return None,
    };
    let text: String = raw
        .message
        .chars()
        .filter(|&ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
        .take(MAX_TEXT_CHARS)
        .collect();
    let has_media = raw
        .media
        .is_some_and(|media| !matches!(media, tl::enums::MessageMedia::Empty));
    let has_rich_content = raw.rich_message.is_some();
    if text.trim().is_empty() && !has_media && !has_rich_content {
        return None;
    }
    Some(EphemeralChatMessage {
        id: raw.id,
        peer_id,
        sender_id,
        topic_id: raw.top_msg_id.filter(|id| *id > 0),
        anchor_message_id: raw.anchor_msg_id.filter(|id| *id > 0),
        sent_at: raw.date,
        text,
        has_media,
        has_rich_content,
    })
}

pub(crate) fn received(
    raw: tl::enums::EphemeralMessage,
    self_id: i64,
    edited: bool,
) -> Option<UiEvent> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    decode(raw, self_id, now).map(|message| UiEvent::EphemeralMessage { message, edited })
}

pub(crate) fn removed(update: tl::types::UpdateDeleteEphemeralMessages) -> Option<UiEvent> {
    let peer_id = checked_peer(&update.peer)?;
    let ids: Vec<_> = update.ids.into_iter().filter(|id| *id != 0).collect();
    (!ids.is_empty()).then_some(UiEvent::EphemeralMessagesDeleted { peer_id, ids })
}

pub(crate) fn can_manage_templates(peer: &Peer) -> bool {
    let (creator, rights) = match peer {
        Peer::Group(group) => match &group.raw {
            tl::enums::Chat::Chat(raw) => (raw.creator, raw.admin_rights.as_ref()),
            tl::enums::Chat::Channel(raw) => (raw.creator, raw.admin_rights.as_ref()),
            _ => return false,
        },
        Peer::Channel(channel) => (channel.raw.creator, channel.raw.admin_rights.as_ref()),
        _ => return false,
    };
    creator
        || rights.is_some_and(|tl::enums::ChatAdminRights::Rights(rights)| {
            rights.manage_welcome_messages
        })
}

fn ensure_account(tg: &Telegram, handles: &Handles) -> Result<(), UiError> {
    if tg.slot_is_current(&handles.slot, handles.generation) {
        Ok(())
    } else {
        Err(UiError::new(
            "ACCOUNT_CHANGED",
            "account is no longer available",
        ))
    }
}

async fn admin_peer(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
) -> Result<(Handles, PeerRef), UiError> {
    let handles = tg.handles_for(slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if !matches!(peer.id.kind(), PeerKind::Chat | PeerKind::Channel) {
        return Err(UiError::new(
            "PEER_INVALID",
            "welcome templates require a group or channel",
        ));
    }
    if !can_manage_templates(&handles.client.resolve_peer(peer).await?) {
        return Err(UiError::new(
            "CHAT_ADMIN_REQUIRED",
            "welcome template rights are required",
        ));
    }
    ensure_account(tg, &handles)?;
    Ok((handles, peer))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WelcomeTemplate {
    id: i32,
    text: String,
    editable: bool,
    has_extra_content: bool,
}

fn template_row(raw: tl::enums::EphemeralMessage, peer_id: i64) -> Option<WelcomeTemplate> {
    let tl::enums::EphemeralMessage::Message(raw) = raw;
    if !raw.welcome_template
        || raw.id == 0
        || raw
            .peer_id
            .as_ref()
            .is_some_and(|peer| checked_peer(peer) != Some(peer_id))
    {
        return None;
    }
    let has_extra_content = raw.rich_message.is_some()
        || raw.reply_markup.is_some()
        || raw.entities.is_some_and(|entities| !entities.is_empty())
        || raw
            .media
            .is_some_and(|media| !matches!(media, tl::enums::MessageMedia::Empty));
    Some(WelcomeTemplate {
        id: raw.id,
        editable: !has_extra_content && template_text_valid(&raw.message),
        text: raw.message,
        has_extra_content,
    })
}

async fn templates(handles: &Handles, peer: &PeerRef) -> Result<Vec<WelcomeTemplate>, UiError> {
    let response = handles
        .client
        .invoke(&tl::functions::ephemeral::GetWelcomeMessages {
            peer: peer.into(),
            hash: 0,
        })
        .await?;
    let tl::enums::ephemeral::WelcomeMessages::Messages(response) = response else {
        return Err(UiError::internal(
            "Telegram did not return a welcome template list",
        ));
    };
    let peer_id = dialog_id(peer.id);
    Ok(response
        .messages
        .into_iter()
        .filter_map(|raw| template_row(raw, peer_id))
        .collect())
}

fn template_text_valid(text: &str) -> bool {
    !text.trim().is_empty()
        && text.encode_utf16().take(MAX_TEXT_CHARS + 1).count() <= MAX_TEXT_CHARS
}

fn new_template_request(
    peer: tl::enums::InputPeer,
    text: String,
    random_id: i64,
) -> tl::functions::ephemeral::SendMessage {
    tl::functions::ephemeral::SendMessage {
        invert_media: false,
        welcome: true,
        anchor: false,
        noforwards: false,
        peer: Some(peer),
        // Telegram Desktop uses the empty receiver for group templates.
        receiver_id: tl::enums::InputUser::Empty,
        query_id: None,
        message: text,
        entities: None,
        media: None,
        reply_markup: None,
        rich_message: None,
        random_id,
        reply_to: None,
    }
}

fn edit_template_request(
    peer: tl::enums::InputPeer,
    id: i32,
    text: String,
) -> tl::functions::ephemeral::EditMessage {
    tl::functions::ephemeral::EditMessage {
        invert_media: false,
        welcome: true,
        peer: Some(peer),
        receiver_id: tl::enums::InputUser::Empty,
        id,
        message: Some(text),
        media: None,
        entities: None,
        reply_markup: None,
        rich_message: None,
    }
}

#[tauri::command]
pub async fn welcome_templates(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
) -> Result<Vec<WelcomeTemplate>, UiError> {
    ensure_main_window(&window)?;
    let (handles, peer) = admin_peer(&tg, &slot, peer_id).await?;
    let result = templates(&handles, &peer).await?;
    ensure_account(&tg, &handles)?;
    Ok(result)
}

#[tauri::command]
pub async fn welcome_template_save(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    id: Option<i32>,
    text: String,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    if !template_text_valid(&text) {
        return Err(UiError::new(
            "WELCOME_TEXT_INVALID",
            "expected welcome text from 1 to 4096 UTF-16 units",
        ));
    }
    let (handles, peer) = admin_peer(&tg, &slot, peer_id).await?;
    if let Some(id) = id {
        let current = templates(&handles, &peer).await?;
        if !current.iter().any(|row| row.id == id && row.editable) {
            return Err(UiError::new(
                "WELCOME_EDIT_UNSUPPORTED",
                "the template is unavailable or has formatted content",
            ));
        }
        ensure_account(&tg, &handles)?;
        handles
            .client
            .invoke(&edit_template_request((&peer).into(), id, text))
            .await?;
    } else {
        let random_id = generate_random_ids(1)[0];
        handles
            .client
            .invoke(&new_template_request((&peer).into(), text, random_id))
            .await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn welcome_template_delete(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    id: i32,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    if id == 0 {
        return Err(UiError::new(
            "MESSAGE_ID_INVALID",
            "welcome template ID is required",
        ));
    }
    let (handles, peer) = admin_peer(&tg, &slot, peer_id).await?;
    if !handles
        .client
        .invoke(&tl::functions::ephemeral::DeleteWelcomeMessage {
            peer: (&peer).into(),
            id,
        })
        .await?
    {
        return Err(UiError::new(
            "WELCOME_DELETE_REJECTED",
            "Telegram did not confirm template removal",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn incoming() -> tl::types::EphemeralMessage {
        tl::types::EphemeralMessage {
            id: 8,
            from_id: tl::types::PeerUser { user_id: 7 }.into(),
            peer_id: Some(tl::types::PeerChannel { channel_id: 99 }.into()),
            receiver_id: 20,
            out: false,
            welcome_template: false,
            invert_media: false,
            noforwards: false,
            top_msg_id: Some(12),
            date: 1_700_000_000,
            message: "Только для вас".into(),
            entities: None,
            media: None,
            reply_markup: None,
            reply_to: None,
            rich_message: None,
            chat_instance: None,
            anchor_msg_id: Some(13),
        }
    }

    #[test]
    fn private_delivery_is_for_the_matching_account_and_group_topic() {
        let message = incoming();
        let parsed = decode(message.clone().into(), 20, i64::from(message.date)).unwrap();
        assert_eq!(parsed.peer_id, -1_000_000_000_099);
        assert_eq!(
            (parsed.topic_id, parsed.anchor_message_id),
            (Some(12), Some(13))
        );
        assert!(decode(message.clone().into(), 21, i64::from(message.date)).is_none());
        assert!(decode(message.clone().into(), 20, i64::from(message.date) + 360).is_none());
    }

    #[test]
    fn excludes_authoring_templates_outgoing_items_and_mismatched_private_peers() {
        let message = incoming();
        let now = i64::from(message.date);
        assert!(
            decode(
                tl::types::EphemeralMessage {
                    welcome_template: true,
                    ..message.clone()
                }
                .into(),
                20,
                now
            )
            .is_none()
        );
        assert!(
            decode(
                tl::types::EphemeralMessage {
                    out: true,
                    ..message.clone()
                }
                .into(),
                20,
                now
            )
            .is_none()
        );
        assert!(
            decode(
                tl::types::EphemeralMessage {
                    peer_id: Some(tl::types::PeerUser { user_id: 23 }.into()),
                    ..message.clone()
                }
                .into(),
                20,
                now
            )
            .is_none()
        );
        let dm = decode(
            tl::types::EphemeralMessage {
                peer_id: None,
                top_msg_id: None,
                ..message
            }
            .into(),
            20,
            now,
        )
        .unwrap();
        assert_eq!(dm.peer_id, 7);
    }

    #[test]
    fn template_writes_set_an_empty_receiver_and_the_explicit_welcome_flag() {
        let target = tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: 99 });
        let create = new_template_request(target.clone(), "Привет".into(), 17);
        assert!(create.welcome && !create.anchor && create.query_id.is_none());
        assert!(matches!(create.receiver_id, tl::enums::InputUser::Empty));
        assert!(create.peer == Some(target.clone()));
        let edit = edit_template_request(target.clone(), 42, "Снова привет".into());
        assert!(edit.welcome && edit.rich_message.is_none() && edit.reply_markup.is_none());
        assert!(matches!(edit.receiver_id, tl::enums::InputUser::Empty));
        assert!((edit.peer, edit.id) == (Some(target), 42));
        assert!(!template_text_valid("  "));
        assert!(!template_text_valid(&"🚲".repeat(2049)));
    }
}
