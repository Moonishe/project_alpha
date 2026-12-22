//! E5: Chat permissions, administrators list, and admin log with Rust-enforced checks.

use std::collections::{HashMap, HashSet};

use grammers_client::tl;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::chats::{self, resolve_peer};
use crate::error::UiError;
use crate::tg::Telegram;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatPermissionsSnapshot {
    pub can_view_admins: bool,
    pub can_view_admin_log: bool,
    pub can_send_polls: bool,
    pub can_pin_messages: bool,
    pub can_delete_messages: bool,
    pub can_ban_users: bool,
    pub is_creator: bool,
    pub is_admin: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AdminMember {
    pub user_id: i64,
    pub name: String,
    pub username: Option<String>,
    pub rank: Option<String>,
    pub is_creator: bool,
    pub can_edit: bool,
    pub rights: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AdminMembersPage {
    pub items: Vec<AdminMember>,
    pub next_offset: Option<i32>,
    pub has_more: bool,
    pub total_count: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AdminLogEntry {
    pub id: i64,
    pub date: i32,
    pub actor_id: i64,
    pub actor_name: String,
    pub action_kind: String,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AdminLogPage {
    pub entries: Vec<AdminLogEntry>,
    pub next_max_id: Option<i64>,
    pub has_more: bool,
}

pub(crate) fn validate_slot_arg(slot: Option<&str>) -> Result<String, UiError> {
    let raw = slot.unwrap_or("").trim();
    crate::tg::validate_slot(raw)
        .map_err(|_| UiError::new("INVALID_SLOT", "Некорректный идентификатор аккаунта"))?;
    Ok(raw.to_owned())
}

pub(crate) fn map_admin_rpc_error(err: UiError) -> UiError {
    let msg = err.message.to_ascii_uppercase();
    if msg.contains("CHAT_ADMIN_REQUIRED")
        || msg.contains("RIGHT_FORBIDDEN")
        || msg.contains("CHANNEL_PRIVATE")
        || msg.contains("USER_BANNED_IN_CHANNEL")
    {
        return UiError::new("FORBIDDEN", "Недостаточно прав администратора");
    }
    err
}

pub(crate) fn extract_admin_rights(rights: &tl::types::ChatAdminRights) -> Vec<String> {
    let mut out = Vec::new();
    if rights.change_info { out.push("change_info".into()); }
    if rights.post_messages { out.push("post_messages".into()); }
    if rights.edit_messages { out.push("edit_messages".into()); }
    if rights.delete_messages { out.push("delete_messages".into()); }
    if rights.ban_users { out.push("ban_users".into()); }
    if rights.invite_users { out.push("invite_users".into()); }
    if rights.pin_messages { out.push("pin_messages".into()); }
    if rights.add_admins { out.push("add_admins".into()); }
    if rights.anonymous { out.push("anonymous".into()); }
    if rights.manage_call { out.push("manage_call".into()); }
    if rights.manage_topics { out.push("manage_topics".into()); }
    out
}

pub(crate) fn permissions_from_channel_flags(
    is_creator: bool,
    admin_rights: Option<&tl::types::ChatAdminRights>,
    personal_banned: Option<&tl::types::ChatBannedRights>,
    default_banned: Option<&tl::types::ChatBannedRights>,
    is_channel: bool,
    is_broadcast: bool,
) -> ChatPermissionsSnapshot {
    let is_admin = is_creator || admin_rights.is_some();
    let is_restricted = |banned: Option<&tl::types::ChatBannedRights>, field: fn(&tl::types::ChatBannedRights) -> bool| {
        banned.is_some_and(|rights| field(rights))
    };
    let can_send_polls = if is_creator {
        true
    } else if is_admin {
        !is_broadcast || admin_rights.is_some_and(|rights| rights.post_messages)
    } else if is_broadcast {
        false
    } else {
        !is_restricted(personal_banned, |rights| rights.send_polls || rights.send_messages)
            && !is_restricted(default_banned, |rights| rights.send_polls || rights.send_messages)
    };
    ChatPermissionsSnapshot {
        // Telegram exposes the administrators list to chat members; the event log
        // remains restricted to administrators. Both endpoints require a channel peer.
        can_view_admins: is_channel,
        can_view_admin_log: is_channel && is_admin,
        can_send_polls,
        can_pin_messages: is_creator
            || admin_rights.is_some_and(|r| r.pin_messages)
            || (!is_admin
                && !is_restricted(personal_banned, |rights| rights.pin_messages)
                && !is_restricted(default_banned, |rights| rights.pin_messages)),
        can_delete_messages: is_creator || admin_rights.is_some_and(|r| r.delete_messages),
        can_ban_users: is_creator || admin_rights.is_some_and(|r| r.ban_users),
        is_creator,
        is_admin,
    }
}

pub(crate) fn summarize_admin_log_action(action: &tl::enums::ChannelAdminLogEventAction) -> (&'static str, String) {
    match action {
        tl::enums::ChannelAdminLogEventAction::ChangeTitle(a) => ("change_title", format!("Название: {}", a.new_value)),
        tl::enums::ChannelAdminLogEventAction::ChangeAbout(a) => ("change_about", format!("Описание: {}", a.new_value)),
        tl::enums::ChannelAdminLogEventAction::DeleteMessage(_) => ("delete_message", "Удалено сообщение".into()),
        tl::enums::ChannelAdminLogEventAction::EditMessage(_) => ("edit_message", "Изменено сообщение".into()),
        tl::enums::ChannelAdminLogEventAction::UpdatePinned(_) => ("update_pinned", "Изменено закрепление".into()),
        tl::enums::ChannelAdminLogEventAction::ParticipantJoin => ("join", "Участник присоединился".into()),
        tl::enums::ChannelAdminLogEventAction::ParticipantLeave => ("leave", "Участник вышел".into()),
        tl::enums::ChannelAdminLogEventAction::ParticipantToggleAdmin(_) => ("toggle_admin", "Изменены права администратора".into()),
        tl::enums::ChannelAdminLogEventAction::ParticipantToggleBan(_) => ("toggle_ban", "Изменены ограничения участника".into()),
        _ => ("other", "Событие администратора".into()),
    }
}

fn user_display(u: &tl::types::User) -> String {
    let joined = [u.first_name.as_deref().unwrap_or(""), u.last_name.as_deref().unwrap_or("")]
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if !joined.is_empty() {
        joined
    } else if let Some(un) = u.username.as_deref().filter(|s| !s.is_empty()) {
        format!("@{un}")
    } else {
        format!("User {}", u.id)
    }
}

pub async fn chat_permissions(
    tg: &Telegram,
    peer_id: i64,
    slot: Option<&str>,
) -> Result<ChatPermissionsSnapshot, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;
    let input_peer: tl::enums::InputPeer = (&peer).into();

    let snapshot = match input_peer {
        tl::enums::InputPeer::Channel(ch) => {
            let input_channel = tl::enums::InputChannel::Channel(tl::types::InputChannel {
                channel_id: ch.channel_id,
                access_hash: ch.access_hash,
            });
            let full = handles
                .client
                .invoke(&tl::functions::channels::GetFullChannel { channel: input_channel })
                .await
                .map_err(UiError::from)
                .map_err(map_admin_rpc_error)?;
            let tl::enums::messages::ChatFull::Full(f) = full;
            let channel = f.chats.into_iter().find_map(|c| match c {
                tl::enums::Chat::Channel(c) if c.id == ch.channel_id => Some(c),
                _ => None,
            });
            match channel {
                Some(c) => {
                    let admin_rights = match c.admin_rights {
                        Some(tl::enums::ChatAdminRights::Rights(r)) => Some(r),
                        None => None,
                    };
                    let default_banned = match c.default_banned_rights {
                        Some(tl::enums::ChatBannedRights::Rights(r)) => Some(r),
                        None => None,
                    };
                    let personal_banned = match c.banned_rights {
                        Some(tl::enums::ChatBannedRights::Rights(r)) => Some(r),
                        None => None,
                    };
                    permissions_from_channel_flags(c.creator, admin_rights.as_ref(), personal_banned.as_ref(), default_banned.as_ref(), true, c.broadcast)
                }
                None => permissions_from_channel_flags(false, None, None, None, true, false),
            }
        }
        tl::enums::InputPeer::Chat(ch) => {
            let full = handles
                .client
                .invoke(&tl::functions::messages::GetFullChat { chat_id: ch.chat_id })
                .await
                .map_err(UiError::from)
                .map_err(map_admin_rpc_error)?;
            let tl::enums::messages::ChatFull::Full(f) = full;
            let basic = f.chats.into_iter().find_map(|c| match c {
                tl::enums::Chat::Chat(c) if c.id == ch.chat_id => Some(c),
                _ => None,
            });
            match basic {
                Some(c) => {
                    let admin_rights = match c.admin_rights {
                        Some(tl::enums::ChatAdminRights::Rights(r)) => Some(r),
                        None => None,
                    };
                    let default_banned = match c.default_banned_rights {
                        Some(tl::enums::ChatBannedRights::Rights(r)) => Some(r),
                        None => None,
                    };
                    permissions_from_channel_flags(c.creator, admin_rights.as_ref(), None, default_banned.as_ref(), false, false)
                }
                None => permissions_from_channel_flags(false, None, None, None, false, false),
            }
        }
        _ => ChatPermissionsSnapshot {
            can_view_admins: false,
            can_view_admin_log: false,
            can_send_polls: false,
            can_pin_messages: true,
            can_delete_messages: true,
            can_ban_users: false,
            is_creator: false,
            is_admin: false,
        },
    };

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading permissions"));
    }
    Ok(snapshot)
}

pub(crate) fn build_admin_members_page(
    members: Vec<AdminMember>,
    offset: i32,
    fetched: i32,
    total_count: i32,
) -> AdminMembersPage {
    let mut seen = HashSet::with_capacity(members.len());
    let mut items = Vec::with_capacity(members.len());
    for member in members {
        if seen.insert(member.user_id) {
            items.push(member);
        }
    }
    let has_more = fetched > 0 && offset.saturating_add(fetched) < total_count;
    let next_offset = has_more.then_some(offset.saturating_add(fetched));
    AdminMembersPage {
        items,
        next_offset,
        has_more,
        total_count,
    }
}

pub async fn chat_admins(
    tg: &Telegram,
    peer_id: i64,
    offset: Option<i32>,
    limit: Option<i32>,
    slot: Option<&str>,
) -> Result<AdminMembersPage, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;
    let input_peer: tl::enums::InputPeer = (&peer).into();

    let tl::enums::InputPeer::Channel(ch) = input_peer else {
        return Err(UiError::new("FORBIDDEN", "Список администраторов доступен только для каналов и супергрупп"));
    };

    let page_offset = offset.unwrap_or(0).max(0);
    let page_limit = limit.unwrap_or(50).clamp(1, 100);
    let resp = handles
        .client
        .invoke(&tl::functions::channels::GetParticipants {
            channel: tl::types::InputChannel {
                channel_id: ch.channel_id,
                access_hash: ch.access_hash,
            }
            .into(),
            filter: tl::enums::ChannelParticipantsFilter::ChannelParticipantsAdmins,
            offset: page_offset,
            limit: page_limit,
            hash: 0,
        })
        .await
        .map_err(UiError::from)
        .map_err(map_admin_rpc_error)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading admins"));
    }

    let (participants, users, total_count) = match resp {
        tl::enums::channels::ChannelParticipants::Participants(p) => (p.participants, p.users, p.count),
        tl::enums::channels::ChannelParticipants::NotModified => {
            return Ok(AdminMembersPage {
                items: Vec::new(),
                next_offset: None,
                has_more: false,
                total_count: 0,
            });
        }
    };
    let fetched = participants.len() as i32;
    let user_map: HashMap<i64, tl::types::User> = users
        .into_iter()
        .filter_map(|u| match u {
            tl::enums::User::User(user) => Some((user.id, user)),
            _ => None,
        })
        .collect();

    let mut out = Vec::with_capacity(participants.len());
    for part in participants {
        match part {
            tl::enums::ChannelParticipant::Creator(c) => {
                let (name, username) = user_map
                    .get(&c.user_id)
                    .map(|u| (user_display(u), u.username.clone()))
                    .unwrap_or_else(|| (format!("User {}", c.user_id), None));
                let tl::enums::ChatAdminRights::Rights(r) = &c.admin_rights;
                out.push(AdminMember {
                    user_id: c.user_id,
                    name,
                    username,
                    rank: c.rank,
                    is_creator: true,
                    can_edit: false,
                    rights: extract_admin_rights(r),
                });
            }
            tl::enums::ChannelParticipant::Admin(a) => {
                let (name, username) = user_map
                    .get(&a.user_id)
                    .map(|u| (user_display(u), u.username.clone()))
                    .unwrap_or_else(|| (format!("User {}", a.user_id), None));
                let tl::enums::ChatAdminRights::Rights(r) = &a.admin_rights;
                out.push(AdminMember {
                    user_id: a.user_id,
                    name,
                    username,
                    rank: a.rank,
                    is_creator: false,
                    can_edit: a.can_edit,
                    rights: extract_admin_rights(r),
                });
            }
            _ => {}
        }
    }
    let _ = chats::dialog_id;
    Ok(build_admin_members_page(out, page_offset, fetched, total_count))
}

