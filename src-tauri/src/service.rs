//! Text for service messages ("X joined the group", calls, pins…), which
//! Telegram sends as structured actions rather than as text.

use std::borrow::Cow;
use std::fmt::Write as _;

use grammers_client::message::Message;
use grammers_client::peer::Peer;
use grammers_client::tl::enums::MessageAction as Action;
use serde::{Deserialize, Serialize};

/// Presentation data derived from the Telegram action, never from localized text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum ServiceAction {
    Call { video: bool },
    PhotoChanged,
    PhotoRemoved,
    Gift { title: String, days: Option<i32>, stars: Option<i64> },
    Pin,
    Boost { boosts: i32 },
    TopicCreated { title: String },
    Join,
    Leave,
}

fn gift_details(gift: &grammers_client::tl::enums::StarGift) -> ServiceAction {
    use grammers_client::tl::enums::StarGift;
    let (title, stars) = match gift {
        StarGift::Gift(gift) => (gift.title.clone().unwrap_or_else(|| "Подарок".into()), Some(gift.stars)),
        StarGift::Unique(gift) => (gift.title.clone(), None),
    };
    ServiceAction::Gift { title, days: None, stars }
}

pub fn action_data(action: &Action) -> Option<ServiceAction> {
    Some(match action {
        Action::PhoneCall(call) => ServiceAction::Call { video: call.video },
        Action::GroupCall(_) | Action::GroupCallScheduled(_) | Action::InviteToGroupCall(_) => ServiceAction::Call { video: true },
        Action::ChatEditPhoto(_) => ServiceAction::PhotoChanged,
        Action::ChatDeletePhoto => ServiceAction::PhotoRemoved,
        Action::GiftPremium(gift) => ServiceAction::Gift { title: "Telegram Premium".into(), days: Some(gift.days), stars: None },
        Action::GiftCode(gift) => ServiceAction::Gift { title: "Telegram Premium".into(), days: Some(gift.days), stars: None },
        Action::GiftStars(gift) => ServiceAction::Gift { title: "Telegram Stars".into(), days: None, stars: Some(gift.stars) },
        Action::PrizeStars(gift) => ServiceAction::Gift { title: "Telegram Stars".into(), days: None, stars: Some(gift.stars) },
        Action::StarGift(gift) => gift_details(&gift.gift),
        Action::StarGiftUnique(gift) => gift_details(&gift.gift),
        Action::PinMessage => ServiceAction::Pin,
        Action::BoostApply(boost) => ServiceAction::Boost { boosts: boost.boosts },
        Action::TopicCreate(topic) => ServiceAction::TopicCreated { title: topic.title.clone() },
        Action::ChatAddUser(_) | Action::ChatJoinedByLink(_) | Action::ChatJoinedByRequest => ServiceAction::Join,
        Action::ChatDeleteUser(_) => ServiceAction::Leave,
        _ => return None,
    })
}

/// The line shown in the chat for a service message, or `None` for an
/// ordinary message.
pub fn text(message: &Message) -> Option<String> {
    let action = message.action()?;
    Some(text_from_action(
        action,
        message.outgoing(),
        message.sender_id().and_then(|id| id.bare_id()),
        message.sender().and_then(Peer::name).unwrap_or_default(),
    ))
}

/// Formats a raw TL `MessageAction` into the same localized service line used by live updates (#059).
pub fn text_from_action(
    action: &Action,
    you: bool,
    sender_id: Option<i64>,
    name: &str,
) -> String {
    text_from_action_cow(action, you, sender_id, name).into_owned()
}

fn push_who(out: &mut String, you: bool, name: &str, you_form: &str, other_form: &str) {
    if you {
        out.push_str("Вы ");
        out.push_str(you_form);
    } else if name.is_empty() {
        let mut chars = other_form.chars();
        if let Some(first) = chars.next() {
            for ch in first.to_uppercase() {
                out.push(ch);
            }
            out.push_str(chars.as_str());
        }
    } else {
        out.push_str(name);
        out.push(' ');
        out.push_str(other_form);
    }
}

