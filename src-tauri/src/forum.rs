//! Forum topics use the supergroup's peer ID and a separate topic root ID.

use std::collections::HashMap;

use grammers_client::tl;
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::actions::handles_for_action;
use crate::chats::{
    cache_raw_peers, message_row, peer_lookup_maps, raw_message_row, resolve_peer, with_db,
};
use crate::error::UiError;
use crate::store::chats::{self as cache, MessageRow};
use crate::tg::Telegram;

pub(crate) const GENERAL_TOPIC: i32 = 1;

#[derive(Clone, Copy, Default, PartialEq, Deserialize, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumCursor {
    offset_date: i32,
    offset_id: i32,
    offset_topic: i32,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumTopic {
    id: i32,
    title: String,
    icon_color: i32,
    icon_emoji_id: Option<String>,
    top_message_id: i32,
    last_date: i32,
    read_inbox_max_id: i32,
    read_outbox_max_id: i32,
    unread: i32,
    pinned: bool,
    closed: bool,
    hidden: bool,
    preview: String,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumTopicsPage {
    topics: Vec<ForumTopic>,
    deleted_ids: Vec<i32>,
    next: Option<ForumCursor>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumHistoryPage {
    messages: Vec<MessageRow>,
    next_before_id: Option<i32>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumSearchHit {
    message: MessageRow,
    topic_id: i32,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumPinsPage {
    rows: Vec<MessageRow>,
    total: i32,
    next_before_id: Option<i32>,
}

struct TopicSearch {
    topic_id: Option<i32>,
    query: String,
    filter: tl::enums::MessagesFilter,
    before_id: Option<i32>,
    limit: i32,
}

impl TopicSearch {
    fn request(self, peer: &PeerRef) -> tl::functions::messages::Search {
        tl::functions::messages::Search {
            peer: peer.into(),
            q: self.query,
            from_id: None,
            saved_peer_id: None,
            saved_reaction: None,
            // General is a real search scope. Only None means all topics.
            top_msg_id: self.topic_id,
            filter: self.filter,
            min_date: 0,
            max_date: 0,
            offset_id: self.before_id.unwrap_or_default(),
            add_offset: 0,
            limit: self.limit.clamp(1, 100),
            max_id: 0,
            min_id: 0,
            hash: 0,
        }
    }
}

async fn search_topic_rows(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    search: TopicSearch,
) -> Result<(Vec<ForumSearchHit>, i32, Option<i32>), UiError> {
    validate_topic(peer_id, search.topic_id.unwrap_or(GENERAL_TOPIC))?;
    let handles = handles_for_action(tg, Some(slot)).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let topic_id = search.topic_id;
    let before_id = search.before_id;
    let (users, chats, messages, total) =
        match handles.client.invoke(&search.request(&peer)).await? {
            tl::enums::messages::Messages::Messages(page) => {
                let total = page.messages.len() as i32;
                (page.users, page.chats, page.messages, total)
            }
            tl::enums::messages::Messages::Slice(page) => {
                (page.users, page.chats, page.messages, page.count)
            }
            tl::enums::messages::Messages::ChannelMessages(page) => {
                (page.users, page.chats, page.messages, page.count)
            }
            tl::enums::messages::Messages::NotModified(page) => {
                return Ok((Vec::new(), page.count, None));
            }
        };
    cache_raw_peers(&handles, &users, &chats).await;
    let peers = peer_lookup_maps(&users, &chats);
    let next = if before_id.is_some() || messages.len() < total.max(0) as usize {
        messages
            .iter()
            .map(tl::enums::Message::id)
            .filter(|id| *id > 0 && before_id.is_none_or(|before| *id < before))
            .min()
    } else {
        None
    };
    let hits = messages
        .iter()
        .filter_map(|message| {
            let tl::enums::Message::Message(raw) = message else {
                return None;
            };
            if crate::chats::raw_peer_dialog_id(&raw.peer_id) != peer_id
                || before_id.is_some_and(|id| raw.id >= id)
            {
                return None;
            }
            let root = message_topic_id(message).unwrap_or(GENERAL_TOPIC);
            if topic_id.is_some_and(|id| id != root) {
                return None;
            }
            Some(ForumSearchHit {
                message: raw_message_row(message, peer_id, &peers)?,
                topic_id: root,
            })
        })
        .collect();
    Ok((hits, total, next))
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForumSearchPage {
    pub hits: Vec<ForumSearchHit>,
    pub total: i32,
    pub next_before_id: Option<i32>,
}

#[tauri::command]
pub async fn forum_search(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    topic_id: Option<i32>,
    query: String,
    before_id: Option<i32>,
) -> Result<ForumSearchPage, UiError> {
    crate::commands::ensure_main_window(&window)?;
    let query = query.trim().to_owned();
    if query.is_empty() {
        return Ok(ForumSearchPage {
            hits: Vec::new(),
            total: 0,
            next_before_id: None,
        });
    }
    let before_id = before_id.filter(|&id| id > 0);
    let (hits, total, next_before_id) = search_topic_rows(
        &tg,
        &slot,
        peer_id,
        TopicSearch {
            topic_id,
            query,
            filter: tl::enums::MessagesFilter::InputMessagesFilterEmpty,
            before_id,
            limit: 50,
        },
    )
    .await?;
    Ok(ForumSearchPage {
        hits,
        total: total.max(0),
        next_before_id,
    })
}

#[tauri::command]
pub async fn forum_topic_pins(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    topic_id: i32,
    before_id: Option<i32>,
    limit: i32,
) -> Result<ForumPinsPage, UiError> {
    crate::commands::ensure_main_window(&window)?;
    let (hits, total, next_before_id) = search_topic_rows(
        &tg,
        &slot,
        peer_id,
        TopicSearch {
            topic_id: Some(topic_id),
            query: String::new(),
            filter: tl::enums::MessagesFilter::InputMessagesFilterPinned,
            before_id,
            limit,
        },
    )
    .await?;
    Ok(ForumPinsPage {
        rows: hits.into_iter().map(|hit| hit.message).collect(),
        total,
        next_before_id,
    })
}

fn is_channel(peer_id: i64) -> bool {
    PeerId::from_bot_api_dialog_id(peer_id).is_some_and(|id| id.kind() == PeerKind::Channel)
}

pub(crate) fn validate_topic(peer_id: i64, topic_id: i32) -> Result<(), UiError> {
    if topic_id < GENERAL_TOPIC || !is_channel(peer_id) {
        return Err(UiError::new("TOPIC_ID_INVALID", "Тема недоступна"));
    }
    Ok(())
}

fn topic_page(raw: tl::types::messages::ForumTopics, previous: ForumCursor) -> ForumTopicsPage {
    let messages: HashMap<_, _> = raw
        .messages
        .into_iter()
        .filter_map(|message| match message {
            tl::enums::Message::Message(message) => {
                Some((message.id, (message.date, message.message)))
            }
            tl::enums::Message::Service(message) => {
                Some((message.id, (message.date, String::new())))
            }
            tl::enums::Message::Empty(_) => None,
        })
        .collect();
    let size = raw.topics.len();
    let mut cursor = previous;
    let mut topics = Vec::with_capacity(size);
    let mut deleted_ids = Vec::new();
    for item in raw.topics {
        let topic = match item {
            tl::enums::ForumTopic::Topic(topic) => topic,
            tl::enums::ForumTopic::Deleted(topic) => {
                deleted_ids.push(topic.id);
                continue;
            }
        };
        let preview = messages.get(&topic.top_message);
        let date = if raw.order_by_create_date {
            Some(topic.date)
        } else {
            Some(preview.map_or(topic.date, |(date, _)| *date))
        };
        if let Some(date) = date {
            cursor.offset_date = date;
            cursor.offset_id = topic.top_message;
            cursor.offset_topic = topic.id;
        }
        topics.push(ForumTopic {
            id: topic.id,
            title: topic.title,
            icon_color: topic.icon_color,
            icon_emoji_id: topic.icon_emoji_id.map(|id| id.to_string()),
            top_message_id: topic.top_message,
            last_date: preview.map_or(topic.date, |(date, _)| *date),
            read_inbox_max_id: topic.read_inbox_max_id,
            read_outbox_max_id: topic.read_outbox_max_id,
            unread: topic.unread_count,
            pinned: topic.pinned,
            closed: topic.closed,
            hidden: topic.hidden,
            preview: preview.map_or_else(String::new, |(_, text)| text.clone()),
        });
    }
    // Telegram may return fewer rows than `limit` on any page.
    let next =
        (size > 0 && cursor != previous && size < raw.count.max(0) as usize).then_some(cursor);
    ForumTopicsPage {
        topics,
        deleted_ids,
        next,
    }
}

#[tauri::command]
pub async fn forum_topics(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    cursor: Option<ForumCursor>,
    topic_ids: Option<Vec<i32>>,
) -> Result<Option<ForumTopicsPage>, UiError> {
    crate::commands::ensure_main_window(&window)?;
    if !is_channel(peer_id) {
        return Ok(None);
    }
    let handles = handles_for_action(&tg, Some(&slot)).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let cursor = cursor.unwrap_or_default();
    let result = if let Some(ids) = topic_ids {
        handles
            .client
            .invoke(&tl::functions::messages::GetForumTopicsById {
                peer: (&peer).into(),
                topics: ids
                    .into_iter()
                    .filter(|id| *id >= GENERAL_TOPIC)
                    .take(100)
                    .collect(),
            })
            .await
    } else {
        handles
            .client
            .invoke(&tl::functions::messages::GetForumTopics {
                peer: (&peer).into(),
                q: None,
                offset_date: cursor.offset_date,
                offset_id: cursor.offset_id,
                offset_topic: cursor.offset_topic,
                limit: 50,
            })
            .await
    };
    let tl::enums::messages::ForumTopics::Topics(raw) = match result {
        Ok(raw) => raw,
        Err(err) if err.is("CHANNEL_FORUM_MISSING") => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    cache_raw_peers(&handles, &raw.users, &raw.chats).await;
    Ok(Some(topic_page(raw, cursor)))
}

fn topic_request(
    peer: &PeerRef,
    topic_id: i32,
    before_id: Option<i32>,
    around_id: Option<i32>,
    limit: i32,
) -> tl::functions::messages::GetReplies {
    let limit = limit.clamp(1, 100);
    tl::functions::messages::GetReplies {
        peer: peer.into(),
        msg_id: topic_id,
        offset_id: around_id.or(before_id).unwrap_or_default(),
        offset_date: 0,
        add_offset: around_id.map_or(0, |_| -(limit / 2).max(1)),
        limit,
        max_id: 0,
        min_id: 0,
        hash: 0,
    }
}

fn merge_topic_page_with_deleted(
    conn: &rusqlite::Connection,
    peer_id: i64,
    topic_id: i32,
    mut rows: Vec<MessageRow>,
    before_id: Option<i32>,
    around_id: Option<i32>,
    fetched_range: Option<(i32, i32)>,
    limit: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    let (min_id, upper) = match (around_id, fetched_range) {
        (Some(_), Some((lo, hi))) => (lo, hi.checked_add(1)),
        (Some(_), None) => return Ok(rows),
        (None, range) => (range.map_or(1, |(lo, _)| lo), before_id),
    };
    let deleted = cache::load_deleted_topic_messages(conn, peer_id, topic_id, min_id, upper)?;
    let mut seen: std::collections::HashSet<i32> = rows.iter().map(|row| row.id).collect();
    rows.extend(deleted.into_iter().filter(|row| seen.insert(row.id)));
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.id));
    if fetched_range.is_none() {
        rows.truncate(limit);
    }
    Ok(rows)
}

fn load_cached_topic_page(
    conn: &rusqlite::Connection,
    peer_id: i64,
    topic_id: i32,
    before_id: Option<i32>,
    around_id: Option<i32>,
    limit: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    let limit = limit.clamp(1, 100);
    let Some(anchor) = around_id else {
        return cache::load_topic_messages(conn, peer_id, topic_id, before_id, limit);
    };

    let mut older =
        cache::load_topic_messages(conn, peer_id, topic_id, anchor.checked_add(1), limit)?;
    if older.first().map(|row| row.id) != Some(anchor) {
        return Ok(Vec::new());
    }

    let keep_newer = limit / 2;
    let mut newer = std::collections::VecDeque::with_capacity(keep_newer);
    let mut before = None;
    while keep_newer != 0 {
        let batch = cache::load_topic_messages(conn, peer_id, topic_id, before, 100)?;
        let Some(last) = batch.last() else { break };
        before = Some(last.id);
        let reached_anchor = last.id <= anchor;
        for row in batch.into_iter().take_while(|row| row.id > anchor) {
            if newer.len() == keep_newer {
                newer.pop_front();
            }
            newer.push_back(row);
        }
        if reached_anchor {
            break;
        }
    }
    older.truncate(limit - newer.len());
    Ok(newer.into_iter().chain(older).collect())
}

#[tauri::command]
pub async fn forum_topic_history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    topic_id: i32,
    before_id: Option<i32>,
    around_id: Option<i32>,
    limit: i32,
) -> Result<ForumHistoryPage, UiError> {
    crate::commands::ensure_main_window(&window)?;
    validate_topic(peer_id, topic_id)?;
    let handles = handles_for_action(&tg, Some(&slot)).await?;
    let peer = match resolve_peer(&handles, peer_id).await {
        Ok(peer) => peer,
        Err(err) => {
            let cached = with_db(&handles.db, |conn| {
                load_cached_topic_page(
                    conn,
                    peer_id,
                    topic_id,
                    before_id,
                    around_id,
                    limit.clamp(1, 100) as usize,
                )
            })?;
            if !cached.is_empty() {
                let next_before_id = cached.last().map(|r| r.id);
                return Ok(ForumHistoryPage {
                    messages: cached,
                    next_before_id,
                });
            }
            return Err(err);
        }
    };
    // Telegram Desktop requests GetReplies for every forum topic, including
    // General. GetHistory would include peers' other topics as well.
    let request = topic_request(&peer, topic_id, before_id, around_id, limit);
    let (users, chats, messages) = match handles.client.invoke(&request).await {
        Ok(tl::enums::messages::Messages::Messages(m)) => (m.users, m.chats, m.messages),
        Ok(tl::enums::messages::Messages::Slice(m)) => (m.users, m.chats, m.messages),
        Ok(tl::enums::messages::Messages::ChannelMessages(m)) => (m.users, m.chats, m.messages),
        Ok(tl::enums::messages::Messages::NotModified(_)) => {
            return Ok(ForumHistoryPage {
                messages: Vec::new(),
                next_before_id: None,
            });
        }
        Err(err) => {
            let cached = with_db(&handles.db, |conn| {
                load_cached_topic_page(
                    conn,
                    peer_id,
                    topic_id,
                    before_id,
                    around_id,
                    limit.clamp(1, 100) as usize,
                )
            })?;
            if !cached.is_empty() {
                let next_before_id = cached.last().map(|r| r.id);
                return Ok(ForumHistoryPage {
                    messages: cached,
                    next_before_id,
                });
            }
            return Err(err.into());
        }
    };
    cache_raw_peers(&handles, &users, &chats).await;
    let peers = peer_lookup_maps(&users, &chats);
    let mut rows = Vec::with_capacity(messages.len());
    let mut service_ids = Vec::new();
    let mut next_before_id = None::<i32>;
    let mut fetched_range = None::<(i32, i32)>;
    for message in &messages {
        let id = message.id();
        if id > 0 && (around_id.is_some() || before_id.is_none_or(|before| id < before)) {
            next_before_id = Some(next_before_id.map_or(id, |next| next.min(id)));
            fetched_range = Some(fetched_range.map_or((id, id), |(lo, hi)| (lo.min(id), hi.max(id))));
        }
        if message_topic_id(message).unwrap_or(GENERAL_TOPIC) != topic_id {
            continue;
        }
        if let Some(mut row) = raw_message_row(message, peer_id, &peers) {
            row.topic_id = Some(topic_id);
            rows.push(row);
        } else if matches!(message, tl::enums::Message::Service(_)) {
            service_ids.push(id);
        }
    }
    // Reuse the common service-message renderer. Only service messages need
    // this extra fetch: ordinary rows keep the first RPC's peer map.
    if !service_ids.is_empty() {
        if let Ok(services) = handles.client.get_messages_by_id(peer, &service_ids).await {
            rows.extend(services.into_iter().flatten().map(|message| {
                let mut row = message_row(&message, peer_id);
                row.topic_id = Some(topic_id);
                row
            }));
        }
    }
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.id));
    // Topic pages are sparse in peer message-ID order. Save fetched rows
    // without inferring any whole-chat deletions from the gaps between them,
    // and merge any locally preserved deleted topic messages back into the view.
    let rows = with_db(&handles.db, |conn| {
        if !rows.is_empty() {
            cache::save_messages(conn, &rows)?;
        }
        merge_topic_page_with_deleted(
            conn,
            peer_id,
            topic_id,
            rows,
            before_id,
            around_id,
            fetched_range,
            limit.clamp(1, 100) as usize,
        )
    })?;
    if next_before_id.is_none() {
        next_before_id = rows.last().map(|row| row.id);
    }
    Ok(ForumHistoryPage {
        messages: rows,
        next_before_id,
    })
}

#[tauri::command]
pub async fn forum_topic_mark_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    topic_id: i32,
    max_id: i32,
) -> Result<(), UiError> {
    crate::commands::ensure_main_window(&window)?;
    validate_topic(peer_id, topic_id)?;
    if max_id < topic_id {
        return Ok(());
    }
    let handles = handles_for_action(&tg, Some(&slot)).await?;
    let exception = with_db(&handles.db, |conn| cache::ghost_exception(conn, peer_id))?;
    if crate::chats::send_read_profile(&tg.settings.privacy_for(&handles.slot), peer_id, exception) {
        let peer = resolve_peer(&handles, peer_id).await?;
        handles
            .client
            .invoke(&tl::functions::messages::ReadDiscussion {
                peer: (&peer).into(),
                msg_id: topic_id,
                read_max_id: max_id,
            })
            .await?;
    }
    Ok(())
}