pub async fn chat_admin_log(
    tg: &Telegram,
    peer_id: i64,
    query: Option<&str>,
    max_id: Option<i64>,
    limit: Option<u32>,
    slot: Option<&str>,
) -> Result<AdminLogPage, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;
    let peer = resolve_peer(&handles, peer_id).await?;
    let input_peer: tl::enums::InputPeer = (&peer).into();

    let tl::enums::InputPeer::Channel(ch) = input_peer else {
        return Err(UiError::new("FORBIDDEN", "Журнал действий доступен только для каналов и супергрупп"));
    };

    let page_limit = limit.unwrap_or(50).clamp(1, 100) as i32;
    let resp = handles
        .client
        .invoke(&tl::functions::channels::GetAdminLog {
            channel: tl::types::InputChannel {
                channel_id: ch.channel_id,
                access_hash: ch.access_hash,
            }
            .into(),
            q: query.unwrap_or("").trim().to_owned(),
            events_filter: None,
            admins: None,
            max_id: max_id.unwrap_or(0),
            min_id: 0,
            limit: page_limit,
        })
        .await
        .map_err(UiError::from)
        .map_err(map_admin_rpc_error)?;

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading admin log"));
    }

    let tl::enums::channels::AdminLogResults::Results(res) = resp;
    let user_map: HashMap<i64, String> = res
        .users
        .into_iter()
        .filter_map(|u| match u {
            tl::enums::User::User(user) => Some((user.id, user_display(&user))),
            _ => None,
        })
        .collect();

    let mut entries = Vec::with_capacity(res.events.len());
    let mut oldest_id: Option<i64> = None;
    for event in res.events {
        let tl::enums::ChannelAdminLogEvent::Event(ev) = event;
        oldest_id = Some(oldest_id.map_or(ev.id, |min| min.min(ev.id)));
        let (action_kind, summary) = summarize_admin_log_action(&ev.action);
        let actor_name = user_map
            .get(&ev.user_id)
            .cloned()
            .unwrap_or_else(|| format!("User {}", ev.user_id));
        entries.push(AdminLogEntry {
            id: ev.id,
            date: ev.date,
            actor_id: ev.user_id,
            actor_name,
            action_kind: action_kind.to_owned(),
            summary,
        });
    }

    let has_more = entries.len() as i32 >= page_limit && oldest_id.is_some();
    Ok(AdminLogPage {
        entries,
        next_max_id: has_more.then_some(oldest_id).flatten(),
        has_more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_admin_rights() -> tl::types::ChatAdminRights {
        tl::types::ChatAdminRights {
            change_info: false,
            post_messages: false,
            edit_messages: false,
            delete_messages: false,
            ban_users: false,
            invite_users: false,
            pin_messages: false,
            add_admins: false,
            anonymous: false,
            manage_call: false,
            other: false,
            manage_topics: false,
            post_stories: false,
            edit_stories: false,
            delete_stories: false,
            manage_direct_messages: false,
            manage_ranks: false,
            manage_linked_peers: false,
            manage_welcome_messages: false,
        }
    }

    fn empty_banned_rights() -> tl::types::ChatBannedRights {
        tl::types::ChatBannedRights {
            view_messages: false,
            send_messages: false,
            send_media: false,
            send_stickers: false,
            send_gifs: false,
            send_games: false,
            send_inline: false,
            embed_links: false,
            send_polls: false,
            change_info: false,
            invite_users: false,
            pin_messages: false,
            manage_topics: false,
            send_photos: false,
            send_videos: false,
            send_roundvideos: false,
            send_audios: false,
            send_voices: false,
            send_docs: false,
            send_plain: false,
            edit_rank: false,
            manage_linked_peers: false,
            send_reactions: false,
            until_date: 0,
        }
    }

    #[test]
    fn permissions_distinguish_creator_partial_admin_and_regular_member() {
        let creator = permissions_from_channel_flags(true, None, None, None, true, false);
        assert!(creator.is_creator && creator.is_admin);
        assert!(creator.can_view_admins && creator.can_view_admin_log && creator.can_send_polls);
        assert!(creator.can_pin_messages && creator.can_delete_messages && creator.can_ban_users);

        let mut partial_rights = empty_admin_rights();
        partial_rights.pin_messages = true;
        let partial = permissions_from_channel_flags(false, Some(&partial_rights), None, None, true, false);
        assert!(!partial.is_creator && partial.is_admin);
        assert!(partial.can_pin_messages);
        assert!(!partial.can_delete_messages && !partial.can_ban_users);

        let mut no_polls = empty_banned_rights();
        no_polls.send_polls = true;
        let member = permissions_from_channel_flags(false, None, None, Some(&no_polls), true, false);
        assert!(!member.is_admin && member.can_view_admins && !member.can_view_admin_log);
        assert!(!member.can_send_polls);

        let unrestricted = empty_banned_rights();
        let restricted_member = permissions_from_channel_flags(false, None, Some(&no_polls), Some(&unrestricted), true, false);
        assert!(!restricted_member.can_send_polls, "individual restrictions must be included");

        let subscriber = permissions_from_channel_flags(false, None, None, None, true, true);
        assert!(!subscriber.can_send_polls, "broadcast subscribers cannot post polls");
        assert!(subscriber.can_view_admins && !subscriber.can_view_admin_log);

        let broadcast_admin = permissions_from_channel_flags(true, None, None, None, true, true);
        assert!(broadcast_admin.can_view_admins && broadcast_admin.can_view_admin_log);
        assert!(broadcast_admin.can_send_polls);

        let mut partial_no_post = empty_admin_rights();
        partial_no_post.pin_messages = true;
        let partial_broadcast_admin = permissions_from_channel_flags(false, Some(&partial_no_post), None, None, true, true);
        assert!(!partial_broadcast_admin.can_send_polls);

        let basic_group_admin = permissions_from_channel_flags(false, Some(&partial_rights), None, None, false, false);
        assert!(!basic_group_admin.can_view_admins && !basic_group_admin.can_view_admin_log);
    }

    #[test]
    fn maps_admin_errors_and_validates_slot() {
        let mapped = map_admin_rpc_error(UiError::new("TELEGRAM", "CHAT_ADMIN_REQUIRED"));
        assert_eq!(mapped.code, "FORBIDDEN");
        let revoked = map_admin_rpc_error(UiError::new("TELEGRAM", "RIGHT_FORBIDDEN"));
        assert_eq!(revoked.code, "FORBIDDEN");
        let other = map_admin_rpc_error(UiError::new("NETWORK", "timeout"));
        assert_eq!(other.code, "NETWORK");

        assert_eq!(validate_slot_arg(Some("../bad")).unwrap_err().code, "INVALID_SLOT");
        let (kind, summary) = summarize_admin_log_action(&tl::enums::ChannelAdminLogEventAction::ChangeTitle(
            tl::types::ChannelAdminLogEventActionChangeTitle {
                prev_value: "Old".into(),
                new_value: "New Title".into(),
            },
        ));
        assert_eq!(kind, "change_title");
        assert!(summary.contains("New Title"));
    }

    #[test]
    fn admin_members_page_paginates_over_100_and_deduplicates_by_user_id() {
        let make = |id: i64| AdminMember {
            user_id: id,
            name: format!("Admin {id}"),
            username: None,
            rank: None,
            is_creator: id == 1,
            can_edit: false,
            rights: vec![],
        };
        let mut page1_raw: Vec<AdminMember> = (1..=50).map(make).collect();
        page1_raw.push(make(1)); // duplicate within page
        let p1 = build_admin_members_page(page1_raw, 0, 50, 120);
        assert_eq!(p1.items.len(), 50);
        assert!(p1.has_more);
        assert_eq!(p1.next_offset, Some(50));
        assert_eq!(p1.total_count, 120);

        let p2 = build_admin_members_page((51..=100).map(make).collect(), 50, 50, 120);
        assert_eq!(p2.items.len(), 50);
        assert!(p2.has_more);
        assert_eq!(p2.next_offset, Some(100));

        let p3 = build_admin_members_page((101..=120).map(make).collect(), 100, 20, 120);
        assert_eq!(p3.items.len(), 20);
        assert!(!p3.has_more);
        assert_eq!(p3.next_offset, None);

        let empty = build_admin_members_page(vec![], 100, 0, 120);
        assert!(!empty.has_more);
        assert_eq!(empty.next_offset, None);
    }
}
