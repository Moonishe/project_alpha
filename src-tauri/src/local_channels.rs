//! Local channels: follow public `@username` channels without subscribing on
//! Telegram. Channels are stored in SQLite (`local_channels`) and polled with
//! an 800 ms stagger + FLOOD_WAIT abort.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use grammers_client::{InvocationError, tl};
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerInfo};
use serde::Serialize;

use crate::actions::handles_for_action;
use crate::chats;
use crate::error::UiError;
use crate::store::chats::{self as cache, LocalChannelRow};
use crate::tg::{Handles, Telegram};

const SOFT_WARNING_THRESHOLD: usize = 30;
const STAGGER_MS: u64 = 800;
const LOCAL_CHANNEL_LIVE_CAP: usize = 5000;
const LOCAL_HISTORY_LIMIT: usize = 20;

static REFRESH_LOCKS: OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

static FLOOD_DEADLINES: OnceLock<std::sync::Mutex<HashMap<String, Instant>>> = OnceLock::new();

async fn acquire_refresh_lock(slot: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let locks = REFRESH_LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mutex = {
        let mut guard = locks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            guard
                .entry(slot.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    };
    mutex.lock_owned().await
}

pub fn prune_idle_refresh_locks() {
    let Some(locks) = REFRESH_LOCKS.get() else {
        return;
    };
    if let Ok(mut guard) = locks.lock() {
        guard.retain(|_, arc| Arc::strong_count(arc) > 1);
        guard.shrink_to_fit();
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddLocalChannelResult {
    pub channel: LocalChannelRow,
    pub soft_warning: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RefreshLocalChannelsResult {
    pub refreshed: i32,
    pub new_messages: i32,
    pub flood_wait_sec: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChannelStatus {
    pub joined: bool,
    pub can_post: bool,
    pub is_public: bool,
    pub username: Option<String>,
    pub is_local: bool,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Normalizes `@username` or `https://t.me/username` into `username`,
/// rejecting private invite links (`+...`, `joinchat/...`, `c/...`).
pub fn parse_public_username(input: &str) -> Result<String, UiError> {
    let mut s = input.trim();
    if s.is_empty() {
        return Err(UiError::new("INVALID_CHANNEL_LINK", "empty channel username or link"));
    }
    for prefix in [
        "https://t.me/",
        "http://t.me/",
        "t.me/",
        "https://telegram.me/",
        "http://telegram.me/",
        "telegram.me/",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest;
            break;
        }
    }
    s = s.split(['?', '#']).next().unwrap_or(s).trim_end_matches('/');
    if s.starts_with('+') || s.starts_with("joinchat/") || s.starts_with("c/") {
        return Err(UiError::new(
            "PRIVATE_INVITE_UNSUPPORTED",
            "only public @username channels are supported as local channels",
        ));
    }
    let username = s.trim_start_matches('@').trim();
    if username.is_empty()
        || username.contains('/')
        || !username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(UiError::new("INVALID_CHANNEL_LINK", "invalid public channel username"));
    }
    Ok(username.to_owned())
}

pub async fn list_local_channels(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<Vec<LocalChannelRow>, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    chats::with_db(&handles.db, |conn| cache::list_local_channels(conn))
}

async fn resolve_public_channel(
    handles: &Handles,
    username: &str,
) -> Result<(i64, i64, String, String, Option<i64>), UiError> {
    let request = tl::functions::contacts::ResolveUsername {
        username: username.to_owned(),
        referer: None,
    };
    let tl::enums::contacts::ResolvedPeer::Peer(found) = handles.client.invoke(&request).await?;
    let mut peers: Vec<PeerInfo> = found.users.iter().cloned().map(PeerInfo::from).collect();
    peers.extend(found.chats.iter().cloned().map(PeerInfo::from));
    handles
        .session
        .cache_peers(peers)
        .await
        .map_err(UiError::internal)?;

    let channel_id = match found.peer {
        tl::enums::Peer::Channel(c) => c.channel_id,
        _ => {
            return Err(UiError::new(
                "NOT_A_CHANNEL",
                "only public channels can be added as local channels",
            ));
        }
    };
    let ch = found
        .chats
        .iter()
        .find_map(|c| match c {
            tl::enums::Chat::Channel(ch) if ch.id == channel_id && ch.broadcast => Some(ch),
            _ => None,
        })
        .ok_or_else(|| UiError::new("NOT_A_CHANNEL", "expected a public broadcast channel"))?;

    let peer_id = chats::dialog_id(
        PeerId::channel(ch.id).ok_or_else(|| UiError::internal("invalid channel id"))?,
    );
    let access_hash = ch.access_hash.unwrap_or(0);
    let resolved_username = ch
        .username
        .clone()
        .or_else(|| {
            ch.usernames
                .as_ref()
                .and_then(|list| list.iter().find_map(|u| {
                    let tl::enums::Username::Username(u) = u;
                    u.active.then(|| u.username.clone())
                }))
        })
        .unwrap_or_else(|| username.to_owned());
    let photo_id = match &ch.photo {
        tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id),
        tl::enums::ChatPhoto::Empty => None,
    };

    Ok((peer_id, access_hash, resolved_username, ch.title.clone(), photo_id))
}

pub async fn add_local_channel(
    tg: &Telegram,
    slot: Option<&str>,
    username_or_link: &str,
) -> Result<AddLocalChannelResult, UiError> {
    let username = parse_public_username(username_or_link)?;
    let handles = handles_for_action(tg, slot).await?;
    let (peer_id, access_hash, resolved_username, title, photo_id) =
        resolve_public_channel(&handles, &username).await?;

    let row = LocalChannelRow {
        peer_id,
        access_hash,
        username: resolved_username,
        title,
        photo_id,
        last_msg_id: 0,
        unread_count: 0,
        last_text: String::new(),
        last_date: 0,
        added_at: now_unix(),
    };

    let (channel, count) = chats::with_db(&handles.db, |conn| {
        cache::upsert_local_channel(conn, &row)?;
        let list = cache::list_local_channels(conn)?;
        let count = list.len();
        let saved = list
            .into_iter()
            .find(|c| c.peer_id == peer_id)
            .unwrap_or(row.clone());
        Ok((saved, count))
    })?;

    Ok(AddLocalChannelResult {
        channel,
        soft_warning: count > SOFT_WARNING_THRESHOLD,
    })
}

pub async fn remove_local_channel(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    chats::with_db(&handles.db, |conn| cache::remove_local_channel(conn, peer_id))
}

pub async fn mark_local_channel_read(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    chats::with_db(&handles.db, |conn| cache::mark_local_channel_read(conn, peer_id))
}

fn flood_wait_seconds(err: &InvocationError) -> Option<u32> {
    match err {
        InvocationError::Rpc(rpc)
            if matches!(
                rpc.name.as_str(),
                "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" | "SLOWMODE_WAIT"
            ) =>
        {
            Some(rpc.value.unwrap_or(30))
        }
        _ => None,
    }
}

fn is_stale_channel_err(err: &InvocationError) -> bool {
    matches!(
        err,
        InvocationError::Rpc(rpc)
            if matches!(
                rpc.name.as_str(),
                "CHANNEL_INVALID" | "CHANNEL_PRIVATE" | "PEER_ID_INVALID"
            )
    )
}

async fn fetch_channel_history(
    handles: &Handles,
    channel_id: i64,
    access_hash: i64,
    offset_id: i32,
) -> Result<tl::enums::messages::Messages, InvocationError> {
    let request = tl::functions::messages::GetHistory {
        peer: tl::enums::InputPeer::Channel(tl::types::InputPeerChannel {
            channel_id,
            access_hash,
        }),
        offset_id,
        offset_date: 0,
        add_offset: 0,
        limit: LOCAL_HISTORY_LIMIT as i32,
        max_id: 0,
        min_id: 0,
        hash: 0,
    };
    handles.client.invoke(&request).await
}

fn account_refresh_key(slot: &str, self_id: i64) -> String {
    format!("{slot}:{self_id}")
}

pub async fn refresh_local_channels(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<RefreshLocalChannelsResult, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let account_key = account_refresh_key(&handles.slot, handles.self_id);
    let _refresh_guard = acquire_refresh_lock(&account_key).await;
    let deadlines = FLOOD_DEADLINES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    {
        let mut deadlines = deadlines.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        deadlines.retain(|_, until| *until > now);
        if let Some(until) = deadlines.get(account_key.as_str()) {
            let remaining = *until - now;
            let seconds = remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0);
            return Ok(RefreshLocalChannelsResult {
                refreshed: 0,
                new_messages: 0,
                flood_wait_sec: Some(seconds as u32),
            });
        }
    }
    let channels = chats::with_db(&handles.db, |conn| cache::list_local_channels(conn))?;

    let mut refreshed = 0i32;
    let mut new_messages = 0i32;
    let mut flood_wait_sec = None;

    'channels: for (idx, row) in channels.iter().enumerate() {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            break 'channels;
        }
        if idx > 0 {
            tokio::time::sleep(Duration::from_millis(STAGGER_MS)).await;
            if !tg.slot_is_current(&handles.slot, handles.generation) {
                break 'channels;
            }
        }
        let Some(bare) = PeerId::from_bot_api_dialog_id(row.peer_id).and_then(|p| p.bare_id()) else {
            continue;
        };

        let mut active_hash = row.access_hash;
        let mut updated_hash = None;
        let mut resolved_meta: Option<(String, Option<i64>)> = None;

        let res = match fetch_channel_history(&handles, bare, active_hash, 0).await {
            Ok(m) => Ok(m),
            Err(err) if is_stale_channel_err(&err) => {
                match resolve_public_channel(&handles, &row.username).await {
                    Ok((resolved_id, _, _, _, _)) if resolved_id != row.peer_id => {
                        tracing::warn!(peer_id = row.peer_id, resolved_id, "channel username reassigned");
                        continue;
                    }
                    Ok((_, new_hash, _, new_title, new_photo_id)) => {
                        active_hash = new_hash;
                        updated_hash = Some(new_hash);
                        resolved_meta = Some((new_title, new_photo_id));
                        fetch_channel_history(&handles, bare, active_hash, 0).await
                    }
                    Err(e) => {
                        if let Some(wait) = e.wait_seconds {
                            flood_wait_sec = Some(wait);
                            break;
                        }
                        continue;
                    }
                }
            }
            Err(err) => Err(err),
        };

        let messages_enum = match res {
            Ok(m) => m,
            Err(err) => {
                if let Some(wait) = flood_wait_seconds(&err) {
                    flood_wait_sec = Some(wait);
                    break;
                }
                tracing::warn!(peer_id = row.peer_id, "local channel refresh failed: {err}");
                continue;
            }
        };

        let (users, raw_chats, raw_messages) = match messages_enum {
            tl::enums::messages::Messages::Messages(m) => (m.users, m.chats, m.messages),
            tl::enums::messages::Messages::Slice(m) => (m.users, m.chats, m.messages),
            tl::enums::messages::Messages::ChannelMessages(m) => (m.users, m.chats, m.messages),
            tl::enums::messages::Messages::NotModified(_) => continue,
        };

        let channel_meta = raw_chats
            .iter()
            .find_map(|c| match c {
                tl::enums::Chat::Channel(ch) if ch.id == bare => {
                    let photo_id = match &ch.photo {
                        tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id),
                        tl::enums::ChatPhoto::Empty => None,
                    };
                    Some((ch.title.clone(), photo_id))
                }
                _ => None,
            })
            .or(resolved_meta);

        chats::cache_raw_peers(&handles, &users, &raw_chats).await;
        let peers = chats::peer_lookup_maps(&users, &raw_chats);
        let mut rows: Vec<cache::MessageRow> = raw_messages
            .iter()
            .filter_map(|m| chats::raw_message_row(m, row.peer_id, &peers))
            .collect();

        // Use raw IDs for pagination: not every TL message becomes a cache row.
        const MAX_CATCHUP_PAGES: usize = 15;
        const MAX_CATCHUP_SECS: u64 = 30;
        let catchup_start = Instant::now();
        let mut pages = 0usize;
        let head_max = raw_messages.iter().map(|m| m.id()).max();
        let mut oldest = raw_messages.iter().map(|m| m.id()).min();
        let mut raw_seen_ids: std::collections::HashSet<i32> =
            raw_messages.iter().map(|m| m.id()).collect();
        let mut contiguous_floor: Option<i32> = if raw_messages.len() < LOCAL_HISTORY_LIMIT {
            Some(1)
        } else {
            oldest
        };
        let mut jumped_gap = false;
        let (prev_head, prev_floor) = if row.last_msg_id > 0 {
            let (h, f) = chats::with_db(&handles.db, |conn| {
                cache::get_local_channel_catchup(conn, row.peer_id)
            })?;
            if h > 0 && f > row.last_msg_id && f <= h {
                (h, f)
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        let mut bridged_prev = prev_head == 0;
        if row.last_msg_id > 0 && oldest.is_some_and(|id| id > row.last_msg_id) {
            if !bridged_prev && oldest.is_some_and(|id| id <= prev_head) {
                bridged_prev = true;
                if oldest.is_some_and(|id| prev_floor < id) {
                    oldest = Some(prev_floor);
                    jumped_gap = true;
                }
            }
            let min_above_watermark: Option<i32> = chats::with_db(&handles.db, |conn| {
                conn.prepare_cached(
                    "SELECT MIN(id) FROM messages WHERE peer_id = ?1 AND id > ?2",
                )?
                .query_row(rusqlite::params![row.peer_id, row.last_msg_id], |r| r.get(0))
            })?;
            if let Some(m) = min_above_watermark {
                let cur_oldest = oldest.unwrap();
                if m > row.last_msg_id && m < cur_oldest {
                    // Only jump over [m, cur_oldest) when every message ID in that
                    // span is provably already cached; sparse rows from replies/around
                    // fetches must not skip unfetched posts and corrupt the watermark.
                    let cached_span: i64 = chats::with_db(&handles.db, |conn| {
                        conn.prepare_cached(
                            "SELECT COUNT(*) FROM messages WHERE peer_id = ?1 AND id >= ?2 AND id < ?3",
                        )?
                        .query_row(rusqlite::params![row.peer_id, m, cur_oldest], |r| r.get(0))
                    })?;
                    if cached_span == i64::from(cur_oldest - m) {
                        oldest = Some(m);
                        jumped_gap = true;
                        if !bridged_prev && m <= prev_head {
                            bridged_prev = true;
                            if prev_floor < m {
                                oldest = Some(prev_floor);
                            }
                        }
                    }
                }
            }
        }
        while pages < MAX_CATCHUP_PAGES
            && catchup_start.elapsed() < Duration::from_secs(MAX_CATCHUP_SECS)
        {
            let Some(offset) = oldest.filter(|&id| row.last_msg_id > 0 && id > row.last_msg_id) else {
                break;
            };
            pages += 1;
            tokio::time::sleep(Duration::from_millis(STAGGER_MS)).await;
            let page = match fetch_channel_history(&handles, bare, active_hash, offset).await {
                Ok(page) => page,
                Err(err) => {
                    if let Some(wait) = flood_wait_seconds(&err) {
                        flood_wait_sec = Some(wait);
                    } else {
                        tracing::warn!(peer_id = row.peer_id, "local channel catch-up failed: {err}");
                    }
                    // Keep pages already collected; save with gap_closed = false below.
                    break;
                }
            };
            let (users, chats, messages) = match page {
                tl::enums::messages::Messages::Messages(m) => (m.users, m.chats, m.messages),
                tl::enums::messages::Messages::Slice(m) => (m.users, m.chats, m.messages),
                tl::enums::messages::Messages::ChannelMessages(m) => (m.users, m.chats, m.messages),
                tl::enums::messages::Messages::NotModified(_) => break,
            };
            let page_oldest = messages.iter().map(|m| m.id()).min();
            if page_oldest.is_some_and(|id| id >= offset) {
                tracing::warn!(peer_id = row.peer_id, offset, "history cursor did not advance");
                break;
            }
            raw_seen_ids.extend(messages.iter().map(|m| m.id()));
            if !jumped_gap {
                if messages.len() < LOCAL_HISTORY_LIMIT {
                    contiguous_floor = Some(1);
                } else if let Some(p_min) = page_oldest {
                    contiguous_floor = Some(contiguous_floor.map_or(p_min, |cur| cur.min(p_min)));
                }
            }
            oldest = page_oldest;
            if !bridged_prev && oldest.is_some_and(|id| id <= prev_head) {
                bridged_prev = true;
                if oldest.is_some_and(|id| prev_floor < id) {
                    oldest = Some(prev_floor);
                    jumped_gap = true;
                }
            }
            chats::cache_raw_peers(&handles, &users, &chats).await;
            let peers = chats::peer_lookup_maps(&users, &chats);
            rows.extend(messages.iter()
                .filter(|m| m.id() > row.last_msg_id && m.id() < offset)
                .filter_map(|m| chats::raw_message_row(m, row.peer_id, &peers)));
        }

        let msg_ids: Vec<i32> = rows.iter().map(|m| m.id).collect();
        let newest = rows.iter().max_by_key(|m| m.id);
        let last_text = newest
            .map(|m| {
                if m.text.is_empty() {
                    m.kind.clone()
                } else {
                    m.text.clone()
                }
            })
            .unwrap_or_default();
        let last_date = newest.map_or(row.last_date, |m| m.date);

        let gap_closed = row.last_msg_id == 0 || oldest.is_none_or(|id| id <= row.last_msg_id);
        let next_catchup = if gap_closed {
            Some((0, 0))
        } else if bridged_prev {
            match (head_max, oldest) {
                (Some(h), Some(f)) if f > row.last_msg_id => Some((h.max(prev_head), f)),
                _ => None,
            }
        } else {
            None
        };

        if !tg.slot_is_current(&handles.slot, handles.generation) {
            break 'channels;
        }
        let save_deleted = tg.settings.privacy_for(&handles.slot).save_deleted;
        let reconcile_ts = now_unix();
        let unread_delta = chats::with_db(&handles.db, |conn| {
            let tx = conn.transaction()?;
            let delta = cache::update_local_channel_sync_in_tx(
                &tx,
                row.peer_id,
                updated_hash,
                channel_meta
                    .as_ref()
                    .map(|(title, photo_id)| (title.as_str(), *photo_id)),
                &msg_ids,
                &last_text,
                last_date,
                gap_closed,
            )?;
            if let Some((ch_head, ch_floor)) = next_catchup {
                cache::set_local_channel_catchup(&tx, row.peer_id, ch_head, ch_floor)?;
            }
            cache::save_messages_inner(&tx, &rows)?;
            if let Some(min_confirmed) = contiguous_floor {
                cache::reconcile_local_channel_deleted_in_tx(
                    &tx,
                    row.peer_id,
                    min_confirmed,
                    &raw_seen_ids,
                    save_deleted,
                    reconcile_ts,
                )?;
            }
            if gap_closed {
                cache::trim_live_messages(&tx, row.peer_id, LOCAL_CHANNEL_LIVE_CAP)?;
            } else {
                // Bound live cache even when catch-up did not close the gap so hot channels
                // cannot grow the messages table without limit; watermark stays unchanged.
                cache::trim_live_messages(&tx, row.peer_id, LOCAL_CHANNEL_LIVE_CAP * 4)?;
            }
            tx.commit()?;
            Ok(delta)
        })?;

        refreshed += 1;
        new_messages += unread_delta;
        if flood_wait_sec.is_some() {
            break 'channels;
        }
    }

    if let Some(wait) = flood_wait_sec {
        deadlines.lock().unwrap_or_else(|p| p.into_inner()).insert(
            account_key,
            Instant::now() + Duration::from_secs(u64::from(wait)),
        );
    }
    Ok(RefreshLocalChannelsResult {
        refreshed,
        new_messages,
        flood_wait_sec,
    })
}

pub async fn channel_status(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<ChannelStatus, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    channel_status_with_handles(&handles, peer_id).await
}

async fn channel_status_with_handles(
    handles: &Handles,
    peer_id: i64,
) -> Result<ChannelStatus, UiError> {
    let is_local = chats::with_db(&handles.db, |conn| {
        Ok(cache::list_local_channels(conn)?
            .into_iter()
            .any(|c| c.peer_id == peer_id))
    })?;

    let peer_ref = chats::resolve_peer(handles, peer_id).await?;
    let peer = handles.client.resolve_peer(peer_ref).await?;

    match peer {
        grammers_client::peer::Peer::Channel(ch) => {
            let raw = &ch.raw;
            let username = raw.username.clone().or_else(|| {
                raw.usernames.as_ref().and_then(|list| {
                    list.iter().find_map(|u| {
                        let tl::enums::Username::Username(u) = u;
                        u.active.then(|| u.username.clone())
                    })
                })
            });
            let joined = !raw.left;
            let text_banned = |rights: &tl::enums::ChatBannedRights| {
                let tl::enums::ChatBannedRights::Rights(r) = rights;
                (r.until_date == 0 || i64::from(r.until_date) > now_unix())
                    && (r.view_messages || r.send_messages || r.send_plain)
            };
            let can_post = raw.creator || if raw.broadcast {
                raw.admin_rights.as_ref().is_some_and(|r| {
                    let tl::enums::ChatAdminRights::Rights(r) = r;
                    r.post_messages
                })
            } else {
                (!raw.left || !raw.join_to_send)
                    && (raw.admin_rights.is_some()
                        || (!raw.gigagroup
                            && !raw.banned_rights.as_ref().is_some_and(text_banned)
                            && !raw.default_banned_rights.as_ref().is_some_and(text_banned)))
            };
            Ok(ChannelStatus {
                joined,
                can_post,
                is_public: username.is_some(),
                username,
                is_local,
            })
        }
        _ => Ok(ChannelStatus {
            joined: true,
            can_post: true,
            is_public: false,
            username: None,
            is_local,
        }),
    }
}

pub async fn join_channel(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<ChannelStatus, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer_ref = chats::resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::channels::JoinChannel {
        channel: (&peer_ref).into(),
    };
    let _ = handles.client.invoke(&request).await?;
    if let Err(err) = chats::with_db(&handles.db, |conn| cache::remove_local_channel(conn, peer_id)) {
        tracing::warn!(
            slot = %handles.slot,
            peer_id,
            "joined channel on Telegram, but removing local_channels entry failed: {}",
            err.message
        );
    }
    channel_status_with_handles(&handles, peer_id).await
}

#[cfg(test)]
mod tests {
    use super::parse_public_username;

    #[test]
    fn parses_public_usernames_and_links() {
        assert_eq!(parse_public_username("@durov").unwrap(), "durov");
        assert_eq!(parse_public_username("https://t.me/durov").unwrap(), "durov");
        assert_eq!(parse_public_username("t.me/durov/123?single").err().map(|e| e.code), Some("INVALID_CHANNEL_LINK".into()));
        assert_eq!(parse_public_username("t.me/durov?start=1").unwrap(), "durov");
        assert_eq!(
            parse_public_username("https://t.me/+AbCdEfGh").unwrap_err().code,
            "PRIVATE_INVITE_UNSUPPORTED"
        );
        assert_eq!(
            parse_public_username("https://t.me/joinchat/AbCd").unwrap_err().code,
            "PRIVATE_INVITE_UNSUPPORTED"
        );
    }

    #[tokio::test]
    async fn refresh_lock_serializes_same_slot_updates() {
        use crate::store;
        use crate::store::chats::{self as cache, LocalChannelRow};
        use std::sync::Arc;

        let db = store::open(":memory:").unwrap();
        let peer_id = -100999888777i64;
        {
            let conn = db.lock().unwrap();
            cache::upsert_local_channel(
                &conn,
                &LocalChannelRow {
                    peer_id,
                    access_hash: 1,
                    username: "chan".into(),
                    title: "Chan".into(),
                    photo_id: None,
                    last_msg_id: 10,
                    unread_count: 0,
                    last_text: "seed".into(),
                    last_date: 100,
                    added_at: 1,
                },
            )
            .unwrap();
        }

        let db1 = Arc::clone(&db);
        let db2 = Arc::clone(&db);
        let t1 = tokio::spawn(async move {
            let _guard = super::acquire_refresh_lock("slot-test").await;
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let conn = db1.lock().unwrap();
            cache::update_local_channel_sync_in_tx(
                &conn,
                peer_id,
                None,
                None,
                &[11, 12],
                "m12",
                200,
                true,
            )
            .unwrap()
        });
        let t2 = tokio::spawn(async move {
            let _guard = super::acquire_refresh_lock("slot-test").await;
            let conn = db2.lock().unwrap();
            cache::update_local_channel_sync_in_tx(
                &conn,
                peer_id,
                None,
                None,
                &[11, 12],
                "m12",
                200,
                true,
            )
            .unwrap()
        });

        let (d1, d2) = tokio::join!(t1, t2);
        assert_eq!(d1.unwrap() + d2.unwrap(), 2);
        let conn = db.lock().unwrap();
        let row = cache::list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.unread_count, 2);
        assert_eq!(row.last_msg_id, 12);
    }

    #[test]
    fn local_channel_catchup_cursor_persists_and_resets() {
        use crate::store;
        use crate::store::chats::{self as cache, LocalChannelRow};

        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let peer_id = -100777666555i64;
        cache::upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id,
                access_hash: 42,
                username: "catchup".into(),
                title: "Catchup".into(),
                photo_id: None,
                last_msg_id: 1,
                unread_count: 0,
                last_text: String::new(),
                last_date: 100,
                added_at: 100,
            },
        )
        .unwrap();
        assert_eq!(cache::get_local_channel_catchup(&conn, peer_id).unwrap(), (0, 0));
        cache::set_local_channel_catchup(&conn, peer_id, 400, 81).unwrap();
        assert_eq!(cache::get_local_channel_catchup(&conn, peer_id).unwrap(), (400, 81));
        cache::set_local_channel_catchup(&conn, peer_id, 0, 0).unwrap();
        assert_eq!(cache::get_local_channel_catchup(&conn, peer_id).unwrap(), (0, 0));
    }

    #[test]
    fn account_refresh_key_isolates_different_accounts_in_same_slot() {
        let k1 = super::account_refresh_key("slot-1", 1001);
        let k2 = super::account_refresh_key("slot-1", 2002);
        assert_ne!(k1, k2);
        assert_eq!(k1, super::account_refresh_key("slot-1", 1001));
    }
}
