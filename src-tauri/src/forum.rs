//! Forum topics use the supergroup's peer ID and a separate topic root ID.

use std::collections::HashMap;

use grammers_client::tl;
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::actions::handles_for_action;
#[cfg(test)]
use crate::chats::with_db;
use crate::chats::{
    cache_raw_peers, message_row, peer_lookup_maps, raw_message_row, resolve_peer, with_db_async,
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
                let preview = match message.entities.as_deref() {
                    Some(raw_entities) => {
                        let ents = crate::chats::entities(raw_entities);
                        cache::mask_spoiler_text(&message.message, &ents)
                    }
                    None => message.message,
                };
                Some((message.id, (message.date, preview)))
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
    offset_date: Option<i32>,
) -> tl::functions::messages::GetReplies {
    let limit = limit.clamp(1, 100);
    tl::functions::messages::GetReplies {
        peer: peer.into(),
        msg_id: topic_id,
        offset_id: around_id.or(before_id).unwrap_or_default(),
        offset_date: offset_date.unwrap_or_default(),
        add_offset: around_id.or(offset_date).map_or(0, |_| -(limit / 2).max(1)),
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
    fetched: Vec<MessageRow>,
    before_id: Option<i32>,
    around_id: Option<i32>,
    fetched_range: Option<(i32, i32)>,
    limit: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    let limit = limit.clamp(1, 100);
    if let Some(anchor) = around_id {
        let Some((lo, hi)) = fetched_range else {
            // An empty response cannot establish a range. Only the exact
            // retained anchor may be returned, never unrelated cached rows.
            return cache::load_deleted_topic_messages(
                conn,
                peer_id,
                topic_id,
                anchor,
                anchor.checked_add(1),
            );
        };
        return cache::load_topic_window(
            conn,
            peer_id,
            topic_id,
            anchor,
            limit,
            Some((&fetched, lo, hi)),
        );
    }
    let mut rows = crate::chats::stored_history_rows(conn, &fetched)?;
    rows.retain(|row| row.peer_id == peer_id && row.topic_id.unwrap_or(GENERAL_TOPIC) == topic_id);
    let min_id = fetched_range.map_or(1, |(lo, _)| lo);
    let deleted = cache::load_deleted_topic_messages(conn, peer_id, topic_id, min_id, before_id)?;
    let mut seen: std::collections::HashSet<i32> = rows.iter().map(|row| row.id).collect();
    rows.extend(deleted.into_iter().filter(|row| seen.insert(row.id)));
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.id));
    rows.truncate(limit);
    Ok(rows)
}

