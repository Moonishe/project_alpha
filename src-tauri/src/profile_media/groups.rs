//! Read-only common groups. Telegram paginates by a bare ID while the UI
//! navigates by a typed Bot API dialog ID, including for supergroups.
use super::{active, checkout, invalid_page, label};
use crate::{chats, commands::ensure_main_window, download, error::UiError, tg::Telegram};
use grammers_client::tl;
use grammers_session::types::PeerId;
use rustc_hash::FxHashSet;
use serde::Serialize;
use tauri::State;

const PAGE_SIZE: i32 = 24;

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileCommonGroup {
    pub id: i64,
    pub title: String,
    pub photo_id: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileCommonGroupsPage {
    pub groups: Vec<ProfileCommonGroup>,
    pub next_max_id: Option<i64>,
}

// Guard arithmetic in the peer constructors and keep cursors precise in JS.
fn valid_bare_id(id: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&id)
        && (PeerId::chat(id).is_some() || PeerId::channel(id).is_some())
}

fn group(chat: &tl::enums::Chat) -> Option<ProfileCommonGroup> {
    if !valid_bare_id(chat.id()) {
        return None;
    }
    let (peer, title, photo) = match chat {
        tl::enums::Chat::Chat(c) if !c.left && !c.deactivated && c.migrated_to.is_none() => {
            (PeerId::chat(c.id)?, &c.title, &c.photo)
        }
        tl::enums::Chat::Channel(c)
            if !c.left && !c.broadcast && !c.monoforum && (c.megagroup || c.gigagroup) =>
        {
            (PeerId::channel(c.id)?, &c.title, &c.photo)
        }
        _ => return None,
    };
    Some(ProfileCommonGroup {
        id: chats::dialog_id(peer),
        title: label(Some(title)).unwrap_or_else(|| "Группа".into()),
        photo_id: match photo {
            tl::enums::ChatPhoto::Photo(p) if p.photo_id != 0 => Some(p.photo_id.to_string()),
            _ => None,
        },
    })
}

fn page_rows(
    response: tl::enums::messages::Chats,
    max_id: i64,
) -> (Vec<tl::enums::Chat>, ProfileCommonGroupsPage) {
    use tl::enums::messages::Chats;
    let (mut rows, more) = match response {
        Chats::Chats(data) => {
            let more = data.chats.len() >= PAGE_SIZE as usize;
            (data.chats, more)
        }
        Chats::Slice(data) => {
            let more = data.count > data.chats.len() as i32;
            (data.chats, more)
        }
    };
    // Advance past migrated or inaccessible entries, even on a fully filtered page.
    let next_max_id = rows
        .last()
        .map(tl::enums::Chat::id)
        .filter(|&id| more && id != max_id && valid_bare_id(id));
    let mut seen = FxHashSet::default();
    let mut groups = Vec::with_capacity(rows.len());
    rows.retain(|chat| {
        if let Some(item) = group(chat) {
            if seen.insert(item.id) {
                groups.push(item);
                return true;
            }
        }
        false
    });
    (
        rows,
        ProfileCommonGroupsPage {
            groups,
            next_max_id,
        },
    )
}

