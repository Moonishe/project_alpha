//! E4: Saved Messages sources (sub-dialogs) with opaque cursor pagination and reaction tags.

use std::collections::{HashMap, HashSet};

use grammers_client::tl;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::chats;
use crate::error::UiError;
use crate::tg::Telegram;

const MAX_TAG_SEARCH_PAGES: usize = 5;
const MAX_TAG_SCAN_PAGES: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SavedSourceItem {
    pub peer_id: i64,
    pub title: String,
    pub kind: String,
    pub hidden_author: bool,
    pub top_message_id: i32,
    pub last_date: i32,
    pub last_text: String,
    pub unread_count: i32,
    pub pinned: bool,
    pub tags: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SavedSourcesPage {
    pub items: Vec<SavedSourceItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub available_tags: Vec<String>,
}

pub(crate) fn validate_slot_arg(slot: Option<&str>) -> Result<String, UiError> {
    let raw = slot.unwrap_or("").trim();
    crate::tg::validate_slot(raw)
        .map_err(|_| UiError::new("INVALID_SLOT", "Некорректный идентификатор аккаунта"))?;
    Ok(raw.to_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SavedOffsetCursor {
    pub offset_date: i32,
    pub offset_id: i32,
    pub peer_id: i64,
}

pub(crate) fn encode_saved_cursor(offset_date: i32, offset_id: i32, peer_id: i64) -> String {
    format!("sd:v2:{offset_date}:{offset_id}:{peer_id}")
}

pub(crate) fn parse_saved_cursor(cursor: Option<&str>) -> Result<Option<SavedOffsetCursor>, UiError> {
    let Some(raw) = cursor.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let rest = raw
        .strip_prefix("sd:v2:")
        .ok_or_else(|| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))?;
    let mut parts = rest.split(':');
    let (Some(date_s), Some(id_s), Some(peer_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(UiError::new("INVALID_CURSOR", "Некорректный курсор источников"));
    };
    let offset_date = date_s
        .parse::<i32>()
        .map_err(|_| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))?;
    let offset_id = id_s
        .parse::<i32>()
        .map_err(|_| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))?;
    let peer_id = peer_s
        .parse::<i64>()
        .map_err(|_| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))?;
    Ok(Some(SavedOffsetCursor {
        offset_date,
        offset_id,
        peer_id,
    }))
}

#[cfg(test)]
pub(crate) fn parse_saved_offset(cursor: Option<&str>) -> Result<usize, UiError> {
    let Some(raw) = cursor.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(0);
    };
    let rest = raw
        .strip_prefix("sd:")
        .ok_or_else(|| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))?;
    rest.parse::<usize>()
        .map_err(|_| UiError::new("INVALID_CURSOR", "Некорректный курсор источников"))
}

#[cfg(test)]
pub(crate) fn filter_and_paginate_saved_sources(
    all: Vec<SavedSourceItem>,
    available_tags: Vec<String>,
    cursor: Option<&str>,
    tag: Option<&str>,
    limit: usize,
) -> Result<SavedSourcesPage, UiError> {
    let offset = parse_saved_offset(cursor)?;
    let page_limit = limit.clamp(1, 100);
    let tag_filter = tag.map(str::trim).filter(|s| !s.is_empty());

    let filtered: Vec<SavedSourceItem> = match tag_filter {
        Some(needle) => all
            .into_iter()
            .filter(|item| item.tags.iter().any(|t| t.eq_ignore_ascii_case(needle)))
            .collect(),
        None => all,
    };

    if offset >= filtered.len() {
        return Ok(SavedSourcesPage {
            items: Vec::new(),
            next_cursor: None,
            has_more: false,
            available_tags,
        });
    }
    let end = (offset + page_limit).min(filtered.len());
    let has_more = end < filtered.len();
    let next_cursor = has_more.then(|| format!("sd:{end}"));
    let items = filtered.into_iter().skip(offset).take(page_limit).collect();

    Ok(SavedSourcesPage {
        items,
        next_cursor,
        has_more,
        available_tags,
    })
}

fn reaction_key(reaction: &tl::enums::Reaction) -> Option<String> {
    match reaction {
        tl::enums::Reaction::Emoji(e) => {
            let trimmed = e.emoticon.trim();
            (!trimmed.is_empty()).then(|| format!("e:{trimmed}"))
        }
        tl::enums::Reaction::CustomEmoji(c) => Some(format!("c:{}", c.document_id)),
        tl::enums::Reaction::Empty | tl::enums::Reaction::Paid => None,
    }
}