fn topic_history_cursor(
    rows: &[MessageRow],
    server_floor: Option<i32>,
    limit: usize,
) -> Option<i32> {
    // A dense retained archive can push the server's oldest message off the
    // visible page. Resume from what was shown, or from the raw server floor
    // when filtering suppressed some (or all) of the page.
    if rows.len() >= limit {
        rows.last().map(|row| row.id)
    } else {
        server_floor.or_else(|| rows.last().map(|row| row.id))
    }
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

    cache::load_topic_window(conn, peer_id, topic_id, anchor, limit, None)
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
    offset_date: Option<i32>,
) -> Result<ForumHistoryPage, UiError> {
    crate::commands::ensure_main_window(&window)?;
    validate_topic(peer_id, topic_id)?;
    crate::chats::validate_history_date(offset_date, before_id.is_some() || around_id.is_some())?;
    let handles = handles_for_action(&tg, Some(&slot)).await?;
    let peer = match resolve_peer(&handles, peer_id).await {
        Ok(peer) => peer,
        // Date jumps need a date-specific cache lookup in the caller. A head
        // page here would hide the error and report a false empty day.
        Err(err) if offset_date.is_some() => return Err(err),
        Err(err) => {
            let max_rows = limit.clamp(1, 100) as usize;
            let cached = with_db_async(&handles.db, move |conn| {
                load_cached_topic_page(conn, peer_id, topic_id, before_id, around_id, max_rows)
            })
            .await?;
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
    let request = topic_request(&peer, topic_id, before_id, around_id, limit, offset_date);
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
        Err(err) if offset_date.is_some() => return Err(err.into()),
        Err(err) => {
            let max_rows = limit.clamp(1, 100) as usize;
            let cached = with_db_async(&handles.db, move |conn| {
                load_cached_topic_page(conn, peer_id, topic_id, before_id, around_id, max_rows)
            })
            .await?;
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
        if id <= 0 || (around_id.is_none() && before_id.is_some_and(|before| id >= before)) {
            continue;
        }
        let source = match message {
            tl::enums::Message::Message(m) => Some(&m.peer_id),
            tl::enums::Message::Service(m) => Some(&m.peer_id),
            tl::enums::Message::Empty(m) => m.peer_id.as_ref(),
        };
        if source.is_some_and(|source| crate::chats::raw_peer_dialog_id(source) != peer_id) {
            continue;
        }
        next_before_id = Some(next_before_id.map_or(id, |next| next.min(id)));
        fetched_range = Some(fetched_range.map_or((id, id), |(lo, hi)| (lo.min(id), hi.max(id))));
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
    let max_rows = limit.clamp(1, 100) as usize;
    let rows = with_db_async(&handles.db, move |conn| {
        if !rows.is_empty() {
            cache::save_messages(conn, &rows)?;
        }
        let around_id = if let Some(start) = offset_date {
            let Some(anchor) = crate::chats::date_window_anchor(&rows, start) else {
                return Ok(Vec::new());
            };
            Some(anchor)
        } else {
            around_id
        };
        merge_topic_page_with_deleted(
            conn,
            peer_id,
            topic_id,
            rows,
            before_id,
            around_id,
            fetched_range,
            max_rows,
        )
    })
    .await?;
    next_before_id = topic_history_cursor(&rows, next_before_id, limit.clamp(1, 100) as usize);
    Ok(ForumHistoryPage {
        messages: rows,
        next_before_id,
    })
}

/// Resolve only for an allowed receipt. A lookup may yield to a privacy
/// change, removal of an exception, or logout before the RPC is sent.
#[cfg_attr(not(test), allow(dead_code))]
async fn topic_read_peer<P>(
    allowed: impl Fn() -> Result<bool, UiError>,
    resolve: impl std::future::Future<Output = Result<P, UiError>>,
) -> Result<Option<P>, UiError> {
    if !allowed()? {
        return Ok(None);
    }
    let peer = resolve.await?;
    Ok(allowed()?.then_some(peer))
}

pub async fn mark_topic_read(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    topic_id: i32,
    max_id: i32,
) -> Result<(), UiError> {
    validate_topic(peer_id, topic_id)?;
    if max_id < topic_id {
        return Ok(());
    }
    let handles = handles_for_action(tg, slot).await?;
    let allow_now = |exception: bool| -> Result<bool, UiError> {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let profile = tg.settings.privacy_for(&handles.slot);
        Ok(crate::chats::send_read_profile(
            &profile, peer_id, exception,
        ))
    };
    let exception = with_db_async(&handles.db, move |conn| {
        cache::ghost_exception(conn, peer_id)
    })
    .await?;
    if !allow_now(exception)? {
        return Ok(());
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    let exception_after = with_db_async(&handles.db, move |conn| {
        cache::ghost_exception(conn, peer_id)
    })
    .await?;
    if allow_now(exception_after)? {
        handles
            .client
            .invoke(&tl::functions::messages::ReadDiscussion {
                peer: (&peer).into(),
                msg_id: topic_id,
                read_max_id: max_id,
            })
            .await?;
        crate::actions::schedule_send_offline(tg, &handles);
    }
    Ok(())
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
    mark_topic_read(&tg, Some(&slot), peer_id, topic_id, max_id).await?;
    crate::windows_notify::clear_chat_up_to(&slot, peer_id, Some(topic_id), max_id);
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

    #[tokio::test]
    async fn topic_reads_recheck_privacy_and_exceptions_after_resolution() {
        use crate::settings::AccountPrivacyProfile;
        use std::cell::Cell;

        let db = crate::store::open(":memory:").unwrap();
        let peer_id = -1_000_000_000_012;
        let ghost = Cell::new(false);
        let allowed = || {
            let exception = with_db(&db, |conn| cache::ghost_exception(conn, peer_id))?;
            let profile = AccountPrivacyProfile {
                ghost_read: ghost.get(),
                ..Default::default()
            };
            Ok(crate::chats::send_read_profile(
                &profile, peer_id, exception,
            ))
        };
        let result = topic_read_peer(allowed, async {
            ghost.set(true);
            Ok(peer_id)
        })
        .await
        .unwrap();
        assert_eq!(result, None);
        let result = topic_read_peer::<i64>(allowed, async {
            panic!("hidden reads should skip peer lookup")
        })
        .await
        .unwrap();
        assert_eq!(result, None);

        cache::set_ghost_exception(&mut db.lock().unwrap(), peer_id, true).unwrap();
        assert_eq!(
            topic_read_peer(allowed, async { Ok(peer_id) })
                .await
                .unwrap(),
            Some(peer_id)
        );
        let result = topic_read_peer(allowed, async {
            cache::set_ghost_exception(&mut db.lock().unwrap(), peer_id, false).unwrap();
            Ok(peer_id)
        })
        .await
        .unwrap();
        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn topic_reads_fail_closed_when_recheck_fails() {
        let current = std::cell::Cell::new(true);
        let result = topic_read_peer(
            || {
                current
                    .get()
                    .then_some(true)
                    .ok_or_else(|| UiError::new("ACCOUNT_GONE", "gone"))
            },
            async {
                current.set(false);
                Ok(1)
            },
        )
        .await
        .unwrap_err();
        assert_eq!(result.code, "ACCOUNT_GONE");
    }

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
        let request = topic_request(&peer, GENERAL_TOPIC, Some(100), None, 50, None);
        assert_eq!(
            (request.msg_id, request.offset_id, request.add_offset),
            (1, 100, 0)
        );
        let request = topic_request(&peer, 22, None, Some(75), 50, None);
        assert_eq!(
            (request.msg_id, request.offset_id, request.add_offset),
            (22, 75, -25)
        );
    }

    #[test]
    fn jump_date_requests_stay_in_general_and_named_topics() {
        let peer = PeerId::channel(10).unwrap().to_ambient_ref();
        for topic in [GENERAL_TOPIC, 22] {
            let request = topic_request(&peer, topic, None, None, 50, Some(1_700_000_000));
            assert_eq!(request.msg_id, topic);
            assert_eq!((request.offset_id, request.offset_date), (0, 1_700_000_000));
            assert_eq!((request.add_offset, request.limit), (-25, 50));
        }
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
        let mut t10 =
            crate::actions::accepted_pending_row(peer_id, 100, "in topic 10".into(), None);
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
        let mut t20 =
            crate::actions::accepted_pending_row(peer_id, 102, "in topic 20".into(), None);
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
        assert_eq!(
            offline.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![101, 100]
        );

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
        assert_eq!(
            merged.iter().map(|r| r.id).collect::<Vec<_>>(),
            vec![101, 100]
        );
    }

    #[test]
    fn history_delivery_topic_returns_canonical_rows_only_once() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer = cache::CHANNEL_ID_CEILING - 12;
        let make = |id, text: &str| {
            let mut row =
                crate::actions::accepted_pending_row(peer, i64::from(id), text.into(), None);
            row.id = id;
            row.topic_id = Some(10);
            row
        };
        let mut newest = make(5, "latest");
        newest.edit_date = Some(200);
        newest.edited = true;
        let mut kept = make(3, "kept");
        kept.deleted = true;
        kept.deleted_at = Some(100);
        cache::save_messages(&mut conn, &[newest, kept]).unwrap();
        cache::delete_messages(&mut conn, false, Some(peer), &[4]).unwrap();
        let stale = vec![
            make(5, "old"),
            make(5, "old"),
            make(4, "gone"),
            make(3, "old"),
        ];
        cache::save_messages(&mut conn, &stale).unwrap();
        let rows =
            merge_topic_page_with_deleted(&conn, peer, 10, stale, None, None, Some((3, 5)), 50)
                .unwrap();
        assert_eq!(rows.iter().map(|m| m.id).collect::<Vec<_>>(), vec![5, 3]);
        assert_eq!(rows[0].text, "latest");
        assert!(rows[1].deleted);
        assert_eq!(rows[1].text, "kept");
    }

    fn topic_archive(conn: &mut rusqlite::Connection) -> Vec<MessageRow> {
        let peer = cache::CHANNEL_ID_CEILING - 21;
        let rows: Vec<_> = (10..=220)
            .map(|id| {
                let mut row =
                    crate::actions::accepted_pending_row(peer, i64::from(id), id.to_string(), None);
                row.id = id;
                row.topic_id = Some(10);
                row.deleted = (11..220).contains(&id);
                row.deleted_at = row.deleted.then_some(100);
                row
            })
            .collect();
        cache::save_messages(conn, &rows).unwrap();
        vec![rows.last().unwrap().clone(), rows[0].clone()]
    }

    #[test]
    fn delivery_topic_page_keeps_large_retained_ranges_reachable() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let live = topic_archive(&mut conn);
        let mut before = None;
        let mut seen = Vec::new();
        for _ in 0..20 {
            let fetched: Vec<_> = live
                .iter()
                .filter(|m| before.is_none_or(|b| m.id < b))
                .cloned()
                .collect();
            let range = fetched
                .first()
                .map(|hi| (fetched.last().unwrap().id, hi.id));
            let rows = merge_topic_page_with_deleted(
                &conn,
                live[0].peer_id,
                10,
                fetched,
                before,
                None,
                range,
                17,
            )
            .unwrap();
            assert!(rows.len() <= 17, "page returned {} messages", rows.len());
            seen.extend(rows.iter().map(|m| m.id));
            before = topic_history_cursor(&rows, range.map(|(lo, _)| lo), 17);
            if before.is_none() {
                break;
            }
        }
        assert_eq!(seen, (10..=220).rev().collect::<Vec<_>>());
    }

    #[test]
    fn delivery_topic_quote_centers_the_retained_anchor_in_a_large_gap() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let live = topic_archive(&mut conn);
        let peer = live[0].peer_id;
        let rows = merge_topic_page_with_deleted(
            &conn,
            peer,
            10,
            live,
            None,
            Some(90),
            Some((10, 220)),
            5,
        )
        .unwrap();
        assert_eq!(
            rows.iter().map(|m| m.id).collect::<Vec<_>>(),
            [92, 91, 90, 89, 88]
        );
        let offline = load_cached_topic_page(&conn, peer, 10, None, Some(90), 5).unwrap();
        assert_eq!(
            offline.iter().map(|m| m.id).collect::<Vec<_>>(),
            [92, 91, 90, 89, 88]
        );
        assert!(
            load_cached_topic_page(&conn, peer, 20, None, Some(90), 5)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn empty_around_page_does_not_import_unrelated_deletions() {
        let db = crate::store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let rows =
            merge_topic_page_with_deleted(&conn, 42, 7, Vec::new(), Some(900), Some(50), None, 20)
                .unwrap();
        assert!(rows.is_empty());
    }

    #[test]
    fn topic_page_masks_spoiler_entities_in_preview() {
        let peer = tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 10 });
        let make_msg = |id: i32,
                        text: &str,
                        entities: Option<Vec<tl::enums::MessageEntity>>| {
            tl::enums::Message::Message(tl::types::Message {
                out: false,
                mentioned: false,
                media_unread: false,
                silent: false,
                post: false,
                from_scheduled: false,
                legacy: false,
                edit_hide: false,
                pinned: false,
                noforwards: false,
                invert_media: false,
                offline: false,
                video_processing_pending: false,
                paid_suggested_post_stars: false,
                paid_suggested_post_ton: false,
                guestchat_via_from: None,
                id,
                from_id: None,
                from_boosts_applied: None,
                from_rank: None,
                peer_id: peer.clone(),
                saved_peer_id: None,
                fwd_from: None,
                via_bot_id: None,
                via_business_bot_id: None,
                reply_to: None,
                date: 1_700_000_000 + id,
                message: text.to_owned(),
                media: None,
                reply_markup: None,
                entities,
                views: None,
                forwards: None,
                replies: None,
                edit_date: None,
                post_author: None,
                grouped_id: None,
                reactions: None,
                restriction_reason: None,
                ttl_period: None,
                quick_reply_shortcut_id: None,
                effect: None,
                factcheck: None,
                report_delivery_until_date: None,
                paid_message_stars: None,
                suggested_post: None,
                schedule_repeat_period: None,
                summary_from_language: None,
                rich_message: None,
            })
        };
        let make_topic = |id: i32, title: &str, top_message: i32| {
            tl::enums::ForumTopic::Topic(tl::types::ForumTopic {
                my: false,
                closed: false,
                pinned: false,
                short: false,
                hidden: false,
                title_missing: false,
                id,
                date: 1_700_000_000,
                peer: peer.clone(),
                title: title.to_owned(),
                icon_color: 0,
                icon_emoji_id: None,
                top_message,
                read_inbox_max_id: 0,
                read_outbox_max_id: 0,
                unread_count: 0,
                unread_mentions_count: 0,
                unread_reactions_count: 0,
                unread_poll_votes_count: 0,
                from_id: peer.clone(),
                notify_settings: tl::enums::PeerNotifySettings::Settings(
                    tl::types::PeerNotifySettings {
                        show_previews: None,
                        silent: None,
                        mute_until: None,
                        ios_sound: None,
                        android_sound: None,
                        other_sound: None,
                        stories_muted: None,
                        stories_hide_sender: None,
                        stories_ios_sound: None,
                        stories_android_sound: None,
                        stories_other_sound: None,
                    },
                ),
                draft: None,
            })
        };
        let raw = tl::types::messages::ForumTopics {
            order_by_create_date: false,
            count: 2,
            topics: vec![make_topic(10, "Spoilers", 101), make_topic(20, "Plain", 201)],
            messages: vec![
                make_msg(
                    101,
                    "Ending: Darth is father",
                    Some(vec![tl::enums::MessageEntity::Spoiler(
                        tl::types::MessageEntitySpoiler {
                            offset: 8,
                            length: 15,
                        },
                    )]),
                ),
                make_msg(201, "Regular topic preview", None),
            ],
            chats: Vec::new(),
            users: Vec::new(),
            pts: 1,
        };

        let page = topic_page(raw, ForumCursor::default());
        assert_eq!(page.topics.len(), 2);
        assert_eq!(page.topics[0].preview, "Ending: ••••• •• ••••••");
        assert_eq!(page.topics[1].preview, "Regular topic preview");
    }
}