#[tauri::command]
pub(crate) async fn profile_common_groups(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    max_id: i64,
) -> Result<ProfileCommonGroupsPage, UiError> {
    ensure_main_window(&window)?;
    if max_id != 0 && !valid_bare_id(max_id) {
        return Err(invalid_page());
    }
    let (handles, user) = checkout(&tg, &slot, peer_id).await?;
    let response = download::timed("profile common groups", download::METADATA_TIMEOUT, async {
        Ok(handles
            .client
            .invoke(&tl::functions::messages::GetCommonChats {
                user_id: (&user).into(),
                max_id,
                limit: PAGE_SIZE,
            })
            .await?)
    })
    .await?;
    active(&tg, &handles).await?;
    let (rows, mut page) = page_rows(response, max_id);
    chats::cache_raw_peers(&handles, &[], &rows).await;
    // A minimal channel without a locally resolvable peer cannot be opened.
    let mut groups = Vec::with_capacity(page.groups.len());
    for item in page.groups {
        if chats::resolve_peer(&handles, item.id).await.is_ok() {
            groups.push(item);
        }
    }
    active(&tg, &handles).await?;
    page.groups = groups;
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn basic(id: i64) -> tl::types::Chat {
        tl::types::Chat {
            creator: false,
            left: false,
            deactivated: false,
            call_active: false,
            call_not_empty: false,
            noforwards: false,
            id,
            title: "  Книжный клуб  ".into(),
            photo: tl::enums::ChatPhoto::Empty,
            participants_count: 4,
            date: 1,
            version: 1,
            migrated_to: None,
            admin_rights: None,
            default_banned_rights: None,
        }
    }

    fn supergroup(id: i64) -> tl::types::Channel {
        tl::types::Channel {
            creator: false,
            left: false,
            broadcast: false,
            verified: false,
            megagroup: true,
            restricted: false,
            signatures: false,
            min: false,
            scam: false,
            has_link: false,
            has_geo: false,
            slowmode_enabled: false,
            call_active: false,
            call_not_empty: false,
            fake: false,
            gigagroup: false,
            noforwards: false,
            join_to_send: false,
            join_request: false,
            forum: true,
            stories_hidden: false,
            stories_hidden_min: false,
            stories_unavailable: false,
            signature_profiles: false,
            autotranslation: false,
            broadcast_messages_allowed: false,
            monoforum: false,
            forum_tabs: false,
            in_news: false,
            forum_sidebar: false,
            id,
            access_hash: Some(12345678),
            title: "Лекторий".into(),
            username: None,
            photo: tl::types::ChatPhoto {
                has_video: false,
                photo_id: i64::MAX,
                stripped_thumb: None,
                dc_id: 2,
            }
            .into(),
            date: 1,
            restriction_reason: None,
            admin_rights: None,
            banned_rights: None,
            default_banned_rights: None,
            participants_count: None,
            usernames: None,
            stories_max_id: None,
            color: None,
            profile_color: None,
            emoji_status: None,
            level: None,
            subscription_until_date: None,
            bot_verification_icon: None,
            send_paid_messages_stars: None,
            linked_monoforum_id: None,
            linked_community_id: None,
            pinned_msg_id: None,
        }
    }

    fn slice(chats: Vec<tl::enums::Chat>, count: i32) -> tl::enums::messages::Chats {
        tl::types::messages::ChatsSlice { count, chats }.into()
    }

    #[test]
    fn dialog_ids_distinguish_chat_and_channel_with_the_same_bare_id() {
        let (cache, page) = page_rows(
            slice(
                vec![basic(7).into(), supergroup(7).into(), basic(7).into()],
                4,
            ),
            0,
        );
        assert_eq!(cache.len(), 2);
        let json = serde_json::to_value(page).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "groups": [
                    {"id": -7, "title": "Книжный клуб", "photoId": null},
                    {"id": -1000000000007i64, "title": "Лекторий", "photoId": i64::MAX.to_string()},
                ],
                "nextMaxId": 7
            })
        );
    }

    #[test]
    fn skipped_entries_advance_the_cursor_but_never_enter_the_peer_cache() {
        let mut old = basic(20);
        old.migrated_to = Some(
            tl::types::InputChannel {
                channel_id: 42,
                access_hash: 2,
            }
            .into(),
        );
        let chats = vec![
            old.into(),
            tl::types::Chat {
                deactivated: true,
                ..basic(19)
            }
            .into(),
            tl::types::Chat {
                left: true,
                ..basic(18)
            }
            .into(),
            tl::types::Channel {
                left: true,
                ..supergroup(17)
            }
            .into(),
            tl::types::Channel {
                broadcast: true,
                ..supergroup(16)
            }
            .into(),
            tl::types::Channel {
                monoforum: true,
                ..supergroup(15)
            }
            .into(),
            tl::types::ChatForbidden {
                id: 14,
                title: "Недоступно".into(),
            }
            .into(),
            tl::types::ChatEmpty { id: 13 }.into(),
        ];
        let (cache, page) = page_rows(slice(chats, 10), 0);
        assert!(cache.is_empty() && page.groups.is_empty());
        assert_eq!(page.next_max_id, Some(13));
    }

    #[test]
    fn invalid_ids_and_stuck_or_terminal_pages_are_not_followed() {
        for id in [i64::MIN, -1, 0, i64::MAX] {
            assert!(!valid_bare_id(id));
            let (cache, page) = page_rows(slice(vec![basic(id).into()], 5), 0);
            assert!(cache.is_empty() && page.groups.is_empty() && page.next_max_id.is_none());
        }
        assert!(
            page_rows(slice(vec![basic(5).into()], 5), 5)
                .1
                .next_max_id
                .is_none()
        );
        assert!(page_rows(slice(vec![], 5), 7).1.next_max_id.is_none());
        assert!(
            page_rows(slice(vec![basic(5).into()], 1), 0)
                .1
                .next_max_id
                .is_none()
        );
    }

    #[test]
    fn full_pages_without_a_total_keep_the_last_bare_id() {
        let response = |n: i32| {
            tl::types::messages::Chats {
                chats: (1..=n).rev().map(|n| supergroup(n.into()).into()).collect(),
            }
            .into()
        };
        assert_eq!(page_rows(response(PAGE_SIZE), 0).1.next_max_id, Some(1));
        assert_eq!(page_rows(response(2), 0).1.next_max_id, None);
    }
}
