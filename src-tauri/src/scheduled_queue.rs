//! E6: Full scheduled messages queue (no 6-item cap).

use grammers_client::tl;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::chats::resolve_peer;
use crate::error::UiError;
use crate::tg::Telegram;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScheduledMessageItem {
    pub id: i32,
    pub peer_id: i64,
    pub date: i32,
    pub text: String,
    pub kind: String,
    pub file_name: Option<String>,
}

pub(crate) fn validate_slot_arg(slot: Option<&str>) -> Result<String, UiError> {
    let raw = slot.unwrap_or("").trim();
    crate::tg::validate_slot(raw)
        .map_err(|_| UiError::new("INVALID_SLOT", "Некорректный идентификатор аккаунта"))?;
    Ok(raw.to_owned())
}

pub(crate) fn validate_scheduled_ids(ids: &[i32]) -> Result<(), UiError> {
    if ids.is_empty() || ids.iter().any(|&id| id <= 0) {
        return Err(UiError::new(
            "INVALID_IDS",
            "Укажите хотя бы одно корректное отложенное сообщение",
        ));
    }
    Ok(())
}

pub(crate) fn validate_schedule_date(schedule_date: i32, now_unix: i32) -> Result<(), UiError> {
    if schedule_date <= now_unix {
        return Err(UiError::new(
            "SCHEDULE_IN_PAST",
            "Время отправки должно быть в будущем",
        ));
    }
    Ok(())
}

pub(crate) fn sort_scheduled_items_chronological(items: &mut [ScheduledMessageItem]) {
    items.sort_by_key(|item| (item.date, item.id));
}

fn current_unix_secs() -> i32 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().min(i32::MAX as u64) as i32)
        .unwrap_or(0)
}

fn tl_message_to_scheduled(peer_id: i64, msg: &tl::types::Message) -> ScheduledMessageItem {
    let media_info = msg.media.as_ref().map(crate::media::describe_raw_media);
    let (kind, file_name) = match media_info {
        Some(info) => (
            info.kind.to_owned(),
            (!info.file_name.is_empty()).then_some(info.file_name),
        ),
        None => ("text".to_owned(), None),
    };
    ScheduledMessageItem {
        id: msg.id,
        peer_id,
        date: msg.date,
        text: msg.message.clone(),
        kind,
        file_name,
    }
}

pub async fn list_scheduled_messages(
    tg: &Telegram,
    peer_id: i64,
    slot: Option<&str>,
) -> Result<Vec<ScheduledMessageItem>, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;

    let resp = handles
        .client
        .invoke(&tl::functions::messages::GetScheduledHistory {
            peer: (&peer).into(),
            hash: 0,
        })
        .await
        .map_err(UiError::from)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading scheduled messages"));
    }

    let messages = match resp {
        tl::enums::messages::Messages::Messages(m) => m.messages,
        tl::enums::messages::Messages::Slice(m) => m.messages,
        tl::enums::messages::Messages::ChannelMessages(m) => m.messages,
        tl::enums::messages::Messages::NotModified(_) => Vec::new(),
    };

    let mut items: Vec<ScheduledMessageItem> = messages
        .into_iter()
        .filter_map(|m| match m {
            tl::enums::Message::Message(msg) => Some(tl_message_to_scheduled(peer_id, &msg)),
            _ => None,
        })
        .collect();
    sort_scheduled_items_chronological(&mut items);
    Ok(items)
}

pub async fn send_scheduled_now(
    tg: &Telegram,
    peer_id: i64,
    ids: Vec<i32>,
    slot: Option<&str>,
) -> Result<Vec<i32>, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    validate_scheduled_ids(&ids)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;

    let _ = handles
        .client
        .invoke(&tl::functions::messages::SendScheduledMessages {
            peer: (&peer).into(),
            id: ids.clone(),
        })
        .await
        .map_err(UiError::from)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while sending scheduled messages"));
    }
    Ok(ids)
}

pub async fn delete_scheduled_messages(
    tg: &Telegram,
    peer_id: i64,
    ids: Vec<i32>,
    slot: Option<&str>,
) -> Result<Vec<i32>, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    validate_scheduled_ids(&ids)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;

    let _ = handles
        .client
        .invoke(&tl::functions::messages::DeleteScheduledMessages {
            peer: (&peer).into(),
            id: ids.clone(),
        })
        .await
        .map_err(UiError::from)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while deleting scheduled messages"));
    }
    Ok(ids)
}

pub async fn reschedule_message(
    tg: &Telegram,
    peer_id: i64,
    id: i32,
    schedule_date: i32,
    slot: Option<&str>,
) -> Result<ScheduledMessageItem, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    validate_scheduled_ids(&[id])?;
    validate_schedule_date(schedule_date, current_unix_secs())?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;

    let _ = handles
        .client
        .invoke(&tl::functions::messages::EditMessage {
            no_webpage: false,
            invert_media: false,
            peer: (&peer).into(),
            id,
            message: None,
            media: None,
            reply_markup: None,
            entities: None,
            schedule_date: Some(schedule_date),
            schedule_repeat_period: None,
            quick_reply_shortcut_id: None,
            rich_message: None,
        })
        .await
        .map_err(UiError::from)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while rescheduling message"));
    }

    let updated = list_scheduled_messages(tg, peer_id, Some(&validated_slot))
        .await?
        .into_iter()
        .find(|item| item.id == id)
        .unwrap_or(ScheduledMessageItem {
            id,
            peer_id,
            date: schedule_date,
            text: String::new(),
            kind: "text".to_owned(),
            file_name: None,
        });
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheduled_queue_keeps_fifteen_items_sorted_chronologically() {
        let mut items: Vec<ScheduledMessageItem> = (1..=15)
            .rev()
            .map(|i| ScheduledMessageItem {
                id: i,
                peer_id: 42,
                date: 2_000_000_000 + i * 60,
                text: format!("Scheduled {i}"),
                kind: "text".into(),
                file_name: None,
            })
            .collect();
        sort_scheduled_items_chronological(&mut items);
        assert_eq!(items.len(), 15, "no 6-item cap allowed");
        assert_eq!(items[0].id, 1);
        assert_eq!(items[14].id, 15);
    }

    #[test]
    fn scheduled_validation_rejects_past_dates_empty_ids_and_invalid_slot() {
        assert_eq!(validate_schedule_date(100, 100).unwrap_err().code, "SCHEDULE_IN_PAST");
        assert_eq!(validate_schedule_date(99, 100).unwrap_err().code, "SCHEDULE_IN_PAST");
        assert!(validate_schedule_date(101, 100).is_ok());
        assert_eq!(validate_scheduled_ids(&[]).unwrap_err().code, "INVALID_IDS");
        assert_eq!(validate_scheduled_ids(&[0]).unwrap_err().code, "INVALID_IDS");
        assert!(validate_scheduled_ids(&[1, 2]).is_ok());
        assert_eq!(validate_slot_arg(Some("../x")).unwrap_err().code, "INVALID_SLOT");
    }
}
