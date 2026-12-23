//! Local channels: follow public `@username` channels without subscribing on
//! Telegram. Channels are stored in SQLite (`local_channels`) and polled with
//! an 800 ms stagger + FLOOD_WAIT abort.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use grammers_client::{InvocationError, tl};
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerInfo};
use parking_lot::Mutex as SyncMutex;
use rustc_hash::FxHashMap;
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

static REFRESH_LOCKS: OnceLock<SyncMutex<FxHashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

static FLOOD_DEADLINES: OnceLock<SyncMutex<FxHashMap<String, Instant>>> = OnceLock::new();

async fn acquire_refresh_lock(slot: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let locks = REFRESH_LOCKS.get_or_init(|| SyncMutex::new(FxHashMap::default()));
    let mutex = {
        let mut guard = locks.lock();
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
    let mut guard = locks.lock();
    guard.retain(|_, arc| Arc::strong_count(arc) > 1);
    guard.shrink_to_fit();
}

/// Clears per-slot cooldown state on logout or account replacement. Idle lock
/// entries can also be discarded immediately; active requests keep their Arc
/// and are left for the normal idle-lock pruning pass.
pub(crate) fn forget_slot(slot: &str) {
    if let Some(deadlines) = FLOOD_DEADLINES.get() {
        deadlines
            .lock()
            .retain(|key, _| !key.rsplit_once(':').is_some_and(|(key_slot, _)| key_slot == slot));
    }
    if let Some(locks) = REFRESH_LOCKS.get() {
        locks.lock().retain(|key, lock| {
            !key.rsplit_once(':').is_some_and(|(key_slot, _)| key_slot == slot)
                || Arc::strong_count(lock) > 1
        });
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
    chats::with_db_async(&handles.db, |conn| cache::list_local_channels(conn)).await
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
    expected_peer_id: Option<i64>,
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
        subscription_id: String::new(),
        read_through_id: 0,
    };

    save_resolved_channel(&handles.db, row, expected_peer_id).await
}

async fn save_resolved_channel(
    db: &crate::store::Db,
    row: LocalChannelRow,
    expected_peer_id: Option<i64>,
) -> Result<AddLocalChannelResult, UiError> {
    let peer_id = row.peer_id;
    // A chat preview selects a peer. Only manual link entry follows the current username owner.
    if expected_peer_id.is_some_and(|expected| expected != peer_id) {
        return Err(UiError::new(
            "CHANNEL_USERNAME_CHANGED",
            "the username now belongs to another channel",
        ));
    }
    let (channel, count) = chats::with_db_async(db, move |conn| {
        cache::upsert_local_channel(conn, &row)?;
        let list = cache::list_local_channels(conn)?;
        let count = list.len();
        let saved = list
            .into_iter()
            .find(|c| c.peer_id == peer_id)
            .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        Ok((saved, count))
    })
    .await?;

    Ok(AddLocalChannelResult {
        channel,
        soft_warning: count > SOFT_WARNING_THRESHOLD,
    })
}

pub async fn remove_local_channel(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    subscription_id: String,
) -> Result<bool, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    chats::with_db_async(&handles.db, move |conn| {
        cache::remove_local_channel_subscription(conn, peer_id, &subscription_id)
    })
    .await
}

pub async fn mark_local_channel_read(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    subscription_id: String,
    max_id: i32,
) -> Result<bool, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    chats::with_db_async(&handles.db, move |conn| {
        cache::mark_local_channel_read(conn, peer_id, &subscription_id, max_id)
    })
    .await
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

// Save the newly traversed range even if it did not yet reach the old range.
// Otherwise the same busy head consumes every pass without advancing the floor.
fn next_catchup_cursor(
    head: Option<i32>,
    floor: Option<i32>,
    watermark: i32,
    previous_head: i32,
) -> (i32, i32) {
    match (head, floor) {
        (Some(h), Some(f)) if watermark > 0 && f > watermark => (h.max(previous_head), f),
        _ => (0, 0),
    }
}