/// A normal reply in General (or in an ordinary chat) has no forum header.
pub(crate) fn message_topic_id(message: &tl::enums::Message) -> Option<i32> {
    let reply = match message {
        tl::enums::Message::Message(raw) => raw.reply_to.as_ref(),
        tl::enums::Message::Service(raw)
            if matches!(raw.action, tl::enums::MessageAction::TopicCreate(_)) =>
        {
            return Some(raw.id);
        }
        tl::enums::Message::Service(raw) => raw.reply_to.as_ref(),
        tl::enums::Message::Empty(_) => return None,
    };
    match reply {
        Some(tl::enums::MessageReplyHeader::Header(reply)) if reply.forum_topic => reply
            .reply_to_top_id
            .or(reply.reply_to_msg_id)
            .filter(|id| *id >= GENERAL_TOPIC),
        _ => None,
    }
}

pub(crate) fn validate_optional_topic(peer_id: i64, topic_id: Option<i32>) -> Result<(), UiError> {
    match topic_id {
        Some(topic_id) => validate_topic(peer_id, topic_id),
        None => Ok(()),
    }
}

pub(crate) fn topic_reply_to(
    topic_id: Option<i32>,
    reply_id: Option<i32>,
) -> Option<tl::enums::InputReplyTo> {
    let topic = topic_id.filter(|id| *id > GENERAL_TOPIC);
    let reply_to_msg_id = reply_id.or(topic)?;
    let tl::enums::InputReplyTo::Message(mut reply) =
        crate::actions::input_reply_to(reply_to_msg_id)
    else {
        unreachable!("input_reply_to constructs InputReplyToMessage")
    };
    reply.top_msg_id = topic.filter(|id| *id != reply_to_msg_id);
    Some(reply.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_new_topic_posts_and_replies_with_distinct_thread_headers() {
        let addressing = |topic, target| match topic_reply_to(topic, target) {
            Some(tl::enums::InputReplyTo::Message(reply)) => {
                Some((reply.reply_to_msg_id, reply.top_msg_id))
            }
            None => None,
            _ => panic!("expected a message reply"),
        };
        assert_eq!(addressing(None, None), None);
        assert_eq!(addressing(Some(GENERAL_TOPIC), None), None);
        assert_eq!(addressing(Some(GENERAL_TOPIC), Some(50)), Some((50, None)));
        assert_eq!(addressing(Some(23), None), Some((23, None)));
        assert_eq!(addressing(Some(23), Some(23)), Some((23, None)));
        assert_eq!(addressing(Some(23), Some(57)), Some((57, Some(23))));
    }

    #[test]
    fn general_history_and_around_queries_stay_in_the_topic() {
        let peer = PeerId::channel(10).unwrap().to_ambient_ref();
        let request = topic_request(&peer, GENERAL_TOPIC, Some(100), None, 50);
        assert_eq!(
            (request.msg_id, request.offset_id, request.add_offset),
            (1, 100, 0)
        );
        let request = topic_request(&peer, 22, None, Some(75), 50);
        assert_eq!(
            (request.msg_id, request.offset_id, request.add_offset),
            (22, 75, -25)
        );
    }

    #[test]
    fn forum_search_distinguishes_general_from_all_topics_and_pages_pins_in_place() {
        use tl::enums::MessagesFilter;
        let peer = PeerId::channel(10).unwrap().to_ambient_ref();
        let general = TopicSearch {
            topic_id: Some(GENERAL_TOPIC),
            query: "чертёж".into(),
            filter: MessagesFilter::InputMessagesFilterEmpty,
            before_id: None,
            limit: 50,
        }
        .request(&peer);
        assert_eq!((general.top_msg_id, general.offset_id), (Some(1), 0));
        assert_eq!(general.q, "чертёж");
        let whole_forum = TopicSearch {
            topic_id: None,
            query: "чертёж".into(),
            filter: MessagesFilter::InputMessagesFilterEmpty,
            before_id: None,
            limit: 50,
        }
        .request(&peer);
        assert_eq!(whole_forum.top_msg_id, None);
        let pins = TopicSearch {
            topic_id: Some(87),
            query: String::new(),
            filter: MessagesFilter::InputMessagesFilterPinned,
            before_id: Some(144),
            limit: 20,
        }
        .request(&peer);
        assert_eq!(
            (pins.top_msg_id, pins.offset_id, pins.limit),
            (Some(87), 144, 20)
        );
        assert!(matches!(
            pins.filter,
            MessagesFilter::InputMessagesFilterPinned
        ));
    }

    #[test]
    fn offline_topic_cache_and_deleted_topic_messages_stay_scoped_to_topic() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = -100555;
        let mut t10 = crate::actions::accepted_pending_row(peer_id, 100, "in topic 10".into(), None);
        t10.id = 100;
        t10.sender_id = Some(1);
        t10.date = 1000;
        t10.topic_id = Some(10);
        let mut t10_deleted =
            crate::actions::accepted_pending_row(peer_id, 101, "deleted in topic 10".into(), None);
        t10_deleted.id = 101;
        t10_deleted.sender_id = Some(1);
        t10_deleted.date = 1001;
        t10_deleted.topic_id = Some(10);
        let mut t20 = crate::actions::accepted_pending_row(peer_id, 102, "in topic 20".into(), None);
        t20.id = 102;
        t20.sender_id = Some(1);
        t20.date = 1002;
        t20.topic_id = Some(20);
        cache::save_messages(&mut conn, &[t10.clone(), t10_deleted, t20]).unwrap();
        conn.execute(
            "UPDATE messages SET deleted = 1 WHERE peer_id = ?1 AND id = 101",
            [peer_id],
        )
        .unwrap();

        let offline = cache::load_topic_messages(&conn, peer_id, 10, None, 50).unwrap();
        assert_eq!(offline.iter().map(|r| r.id).collect::<Vec<_>>(), vec![101, 100]);

        let merged = merge_topic_page_with_deleted(
            &conn,
            peer_id,
            10,
            vec![t10],
            None,
            None,
            Some((100, 100)),
            50,
        )
        .unwrap();
        assert_eq!(merged.iter().map(|r| r.id).collect::<Vec<_>>(), vec![101, 100]);
    }

    #[test]
    fn empty_around_page_does_not_import_unrelated_deletions() {
        let db = crate::store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let rows = merge_topic_page_with_deleted(
            &conn, 42, 7, Vec::new(), Some(900), Some(50), None, 20,
        )
        .unwrap();
        assert!(rows.is_empty());
    }
}