fn reaction_label(reaction: &tl::enums::Reaction) -> Option<String> {
    match reaction {
        tl::enums::Reaction::Emoji(e) => {
            let trimmed = e.emoticon.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        tl::enums::Reaction::CustomEmoji(c) => Some(format!("custom:{}", c.document_id)),
        tl::enums::Reaction::Empty | tl::enums::Reaction::Paid => None,
    }
}

fn extract_message_tags(
    reactions: Option<&tl::enums::MessageReactions>,
    key_to_label: &HashMap<String, String>,
) -> Vec<String> {
    let Some(tl::enums::MessageReactions::Reactions(r)) = reactions else {
        return Vec::new();
    };
    let mut tags = Vec::new();
    for tl::enums::ReactionCount::Count(count) in &r.results {
        if let Some(key) = reaction_key(&count.reaction) {
            if let Some(label) = key_to_label.get(&key) {
                if !tags.contains(label) {
                    tags.push(label.clone());
                }
            }
        }
    }
    tags
}

fn input_peer_map_from_lists(
    users_list: &[tl::enums::User],
    chats_list: &[tl::enums::Chat],
) -> (HashMap<i64, (String, &'static str)>, HashMap<i64, tl::enums::InputPeer>) {
    let mut titles: HashMap<i64, (String, &'static str)> = HashMap::new();
    let mut peers: HashMap<i64, tl::enums::InputPeer> = HashMap::new();
    for u in users_list {
        if let tl::enums::User::User(user) = u {
            if let Some(pid) = grammers_session::types::PeerId::user(user.id) {
                let id = chats::dialog_id(pid);
                let name = [
                    user.first_name.as_deref().unwrap_or(""),
                    user.last_name.as_deref().unwrap_or(""),
                ]
                .into_iter()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
                titles.insert(id, (name, "user"));
                peers.insert(
                    id,
                    tl::enums::InputPeer::User(tl::types::InputPeerUser {
                        user_id: user.id,
                        access_hash: user.access_hash.unwrap_or(0),
                    }),
                );
            }
        }
    }
    for c in chats_list {
        match c {
            tl::enums::Chat::Chat(ch) => {
                if let Some(pid) = grammers_session::types::PeerId::chat(ch.id) {
                    let id = chats::dialog_id(pid);
                    titles.insert(id, (ch.title.clone(), "group"));
                    peers.insert(
                        id,
                        tl::enums::InputPeer::Chat(tl::types::InputPeerChat { chat_id: ch.id }),
                    );
                }
            }
            tl::enums::Chat::Channel(ch) => {
                if let Some(pid) = grammers_session::types::PeerId::channel(ch.id) {
                    let id = chats::dialog_id(pid);
                    titles.insert(id, (ch.title.clone(), "channel"));
                    peers.insert(
                        id,
                        tl::enums::InputPeer::Channel(tl::types::InputPeerChannel {
                            channel_id: ch.id,
                            access_hash: ch.access_hash.unwrap_or(0),
                        }),
                    );
                }
            }
            _ => {}
        }
    }
    (titles, peers)
}

pub(crate) fn select_tagged_page_slice(
    items: Vec<SavedSourceItem>,
    tag_filter: Option<&str>,
    matching_peers: Option<&HashSet<i64>>,
    page_limit: usize,
) -> (Vec<SavedSourceItem>, bool) {
    let mut selected = Vec::with_capacity(page_limit.min(items.len()));
    let mut overflow = false;
    for mut item in items {
        let matches = match tag_filter {
            None => true,
            Some(needle) => {
                let by_tag = item.tags.iter().any(|t| t.eq_ignore_ascii_case(needle));
                let by_peer = matching_peers.is_some_and(|set| set.contains(&item.peer_id));
                if by_peer && !by_tag {
                    item.tags.push(needle.to_owned());
                }
                by_tag || by_peer
            }
        };
        if !matches {
            continue;
        }
        if selected.len() < page_limit {
            selected.push(item);
        } else {
            overflow = true;
            break;
        }
    }
    (selected, overflow)
}

fn peer_id_from_tl(peer: &tl::enums::Peer) -> Option<i64> {
    match peer {
        tl::enums::Peer::User(u) => grammers_session::types::PeerId::user(u.user_id).map(chats::dialog_id),
        tl::enums::Peer::Chat(c) => grammers_session::types::PeerId::chat(c.chat_id).map(chats::dialog_id),
        tl::enums::Peer::Channel(c) => grammers_session::types::PeerId::channel(c.channel_id).map(chats::dialog_id),
    }
}

pub(crate) fn build_saved_source_item(
    peer_id: i64,
    title: Option<String>,
    kind: &str,
    top_message_id: i32,
    last_date: i32,
    last_text: String,
    pinned: bool,
    tags: Vec<String>,
) -> SavedSourceItem {
    let clean_title = title.unwrap_or_default().trim().to_owned();
    let hidden_author = clean_title.is_empty() || kind == "hidden";
    SavedSourceItem {
        peer_id,
        title: if hidden_author {
            "Скрытый автор".to_owned()
        } else {
            clean_title
        },
        kind: kind.to_owned(),
        hidden_author,
        top_message_id,
        last_date,
        last_text,
        unread_count: 0,
        pinned,
        tags,
    }
}

pub(crate) fn finalize_saved_sources_cursor(
    collected: &[SavedSourceItem],
    hit_overflow: bool,
    server_has_more: bool,
    last_scanned: Option<(i32, i32, i64)>,
) -> (bool, Option<String>) {
    let cursor = if hit_overflow {
        collected
            .last()
            .map(|last| encode_saved_cursor(last.last_date, last.top_message_id, last.peer_id))
    } else if server_has_more {
        last_scanned
            .map(|(d, id, pid)| encode_saved_cursor(d, id, pid))
            .or_else(|| {
                collected
                    .last()
                    .map(|last| encode_saved_cursor(last.last_date, last.top_message_id, last.peer_id))
            })
    } else {
        None
    };
    let has_more = cursor.is_some();
    (has_more, cursor)
}

pub async fn saved_sources_page(
    tg: &Telegram,
    slot: Option<&str>,
    cursor: Option<&str>,
    tag: Option<&str>,
    limit: Option<u32>,
) -> Result<SavedSourcesPage, UiError> {
    let validated_slot = validate_slot_arg(slot)?;
    let parsed_cursor = parse_saved_cursor(cursor)?;
    let page_limit = (limit.unwrap_or(30) as usize).clamp(1, 100);
    let tag_filter = tag.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let handles = tg.handles_for(&validated_slot).await?;
    let generation = handles.generation;

    let mut available_tags = Vec::new();
    let mut key_to_label: HashMap<String, String> = HashMap::new();
    let mut label_to_reaction: HashMap<String, tl::enums::Reaction> = HashMap::new();
    if let Ok(tl::enums::messages::SavedReactionTags::Tags(resp)) = handles
        .client
        .invoke(&tl::functions::messages::GetSavedReactionTags {
            peer: None,
            hash: 0,
        })
        .await
    {
        for tl::enums::SavedReactionTag::Tag(t) in resp.tags {
            let label = t
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| reaction_label(&t.reaction));
            if let Some(label) = label {
                if let Some(key) = reaction_key(&t.reaction) {
                    key_to_label.entry(key).or_insert_with(|| label.clone());
                }
                label_to_reaction
                    .entry(label.to_ascii_lowercase())
                    .or_insert(t.reaction);
                if !available_tags.contains(&label) {
                    available_tags.push(label);
                }
            }
        }
    }

    if !tg.slot_is_current(&validated_slot, generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading saved sources"));
    }

    // When filtering by a saved reaction tag, collect matching saved_peer_ids via server search.
    let mut matching_peers: Option<HashSet<i64>> = None;
    if let Some(filter_tag) = tag_filter.as_deref() {
        let mut peers_set = HashSet::new();
        if let Some(reaction) = label_to_reaction.get(&filter_tag.to_ascii_lowercase()).cloned() {
            let mut search_offset_id = 0i32;
            for _ in 0..MAX_TAG_SEARCH_PAGES {
                let search_resp = handles
                    .client
                    .invoke(&tl::functions::messages::Search {
                        peer: tl::enums::InputPeer::PeerSelf,
                        q: String::new(),
                        from_id: None,
                        saved_peer_id: None,
                        saved_reaction: Some(vec![reaction.clone()]),
                        top_msg_id: None,
                        filter: tl::enums::MessagesFilter::InputMessagesFilterEmpty,
                        min_date: 0,
                        max_date: 0,
                        offset_id: search_offset_id,
                        add_offset: 0,
                        limit: 100,
                        max_id: 0,
                        min_id: 0,
                        hash: 0,
                    })
                    .await
                    .map_err(UiError::from)?;
                if !tg.slot_is_current(&validated_slot, generation) {
                    return Err(UiError::new(
                        "ACCOUNT_GONE",
                        "the account changed while filtering saved sources",
                    ));
                }
                let batch = match search_resp {
                    tl::enums::messages::Messages::Messages(m) => m.messages,
                    tl::enums::messages::Messages::Slice(m) => m.messages,
                    tl::enums::messages::Messages::ChannelMessages(m) => m.messages,
                    tl::enums::messages::Messages::NotModified(_) => Vec::new(),
                };
                if batch.is_empty() {
                    break;
                }
                let batch_len = batch.len();
                let mut oldest_id = search_offset_id;
                for m in batch {
                    if let tl::enums::Message::Message(msg) = m {
                        if oldest_id == 0 || msg.id < oldest_id {
                            oldest_id = msg.id;
                        }
                        if let Some(sp) = msg.saved_peer_id.as_ref().and_then(peer_id_from_tl) {
                            peers_set.insert(sp);
                        }
                    }
                }
                if batch_len < 100 || oldest_id == 0 || oldest_id == search_offset_id {
                    break;
                }
                search_offset_id = oldest_id;
            }
        }
        matching_peers = Some(peers_set);
    }

    let (mut offset_date, mut offset_id, mut offset_peer) = match parsed_cursor {
        Some(c) => {
            let resolved = chats::resolve_peer(&handles, c.peer_id).await?;
            (c.offset_date, c.offset_id, (&resolved).into())
        }
        None => (0, 0, tl::enums::InputPeer::Empty),
    };

    let max_scan_pages = if tag_filter.is_some() { MAX_TAG_SCAN_PAGES } else { 1 };
    let fetch_limit = if tag_filter.is_some() { 100 } else { page_limit as i32 };
    let mut collected: Vec<SavedSourceItem> = Vec::with_capacity(page_limit);
    let mut server_has_more = false;
    let mut hit_overflow = false;
    let mut last_scanned_cursor: Option<(i32, i32, i64)> = None;

    for _ in 0..max_scan_pages {
        let raw_dialogs = handles
            .client
            .invoke(&tl::functions::messages::GetSavedDialogs {
                exclude_pinned: false,
                parent_peer: None,
                offset_date,
                offset_id,
                offset_peer: offset_peer.clone(),
                limit: fetch_limit,
                hash: 0,
            })
            .await
            .map_err(UiError::from)?;

        if !tg.slot_is_current(&validated_slot, generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account changed while loading saved sources"));
        }

        let (dialogs, messages, chats_list, users_list, page_has_more) = match raw_dialogs {
            tl::enums::messages::SavedDialogs::Dialogs(d) => (d.dialogs, d.messages, d.chats, d.users, false),
            tl::enums::messages::SavedDialogs::Slice(d) => {
                let len = d.dialogs.len();
                let more = len > 0 && (len as i32) < d.count;
                (d.dialogs, d.messages, d.chats, d.users, more)
            }
            tl::enums::messages::SavedDialogs::NotModified(_) => {
                server_has_more = false;
                break;
            }
        };

        if dialogs.is_empty() {
            server_has_more = false;
            break;
        }

        let (titles, input_peers) = input_peer_map_from_lists(&users_list, &chats_list);

        let mut top_messages: HashMap<i32, (i32, String, Vec<String>)> = HashMap::new();
        for m in messages {
            if let tl::enums::Message::Message(msg) = m {
                let tags = extract_message_tags(msg.reactions.as_ref(), &key_to_label);
                let preview = match msg.entities.as_deref() {
                    Some(raw_entities) => {
                        let ents = crate::chats::entities(raw_entities);
                        crate::store::chats::mask_spoiler_text(&msg.message, &ents)
                    }
                    None => msg.message,
                };
                top_messages.insert(msg.id, (msg.date, preview, tags));
            }
        }

        let mut batch_items = Vec::with_capacity(dialogs.len());
        let mut advance_cursor: Option<(i32, i32, tl::enums::InputPeer)> = None;
        for entry in dialogs {
            match entry {
                tl::enums::SavedDialog::Dialog(d) => {
                    let Some(peer_id) = peer_id_from_tl(&d.peer) else {
                        continue;
                    };
                    let (title, kind) = titles
                        .get(&peer_id)
                        .map(|(t, k)| (Some(t.clone()), *k))
                        .unwrap_or((None, "hidden"));
                    let (last_date, last_text, tags) = top_messages
                        .get(&d.top_message)
                        .cloned()
                        .unwrap_or((0, String::new(), Vec::new()));
                    if let Some(next_peer) = input_peers.get(&peer_id) {
                        advance_cursor = Some((last_date, d.top_message, next_peer.clone()));
                    }
                    last_scanned_cursor = Some((last_date, d.top_message, peer_id));
                    batch_items.push(build_saved_source_item(
                        peer_id,
                        title,
                        kind,
                        d.top_message,
                        last_date,
                        last_text,
                        d.pinned,
                        tags,
                    ));
                }
                tl::enums::SavedDialog::MonoForumDialog(_) => {}
            }
        }

        let remaining = page_limit.saturating_sub(collected.len());
        let (slice, overflow) = select_tagged_page_slice(
            batch_items,
            tag_filter.as_deref(),
            matching_peers.as_ref(),
            remaining,
        );
        collected.extend(slice);
        server_has_more = page_has_more;
        if overflow {
            hit_overflow = true;
            break;
        }
        if collected.len() >= page_limit || !server_has_more {
            break;
        }
        let Some((next_date, next_id, next_peer)) = advance_cursor else {
            server_has_more = false;
            break;
        };
        if next_date == offset_date && next_id == offset_id {
            break;
        }
        offset_date = next_date;
        offset_id = next_id;
        offset_peer = next_peer;
    }

    let (has_more, next_cursor) =
        finalize_saved_sources_cursor(&collected, hit_overflow, server_has_more, last_scanned_cursor);

    Ok(SavedSourcesPage {
        items: collected,
        next_cursor,
        has_more,
        available_tags,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_items() -> Vec<SavedSourceItem> {
        vec![
            build_saved_source_item(1, Some("Alice".into()), "user", 10, 100, "hi".into(), true, vec!["⭐".into()]),
            build_saved_source_item(2, None, "hidden", 20, 90, "secret".into(), false, vec!["work".into()]),
            build_saved_source_item(3, Some("Rust News".into()), "channel", 30, 80, "post".into(), false, vec!["⭐".into(), "work".into()]),
        ]
    }

    #[test]
    fn saved_sources_cursor_pagination_and_tag_filtering() {
        let page1 = filter_and_paginate_saved_sources(
            sample_items(),
            vec!["⭐".into(), "work".into()],
            None,
            None,
            2,
        )
        .unwrap();
        assert_eq!(page1.items.len(), 2);
        assert!(page1.has_more);
        assert_eq!(page1.next_cursor.as_deref(), Some("sd:2"));
        assert!(page1.items[1].hidden_author);
        assert_eq!(page1.items[1].title, "Скрытый автор");

        let page2 = filter_and_paginate_saved_sources(
            sample_items(),
            vec!["⭐".into(), "work".into()],
            page1.next_cursor.as_deref(),
            None,
            2,
        )
        .unwrap();
        assert_eq!(page2.items.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.next_cursor, None);

        let tagged = filter_and_paginate_saved_sources(
            sample_items(),
            vec!["⭐".into(), "work".into()],
            None,
            Some("work"),
            10,
        )
        .unwrap();
        assert_eq!(tagged.items.iter().map(|i| i.peer_id).collect::<Vec<_>>(), vec![2, 3]);
    }

    #[test]
    fn saved_sources_rejects_invalid_slot_and_cursor() {
        for bad in ["", "..", "../1", "a/b", "a\\b"] {
            assert_eq!(validate_slot_arg(Some(bad)).unwrap_err().code, "INVALID_SLOT");
        }
        assert_eq!(parse_saved_offset(Some("bad")).unwrap_err().code, "INVALID_CURSOR");
        assert_eq!(parse_saved_offset(Some("sd:nope")).unwrap_err().code, "INVALID_CURSOR");
        assert_eq!(parse_saved_offset(None).unwrap(), 0);
        for bad_v2 in ["bad", "sd:1", "sd:v2:1:2", "sd:v2:1:2:3:4", "sd:v2:a:2:3"] {
            assert_eq!(parse_saved_cursor(Some(bad_v2)).unwrap_err().code, "INVALID_CURSOR");
        }
        assert_eq!(parse_saved_cursor(None).unwrap(), None);
    }

    #[test]
    fn saved_sources_v2_cursor_round_trips_and_paginates_over_100_items() {
        let encoded = encode_saved_cursor(1_700_000_123, 987, -1001234567890);
        assert_eq!(encoded, "sd:v2:1700000123:987:-1001234567890");
        let parsed = parse_saved_cursor(Some(&encoded)).unwrap().unwrap();
        assert_eq!(
            parsed,
            SavedOffsetCursor {
                offset_date: 1_700_000_123,
                offset_id: 987,
                peer_id: -1001234567890,
            }
        );

        let many: Vec<SavedSourceItem> = (1..=125)
            .map(|i| {
                let tags = if i % 5 == 0 { vec!["work".into()] } else { vec![] };
                build_saved_source_item(i, Some(format!("Src {i}")), "user", i as i32, 1000 - i as i32, "m".into(), false, tags)
            })
            .collect();
        let (page1, overflow1) = select_tagged_page_slice(many.clone(), None, None, 100);
        assert_eq!(page1.len(), 100);
        assert!(overflow1);
        let last = page1.last().unwrap();
        let next = encode_saved_cursor(last.last_date, last.top_message_id, last.peer_id);
        let next_parsed = parse_saved_cursor(Some(&next)).unwrap().unwrap();
        assert_eq!(next_parsed.peer_id, 100);

        let matching: HashSet<i64> = [3, 7, 10].into_iter().collect();
        let (tagged, overflow_tag) = select_tagged_page_slice(many.into_iter().take(12).collect(), Some("work"), Some(&matching), 10);
        assert!(!overflow_tag);
        assert_eq!(
            tagged.iter().map(|i| i.peer_id).collect::<Vec<_>>(),
            vec![3, 5, 7, 10]
        );
        assert!(tagged.iter().all(|i| i.tags.iter().any(|t| t == "work")));
    }

    #[test]
    fn saved_sources_extracts_reaction_tags_from_message_reactions() {
        let mut key_to_label = HashMap::new();
        key_to_label.insert("e:⭐".to_owned(), "Важное".to_owned());
        key_to_label.insert("c:42".to_owned(), "Проект".to_owned());

        let reactions = tl::enums::MessageReactions::Reactions(tl::types::MessageReactions {
            min: false,
            can_see_list: false,
            reactions_as_tags: true,
            results: vec![
                tl::enums::ReactionCount::Count(tl::types::ReactionCount {
                    chosen_order: Some(0),
                    reaction: tl::enums::Reaction::Emoji(tl::types::ReactionEmoji {
                        emoticon: "⭐".into(),
                    }),
                    count: 1,
                }),
                tl::enums::ReactionCount::Count(tl::types::ReactionCount {
                    chosen_order: Some(1),
                    reaction: tl::enums::Reaction::CustomEmoji(tl::types::ReactionCustomEmoji {
                        document_id: 42,
                    }),
                    count: 1,
                }),
            ],
            recent_reactions: None,
            top_reactors: None,
        });
        assert_eq!(
            extract_message_tags(Some(&reactions), &key_to_label),
            vec!["Важное".to_owned(), "Проект".to_owned()]
        );
    }

    #[test]
    fn saved_sources_preserves_cursor_on_empty_rare_tag_page() {
        let (has_more, cursor) =
            finalize_saved_sources_cursor(&[], false, true, Some((1_700_000_500, 42, -100999)));
        assert!(has_more);
        assert_eq!(cursor.as_deref(), Some("sd:v2:1700000500:42:-100999"));

        // When exhausted, no cursor is emitted even if last_scanned is present.
        assert_eq!(
            finalize_saved_sources_cursor(&[], false, false, Some((1_700_000_500, 42, -100999))),
            (false, None)
        );
    }

    #[test]
    fn saved_sources_handles_three_consecutive_empty_pages_before_match() {
        let pages: Vec<(bool, Option<(i32, i32, i64)>)> = vec![
            (true, Some((1_700_000_300, 30, -1001))),
            (true, Some((1_700_000_200, 20, -1002))),
            (true, Some((1_700_000_100, 10, -1003))),
        ];
        let mut expected_cursor: Option<String> = None;
        for (server_has_more, last_scanned) in pages {
            let (has_more, cursor) =
                finalize_saved_sources_cursor(&[], false, server_has_more, last_scanned);
            assert!(has_more);
            assert!(cursor.is_some());
            assert_ne!(cursor, expected_cursor);
            expected_cursor = cursor;
        }
        let found = vec![build_saved_source_item(
            -1004,
            Some("Rare".into()),
            "channel",
            4,
            1_700_000_050,
            "match".into(),
            false,
            vec!["Редкий".into()],
        )];
        let (done_more, done_cursor) =
            finalize_saved_sources_cursor(&found, false, false, Some((1_700_000_050, 4, -1004)));
        assert!(!done_more);
        assert_eq!(done_cursor, None);
    }
}