pub async fn refresh_local_channels(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<RefreshLocalChannelsResult, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let account_key = account_refresh_key(&handles.slot, handles.self_id);
    let _refresh_guard = acquire_refresh_lock(&account_key).await;
    let deadlines = FLOOD_DEADLINES.get_or_init(|| SyncMutex::new(FxHashMap::default()));
    {
        let mut deadlines = deadlines.lock();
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
    let channels = chats::with_db_async(&handles.db, |conn| cache::list_local_channels(conn)).await?;

    let mut refreshed = 0i32;
    let mut new_messages = 0i32;
    let mut flood_wait_sec = None;
    let current = || tg.slot_is_current(&handles.slot, handles.generation);
    let remember_wait = |wait: u32| {
        if current() {
            deadlines.lock().insert(
                account_key.clone(),
                Instant::now() + Duration::from_secs(u64::from(wait)),
            );
            // If lifecycle changed between the first check and insertion,
            // don't leave a cooldown attached to the logged-out slot.
            if !current() {
                deadlines.lock().remove(&account_key);
            }
        }
        Some(wait)
    };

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

        let current_channel = (*row).clone();
        let snapshot_row = current_channel.clone();
        let Some(snapshot) = chats::with_db_async(&handles.db, move |conn| {
            cache::local_channel_refresh_snapshot(conn, &snapshot_row)
        })
        .await?
        else {
            continue;
        };
        let mut active_hash = row.access_hash;
        let mut updated_hash = None;
        let mut resolved_meta: Option<(String, Option<i64>)> = None;

        let res = match fetch_channel_history(&handles, bare, active_hash, 0).await {
            Ok(m) => Ok(m),
            Err(err) if is_stale_channel_err(&err) => {
                if !current() {
                    break 'channels;
                }
                match resolve_public_channel(&handles, &row.username).await {
                    Ok((resolved_id, _, _, _, _)) if resolved_id != row.peer_id => {
                        tracing::warn!(peer_id = row.peer_id, resolved_id, "channel username reassigned");
                        continue;
                    }
                    Ok((_, new_hash, _, new_title, new_photo_id)) => {
                        if !current() {
                            break 'channels;
                        }
                        active_hash = new_hash;
                        updated_hash = Some(new_hash);
                        resolved_meta = Some((new_title, new_photo_id));
                        fetch_channel_history(&handles, bare, active_hash, 0).await
                    }
                    Err(e) => {
                        if let Some(wait) = e.wait_seconds {
                            flood_wait_sec = remember_wait(wait);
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
                    flood_wait_sec = remember_wait(wait);
                    break;
                }
                tracing::warn!(peer_id = row.peer_id, "local channel refresh failed: {err}");
                continue;
            }
        };

        if !current() {
            break 'channels;
        }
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
        let mut contiguous_floor: Option<i32> = if raw_messages.is_empty() {
            Some(1)
        } else {
            oldest
        };
        let mut jumped_gap = false;
        let catchup_peer_id = row.peer_id;
        let last_msg_id = row.last_msg_id;
        let initial_oldest = oldest;
        let (prev_head, prev_floor, min_above_watermark, span_cached) =
            chats::with_db_async(&handles.db, move |conn| {
                let (prev_head, prev_floor) = if last_msg_id > 0 {
                    let (h, f) = cache::get_local_channel_catchup(conn, catchup_peer_id)?;
                    if h > 0 && f > last_msg_id && f <= h {
                        (h, f)
                    } else {
                        (0, 0)
                    }
                } else {
                    (0, 0)
                };
                let mut next_oldest = initial_oldest;
                if last_msg_id > 0 && next_oldest.is_some_and(|id| id > last_msg_id) {
                    if prev_head != 0
                        && next_oldest.is_some_and(|id| id <= prev_head)
                        && next_oldest.is_some_and(|id| prev_floor < id)
                    {
                        next_oldest = Some(prev_floor);
                    }
                    let min_above_watermark: Option<i32> = conn
                        .prepare_cached(
                            "SELECT MIN(id) FROM messages WHERE peer_id = ?1 AND id > ?2",
                        )?
                        .query_row(rusqlite::params![catchup_peer_id, last_msg_id], |r| r.get(0))?;
                    let span_cached = if let (Some(m), Some(cur_oldest)) = (min_above_watermark, next_oldest) {
                        if m > last_msg_id && m < cur_oldest {
                            let cached_span: i64 = conn
                                .prepare_cached(
                                    "SELECT COUNT(*) FROM messages WHERE peer_id = ?1 AND id >= ?2 AND id < ?3",
                                )?
                                .query_row(rusqlite::params![catchup_peer_id, m, cur_oldest], |r| r.get(0))?;
                            cached_span == i64::from(cur_oldest - m)
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    Ok((prev_head, prev_floor, min_above_watermark, span_cached))
                } else {
                    Ok((prev_head, prev_floor, None, false))
                }
            })
            .await?;
        let mut bridged_prev = prev_head == 0;
        if row.last_msg_id > 0 && oldest.is_some_and(|id| id > row.last_msg_id) {
            if !bridged_prev && oldest.is_some_and(|id| id <= prev_head) {
                bridged_prev = true;
                if oldest.is_some_and(|id| prev_floor < id) {
                    oldest = Some(prev_floor);
                    jumped_gap = true;
                }
            }
            if let Some(m) = min_above_watermark {
                if span_cached {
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
        while pages < MAX_CATCHUP_PAGES
            && catchup_start.elapsed() < Duration::from_secs(MAX_CATCHUP_SECS)
        {
            let Some(offset) = oldest.filter(|&id| row.last_msg_id > 0 && id > row.last_msg_id) else {
                break;
            };
            pages += 1;
            tokio::time::sleep(Duration::from_millis(STAGGER_MS)).await;
            if !current() {
                break 'channels;
            }
            let page = match fetch_channel_history(&handles, bare, active_hash, offset).await {
                Ok(page) => page,
                Err(err) => {
                    if let Some(wait) = flood_wait_seconds(&err) {
                        flood_wait_sec = remember_wait(wait);
                    } else {
                        tracing::warn!(peer_id = row.peer_id, "local channel catch-up failed: {err}");
                    }
                    // Keep pages already collected; save with gap_closed = false below.
                    break;
                }
            };
            if !current() {
                break 'channels;
            }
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
                if messages.is_empty() {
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

        let gap_closed = row.last_msg_id == 0 || oldest.is_none_or(|id| id <= row.last_msg_id);
        let (ch_head, ch_floor) =
            next_catchup_cursor(head_max, oldest, row.last_msg_id, prev_head);

        if !tg.slot_is_current(&handles.slot, handles.generation) {
            break 'channels;
        }
        let save_deleted = tg.settings.privacy_for(&handles.slot).save_deleted;
        let reconcile_ts = now_unix();
        let peer_id = row.peer_id;
        let generation_guard = tg.slot_generation_guard(&handles.slot, handles.generation);
        let unread_delta = chats::with_db_async(&handles.db, move |conn| {
            generation_guard
                .run_if_current(|| {
                    let tx = conn.transaction()?;
                    if !cache::local_channel_refresh_is_current(&tx, &current_channel)? {
                        return Ok(None);
                    }
                    let delta = cache::save_local_channel_page_in_tx(
                        &tx,
                        peer_id,
                        updated_hash,
                        channel_meta
                            .as_ref()
                            .map(|(title, photo_id)| (title.as_str(), *photo_id)),
                        &rows,
                        gap_closed,
                    )?;
                    cache::set_local_channel_catchup(&tx, peer_id, ch_head, ch_floor)?;
                    if let Some(min_confirmed) = contiguous_floor {
                        cache::reconcile_local_channel_deleted_in_tx(
                            &tx,
                            peer_id,
                            min_confirmed,
                            &snapshot,
                            &raw_seen_ids,
                            save_deleted,
                            reconcile_ts,
                        )?;
                    }
                    if gap_closed {
                        cache::trim_live_messages(&tx, peer_id, LOCAL_CHANNEL_LIVE_CAP)?;
                    } else {
                        // Bound live cache even when catch-up did not close the gap so hot channels
                        // cannot grow the messages table without limit; watermark stays unchanged.
                        cache::trim_live_messages(&tx, peer_id, LOCAL_CHANNEL_LIVE_CAP * 4)?;
                    }
                    tx.commit()?;
                    Ok(Some(delta))
                })
                .unwrap_or(Ok(None))
        })
        .await?;

        if let Some(delta) = unread_delta {
            refreshed += 1;
            new_messages += delta;
        }
        if flood_wait_sec.is_some() {
            break 'channels;
        }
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
    let is_local = chats::with_db_async(&handles.db, move |conn| {
        Ok(cache::list_local_channels(conn)?
            .into_iter()
            .any(|c| c.peer_id == peer_id))
    })
    .await?;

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
    let subscription_id = chats::with_db_async(&handles.db, move |conn| {
        cache::local_channel_subscription_id(conn, peer_id)
    })
    .await?;
    let peer_ref = chats::resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::channels::JoinChannel {
        channel: (&peer_ref).into(),
    };
    let _ = handles.client.invoke(&request).await?;
    if let Some(subscription_id) = subscription_id {
        if let Err(err) = chats::with_db_async(&handles.db, move |conn| {
            cache::remove_local_channel_subscription(conn, peer_id, &subscription_id)
        })
        .await
        {
            tracing::warn!(
                slot = %handles.slot,
                peer_id,
                "joined channel on Telegram, but removing local_channels entry failed: {}",
                err.message
            );
        }
    }
    channel_status_with_handles(&handles, peer_id).await
}

#[cfg(test)]
mod tests {
    use super::{parse_public_username, Arc, Duration, FxHashMap, Instant, SyncMutex};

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
    async fn chat_add_rejects_a_reassigned_username_before_writing() {
        let db = crate::store::open(":memory:").unwrap();
        let row = super::LocalChannelRow {
            peer_id: -1000000000123,
            access_hash: 1,
            username: "report".into(),
            title: "Report".into(),
            photo_id: None,
            last_msg_id: 0,
            unread_count: 0,
            last_text: String::new(),
            last_date: 0,
            added_at: 1,
            subscription_id: String::new(),
            read_through_id: 0,
        };
        let selected = row.peer_id - 1;
        let result = super::save_resolved_channel(&db, row.clone(), Some(selected)).await;
        let rows = || super::cache::list_local_channels(&db.lock().unwrap()).unwrap();
        assert!(rows().is_empty(), "a different channel was saved");
        assert_eq!(result.unwrap_err().code, "CHANNEL_USERNAME_CHANGED");

        let manual = super::save_resolved_channel(&db, row.clone(), None)
            .await
            .unwrap();
        let matched = super::save_resolved_channel(&db, row.clone(), Some(row.peer_id))
            .await
            .unwrap();
        assert_eq!(matched.channel, manual.channel);
        let changed = super::LocalChannelRow {
            title: "Changed".into(),
            ..row
        };
        assert!(super::save_resolved_channel(&db, changed, Some(selected))
            .await
            .is_err());
        assert_eq!(rows(), vec![manual.channel]);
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
                    subscription_id: String::new(),
                    read_through_id: 10,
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
    fn disjoint_head_advances_instead_of_repeating_the_first_pages() {
        let mut saved = (1000, 681);
        for pass in 0..7 {
            let offset = if 1981 <= saved.0 { saved.1 } else { 1981 };
            let floor = (offset - 300).max(1);
            saved = super::next_catchup_cursor(Some(2000), Some(floor), 1, saved.0);
            if pass == 0 {
                assert_eq!(saved, (2000, 1681));
            }
        }
        assert_eq!(saved, (0, 0));
        assert_eq!(super::next_catchup_cursor(Some(20), None, 1, 0), (0, 0));
        assert_eq!(super::next_catchup_cursor(Some(20), Some(5), 0, 0), (0, 0));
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
                subscription_id: String::new(),
                read_through_id: 1,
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

    #[test]
    fn forget_slot_clears_cooldowns_and_idle_locks_without_splitting_active_lock() {
        let slot = format!("forget-slot-{}", rand::random::<u64>());
        let other_slot = format!("{slot}:nested");
        let key = super::account_refresh_key(&slot, 1001);
        let other_key = super::account_refresh_key(&other_slot, 1001);

        let deadlines = super::FLOOD_DEADLINES
            .get_or_init(|| SyncMutex::new(FxHashMap::default()));
        deadlines.lock().insert(key.clone(), Instant::now() + Duration::from_secs(60));
        deadlines.lock().insert(other_key.clone(), Instant::now() + Duration::from_secs(60));

        let locks = super::REFRESH_LOCKS
            .get_or_init(|| SyncMutex::new(FxHashMap::default()));
        let active = Arc::new(tokio::sync::Mutex::new(()));
        let idle = Arc::new(tokio::sync::Mutex::new(()));
        {
            let mut guard = locks.lock();
            guard.insert(key.clone(), Arc::clone(&active));
            guard.insert(super::account_refresh_key(&slot, 1002), Arc::clone(&idle));
            guard.insert(other_key.clone(), Arc::new(tokio::sync::Mutex::new(())));
        }
        drop(idle);

        super::forget_slot(&slot);

        let deadlines = deadlines.lock();
        assert!(!deadlines.contains_key(&key));
        assert!(deadlines.contains_key(&other_key));
        drop(deadlines);

        let locks = locks.lock();
        assert!(locks.contains_key(&key), "active refresh lock must remain canonical");
        assert!(!locks.contains_key(&super::account_refresh_key(&slot, 1002)));
        assert!(locks.contains_key(&other_key));
        drop(locks);

        drop(active);
        super::prune_idle_refresh_locks();
    }
}