fn text_from_action_cow(
    action: &Action,
    you: bool,
    sender_id: Option<i64>,
    name: &str,
) -> Cow<'static, str> {
    // "Вы создали" vs "Анна создал(а)": Russian verbs agree with the subject.
    let who = |you_form: &str, other_form: &str| -> String {
        let extra = if you { 4 } else if name.is_empty() { 2 } else { name.len() + 1 };
        let mut out = String::with_capacity(extra + you_form.len().max(other_form.len()));
        push_who(&mut out, you, name, you_form, other_form);
        out
    };

    match action {
        Action::ChatCreate(a) => {
            let mut out = String::with_capacity(name.len() + a.title.len() + 32);
            push_who(&mut out, you, name, "создали", "создал(а)");
            out.push_str(" группу «");
            out.push_str(&a.title);
            out.push('»');
            Cow::Owned(out)
        }
        Action::ChannelCreate(a) => Cow::Owned(format!("Создан канал «{}»", a.title)),
        Action::ChatEditTitle(a) => {
            let mut out = String::with_capacity(name.len() + a.title.len() + 36);
            push_who(&mut out, you, name, "изменили", "изменил(а)");
            out.push_str(" название на «");
            out.push_str(&a.title);
            out.push('»');
            Cow::Owned(out)
        }
        Action::ChatEditPhoto(_) => Cow::Owned(who("обновили фото", "обновил(а) фото")),
        Action::ChatDeletePhoto => Cow::Owned(who("удалили фото", "удалил(а) фото")),
        Action::ChatAddUser(a) => {
            if a.users.len() == 1 && Some(a.users[0]) == sender_id {
                Cow::Owned(who("вступили в группу", "вступил(а) в группу"))
            } else {
                Cow::Owned(who("добавили участников", "добавил(а) участников"))
            }
        }
        Action::ChatDeleteUser(a) => {
            if Some(a.user_id) == sender_id {
                Cow::Owned(who("покинули группу", "покинул(а) группу"))
            } else {
                Cow::Owned(who("исключили участника", "исключил(а) участника"))
            }
        }
        Action::ChatJoinedByLink(_) => Cow::Owned(who(
            "вступили по ссылке-приглашению",
            "вступил(а) по ссылке-приглашению",
        )),
        Action::ChatJoinedByRequest => Cow::Owned(who("приняты в группу", "принят(а) в группу")),
        Action::ChatMigrateTo(_) | Action::ChannelMigrateFrom(_) => {
            Cow::Borrowed("Группа преобразована в супергруппу")
        }
        Action::PinMessage => Cow::Owned(who("закрепили сообщение", "закрепил(а) сообщение")),
        Action::HistoryClear => Cow::Borrowed("История очищена"),
        Action::PhoneCall(a) => {
            let kind = match (a.video, you) {
                (true, true) => "Исходящий видеозвонок",
                (true, false) => "Входящий видеозвонок",
                (false, true) => "Исходящий звонок",
                (false, false) => "Входящий звонок",
            };
            use grammers_client::tl::enums::PhoneCallDiscardReason as Reason;
            let outcome = match a.reason.as_ref() {
                Some(Reason::Missed) if you => Some("нет ответа"),
                Some(Reason::Missed) => Some("пропущен"),
                Some(Reason::Busy) => Some("занято"),
                Some(Reason::Disconnect) => Some("соединение прервано"),
                Some(Reason::Hangup) if a.duration.unwrap_or(0) == 0 => Some("завершён"),
                _ => None,
            };
            let duration = a.duration.filter(|&seconds| seconds > 0);
            if outcome.is_none() && duration.is_none() {
                return Cow::Borrowed(kind);
            }
            let mut out = String::with_capacity(kind.len() + 32);
            out.push_str(kind);
            if let Some(s) = outcome {
                out.push_str(" · ");
                out.push_str(s);
            }
            if let Some(seconds) = duration {
                let _ = write!(out, " · {}:{:02}", seconds / 60, seconds % 60);
            }
            Cow::Owned(out)
        }
        Action::ContactSignUp => Cow::Owned(who("теперь в Telegram", "теперь в Telegram")),
        Action::ScreenshotTaken => {
            Cow::Owned(who("сделали снимок экрана", "сделал(а) снимок экрана"))
        }
        Action::GroupCall(_) | Action::GroupCallScheduled(_) | Action::InviteToGroupCall(_) => {
            Cow::Borrowed("Видеочат")
        }
        Action::TopicCreate(a) => Cow::Owned(format!("Создана тема «{}»", a.title)),
        Action::BoostApply(a) => Cow::Owned(format!("{} · {}", who("добавили бусты", "добавил(а) бусты"), a.boosts)),
        Action::GiftPremium(a) => Cow::Owned(format!("{} · Telegram Premium · {} дн.", who("отправили подарок", "отправил(а) подарок"), a.days)),
        Action::GiftCode(a) => Cow::Owned(format!("{} · Telegram Premium · {} дн.", who("отправили подарок", "отправил(а) подарок"), a.days)),
        Action::GiftStars(a) => Cow::Owned(format!("{} · {} Stars", who("отправили подарок", "отправил(а) подарок"), a.stars)),
        Action::PrizeStars(a) => Cow::Owned(format!("Приз · {} Stars", a.stars)),
        Action::StarGift(_) | Action::StarGiftUnique(_) => Cow::Owned(who("отправили подарок", "отправил(а) подарок")),
        Action::CustomAction(a) => Cow::Owned(a.message.clone()),
        _ => Cow::Borrowed("Служебное сообщение"),
    }
}

#[cfg(test)]
fn capitalize(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_action_data_uses_tl_tags_and_preserves_real_details() {
        assert_eq!(action_data(&Action::PinMessage), Some(ServiceAction::Pin));
        assert_eq!(action_data(&Action::ChatDeletePhoto), Some(ServiceAction::PhotoRemoved));
        let boost = Action::BoostApply(grammers_client::tl::types::MessageActionBoostApply { boosts: 3 });
        assert_eq!(action_data(&boost), Some(ServiceAction::Boost { boosts: 3 }));
        let call = Action::PhoneCall(grammers_client::tl::types::MessageActionPhoneCall {
            video: true, call_id: 1, reason: None, duration: Some(63),
        });
        assert_eq!(action_data(&call), Some(ServiceAction::Call { video: true }));
        assert!(text_from_action(&call, false, None, "Ann").contains("1:03"));
        let custom = Action::CustomAction(grammers_client::tl::types::MessageActionCustomAction {
            message: "подарок буст звонок".into(),
        });
        assert_eq!(action_data(&custom), None);
        assert_eq!(text_from_action(&custom, false, None, ""), "подарок буст звонок");
    }

    #[test]
    fn service_action_serializes_as_the_ipc_discriminated_union() {
        let value = ServiceAction::Gift { title: "Premium".into(), days: Some(90), stars: None };
        let json = serde_json::to_value(&value).unwrap();
        assert_eq!(json["kind"], "gift");
        assert_eq!(json["days"], 90);
        assert_eq!(serde_json::from_value::<ServiceAction>(json).unwrap(), value);
    }

    #[test]
    fn capitalizes_cyrillic() {
        assert_eq!(capitalize("создал(а) группу"), "Создал(а) группу");
        assert_eq!(capitalize(""), "");
    }
}
