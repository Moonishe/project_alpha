//! Dialog list, message history, sending and pictures: network calls plus
//! the cache.

use std::path::{Path, PathBuf};

use grammers_client::message::Message;
use grammers_client::peer::{Dialog, Peer};
use grammers_client::tl;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use rusqlite::OptionalExtension;
use serde::Serialize;

use crate::error::UiError;
use crate::media;
use crate::media_copy;
use crate::service;
use crate::store::Db;
use crate::store::chats::{
    self as cache, DialogRow, MessageRow, PollAnswer, PollData, Presence, QuotePreview,
};
use crate::tg::{DialogCursor, DialogCursorState, Handles, Telegram};

const DIALOG_PAGE: usize = 50;
const MAX_HISTORY_PAGE: usize = 100;
/// Telegram's limit for one text message, in UTF-16 code units.
const MAX_MESSAGE_LEN: usize = 4096;
/// Telegram's fixed ID of the Archive folder.
const ARCHIVE_FOLDER: i32 = 1;

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct DialogPage {
    pub dialogs: Vec<DialogRow>,
    /// No more dialogs on the server after this page.
    pub done: bool,
    /// Index of the first returned row in this generation (0 = full resync).
    pub start: usize,
    /// Monotonic generation ID; a new full resync must replace, not merge,
    /// the previous generation's list in the window.
    pub resync_id: u64,
}

/// How a chat is presented: enough to draw its row in the list.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerSummary {
    // Same closed value set as DialogRow.kind (this fn produces it).
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub photo_id: Option<String>,
}

const CACHED_DIALOGS_LIMIT: usize = 250;
const CACHED_DIALOGS_MAX_LIMIT: usize = 2000;

/// The dialog list as it was last seen, for an instant first paint.
pub async fn cached_dialogs(
    tg: &Telegram,
    slot: Option<&str>,
    offset: Option<usize>,
    limit: Option<usize>,
    peer_ids: Option<Vec<i64>>,
) -> Result<Vec<DialogRow>, UiError> {
    let Handles {
        db,
        slot: account_slot,
        generation,
        ..
    } = crate::actions::handles_for_action(tg, slot).await?;
    if let Some(ids) = peer_ids {
        return crate::store::with_db_read_async(&db, move |conn| {
            cache::load_dialogs_by_id(conn, &ids)
        })
        .await;
    }
    let page_offset = offset.unwrap_or(0);
    let page_limit = limit
        .unwrap_or(CACHED_DIALOGS_LIMIT)
        .clamp(1, CACHED_DIALOGS_MAX_LIMIT);
    let rows = crate::store::with_db_read_async(&db, move |conn| {
        cache::load_dialogs_page(conn, page_offset, page_limit)
    })
    .await?;
    if page_offset == 0 {
        crate::warmup::schedule(
            std::sync::Arc::clone(&tg.offline_warmup),
            db,
            account_slot,
            generation,
            rows.iter()
                .take(crate::warmup::MAX_WARM_CHATS)
                .map(|row| row.id)
                .collect(),
        );
    }
    Ok(rows)
}

/// Searches cached dialogs in SQLite by title (Unicode/Cyrillic case-insensitive).
pub async fn search_cached_dialogs(
    tg: &Telegram,
    slot: Option<&str>,
    query: &str,
    limit: Option<usize>,
) -> Result<Vec<DialogRow>, UiError> {
    let Handles { db, .. } = crate::actions::handles_for_action(tg, slot).await?;
    let trimmed = query.trim().to_owned();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let page_limit = limit.unwrap_or(150).clamp(1, 500);
    crate::store::with_db_read_async(&db, move |conn| {
        cache::search_dialogs(conn, &trimmed, page_limit)
    })
    .await
}

/// Whether the map still holds exactly this cursor. A reset/reconnect replaces
/// or removes the entry; the old Arc then must not commit or reconcile.
fn cursor_is_current(
    tg: &Telegram,
    slot: &str,
    cursor: &std::sync::Arc<tokio::sync::Mutex<DialogCursor>>,
) -> bool {
    tg.dialog_cursor
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(slot)
        .is_some_and(|current| std::sync::Arc::ptr_eq(current, cursor))
}

/// Drops a cursor from the map only if it is still the one the failed page
/// used: a newer generation or a reconnect may already have replaced it.
fn forget_cursor(
    tg: &Telegram,
    slot: &str,
    cursor: &std::sync::Arc<tokio::sync::Mutex<DialogCursor>>,
) {
    let mut cursors = tg
        .dialog_cursor
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cursors
        .get(slot)
        .is_some_and(|current| std::sync::Arc::ptr_eq(current, cursor))
    {
        cursors.remove(slot);
    }
}

async fn fetch_dialog_page(
    iter: &mut grammers_client::client::DialogIter,
    preserve_removed: bool,
    defaults: crate::store::chats::DefaultNotifyMutes,
) -> Result<(Vec<DialogRow>, bool), UiError> {
    let mut rows = Vec::with_capacity(DIALOG_PAGE);
    let mut done = false;
    while rows.len() < DIALOG_PAGE {
        match iter.next().await {
            // Official clients hide groups that no longer exist as such. With
            // chat caching on, they are kept instead — archived, readable.
            Ok(Some(dialog)) if is_defunct(&dialog) && !preserve_removed => {}
            Ok(Some(dialog)) => rows.push(dialog_row(&dialog, defaults)),
            Ok(None) => {
                done = true;
                break;
            }
            Err(err) => return Err(err.into()),
        }
    }
    Ok((rows, done))
}

async fn load_dialogs_with_cursor<F>(
    tg: &Telegram,
    db: &Db,
    account_slot: &str,
    cursor_arc: std::sync::Arc<tokio::sync::Mutex<DialogCursor>>,
    fetch_page: F,
) -> Result<DialogPage, UiError>
where
    F: for<'a> FnOnce(
        &'a mut grammers_client::client::DialogIter,
        bool,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<(Vec<DialogRow>, bool), UiError>> + Send + 'a>,
    >,
{
    let mut guard = cursor_arc.lock().await;
    let cursor = &mut *guard;
    // A waiter can acquire an Arc right before its owner failed and dropped
    // it: the iterator's position is then unknown, so start over instead.
    if !cursor_is_current(tg, account_slot, &cursor_arc) {
        return Err(UiError::new(
            "DIALOGS_SUPERSEDED",
            "dialog generation changed",
        ));
    }

    let start = cursor.loaded;
    let resync_id = cursor.generation;
    let (mut rows, done, preserve_removed, unlimited_pins, page_revs) = match &mut cursor.state {
        DialogCursorState::Done => {
            return Ok(DialogPage {
                dialogs: Vec::new(),
                done: true,
                start,
                resync_id,
            });
        }
        DialogCursorState::Active {
            iter,
            start_revs,
            preserve_removed,
            unlimited_pins,
            ..
        } => {
            // Capture per-dialog live_rev BEFORE the network page fetch so unchanged
            // rows refresh cleanly while concurrent live updates stay protected (#014).
            // Capture the generation fence once when `None` (distinct from `Some(empty)`
            // when all dialogs start at `live_rev == 0`) BEFORE awaiting `fetch_page`,
            // so a cancelled or zero-row first page cannot overwrite it on retry and the
            // first page avoids cloning the map.
            let fetched_revs =
                crate::store::with_db_read_async(db, |conn| cache::dialog_live_revs(conn))
                    .await
                    .unwrap_or_default();
            let page_revs = if start_revs.is_none() {
                *start_revs = Some(fetched_revs);
                None
            } else {
                Some(fetched_revs)
            };
            let page = match fetch_page(iter, *preserve_removed).await {
                Ok(page) => page,
                Err(err) => {
                    // The iterator's position is unknown after a failure: drop
                    // this cursor so the next call starts over.
                    forget_cursor(tg, account_slot, &cursor_arc);
                    return Err(err);
                }
            };
            (
                page.0,
                page.1,
                *preserve_removed,
                *unlimited_pins,
                page_revs,
            )
        }
    };

    // A reset/reconnect replaced this cursor while the page was in flight:
    // committing it would write an old span and reconcile stale `seen` rows
    // over the new generation. Discard it; the reset path loads again.
    if !cursor_is_current(tg, account_slot, &cursor_arc) {
        return Err(UiError::new(
            "DIALOGS_SUPERSEDED",
            "dialog generation changed",
        ));
    }
    let server_ids: Vec<i64> = rows.iter().map(|row| row.id).collect();
    let server_count = server_ids.len();
    // Save each page, but do NOT mass-delete or mass-mark the previous list.
    // A full reconcile is valid only after the server iterator is exhausted.
    let snapshot_revs = match (&page_revs, &cursor.state) {
        (Some(revs), _) => revs.clone(),
        (
            None,
            DialogCursorState::Active {
                start_revs: Some(revs),
                ..
            },
        ) => revs.clone(),
        _ => unreachable!("active cursor captures start_revs before fetch_page"),
    };
    let auto_mute_enabled = tg.settings.snapshot().auto_mute_new_chats;
    let rows_res = with_db_async(db, move |conn| {
        crate::store::auto_mute::sync_policy(conn, auto_mute_enabled)?;
        cache::save_dialogs_generation_page_with_revs(
            conn,
            start,
            &rows,
            preserve_removed,
            unlimited_pins,
            &snapshot_revs,
        )?;
        for row in &rows {
            crate::store::auto_mute::observe(conn, row.id, &row.kind)?;
        }
        if unlimited_pins && !(done && start == 0) {
            // The window replaces its list with this page: reflect the
            // preserved DB pin state, or local pins vanish from the UI on
            // every full resync even though the store kept them.
            cache::overlay_local_pins(conn, &mut rows)?;
            if start == 0 {
                let present: std::collections::HashSet<i64> = rows.iter().map(|r| r.id).collect();
                let mut extra = cache::load_missing_local_pinned_dialogs(conn, &present)?;
                if !extra.is_empty() {
                    extra.append(&mut rows);
                    rows = extra;
                }
            }
        }
        Ok(rows)
    })
    .await;
    let mut rows = match rows_res {
        Ok(rows) => rows,
        Err(err) => {
            // A failed page may be replayed only from a NEW iterator; advancing
            // `loaded` here would silently skip its rows forever.
            forget_cursor(tg, account_slot, &cursor_arc);
            return Err(err);
        }
    };
    cursor.loaded += server_count;
    if let DialogCursorState::Active { seen, .. } = &mut cursor.state {
        seen.extend(server_ids);
    }

    if done {
        let prev_state = std::mem::replace(&mut cursor.state, DialogCursorState::Done);
        if let DialogCursorState::Active {
            seen, start_revs, ..
        } = prev_state
        {
            match with_db_async(db, move |conn| {
                cache::reconcile_dialog_generation_with_revs(
                    conn,
                    &seen,
                    start_revs.as_ref(),
                    preserve_removed,
                    unlimited_pins,
                )?;
                crate::store::auto_mute::finish_baseline(conn)?;
                if start == 0 {
                    // A full generation has a canonical snapshot: this is what the
                    // window replaces its list with, not merely the final page.
                    rows = cache::load_dialogs(conn)?;
                } else {
                    // The window appends the kept removed chats to the tail page.
                    let kept = cache::load_removed(conn)?;
                    if !kept.is_empty() {
                        let present: std::collections::HashSet<_> =
                            rows.iter().map(|row| row.id).collect();
                        rows.reserve(kept.len());
                        rows.extend(kept.into_iter().filter(|chat| !present.contains(&chat.id)));
                    }
                }
                // At start == 0 the rows were just re-read from the DB, whose pins
                // `reconcile_dialog_generation` already reset and restored: a second
                // overlay would only clone the map again.
                if unlimited_pins && start != 0 {
                    cache::overlay_local_pins(conn, &mut rows)?;
                }
                Ok(rows)
            })
            .await
            {
                Ok(updated) => rows = updated,
                Err(err) => {
                    forget_cursor(tg, account_slot, &cursor_arc);
                    return Err(err);
                }
            }
        }
    }
    // The page committed: the advanced cursor stays in the map (unless a
    // concurrent logout removed it, in which case the next call starts a new
    // generation). Other accounts' cursors were never touched.
    if tg.settings.snapshot().hide_blocked_replies && !(done && start == 0) {
        match crate::store::with_db_read_async(db, move |conn| {
            cache::resolve_dialog_reply_senders(conn, &mut rows)?;
            Ok(rows)
        })
        .await
        {
            Ok(updated) => rows = updated,
            Err(error) => {
                tracing::warn!("could not resolve preview replies: {}", error.message);
                return Err(error);
            }
        }
    }
    Ok(DialogPage {
        dialogs: rows,
        done,
        start,
        resync_id,
    })
}

/// Fetches the next page of dialogs; `reset` starts over from the top.
pub async fn load_dialogs(
    tg: &Telegram,
    slot: Option<&str>,
    reset: bool,
) -> Result<DialogPage, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let Handles {
        client,
        db,
        slot: account_slot,
        generation,
        ..
    } = handles;
    // Atomically verify lifecycle generation and acquire/create THIS account's
    // cursor under `slot_lifecycle` -> `dialog_cursor`, so a concurrent logout
    // or adopt cannot leave a late cursor for a dead slot.
    let settings = tg.settings.snapshot();
    let slot_privacy = tg.settings.privacy_for(&account_slot);
    let cursor_arc =
        tg.get_or_init_dialog_cursor(&account_slot, generation, reset, |dialog_gen| {
            DialogCursor {
                state: DialogCursorState::Active {
                    iter: Box::new(client.iter_dialogs()),
                    seen: Default::default(),
                    start_revs: None,
                    preserve_removed: slot_privacy.cache_removed_chats,
                    unlimited_pins: settings.unlimited_pins,
                },
                loaded: 0,
                generation: dialog_gen,
            }
        })?;
    let notify_defaults = if reset {
        fetch_default_notify_mutes(&client, &db).await
    } else {
        db.lock()
            .map(|conn| crate::store::chats::default_notify_mutes(&conn))
            .unwrap_or_default()
    };
    let page = load_dialogs_with_cursor(
        tg,
        &db,
        &account_slot,
        cursor_arc,
        |iter, preserve_removed| {
            Box::pin(fetch_dialog_page(iter, preserve_removed, notify_defaults))
        },
    )
    .await?;
    if page.start == 0 {
        crate::warmup::schedule(
            std::sync::Arc::clone(&tg.offline_warmup),
            db,
            account_slot,
            generation,
            page.dialogs
                .iter()
                .take(crate::warmup::MAX_WARM_CHATS)
                .map(|row| row.id)
                .collect(),
        );
    }
    Ok(page)
}

/// Cached messages older than `before_id`, newest first (optionally scoped to a forum topic).
pub async fn cached_history(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    topic_id: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    if let Some(tid) = topic_id {
        crate::forum::validate_topic(peer_id, tid)?;
    }
    let Handles {
        db,
        slot,
        generation,
        ..
    } = crate::actions::handles_for_action(tg, slot).await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);
    let warmup = std::sync::Arc::clone(&tg.offline_warmup);
    let source_db = std::sync::Arc::clone(&db);
    crate::store::with_db_read_async(&db, move |conn| {
        if before_id.is_none() && topic_id.is_none() {
            let warmed = warmup.lock().unwrap_or_else(|e| e.into_inner()).get(
                &slot,
                generation,
                peer_id,
                &source_db,
                limit.min(crate::warmup::WARM_MESSAGES),
            );
            if let Some(mut rows) = warmed {
                if rows.len() == crate::warmup::WARM_MESSAGES && limit > rows.len() {
                    rows.extend(cache::load_messages(
                        conn,
                        peer_id,
                        rows.last().map(|row| row.id),
                        limit - rows.len(),
                    )?);
                }
                return Ok(rows);
            }
        }
        match topic_id {
            Some(tid) => cache::load_topic_messages(conn, peer_id, tid, before_id, limit),
            None => cache::load_messages(conn, peer_id, before_id, limit),
        }
    })
    .await
}

/// Compact cached reply/quote previews for `ids` in `peer_id`.
pub async fn quote_previews(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    ids: Vec<i32>,
) -> Result<Vec<QuotePreview>, UiError> {
    let Handles { db, .. } = crate::actions::handles_for_action(tg, slot).await?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    crate::store::with_db_read_async(&db, move |conn| {
        cache::load_quote_previews(conn, peer_id, &ids)
    })
    .await
}

/// Aggregated reverse-chronological feed of cached posts across active channels
/// and local channels, read off the async executor via `spawn_blocking`.
pub async fn channel_feed(
    tg: &Telegram,
    slot: Option<&str>,
    limit: Option<usize>,
    before_date: Option<i64>,
    before_id: Option<i32>,
    before_peer_id: Option<i64>,
    peer_id: Option<i64>,
    include_archived: bool,
) -> Result<Vec<cache::FeedPost>, UiError> {
    let Handles { db, .. } = crate::actions::handles_for_action(tg, slot).await?;
    let limit = limit.unwrap_or(40);
    crate::store::with_db_read_async(&db, move |conn| {
        cache::load_channel_feed(
            conn,
            limit,
            before_date,
            before_id,
            before_peer_id,
            peer_id,
            include_archived,
        )
    })
    .await
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HistoryPage {
    pub messages: Vec<MessageRow>,
    pub server_head_id: Option<i32>,
    pub next_before_id: Option<i32>,
}

impl HistoryPage {
    fn new(
        messages: Vec<MessageRow>,
        before_id: Option<i32>,
        limit: usize,
        server_floor: Option<i32>,
        server_head_id: Option<i32>,
    ) -> Self {
        // Retained copies or newer arrivals can push the server's oldest row
        // out of a full visible page. Otherwise advance by the raw server span,
        // even when every row was suppressed by a local deletion marker.
        let next_before_id = if messages.len() >= limit {
            messages.last().map(|row| row.id)
        } else {
            server_floor
        }
        .filter(|&id| id > 0 && before_id.is_none_or(|before| id < before));
        Self {
            messages,
            next_before_id,
            server_head_id,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum HistoryRead {
    Page(Option<i32>),
    Prefetch,
}

pub(crate) fn commit_history_page(
    conn: &mut rusqlite::Connection,
    save: bool,
    peer_id: i64,
    read: HistoryRead,
    limit: usize,
    rows: impl AsRef<[MessageRow]>,
    snapshot: cache::HistorySnapshot,
) -> rusqlite::Result<(HistoryPage, Vec<crate::updates::UiEvent>)> {
    let tx = conn.transaction()?;
    let sync = cache::sync_history_page_in_tx(&tx, save, peer_id, limit, rows.as_ref(), snapshot)?;
    // Read the confirmed interval atomically for the window. Background
    // warming only needs the committed effects and deletion events.
    let page = match read {
        HistoryRead::Page(before_id) => {
            let head = rows
                .as_ref()
                .iter()
                .filter(|row| row.peer_id == peer_id)
                .map(|row| row.id)
                .max();
            // Free the network page before materializing its committed version.
            drop(rows);
            let messages =
                cache::load_messages_in_range(&tx, peer_id, before_id, limit, sync.lower)?;
            HistoryPage::new(
                messages,
                before_id,
                limit,
                (sync.lower > 0).then_some(sync.lower),
                head,
            )
        }
        HistoryRead::Prefetch => HistoryPage::new(Vec::new(), None, limit, None, None),
    };
    let events =
        crate::updates::deletion_events(&tx, peer_id, sync.deleted_ids, save, sync.unread_changed)?;
    tx.commit()?;
    Ok((page, events))
}

/// Fetches messages older than `before_id` from Telegram, newest first, and
/// brings the cache in line with what the server returned.
pub async fn history(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<HistoryPage, UiError> {
    history_sync(tg, slot, peer_id, HistoryRead::Page(before_id), limit).await
}

/// Warms the local cache with the head history page (`offset_id = None`,
/// `add_offset = 0`) without reading the saved rows back out of SQLite.
pub async fn prefetch_history(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    limit: usize,
) -> Result<(), UiError> {
    history_sync(tg, Some(slot), peer_id, HistoryRead::Prefetch, limit).await?;
    Ok(())
}

async fn history_sync(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    read: HistoryRead,
    limit: usize,
) -> Result<HistoryPage, UiError> {
    let before_id = match read {
        HistoryRead::Page(before_id) => before_id,
        HistoryRead::Prefetch => None,
    };
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);

    // A locally kept removed chat no longer exists server-side, so the page
    // fetch either fails outright or comes back empty — and `sync_history_page`
    // would then treat that as "the server deleted everything in this span"
    // and wipe the whole cached history (or, with anti-delete on, flag every
    // row as deleted). The `removed` flag is only ever set when
    // `cache_removed_chats` was on, so checking the dialog flag alone is
    // enough: serve the local copy — for this chat it is all there is. An
    // empty page just means nothing was ever cached.
    let read_is_page = matches!(read, HistoryRead::Page(_));
    let cached = crate::store::with_db_read_async(&handles.db, move |conn| {
        if cache::dialog_is_removed(conn, peer_id) {
            if read_is_page {
                cache::load_messages(conn, peer_id, before_id, limit).map(Some)
            } else {
                Ok(Some(Vec::new()))
            }
        } else {
            Ok(None)
        }
    })
    .await?;
    if let Some(rows) = cached {
        return Ok(HistoryPage::new(rows, before_id, limit, None, None));
    }

    let peer = resolve_peer(&handles, peer_id).await?;

    let snapshot = crate::store::with_db_read_async(&handles.db, move |conn| {
        cache::history_snapshot(conn, peer_id, before_id)
    })
    .await?;

    let mut iter = handles.client.iter_messages(peer).limit(limit);
    if let Some(before_id) = before_id {
        iter = iter.offset_id(before_id);
    }
    let page = async move {
        let mut rows = Vec::with_capacity(limit);
        while let Some(message) = iter.next().await? {
            rows.push(message_row(&message, peer_id));
        }
        Ok::<Vec<MessageRow>, UiError>(rows)
    };
    // The head page is also when the ✓✓ can be repaired: a chat opened from
    // search or a link has a stub dialog with `readOutbox: 0` in the window.
    // `getPeerDialogs` is read-only (it marks nothing read, so the ghost model
    // is untouched) and rides along the page fetch — opening a chat gains no
    // round-trip. Older pages never ask: the watermark is one absolute value.
    // Broadcast channels (and saved) draw no ticks; users, basic groups, and
    // supergroups/megagroups DO draw ticks (`#030`).
    let sync_outbox = if before_id.is_none() {
        let channel_kind = if peer.id.kind() == PeerKind::Channel {
            match grammers_session::Session::peer(&*handles.session, peer.id).await {
                Ok(Some(grammers_session::types::PeerInfo::Channel { kind, .. })) => kind,
                _ => None,
            }
        } else {
            None
        };
        let cached_dialog_kind: Option<String> =
            crate::store::with_db_read_async(&handles.db, move |conn| {
                conn.prepare_cached("SELECT kind FROM dialogs WHERE peer_id = ?1")?
                    .query_row([peer_id], |r| r.get(0))
                    .optional()
            })
            .await
            .ok()
            .flatten();
        should_sync_read_outbox_for_dialog(
            peer.id.kind(),
            channel_kind,
            cached_dialog_kind.as_deref(),
        )
    } else {
        false
    };
    let rows = page.await?;

    let save = tg.settings.privacy_for(&handles.slot).save_deleted;
    let (page, events) = with_db_async(&handles.db, move |conn| {
        if cache::dialog_is_removed(conn, peer_id) {
            let cached = if matches!(read, HistoryRead::Page(_)) {
                cache::load_messages(conn, peer_id, before_id, limit)?
            } else {
                Vec::new()
            };
            return Ok((
                HistoryPage::new(cached, before_id, limit, None, None),
                Vec::new(),
            ));
        }
        commit_history_page(conn, save, peer_id, read, limit, rows, snapshot)
    })
    .await?;
    handles.ui.send(events);
    if sync_outbox {
        let client = handles.client.clone();
        let db = std::sync::Arc::clone(&handles.db);
        let ui = handles.ui.clone();
        let peer_ref = peer;
        tokio::spawn(async move {
            if let Some(server) = server_read_outbox(&client, &peer_ref).await {
                let _ = tokio::task::spawn_blocking(move || {
                    publish_read_outbox(&db, &ui, peer_id, server);
                })
                .await;
            }
        });
    }
    Ok(page)
}

/// Whether the ✓✓ watermark is worth a `getPeerDialogs` round-trip on the
/// head page: ticks are drawn for users, basic groups, and supergroups/megagroups
/// (Chat.svelte gates them on `kind === "user" || "group"`), while broadcast channels
/// and Saved Messages get no RPC (#030).
fn should_sync_read_outbox_for_dialog(
    kind: PeerKind,
    channel_kind: Option<grammers_session::types::ChannelKind>,
    cached_dialog_kind: Option<&str>,
) -> bool {
    if cached_dialog_kind == Some("saved") {
        return false;
    }
    match kind {
        PeerKind::User | PeerKind::Chat => true,
        PeerKind::Channel => match channel_kind {
            Some(grammers_session::types::ChannelKind::Broadcast) => false,
            Some(_) => true,
            None => cached_dialog_kind == Some("group"),
        },
    }
}

#[cfg(test)]
fn should_sync_read_outbox(kind: PeerKind) -> bool {
    should_sync_read_outbox_for_dialog(kind, None, None)
}

/// Fresh `read_outbox_max_id` of one dialog. `None` when the peer has no
/// server dialog (a locally kept removed chat) or the request failed: this is
/// an overlay on `history`, so its failure must never break the page.
async fn server_read_outbox(client: &grammers_client::Client, peer: &PeerRef) -> Option<i32> {
    let request = tl::functions::messages::GetPeerDialogs {
        peers: vec![crate::actions::dialog_peer(peer)],
    };
    let tl::enums::messages::PeerDialogs::Dialogs(found) = client.invoke(&request).await.ok()?;
    found.dialogs.into_iter().find_map(|dialog| match dialog {
        tl::enums::Dialog::Dialog(dialog) => Some(dialog.read_outbox_max_id),
        _ => None,
    })
}

/// Publishes the latest known watermark on each successful head snapshot.
/// A window can miss the event that advanced the cache, so even an unchanged
/// value can repair its ticks. Use the server value for unlisted peers and
/// the cached value when it is newer than the reply. The window also takes
/// the max if a live update arrives after this releases the DB lock.
fn publish_read_outbox(db: &Db, ui: &crate::updates::UiSink, peer_id: i64, server: i32) {
    let max_id = match with_db(db, |conn| {
        let floor = cache::read_outbox_floor(conn, peer_id)?;
        if server > floor || cache::dialog_read_outbox(conn, peer_id)?.is_some_and(|cached| cached < floor) {
            cache::set_read_outbox(conn, peer_id, server)?;
        }
        Ok(server.max(floor))
    }) {
        Ok(value) if value > 0 => value,
        _ => return,
    };
    ui.send(vec![crate::updates::UiEvent::ReadOutbox {
        peer_id,
        max_id,
        source: crate::updates::ReadOutboxSource::Snapshot,
    }]);
}

fn apply_shared_media_stripped_policy(kind: &str, row: &mut MessageRow) {
    if matches!(kind, "file" | "link" | "voice" | "audio") {
        row.stripped = None;
    }
}

/// One page of a chat's shared media of one kind ("media" = photos and
/// videos, "file", "link", "voice", "audio"), newest first, older than
/// `before_id`. Not cached: the profile panel asks for it on demand.
pub async fn shared_media(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    kind: &str,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    let filter = if kind == "pinned" {
        tl::enums::MessagesFilter::InputMessagesFilterPinned
    } else {
        MEDIA_FILTERS
            .iter()
            .find(|(name, _)| *name == kind)
            .map(|(_, filter)| filter.clone())
            .ok_or_else(|| UiError::new("BAD_REQUEST", "unknown media kind"))?
    };
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);
    let mut iter = handles
        .client
        .search_messages(peer)
        .filter(filter)
        .limit(limit);
    if let Some(before_id) = before_id {
        iter = iter.offset_id(before_id);
    }
    let mut rows = Vec::with_capacity(limit);
    while let Some(message) = iter.next().await? {
        let mut row = message_row(&message, peer_id);
        apply_shared_media_stripped_policy(kind, &mut row);
        rows.push(row);
    }
    Ok(rows)
}

/// Summary of pinned messages in a chat: total count and the newest pinned message.
#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PinnedSummary {
    pub total: i32,
    pub latest: Option<MessageRow>,
}

/// Fetches the total number of pinned messages and the newest pinned message
/// in one `messages.search` RPC (`SearchIter::next` caches `total`).
pub async fn pinned_summary(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<PinnedSummary, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let mut iter = handles
        .client
        .search_messages(peer)
        .filter(tl::enums::MessagesFilter::InputMessagesFilterPinned)
        .limit(1);
    let latest = iter.next().await?.map(|m| message_row(&m, peer_id));
    let total = i32::try_from(iter.total().await?).unwrap_or(i32::MAX);
    Ok(PinnedSummary { total, latest })
}

fn messages_around_add_offset(limit: usize) -> i32 {
    -((limit / 2).max(1) as i32)
}

/// SQLite may reject a stale edit or a tombstoned row. Return the committed
/// versions of the requested IDs only, retaining the server's page order.
pub(crate) fn stored_history_rows(
    conn: &rusqlite::Connection,
    rows: &[MessageRow],
) -> rusqlite::Result<Vec<MessageRow>> {
    let mut seen = std::collections::HashSet::with_capacity(rows.len());
    let mut stored = Vec::with_capacity(rows.len());
    for row in rows {
        if seen.insert((row.peer_id, row.id))
            && let Some(saved) = cache::get_message_checked(conn, row.peer_id, row.id)?
        {
            stored.push(saved);
        }
    }
    Ok(stored)
}

fn persist_messages_around(
    conn: &mut rusqlite::Connection,
    rows: &[MessageRow],
) -> rusqlite::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    cache::save_messages(conn, rows)
}

// A date is an alternative to an ID cursor. Telegram treats zero as unset.
pub(crate) fn validate_history_date(date: Option<i32>, has_id: bool) -> Result<(), UiError> {
    if date.is_some_and(|start| start <= 0 || has_id) {
        return Err(UiError::new(
            "HISTORY_DATE_INVALID",
            "Некорректная дата перехода",
        ));
    }
    Ok(())
}

// SQLite windows use a real message ID. Center on the first row from the
// requested midnight onwards. The client checks the local day after filtering.
pub(crate) fn date_window_anchor(rows: &[MessageRow], start: i32) -> Option<i32> {
    rows.iter()
        .filter(|row| row.date >= i64::from(start))
        .map(|row| row.id)
        .min()
        .or_else(|| rows.iter().map(|row| row.id).max())
}

fn around_request(
    peer: &PeerRef,
    message_id: i32,
    limit: usize,
    offset_date: Option<i32>,
) -> tl::functions::messages::GetHistory {
    let limit = limit.clamp(1, MAX_HISTORY_PAGE);
    tl::functions::messages::GetHistory {
        peer: peer.into(),
        offset_id: message_id,
        offset_date: offset_date.unwrap_or_default(),
        add_offset: messages_around_add_offset(limit),
        limit: limit as i32,
        max_id: 0,
        min_id: 0,
        hash: 0,
    }
}

/// Fetch an ID or date window, then return committed rows newest-first.
pub async fn messages_around(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    limit: usize,
    offset_date: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    validate_history_date(offset_date, message_id != 0)?;
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = around_request(&peer, message_id, limit, offset_date);
    let (users, chats, messages) = match handles.client.invoke(&request).await? {
        tl::enums::messages::Messages::Messages(m) => (m.users, m.chats, m.messages),
        tl::enums::messages::Messages::Slice(m) => (m.users, m.chats, m.messages),
        tl::enums::messages::Messages::ChannelMessages(m) => (m.users, m.chats, m.messages),
        tl::enums::messages::Messages::NotModified(_) => (Vec::new(), Vec::new(), Vec::new()),
    };
    cache_raw_peers(&handles, &users, &chats).await;
    let peers = peer_lookup_maps(&users, &chats);
    let rows: Vec<MessageRow> = messages
        .iter()
        .filter_map(|msg| {
            let source = match msg {
                tl::enums::Message::Message(m) => &m.peer_id,
                tl::enums::Message::Service(m) => &m.peer_id,
                tl::enums::Message::Empty(_) => return None,
            };
            if raw_peer_dialog_id(source) != peer_id {
                return None;
            }
            raw_message_row(msg, peer_id, &peers)
        })
        .collect();
    with_db_async(&handles.db, move |conn| {
        persist_messages_around(conn, &rows)?;
        let anchor = match offset_date {
            Some(start) => match date_window_anchor(&rows, start) {
                Some(id) => id,
                None => return Ok(Vec::new()),
            },
            None => message_id,
        };
        cache::load_messages_around(conn, peer_id, anchor, &rows, MAX_HISTORY_PAGE)
    })
    .await
}

/// Turns notifications for a chat off for good, or back on.
pub async fn set_muted(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    muted: bool,
) -> Result<(), UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    // A manual choice supersedes a queued automatic mute. Serialize the RPCs
    // as well, so an already in-flight auto mute cannot overwrite an unmute.
    with_db_async(&handles.db, move |conn| {
        crate::store::auto_mute::cancel(conn, peer_id)
    })
    .await?;
    tg.settings.wake_auto_mute();
    let _mute_guard = handles.ui.mute_serial.lock().await;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_CHANGED", "account changed"));
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    update_notify_mute(&handles.client, peer, muted).await?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_CHANGED", "account changed"));
    }
    with_db_async(&handles.db, move |conn| {
        cache::set_muted(conn, peer_id, muted)
    })
    .await?;
    tg.recompute_unread();
    Ok(())
}

pub(crate) async fn update_notify_mute(
    client: &grammers_client::Client,
    peer: PeerRef,
    muted: bool,
) -> Result<(), UiError> {
    let request = tl::functions::account::UpdateNotifySettings {
        peer: tl::types::InputNotifyPeer {
            peer: (&peer).into(),
        }
        .into(),
        settings: tl::types::InputPeerNotifySettings {
            show_previews: None,
            silent: None,
            // Telegram's "forever" is the largest 32-bit time.
            mute_until: Some(if muted { i32::MAX } else { 0 }),
            sound: None,
            stories_muted: None,
            stories_hide_sender: None,
            stories_sound: None,
        }
        .into(),
    };
    client.invoke(&request).await?;
    Ok(())
}

pub async fn send_message_with_options(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    text: &str,
    reply_to: Option<i32>,
    silent: bool,
    schedule_date: Option<i32>,
    topic_id: Option<i32>,
    plain_mode: bool,
) -> Result<MessageRow, UiError> {
    send_message_with_preview(
        tg,
        slot,
        peer_id,
        text,
        reply_to,
        silent,
        schedule_date,
        topic_id,
        plain_mode,
        None,
    )
    .await
}

pub async fn send_message_with_preview(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    text: &str,
    reply_to: Option<i32>,
    silent: bool,
    schedule_date: Option<i32>,
    topic_id: Option<i32>,
    plain_mode: bool,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>,
) -> Result<MessageRow, UiError> {
    let (plain, entities) = if plain_mode {
        prepare_plain_text(text)?
    } else {
        prepare_text(text)?
    };
    send_prepared_text(
        tg,
        slot,
        peer_id,
        plain,
        entities,
        reply_to,
        silent,
        schedule_date,
        topic_id,
        None,
        None,
        link_preview,
    )
    .await
}

pub(crate) fn prepare_plain_text(
    text: &str,
) -> Result<(String, Vec<tl::enums::MessageEntity>), UiError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if trimmed.encode_utf16().count() > MAX_MESSAGE_LEN {
        return Err(UiError::new("MESSAGE_TOO_LONG", "message is too long"));
    }
    Ok((trimmed.to_owned(), Vec::new()))
}

pub(crate) fn prepare_text(text: &str) -> Result<(String, Vec<tl::enums::MessageEntity>), UiError> {
    // Validate what Telegram actually receives: markup delimiters do not count
    // toward the limit, and delimiters alone are an empty message.
    let (plain, entities) = crate::markup::parse(text.trim());
    if plain.trim().is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if plain.encode_utf16().count() > MAX_MESSAGE_LEN {
        return Err(UiError::new("MESSAGE_TOO_LONG", "message is too long"));
    }
    Ok((plain, entities))
}

pub(crate) async fn send_rich_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    markdown: &str,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    let (fallback, rich) = crate::rich_message::prepare_markdown(markdown)?;
    send_prepared_text(
        tg,
        slot,
        peer_id,
        fallback,
        Vec::new(),
        reply_to,
        false,
        None,
        topic_id,
        Some(rich),
        None,
        None,
    )
    .await
}

pub(crate) const MIN_SCHEDULE_LEAD_SECS: i64 = 15;

pub(crate) fn validate_schedule_date_at(
    schedule_date: Option<i32>,
    now_unix: i64,
) -> Result<Option<i32>, UiError> {
    let Some(date) = schedule_date.filter(|&d| d != 0) else {
        return Ok(None);
    };
    if i64::from(date) < now_unix.saturating_add(MIN_SCHEDULE_LEAD_SECS) {
        return Err(UiError::new(
            "SCHEDULE_TOO_SOON",
            "время отложенной отправки должно быть не менее чем через 15 секунд",
        ));
    }
    Ok(Some(date))
}

pub(crate) fn validate_schedule_date(schedule_date: Option<i32>) -> Result<Option<i32>, UiError> {
    if schedule_date.is_none() {
        return Ok(None);
    }
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    validate_schedule_date_at(schedule_date, now_unix)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_prepared_text(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    plain: String,
    entities: Vec<tl::enums::MessageEntity>,
    reply_to: Option<i32>,
    silent: bool,
    schedule_date: Option<i32>,
    topic_id: Option<i32>,
    rich: Option<tl::enums::InputRichMessage>,
    replay: Option<crate::outbox::Replay>,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>,
) -> Result<MessageRow, UiError> {
    if let Some(preview) = &link_preview {
        preview.validate()?;
    }
    if let Some(topic_id) = topic_id {
        crate::forum::validate_topic(peer_id, topic_id)?;
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    crate::outbox::check_replay(tg, &handles, replay)?;
    let schedule_date = validate_schedule_date(schedule_date)?;
    let peer = resolve_peer(&handles, peer_id).await?;
    // **bold**, __italic__, `code`… as typed in Telegram Desktop.
    let mut message = grammers_client::message::InputMessage::new()
        .text(plain.clone())
        .fmt_entities(entities.clone())
        .reply_to(reply_to);
    if let Some(raw) = rich.clone() {
        message = message.rich_message(grammers_client::message::InputRichMessage { raw });
    }
    let random_id = replay.map_or_else(crate::actions::generate_random_id, |replay| {
        replay.random_id
    });
    let disable_previews = tg.settings.snapshot().disable_link_previews
        || link_preview
            .as_ref()
            .is_some_and(|preview| preview.disabled);
    message = message.link_preview(!disable_previews);
    let request = tl::functions::messages::SendMessage {
        no_webpage: disable_previews,
        silent,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: crate::forum::topic_reply_to(topic_id, reply_to),
        message: plain.clone(),
        random_id,
        reply_markup: None,
        entities: (!entities.is_empty()).then_some(entities),
        // Resolving a peer may have consumed the minimum lead time.
        schedule_date: validate_schedule_date(schedule_date)?,
        schedule_repeat_period: None,
        send_as: None,
        noforwards: false,
        update_stickersets_order: false,
        invert_media: !disable_previews
            && link_preview
                .as_ref()
                .is_some_and(|preview| preview.above_text),
        quick_reply_shortcut: None,
        effect: None,
        allow_paid_floodskip: false,
        allow_paid_stars: None,
        suggested_post: None,
        rich_message: rich,
    };
    // Raw invoke: grammers' send_message panics on Combined/TooLong echoes and
    // manufactures id=0. The offline hook fires before classification so no
    // echo variant can bypass ghost-online's offline packet.
    crate::outbox::check_replay(tg, &handles, replay)?;
    let response = if let Some(media) = link_preview
        .as_ref()
        .filter(|_| !disable_previews)
        .and_then(|p| p.media())
    {
        let media_request = tl::functions::messages::SendMedia {
            silent: request.silent,
            background: request.background,
            clear_draft: request.clear_draft,
            noforwards: request.noforwards,
            update_stickersets_order: request.update_stickersets_order,
            invert_media: request.invert_media,
            allow_paid_floodskip: request.allow_paid_floodskip,
            peer: request.peer.clone(),
            reply_to: request.reply_to.clone(),
            media,
            message: request.message.clone(),
            random_id: request.random_id,
            reply_markup: request.reply_markup.clone(),
            entities: request.entities.clone(),
            schedule_date: request.schedule_date,
            schedule_repeat_period: request.schedule_repeat_period,
            send_as: request.send_as.clone(),
            quick_reply_shortcut: request.quick_reply_shortcut.clone(),
            effect: request.effect,
            allow_paid_stars: request.allow_paid_stars,
            suggested_post: request.suggested_post.clone(),
        };
        crate::actions::invoke_accepted(
            || handles.client.invoke(&media_request),
            || crate::actions::schedule_send_offline(tg, &handles),
        )
        .await?
    } else {
        crate::actions::invoke_accepted(
            || handles.client.invoke(&request),
            || crate::actions::schedule_send_offline(tg, &handles),
        )
        .await?
    };
    let pending = crate::actions::accepted_pending_row(peer_id, random_id, plain, reply_to);
    let row = crate::actions::resolve_single_message(
        &handles,
        peer,
        schedule_date.is_some(),
        random_id,
        response,
        message,
        pending,
    )
    .await;
    if schedule_date.is_none() || row.id > 0 {
        // Scheduled messages live in the server's schedule queue until delivery,
        // so they must not be cached as live peer history yet.
        crate::actions::cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
        maybe_mark_read_after_send(
            tg,
            &handles,
            peer_id,
            topic_id,
            Some(row.id),
            reply_to.is_some(),
        )
        .await;
    }
    Ok(row)
}

/// Tells Telegram the chat was read, as official clients do when it is opened.
/// Ghost mode skips only the network side: the chat is still marked read
/// locally, so the unread badge disappears exactly as if it had been sent.
pub async fn mark_read(tg: &Telegram, slot: Option<&str>, peer_id: i64) -> Result<(), UiError> {
    let _ = mark_read_with_watermark(tg, slot, peer_id).await?;
    Ok(())
}

/// Same as [`mark_read`], also returning the highest known positive message ID
/// observed before marking read so OS notifications can be cleared strictly up
/// to that watermark (`clear_chat_up_to`) without discarding newer messages.
pub async fn mark_read_with_watermark(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<Option<i32>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let (exception, watermark, live_rev) = crate::store::with_db_read_async(&handles.db, move |conn| {
        let exc = cache::ghost_exception(conn, peer_id)?;
        let (wm, rev) = cache::dialog_read_snapshot(conn, peer_id)?;
        Ok((exc, wm, rev))
    })
    .await?;
    let mut send = send_read_profile(&tg.settings.privacy_for(&handles.slot), peer_id, exception);
    if send {
        let peer = resolve_peer(&handles, peer_id).await?;
        let exception = crate::store::with_db_read_async(&handles.db, move |conn| {
            cache::ghost_exception(conn, peer_id)
        })
        .await?;
        send = send_read_profile(&tg.settings.privacy_for(&handles.slot), peer_id, exception);
        if send {
            handles.client.mark_as_read(peer).await?;
        }
    }
    with_db_async(&handles.db, move |conn| {
        // Apply unread reset + ghost-read marker atomically ONLY if `dialogs.live_rev`
        // did not advance while the async read RPC ran, preserving newly arrived unread badges.
        let _ = cache::clear_unread_if_rev(conn, peer_id, live_rev, !send)?;
        Ok(())
    })
    .await?;
    tg.recompute_unread();
    Ok(watermark)
}

/// Path of the picture for a message (photo thumbnail, sticker or preview
/// frame), downloading it on first use.
pub async fn message_image(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    let (slot, lease) = tg
        .begin_message_cache_access(slot, peer_id, message_id)
        .await?;
    let handles = tg.handles_for(&slot).await?;
    message_image_with_handles(tg, handles, peer_id, message_id, lease).await
}

pub(crate) async fn message_image_with_handles(
    tg: &Telegram,
    handles: Handles,
    peer_id: i64,
    message_id: i32,
    lease: crate::media_cache::Lease,
) -> Result<String, UiError> {
    let cache_root = tg.cache_dir_for(&handles.slot);
    let dir = cache_root.join("messages");
    // The format is only known once the message is fetched, so look for both.
    for ext in ["jpg", "webp"] {
        let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
        if !lease.cache_path_is_stale(&path) && cache_hit(&path).await {
            media::ensure_account_current(tg, &handles.slot, handles.generation)?;
            return Ok(path_string(path));
        }
    }

    // One shared fetch per (slot, lifecycle, message): concurrent requests for
    // the same picture wait on the leader instead of downloading it twice.
    let key = crate::tg::MediaKey::MessageImage {
        slot: handles.slot.clone(),
        generation: handles.generation,
        peer_id,
        message_id,
    };
    tg.media_flight(key, || async move {
        // A flight that finished between the cache check above and the registry
        // lookup already produced the file; do not fetch it again.
        for ext in ["jpg", "webp"] {
            let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
            if !lease.cache_path_is_stale(&path) && cache_hit(&path).await {
                media::ensure_account_current(tg, &handles.slot, handles.generation)?;
                return Ok(path_string(path));
            }
        }
        // Coalesced per peer: a chat full of photos shares one round-trip.
        // Refetching the message also yields a fresh file reference.
        let message = tg
            .fetch_message_coalesced(&handles, peer_id, message_id)
            .await?
            .ok_or_else(no_picture)?;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        // TTL media has no `image` source by default; when the user opted into
        // keeping it, lift the TTL gate so the picture is fetched like any other.
        let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
        let source = media::message_image(message, allow_ttl).ok_or_else(no_picture)?;
        let path = dir.join(format!("{peer_id}_{message_id}.{}", source.ext));
        let refresh_lease = lease.clone();
        media::fetch_for_account_guarded(tg, &handles, &source, &path, Some(lease)).await?;
        refresh_lease.mark_cache_path_fresh(&path)?;
        Ok(path_string(path))
    })
    .await
}

/// Path of a chat's profile photo, downloading it on first use. A new photo
/// has a new ID and therefore a new file.
pub async fn avatar(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    photo_id: &str,
) -> Result<String, UiError> {
    let photo: i64 = photo_id.parse().map_err(|_| no_picture())?;
    if let Some(req_slot) = slot {
        if tg.is_registered_slot(req_slot)? {
            let generation = tg.lifecycle_gen(req_slot);
            let path = tg
                .cache_dir_for(req_slot)
                .join("avatars")
                .join(format!("{peer_id}_{photo}.jpg"));
            if cache_hit(&path).await {
                media::ensure_account_current(tg, req_slot, generation)?;
                return Ok(path_string(path));
            }
        }
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let cache_root = tg.cache_dir_for(&handles.slot);
    let path = cache_root
        .join("avatars")
        .join(format!("{peer_id}_{photo}.jpg"));
    if cache_hit(&path).await {
        media::ensure_account_current(tg, &handles.slot, handles.generation)?;
        return Ok(path_string(path));
    }

    let key = crate::tg::MediaKey::Avatar {
        slot: handles.slot.clone(),
        generation: handles.generation,
        peer_id,
        photo_id: photo,
    };
    tg.media_flight(key, || async move {
        // A flight that finished since the cache check already wrote the file.
        if cache_hit(&path).await {
            media::ensure_account_current(tg, &handles.slot, handles.generation)?;
            return Ok(path_string(path));
        }
        let peer = resolve_peer(&handles, peer_id).await?;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        media::fetch_for_account(tg, &handles, &media::avatar(peer, photo), &path).await?;
        Ok(path_string(path))
    })
    .await
}

/// Path of a custom emoji's picture, downloading it on first use.
pub async fn custom_emoji(tg: &Telegram, slot: Option<&str>, id: &str) -> Result<String, UiError> {
    let document_id: i64 = id.parse().map_err(|_| no_picture())?;
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let cache_root = tg.cache_dir_for(&handles.slot);
    let path = cache_root.join("emoji").join(format!("{document_id}.webp"));
    if cache_hit(&path).await {
        media::ensure_account_current(tg, &handles.slot, handles.generation)?;
        return Ok(path_string(path));
    }

    let key = crate::tg::MediaKey::CustomEmoji {
        slot: handles.slot.clone(),
        generation: handles.generation,
        document_id,
    };
    tg.media_flight(key, || async move {
        // A flight that finished since the cache check already wrote the file.
        if cache_hit(&path).await {
            media::ensure_account_current(tg, &handles.slot, handles.generation)?;
            return Ok(path_string(path));
        }
        // Batched (50 ms window, up to 200 ids per call) and OUTSIDE the
        // thumbnail pool: one invoke serves a whole emoji keyboard instead of
        // one per emoji, and batching never holds a permit pictures need.
        let source = tg.emoji_document(&handles, document_id).await?;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        media::fetch_for_account(tg, &handles, &source, &path).await?;
        Ok(path_string(path))
    })
    .await
}

/// Path of the full file behind a message (video, audio, original photo),
/// downloading it on first use.
/// Downloads the full file behind a message into the cache, reporting the
/// bytes received so far through `progress`.
pub async fn message_file(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    progress: impl Fn(u64),
) -> Result<String, UiError> {
    message_file_with_mode(tg, slot, peer_id, message_id, false, None, progress).await
}

/// One blocking job per lookup, including when none of the candidate files
/// exist. Preserve extension order and the same regular-file and LRU checks.
async fn cached_message_file(
    dir: &Path,
    peer_id: i64,
    message_id: i32,
    lease: &crate::media_cache::Lease,
) -> Option<String> {
    let dir = dir.to_owned();
    let lease = lease.clone();
    tokio::task::spawn_blocking(move || {
        for ext in crate::media_cache::FILE_EXTENSIONS {
            let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
            if !lease.cache_path_is_stale(&path) {
                if let Ok(meta) = std::fs::symlink_metadata(&path) {
                    if valid_cache_entry(&path, &meta) {
                        return Some(path_string(path));
                    }
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

async fn file_message(
    handles: &Handles,
    peer_id: i64,
    message_id: i32,
) -> Result<(PeerRef, Message), UiError> {
    let peer = resolve_peer(handles, peer_id).await?;
    let message = crate::download::timed(
        "message metadata",
        crate::download::METADATA_TIMEOUT,
        async {
            Ok(handles
                .client
                .get_messages_by_id(peer, &[message_id])
                .await?)
        },
    )
    .await?
    .into_iter()
    .next()
    .flatten()
    .ok_or_else(no_picture)?;
    Ok((peer, message))
}

pub async fn message_file_with_mode(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    auto: bool,
    channel_id: Option<u32>,
    progress: impl Fn(u64),
) -> Result<String, UiError> {
    // Register a viewer before any cache or account lookup can yield. The UI
    // can close its channel while those lookups are pending, and cancellation
    // must already have a token to signal in that interval.
    let viewer_slot = if channel_id.is_some() {
        let slot = match slot {
            Some(slot) => slot.to_owned(),
            None => tg.active_slot_name().await,
        };
        if slot.is_empty() {
            return Err(UiError::new("NOT_AUTHORIZED", "not signed in"));
        }
        crate::tg::validate_slot(&slot)?;
        Some(slot)
    } else {
        None
    };
    let viewer = channel_id
        .zip(viewer_slot.as_deref())
        .map(|(id, slot)| tg.register_file_viewer(slot, peer_id, message_id, id))
        .transpose()?;
    let (slot, lease) = tg
        .begin_message_cache_access(viewer_slot.as_deref().or(slot), peer_id, message_id)
        .await?;
    let interest = viewer.as_ref().map(|v| &v.token);
    let dir = tg.cache_dir_for(&slot).join("files");
    let prepare = async {
        let handles = tg.handles_for(&slot).await?;
        if viewer
            .as_ref()
            .is_some_and(|v| v.generation != handles.generation)
        {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let cached = cached_message_file(&dir, peer_id, message_id, &lease).await;
        // An automatic request must pass policy independently, even if another
        // viewer already started a manual transfer of this same file.
        if auto && cached.is_none() {
            let settings = tg.settings.snapshot();
            if settings.block_dangerous_auto_download || settings.block_archive_auto_download {
                let (_, message) = file_message(&handles, peer_id, message_id).await?;
                let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
                let media = message.media();
                let info = media::describe_media(&message, media.as_ref(), allow_ttl);
                if crate::download::is_auto_download_blocked_with_mime(
                    &info.file_name,
                    media.as_ref().and_then(media::document_mime),
                    settings.block_dangerous_auto_download,
                    settings.block_archive_auto_download,
                ) {
                    return Err(UiError::new(
                        "AUTO_DOWNLOAD_BLOCKED",
                        "automatic download blocked for potentially dangerous file type",
                    ));
                }
            }
        }
        Ok((handles, cached))
    };
    let (handles, cached) = tokio::select! {
        biased;
        () = crate::download::wait_cancelled(interest.map(|t| t.as_ref())) => return Err(crate::download::cancelled_error()),
        result = prepare => result?,
    };
    if let Some(path) = cached {
        return Ok(path);
    }
    let mut call = match interest {
        Some(token) => {
            token.check()?;
            tg.join_file_flight_with_token(
                &slot,
                handles.generation,
                peer_id,
                message_id,
                token.clone(),
            )
        }
        None => tg.join_file_flight(&slot, handles.generation, peer_id, message_id),
    };
    if !call.is_leader() {
        // The follower replays the leader's byte progress while it waits.
        return call.wait(progress).await;
    }
    let shared_cancel = call.shared_cancel();
    let progress_tx = call.progress_sender();
    call.run_leader(|| async move {
        // A previous transfer may have populated the cache since prepare().
        shared_cancel.check()?;
        if let Some(path) = cached_message_file(&dir, peer_id, message_id, &lease).await {
            return Ok(path);
        }
        let (peer, message) = tokio::select! {
            biased;
            () = shared_cancel.cancelled() => return Err(crate::download::cancelled_error()),
            result = file_message(&handles, peer_id, message_id) => result?,
        };
        // Lift the TTL gate when the user opted into keeping self-destructing media.
        let settings_snap = tg.settings.snapshot();
        let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
        let media = message.media();
        let info = media::describe_media(&message, media.as_ref(), allow_ttl);
        if auto
            && crate::download::is_auto_download_blocked_with_mime(
                &info.file_name,
                media.as_ref().and_then(media::document_mime),
                settings_snap.block_dangerous_auto_download,
                settings_snap.block_archive_auto_download,
            )
        {
            return Err(UiError::new(
                "AUTO_DOWNLOAD_BLOCKED",
                "automatic download blocked for potentially dangerous file type",
            ));
        }
        let ext = info.file_ext.ok_or_else(no_picture)?;
        let media = media.ok_or_else(no_picture)?;

        // Full files have their OWN small pool: a burst of open videos can neither
        // stack unbounded chunk pumps nor starve thumbnails (separate semaphore).
        let _permit = tokio::select! {
            biased;
            () = shared_cancel.cancelled() => return Err(crate::download::cancelled_error()),
            permit = tg.file_downloads.acquire() => permit.map_err(UiError::internal)?,
        };
        // A logout during the fetch must not let this task recreate the erased tree.
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        // Cancelled while queued for a permit: bail before touching the disk.
        shared_cancel.check()?;
        tokio::fs::create_dir_all(&dir).await?;
        let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
        let download_client = handles.media_client().clone();
        let refresh_client = handles.client.clone();
        let sink = |bytes: u64| {
            // Followers replay the leader's progress (a no-op without any).
            let _ = progress_tx.send(bytes);
            if !interest.is_some_and(|t| t.is_cancelled()) {
                progress(bytes);
            }
        };
        let sink = &sink;
        let expected_ext = ext;
        let block_dangerous_auto = settings_snap.block_dangerous_auto_download;
        let block_archive_auto = settings_snap.block_archive_auto_download;
        let boost = tg.settings.snapshot().download_boost;
        let download_cancel = std::sync::Arc::clone(&shared_cancel);
        // Capture the source of the final attempt, including a refreshed file reference.
        let video = std::sync::Mutex::new(None);
        let attempted = &video;
        let download_lease = lease.clone();
        let partial = download_with_recovery(
            media,
            &path,
            move |media, partial| {
                *attempted.lock().unwrap_or_else(|e| e.into_inner()) =
                    crate::media_stream::downloaded_video(&media);
                let client = download_client.clone();
                let cancel = std::sync::Arc::clone(&download_cancel);
                let lease = download_lease.clone();
                async move {
                    download_to_boosted_guarded(
                        &client,
                        &media,
                        &partial,
                        sink,
                        Some(cancel),
                        boost,
                        Some(lease),
                    )
                    .await
                }
            },
            move |_| {
                let client = refresh_client.clone();
                async move {
                    let Some(fresh) = refetched_media(&client, peer, message_id, false).await?
                    else {
                        return Ok(None);
                    };
                    // TTL policy, auto-download safety policy, and cache path extension
                    // are fixed at first fetch; an edited message must not bypass them (C-5).
                    if fresh.ephemeral && !allow_ttl {
                        return Ok(None);
                    }
                    if fresh.file_ext != Some(expected_ext) {
                        return Ok(None);
                    }
                    if auto
                        && crate::download::is_auto_download_blocked_with_mime(
                            &fresh.file_name,
                            fresh.mime.as_deref(),
                            block_dangerous_auto,
                            block_archive_auto,
                        )
                    {
                        return Ok(None);
                    }
                    Ok(Some(fresh.media))
                }
            },
        )
        .await?;
        // Serialize the final cache publication against logout/adopt. Keep the
        // gate through capture and rename so a slot directory cannot move
        // between the lifecycle check and the file becoming visible.
        let _slot_db = tg.lock_slot_db(&handles.slot).await;
        // A logout during the download must not publish the file into a tree the
        // erase already removed (or is about to).
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let full_file = if let Some(doc) = video.into_inner().unwrap_or_else(|e| e.into_inner()) {
            let source = partial.clone();
            let target = path.clone();
            let slot = handles.slot.clone();
            let generation = handles.generation;
            tauri::async_runtime::spawn_blocking(move || {
                crate::media_stream::FullFile::capture(&slot, &source, target, generation, doc)
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        tokio::fs::rename(&partial, &path).await?;
        lease.mark_cache_path_fresh(&path)?;
        if let Some(file) = full_file {
            file.remember();
        }
        // The eviction walk stats every file in `files/`; that must not run on
        // the async worker right after each download, so it goes to the
        // blocking pool (fire and forget: a missed trim is caught by the next).
        let keep = path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // Single-flight + debounce: skip if a walk is already running; the next
            // download's trim catches up, so concurrent downloads don't stack walks.
            // Recover a poisoned lock so one panic cannot disable eviction forever.
            let _guard = match TRIM_RUNNING.try_lock() {
                Ok(guard) => guard,
                Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => return,
            };
            trim_cache(&dir, FILE_CACHE_LIMIT, &keep);
        });
        Ok(path_string(path))
    })
    .await
}

fn validate_burn(current: bool, expected_ttl: bool, actual_ttl: bool) -> Result<(), UiError> {
    if !current {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    if expected_ttl != actual_ttl {
        return Err(UiError::new(
            "SETTINGS_CHANGED",
            "privacy settings changed; please confirm again",
        ));
    }
    Ok(())
}

fn require_preserved_original<T>(file: Option<T>) -> Result<T, UiError> {
    file.ok_or_else(|| {
        UiError::new(
            "MEDIA_PRESERVATION_FAILED",
            "the media could not be preserved; burn aborted",
        )
    })
}

/// Manually destroys a self-destructing message ("burn"). With `save_ttl`
/// on, the media is preserved FIRST (local cache, then a best-effort
/// download) so the user keeps a copy; then the server-side destroy is
/// triggered: incoming media burns through the read receipt that starts its
/// timer, own messages are revoked outright. Irreversible — the UI confirms
/// before calling this.
pub async fn burn_ephemeral(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<String>, UiError> {
    // Bind to the account the window captured: a burn is irreversible, so it
    // must never land on whichever account happens to be active at RPC time.
    let handles = tg.handles_for(slot).await?;
    let save_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
    let validate = || {
        validate_burn(
            tg.slot_is_current(&handles.slot, handles.generation),
            save_ttl,
            tg.settings.privacy_for(&handles.slot).save_ttl,
        )
    };
    let peer = resolve_peer(&handles, peer_id).await?;
    let message = crate::download::timed(
        "message metadata",
        crate::download::METADATA_TIMEOUT,
        async {
            Ok(handles
                .client
                .get_messages_by_id(peer, &[message_id])
                .await?)
        },
    )
    .await?
    .into_iter()
    .next()
    .flatten()
    .ok_or_else(|| UiError::new("MEDIA_EMPTY", "the message is not available"))?;
    let media = message
        .media()
        .ok_or_else(|| UiError::new("MEDIA_NOT_EPHEMERAL", "the message has no media"))?;
    if !media::is_ephemeral(&media) {
        return Err(UiError::new(
            "MEDIA_NOT_EPHEMERAL",
            "the message is not self-destructing",
        ));
    }
    // Incoming channel posts burn from their post date, not from a read
    // receipt — "burning" one would only hide the row until the next sync.
    if !message.outgoing() && peer.id.kind() == PeerKind::Channel {
        return Err(UiError::new(
            "MEDIA_NOT_BURNABLE",
            "channel posts cannot be burned manually",
        ));
    }
    validate()?;
    let preserved_path = if save_ttl {
        let dir = tg.cache_dir_for(&handles.slot);
        let info = media::describe_media(&message, Some(&media), true);
        let ext = info
            .file_ext
            .map(str::to_owned)
            .unwrap_or_else(|| media::media_preservation_ext(&media));
        let expected = media
            .size()
            .map(|size| size as u64)
            .filter(|size| *size > 0);
        let cache_dir = dir.clone();
        let cached_ext = ext.clone();
        let cached = tauri::async_runtime::spawn_blocking(move || {
            media_copy::stage_cached_ttl(&cache_dir, peer_id, message_id, &cached_ext, expected)
        })
        .await
        .map_err(UiError::internal)?;
        // `TtlOriginal` removes its staging file in `Drop`. Leave validation
        // until `record()` runs on the blocking pool, so a stale slot cannot
        // cause that synchronous cleanup to run on a Tokio worker.
        let staged = if let Some(file) = cached {
            file
        } else {
            // A poster or an incomplete file cannot fulfill the preservation promise.
            let target = media_copy::target_path(&dir, peer_id, message_id, &ext);
            tauri::async_runtime::spawn_blocking(move || {
                media_copy::prepare_destination_dir(&dir, peer_id)
            })
            .await
            .map_err(UiError::internal)??;
            let _permit = tg
                .file_downloads
                .acquire()
                .await
                .map_err(UiError::internal)?;
            validate()?;
            let download_client = handles.media_client().clone();
            let refresh_client = handles.client.clone();
            let expected_ext = ext;
            let download = download_with_recovery(
                media,
                &target,
                move |media, partial| {
                    let client = download_client.clone();
                    async move { download_to(&client, &media, &partial, |_| {}, None).await }
                },
                move |_| {
                    let client = refresh_client.clone();
                    let expected_ext = expected_ext.clone();
                    async move {
                        let Some(fresh) = refetched_media(&client, peer, message_id, false).await?
                        else {
                            return Ok(None);
                        };
                        let (media, fresh_ext) = (fresh.media, fresh.file_ext);
                        // Burn preserves TTL by design, but a format change
                        // would write into the old path (C-5).
                        let fresh_resolved = fresh_ext
                            .map(str::to_owned)
                            .unwrap_or_else(|| media::media_preservation_ext(&media));
                        if !fresh.ephemeral || fresh_resolved != expected_ext {
                            return Ok(None);
                        }
                        Ok(Some(media))
                    }
                },
            )
            .await;
            let staged = match download {
                Ok(partial) => tauri::async_runtime::spawn_blocking(move || {
                    media_copy::TtlOriginal::downloaded(partial, &target, expected)
                })
                .await
                .map_err(UiError::internal)?,
                Err(_) => None,
            };
            require_preserved_original(staged)?
        };
        // Staging can take arbitrarily long. Publish under the same account and
        // privacy choice on the blocking pool before issuing the RPC.
        let db = handles.db.clone();
        let slot_guard = tg.slot_generation_guard(&handles.slot, handles.generation);
        let settings = std::sync::Arc::clone(&tg.settings);
        let slot = handles.slot.clone();
        Some(
            tauri::async_runtime::spawn_blocking(move || {
                let validate = || {
                    let Some(actual_ttl) =
                        slot_guard.run_if_current(|| settings.privacy_for(&slot).save_ttl)
                    else {
                        return validate_burn(false, save_ttl, save_ttl);
                    };
                    validate_burn(true, save_ttl, actual_ttl)
                };
                staged.record(&db, peer_id, message_id, validate)
            })
            .await
            .map_err(UiError::internal)??,
        )
    } else {
        None
    };
    validate()?;
    let _deletion = handles
        .ui
        .track_local_deletion(peer_id, &[message_id], save_ttl);
    if message.outgoing() {
        if peer.id.kind() == PeerKind::Channel {
            handles.client.delete_messages(peer, &[message_id]).await?;
        } else {
            handles
                .client
                .invoke(&tl::functions::messages::DeleteMessages {
                    revoke: true,
                    id: vec![message_id],
                })
                .await?;
        }
    } else {
        // The read receipt starts the server's destroy timer for the media.
        handles
            .client
            .invoke(&tl::functions::messages::ReadMessageContents {
                id: vec![message_id],
            })
            .await?;
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    handles
        .ui
        .commit_local_deletion_with_snapshots_async(
            &handles.db,
            peer_id,
            &[message_id],
            save_ttl,
            &[],
        )
        .await?;
    Ok(preserved_path)
}

/// Returns only an already-preserved copy: Telegram cannot supply the original
/// after deletion, and this command must never trigger a network download.
pub async fn deleted_media_path(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    use rusqlite::{OptionalExtension, params};

    let Handles { db, .. } = crate::actions::handles_for_action(tg, slot).await?;
    crate::store::with_db_read_async(&db, move |conn| {
        conn.query_row(
            "SELECT media_path FROM messages WHERE peer_id = ?1 AND id = ?2",
            params![peer_id, message_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
    })
    .await?
    .flatten()
    .ok_or_else(|| UiError::new("MEDIA_EMPTY", "not saved"))
}

/// Videos and audio kept for replay; beyond this the oldest go first.
const FILE_CACHE_LIMIT: u64 = 500 * 1024 * 1024;

const TOUCH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Refreshes a cached file's modification time (best effort: a locked or
/// vanished file just keeps its old mtime). Opens the file for writing
/// without truncating — the content is untouched, only the timestamp moves.
/// A hit younger than a day is left alone: the mtime only orders LRU
/// eviction, so re-touching every hot read is wasted I/O.
fn touch(path: &std::path::Path) {
    let recent = std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < TOUCH_INTERVAL);
    if recent {
        return;
    }
    let _ = std::fs::File::options()
        .write(true)
        .open(path)
        .and_then(|file| file.set_modified(std::time::SystemTime::now()));
}

/// Offloads `touch()` onto Tokio's blocking pool so async cache-hit paths never
/// stall async workers on synchronous filesystem open/utimes syscalls.
fn spawn_touch(path: std::path::PathBuf) {
    tauri::async_runtime::spawn_blocking(move || touch(&path));
}

/// Returns true when `path` is a cached regular file, scheduling `spawn_touch`
/// ONLY when its mtime is older than 24 hours (zero `spawn_blocking` tasks on
/// fresh hits).
async fn cache_hit(path: &Path) -> bool {
    let Ok(meta) = tokio::fs::symlink_metadata(path).await else {
        return false;
    };
    valid_cache_entry(path, &meta)
}

fn valid_cache_entry(path: &Path, meta: &std::fs::Metadata) -> bool {
    if !meta.is_file() || crate::tg::is_link(meta) || meta.len() == 0 {
        return false;
    }
    let recent = meta
        .modified()
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < TOUCH_INTERVAL);
    if !recent {
        spawn_touch(path.to_path_buf());
    }
    true
}

/// An abandoned partial download older than this is reclaimed; a fresher one
/// is still downloading and must never be evicted.
const STALE_PART_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// Only one eviction walk runs at a time. Full downloads skip a busy sweep.
/// Thumbnail sweeps wait so that one account cannot suppress another's walk.
static TRIM_RUNNING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Debounced thumbnail cache trimmer: runs every 64 newly written thumbnails
/// on the blocking pool. All thumbnail producers use the same schedule.
pub(crate) fn maybe_trim_thumbnails(tg: &Telegram, handles: &Handles, keep: &Path) {
    let Some(ticket) = tg.record_thumbnail_write(&handles.slot, handles.generation) else {
        return;
    };
    let cache_root = tg.cache_dir_for(&handles.slot);
    let keep = keep.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        // Two accounts can reach their thresholds at once. Serialize these
        // infrequent walks instead of dropping one account's only sweep.
        let _guard = TRIM_RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if ticket.upgrade().is_some() {
            trim_thumbnail_dirs(&cache_root, &keep);
        }
    });
}

fn trim_thumbnail_dirs(cache_root: &Path, keep: &Path) {
    use crate::media_cache::open_directory;

    let Some(parent) = cache_root.parent() else {
        return;
    };
    let Ok(Some(root)) = open_directory(parent, None) else {
        return;
    };
    let Ok(Some(account)) = open_directory(cache_root, Some(&root)) else {
        return;
    };
    for (tree, limit) in media::THUMBNAIL_CACHES {
        let path = cache_root.join(tree);
        // Keep the directory pinned during the walk. Use the original spelling
        // so that the freshly written path still compares equal on Windows.
        let Ok(Some(_dir)) = open_directory(&path, Some(&account)) else {
            continue;
        };
        trim_cache(&path, limit, keep);
    }
}

/// Deletes the least recently written files in `dir` until it holds at most
/// `limit` bytes. `keep` (the file just fetched) is never deleted. In-flight
/// partial downloads (`.part`/`.oxipart`) are spared from eviction; only ones
/// abandoned past `STALE_PART_AGE` are reclaimed.
fn trim_cache(dir: &std::path::Path, limit: u64, keep: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    let mut files = Vec::new();
    let mut total = 0;
    for entry in entries.filter_map(Result::ok) {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        // Store the shared directory prefix only once, even for large caches.
        let name = entry.file_name();
        let is_partial = std::path::Path::new(&name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext == "part" || ext == "oxipart");
        if is_partial {
            // Reclaim only abandoned partials; a fresh one is still downloading.
            if now
                .duration_since(modified)
                .is_ok_and(|age| age >= STALE_PART_AGE)
            {
                let _ = std::fs::remove_file(entry.path());
            }
            continue;
        }
        total += meta.len();
        files.push((modified, meta.len(), name));
    }
    if total <= limit {
        return;
    }
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, len, name) in files {
        if total <= limit {
            break;
        }
        let path = dir.join(name);
        if path != keep && std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// The exact byte length a parallel download chunk must have: full chunks
/// except the final remainder. A short chunk means the server/CDN ended early
/// and the preallocated file would contain a zero-filled hole (C11).
fn expected_chunk_len(size: u64, index: i32, parts: i32, chunk: u64) -> u64 {
    if index == parts - 1 {
        size - u64::from(index as u32) * chunk
    } else {
        chunk
    }
}

/// One positional OS write: `seek_write` on Windows, `write_at` on Unix.
/// Both take `&self`, so parallel workers share one `Arc<File>` with no
/// mutex and no shared cursor.
#[cfg(windows)]
fn positional_write(file: &std::fs::File, buf: &[u8], at: u64) -> std::io::Result<usize> {
    use std::os::windows::fs::FileExt;
    file.seek_write(buf, at)
}

#[cfg(unix)]
fn positional_write(file: &std::fs::File, buf: &[u8], at: u64) -> std::io::Result<usize> {
    use std::os::unix::fs::FileExt;
    file.write_at(buf, at)
}

#[cfg(not(any(windows, unix)))]
fn positional_write(file: &std::fs::File, buf: &[u8], at: u64) -> std::io::Result<usize> {
    let _ = (file, buf, at);
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "positional writes need Windows or Unix",
    ))
}

/// Writes the whole `chunk` at `offset`. The OS may accept fewer bytes than
/// offered: complete the write in a loop instead of leaving a silent short
/// write (a zero-filled hole in the preallocated file, C11).
fn write_chunk_at(file: &std::fs::File, chunk: &[u8], offset: u64) -> std::io::Result<()> {
    write_all_at(|buf, at| positional_write(file, buf, at), chunk, offset)
}

/// The positional short-write loop over an injected write step: every accepted
/// prefix advances the offset, and a zero-byte acceptance is a hard error
/// (never a silent hole). Split out so a mock can return partial writes.
fn write_all_at<W>(mut write: W, chunk: &[u8], offset: u64) -> std::io::Result<()>
where
    W: FnMut(&[u8], u64) -> std::io::Result<usize>,
{
    let mut written = 0usize;
    while written < chunk.len() {
        let n = write(&chunk[written..], offset + written as u64)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "the chunk write stopped before the end",
            ));
        }
        written += n;
    }
    Ok(())
}

/// Runs one chunk write on the blocking pool: a slow disk must not park the
/// async workers that also serve updates and IPC. The cancel token is
/// re-checked INSIDE the closure, so a viewer closed while the task sat in
/// the queue aborts before any bytes reach the disk.
async fn write_chunk(
    file: std::sync::Arc<std::fs::File>,
    cancel: Option<std::sync::Arc<crate::download::CancelToken>>,
    chunk: Vec<u8>,
    offset: u64,
    lease: Option<crate::media_cache::Lease>,
) -> Result<(), UiError> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), UiError> {
        let _lease = lease;
        if let Some(token) = &cancel {
            token.check()?;
        }
        write_chunk_at(&file, &chunk, offset)?;
        Ok(())
    })
    .await
    .map_err(UiError::internal)?
}

/// Downloads `media` to `path`, several 512 KB chunks at a time (as
/// official clients do: one request after another is slow on a far data
/// centre), reporting the bytes received so far. Memory stays at a few chunks.
/// Every chunk wait is bounded (`FILE_CHUNK_TIMEOUT`) so a dead connection
/// errors out and returns the caller's permit; `cancel` (the viewer's token)
/// is checked between chunks and also wakes a parked chunk request at once.
/// All disk I/O (create, preallocate, chunk writes) runs on the blocking pool.
pub(crate) async fn download_to(
    client: &grammers_client::Client,
    media: &grammers_client::media::Media,
    path: &std::path::Path,
    progress: impl Fn(u64),
    cancel: Option<std::sync::Arc<crate::download::CancelToken>>,
) -> Result<(), UiError> {
    download_to_boosted(client, media, path, progress, cancel, 0).await
}

pub(crate) async fn download_to_boosted(
    client: &grammers_client::Client,
    media: &grammers_client::media::Media,
    path: &std::path::Path,
    progress: impl Fn(u64),
    cancel: Option<std::sync::Arc<crate::download::CancelToken>>,
    boost: u8,
) -> Result<(), UiError> {
    download_to_boosted_guarded(client, media, path, progress, cancel, boost, None).await
}

async fn download_to_boosted_guarded(
    client: &grammers_client::Client,
    media: &grammers_client::media::Media,
    path: &std::path::Path,
    progress: impl Fn(u64),
    cancel: Option<std::sync::Arc<crate::download::CancelToken>>,
    boost: u8,
    lease: Option<crate::media_cache::Lease>,
) -> Result<(), UiError> {
    download_to_boosted_guarded_capped(client, media, path, progress, cancel, boost, lease, None)
        .await
}

pub(crate) fn check_pdf_metadata_size(size: Option<u64>, max_bytes: u64) -> Result<(), UiError> {
    if let Some(actual) = size {
        if actual > max_bytes {
            return Err(UiError::new(
                "PDF_TOO_LARGE",
                format!("PDF exceeds maximum allowed size ({actual} > {max_bytes} bytes)"),
            ));
        }
    }
    Ok(())
}

fn check_pdf_cache_hit(
    size: Option<u64>,
    max_bytes: u64,
    cancel: Option<&SaveCancelHandle>,
) -> Result<(), UiError> {
    check_pdf_metadata_size(size, max_bytes)?;
    if let Some(cancel) = cancel {
        cancel.check()?;
    }
    Ok(())
}

fn cached_pdf_has_header(path: &Path) -> bool {
    use std::io::Read;
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mut probe = [0u8; 1024];
    let Ok(read) = file.take(probe.len() as u64).read(&mut probe) else {
        return false;
    };
    probe[..read].windows(5).any(|window| window == b"%PDF-")
}

pub(crate) fn check_pdf_stream_size(
    written: u64,
    chunk_len: u64,
    max_bytes: u64,
) -> Result<u64, UiError> {
    let next = written.checked_add(chunk_len).ok_or_else(|| {
        UiError::new("PDF_TOO_LARGE", "PDF download exceeded maximum supported size")
    })?;
    if next > max_bytes {
        return Err(UiError::new(
            "PDF_TOO_LARGE",
            format!("PDF download exceeded maximum allowed size ({next} > {max_bytes} bytes)"),
        ));
    }
    Ok(next)
}

async fn download_to_boosted_guarded_capped(
    client: &grammers_client::Client,
    media: &grammers_client::media::Media,
    path: &std::path::Path,
    progress: impl Fn(u64),
    cancel: Option<std::sync::Arc<crate::download::CancelToken>>,
    boost: u8,
    lease: Option<crate::media_cache::Lease>,
    max_bytes_cap: Option<u64>,
) -> Result<(), UiError> {
    use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};

    /// grammers' chunk size for `iter_download`.
    const CHUNK: u64 = 512 * 1024;

    if let Some(token) = cancel.as_deref() {
        token.check()?;
    }

    let known_size = media.size().map(|size| size as u64);
    if let Some(cap) = max_bytes_cap {
        check_pdf_metadata_size(known_size, cap)?;
    }
    let Some(size) = known_size.filter(|size| *size > CHUNK) else {
        // Small or of unknown size: one request after another is fine. Each
        // chunk still lands via the blocking pool, at its sequential offset.
        let file = {
            let path = path.to_path_buf();
            let lease = lease.clone();
            let cancel_open = cancel.clone();
            tauri::async_runtime::spawn_blocking(move || -> Result<std::fs::File, UiError> {
                let _lease = lease;
                if let Some(token) = cancel_open.as_deref() {
                    token.check()?;
                }
                Ok(std::fs::File::create(&path)?)
            })
            .await
            .map_err(UiError::internal)??
        };
        let file = std::sync::Arc::new(file);
        let mut download = crate::download::SafeDownloadIter::new(client.clone(), media);
        const MAX_SEQUENTIAL_DOWNLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
        let max_bytes = known_size
            .map(|expected| expected.min(MAX_SEQUENTIAL_DOWNLOAD_BYTES))
            .unwrap_or(MAX_SEQUENTIAL_DOWNLOAD_BYTES);
        let mut done = 0u64;
        loop {
            if let Some(token) = &cancel {
                token.check()?;
            }
            let Some(chunk) = crate::download::guarded_chunk(
                cancel.as_deref(),
                crate::download::FILE_CHUNK_TIMEOUT,
                download.next(),
            )
            .await?
            else {
                break;
            };
            let len = chunk.len() as u64;
            let next_done = if let Some(cap) = max_bytes_cap {
                check_pdf_stream_size(done, len, cap)?
            } else {
                done.checked_add(len).ok_or_else(|| {
                    UiError::new(
                        "MEDIA_TOO_LARGE",
                        "download exceeded maximum supported file size",
                    )
                })?
            };
            if next_done > max_bytes {
                return Err(UiError::new(
                    "MEDIA_TOO_LARGE",
                    "download exceeded expected or maximum file size",
                ));
            }
            write_chunk(
                std::sync::Arc::clone(&file),
                cancel.clone(),
                chunk,
                done,
                lease.clone(),
            )
            .await?;
            done = next_done;
            progress(done);
        }
        // A known-size file that ended short is corrupt, not complete (C11).
        if let Some(expected) = known_size {
            if done != expected {
                return Err(UiError::new(
                    "MEDIA_INCOMPLETE",
                    "the download ended before the expected size",
                ));
            }
        }
        return Ok(());
    };

    // Create and preallocate off the async workers too: set_len on a big file
    // is sync disk I/O.
    let file = {
        let path = path.to_path_buf();
        let lease = lease.clone();
        let cancel_open = cancel.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<std::fs::File, UiError> {
            let _lease = lease;
            if let Some(token) = cancel_open.as_deref() {
                token.check()?;
            }
            let file = std::fs::File::create(&path)?;
            file.set_len(size)?;
            Ok(file)
        })
        .await
        .map_err(UiError::internal)??
    };
    // Positional writes take &self: up to 12 workers share one handle, no mutex.
    let file = std::sync::Arc::new(file);
    let parts = size.div_ceil(CHUNK) as i32;
    let next = std::sync::Arc::new(AtomicI32::new(0));
    let done = std::sync::Arc::new(AtomicU64::new(0));
    let shared_dc = std::sync::Arc::new(crate::download::SharedDcState::new(
        grammers_client::media::Downloadable::dc_id(media),
    ));
    let worker_count = crate::download::boost_worker_count(boost)
        .min(parts.max(1) as usize)
        .max(1);
    let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel::<u64>();
    let mut set = tokio::task::JoinSet::new();

    for _ in 0..worker_count {
        let client = client.clone();
        let media = media.clone();
        let file = std::sync::Arc::clone(&file);
        let shared_dc = std::sync::Arc::clone(&shared_dc);
        let next = std::sync::Arc::clone(&next);
        let done = std::sync::Arc::clone(&done);
        let cancel = cancel.clone();
        let lease = lease.clone();
        let progress_tx = progress_tx.clone();
        set.spawn(async move {
            loop {
                if let Some(token) = &cancel {
                    token.check()?;
                }
                let index = next.fetch_add(1, Ordering::Relaxed);
                if index >= parts {
                    return Ok::<(), UiError>(());
                }
                let chunk = crate::download::guarded_chunk(
                    cancel.as_deref(),
                    crate::download::FILE_CHUNK_TIMEOUT,
                    async {
                        crate::download::SafeDownloadIter::with_shared_dc(
                            client.clone(),
                            &media,
                            std::sync::Arc::clone(&shared_dc),
                        )
                        .skip_chunks(index)
                        .next()
                        .await
                    },
                )
                .await?
                // An early end is an error, not a zero-filled hole: a silent
                // short write would corrupt the cached (or preserved) file.
                .ok_or_else(|| UiError::new("MEDIA_EMPTY", "the download ended early"))?;
                let expected = expected_chunk_len(size, index, parts, CHUNK);
                if chunk.len() as u64 != expected {
                    return Err(UiError::new(
                        "MEDIA_INCOMPLETE",
                        "the download returned a short chunk",
                    ));
                }
                let len = chunk.len() as u64;
                write_chunk(
                    std::sync::Arc::clone(&file),
                    cancel.clone(),
                    chunk,
                    u64::from(index as u32) * CHUNK,
                    lease.clone(),
                )
                .await?;
                let total = done.fetch_add(len, Ordering::Relaxed) + len;
                let _ = progress_tx.send(total);
            }
        });
    }
    drop(progress_tx);

    let mut high_water = 0;
    let mut report = |total| {
        if total > high_water {
            high_water = total;
            progress(total);
        }
    };
    let mut progress_open = true;
    loop {
        tokio::select! {
            maybe_bytes = progress_rx.recv(), if progress_open => {
                match maybe_bytes {
                    Some(total) => report(total),
                    None => progress_open = false,
                }
            }
            joined = set.join_next() => {
                match joined {
                    Some(Ok(Ok(()))) => {}
                    Some(Ok(Err(err))) => {
                        set.abort_all();
                        while set.join_next().await.is_some() {}
                        return Err(err);
                    }
                    Some(Err(join_err)) => {
                        set.abort_all();
                        while set.join_next().await.is_some() {}
                        return Err(UiError::internal(join_err));
                    }
                    None => break,
                }
            }
        }
    }
    while let Ok(total) = progress_rx.try_recv() {
        report(total);
    }
    Ok(())
}

/// Downloads a message's full media into a fresh per-attempt partial beside
/// `target`, recovering once from Telegram's FILE_REFERENCE_EXPIRED by
/// refreshing the source (the caller re-fetches the message). Returns the
/// winning partial path on success; every other error — transport, storage, any
/// other RPC — is returned at once and leaves no partial file behind.
async fn download_with_recovery<S, D, R, DFut, RFut>(
    source: S,
    target: &Path,
    download: D,
    refresh: R,
) -> Result<PathBuf, UiError>
where
    S: Clone,
    D: Fn(S, PathBuf) -> DFut,
    R: FnOnce(S) -> RFut,
    DFut: std::future::Future<Output = Result<(), UiError>>,
    RFut: std::future::Future<Output = Result<Option<S>, UiError>>,
{
    // Attempt N's chunk writes run on the blocking pool (e.g. inside
    // `download_to_boosted`'s aborted JoinSet) and can still hold open file
    // handles briefly on Windows. Reusing the same partial path after
    // `remove_file` triggers `STATUS_DELETE_PENDING` (Access Denied). Giving
    // every attempt its own `media::unique_partial(target)` completely avoids
    // path reuse and guarantees orphaned writes never land in the retry file.
    let current = std::sync::Mutex::new(None::<PathBuf>);
    let attempt = |source: S| {
        let partial = media::unique_partial(target);
        if let Some(prev) = current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(partial.clone())
        {
            let _ = std::fs::remove_file(&prev);
        }
        download(source, partial)
    };
    let result = media::with_fresh_reference(source, attempt, refresh).await;
    let final_partial = current.into_inner().unwrap_or_else(|e| e.into_inner());
    match result {
        Ok(()) => Ok(final_partial.expect("at least one download attempt ran")),
        Err(err) => {
            if let Some(path) = final_partial {
                let _ = std::fs::remove_file(&path);
            }
            Err(err)
        }
    }
}

struct RefetchedMedia {
    media: grammers_client::media::Media,
    file_ext: Option<&'static str>,
    ephemeral: bool,
    file_name: String,
    mime: Option<String>,
}

/// Re-fetches a message's media so a download can retry with a fresh file
/// reference (the `preserve_message` pattern). Returns the media, its current
/// file extension, auto-download metadata and whether it became self-destructing —
/// a retry must not write a changed format into the old path or bypass the TTL /
/// auto-download safety policy (C-5).
/// `None` when the message is gone server-side or carries no media.
async fn refetched_media(
    client: &grammers_client::Client,
    peer: PeerRef,
    message_id: i32,
    exporting: bool,
) -> Result<Option<RefetchedMedia>, UiError> {
    let message = crate::download::timed(
        "message metadata",
        crate::download::METADATA_TIMEOUT,
        async { Ok(client.get_messages_by_id(peer, &[message_id]).await?) },
    )
    .await?
    .into_iter()
    .next()
    .flatten();
    let Some(message) = message else {
        return Ok(None);
    };
    if exporting {
        check_export_policy(Some(false), raw_message_export_protection(&message.raw))?;
    }
    let Some(media) = message.media() else {
        return Ok(None);
    };
    let info = media::describe_media(&message, Some(&media), true);
    let mime = media::document_mime(&media).map(str::to_owned);
    let ephemeral = media::is_ephemeral(&media);
    Ok(Some(RefetchedMedia {
        media,
        file_ext: info.file_ext,
        ephemeral,
        file_name: info.file_name,
        mime,
    }))
}

/// Finds a locally available attachment and its TTL flag, without asking
/// Telegram. Preserved rows win; the ordinary full-file cache is next.
async fn local_attachment(
    db: &Db,
    cache_dir: &Path,
    peer_id: i64,
    message_id: i32,
) -> Option<(PathBuf, bool)> {
    let cached = crate::store::with_db_read_async(db, move |conn| {
        conn.query_row(
            "SELECT media_path, ephemeral FROM messages WHERE peer_id = ?1 AND id = ?2",
            rusqlite::params![peer_id, message_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, bool>(1)?)),
        )
        .optional()
    })
    .await
    .ok()?;
    if let Some((media_path, ephemeral)) = cached {
        if let Some(path) = media_path {
            let path = PathBuf::from(path);
            if path.is_file() {
                return Some((path, ephemeral));
            }
        }
        let files = cache_dir.join("files");
        for ext in ["mp4", "mov", "mkv", "webm", "ogg", "mp3", "m4a", "jpg"] {
            let path = files.join(format!("{peer_id}_{message_id}.{ext}"));
            if path.is_file() {
                return Some((path, ephemeral));
            }
        }
    }
    None
}

/// The cached row's album id, if any: "save all" of an album must route its
/// per-item saves into the batch pool even when the file is not cached yet.
async fn cached_grouped_id(db: &Db, peer_id: i64, message_id: i32) -> Option<String> {
    crate::store::with_db_read_async(db, move |conn| {
        conn.query_row(
            "SELECT grouped_id FROM messages WHERE peer_id = ?1 AND id = ?2",
            rusqlite::params![peer_id, message_id],
            |row| row.get::<_, Option<String>>(0),
        )
    })
    .await
    .ok()?
}

pub(crate) struct ExportFolders {
    pub downloads: Option<PathBuf>,
    pub documents: Option<PathBuf>,
    pub view_once: bool,
}

fn reserve_export_path(folders: &ExportFolders, name: &str) -> Result<(PathBuf, PathBuf), UiError> {
    let download = folders
        .downloads
        .as_ref()
        .filter(|dir| dir.is_dir())
        .map(|dir| {
            if folders.view_once {
                dir.join(env!("CARGO_PKG_NAME")).join("View Once")
            } else {
                dir.clone()
            }
        });
    let fallback = folders.documents.as_ref().map(|dir| {
        if folders.view_once {
            dir.join(env!("CARGO_PKG_NAME")).join("View Once")
        } else {
            dir.join(env!("CARGO_PKG_NAME"))
        }
    });
    for dir in [download, fallback].into_iter().flatten() {
        if let Ok(reservation) =
            std::fs::create_dir_all(&dir).and_then(|_| reserve_path(&dir, name))
        {
            return Ok(reservation);
        }
    }
    Err(UiError::new(
        "MEDIA_EXPORT_DIRECTORY",
        "neither Downloads nor Documents/project_alpha is writable",
    ))
}

pub(crate) fn raw_message_export_protection(message: &tl::enums::Message) -> Option<bool> {
    match message {
        tl::enums::Message::Message(message) => Some(message.noforwards),
        _ => None,
    }
}

fn raw_chat_export_protection(chat: &tl::enums::Chat) -> Option<(PeerId, bool)> {
    match chat {
        tl::enums::Chat::Chat(chat) => Some((PeerId::chat(chat.id)?, chat.noforwards)),
        tl::enums::Chat::Channel(channel) if !channel.min || channel.noforwards => {
            Some((PeerId::channel(channel.id)?, channel.noforwards))
        }
        _ => None,
    }
}

fn check_export_policy(peer: Option<bool>, message: Option<bool>) -> Result<(), UiError> {
    if peer == Some(true) || message == Some(true) {
        Err(UiError::new(
            "MEDIA_PROTECTED",
            "the media is protected from saving",
        ))
    } else if peer == Some(false) && message == Some(false) {
        Ok(())
    } else {
        Err(UiError::new(
            "MEDIA_PROTECTION_UNKNOWN",
            "the media protection could not be verified",
        ))
    }
}

pub(crate) fn check_cached_export_denial(
    db: &Db,
    peer_id: i64,
    message_id: i32,
) -> Result<(), UiError> {
    let (peer, message) = with_db(db, |conn| cache::export_policy(conn, peer_id, message_id))?;
    check_export_policy(Some(peer.unwrap_or(false)), Some(message.unwrap_or(false)))
}

pub(crate) async fn check_cached_export_denial_async(
    db: &Db,
    peer_id: i64,
    message_id: i32,
) -> Result<(), UiError> {
    let (peer, message) = crate::store::with_db_read_async(db, move |conn| {
        cache::export_policy(conn, peer_id, message_id)
    })
    .await?;
    check_export_policy(Some(peer.unwrap_or(false)), Some(message.unwrap_or(false)))
}

pub(crate) async fn check_cached_export_denials_async(
    db: &Db,
    peer_id: i64,
    message_ids: Vec<i32>,
) -> Result<(), UiError> {
    let policies = crate::store::with_db_read_async(db, move |conn| {
        message_ids
            .into_iter()
            .map(|message_id| cache::export_policy(conn, peer_id, message_id))
            .collect::<rusqlite::Result<Vec<_>>>()
    })
    .await?;
    for (peer, message) in policies {
        check_export_policy(Some(peer.unwrap_or(false)), Some(message.unwrap_or(false)))?;
    }
    Ok(())
}

fn user_export_protected(user: &tl::types::UserFull) -> bool {
    user.noforwards_my_enabled || user.noforwards_peer_enabled
}

fn find_chat_export_protection(chats: &[tl::enums::Chat], peer: PeerId) -> Option<bool> {
    chats
        .iter()
        .filter_map(raw_chat_export_protection)
        .find_map(|(id, protected)| (id == peer).then_some(protected))
}

pub(crate) async fn live_peer_export_protection(
    handles: &Handles,
    peer: PeerRef,
) -> Result<Option<bool>, UiError> {
    crate::download::timed(
        "chat export policy",
        crate::download::METADATA_TIMEOUT,
        async {
            let full = match peer.id.kind() {
                PeerKind::User => {
                    if dialog_id(peer.id) == handles.self_id {
                        return Ok(Some(false));
                    }
                    let tl::enums::users::UserFull::Full(full) = handles
                        .client
                        .invoke(&tl::functions::users::GetFullUser { id: (&peer).into() })
                        .await?;
                    let tl::enums::UserFull::Full(user) = full.full_user;
                    return Ok((PeerId::user(user.id) == Some(peer.id))
                        .then_some(user_export_protected(&user)));
                }
                PeerKind::Chat => {
                    handles
                        .client
                        .invoke(&tl::functions::messages::GetFullChat {
                            chat_id: peer.id.bare_id().unwrap_or_default(),
                        })
                        .await?
                }
                PeerKind::Channel => {
                    handles
                        .client
                        .invoke(&tl::functions::channels::GetFullChannel {
                            channel: (&peer).into(),
                        })
                        .await?
                }
            };
            let tl::enums::messages::ChatFull::Full(full) = full;
            Ok(find_chat_export_protection(&full.chats, peer.id))
        },
    )
    .await
}

async fn exportable_message(
    tg: &Telegram,
    handles: &Handles,
    peer_id: i64,
    message_id: i32,
    local_source: bool,
) -> Result<(Option<PeerRef>, Option<Message>), UiError> {
    let (cached_peer, cached_message) =
        crate::store::with_db_read_async(&handles.db, move |conn| {
            cache::export_policy(conn, peer_id, message_id)
        })
        .await?;
    let peer = resolve_peer(handles, peer_id).await;
    let lookup_peer = async {
        if peer_id == handles.self_id {
            return Some(false);
        }
        match peer.as_ref() {
            Ok(peer) => live_peer_export_protection(handles, *peer)
                .await
                .ok()
                .flatten(),
            Err(_) => None,
        }
    };
    let (fresh_peer, message) = tokio::join!(
        lookup_peer,
        tg.fetch_message_coalesced(handles, peer_id, message_id),
    );
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let fresh_message = message
        .as_ref()
        .ok()
        .and_then(|message| message.as_ref())
        .and_then(|message| raw_message_export_protection(&message.raw));
    let _ = with_db_async(&handles.db, move |conn| {
        if let Some(protected) = fresh_peer {
            cache::set_peer_export_policy(conn, peer_id, protected)?;
        }
        if let Some(protected) = fresh_message {
            cache::set_message_export_policy(conn, peer_id, message_id, protected)?;
        }
        Ok(())
    })
    .await;
    let cached_peer = cached_peer.filter(|protected| local_source || *protected);
    let cached_message = cached_message.filter(|protected| local_source || *protected);
    check_export_policy(fresh_peer.or(cached_peer), fresh_message.or(cached_message))?;
    if local_source {
        return Ok((peer.ok(), message.ok().flatten()));
    }
    Ok((Some(peer?), Some(message?.ok_or_else(no_file)?)))
}

/// Downloads a PDF message into the per-slot cache while enforcing `max_bytes`
/// both before starting (cached DB metadata, cached file size, Telegram media
/// size) and during chunk streaming. Removes partial files on any failure.
#[allow(dead_code)]
pub(crate) async fn download_pdf_bounded(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    max_bytes: u64,
    cancel: Option<&SaveCancelHandle>,
) -> Result<String, UiError> {
    if let Some(cancel) = cancel {
        cancel.check()?;
    }
    let (slot, lease) = tg
        .begin_message_cache_access(slot, peer_id, message_id)
        .await?;
    let handles = tg.handles_for(&slot).await?;
    let dir = tg.cache_dir_for(&slot).join("files");

    // Refuse protected/noforwards PDFs before touching cache or network.
    check_cached_export_denial_async(&handles.db, peer_id, message_id).await?;

    // Pre-download metadata check from the local SQLite cache.
    let cached_size = crate::store::with_db_read_async(&handles.db, move |conn| {
        cache::get_message_checked(conn, peer_id, message_id).map(|row| row.map(|r| r.file_size))
    })
    .await
    .ok()
    .flatten()
    .filter(|&s| s > 0)
    .map(|s| s as u64);
    check_pdf_metadata_size(cached_size, max_bytes)?;

    if let Some(path) = cached_message_file(&dir, peer_id, message_id, &lease).await {
        let len = tokio::fs::metadata(&path).await.ok().map(|m| m.len());
        let oversized = len.is_some_and(|len| len > max_bytes);
        if !oversized {
            check_pdf_cache_hit(len, max_bytes, cancel)?;
            let probe_path = PathBuf::from(&path);
            let valid_pdf = tokio::task::spawn_blocking(move || cached_pdf_has_header(&probe_path))
                .await
                .map_err(UiError::internal)?;
            if valid_pdf {
                return Ok(path);
            }
        }
        // A stale/corrupt cache entry must not poison every future open. Remove
        // only this generated cache path, including an oversized entry, then
        // fall through to a fresh bounded download.
        let corrupt_path = PathBuf::from(path);
        let _ = tokio::fs::remove_file(corrupt_path).await;
    }

    let (peer, message) = file_message(&handles, peer_id, message_id).await?;
    if raw_message_export_protection(&message.raw) == Some(true) {
        return Err(UiError::new(
            "MEDIA_PROTECTED",
            "Этот файл защищён от сохранения",
        ));
    }
    let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
    let media = message.media().ok_or_else(no_picture)?;
    let info = media::describe_media(&message, Some(&media), allow_ttl);
    let media_size = media.size().map(|s| s as u64);
    check_pdf_metadata_size(media_size, max_bytes)?;

    let ext = info.file_ext.unwrap_or("pdf");
    let _permit = if let Some(cancel) = cancel {
        tokio::select! {
            biased;
            _ = cancel.wait_cancelled() => return Err(crate::download::cancelled_error()),
            permit = tg.file_downloads.acquire() => permit.map_err(UiError::internal)?,
        }
    } else {
        tg.file_downloads.acquire().await.map_err(UiError::internal)?
    };
    if let Some(cancel) = cancel {
        cancel.check()?;
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    tokio::fs::create_dir_all(&dir).await?;
    let path = dir.join(format!("{peer_id}_{message_id}.{ext}"));
    let download_client = handles.media_client().clone();
    let refresh_client = handles.client.clone();
    let boost = tg.settings.snapshot().download_boost;
    let download_lease = lease.clone();
    let download_cancel = cancel.map(|_| std::sync::Arc::new(crate::download::CancelToken::new()));
    let cancel_bridge = cancel.cloned().zip(download_cancel.clone()).map(|(handle, token)| {
        tokio::spawn(async move {
            handle.wait_cancelled().await;
            token.cancel();
        })
    });
    let _cancel_bridge = CancelBridgeGuard(cancel_bridge);
    let download_cancel_for_attempt = download_cancel.clone();
    let download_cancel_for_refresh = download_cancel.clone();
    let partial = download_with_recovery(
        media,
        &path,
        move |media, partial| {
            let client = download_client.clone();
            let lease = download_lease.clone();
            let cancel = download_cancel_for_attempt.clone();
            async move {
                download_to_boosted_guarded_capped(
                    &client,
                    &media,
                    &partial,
                    |_| {},
                    cancel,
                    boost,
                    Some(lease),
                    Some(max_bytes),
                )
                .await
            }
        },
        move |_| {
            let client = refresh_client.clone();
            let cancel = download_cancel_for_refresh.clone();
            async move {
                if let Some(token) = &cancel {
                    token.check()?;
                }
                let Some(fresh) = refetched_media(&client, peer, message_id, false).await? else {
                    return Ok(None);
                };
                if let Some(token) = &cancel {
                    token.check()?;
                }
                if fresh.ephemeral && !allow_ttl {
                    return Ok(None);
                }
                check_pdf_metadata_size(fresh.media.size().map(|s| s as u64), max_bytes)?;
                Ok(Some(fresh.media))
            }
        },
    )
    .await?;

    if let Some(cancel) = cancel {
        if let Err(err) = cancel.check() {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(err);
        }
    }

    let _slot_db = tg.lock_slot_db(&handles.slot).await;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    if let Some(cancel) = cancel {
        let cancel = cancel.clone();
        let publish_path = path.clone();
        tokio::task::spawn_blocking(move || cancel.publish_for_read(&partial, &publish_path))
            .await
            .map_err(UiError::internal)??;
    } else {
        tokio::fs::rename(&partial, &path).await?;
    }
    lease.mark_cache_path_fresh(&path)?;
    Ok(path_string(path))
}

#[derive(Clone)]
pub(crate) struct SaveCancelHandle {
    inner: std::sync::Arc<SaveCancelInner>,
}

struct CancelBridgeGuard(Option<tokio::task::JoinHandle<()>>);

impl Drop for CancelBridgeGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

struct SaveCancelInner {
    state: std::sync::Mutex<SaveCancelState>,
    notify: tokio::sync::Notify,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SaveCancelState {
    Active,
    Cancelled,
    Completed,
}

impl SaveCancelHandle {
    fn new() -> Self {
        Self {
            inner: std::sync::Arc::new(SaveCancelInner {
                state: std::sync::Mutex::new(SaveCancelState::Active),
                notify: tokio::sync::Notify::new(),
            }),
        }
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        *self.inner.state.lock().unwrap_or_else(|e| e.into_inner()) == SaveCancelState::Cancelled
    }

    pub(crate) fn check(&self) -> Result<(), UiError> {
        if self.is_cancelled() {
            return Err(UiError::new("CANCELLED", "download cancelled"));
        }
        Ok(())
    }

    pub(crate) fn cancel(&self) -> bool {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        match *state {
            SaveCancelState::Active => {
                *state = SaveCancelState::Cancelled;
                drop(state);
                // Keep a permit for a waiter constructed immediately before
                // cancellation but not yet polled.
                self.inner.notify.notify_one();
                true
            }
            SaveCancelState::Cancelled => true,
            SaveCancelState::Completed => false,
        }
    }

    pub(crate) async fn wait_cancelled(&self) {
        loop {
            let notified = self.inner.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }

    fn publish(&self, partial: &std::path::Path, path: &std::path::Path) -> Result<(), UiError> {
        self.publish_with_completion(partial, path, true)
    }

    /// Atomically gates the cache rename against cancellation, but leaves the
    /// operation active while the command reads the bounded cached PDF bytes.
    fn publish_for_read(&self, partial: &std::path::Path, path: &std::path::Path) -> Result<(), UiError> {
        self.publish_with_completion(partial, path, false)
    }

    fn publish_with_completion(
        &self,
        partial: &std::path::Path,
        path: &std::path::Path,
        complete: bool,
    ) -> Result<(), UiError> {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if *state == SaveCancelState::Cancelled {
            let _ = std::fs::remove_file(partial);
            return Err(UiError::new("CANCELLED", "download cancelled"));
        }
        if *state == SaveCancelState::Completed {
            let _ = std::fs::remove_file(partial);
            return Err(UiError::new("CANCELLED", "download already completed"));
        }
        if let Err(err) = std::fs::rename(partial, path) {
            let _ = std::fs::remove_file(partial);
            return Err(UiError::from(err));
        }
        if complete {
            *state = SaveCancelState::Completed;
        }
        Ok(())
    }

    pub(crate) fn complete(&self) -> bool {
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if *state != SaveCancelState::Active {
            return false;
        }
        *state = SaveCancelState::Completed;
        true
    }
}

fn save_cancel_registry()
-> &'static std::sync::Mutex<std::collections::HashMap<String, SaveCancelEntry>> {
    static REGISTRY: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, SaveCancelEntry>>,
    > = std::sync::OnceLock::new();
    REGISTRY.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

struct SaveCancelEntry {
    handle: SaveCancelHandle,
    /// `Some((cancelled, expires_at))` is a short-lived terminal marker. It
    /// makes a cancel that races ahead of registration visible to the work,
    /// while preventing a late cancel from reporting success after completion.
    terminal: Option<(bool, std::time::Instant)>,
}

const SAVE_CANCEL_TOMBSTONE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_SAVE_CANCEL_TOMBSTONES: usize = 512;

fn prune_save_cancel_registry(map: &mut std::collections::HashMap<String, SaveCancelEntry>) {
    let now = std::time::Instant::now();
    map.retain(|_, entry| entry.terminal.is_none_or(|(_, expires)| expires > now));
    let mut terminal = map
        .iter()
        .filter_map(|(token, entry)| entry.terminal.map(|(_, expires)| (token.clone(), expires)))
        .collect::<Vec<_>>();
    if terminal.len() > MAX_SAVE_CANCEL_TOMBSTONES {
        let excess = terminal.len().saturating_sub(MAX_SAVE_CANCEL_TOMBSTONES);
        terminal.sort_by_key(|(_, expires)| *expires);
        for (token, _) in terminal.into_iter().take(excess) {
            map.remove(&token);
        }
    }
}

pub(crate) fn register_save_cancel(token: &str) -> SaveCancelHandle {
    let mut map = save_cancel_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    prune_save_cancel_registry(&mut map);
    if let Some(existing) = map.get_mut(token) {
        if existing.terminal.is_none() || existing.terminal.is_some_and(|(cancelled, _)| cancelled) {
            // A cancelled tombstone may be the cancellation that arrived
            // before this operation registered. Keep its already-cancelled
            // handle and make it active until the operation's guard finishes.
            existing.terminal = None;
            return existing.handle.clone();
        }
    }
    let handle = SaveCancelHandle::new();
    map.insert(
        token.to_owned(),
        SaveCancelEntry { handle: handle.clone(), terminal: None },
    );
    handle
}

pub(crate) fn cancel_save_token(token: &str) -> bool {
    let mut map = save_cancel_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    prune_save_cancel_registry(&mut map);
    if let Some(entry) = map.get_mut(token) {
        match entry.terminal {
            None => {
                let cancelled = entry.handle.cancel();
                if !cancelled {
                    entry.terminal = Some((false, std::time::Instant::now() + SAVE_CANCEL_TOMBSTONE_TTL));
                }
                cancelled
            }
            Some((cancelled, _)) => cancelled,
        }
    } else {
        // IPC cancellation can overtake the save command's registration.
        // Remember it briefly so the eventual operation fails closed.
        let handle = SaveCancelHandle::new();
        handle.cancel();
        map.insert(
            token.to_owned(),
            SaveCancelEntry {
                handle,
                terminal: Some((true, std::time::Instant::now() + SAVE_CANCEL_TOMBSTONE_TTL)),
            },
        );
        prune_save_cancel_registry(&mut map);
        true
    }
}

pub(crate) fn finish_save_cancel(token: &str) {
    let mut map = save_cancel_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = map.get_mut(token) {
        entry.terminal = Some((
            entry.handle.is_cancelled(),
            std::time::Instant::now() + SAVE_CANCEL_TOMBSTONE_TTL,
        ));
    }
    prune_save_cancel_registry(&mut map);
}

#[allow(dead_code)]
pub(crate) fn is_save_cancelled(token: &str) -> bool {
    save_cancel_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(token)
        .is_some_and(|entry| entry.handle.is_cancelled())
}

pub(crate) struct SaveCancelGuard {
    token: Option<String>,
}

impl SaveCancelGuard {
    pub(crate) fn new(token: Option<&str>) -> Self {
        Self {
            token: token.map(str::trim).filter(|token| !token.is_empty()).map(str::to_owned),
        }
    }
}

impl Drop for SaveCancelGuard {
    fn drop(&mut self) {
        if let Some(tok) = self.token.take() {
            finish_save_cancel(&tok);
        }
    }
}

pub(crate) fn copy_file_cancellable(
    source: &std::path::Path,
    partial: &std::path::Path,
    cancel: Option<&SaveCancelHandle>,
) -> Result<(), UiError> {
    use std::io::{Read, Write};
    if let Some(h) = cancel {
        h.check()?;
    }
    let result = (|| -> Result<(), UiError> {
        let mut reader = std::fs::File::open(source)?;
        let mut writer = std::fs::File::create(partial)?;
        let mut buf = [0u8; 64 * 1024];
        loop {
            if let Some(h) = cancel {
                h.check()?;
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            writer.write_all(&buf[..n])?;
        }
        writer.flush()?;
        if let Some(h) = cancel {
            h.check()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(partial);
    }
    result
}

pub(crate) fn publish_export_cancellable(
    partial: &std::path::Path,
    path: &std::path::Path,
    cancel: Option<&SaveCancelHandle>,
) -> Result<(), UiError> {
    if let Some(h) = cancel {
        return h.publish(partial, path);
    }
    if let Err(err) = std::fs::rename(partial, path) {
        let _ = std::fs::remove_file(partial);
        return Err(UiError::from(err));
    }
    Ok(())
}

/// Copies the attachment of a message into `dir` under its own name (made
/// unique) and returns the full path. Self-destructing media is refused, as
/// official clients do.
pub(crate) async fn save_file(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    folders: ExportFolders,
) -> Result<String, UiError> {
    save_file_cancellable(tg, slot, peer_id, message_id, folders, None).await
}

/// Cancellable variant of `save_file`. When `cancel_token` is supplied, the
/// save checks cancellation before starting, aborts during network download or
/// chunked copy, checks again right before the final `fs::rename`, and cleans
/// up any `.part` / reservation files on cancellation.
pub(crate) async fn save_file_cancellable(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    folders: ExportFolders,
    cancel_token: Option<&str>,
) -> Result<String, UiError> {
    let cancel_handle = cancel_token
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(register_save_cancel);
    let _cancel_guard = SaveCancelGuard {
        token: cancel_token
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_owned),
    };
    if let Some(h) = &cancel_handle {
        h.check()?;
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    // Local-first: preserved/deleted media and already played files can be
    // exported offline. Only a miss is worth a Telegram fetch.
    let (_, lease) = tg
        .begin_message_cache_access(Some(&handles.slot), peer_id, message_id)
        .await?;
    let local = local_attachment(
        &handles.db,
        &tg.cache_dir_for(&handles.slot),
        peer_id,
        message_id,
    )
    .await
    .map(|attachment| (attachment, lease));
    let (peer, message) =
        exportable_message(tg, &handles, peer_id, message_id, local.is_some()).await?;
    if let Some(h) = &cancel_handle {
        h.check()?;
    }
    if let Some(((source, ephemeral), lease)) = local {
        if ephemeral && !tg.settings.privacy_for(&handles.slot).save_ttl {
            return Err(UiError::new(
                "MEDIA_EPHEMERAL",
                "self-destructing media cannot be saved",
            ));
        }
        // Derive the export filename from the cached row's original `file_name`
        // and `kind` (falling back to the cached file's extension) instead of
        // exporting the technical cache filename `{peer_id}_{id}.{ext}`.
        let cached_row = crate::store::with_db_read_async(&handles.db, move |conn| {
            cache::get_message_checked(conn, peer_id, message_id)
        })
        .await
        .ok()
        .flatten();
        let source_ext = source
            .extension()
            .and_then(|ext| ext.to_str())
            .filter(|ext| !ext.is_empty())
            .map(str::to_owned);
        let name = match cached_row {
            Some(row) => file_name(&row.file_name, &row.kind, source_ext.as_deref(), message_id),
            None => source
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
        };
        // mkdir, name reservation, copy and rename are sync disk I/O: run the
        // whole export on the blocking pool, keeping the reserve+rename
        // atomicity and the cleanup exactly as before.
        let db = handles.db.clone();
        let copy_lease = lease.clone();
        let copy_cancel = cancel_handle.clone();
        let (path, partial) = tauri::async_runtime::spawn_blocking(move || {
            let _lease = copy_lease;
            let (path, partial) = reserve_export_path(&folders, &name)?;
            let copied = (|| -> Result<(), UiError> {
                copy_file_cancellable(&source, &partial, copy_cancel.as_ref())?;
                check_cached_export_denial(&db, peer_id, message_id)?;
                Ok(())
            })();
            if copied.is_err() {
                let _ = std::fs::remove_file(&partial);
            }
            copied?;
            Ok::<_, UiError>((path, partial))
        })
        .await
        .map_err(UiError::internal)??;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            let _ = std::fs::remove_file(&partial);
            return Err(UiError::new(
                "ACCOUNT_GONE",
                "account slot changed during export",
            ));
        }
        let rename_cancel = cancel_handle.clone();
        let path = tauri::async_runtime::spawn_blocking(move || {
            let _lease = lease;
            publish_export_cancellable(&partial, &path, rename_cancel.as_ref())?;
            mark_downloaded_file_motw(&path);
            Ok::<_, UiError>(path)
        })
        .await
        .map_err(UiError::internal)??;
        return Ok(path_string(path));
    }
    let peer = peer.ok_or_else(no_file)?;
    let message = message.ok_or_else(no_file)?;
    let media = message.media().ok_or_else(no_file)?;
    // TTL media is only blocked when the user has NOT opted into keeping it.
    let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
    if media::is_ephemeral(&media) && !allow_ttl {
        return Err(UiError::new(
            "MEDIA_EPHEMERAL",
            "self-destructing media cannot be saved",
        ));
    }
    let info = media::describe_media(&message, Some(&media), allow_ttl);
    let name = file_name(&info.file_name, info.kind, info.file_ext, message_id);
    let expected_ext = info.file_ext;

    // Album "save all" fires one save per item; those run in their own pool
    // so a ten-photo export cannot occupy every full-file permit (the viewer
    // would starve). The cached row answers offline; the fetched message is
    // the fallback for a row that was never cached.
    let is_album = cached_grouped_id(&handles.db, peer_id, message_id)
        .await
        .is_some()
        || message.grouped_id().is_some();
    let _permit = if is_album {
        tg.album_saves.acquire().await.map_err(UiError::internal)?
    } else {
        tg.file_downloads
            .acquire()
            .await
            .map_err(UiError::internal)?
    };
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    if let Some(h) = &cancel_handle {
        h.check()?;
    }
    // mkdir + atomic name reservation are sync fs ops; keep them off the
    // async workers (the download itself already writes via the blocking pool).
    // `reservation` (`.oxipart`) holds the final name across retries (C18)
    // while each attempt downloads into its own fresh `unique_partial(&path)`.
    let (path, reservation) =
        tauri::async_runtime::spawn_blocking(move || reserve_export_path(&folders, &name))
            .await
            .map_err(UiError::internal)??;
    let download_client = handles.media_client().clone();
    let refresh_client = handles.client.clone();
    let boost = tg.settings.snapshot().download_boost;
    let dl_cancel_token = cancel_handle
        .as_ref()
        .map(|_| std::sync::Arc::new(crate::download::CancelToken::new()));
    let cancel_bridge = cancel_handle.clone().zip(dl_cancel_token.clone()).map(
        |(handle, token)| {
            tokio::spawn(async move {
                handle.wait_cancelled().await;
                token.cancel();
            })
        },
    );
    let dl_cancel_for_recovery = dl_cancel_token.clone();
    let partial = match download_with_recovery(
        media,
        &path,
        move |media, partial| {
            let client = download_client.clone();
            let cancel = dl_cancel_for_recovery.clone();
            async move {
                download_to_boosted(&client, &media, &partial, |_| {}, cancel, boost).await
            }
        },
        move |_| {
            let client = refresh_client.clone();
            async move {
                let Some(fresh) = refetched_media(&client, peer, message_id, true).await? else {
                    return Ok(None);
                };
                let (media, fresh_ext, ephemeral) = (fresh.media, fresh.file_ext, fresh.ephemeral);
                // A message that became TTL or changed format between the
                // first fetch and the retry must not bypass the policy or
                // write into the old extension (C-5).
                if ephemeral && !allow_ttl {
                    return Ok(None);
                }
                if fresh_ext != expected_ext {
                    return Ok(None);
                }
                Ok(Some(media))
            }
        },
    )
    .await
    {
        Ok(partial) => partial,
        Err(err) => {
            if let Some(task) = cancel_bridge {
                task.abort();
            }
            let _ = std::fs::remove_file(&reservation);
            return Err(err);
        }
    };
    if let Some(task) = cancel_bridge {
        task.abort();
    }
    // A logout during the download must not publish the file.
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        let _ = std::fs::remove_file(&partial);
        let _ = std::fs::remove_file(&reservation);
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    // The publish rename is the last sync fs op; keep it (and its cleanup)
    // on the blocking pool. The final name still appears only on success.
    let renamed = {
        let partial = partial.clone();
        let reservation = reservation.clone();
        let path = path.clone();
        let db = handles.db.clone();
        let rename_cancel = cancel_handle.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = check_cached_export_denial(&db, peer_id, message_id)
                .and_then(|_| publish_export_cancellable(&partial, &path, rename_cancel.as_ref()));
            let _ = std::fs::remove_file(&reservation);
            if result.is_ok() {
                mark_downloaded_file_motw(&path);
            } else {
                let _ = std::fs::remove_file(&partial);
            }
            result
        })
        .await
        .map_err(UiError::internal)?
    };
    renamed?;
    Ok(path_string(path))
}

async fn full_rich_message(
    client: &grammers_client::Client,
    peer: &PeerRef,
    message_id: i32,
) -> Result<Option<tl::types::Message>, UiError> {
    let response =
        crate::download::timed("rich message", crate::download::METADATA_TIMEOUT, async {
            Ok(client
                .invoke(&tl::functions::messages::GetRichMessage {
                    peer: peer.into(),
                    id: message_id,
                })
                .await?)
        })
        .await?;
    use tl::enums::messages::Messages;
    let messages = match response {
        Messages::Messages(data) => data.messages,
        Messages::Slice(data) => data.messages,
        Messages::ChannelMessages(data) => data.messages,
        Messages::NotModified(_) => return Ok(None),
    };
    let peer_id = dialog_id(peer.id);
    Ok(messages.into_iter().find_map(|message| match message {
        tl::enums::Message::Message(message)
            if message.id == message_id && raw_peer_dialog_id(&message.peer_id) == peer_id
            && matches!(&message.rich_message, Some(tl::enums::RichMessage::Message(rich)) if !rich.part)
            => Some(message),
        _ => None,
    }))
}

pub(crate) async fn load_rich_message(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    message_id: i32,
) -> Result<crate::rich_message::RichMessage, UiError> {
    let handles = tg.handles_for(slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let full = full_rich_message(&handles.client, &peer, message_id).await?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "Аккаунт уже недоступен"));
    }
    full.and_then(|message| message.rich_message)
        .as_ref()
        .map(crate::rich_message::decode)
        .ok_or_else(|| {
            UiError::new(
                "RICH_MESSAGE_UNAVAILABLE",
                "Полный текст сообщения недоступен",
            )
        })
}

/// Exports one document embedded in a rich message to the selected destination.
pub(crate) async fn save_rich_document(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    document_id: i64,
    folders: ExportFolders,
) -> Result<String, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let (peer, message) = exportable_message(tg, &handles, peer_id, message_id, false).await?;
    let peer = peer.ok_or_else(no_file)?;
    let message = message.ok_or_else(no_file)?;
    let (source, original_name) =
        rich_document_media(&handles.client, &peer, &message, document_id)
            .await?
            .ok_or_else(no_file)?;
    let name = file_name(&original_name, "file", None, message_id);
    let _permit = tg
        .file_downloads
        .acquire()
        .await
        .map_err(UiError::internal)?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let (path, reservation) =
        tauri::async_runtime::spawn_blocking(move || reserve_export_path(&folders, &name))
            .await
            .map_err(UiError::internal)??;
    let boost = tg.settings.snapshot().download_boost;
    let dl_client = handles.media_client();
    let client = &handles.client;
    let partial = download_with_recovery(
        source,
        &path,
        |media, partial| async move {
            download_to_boosted(dl_client, &media, &partial, |_| {}, None, boost).await
        },
        |_| async move {
            let message = crate::download::timed(
                "rich document metadata",
                crate::download::METADATA_TIMEOUT,
                async { Ok(client.get_messages_by_id(peer, &[message_id]).await?) },
            )
            .await?
            .into_iter()
            .next()
            .flatten();
            let Some(message) = message else {
                return Ok(None);
            };
            Ok(rich_document_media(client, &peer, &message, document_id)
                .await?
                .map(|(media, _)| media))
        },
    )
    .await;
    let partial = match partial {
        Ok(partial) => partial,
        Err(err) => {
            let _ = std::fs::remove_file(&reservation);
            return Err(err);
        }
    };
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        let _ = std::fs::remove_file(&partial);
        let _ = std::fs::remove_file(&reservation);
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let db = handles.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let renamed = check_cached_export_denial(&db, peer_id, message_id)
            .and_then(|_| std::fs::rename(&partial, &path).map_err(UiError::from));
        let _ = std::fs::remove_file(&reservation);
        if renamed.is_err() {
            let _ = std::fs::remove_file(&partial);
        }
        renamed?;
        mark_downloaded_file_motw(&path);
        Ok(path_string(path))
    })
    .await
    .map_err(UiError::internal)?
}

async fn rich_document_media(
    client: &grammers_client::Client,
    peer: &PeerRef,
    message: &Message,
    document_id: i64,
) -> Result<Option<(grammers_client::media::Media, String)>, UiError> {
    let tl::enums::Message::Message(raw) = &message.raw else {
        return Ok(None);
    };
    if raw.noforwards {
        return Err(UiError::new(
            "MEDIA_PROTECTED",
            "Этот файл защищён от сохранения",
        ));
    }
    let Some(tl::enums::RichMessage::Message(rich)) = raw.rich_message.as_ref() else {
        return Ok(None);
    };
    let full;
    let rich = if rich.part {
        full = full_rich_message(client, peer, raw.id).await?;
        let Some(full) = full.as_ref() else {
            return Ok(None);
        };
        if full.noforwards {
            return Err(UiError::new(
                "MEDIA_PROTECTED",
                "Этот файл защищён от сохранения",
            ));
        }
        let Some(tl::enums::RichMessage::Message(rich)) = full.rich_message.as_ref() else {
            return Ok(None);
        };
        rich
    } else {
        rich
    };
    let Some(document) = crate::rich_message::find_document(&rich.documents, document_id) else {
        return Ok(None);
    };
    let name = document
        .attributes
        .iter()
        .find_map(|attr| match attr {
            tl::enums::DocumentAttribute::Filename(attr) => Some(attr.file_name.clone()),
            _ => None,
        })
        .unwrap_or_default();
    let source = grammers_client::media::Media::from_raw(tl::enums::MessageMedia::Document(
        tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(document.clone())),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        },
    ));
    Ok(source.map(|media| (media, name)))
}

const DANGEROUS_MEDIA_EXTS: &[&str] = &[
    "exe", "lnk", "scr", "bat", "cmd", "ps1", "hta", "vbs", "js", "msi", "com", "pif", "cpl",
    "reg", "jar",
];

fn is_dangerous_media_ext(ext: &str) -> bool {
    let lower = ext.trim_start_matches('.').to_ascii_lowercase();
    DANGEROUS_MEDIA_EXTS.contains(&lower.as_str())
}

fn defuse_media_extension(name: String, kind: &str, ext: Option<&str>) -> String {
    if !matches!(
        kind,
        "audio" | "voice" | "video" | "round" | "gif" | "photo" | "sticker"
    ) {
        return name;
    }
    let has_dangerous_ext = name
        .rsplit_once('.')
        .is_some_and(|(_, current_ext)| is_dangerous_media_ext(current_ext));
    if !has_dangerous_ext {
        return name;
    }
    let safe_ext = ext
        .map(|e| e.trim_matches(|c: char| c.is_whitespace() || c == '.'))
        .filter(|e| {
            !e.is_empty()
                && e.bytes().all(|b| b.is_ascii_alphanumeric())
                && !is_dangerous_media_ext(e)
        })
        .unwrap_or("bin");
    format!("{name}.{safe_ext}")
}

#[cfg(windows)]
fn mark_downloaded_file_motw(path: &Path) {
    let mut ads = path.as_os_str().to_os_string();
    ads.push(":Zone.Identifier");
    if let Err(err) = std::fs::write(PathBuf::from(ads), b"[ZoneTransfer]\r\nZoneId=3\r\n") {
        tracing::debug!(path = %path.display(), %err, "could not write Zone.Identifier MOTW stream");
    }
}

#[cfg(not(windows))]
fn mark_downloaded_file_motw(_path: &Path) {}

/// A safe file name: the sender's name with characters Windows refuses
/// replaced, reserved device names defused, and the component capped so a
/// long name cannot overflow the filesystem limit. Falls back to a made-up
/// name from the message ID when nothing usable remains.
fn file_name(original: &str, kind: &str, ext: Option<&str>, message_id: i32) -> String {
    let cleaned: String = original
        .chars()
        .filter(|c| !matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let mut cleaned = cleaned
        .trim_matches(|c: char| c.is_whitespace() || c == '.')
        .to_owned();
    if cleaned.is_empty() {
        let base = match kind {
            "photo" => "photo",
            "video" | "gif" | "round" => "video",
            "voice" => "voice",
            "audio" => "audio",
            _ => "file",
        };
        return format!("{base}_{message_id}.{}", ext.unwrap_or("bin"));
    }
    if is_windows_reserved(&cleaned) {
        cleaned = format!("_{cleaned}");
    }
    let cleaned = defuse_media_extension(cleaned, kind, ext);
    cap_file_name(&cleaned, 255)
}

/// Windows device names are reserved regardless of extension or case; writing
/// to `NUL.txt` or `COM1` would target a device, not a file (C18).
fn is_windows_reserved(name: &str) -> bool {
    // Windows reserves the part before the FIRST dot: `NUL.tar.gz` is still
    // the NUL device (C18 multi-dot).
    let stem = name
        .split_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(name)
        .trim_end_matches(['.', ' '])
        .to_ascii_lowercase();
    if matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) {
        return true;
    }
    matches!(
        stem.strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt")),
        Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

fn utf16_units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Caps a single path component to `max` UTF-16 units (NTFS) AND `max` UTF-8
/// bytes (Unix/ext4/APFS) while keeping the extension.
fn cap_file_name(name: &str, max: usize) -> String {
    if utf16_units(name) <= max && name.len() <= max {
        return name.to_owned();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && utf16_units(ext) < max && ext.len() < max => {
            (stem, format!(".{ext}"))
        }
        _ => (name, String::new()),
    };
    let room_utf16 = max.saturating_sub(utf16_units(&ext));
    let room_bytes = max.saturating_sub(ext.len());
    let mut truncated = String::new();
    let mut used_utf16 = 0;
    let mut used_bytes = 0;
    for c in stem.chars() {
        let w16 = c.len_utf16();
        let w8 = c.len_utf8();
        if used_utf16 + w16 > room_utf16 || used_bytes + w8 > room_bytes {
            break;
        }
        used_utf16 += w16;
        used_bytes += w8;
        truncated.push(c);
    }
    let capped = format!("{truncated}{ext}");
    // Truncation can itself land on a device name (e.g. a stem that becomes
    // "con"): defuse it once more.
    if is_windows_reserved(&capped) {
        cap_file_name(&format!("_{capped}"), max)
    } else {
        capped
    }
}

/// `name`, or `name (1)`, `name (2)`… if a file of that name already exists.
#[cfg(test)]
fn unique_path(dir: &std::path::Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = split_name(name);
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|path| !path.exists())
        .expect("some name is free")
}

/// Like [`unique_path`], but atomically reserves the chosen name with
/// `create_new`, so two concurrent saves cannot pick the same target (C18).
/// The caller replaces the empty placeholder via rename, or removes it on
/// failure.
/// Atomically reserves a FREE final name by creating its `.oxipart` sidecar
/// with `create_new`. The download writes the sidecar; the final name appears
/// only on the successful rename, so a crash cannot leave a 0-byte file that
/// looks like a finished save (R5).
fn reserve_path(dir: &std::path::Path, name: &str) -> std::io::Result<(PathBuf, PathBuf)> {
    let mut n = 0u32;
    loop {
        let suffix = if n == 0 {
            String::new()
        } else {
            format!(" ({n})")
        };
        let base = cap_file_name(name, 255 - ".oxipart".len() - suffix.len());
        let (stem, ext) = split_name(&base);
        let candidate = dir.join(format!("{stem}{suffix}{ext}"));
        // A directory (or any foreign entry) at the final name is a collision:
        // on Windows `create_new` on a directory reports PermissionDenied.
        if candidate.exists() {
            n += 1;
            continue;
        }
        let partial = candidate.with_extension(format!(
            "{}oxipart",
            candidate
                .extension()
                .map(|ext| format!("{}.", ext.to_string_lossy()))
                .unwrap_or_default()
        ));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&partial) {
            Ok(_) => return Ok((candidate, partial)),
            Err(err)
            // Any occupied path (directory, locked file, foreign handle) is
            // a collision: pick the next name instead of failing the save.
            if err.kind() == std::io::ErrorKind::AlreadyExists
                || partial.exists()
                || candidate.exists() =>
        {
            n += 1;
        }
            Err(err) => return Err(err),
        }
    }
}

fn split_name(name: &str) -> (&str, String) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, format!(".{ext}")),
        _ => (name, String::new()),
    }
}

fn no_file() -> UiError {
    UiError::new("MEDIA_EMPTY", "the file is not available")
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelegramPeerWarnings {
    pub scam: bool,
    pub fake: bool,
}

/// What the profile panel shows about a chat.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerInfo {
    pub id: i64,
    // Same closed value set as DialogRow.kind.
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub photo_id: Option<String>,
    pub username: Option<String>,
    pub phone: Option<String>,
    pub about: String,
    pub members: Option<i32>,
    /// Members online now (supergroups and channels).
    pub online: Option<i32>,
    /// "13.11" or "13.11.1990".
    pub birthday: Option<String>,
    /// Groups shared with this user.
    pub common_chats: Option<i32>,
    /// The chat's invite link, when the user may see it.
    pub invite_link: Option<String>,
    pub muted: bool,
    /// Shared media, files and links in the chat, non-zero counts only.
    pub media: Vec<MediaCount>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub media_unavailable: Option<bool>,
    /// Official Telegram scam/fake flags on the matched user or channel.
    pub telegram_warnings: Option<TelegramPeerWarnings>,
    /// Linked supergroup that this account can resolve, for a broadcast channel.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub linked_discussion: Option<LinkedDiscussion>,
    /// Identifiers and selected Telegram flags for the technical profile view.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub technical: Option<PeerTechnicalInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub showcase: Option<crate::profile_media::ProfileShowcase>,
    /// Active Telegram emoji status on the matched user or channel.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub emoji_status: Option<ProfileEmojiStatus>,
}

/// Official Telegram emoji status on a user or channel profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileEmojiStatus {
    /// String because Telegram document IDs exceed JS MAX_SAFE_INTEGER.
    pub document_id: String,
    #[ts(type = "\"custom\" | \"collectible\"")]
    pub kind: &'static str,
    /// Unix timestamp (seconds) when the status expires, if temporary.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub until: Option<i32>,
    /// Collectible gift title when `kind == "collectible"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// Collectible slug when `kind == "collectible"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slug: Option<String>,
}

#[derive(Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LinkedDiscussion {
    pub id: i64,
    pub title: String,
    pub photo_id: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerTechnicalInfo {
    pub raw_id: String,
    #[ts(type = "\"user\" | \"chat\" | \"channel\"")]
    pub peer_type: &'static str,
    pub flags: Vec<&'static str>,
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct MediaCount {
    // Closed value set: the MEDIA_FILTERS keys below.
    #[ts(type = "\"media\" | \"file\" | \"audio\" | \"link\" | \"voice\" | \"gif\"")]
    pub kind: &'static str,
    pub count: i32,
}

/// The shared-media sections of a profile, in Telegram's order.
const MEDIA_FILTERS: [(&str, tl::enums::MessagesFilter); 6] = [
    (
        "media",
        tl::enums::MessagesFilter::InputMessagesFilterPhotoVideo,
    ),
    (
        "file",
        tl::enums::MessagesFilter::InputMessagesFilterDocument,
    ),
    ("audio", tl::enums::MessagesFilter::InputMessagesFilterMusic),
    ("link", tl::enums::MessagesFilter::InputMessagesFilterUrl),
    (
        "voice",
        tl::enums::MessagesFilter::InputMessagesFilterRoundVoice,
    ),
    ("gif", tl::enums::MessagesFilter::InputMessagesFilterGif),
];

pub(crate) fn mute_until_ts(settings: &tl::enums::PeerNotifySettings) -> i64 {
    let tl::enums::PeerNotifySettings::Settings(settings) = settings;
    if settings.silent == Some(true) {
        return i32::MAX as i64;
    }
    settings.mute_until.map(i64::from).unwrap_or(0).max(0)
}

/// Computes the effective mute expiration timestamp for a peer, honoring:
/// 1. Explicit `silent == Some(true)` -> muted (`i32::MAX`)
/// 2. Explicit `mute_until == Some(ts)` -> `ts` (`0` = explicit unmute, never overridden by global default)
/// 3. Explicit `silent == Some(false)` with no `mute_until` -> unmuted (`0`)
/// 4. Inherited empty settings (`silent == None && mute_until == None`) -> account default for `kind`
pub(crate) fn effective_mute_until(
    settings: &tl::enums::PeerNotifySettings,
    kind: &str,
    defaults: crate::store::chats::DefaultNotifyMutes,
) -> i64 {
    let tl::enums::PeerNotifySettings::Settings(s) = settings;
    if s.silent == Some(true) {
        return i32::MAX as i64;
    }
    if let Some(ts) = s.mute_until {
        return i64::from(ts).max(0);
    }
    if s.silent.is_some() {
        return 0;
    }
    defaults.for_kind(kind).max(0)
}

async fn fetch_default_notify_mutes(
    client: &grammers_client::Client,
    db: &Db,
) -> crate::store::chats::DefaultNotifyMutes {
    let cached = db
        .lock()
        .map(|conn| crate::store::chats::default_notify_mutes(&conn))
        .unwrap_or_default();
    let mut next = cached;
    for (scope, peer) in [
        ("users", tl::enums::InputNotifyPeer::InputNotifyUsers),
        ("chats", tl::enums::InputNotifyPeer::InputNotifyChats),
        ("broadcasts", tl::enums::InputNotifyPeer::InputNotifyBroadcasts),
    ] {
        if let Ok(settings) = client
            .invoke(&tl::functions::account::GetNotifySettings { peer })
            .await
        {
            let ts = mute_until_ts(&settings);
            match scope {
                "users" => next.users = ts,
                "chats" => next.chats = ts,
                "broadcasts" => next.broadcasts = ts,
                _ => {}
            }
            if let Ok(conn) = db.lock() {
                let _ = crate::store::chats::set_default_notify_mute(&conn, scope, ts);
            }
        }
    }
    next
}

fn is_muted(settings: &tl::enums::PeerNotifySettings) -> bool {
    let until = mute_until_ts(settings);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    until > now
}

fn invite_link(invite: Option<tl::enums::ExportedChatInvite>) -> Option<String> {
    match invite? {
        // A revoked primary invite is no longer usable; showing it as valid
        // would send the user to a dead link (UC-4).
        tl::enums::ExportedChatInvite::ChatInviteExported(invite) if !invite.revoked => {
            if let Some(expiry) = invite.expire_date {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()?
                    .as_secs();
                if expiry <= 0 || expiry as u64 <= now {
                    return None;
                }
            }
            if invite
                .usage_limit
                .is_some_and(|limit| invite.usage.unwrap_or(0) >= limit)
            {
                return None;
            }
            Some(invite.link)
        }
        _ => None,
    }
}

/// Extracts Telegram's official `scam` and `fake` flags for `peer_id` from the
/// raw TL user/chat vectors returned with a full-peer response.
pub fn extract_peer_warnings(
    peer_id: i64,
    kind: PeerKind,
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> Option<TelegramPeerWarnings> {
    match kind {
        PeerKind::User => users.iter().find_map(|user| match user {
            tl::enums::User::User(u)
                if PeerId::user(u.id).is_some_and(|pid| dialog_id(pid) == peer_id) =>
            {
                Some(TelegramPeerWarnings {
                    scam: u.scam,
                    fake: u.fake,
                })
            }
            _ => None,
        }),
        PeerKind::Channel => chats.iter().find_map(|chat| match chat {
            tl::enums::Chat::Channel(c)
                if PeerId::channel(c.id).is_some_and(|pid| dialog_id(pid) == peer_id) =>
            {
                Some(TelegramPeerWarnings {
                    scam: c.scam,
                    fake: c.fake,
                })
            }
            _ => None,
        }),
        PeerKind::Chat => None,
    }
}

/// Extracts an active Telegram emoji status for `peer_id` from the raw TL
/// user/chat vectors returned with a full-peer response.
pub fn extract_peer_emoji_status(
    peer_id: i64,
    kind: PeerKind,
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
    now_secs: i64,
) -> Option<ProfileEmojiStatus> {
    let raw = match kind {
        PeerKind::User => users.iter().find_map(|user| match user {
            tl::enums::User::User(u)
                if PeerId::user(u.id).is_some_and(|pid| dialog_id(pid) == peer_id) =>
            {
                u.emoji_status.as_ref()
            }
            _ => None,
        }),
        PeerKind::Channel => chats.iter().find_map(|chat| match chat {
            tl::enums::Chat::Channel(c)
                if PeerId::channel(c.id).is_some_and(|pid| dialog_id(pid) == peer_id) =>
            {
                c.emoji_status.as_ref()
            }
            _ => None,
        }),
        PeerKind::Chat => None,
    }?;
    match raw {
        tl::enums::EmojiStatus::Status(status) => {
            if status.document_id == 0 || status.until.is_some_and(|u| i64::from(u) <= now_secs) {
                return None;
            }
            Some(ProfileEmojiStatus {
                document_id: status.document_id.to_string(),
                kind: "custom",
                until: status.until,
                title: None,
                slug: None,
            })
        }
        tl::enums::EmojiStatus::Collectible(collectible) => {
            if collectible.document_id == 0
                || collectible.until.is_some_and(|u| i64::from(u) <= now_secs)
            {
                return None;
            }
            Some(ProfileEmojiStatus {
                document_id: collectible.document_id.to_string(),
                kind: "collectible",
                until: collectible.until,
                title: (!collectible.title.trim().is_empty()).then(|| collectible.title.clone()),
                slug: (!collectible.slug.trim().is_empty()).then(|| collectible.slug.clone()),
            })
        }
        tl::enums::EmojiStatus::Empty | tl::enums::EmojiStatus::InputEmojiStatusCollectible(_) => {
            None
        }
    }
}

fn linked_discussion(
    linked_id: Option<i64>,
    source: PeerId,
    chats: &[tl::enums::Chat],
) -> Option<LinkedDiscussion> {
    let linked_id = linked_id?;
    let id = PeerId::channel(linked_id)?;
    if id == source {
        return None;
    }
    chats.iter().find_map(|chat| match chat {
        tl::enums::Chat::Channel(chat)
            if chat.id == linked_id && !chat.broadcast && (chat.megagroup || chat.gigagroup) =>
        {
            let photo_id = match &chat.photo {
                tl::enums::ChatPhoto::Photo(photo) => Some(photo.photo_id.to_string()),
                tl::enums::ChatPhoto::Empty => None,
            };
            Some(LinkedDiscussion {
                id: dialog_id(id),
                title: chat.title.clone(),
                photo_id,
            })
        }
        _ => None,
    })
}

fn peer_technical_info(peer: &Peer, id: PeerId) -> Option<PeerTechnicalInfo> {
    let channel = match peer {
        Peer::Group(group) => match &group.raw {
            tl::enums::Chat::Channel(raw) => Some(raw),
            _ => None,
        },
        Peer::Channel(channel) => Some(&channel.raw),
        _ => None,
    };
    let selected_flags = |values: &[(&'static str, bool)]| {
        values
            .iter()
            .filter_map(|&(name, set)| set.then_some(name))
            .collect()
    };
    let flags = if let Some(raw) = channel {
        selected_flags(&[
            ("creator", raw.creator),
            (
                "restrictMembers",
                raw.admin_rights
                    .as_ref()
                    .is_some_and(|tl::enums::ChatAdminRights::Rights(rights)| rights.ban_users),
            ),
            (
                "manageWelcomeMessages",
                crate::welcome::can_manage_templates(peer),
            ),
            ("left", raw.left),
            ("broadcast", raw.broadcast),
            ("megagroup", raw.megagroup),
            ("gigagroup", raw.gigagroup),
            ("forum", raw.forum),
            ("verified", raw.verified),
            ("restricted", raw.restricted),
            ("noForwards", raw.noforwards),
        ])
    } else {
        match peer {
            Peer::User(user) => match &user.raw {
                tl::enums::User::User(raw) => selected_flags(&[
                    ("bot", raw.bot),
                    ("verified", raw.verified),
                    ("premium", raw.premium),
                    ("restricted", raw.restricted),
                    ("deleted", raw.deleted),
                    ("self", raw.is_self),
                ]),
                _ => Vec::new(),
            },
            Peer::Group(group) => match &group.raw {
                tl::enums::Chat::Chat(raw) => selected_flags(&[
                    ("creator", raw.creator),
                    (
                        "manageWelcomeMessages",
                        crate::welcome::can_manage_templates(peer),
                    ),
                    ("left", raw.left),
                    ("deactivated", raw.deactivated),
                    ("noForwards", raw.noforwards),
                ]),
                _ => Vec::new(),
            },
            _ => Vec::new(),
        }
    };
    Some(PeerTechnicalInfo {
        raw_id: id.bare_id()?.to_string(),
        peer_type: match id.kind() {
            PeerKind::User => "user",
            PeerKind::Chat => "chat",
            PeerKind::Channel => "channel",
        },
        flags,
    })
}

fn media_counter(filter: &tl::enums::MessagesFilter, count: i32) -> Option<MediaCount> {
    let kind = MEDIA_FILTERS.iter().find_map(|(name, candidate)| {
        (std::mem::discriminant(candidate) == std::mem::discriminant(filter)).then_some(*name)
    })?;
    (count > 0).then_some(MediaCount { kind, count })
}

async fn fetch_media_counts(
    client: &grammers_client::Client,
    peer_ref: PeerRef,
) -> Result<Vec<MediaCount>, UiError> {
    let request = tl::functions::messages::GetSearchCounters {
        peer: (&peer_ref).into(),
        saved_peer_id: None,
        top_msg_id: None,
        filters: MEDIA_FILTERS
            .iter()
            .map(|(_, filter)| filter.clone())
            .collect(),
    };
    let found = client.invoke(&request).await?;
    // Use the returned filter, not its position in the response.
    Ok(found
        .into_iter()
        .filter_map(|tl::enums::messages::SearchCounter::Counter(counter)| {
            media_counter(&counter.filter, counter.count)
        })
        .collect())
}

pub async fn peer_media_counts(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<Vec<MediaCount>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let counts = fetch_media_counts(&handles.client, peer).await?;
    media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    Ok(counts)
}

pub async fn peer_info(
    tg: &Telegram,
    profile_media: &crate::profile_media::ProfileMedia,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<PeerInfo, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer_ref = resolve_peer(&handles, peer_id).await?;
    let peer = handles.client.resolve_peer(peer_ref).await?;
    let mut summary = peer_summary(Some(&peer));
    let phone = match &peer {
        Peer::User(user) => user.phone().map(str::to_owned),
        _ => None,
    };
    // As "Saved Messages" the own account has no name or photo; the profile
    // view needs both.
    if let Peer::User(user) = &peer {
        if user.is_self() {
            summary.title = display_name(&peer);
            summary.photo_id = user.photo().map(|photo| photo.photo_id.to_string());
        }
    }

    use tl::enums::ChatFull;
    let mut extra = Extra::default();
    let mut showcase = None;
    // Keep counters independent of full profile availability and retry them separately.
    let counters_fut = fetch_media_counts(&handles.client, peer_ref);
    let (about, members, counters) = match peer_ref.id.kind() {
        PeerKind::User => {
            let request = tl::functions::users::GetFullUser {
                id: (&peer_ref).into(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::users::UserFull::Full(full) = full?;
            media::ensure_account_current(tg, &handles.slot, handles.generation)?;
            extra.telegram_warnings =
                extract_peer_warnings(peer_id, PeerKind::User, &full.users, &[]);
            let now_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            extra.emoji_status =
                extract_peer_emoji_status(peer_id, PeerKind::User, &full.users, &[], now_secs);
            let tl::enums::UserFull::Full(user) = full.full_user;
            if PeerId::user(user.id) != Some(peer_ref.id) {
                return Err(UiError::new(
                    "PEER_MISMATCH",
                    "Telegram returned a different profile",
                ));
            }
            if tg.settings.profile_media_allowed() {
                showcase = crate::profile_media::showcase(
                    profile_media,
                    &handles,
                    peer_id,
                    &user,
                    &full.users,
                    &full.chats,
                )
                .await;
            }
            {
                let protected = peer_id != handles.self_id && user_export_protected(&user);
                let _ = with_db_async(&handles.db, move |conn| {
                    cache::set_peer_export_policy(conn, peer_id, protected)
                })
                .await;
            }
            extra.muted = is_muted(&user.notify_settings);
            extra.common_chats = (user.common_chats_count > 0).then_some(user.common_chats_count);
            extra.birthday =
                user.birthday
                    .map(|tl::enums::Birthday::Birthday(day)| match day.year {
                        Some(year) => format!("{:02}.{:02}.{year}", day.day, day.month),
                        None => format!("{:02}.{:02}", day.day, day.month),
                    });
            (user.about.unwrap_or_default(), None, counters)
        }
        PeerKind::Chat => {
            let request = tl::functions::messages::GetFullChat {
                chat_id: peer_ref.id.bare_id().unwrap_or_default(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::messages::ChatFull::Full(full) = full?;
            if let Some(protected) = find_chat_export_protection(&full.chats, peer_ref.id) {
                let _ = with_db_async(&handles.db, move |conn| {
                    cache::set_peer_export_policy(conn, peer_id, protected)
                })
                .await;
            }
            extra.telegram_warnings =
                extract_peer_warnings(peer_id, PeerKind::Chat, &full.users, &full.chats);
            match full.full_chat {
                ChatFull::Full(chat) => {
                    extra.muted = is_muted(&chat.notify_settings);
                    extra.invite_link = invite_link(chat.exported_invite);
                    let members = match chat.participants {
                        tl::enums::ChatParticipants::Participants(list) => {
                            Some(list.participants.len() as i32)
                        }
                        _ => None,
                    };
                    (chat.about, members, counters)
                }
                ChatFull::ChannelFull(channel) => {
                    (channel.about, channel.participants_count, counters)
                }
                _ => (String::new(), None, counters),
            }
        }
        PeerKind::Channel => {
            let request = tl::functions::channels::GetFullChannel {
                channel: (&peer_ref).into(),
            };
            let (full, counters) = tokio::join!(handles.client.invoke(&request), counters_fut);
            let tl::enums::messages::ChatFull::Full(full) = full?;
            if let Some(protected) = find_chat_export_protection(&full.chats, peer_ref.id) {
                let _ = with_db_async(&handles.db, move |conn| {
                    cache::set_peer_export_policy(conn, peer_id, protected)
                })
                .await;
            }
            extra.telegram_warnings =
                extract_peer_warnings(peer_id, PeerKind::Channel, &full.users, &full.chats);
            let now_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            extra.emoji_status = extract_peer_emoji_status(
                peer_id,
                PeerKind::Channel,
                &full.users,
                &full.chats,
                now_secs,
            );
            match full.full_chat {
                ChatFull::ChannelFull(channel) => {
                    if summary.kind == "channel" {
                        if let Some(discussion) =
                            linked_discussion(channel.linked_chat_id, peer_ref.id, &full.chats)
                        {
                            // The linked group may be absent from dialogs. Cache its account-scoped
                            // reference before exposing a route that will load the group's history.
                            cache_raw_peers(&handles, &full.users, &full.chats).await;
                            if resolve_peer(&handles, discussion.id).await.is_ok() {
                                extra.linked_discussion = Some(discussion);
                            }
                        }
                    }
                    extra.muted = is_muted(&channel.notify_settings);
                    extra.online = channel.online_count.filter(|count| *count > 0);
                    extra.invite_link = invite_link(channel.exported_invite);
                    (channel.about, channel.participants_count, counters)
                }
                ChatFull::Full(chat) => (chat.about, None, counters),
                _ => (String::new(), None, counters),
            }
        }
    };

    let (media, media_unavailable) = match counters {
        Ok(counts) => (counts, None),
        Err(_) => (Vec::new(), Some(true)),
    };

    media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    if !tg.settings.profile_media_allowed() {
        showcase = None;
    }
    Ok(PeerInfo {
        showcase,
        emoji_status: extra.emoji_status,
        id: peer_id,
        kind: summary.kind,
        title: summary.title,
        photo_id: summary.photo_id,
        username: peer.username().map(str::to_owned),
        phone,
        about,
        members,
        online: extra.online,
        birthday: extra.birthday,
        common_chats: extra.common_chats,
        invite_link: extra.invite_link,
        muted: extra.muted,
        media,
        media_unavailable,
        telegram_warnings: extra.telegram_warnings,
        linked_discussion: extra.linked_discussion,
        technical: peer_technical_info(&peer, peer_ref.id),
    })
}

/// Profile details that only some kinds of chat have.
#[derive(Default)]
struct Extra {
    online: Option<i32>,
    birthday: Option<String>,
    common_chats: Option<i32>,
    invite_link: Option<String>,
    muted: bool,
    telegram_warnings: Option<TelegramPeerWarnings>,
    linked_discussion: Option<LinkedDiscussion>,
    emoji_status: Option<ProfileEmojiStatus>,
}

/// Basic groups that were upgraded to a supergroup, deleted, or left stay in
/// the dialog list forever with only a service message in them. With chat
/// caching on they are kept in the list (archived), so `dialog_row` marks
/// them instead of the caller dropping them.
fn is_defunct(dialog: &Dialog) -> bool {
    match dialog.peer() {
        Peer::Group(group) => match &group.raw {
            tl::enums::Chat::Chat(chat) => {
                chat.deactivated || chat.left || chat.migrated_to.is_some()
            }
            tl::enums::Chat::Forbidden(_) | tl::enums::Chat::ChannelForbidden(_) => true,
            _ => false,
        },
        _ => false,
    }
}

fn no_picture() -> UiError {
    UiError::new("MEDIA_EMPTY", "the picture is not available")
}

fn path_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

/// Turns a dialog ID from the frontend back into something requests can
/// address. Works for every peer the session has seen, i.e. every dialog
/// that was listed.
pub(crate) async fn resolve_peer(handles: &Handles, peer_id: i64) -> Result<PeerRef, UiError> {
    let unknown = || UiError::new("PEER_UNKNOWN", "unknown chat");
    let id = PeerId::from_bot_api_dialog_id(peer_id).ok_or_else(unknown)?;
    handles
        .session
        .peer_ref(id)
        .await
        .map_err(UiError::internal)?
        .ok_or_else(unknown)
}

pub(crate) fn with_db<T>(
    db: &Db,
    run: impl FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T>,
) -> Result<T, UiError> {
    let mut conn = db
        .lock()
        .map_err(|_| UiError::internal("database lock is poisoned"))?;
    Ok(run(&mut conn)?)
}

pub(crate) async fn with_db_async<T, F>(db: &Db, run: F) -> Result<T, UiError>
where
    T: Send + 'static,
    F: FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T> + Send + 'static,
{
    let db = db.clone();
    let work_db = db.clone();
    crate::store::run_db_blocking(db.as_ref(), move || with_db(&work_db, run)).await
}

/// A user's first and last name (as saved in contacts, when they are one),
/// or a group's or channel's title.
pub fn display_name(peer: &Peer) -> String {
    match peer {
        Peer::User(user) => user.full_name(),
        other => other.name().unwrap_or_default().to_owned(),
    }
}

pub fn peer_summary(peer: Option<&Peer>) -> PeerSummary {
    let (kind, photo_id) = match peer {
        // The chat with oneself is "Saved Messages"; the frontend names it.
        Some(Peer::User(user)) if user.is_self() => ("saved", None),
        Some(Peer::User(user)) => ("user", user.photo().map(|photo| photo.photo_id)),
        Some(Peer::Group(group)) => ("group", group.photo().map(|photo| photo.photo_id)),
        Some(Peer::Channel(channel)) => ("channel", channel.photo().map(|photo| photo.photo_id)),
        _ => ("group", None),
    };
    PeerSummary {
        kind: kind.to_owned(),
        title: match (kind, peer) {
            ("saved", _) | (_, None) => String::new(),
            (_, Some(peer)) => display_name(peer),
        },
        photo_id: photo_id.map(|id| id.to_string()),
    }
}

fn dialog_row(
    dialog: &Dialog,
    notify_defaults: crate::store::chats::DefaultNotifyMutes,
) -> DialogRow {
    let kind_name = match dialog.peer() {
        Peer::User(u) if u.is_self() => "saved",
        Peer::User(_) => "user",
        Peer::Group(_) => "group",
        Peer::Channel(_) => "channel",
        _ => "group",
    };
    let (
        unread,
        unread_mark,
        pinned,
        mut archived,
        read_outbox,
        read_inbox_max_id,
        unread_reactions,
        muted,
        mute_until,
    ) = match &dialog.raw {
        tl::enums::Dialog::Dialog(raw) => {
            let effective = effective_mute_until(&raw.notify_settings, kind_name, notify_defaults);
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or_default();
            (
                raw.unread_count,
                raw.unread_mark,
                raw.pinned,
                raw.folder_id == Some(ARCHIVE_FOLDER),
                raw.read_outbox_max_id,
                raw.read_inbox_max_id,
                raw.unread_reactions_count,
                effective > now,
                effective,
            )
        }
        _ => (0, false, false, false, 0, 0, 0, false, 0),
    };
    // Chat caching keeps a defunct group in the list, but out of the way:
    // it lands in the archive folder until the user opens it again.
    if !archived && is_defunct(dialog) {
        archived = true;
    }
    let (contact, bot) = match dialog.peer() {
        Peer::User(user) => match &user.raw {
            tl::enums::User::User(raw) => (raw.contact, raw.bot),
            _ => (false, false),
        },
        _ => (false, false),
    };
    let presence = match dialog.peer() {
        Peer::User(user) if !user.is_self() && !user.is_bot() => Some(presence(user.status())),
        _ => None,
    };
    let summary = peer_summary(Some(dialog.peer()));
    let last = dialog.last_message.as_ref();
    DialogRow {
        id: dialog_id(dialog.peer_id()),
        kind: summary.kind,
        title: summary.title,
        last_text: last.map(preview).unwrap_or_default(),
        last_date: last.map(|m| m.date().as_second()).unwrap_or_default(),
        last_outgoing: last.is_some_and(Message::outgoing),
        last_id: last.map(Message::id).unwrap_or_default(),
        last_sender_id: last
            .and_then(Message::sender_id)
            .map(dialog_id)
            .filter(|id| *id != 0),
        last_reply_to_id: last.and_then(message_reply_in_dialog),
        last_reply_sender_id: None,
        unread,
        unread_mark,
        pinned,
        server_pinned: pinned,
        server_pin_order: 0,
        archived,
        photo_id: summary.photo_id,
        read_outbox,
        read_inbox_max_id,
        unread_reactions,
        muted,
        mute_until,
        contact,
        bot,
        presence,
        // Server rows never carry a local pin order; the store preserves
        // the device-only orders across resyncs itself.
        local_pin_order: 0,
    }
}

fn same_dialog_reply_id(
    reply: &Option<tl::enums::MessageReplyHeader>,
    peer_id: i64,
) -> Option<i32> {
    let Some(tl::enums::MessageReplyHeader::Header(header)) = reply else {
        return None;
    };
    if header
        .reply_to_peer_id
        .as_ref()
        .is_some_and(|peer| raw_peer_dialog_id(peer) != peer_id)
    {
        return None;
    }
    header.reply_to_msg_id
}

fn message_reply_in_dialog(message: &Message) -> Option<i32> {
    let tl::enums::Message::Message(raw) = &message.raw else {
        return None;
    };
    same_dialog_reply_id(&raw.reply_to, dialog_id(message.peer_id()))
}

/// A chat folder, with the rules official clients use to fill it.
#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Folder {
    pub id: i32,
    pub title: String,
    pub emoticon: Option<String>,
    pub contacts: bool,
    pub non_contacts: bool,
    pub groups: bool,
    pub channels: bool,
    pub bots: bool,
    pub exclude_muted: bool,
    pub exclude_read: bool,
    pub exclude_archived: bool,
    /// Chats always in the folder, pinned ones first.
    pub include: Vec<i64>,
    /// Chats explicitly pinned inside this folder (subset of `include`, in pin order).
    pub pinned_peers: Vec<i64>,
    pub exclude: Vec<i64>,
}

/// The dialog ID of a peer as a folder names it.
pub(crate) fn input_peer_id(peer: &tl::enums::InputPeer, self_id: i64) -> Option<i64> {
    use tl::enums::InputPeer as I;
    let id = match peer {
        I::PeerSelf => return Some(self_id),
        I::User(user) => PeerId::user(user.user_id)?,
        I::UserFromMessage(user) => PeerId::user(user.user_id)?,
        I::Chat(chat) => PeerId::chat(chat.chat_id)?,
        I::Channel(channel) => PeerId::channel(channel.channel_id)?,
        I::ChannelFromMessage(channel) => PeerId::channel(channel.channel_id)?,
        I::Empty => return None,
    };
    Some(dialog_id(id))
}

/// The user's chat folders, in their order.
pub async fn folders(
    tg: &Telegram,
    slot: Option<&str>,
    self_id: i64,
) -> Result<Vec<Folder>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let tl::enums::messages::DialogFilters::Filters(found) = handles
        .client
        .invoke(&tl::functions::messages::GetDialogFilters {})
        .await?;
    let ids = |peers: &[tl::enums::InputPeer]| -> Vec<i64> {
        peers
            .iter()
            .filter_map(|peer| input_peer_id(peer, self_id))
            .collect()
    };
    Ok(found
        .filters
        .into_iter()
        .filter_map(|filter| match filter {
            tl::enums::DialogFilter::Filter(f) => {
                let tl::enums::TextWithEntities::Entities(title) = f.title;
                let pinned_peers = ids(&f.pinned_peers);
                let mut include = pinned_peers.clone();
                include.extend(ids(&f.include_peers));
                Some(Folder {
                    id: f.id,
                    title: title.text,
                    emoticon: f.emoticon,
                    contacts: f.contacts,
                    non_contacts: f.non_contacts,
                    groups: f.groups,
                    channels: f.broadcasts,
                    bots: f.bots,
                    exclude_muted: f.exclude_muted,
                    exclude_read: f.exclude_read,
                    exclude_archived: f.exclude_archived,
                    include,
                    pinned_peers,
                    exclude: ids(&f.exclude_peers),
                })
            }
            tl::enums::DialogFilter::Chatlist(f) => {
                let tl::enums::TextWithEntities::Entities(title) = f.title;
                let pinned_peers = ids(&f.pinned_peers);
                let mut include = pinned_peers.clone();
                include.extend(ids(&f.include_peers));
                Some(Folder {
                    id: f.id,
                    title: title.text,
                    emoticon: f.emoticon,
                    contacts: false,
                    non_contacts: false,
                    groups: false,
                    channels: false,
                    bots: false,
                    exclude_muted: false,
                    exclude_read: false,
                    exclude_archived: false,
                    include,
                    pinned_peers,
                    exclude: Vec::new(),
                })
            }
            tl::enums::DialogFilter::Default => None,
        })
        .collect())
}

/// Formatting spans the window knows how to draw; the rest are dropped.
/// `pub(crate)`: `actions::edit_message` caches an accepted own edit before
/// the echo update arrives, and must serialize entities exactly like history.
pub(crate) fn entities(list: &[tl::enums::MessageEntity]) -> Vec<cache::Entity> {
    use tl::enums::MessageEntity as E;
    let span = |kind: &str, offset: i32, length: i32, target: Option<String>| cache::Entity {
        kind: kind.to_owned(),
        offset,
        length,
        target,
    };
    list.iter()
        .filter_map(|entity| {
            Some(match entity {
                E::Bold(e) => span("bold", e.offset, e.length, None),
                E::Italic(e) => span("italic", e.offset, e.length, None),
                E::Underline(e) => span("underline", e.offset, e.length, None),
                E::Strike(e) => span("strike", e.offset, e.length, None),
                E::Code(e) => span("code", e.offset, e.length, None),
                E::Pre(e) => span(
                    "pre",
                    e.offset,
                    e.length,
                    (!e.language.is_empty()).then(|| e.language.clone()),
                ),
                E::Spoiler(e) => span("spoiler", e.offset, e.length, None),
                E::Blockquote(e) => span("quote", e.offset, e.length, None),
                E::Url(e) => span("url", e.offset, e.length, None),
                E::TextUrl(e) => span("textUrl", e.offset, e.length, Some(e.url.clone())),
                E::Mention(e) => span("mention", e.offset, e.length, None),
                E::MentionName(e) => {
                    let id = PeerId::user(e.user_id).map(dialog_id)?;
                    span("mentionName", e.offset, e.length, Some(id.to_string()))
                }
                E::Hashtag(e) => span("hashtag", e.offset, e.length, None),
                E::Email(e) => span("email", e.offset, e.length, None),
                E::Phone(e) => span("phone", e.offset, e.length, None),
                E::BotCommand(e) => span("command", e.offset, e.length, None),
                E::CustomEmoji(e) => span(
                    "customEmoji",
                    e.offset,
                    e.length,
                    Some(e.document_id.to_string()),
                ),
                _ => return None,
            })
        })
        .collect()
}

pub(crate) fn web_preview(page: &tl::enums::WebPage) -> Option<cache::WebPreview> {
    let tl::enums::WebPage::Page(page) = page else {
        return None;
    };
    let preview = cache::WebPreview {
        url: page.url.clone(),
        site: page.site_name.clone().unwrap_or_default(),
        title: page.title.clone().unwrap_or_default(),
        description: page
            .description
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(300)
            .collect(),
    };
    // A preview with nothing to say is not worth a box.
    (!preview.site.is_empty() || !preview.title.is_empty() || !preview.description.is_empty())
        .then_some(preview)
}

fn reaction_key(reaction: &tl::enums::Reaction) -> Option<String> {
    match reaction {
        tl::enums::Reaction::Emoji(emoji) => Some(emoji.emoticon.clone()),
        // A custom emoji is named by its document; the window draws its
        // picture when that is switched on, a sparkle otherwise.
        tl::enums::Reaction::CustomEmoji(custom) => Some(format!("custom:{}", custom.document_id)),
        // Telegram Stars: shown, never sent from here (they cost money).
        tl::enums::Reaction::Paid => Some("paid".to_owned()),
        tl::enums::Reaction::Empty => None,
    }
}

pub(crate) fn raw_peer_dialog_id(peer: &tl::enums::Peer) -> i64 {
    match peer {
        tl::enums::Peer::User(u) => PeerId::user(u.user_id).map(dialog_id).unwrap_or_default(),
        tl::enums::Peer::Chat(c) => PeerId::chat(c.chat_id).map(dialog_id).unwrap_or_default(),
        tl::enums::Peer::Channel(c) => PeerId::channel(c.channel_id)
            .map(dialog_id)
            .unwrap_or_default(),
    }
}

/// The reactions under a message, most popular first (Telegram's order).
pub fn reactions(raw: Option<&tl::enums::MessageReactions>) -> Vec<cache::Reaction> {
    let Some(tl::enums::MessageReactions::Reactions(raw)) = raw else {
        return Vec::new();
    };
    let mut list: Vec<cache::Reaction> = Vec::new();
    for tl::enums::ReactionCount::Count(count) in &raw.results {
        let Some(emoji) = reaction_key(&count.reaction) else {
            continue;
        };
        let mine = count.chosen_order.is_some();
        // One entry per emoji: the window keys the list by it.
        match list.iter_mut().find(|reaction| reaction.emoji == emoji) {
            Some(same) => {
                same.count += count.count;
                same.mine |= mine;
            }
            None => list.push(cache::Reaction {
                emoji,
                count: count.count,
                mine,
                recent: Vec::new(),
            }),
        }
    }
    if let Some(recent_list) = &raw.recent_reactions {
        for tl::enums::MessagePeerReaction::Reaction(pr) in recent_list {
            let Some(emoji) = reaction_key(&pr.reaction) else {
                continue;
            };
            let peer_id = raw_peer_dialog_id(&pr.peer_id);
            if let Some(entry) = list.iter_mut().find(|r| r.emoji == emoji) {
                if entry.recent.len() < 3 && !entry.recent.iter().any(|p| p.peer_id == peer_id) {
                    entry.recent.push(cache::ReactionPeer {
                        peer_id,
                        date: i64::from(pr.date),
                    });
                }
            }
        }
    }
    list
}

/// Turns Telegram's user status into what the window shows.
pub fn presence(status: &tl::enums::UserStatus) -> Presence {
    use tl::enums::UserStatus;
    let (kind, at) = match status {
        UserStatus::Online(online) => ("online", online.expires),
        UserStatus::Offline(offline) => ("offline", offline.was_online),
        UserStatus::Recently(_) => ("recently", 0),
        UserStatus::LastWeek(_) => ("week", 0),
        UserStatus::LastMonth(_) => ("month", 0),
        UserStatus::Empty => ("hidden", 0),
    };
    Presence {
        kind,
        at: at.into(),
    }
}

/// The current status of a private chat's user, fetched fresh when the chat
/// is opened (the list's copy may be minutes old).
pub async fn peer_presence(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<Option<Presence>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer_ref = resolve_peer(&handles, peer_id).await?;
    if peer_ref.id.kind() != PeerKind::User {
        return Ok(None);
    }
    let request = tl::functions::users::GetUsers {
        id: vec![(&peer_ref).into()],
    };
    let users = handles.client.invoke(&request).await?;
    Ok(users.into_iter().find_map(|user| match user {
        tl::enums::User::User(user) if !user.is_self && !user.bot => Some(presence(
            user.status
                .as_ref()
                .unwrap_or(&tl::enums::UserStatus::Empty),
        )),
        _ => None,
    }))
}

pub fn message_row(message: &Message, peer_id: i64) -> MessageRow {
    let msg_media = message.media();
    let info = media::describe_media(message, msg_media.as_ref(), false);
    let media_identity = match &message.raw {
        tl::enums::Message::Message(raw) => media::stable_media_identity(raw.media.as_ref()),
        _ => None,
    };
    let (image_w, image_h) = info
        .image
        .as_ref()
        .map_or((0, 0), |image| (image.width, image.height));
    // Forward header: the display name folds from_name / post_author /
    // saved_from_name (whichever the server sent). Only from_id present →
    // "" stays: the UI shows the generic header; resolving the peer would
    // need a session lookup this pure mapping must not do.
    let (fwd_name, fwd_date) = match message.forward_header() {
        Some(tl::enums::MessageFwdHeader::Header(header)) => (
            header
                .from_name
                .or(header.post_author)
                .or(header.saved_from_name)
                .unwrap_or_default(),
            i64::from(header.date),
        ),
        None => (String::new(), 0),
    };
    let text = service::text(message).unwrap_or_else(|| message.text().to_owned());
    let mut kind = info.kind.to_owned();
    let web = match &msg_media {
        Some(grammers_client::media::Media::WebPage(page)) => web_preview(&page.raw.webpage),
        _ => None,
    };
    if kind == "text"
        && text.is_empty()
        && web.is_none()
        && matches!(
            &message.raw,
            tl::enums::Message::Message(raw)
                if matches!(raw.media, Some(tl::enums::MessageMedia::WebPage(_)))
        )
    {
        kind = "media".to_owned();
    }
    if kind == "text" && text.is_empty() && web.is_none() {
        tracing::debug!(peer_id, id = message.id(), "empty text message row");
    }
    let (comments, replies_count, invert_media) = match &message.raw {
        tl::enums::Message::Message(raw) => {
            let (c, rc) = match &raw.replies {
                Some(tl::enums::MessageReplies::Replies(r)) => (r.comments, r.replies),
                None => (false, 0),
            };
            (c, rc, raw.invert_media)
        }
        _ => (false, 0, false),
    };
    MessageRow {
        id: message.id(),
        peer_id,
        // Short updates carry no sender; an ID of 0 means "unknown".
        sender_id: message.sender_id().map(dialog_id).filter(|id| *id != 0),
        sender_name: message.sender().map(display_name).unwrap_or_default(),
        date: message.date().as_second(),
        text,
        kind,
        outgoing: message.outgoing(),
        // Telegram also stamps an edit date for changes it marks hidden
        // (reactions, for one); official clients do not say "edited" then.
        edited: message.edit_date().is_some() && !message.edit_hide(),
        edit_date: message.edit_date().map(|d| d.as_second()),
        image_w,
        image_h,
        file_name: info.file_name,
        file_size: info.file_size,
        playable: info.file_ext.is_some(),
        duration: info.duration,
        grouped_id: message.grouped_id().map(|id| id.to_string()),
        reply_to_id: message_reply_in_dialog(message),
        entities: if message.action().is_some() {
            Vec::new()
        } else {
            message
                .fmt_entities()
                .map(|list| entities(list))
                .unwrap_or_default()
        },
        web,
        reactions: match &message.raw {
            tl::enums::Message::Message(raw) => reactions(raw.reactions.as_ref()),
            _ => Vec::new(),
        },
        // Fresh rows from the network are never pre-flagged; the local
        // anti-delete bookkeeping is owned by the cache layer.
        deleted: false,
        deleted_at: None,
        media_path: None,
        media_identity,
        // Self-destructing (TTL / view-once) media: the chip in the UI tells
        // the user why the picture behaves differently.
        ephemeral: msg_media.as_ref().is_some_and(media::is_ephemeral),
        // The stripped thumbnail rides along so the window can draw an
        // instant placeholder before the real picture downloads.
        stripped: match &message.raw {
            tl::enums::Message::Message(raw) => raw.media.as_ref().and_then(|media| match media {
                tl::enums::MessageMedia::Photo(photo) if photo.ttl_seconds.is_none() => {
                    photo_stripped_thumb(photo)
                }
                _ => None,
            }),
            _ => None,
        },
        fwd_name,
        fwd_date,
        poll: match &msg_media {
            Some(grammers_client::media::Media::Poll(poll)) => {
                Some(poll_data(&poll.raw, &poll.raw_results))
            }
            _ => None,
        },
        comments,
        replies_count,
        invert_media,
        forwards: match &message.raw {
            tl::enums::Message::Message(raw) => raw.forwards.unwrap_or(0),
            _ => 0,
        },
        inline_keyboard: match &message.raw {
            tl::enums::Message::Message(raw) => extract_inline_keyboard(raw.reply_markup.as_ref()),
            _ => None,
        },
        rich_content: message.rich_message().map(crate::rich_message::decode),
        service: message.action().and_then(service::action_data),
        media_spoiler: match &message.raw {
            tl::enums::Message::Message(raw) => media::media_spoiler(raw.media.as_ref()),
            _ => false,
        },
        todo: info.todo,
        export_protected: raw_message_export_protection(&message.raw),
        topic_id: crate::forum::message_topic_id(&message.raw),
    }
}

/// Extracts bot inline keyboard rows (`ReplyInlineMarkup`) into UI-safe button metadata.
pub(crate) fn extract_inline_keyboard(
    markup: Option<&tl::enums::ReplyMarkup>,
) -> Option<Vec<Vec<cache::InlineButton>>> {
    use base64::Engine as _;
    let Some(tl::enums::ReplyMarkup::ReplyInlineMarkup(inline)) = markup else {
        return None;
    };
    let mut rows = Vec::new();
    for raw_row in inline.rows.iter().take(16) {
        let tl::enums::KeyboardInlineButtonRow::Row(row) = raw_row;
        let mut btns = Vec::new();
        for raw_btn in row.buttons.iter().take(8) {
            let tl::enums::KeyboardInlineButton::Button(btn) = raw_btn;
            let (kind, data) = match &btn.r#type {
                tl::enums::InlineButtonType::Callback(c) => {
                    if c.data.len() <= 256 {
                        (
                            "callback",
                            Some(base64::engine::general_purpose::STANDARD.encode(&c.data)),
                        )
                    } else {
                        ("other", None)
                    }
                }
                tl::enums::InlineButtonType::Url(u) if u.url.chars().nth(2048).is_none() => {
                    ("url", Some(u.url.clone()))
                }
                tl::enums::InlineButtonType::UrlAuth(u) if u.url.chars().nth(2048).is_none() => {
                    ("url", Some(u.url.clone()))
                }
                tl::enums::InlineButtonType::WebView(w) if w.url.chars().nth(2048).is_none() => {
                    ("webApp", Some(w.url.clone()))
                }
                tl::enums::InlineButtonType::Url(_)
                | tl::enums::InlineButtonType::UrlAuth(_)
                | tl::enums::InlineButtonType::WebView(_) => ("other", None),
                tl::enums::InlineButtonType::Copy(c) => {
                    ("copy", Some(c.copy_text.chars().take(2048).collect()))
                }
                tl::enums::InlineButtonType::SwitchInline(s) => {
                    ("switchInline", Some(s.query.chars().take(512).collect()))
                }
                _ => ("other", None),
            };
            btns.push(cache::InlineButton {
                text: btn.text.chars().take(128).collect(),
                kind: kind.to_owned(),
                data,
            });
        }
        if !btns.is_empty() {
            rows.push(btns);
        }
    }
    (!rows.is_empty()).then_some(rows)
}

/// Plain text of a TextWithEntities (question, answer, solution).
fn plain_text(text: &tl::enums::TextWithEntities) -> String {
    let tl::enums::TextWithEntities::Entities(text) = text;
    text.text.clone()
}

/// The poll payload for the window: question and answers as plain text,
/// per-answer counters matched by option bytes, options base64-encoded for
/// the TS boundary (a vote sends them back verbatim). Shared by the row
/// extraction and the live updateMessagePoll arm.
pub fn poll_data(poll: &tl::types::Poll, results: &tl::types::PollResults) -> PollData {
    use base64::Engine as _;
    let answers = poll
        .answers
        .iter()
        .filter_map(|answer| match answer {
            tl::enums::PollAnswer::Answer(answer) => Some(answer),
            // InputPollAnswer is an open-answer draft, not a voted option.
            tl::enums::PollAnswer::InputPollAnswer(_) => None,
        })
        .map(|answer| {
            let voters = results.results.as_ref().and_then(|list| {
                list.iter().find_map(|entry| match entry {
                    tl::enums::PollAnswerVoters::Voters(entry) if entry.option == answer.option => {
                        Some(entry)
                    }
                    _ => None,
                })
            });
            PollAnswer {
                text: plain_text(&answer.text),
                option: base64::engine::general_purpose::STANDARD.encode(&answer.option),
                voters: voters.and_then(|entry| entry.voters).unwrap_or(0),
                chosen: voters.is_some_and(|entry| entry.chosen),
                correct: voters.is_some_and(|entry| entry.correct),
            }
        })
        .collect();
    PollData {
        poll_id: poll.id,
        question: plain_text(&poll.question),
        answers,
        total_voters: results.total_voters.unwrap_or(0),
        closed: poll.closed,
        public_voters: poll.public_voters,
        multiple_choice: poll.multiple_choice,
        quiz: poll.quiz,
        hide_results_until_close: poll.hide_results_until_close,
        creator: poll.creator,
        has_results: results
            .results
            .as_ref()
            .is_some_and(|list| !list.is_empty()),
        solution: results.solution.clone().unwrap_or_default(),
    }
}

/// Whether downloading self-destructing media is permitted: only when the
/// user opted into keeping TTL media (`save_ttl`). Plain Telegram behaviour
/// is to refuse, so the default (off) keeps the gate closed.
#[cfg(test)]
pub fn allow_ephemeral_download(settings: &crate::settings::AppSettings) -> bool {
    settings.save_ttl
}

pub fn dialog_id(id: PeerId) -> i64 {
    id.bot_api_dialog_id().unwrap_or_default()
}

/// One-line text for the dialog list; "[kind]" when only the kind describes it.
pub fn preview(message: &Message) -> String {
    const MAX_CHARS: usize = 120;
    let text = match service::text(message) {
        Some(service_text) => service_text,
        None => {
            let raw = message.text();
            match message.fmt_entities() {
                Some(raw_entities) => {
                    let ents = entities(raw_entities);
                    cache::mask_spoiler_text(raw, &ents)
                }
                None => raw.to_owned(),
            }
        }
    };
    let mut line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(MAX_CHARS)
        .collect();
    if line.trim().is_empty() {
        let kind = media::describe_meta(message).kind;
        line = if kind == "text" {
            "Сообщение".to_owned()
        } else {
            format!("[{kind}]")
        };
    }
    line
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageReactionEntry {
    pub peer_id: i64,
    pub name: String,
    pub photo_id: Option<String>,
    pub emoji: String,
    pub date: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ReadParticipant {
    pub user_id: i64,
    pub name: String,
    pub photo_id: Option<String>,
    pub date: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiscussionInfo {
    pub discussion_peer_id: i64,
    pub top_msg_id: i32,
    pub read_inbox_max_id: Option<i32>,
    pub unread_count: i32,
    pub post: Option<MessageRow>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageMediaDetailsExport {
    pub mime_type: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_seconds: Option<i32>,
    pub size_bytes: Option<i64>,
    pub codec: Option<String>,
    pub bitrate: Option<i32>,
    pub sticker_set_id: Option<String>,
    pub dc_id: Option<i32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageDetailsExport {
    pub schema_version: u32,
    pub peer_id: String,
    pub message_id: i32,
    pub sender_id: Option<String>,
    pub sent_at: i64,
    pub forwarded_from_sent_at: Option<i64>,
    pub deletion_observed_at: Option<i64>,
    pub server_edited_at: Option<i64>,
    pub forwards: Option<i32>,
    pub views: Option<i32>,
    pub media: Option<MessageMediaDetailsExport>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageTechnicalDetails {
    pub peer_id: String,
    pub message_id: i32,
    pub server_edited_at: Option<i64>,
    pub views: Option<i32>,
    pub forwards: Option<i32>,
    pub mime_type: Option<String>,
    pub dc_id: Option<i32>,
    pub sticker_set_id: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_seconds: Option<i32>,
    pub size_bytes: Option<i64>,
    pub codec: Option<String>,
    pub bitrate: Option<i32>,
    pub encoder: Option<String>,
    pub media_kind: String,
    pub poll_summary: Option<String>,
    pub service_detail: Option<String>,
    pub cached_file_available: bool,
}

/// Builds a sanitized JSON-export DTO strictly from a cached `MessageRow`.
/// Never includes message text, local paths, access hashes, session keys, or
/// TTL media metadata.
pub fn build_message_details_export(row: &MessageRow) -> MessageDetailsExport {
    let media = if row.ephemeral || row.kind == "text" || row.kind == "service" {
        None
    } else {
        let width = (row.image_w > 0).then_some(row.image_w);
        let height = (row.image_h > 0).then_some(row.image_h);
        let duration_seconds = (row.duration > 0).then_some(row.duration);
        let size_bytes = (row.file_size > 0).then_some(row.file_size);
        if width.is_none() && height.is_none() && duration_seconds.is_none() && size_bytes.is_none()
        {
            None
        } else {
            Some(MessageMediaDetailsExport {
                mime_type: None,
                width,
                height,
                duration_seconds,
                size_bytes,
                codec: None,
                bitrate: None,
                sticker_set_id: None,
                dc_id: None,
            })
        }
    };
    MessageDetailsExport {
        schema_version: 1,
        peer_id: row.peer_id.to_string(),
        message_id: row.id,
        sender_id: row.sender_id.map(|id| id.to_string()),
        sent_at: row.date,
        forwarded_from_sent_at: (row.fwd_date > 0).then_some(row.fwd_date),
        deletion_observed_at: row.deleted_at,
        server_edited_at: None,
        forwards: (row.forwards > 0).then_some(row.forwards),
        views: None,
        media,
    }
}

/// Returns sanitized technical metadata for export strictly from the local cache.
pub async fn message_details_export(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<MessageDetailsExport>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let row = crate::store::with_db_read_async(&handles.db, move |conn| {
        cache::get_message_checked(conn, peer_id, message_id)
    })
    .await?;
    Ok(row.as_ref().map(build_message_details_export))
}

fn sticker_set_id_from(stickerset: &tl::enums::InputStickerSet) -> Option<String> {
    match stickerset {
        tl::enums::InputStickerSet::Id(id) => Some(id.id.to_string()),
        tl::enums::InputStickerSet::ShortName(sn) if !sn.short_name.is_empty() => {
            Some(sn.short_name.clone())
        }
        _ => None,
    }
}

fn format_poll_summary(
    quiz: bool,
    closed: bool,
    multiple_choice: bool,
    option_count: usize,
    total_voters: Option<i32>,
) -> String {
    let mut parts = vec![
        if quiz {
            "викторина"
        } else {
            "опрос"
        }
        .to_owned(),
    ];
    if closed {
        parts.push("закрыт".to_owned());
    }
    if multiple_choice {
        parts.push("несколько вариантов".to_owned());
    }
    parts.push(format!("вариантов: {option_count}"));
    if let Some(voters) = total_voters {
        parts.push(format!("голосов: {voters}"));
    }
    parts.join(", ")
}

fn format_service_detail(action: &tl::enums::MessageAction) -> String {
    use tl::enums::MessageAction as Action;
    match action {
        Action::ChatCreate(a) => format!("chat_create: {}", a.title),
        Action::ChannelCreate(a) => format!("channel_create: {}", a.title),
        Action::ChatEditTitle(a) => format!("chat_edit_title: {}", a.title),
        Action::ChatEditPhoto(_) => "chat_edit_photo".to_owned(),
        Action::ChatDeletePhoto => "chat_delete_photo".to_owned(),
        Action::ChatAddUser(_) => "chat_add_user".to_owned(),
        Action::ChatDeleteUser(_) => "chat_delete_user".to_owned(),
        Action::ChatJoinedByLink(_) => "chat_joined_by_link".to_owned(),
        Action::ChatJoinedByRequest => "chat_joined_by_request".to_owned(),
        Action::ChatMigrateTo(_) => "chat_migrate_to".to_owned(),
        Action::ChannelMigrateFrom(_) => "channel_migrate_from".to_owned(),
        Action::PinMessage => "pin_message".to_owned(),
        Action::HistoryClear => "history_clear".to_owned(),
        Action::PhoneCall(a) => if a.video { "video_call" } else { "phone_call" }.to_owned(),
        Action::ContactSignUp => "contact_sign_up".to_owned(),
        Action::ScreenshotTaken => "screenshot_taken".to_owned(),
        Action::GroupCall(_) | Action::GroupCallScheduled(_) | Action::InviteToGroupCall(_) => {
            "group_call".to_owned()
        }
        Action::TopicCreate(a) => format!("topic_create: {}", a.title),
        Action::CustomAction(a) if !a.message.is_empty() => a.message.clone(),
        _ => "service".to_owned(),
    }
}

fn compute_bitrate(size_bytes: Option<i64>, duration_seconds: Option<i32>) -> Option<i32> {
    let size = size_bytes.filter(|&s| s > 0)?;
    let dur = duration_seconds.filter(|&d| d > 0)?;
    size.checked_mul(8)
        .and_then(|bits| i32::try_from(bits / i64::from(dur)).ok())
        .filter(|&b| b > 0)
}

/// Maps optional live TL message data and optional cached `MessageRow` into
/// `MessageTechnicalDetails` without inventing zero values for missing fields.
pub fn map_tl_technical_details(
    peer_id: i64,
    message_id: i32,
    tl_message: Option<&tl::enums::Message>,
    cached_row: Option<&MessageRow>,
) -> Option<MessageTechnicalDetails> {
    if cached_row.is_none() && matches!(tl_message, None | Some(tl::enums::Message::Empty(_))) {
        return None;
    }

    let mut server_edited_at = None;
    let mut views = None;
    let mut forwards = cached_row.and_then(|r| (r.forwards > 0).then_some(r.forwards));
    let mut mime_type = None;
    let mut dc_id = None;
    let mut sticker_set_id = None;
    let mut width = cached_row.and_then(|r| (!r.ephemeral && r.image_w > 0).then_some(r.image_w));
    let mut height = cached_row.and_then(|r| (!r.ephemeral && r.image_h > 0).then_some(r.image_h));
    let mut duration_seconds =
        cached_row.and_then(|r| (!r.ephemeral && r.duration > 0).then_some(r.duration));
    let mut size_bytes =
        cached_row.and_then(|r| (!r.ephemeral && r.file_size > 0).then_some(r.file_size));
    let mut codec = None;
    let mut media_kind = cached_row
        .map(|r| r.kind.clone())
        .unwrap_or_else(|| "text".to_owned());
    let mut poll_summary = cached_row.and_then(|r| {
        r.poll.as_ref().map(|p| {
            format_poll_summary(
                p.quiz,
                p.closed,
                p.multiple_choice,
                p.answers.len(),
                (p.total_voters > 0).then_some(p.total_voters),
            )
        })
    });
    let mut service_detail = cached_row
        .filter(|r| r.kind == "service" && !r.text.is_empty())
        .map(|r| r.text.clone());

    match tl_message {
        Some(tl::enums::Message::Message(m)) => {
            server_edited_at = if m.edit_hide {
                None
            } else {
                m.edit_date.map(i64::from)
            };
            views = m.views;
            forwards = m.forwards;
            match m.media.as_ref() {
                None | Some(tl::enums::MessageMedia::Empty) => {
                    media_kind = "text".to_owned();
                }
                Some(tl::enums::MessageMedia::WebPage(_)) => {
                    media_kind = if m.message.is_empty() {
                        "media".to_owned()
                    } else {
                        "text".to_owned()
                    };
                }
                Some(tl::enums::MessageMedia::Photo(p)) => {
                    media_kind = "photo".to_owned();
                    if p.ttl_seconds.is_none() {
                        if let Some(tl::enums::Photo::Photo(photo)) = &p.photo {
                            dc_id = Some(photo.dc_id);
                            mime_type = Some("image/jpeg".to_owned());
                            let best = photo
                                .sizes
                                .iter()
                                .filter_map(|sz| match sz {
                                    tl::enums::PhotoSize::Size(s) => {
                                        Some((s.w, s.h, i64::from(s.size)))
                                    }
                                    tl::enums::PhotoSize::Progressive(s) => Some((
                                        s.w,
                                        s.h,
                                        s.sizes.iter().max().copied().map(i64::from).unwrap_or(0),
                                    )),
                                    _ => None,
                                })
                                .max_by_key(|(w, h, _)| (*w).max(*h));
                            if let Some((w, h, sz)) = best {
                                if w > 0 {
                                    width = Some(w);
                                }
                                if h > 0 {
                                    height = Some(h);
                                }
                                if sz > 0 {
                                    size_bytes = Some(sz);
                                }
                            }
                        }
                    }
                }
                Some(tl::enums::MessageMedia::Document(d)) => {
                    let info = media::document_info_with(d, false);
                    media_kind = info.kind.to_owned();
                    if d.ttl_seconds.is_none() {
                        if let Some(tl::enums::Document::Document(doc)) = &d.document {
                            if !doc.mime_type.is_empty() {
                                mime_type = Some(doc.mime_type.clone());
                            }
                            dc_id = Some(doc.dc_id);
                            if doc.size > 0 {
                                size_bytes = Some(doc.size);
                            }
                            let mut attr_w = None;
                            let mut attr_h = None;
                            for attr in &doc.attributes {
                                match attr {
                                    tl::enums::DocumentAttribute::Video(v) => {
                                        if v.w > 0 {
                                            attr_w = Some(v.w);
                                        }
                                        if v.h > 0 {
                                            attr_h = Some(v.h);
                                        }
                                        if v.duration > 0.0 {
                                            duration_seconds = Some(v.duration.round() as i32);
                                        }
                                        if let Some(vc) = &v.video_codec {
                                            if !vc.is_empty() {
                                                codec = Some(vc.clone());
                                            }
                                        }
                                    }
                                    tl::enums::DocumentAttribute::Audio(a) => {
                                        if a.duration > 0 {
                                            duration_seconds = Some(a.duration);
                                        }
                                    }
                                    tl::enums::DocumentAttribute::ImageSize(sz) => {
                                        if attr_w.is_none() && sz.w > 0 {
                                            attr_w = Some(sz.w);
                                        }
                                        if attr_h.is_none() && sz.h > 0 {
                                            attr_h = Some(sz.h);
                                        }
                                    }
                                    tl::enums::DocumentAttribute::Sticker(st) => {
                                        sticker_set_id = sticker_set_id_from(&st.stickerset);
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(w) = attr_w {
                                width = Some(w);
                            }
                            if let Some(h) = attr_h {
                                height = Some(h);
                            }
                        }
                    }
                }
                Some(tl::enums::MessageMedia::Poll(p)) => {
                    media_kind = "poll".to_owned();
                    let tl::enums::Poll::Poll(poll) = &p.poll;
                    let tl::enums::PollResults::Results(results) = &p.results;
                    poll_summary = Some(format_poll_summary(
                        poll.quiz,
                        poll.closed,
                        poll.multiple_choice,
                        poll.answers.len(),
                        results.total_voters,
                    ));
                }
                Some(tl::enums::MessageMedia::Contact(_)) => {
                    media_kind = "contact".to_owned();
                }
                Some(
                    tl::enums::MessageMedia::Geo(_)
                    | tl::enums::MessageMedia::GeoLive(_)
                    | tl::enums::MessageMedia::Venue(_),
                ) => {
                    media_kind = "location".to_owned();
                }
                Some(tl::enums::MessageMedia::Dice(_)) => {
                    media_kind = "dice".to_owned();
                }
                Some(other) => {
                    media_kind = media::describe_raw_media(other).kind.to_owned();
                }
            }
        }
        Some(tl::enums::Message::Service(s)) => {
            media_kind = "service".to_owned();
            service_detail = Some(format_service_detail(&s.action));
        }
        Some(tl::enums::Message::Empty(_)) | None => {}
    }

    let bitrate = compute_bitrate(size_bytes, duration_seconds);

    Some(MessageTechnicalDetails {
        peer_id: peer_id.to_string(),
        message_id,
        server_edited_at,
        views,
        forwards,
        mime_type,
        dc_id,
        sticker_set_id,
        width,
        height,
        duration_seconds,
        size_bytes,
        codec,
        bitrate,
        encoder: None,
        media_kind,
        poll_summary,
        service_detail,
        cached_file_available: false,
    })
}

fn find_cached_media_file(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    message_id: i32,
    cached_row: Option<&MessageRow>,
) -> Option<PathBuf> {
    if let Some(media_path) = cached_row.and_then(|r| r.media_path.as_deref()) {
        let p = PathBuf::from(media_path);
        if p.is_file() {
            return Some(p);
        }
    }
    let dir = tg.cache_dir_for(slot).join("files");
    for ext in ["mp4", "mov", "mkv", "webm", "ogg", "mp3", "m4a", "jpg"] {
        let p = dir.join(format!("{peer_id}_{message_id}.{ext}"));
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Returns technical metadata for a message by combining the local cache, a
/// best-effort live TL lookup, and bounded header/trailer inspection of any
/// media file already present on disk (never triggers a download).
pub async fn message_technical_details(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<MessageTechnicalDetails>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let cached_row = crate::store::with_db_read_async(&handles.db, move |conn| {
        cache::get_message_checked(conn, peer_id, message_id)
    })
    .await?;

    let tl_message = match resolve_peer(&handles, peer_id).await {
        Ok(peer) => {
            match crate::download::timed(
                "message technical details",
                crate::download::METADATA_TIMEOUT,
                async {
                    Ok(handles
                        .client
                        .get_messages_by_id(peer, &[message_id])
                        .await?)
                },
            )
            .await
            {
                Ok(msgs) => msgs.into_iter().next().flatten().map(|m| m.raw),
                Err(_) => None,
            }
        }
        Err(_) => None,
    };

    let Some(mut details) = map_tl_technical_details(
        peer_id,
        message_id,
        tl_message.as_ref(),
        cached_row.as_ref(),
    ) else {
        return Ok(None);
    };

    let tl_ephemeral = matches!(
        tl_message.as_ref(),
        Some(tl::enums::Message::Message(m))
            if matches!(
                m.media.as_ref(),
                Some(tl::enums::MessageMedia::Photo(p)) if p.ttl_seconds.is_some()
            ) || matches!(
                m.media.as_ref(),
                Some(tl::enums::MessageMedia::Document(d)) if d.ttl_seconds.is_some()
            )
    );
    let is_ephemeral = cached_row.as_ref().is_some_and(|r| r.ephemeral) || tl_ephemeral;
    if is_ephemeral {
        details.cached_file_available = false;
        details.mime_type = None;
        details.width = None;
        details.height = None;
        details.duration_seconds = None;
        details.size_bytes = None;
        details.codec = None;
        details.bitrate = None;
        details.encoder = None;
    } else {
        let local_file =
            find_cached_media_file(tg, &handles.slot, peer_id, message_id, cached_row.as_ref());
        details.cached_file_available = local_file.is_some();
        if let Some(path) = local_file {
            let should_inspect = matches!(
                details.media_kind.as_str(),
                "video" | "round" | "gif" | "audio" | "voice"
            );
            if should_inspect {
                let cached_name = cached_row
                    .as_ref()
                    .map(|r| r.file_name.clone())
                    .unwrap_or_default();
                if let Ok(Ok(report)) = tokio::task::spawn_blocking(move || {
                    crate::round_inspect::inspect_cached_file_sync(&path, cached_name)
                })
                .await
                {
                    if details.encoder.is_none() {
                        details.encoder = report.encoder;
                    }
                    if details.size_bytes.is_none() && report.file_size > 0 {
                        details.size_bytes = Some(report.file_size);
                    }
                    if details.bitrate.is_none() {
                        details.bitrate =
                            compute_bitrate(details.size_bytes, details.duration_seconds);
                    }
                }
            }
        }
    }

    Ok(Some(details))
}

fn chat_photo_id(photo: &tl::enums::ChatPhoto) -> Option<String> {
    match photo {
        tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id.to_string()),
        tl::enums::ChatPhoto::Empty => None,
    }
}

pub(crate) fn peer_lookup_maps(
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> std::collections::HashMap<i64, (String, Option<String>)> {
    let mut map = std::collections::HashMap::with_capacity(users.len() + chats.len());
    for user in users {
        if let tl::enums::User::User(u) = user {
            if let Some(pid) = PeerId::user(u.id) {
                let first = u.first_name.as_deref().unwrap_or("");
                let last = u.last_name.as_deref().unwrap_or("");
                let name = match (first.is_empty(), last.is_empty()) {
                    (false, false) => format!("{first} {last}"),
                    (false, true) => first.to_owned(),
                    (true, false) => last.to_owned(),
                    (true, true) => u.username.clone().unwrap_or_else(|| format!("ID {}", u.id)),
                };
                let photo_id = u.photo.as_ref().and_then(|p| match p {
                    tl::enums::UserProfilePhoto::Photo(photo) => Some(photo.photo_id.to_string()),
                    tl::enums::UserProfilePhoto::Empty => None,
                });
                map.insert(dialog_id(pid), (name, photo_id));
            }
        }
    }
    for chat in chats {
        match chat {
            tl::enums::Chat::Chat(c) => {
                if let Some(pid) = PeerId::chat(c.id) {
                    map.insert(dialog_id(pid), (c.title.clone(), chat_photo_id(&c.photo)));
                }
            }
            tl::enums::Chat::Channel(c) => {
                if let Some(pid) = PeerId::channel(c.id) {
                    map.insert(dialog_id(pid), (c.title.clone(), chat_photo_id(&c.photo)));
                }
            }
            tl::enums::Chat::Forbidden(c) => {
                if let Some(pid) = PeerId::chat(c.id) {
                    map.insert(dialog_id(pid), (c.title.clone(), None));
                }
            }
            tl::enums::Chat::ChannelForbidden(c) => {
                if let Some(pid) = PeerId::channel(c.id) {
                    map.insert(dialog_id(pid), (c.title.clone(), None));
                }
            }
            tl::enums::Chat::Empty(_)
            | tl::enums::Chat::CommunityForbidden(_)
            | tl::enums::Chat::Community(_) => {}
        }
    }
    map
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageReactionsPage {
    pub entries: Vec<MessageReactionEntry>,
    pub total: i32,
    pub next_offset: Option<String>,
}

pub async fn message_reactions_list(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    offset: Option<String>,
) -> Result<MessageReactionsPage, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::GetMessageReactionsList {
        peer: (&peer).into(),
        id: message_id,
        reaction: None,
        offset: offset.filter(|s| !s.is_empty()),
        limit: 50,
    };
    let tl::enums::messages::MessageReactionsList::List(list) =
        handles.client.invoke(&request).await?;
    cache_raw_peers(&handles, &list.users, &list.chats).await;
    let total = list.count.max(0);
    let next_offset = list.next_offset.filter(|s| !s.is_empty());
    let peers = peer_lookup_maps(&list.users, &list.chats);
    let mut entries = Vec::with_capacity(list.reactions.len());
    for tl::enums::MessagePeerReaction::Reaction(r) in list.reactions {
        let Some(emoji) = reaction_key(&r.reaction) else {
            continue;
        };
        let pid = raw_peer_dialog_id(&r.peer_id);
        let (name, photo_id) = peers
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| (format!("ID {pid}"), None));
        entries.push(MessageReactionEntry {
            peer_id: pid,
            name,
            photo_id,
            emoji,
            date: i64::from(r.date),
        });
    }
    Ok(MessageReactionsPage {
        entries,
        total,
        next_offset,
    })
}

// Telegram returns one read timestamp per user. Keep the first position and
// the most recent date if a response contains a duplicate participant.
fn distinct_readers(reads: impl IntoIterator<Item = (i64, i64)>) -> Vec<(i64, i64)> {
    let mut index = std::collections::HashMap::new();
    let mut participants: Vec<(i64, i64)> = Vec::new();
    for (uid, date) in reads {
        let pos = *index.entry(uid).or_insert(participants.len());
        if let Some(entry) = participants.get_mut(pos) {
            entry.1 = entry.1.max(date);
        } else {
            participants.push((uid, date));
        }
    }
    participants
}

fn cached_readers(
    conn: &rusqlite::Connection,
    peer_id: i64,
    participants: &[(i64, i64)],
) -> std::collections::HashMap<i64, (String, Option<String>)> {
    let mut resolved = std::collections::HashMap::with_capacity(participants.len());
    if participants.is_empty() {
        return resolved;
    }
    let mut missing: std::collections::HashSet<_> = participants.iter().map(|p| p.0).collect();
    if let Ok(mut stmt) =
        conn.prepare_cached("SELECT title, photo_id FROM dialogs WHERE peer_id = ?1")
    {
        missing.retain(|&uid| {
            let entry = stmt.query_row([uid], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)));
            if let Ok((name, photo)) = entry
                && !name.is_empty()
            {
                resolved.insert(uid, (name, photo));
                return false;
            }
            true
        });
    }
    // Only materialise strings for the missing readers. Newest sender name wins.
    if !missing.is_empty()
        && let Ok(mut stmt) = conn.prepare_cached(
            "SELECT sender_id, sender_name FROM messages WHERE peer_id = ?1 AND sender_id IS NOT NULL AND sender_name != '' ORDER BY id DESC LIMIT 500",
        )
        && let Ok(mut rows) = stmt.query([peer_id])
    {
        while let Ok(Some(row)) = rows.next() {
            let Ok(uid) = row.get::<_, i64>(0) else { continue };
            if missing.contains(&uid) && let Ok(name) = row.get::<_, String>(1) {
                resolved.insert(uid, (name, None));
                missing.remove(&uid);
                if missing.is_empty() {
                    break;
                }
            }
        }
    }
    resolved
}

pub async fn message_read_participants(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<ReadParticipant>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::GetMessageReadParticipants {
        peer: (&peer).into(),
        msg_id: message_id,
    };
    let raw_participants = handles.client.invoke(&request).await?;
    let participants = distinct_readers(
        raw_participants
            .into_iter()
            .map(|tl::enums::ReadParticipantDate::Date(p)| (p.user_id, i64::from(p.date))),
    );
    let participants_for_cache = participants.clone();
    let mut resolved = crate::store::with_db_read_async(&handles.db, move |conn| {
        Ok(cached_readers(conn, peer_id, &participants_for_cache))
    })
    .await
    .unwrap_or_default();
    let mut input_users: Vec<tl::enums::InputUser> = Vec::new();
    for &(uid, _) in &participants {
        if resolved.contains_key(&uid) {
            continue;
        }
        if let Some(pid) = PeerId::user(uid) {
            if let Ok(Some(info)) = handles.session.peer(pid).await {
                if let Some(auth) = info.auth() {
                    if auth.hash() != 0 {
                        let peer_ref = PeerRef { id: pid, auth };
                        input_users.push((&peer_ref).into());
                    }
                }
            }
        }
    }
    if !input_users.is_empty() {
        if let Ok(users) = handles
            .client
            .invoke(&tl::functions::users::GetUsers { id: input_users })
            .await
        {
            for (uid, val) in peer_lookup_maps(&users, &[]) {
                resolved.insert(uid, val);
            }
        }
    }
    Ok(participants
        .into_iter()
        .map(|(user_id, date)| {
            let (name, photo_id) = resolved
                .remove(&user_id)
                .unwrap_or_else(|| (format!("ID {user_id}"), None));
            ReadParticipant {
                user_id,
                name,
                photo_id,
                date,
            }
        })
        .collect())
}

fn photo_stripped_thumb(photo: &tl::types::MessageMediaPhoto) -> Option<String> {
    let tl::enums::Photo::Photo(photo) = photo.photo.as_ref()? else {
        return None;
    };
    photo.sizes.iter().find_map(|size| match size {
        tl::enums::PhotoSize::PhotoStrippedSize(stripped) => {
            use base64::Engine as _;
            Some(base64::engine::general_purpose::STANDARD.encode(&stripped.bytes))
        }
        _ => None,
    })
}

pub(crate) fn raw_message_row(
    raw_msg: &tl::enums::Message,
    peer_id: i64,
    peers: &std::collections::HashMap<i64, (String, Option<String>)>,
) -> Option<MessageRow> {
    let m = match raw_msg {
        tl::enums::Message::Message(m) => m,
        // #059: Include Message::Service in messages_around & raw history conversions.
        tl::enums::Message::Service(s) => {
            let sender_id = s
                .from_id
                .as_ref()
                .map(raw_peer_dialog_id)
                .filter(|id| *id != 0)
                .or_else(|| {
                    if s.out && matches!(&s.peer_id, tl::enums::Peer::User(_)) {
                        None
                    } else {
                        Some(raw_peer_dialog_id(&s.peer_id)).filter(|id| *id != 0)
                    }
                });
            let bare_sender_id = s.from_id.as_ref().and_then(|p| match p {
                tl::enums::Peer::User(u) => Some(u.user_id),
                _ => None,
            });
            let sender_name = sender_id
                .and_then(|sid| peers.get(&sid).map(|(n, _)| n.clone()))
                .unwrap_or_default();
            let text =
                crate::service::text_from_action(&s.action, s.out, bare_sender_id, &sender_name);
            let media = media::service_media(&s.action);
            let (image_w, image_h) = media
                .image
                .as_ref()
                .map_or((0, 0), |image| (image.width, image.height));
            return Some(MessageRow {
                id: s.id,
                peer_id,
                date: i64::from(s.date),
                sender_id,
                sender_name,
                text,
                kind: "service".to_owned(),
                outgoing: s.out,
                edited: false,
                edit_date: None,
                image_w,
                image_h,
                file_name: String::new(),
                file_size: 0,
                playable: false,
                duration: 0,
                grouped_id: None,
                reactions: Vec::new(),
                reply_to_id: same_dialog_reply_id(&s.reply_to, peer_id),
                entities: Vec::new(),
                web: None,
                deleted: false,
                deleted_at: None,
                media_path: None,
                media_identity: None,
                ephemeral: false,
                stripped: None,
                fwd_name: String::new(),
                fwd_date: 0,
                poll: None,
                comments: false,
                replies_count: 0,
                invert_media: false,
                forwards: 0,
                inline_keyboard: None,
                rich_content: None,
                service: service::action_data(&s.action),
                media_spoiler: false,
                todo: None,
                export_protected: None,
                topic_id: crate::forum::message_topic_id(raw_msg),
            });
        }
        tl::enums::Message::Empty(_) => return None,
    };
    let sender_id = m
        .from_id
        .as_ref()
        .map(raw_peer_dialog_id)
        .filter(|id| *id != 0)
        .or_else(|| {
            if m.out && matches!(&m.peer_id, tl::enums::Peer::User(_)) {
                None
            } else {
                Some(raw_peer_dialog_id(&m.peer_id)).filter(|id| *id != 0)
            }
        });
    let sender_name = sender_id
        .and_then(|sid| peers.get(&sid).map(|(n, _)| n.clone()))
        .unwrap_or_default();
    let (fwd_name, fwd_date) = match &m.fwd_from {
        Some(tl::enums::MessageFwdHeader::Header(h)) => (
            h.from_name
                .clone()
                .or_else(|| h.post_author.clone())
                .or_else(|| h.saved_from_name.clone())
                .unwrap_or_default(),
            i64::from(h.date),
        ),
        None => (String::new(), 0),
    };
    let reply_to_id = same_dialog_reply_id(&m.reply_to, peer_id);
    let (comments, replies_count) = match &m.replies {
        Some(tl::enums::MessageReplies::Replies(r)) => (r.comments, r.replies),
        None => (false, 0),
    };
    let web = m.media.as_ref().and_then(|med| match med {
        tl::enums::MessageMedia::WebPage(wp) => web_preview(&wp.webpage),
        _ => None,
    });
    let poll = m.media.as_ref().and_then(|med| match med {
        tl::enums::MessageMedia::Poll(p) => {
            let tl::enums::Poll::Poll(poll) = &p.poll;
            let tl::enums::PollResults::Results(results) = &p.results;
            Some(poll_data(poll, results))
        }
        _ => None,
    });
    let mut image_w = 0;
    let mut image_h = 0;
    let mut file_name = String::new();
    let mut file_size = 0;
    let mut playable = false;
    let mut duration = 0;
    let mut ephemeral = false;
    let mut stripped = None;
    let mut todo = None;
    let kind = match m.media.as_ref() {
        None | Some(tl::enums::MessageMedia::Empty) => "text".to_owned(),
        Some(tl::enums::MessageMedia::WebPage(_)) => {
            if m.message.is_empty() && web.is_none() {
                "media".to_owned()
            } else {
                "text".to_owned()
            }
        }
        Some(tl::enums::MessageMedia::Photo(p)) => {
            ephemeral = p.ttl_seconds.is_some();
            if !ephemeral {
                if let Some(img) = media::photo_image(p) {
                    image_w = img.width;
                    image_h = img.height;
                }
                stripped = photo_stripped_thumb(p);
            }
            "photo".to_owned()
        }
        Some(tl::enums::MessageMedia::Document(d)) => {
            let info = media::document_info_with(d, false);
            if let Some(img) = info.image {
                image_w = img.width;
                image_h = img.height;
            }
            file_name = info.file_name;
            file_size = info.file_size;
            playable = info.file_ext.is_some();
            duration = info.duration;
            ephemeral = d.ttl_seconds.is_some();
            info.kind.to_owned()
        }
        Some(tl::enums::MessageMedia::Contact(_)) => "contact".to_owned(),
        Some(tl::enums::MessageMedia::Poll(_)) => "poll".to_owned(),
        Some(
            tl::enums::MessageMedia::Geo(_)
            | tl::enums::MessageMedia::GeoLive(_)
            | tl::enums::MessageMedia::Venue(_),
        ) => "location".to_owned(),
        Some(tl::enums::MessageMedia::Dice(_)) => "dice".to_owned(),
        Some(other) => {
            let info = media::describe_raw_media(other);
            file_name = info.file_name;
            todo = info.todo;
            info.kind.to_owned()
        }
    };
    Some(MessageRow {
        id: m.id,
        peer_id,
        sender_id,
        sender_name,
        date: i64::from(m.date),
        text: m.message.clone(),
        kind,
        outgoing: m.out,
        edited: m.edit_date.is_some() && !m.edit_hide,
        edit_date: m.edit_date.map(i64::from),
        image_w,
        image_h,
        file_name,
        file_size,
        playable,
        duration,
        grouped_id: m.grouped_id.map(|g| g.to_string()),
        reactions: reactions(m.reactions.as_ref()),
        reply_to_id,
        entities: m.entities.as_deref().map(entities).unwrap_or_default(),
        web,
        deleted: false,
        deleted_at: None,
        media_path: None,
        media_identity: media::stable_media_identity(m.media.as_ref()),
        ephemeral,
        stripped,
        fwd_name,
        fwd_date,
        poll,
        comments,
        replies_count,
        invert_media: m.invert_media,
        forwards: m.forwards.unwrap_or(0),
        inline_keyboard: extract_inline_keyboard(m.reply_markup.as_ref()),
        rich_content: m.rich_message.as_ref().map(crate::rich_message::decode),
        service: None,
        media_spoiler: media::media_spoiler(m.media.as_ref()),
        todo,
        export_protected: Some(m.noforwards),
        topic_id: crate::forum::message_topic_id(raw_msg),
    })
}

pub(crate) async fn cache_raw_peers(
    handles: &Handles,
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) {
    let policies: Vec<_> = chats
        .iter()
        .filter_map(raw_chat_export_protection)
        .collect();
    let _ = with_db_async(&handles.db, move |conn| {
        for (peer, protected) in policies {
            cache::set_peer_export_policy(conn, dialog_id(peer), protected)?;
        }
        Ok(())
    })
    .await;
    let mut peers: Vec<grammers_session::types::PeerInfo> =
        users.iter().cloned().map(Into::into).collect();
    peers.extend(chats.iter().cloned().map(Into::into));
    if !peers.is_empty() {
        let _ = handles.session.cache_peers(peers).await;
    }
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepliesPage {
    pub rows: Vec<MessageRow>,
    pub total: i32,
    pub next_offset_id: Option<i32>,
    pub has_more: bool,
}

fn pick_discussion_root<'a>(
    messages: &'a [tl::enums::Message],
    source_peer_id: i64,
) -> Option<(&'a tl::enums::Message, &'a tl::types::Message, i64)> {
    // #066: `GetDiscussionMessage` returns messages newest-first; pick from the END
    // (oldest/root), preferring a message living in the linked discussion chat.
    let candidate = |msg: &'a tl::enums::Message| {
        let tl::enums::Message::Message(m) = msg else {
            return None;
        };
        let dpid = raw_peer_dialog_id(&m.peer_id);
        (m.id > 0 && dpid != 0).then_some((msg, m, dpid))
    };
    messages
        .iter()
        .rev()
        .filter_map(candidate)
        .find(|(_, _, dpid)| *dpid != source_peer_id)
        .or_else(|| messages.iter().rev().find_map(candidate))
}

fn compute_replies_cursor(
    messages: &[tl::enums::Message],
    offset_id: Option<i32>,
    total: i32,
    terminal: bool,
) -> (Option<i32>, bool) {
    let next_candidate = messages
        .iter()
        .map(tl::enums::Message::id)
        .filter(|&id| id > 0 && offset_id.is_none_or(|before| id < before))
        .min();
    let has_more = !terminal && total > 0 && !messages.is_empty() && next_candidate.is_some();
    (if has_more { next_candidate } else { None }, has_more)
}

pub async fn get_discussion_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<DiscussionInfo, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::GetDiscussionMessage {
        peer: (&peer).into(),
        msg_id: message_id,
    };
    let tl::enums::messages::DiscussionMessage::Message(disc) =
        handles.client.invoke(&request).await?;
    cache_raw_peers(&handles, &disc.users, &disc.chats).await;
    let peers = peer_lookup_maps(&disc.users, &disc.chats);
    let (raw, root, discussion_peer_id) = pick_discussion_root(&disc.messages, peer_id)
        .ok_or_else(|| UiError::new("not_found", "Обсуждение не найдено"))?;
    let top_msg_id = root.id;
    let post = raw_message_row(raw, discussion_peer_id, &peers);
    Ok(DiscussionInfo {
        discussion_peer_id,
        top_msg_id,
        read_inbox_max_id: disc.read_inbox_max_id,
        unread_count: disc.unread_count,
        post,
    })
}

pub async fn get_replies(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    msg_id: i32,
    offset_id: Option<i32>,
    limit: i32,
) -> Result<RepliesPage, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let offset_id = offset_id.filter(|&id| id > 0);
    let request = tl::functions::messages::GetReplies {
        peer: (&peer).into(),
        msg_id,
        offset_id: offset_id.unwrap_or(0),
        offset_date: 0,
        add_offset: 0,
        limit: limit.clamp(1, 50),
        max_id: 0,
        min_id: 0,
        hash: 0,
    };
    let (users, chats, messages, total, terminal) = match handles.client.invoke(&request).await? {
        tl::enums::messages::Messages::Messages(m) => {
            let total = m.messages.len() as i32;
            (m.users, m.chats, m.messages, total, true)
        }
        tl::enums::messages::Messages::Slice(m) => {
            (m.users, m.chats, m.messages, m.count.max(0), false)
        }
        tl::enums::messages::Messages::ChannelMessages(m) => {
            (m.users, m.chats, m.messages, m.count.max(0), false)
        }
        tl::enums::messages::Messages::NotModified(m) => {
            return Ok(RepliesPage {
                rows: Vec::new(),
                total: m.count.max(0),
                next_offset_id: None,
                has_more: false,
            });
        }
    };
    cache_raw_peers(&handles, &users, &chats).await;
    let (next_offset_id, has_more) = compute_replies_cursor(&messages, offset_id, total, terminal);
    let peers = peer_lookup_maps(&users, &chats);
    let mut rows: Vec<MessageRow> = messages
        .iter()
        .filter_map(|msg| match msg {
            tl::enums::Message::Message(m) => {
                raw_message_row(msg, raw_peer_dialog_id(&m.peer_id), &peers)
            }
            tl::enums::Message::Service(s) => {
                raw_message_row(msg, raw_peer_dialog_id(&s.peer_id), &peers)
            }
            tl::enums::Message::Empty(_) => None,
        })
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.id));
    Ok(RepliesPage {
        rows,
        total,
        next_offset_id,
        has_more,
    })
}

/// One contact's birthday entry from `contacts.getBirthdays`.
#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BirthdayEntry {
    pub peer_id: i64,
    pub name: String,
    pub photo_id: Option<String>,
    pub day: i32,
    pub month: i32,
    pub year: Option<i32>,
}

const BIRTHDAY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(6 * 3600);
static BIRTHDAY_CACHE_EPOCH: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

type BirthdayCacheMap =
    std::collections::HashMap<String, (u64, std::time::Instant, Vec<BirthdayEntry>)>;

fn birthday_cache() -> &'static std::sync::Mutex<BirthdayCacheMap> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<BirthdayCacheMap>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn birthday_rpc_result<T>(
    result: Result<T, grammers_client::InvocationError>,
) -> Result<T, UiError> {
    result.map_err(UiError::from)
}

/// Clears any cached birthday entries for `slot` (e.g. on account logout).
pub fn clear_birthday_cache(slot: &str) {
    let mut cache = birthday_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.remove(slot);
}

/// Clears every slot's cached birthday entries (called from memory-shrink passes).
pub fn clear_all_birthday_caches() {
    BIRTHDAY_CACHE_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let mut cache = birthday_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.clear();
    cache.shrink_to_fit();
}

/// Fetches contact birthdays from Telegram's `contacts.getBirthdays` with a 6h
/// per-account in-memory TTL cache. Errors are returned so the UI can offer a
/// retry instead of treating a failed request as a valid empty list.
pub async fn upcoming_birthdays(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<Vec<BirthdayEntry>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;

    {
        let cache = birthday_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((gen_seq, fetched_at, entries)) = cache.get(&handles.slot) {
            if *gen_seq == handles.generation && fetched_at.elapsed() < BIRTHDAY_CACHE_TTL {
                return Ok(entries.clone());
            }
        }
    }

    let request = tl::functions::contacts::GetBirthdays {};
    let cache_epoch = BIRTHDAY_CACHE_EPOCH.load(std::sync::atomic::Ordering::Acquire);
    let response = birthday_rpc_result(handles.client.invoke(&request).await)?;
    let tl::enums::contacts::ContactBirthdays::Birthdays(found) = response;

    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }

    cache_raw_peers(&handles, &found.users, &[]).await;

    let mut users_by_id = std::collections::HashMap::with_capacity(found.users.len());
    for user in &found.users {
        if let tl::enums::User::User(u) = user {
            if u.deleted {
                continue;
            }
            let name = [u.first_name.as_deref(), u.last_name.as_deref()]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let photo_id = match &u.photo {
                Some(tl::enums::UserProfilePhoto::Photo(photo)) => Some(photo.photo_id.to_string()),
                _ => None,
            };
            users_by_id.insert(u.id, (name, photo_id));
        }
    }

    let mut entries = Vec::with_capacity(found.contacts.len());
    for contact in found.contacts {
        let tl::enums::ContactBirthday::Birthday(cb) = contact;
        let Some(peer) = PeerId::user(cb.contact_id) else {
            continue;
        };
        let tl::enums::Birthday::Birthday(bday) = cb.birthday;
        let (name, photo_id) = users_by_id
            .get(&cb.contact_id)
            .cloned()
            .unwrap_or_else(|| (String::new(), None));
        entries.push(BirthdayEntry {
            peer_id: dialog_id(peer),
            name,
            photo_id,
            day: bday.day,
            month: bday.month,
            year: bday.year,
        });
    }

    let slot = handles.slot.clone();
    let generation = handles.generation;
    let cached_entries = entries.clone();
    let generation_guard = tg.slot_generation_guard(&slot, generation);
    let inserted = generation_guard.run_if_current(|| {
        let mut cache = birthday_cache().lock().unwrap_or_else(|e| e.into_inner());
        if BIRTHDAY_CACHE_EPOCH.load(std::sync::atomic::Ordering::Acquire) == cache_epoch {
            cache.insert(
                slot,
                (
                    generation,
                    std::time::Instant::now(),
                    cached_entries,
                ),
            );
        }
    });
    if inserted.is_none() {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }

    Ok(entries)
}

/// Active Telegram authorization metadata for the current session.
#[derive(Debug, Clone, Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SessionDeviceInfo {
    pub device_model: String,
    pub platform: String,
    pub system_version: String,
    pub app_name: String,
    pub app_version: String,
    pub country: String,
}

/// Returns the device/app metadata for the currently active Telegram session.
pub async fn current_session_device(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<SessionDeviceInfo, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let tl::enums::account::Authorizations::Authorizations(auths) = handles
        .client
        .invoke(&tl::functions::account::GetAuthorizations {})
        .await?;
    for auth in auths.authorizations {
        let tl::enums::Authorization::Authorization(a) = auth;
        if a.current {
            return Ok(SessionDeviceInfo {
                device_model: a.device_model,
                platform: a.platform,
                system_version: a.system_version,
                app_name: a.app_name,
                app_version: a.app_version,
                country: a.country,
            });
        }
    }
    Err(UiError::new(
        "NOT_FOUND",
        "current session authorization not found",
    ))
}

/// One member row returned by the `@all` group/supergroup scanner.
#[derive(Debug, Clone, Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GroupMemberRow {
    pub id: i64,
    pub username: Option<String>,
    pub first_name: String,
    pub last_name: String,
    pub is_bot: bool,
    pub is_self: bool,
}

fn map_group_member(user: &tl::enums::User) -> Option<GroupMemberRow> {
    let tl::enums::User::User(u) = user else {
        return None;
    };
    if u.deleted {
        return None;
    }
    let username = u.username.clone().or_else(|| {
        u.usernames.as_ref().and_then(|list| {
            list.iter().find_map(|item| {
                let tl::enums::Username::Username(un) = item;
                un.active.then(|| un.username.clone())
            })
        })
    });
    Some(GroupMemberRow {
        id: u.id,
        username,
        first_name: u.first_name.clone().unwrap_or_default(),
        last_name: u.last_name.clone().unwrap_or_default(),
        is_bot: u.bot,
        is_self: u.is_self,
    })
}

/// Offset counts raw participant records, including entries with no public
/// user details. Short pages still advance when the server advertises more.
fn next_member_offset(offset: i32, page_len: usize, count: i32) -> Option<i32> {
    if page_len == 0 {
        return None;
    }
    let next = offset.checked_add(i32::try_from(page_len).ok()?)?;
    ((count > 0 && next < count) || (count <= 0 && page_len >= 200)).then_some(next)
}

/// Scans members of a basic group or supergroup/channel for `@all` mentions.
pub async fn group_members(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    limit: Option<usize>,
    verified_only: bool,
) -> Result<Vec<GroupMemberRow>, UiError> {
    let max_members = limit.unwrap_or(500).min(1000);
    if max_members == 0 {
        return Ok(Vec::new());
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer_ref = resolve_peer(&handles, peer_id).await?;

    fn merge_member_row(
        row: GroupMemberRow,
        seen: &mut std::collections::HashSet<i64>,
        placeholder_indices: &mut std::collections::HashMap<i64, usize>,
        members: &mut Vec<GroupMemberRow>,
        limit: usize,
    ) -> bool {
        if let Some(idx) = placeholder_indices.remove(&row.id) {
            members[idx] = row;
            return false;
        }
        if seen.insert(row.id) {
            members.push(row);
            return members.len() >= limit;
        }
        false
    }

    fn append_members(
        ids: impl Iterator<Item = i64>,
        users: &[tl::enums::User],
        seen: &mut std::collections::HashSet<i64>,
        members: &mut Vec<GroupMemberRow>,
        limit: usize,
    ) {
        let mut empty = std::collections::HashMap::new();
        append_members_upgrading(ids, users, seen, &mut empty, members, limit);
    }

    fn append_members_upgrading(
        ids: impl Iterator<Item = i64>,
        users: &[tl::enums::User],
        seen: &mut std::collections::HashSet<i64>,
        placeholder_indices: &mut std::collections::HashMap<i64, usize>,
        members: &mut Vec<GroupMemberRow>,
        limit: usize,
    ) {
        let mut rows: std::collections::HashMap<_, _> = users
            .iter()
            .filter_map(map_group_member)
            .map(|row| (row.id, row))
            .collect();
        for id in ids {
            if let Some(row) = rows.remove(&id) {
                if merge_member_row(row, seen, placeholder_indices, members, limit) {
                    break;
                }
            }
        }
    }

    fn channel_member_id(p: &tl::enums::ChannelParticipant) -> Option<i64> {
        use tl::enums::ChannelParticipant as P;
        match p {
            P::Participant(p) => Some(p.user_id),
            P::ParticipantSelf(p) => Some(p.user_id),
            P::Creator(p) => Some(p.user_id),
            P::Admin(p) => Some(p.user_id),
            P::Banned(p) if !p.left => match &p.peer {
                tl::enums::Peer::User(u) => Some(u.user_id),
                _ => None,
            },
            _ => None,
        }
    }

    match peer_ref.id.kind() {
        PeerKind::User => Ok(Vec::new()),
        PeerKind::Chat => {
            let request = tl::functions::messages::GetFullChat {
                chat_id: peer_ref.id.bare_id().unwrap_or_default(),
            };
            let tl::enums::messages::ChatFull::Full(full) = handles.client.invoke(&request).await?;
            let mut seen = std::collections::HashSet::with_capacity(full.users.len());
            let mut members = Vec::with_capacity(full.users.len().min(max_members));
            if let tl::enums::ChatFull::Full(chat) = &full.full_chat {
                use tl::enums::{ChatParticipant as P, ChatParticipants};
                let records: &[P] = match &chat.participants {
                    ChatParticipants::Participants(p) => &p.participants,
                    ChatParticipants::Forbidden(p) => p.self_participant.as_slice(),
                };
                let ids = records.iter().map(|p| match p {
                    P::Participant(p) => p.user_id,
                    P::Creator(p) => p.user_id,
                    P::Admin(p) => p.user_id,
                });
                append_members(ids, &full.users, &mut seen, &mut members, max_members);
            }
            Ok(members)
        }
        PeerKind::Channel => {
            let mut seen = std::collections::HashSet::new();
            let mut members = Vec::new();
            let mut offset: i32 = 0;
            let mut participants_hidden = false;

            let mut page_ids = std::collections::HashSet::new();
            let mut participant_pages = 0usize;
            while members.len() < max_members && participant_pages < 10 {
                participant_pages += 1;
                let request = tl::functions::channels::GetParticipants {
                    channel: (&peer_ref).into(),
                    filter: tl::enums::ChannelParticipantsFilter::ChannelParticipantsRecent,
                    offset,
                    limit: 200,
                    hash: 0,
                };
                let page = match handles.client.invoke(&request).await {
                    Ok(res) => res,
                    Err(err) if verified_only => return Err(err.into()),
                    Err(err) => {
                        if let grammers_client::InvocationError::Rpc(rpc) = &err {
                            if matches!(
                                rpc.name.as_str(),
                                "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" | "SLOWMODE_WAIT"
                            ) {
                                tracing::warn!("group_members stopped on flood wait: {err}");
                                return Ok(members);
                            }
                            if matches!(
                                rpc.name.as_str(),
                                "CHAT_ADMIN_REQUIRED" | "CHANNEL_PRIVATE" | "USER_NOT_PARTICIPANT"
                            ) {
                                participants_hidden = true;
                                break;
                            }
                        }
                        return Err(err.into());
                    }
                };
                let tl::enums::channels::ChannelParticipants::Participants(p) = page else {
                    break;
                };
                let page_len = p.participants.len();
                let ids: Vec<_> = p
                    .participants
                    .iter()
                    .filter_map(channel_member_id)
                    .collect();
                if page_len == 0 || (!ids.is_empty() && !page_ids.insert(ids.clone())) {
                    break;
                }
                append_members(
                    ids.into_iter(),
                    &p.users,
                    &mut seen,
                    &mut members,
                    max_members,
                );
                let Some(next) = next_member_offset(offset, page_len, p.count) else {
                    break;
                };
                if members.len() >= max_members || participant_pages == 10 {
                    break;
                }
                offset = next;
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            }

            // History can include former members and users with unknown bot status.
            // Only the participant list is suitable for outgoing mentions.
            if verified_only {
                return Ok(members);
            }
            if (participants_hidden || members.len() < 2) && members.len() < max_members {
                // 1. Admins are still exposed by Telegram even when participants are hidden.
                let admin_req = tl::functions::channels::GetParticipants {
                    channel: (&peer_ref).into(),
                    filter: tl::enums::ChannelParticipantsFilter::ChannelParticipantsAdmins,
                    offset: 0,
                    limit: 100,
                    hash: 0,
                };
                match handles.client.invoke(&admin_req).await {
                    Ok(tl::enums::channels::ChannelParticipants::Participants(admins)) => {
                        append_members(
                            admins.participants.iter().filter_map(channel_member_id),
                            &admins.users,
                            &mut seen,
                            &mut members,
                            max_members,
                        );
                    }
                    Err(grammers_client::InvocationError::Rpc(rpc))
                        if matches!(
                            rpc.name.as_str(),
                            "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" | "SLOWMODE_WAIT"
                        ) =>
                    {
                        return Ok(members);
                    }
                    _ => {}
                }

                // 2. Harvest unique authors from our SQLite message cache immediately.
                let mut placeholder_indices = std::collections::HashMap::<i64, usize>::new();
                let db = std::sync::Arc::clone(&handles.db);
                let cache_cap = max_members;
                if let Ok(cached) = crate::store::with_db_read_async(&db, move |conn| {
                    cache::load_cached_authors(conn, peer_id, cache_cap)
                })
                .await
                {
                    for (uid, sender_name) in cached {
                        if members.len() >= max_members {
                            break;
                        }
                        if uid > 0 && seen.insert(uid) {
                            let clean = sender_name.trim();
                            placeholder_indices.insert(uid, members.len());
                            members.push(GroupMemberRow {
                                id: uid,
                                username: None,
                                first_name: if clean.is_empty() {
                                    format!("User {uid}")
                                } else {
                                    clean.to_owned()
                                },
                                last_name: String::new(),
                                is_bot: false,
                                is_self: uid == handles.self_id,
                            });
                        }
                    }
                }

                // 3. Bounded fallback fetch of up to 3 history pages if cache was sparse.
                if members.len() < 50 && members.len() < max_members {
                    let mut hist_offset = 0i32;
                    for _page in 0..3 {
                        if members.len() >= max_members {
                            break;
                        }
                        let hist_req = tl::functions::messages::GetHistory {
                            peer: (&peer_ref).into(),
                            offset_id: hist_offset,
                            offset_date: 0,
                            add_offset: 0,
                            limit: 100,
                            max_id: 0,
                            min_id: 0,
                            hash: 0,
                        };
                        let Ok(res) = handles.client.invoke(&hist_req).await else {
                            break;
                        };
                        let (users, msgs) = match res {
                            tl::enums::messages::Messages::Messages(m) => (m.users, m.messages),
                            tl::enums::messages::Messages::Slice(m) => (m.users, m.messages),
                            tl::enums::messages::Messages::ChannelMessages(m) => {
                                (m.users, m.messages)
                            }
                            tl::enums::messages::Messages::NotModified(_) => break,
                        };
                        let authors = msgs.iter().filter_map(|msg| {
                            let tl::enums::Message::Message(message) = msg else {
                                return None;
                            };
                            match message.from_id.as_ref()? {
                                tl::enums::Peer::User(user) => Some(user.user_id),
                                _ => None,
                            }
                        });
                        append_members_upgrading(
                            authors,
                            &users,
                            &mut seen,
                            &mut placeholder_indices,
                            &mut members,
                            max_members,
                        );
                        let min_id = msgs
                            .iter()
                            .map(|m| match m {
                                tl::enums::Message::Message(x) => x.id,
                                tl::enums::Message::Service(x) => x.id,
                                tl::enums::Message::Empty(x) => x.id,
                            })
                            .min();
                        match min_id {
                            Some(id) if id > 1 && id != hist_offset => hist_offset = id,
                            _ => break,
                        }
                    }
                }
            }

            Ok(members)
        }
    }
}

const MAX_TEXT_PREVIEW_FILE_BYTES: u64 = 512 * 1024;
const MAX_TEXT_PREVIEW_READ_BYTES: usize = 16 * 1024;
pub(crate) const TEXT_PREVIEW_EXTS: &[&str] = &[
    "txt", "md", "markdown", "log", "json", "jsonc", "yaml", "yml", "toml", "ini", "cfg", "conf",
    "env", "csv", "tsv", "xml", "html", "htm", "css", "scss", "less", "js", "mjs", "cjs", "ts",
    "tsx", "jsx", "svelte", "vue", "py", "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs",
    "rb", "php", "sh", "bash", "ps1", "sql", "diff", "patch", "lua", "r", "swift", "dart",
];

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TextFilePreview {
    pub text: String,
    pub truncated: bool,
    pub total_bytes: u64,
    pub ext: String,
}

pub(crate) const TEXT_PREVIEW_DOTFILES: &[&str] = &[
    ".env",
    ".gitignore",
    ".gitattributes",
    ".gitmodules",
    ".editorconfig",
    ".npmrc",
    ".nvmrc",
    ".yarnrc",
    ".prettierrc",
    ".eslintrc",
    ".babelrc",
    ".dockerignore",
    ".htaccess",
    ".bashrc",
    ".zshrc",
    ".profile",
    ".vimrc",
];

fn preview_extension_allowed(file_name: &str) -> Option<String> {
    let base = file_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if base.is_empty() {
        return None;
    }
    if TEXT_PREVIEW_DOTFILES.contains(&base.as_str()) {
        return Some(base.trim_start_matches('.').to_owned());
    }
    if base.starts_with(".env.") && base.len() > 5 {
        return Some("env".to_owned());
    }
    let (stem, ext) = base.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        return None;
    }
    if TEXT_PREVIEW_EXTS.contains(&ext) {
        Some(ext.to_owned())
    } else {
        None
    }
}

fn decode_utf8_preview_bytes(
    raw: Vec<u8>,
    max_bytes: usize,
    total_bytes: u64,
    ext: &str,
) -> Result<TextFilePreview, UiError> {
    if raw.contains(&0) {
        return Err(UiError::new(
            "PREVIEW_BINARY",
            "binary file is not previewable",
        ));
    }
    let truncated = raw.len() > max_bytes || total_bytes > max_bytes as u64;
    // Validate the scalar crossing the cutoff using up to three lookahead
    // bytes. Ignore a partial next scalar that starts outside the preview.
    let mut text = match String::from_utf8(raw) {
        Ok(valid) => valid,
        Err(err) if err.utf8_error().valid_up_to() >= max_bytes => {
            let valid_len = err.utf8_error().valid_up_to();
            let mut prefix = err.into_bytes();
            prefix.truncate(valid_len);
            String::from_utf8(prefix)
                .map_err(|_| UiError::new("PREVIEW_BINARY", "file is not valid UTF-8"))?
        }
        Err(_) => return Err(UiError::new("PREVIEW_BINARY", "file is not valid UTF-8")),
    };
    let mut end = text.len().min(max_bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    Ok(TextFilePreview {
        text,
        truncated,
        total_bytes,
        ext: ext.to_owned(),
    })
}

fn preview_stem(peer: i64, id: i32, version: Option<(i64, i64)>) -> String {
    match version {
        None => format!("{peer}_{id}.preview"),
        Some((date, rev)) => format!("{peer}_{id}.preview.v{date}-{rev}"),
    }
}

/// Reads up to 16 KB of valid UTF-8 text from an allowlisted text/code attachment (<= 512 KB).
pub async fn read_text_preview(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    background: bool,
) -> Result<TextFilePreview, UiError> {
    let (slot, lease) = tg
        .begin_message_cache_access(slot, peer_id, message_id)
        .await?;
    let handles = tg.handles_for(&slot).await?;
    let allow_ttl = tg.settings.privacy_for(&handles.slot).save_ttl;
    let cached_meta = handles
        .db
        .lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT file_name, file_size, ephemeral, media_path, edited, edit_date, local_rev, deleted
                 FROM messages WHERE peer_id = ?1 AND id = ?2",
                rusqlite::params![peer_id, message_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, bool>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, bool>(4)?,
                        row.get::<_, Option<i64>>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, bool>(7)?,
                    ))
                },
            )
            .optional()
            .ok()
            .flatten()
        });

    let mut ext_hint = String::new();
    let mut cached_file_name = String::new();
    let mut cached_file: Option<PathBuf> = None;

    let mut version = None;
    if let Some((file_name, file_size, ephemeral, media_path, edited, date, rev, deleted)) =
        cached_meta
    {
        if edited {
            version = Some((date.unwrap_or_default().max(0), rev.max(0)));
        }
        if ephemeral && !allow_ttl {
            return Err(UiError::new(
                "MEDIA_EPHEMERAL",
                "self-destructing media cannot be previewed",
            ));
        }
        if file_size > 0 && (file_size as u64) > MAX_TEXT_PREVIEW_FILE_BYTES {
            return Err(UiError::new(
                "PREVIEW_TOO_LARGE",
                "file exceeds 512 KB preview limit",
            ));
        }
        if !file_name.is_empty() {
            cached_file_name = file_name.clone();
            ext_hint = preview_extension_allowed(&file_name).ok_or_else(|| {
                UiError::new("PREVIEW_UNSUPPORTED", "unsupported preview extension")
            })?;
        }
        if let Some(p) = media_path.filter(|_| deleted || version.is_none()) {
            let pb = PathBuf::from(p);
            if safe_preview_cache_path(&tg.cache_dir_for(&handles.slot), &pb).is_some() {
                cached_file = Some(pb);
            }
        }
    }

    let cache_dir = tg.cache_dir_for(&handles.slot);
    let stem = preview_stem(peer_id, message_id, version);
    if cached_file.is_none() {
        if !ext_hint.is_empty() {
            let preview_path = cache_dir.join("files").join(format!("{stem}.{ext_hint}"));
            if safe_preview_cache_path(&cache_dir, &preview_path).is_some() {
                cached_file = Some(preview_path);
            } else if version.is_none() {
                let normal_path = cache_dir
                    .join("files")
                    .join(format!("{peer_id}_{message_id}.{ext_hint}"));
                if safe_preview_cache_path(&cache_dir, &normal_path).is_some() {
                    cached_file = Some(normal_path);
                }
            }
        }
        if cached_file.is_none() && version.is_none() {
            if let Some((path, ephemeral)) =
                local_attachment(&handles.db, &cache_dir, peer_id, message_id).await
            {
                if ephemeral && !allow_ttl {
                    return Err(UiError::new(
                        "MEDIA_EPHEMERAL",
                        "self-destructing media cannot be previewed",
                    ));
                }
                if safe_preview_cache_path(&cache_dir, &path).is_some() {
                    cached_file = Some(path);
                }
            }
        }
    }

    let (target_path, resolved_ext) = if let Some(path) = cached_file {
        let ext = if ext_hint.is_empty() {
            path.extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
                .filter(|s| TEXT_PREVIEW_EXTS.contains(&s.as_str()))
                .ok_or_else(|| {
                    UiError::new("PREVIEW_UNSUPPORTED", "unsupported preview extension")
                })?
        } else {
            ext_hint
        };
        (path, ext)
    } else {
        let settings_snap = tg.settings.snapshot();
        if background
            && !cached_file_name.is_empty()
            && crate::download::is_auto_download_blocked(
                &cached_file_name,
                settings_snap.block_dangerous_auto_download,
                settings_snap.block_archive_auto_download,
            )
        {
            return Err(UiError::new(
                "AUTO_DOWNLOAD_BLOCKED",
                "automatic download blocked for potentially dangerous file type",
            ));
        }
        let peer = resolve_peer(&handles, peer_id).await?;
        let message = tg
            .fetch_message_coalesced(&handles, peer_id, message_id)
            .await?
            .ok_or_else(no_file)?;
        let media = message.media().ok_or_else(no_file)?;
        if media::is_ephemeral(&media) && !allow_ttl {
            return Err(UiError::new(
                "MEDIA_EPHEMERAL",
                "self-destructing media cannot be previewed",
            ));
        }
        let info = media::describe_media(&message, Some(&media), allow_ttl);
        if background
            && crate::download::is_auto_download_blocked_with_mime(
                &info.file_name,
                media::document_mime(&media),
                settings_snap.block_dangerous_auto_download,
                settings_snap.block_archive_auto_download,
            )
        {
            return Err(UiError::new(
                "AUTO_DOWNLOAD_BLOCKED",
                "automatic download blocked for potentially dangerous file type",
            ));
        }
        if info.file_size <= 0 || (info.file_size as u64) > MAX_TEXT_PREVIEW_FILE_BYTES {
            return Err(UiError::new(
                "PREVIEW_TOO_LARGE",
                "file exceeds 512 KB preview limit",
            ));
        }
        let ext = preview_extension_allowed(&info.file_name)
            .or_else(|| {
                info.file_ext
                    .map(|e| e.to_ascii_lowercase())
                    .filter(|e| TEXT_PREVIEW_EXTS.contains(&e.as_str()))
            })
            .ok_or_else(|| UiError::new("PREVIEW_UNSUPPORTED", "unsupported preview extension"))?;

        let _permit = tg
            .file_downloads
            .acquire()
            .await
            .map_err(UiError::internal)?;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let files_dir = cache_dir.join("files");
        let target = files_dir.join(format!("{stem}.{ext}"));
        let expected_size = info.file_size as u64;
        let dir_for_mkdir = files_dir.clone();
        let mkdir_lease = lease.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<(), UiError> {
            let _lease = mkdir_lease;
            std::fs::create_dir_all(&dir_for_mkdir)?;
            Ok(())
        })
        .await
        .map_err(UiError::internal)??;

        let dl_client = handles.media_client().clone();
        let rf_client = handles.client.clone();
        let boost = tg.settings.snapshot().download_boost;
        let expected_ext = info.file_ext;
        let download_lease = lease.clone();
        let partial = download_with_recovery(
            media,
            &target,
            move |m, p| {
                let c = dl_client.clone();
                let lease = download_lease.clone();
                async move {
                    download_to_boosted_guarded(&c, &m, &p, |_| {}, None, boost, Some(lease)).await
                }
            },
            move |_| {
                let c = rf_client.clone();
                async move {
                    let Some(fresh) = refetched_media(&c, peer, message_id, false).await? else {
                        return Ok(None);
                    };
                    let (m, fresh_ext, ephemeral) = (fresh.media, fresh.file_ext, fresh.ephemeral);
                    if (ephemeral && !allow_ttl) || fresh_ext != expected_ext {
                        return Ok(None);
                    }
                    let grammers_client::media::Media::Document(doc) = &m else {
                        return Ok(None);
                    };
                    let Some(size) = doc.size() else {
                        return Ok(None);
                    };
                    if size == 0 || size as u64 > MAX_TEXT_PREVIEW_FILE_BYTES {
                        return Ok(None);
                    }
                    Ok(Some(m))
                }
            },
        )
        .await?;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            let _ = std::fs::remove_file(&partial);
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let partial_for_rename = partial.clone();
        let target_for_rename = target.clone();
        let files_dir_for_trim = files_dir.clone();
        let publish_lease = lease.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<(), UiError> {
            let _lease = publish_lease;
            let meta_len = std::fs::metadata(&partial_for_rename)
                .inspect_err(|_| {
                    let _ = std::fs::remove_file(&partial_for_rename);
                })?
                .len();
            if meta_len > MAX_TEXT_PREVIEW_FILE_BYTES {
                let _ = std::fs::remove_file(&partial_for_rename);
                return Err(UiError::new(
                    "PREVIEW_TOO_LARGE",
                    "file exceeds 512 KB preview limit",
                ));
            }
            if meta_len != expected_size {
                let _ = std::fs::remove_file(&partial_for_rename);
                return Err(UiError::new(
                    "PREVIEW_SIZE_MISMATCH",
                    "attachment size changed",
                ));
            }
            if let Err(err) = std::fs::rename(&partial_for_rename, &target_for_rename) {
                let _ = std::fs::remove_file(&partial_for_rename);
                return Err(err.into());
            }
            if let Ok(_guard) = TRIM_RUNNING.try_lock() {
                trim_cache(&files_dir_for_trim, FILE_CACHE_LIMIT, &target_for_rename);
            }
            Ok(())
        })
        .await
        .map_err(UiError::internal)??;
        (target, ext)
    };

    let preview_cache_root = tg.cache_dir_for(&handles.slot);
    tauri::async_runtime::spawn_blocking(move || -> Result<TextFilePreview, UiError> {
        let _lease = lease;
        use std::io::Read;
        let verified =
            safe_preview_cache_path(&preview_cache_root, &target_path).ok_or_else(|| {
                UiError::new(
                    "MEDIA_PATH_INVALID",
                    "preview path is outside account cache or symlinked",
                )
            })?;
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::custom_flags(&mut opts, 0x0020_0000);
        let mut file = opts.open(&verified)?;
        let file_meta = file.metadata()?;
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&file_meta) & 0x400 != 0 {
            return Err(UiError::new(
                "MEDIA_PATH_INVALID",
                "preview file is a reparse point",
            ));
        }
        let total_bytes = file_meta.len();
        if total_bytes > MAX_TEXT_PREVIEW_FILE_BYTES {
            return Err(UiError::new(
                "PREVIEW_TOO_LARGE",
                "file exceeds 512 KB preview limit",
            ));
        }
        let mut buf = vec![0; (MAX_TEXT_PREVIEW_READ_BYTES + 3).min(total_bytes as usize)];
        file.read_exact(&mut buf)?;
        decode_utf8_preview_bytes(buf, MAX_TEXT_PREVIEW_READ_BYTES, total_bytes, &resolved_ext)
    })
    .await
    .map_err(UiError::internal)?
}

/// Ensures a text-preview candidate is a regular non-symlink file inside `cache_dir`.
fn safe_preview_cache_path(cache_dir: &Path, candidate: &Path) -> Option<PathBuf> {
    let meta = std::fs::symlink_metadata(candidate).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    if let Some(parent) = candidate.parent() {
        if std::fs::symlink_metadata(parent)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return None;
        }
    }
    let canon_root = std::fs::canonicalize(cache_dir).ok()?;
    let canon_file = std::fs::canonicalize(candidate).ok()?;
    if !canon_file.starts_with(&canon_root) {
        return None;
    }
    Some(canon_file)
}

/// Whether a read receipt may be sent for `peer_id`: ghost mode keeps the
/// chat marked read locally while the server never learns about it. The
/// exception is the per-chat override the user set in the chat's menu.
pub fn send_read_profile(
    profile: &crate::settings::AccountPrivacyProfile,
    peer_id: i64,
    exception: bool,
) -> bool {
    let _ = peer_id;
    !profile.ghost_read || exception
}

fn should_clear_dialog_unread_after_send(topic_id: Option<i32>) -> bool {
    topic_id.is_none()
}

fn should_mark_read_after_send(
    ghost_read: bool,
    mark_read_after_send: bool,
    ghost_read_on_reply: bool,
    is_reply: bool,
) -> bool {
    ghost_read && (mark_read_after_send || (is_reply && ghost_read_on_reply))
}

#[derive(Copy, Clone)]
enum ReadInteractTrigger {
    Send { is_reply: bool },
    React,
}

impl ReadInteractTrigger {
    fn allowed(self, tg: &Telegram, slot: &str) -> bool {
        let profile = tg.settings.privacy_for(slot);
        let app_cfg = tg.settings.snapshot();
        match self {
            Self::Send { is_reply } => should_mark_read_after_send(
                profile.ghost_read,
                profile.mark_read_after_send,
                app_cfg.ghost_read_on_reply,
                is_reply,
            ),
            Self::React => profile.ghost_read && app_cfg.ghost_read_on_react,
        }
    }
}

fn voice_read_uses_channel_rpc(kind: grammers_session::types::PeerKind) -> bool {
    kind == grammers_session::types::PeerKind::Channel
}

async fn should_send_voice_read(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
) -> Result<bool, UiError> {
    let profile = tg.settings.privacy_for(&handles.slot);
    if profile.ghost_read && !tg.settings.snapshot().ghost_read_on_voice {
        return crate::store::with_db_read_async(&handles.db, move |conn| {
            cache::ghost_exception(conn, peer_id)
        })
        .await;
    }
    Ok(true)
}

pub(crate) async fn maybe_mark_read_after_send(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    topic_id: Option<i32>,
    sent_id: Option<i32>,
    is_reply: bool,
) {
    let trigger = ReadInteractTrigger::Send { is_reply };
    if !trigger.allowed(tg, &handles.slot) {
        return;
    }
    mark_read_on_interact_inner(tg, handles, peer_id, topic_id, sent_id, trigger).await;
}

/// Ghost Read-on-Interact for reactions: dispatches read receipt only when both
/// `ghost_read` and opt-in `ghost_read_on_react` are enabled.
pub(crate) async fn maybe_mark_read_after_react(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    topic_id: Option<i32>,
) {
    let trigger = ReadInteractTrigger::React;
    if !trigger.allowed(tg, &handles.slot) {
        return;
    }
    mark_read_on_interact_inner(tg, handles, peer_id, topic_id, None, trigger).await;
}

/// Marks a voice/round message as consumed (`channels.readMessageContents` for
/// channels/supergroups, `messages.readMessageContents` for DMs/basic groups)
/// only when allowed by Ghost Mode, re-checking policy after async peer resolution.
pub async fn mark_voice_read(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<(), UiError> {
    if message_id <= 0 {
        return Ok(());
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    if !should_send_voice_read(tg, &handles, peer_id).await? {
        return Ok(());
    }
    let peer = resolve_peer(&handles, peer_id).await?;
    // Re-check privacy after async `resolve_peer` to close TOCTOU window.
    if !should_send_voice_read(tg, &handles, peer_id).await? {
        return Ok(());
    }
    let rpc_res: Result<(), UiError> = if voice_read_uses_channel_rpc(peer.id.kind()) {
        let channel = match grammers_client::tl::enums::InputPeer::from(&peer) {
            grammers_client::tl::enums::InputPeer::Channel(ch) => {
                grammers_client::tl::enums::InputChannel::Channel(
                    grammers_client::tl::types::InputChannel {
                        channel_id: ch.channel_id,
                        access_hash: ch.access_hash,
                    },
                )
            }
            grammers_client::tl::enums::InputPeer::ChannelFromMessage(ch) => {
                grammers_client::tl::enums::InputChannel::FromMessage(
                    grammers_client::tl::types::InputChannelFromMessage {
                        peer: ch.peer,
                        msg_id: ch.msg_id,
                        channel_id: ch.channel_id,
                    },
                )
            }
            _ => return Ok(()),
        };
        crate::download::timed(
            "mark channel voice read",
            crate::download::METADATA_TIMEOUT,
            async {
                handles
                    .client
                    .invoke(
                        &grammers_client::tl::functions::channels::ReadMessageContents {
                            channel,
                            id: vec![message_id],
                        },
                    )
                    .await
                    .map(|_| ())
                    .map_err(UiError::from)
            },
        )
        .await
    } else {
        crate::download::timed(
            "mark voice read",
            crate::download::METADATA_TIMEOUT,
            async {
                handles
                    .client
                    .invoke(
                        &grammers_client::tl::functions::messages::ReadMessageContents {
                            id: vec![message_id],
                        },
                    )
                    .await
                    .map(|_| ())
                    .map_err(UiError::from)
            },
        )
        .await
    };
    if let Err(err) = rpc_res {
        tracing::debug!(
            slot = %handles.slot,
            peer_id,
            message_id,
            "mark_voice_read RPC failed: {}",
            err.message
        );
    }
    crate::actions::schedule_send_offline(tg, &handles);
    Ok(())
}

async fn mark_read_on_interact_inner(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    topic_id: Option<i32>,
    sent_id: Option<i32>,
    trigger: ReadInteractTrigger,
) {
    if let Ok(peer) = resolve_peer(handles, peer_id).await {
        if !trigger.allowed(tg, &handles.slot) {
            return;
        }
        if let Some(tid) = topic_id {
            let max_id = sent_id.filter(|&id| id > tid).unwrap_or(i32::MAX);
            if let Err(err) = handles
                .client
                .invoke(&grammers_client::tl::functions::messages::ReadDiscussion {
                    peer: (&peer).into(),
                    msg_id: tid,
                    read_max_id: max_id,
                })
                .await
            {
                tracing::debug!(
                    slot = %handles.slot,
                    peer_id,
                    topic_id = tid,
                    "mark_read_after_send (topic) failed: {err}"
                );
                return;
            }
        } else if let Err(err) = handles.client.mark_as_read(peer).await {
            tracing::debug!(slot = %handles.slot, peer_id, "mark_read_after_send failed: {err}");
            return;
        }
        if should_clear_dialog_unread_after_send(topic_id) {
            let _ = with_db_async(&handles.db, move |conn| {
                cache::clear_unread(conn, peer_id)?;
                cache::set_ghost_read(conn, peer_id, false)
            })
            .await;
            handles.ui.send(vec![crate::updates::UiEvent::ReadInbox {
                peer_id,
                still_unread: 0,
            }]);
            tg.recompute_unread();
        }
    }
}

#[cfg(test)]
mod mark_read_topic_tests {
    #[test]
    fn forum_topic_send_keeps_whole_forum_unread_count() {
        assert!(super::should_clear_dialog_unread_after_send(None));
        assert!(!super::should_clear_dialog_unread_after_send(Some(42)));
    }

    #[test]
    fn ghost_read_on_reply_only_fires_for_actual_replies() {
        assert!(!super::should_mark_read_after_send(false, true, true, true));
        assert!(!super::should_mark_read_after_send(
            true, false, false, true
        ));
        assert!(!super::should_mark_read_after_send(
            true, false, true, false
        ));
        assert!(super::should_mark_read_after_send(true, false, true, true));
        assert!(super::should_mark_read_after_send(true, true, false, false));
    }

    #[test]
    fn voice_read_dispatches_channel_rpc_only_for_channels() {
        use grammers_session::types::PeerKind;
        assert!(super::voice_read_uses_channel_rpc(PeerKind::Channel));
        assert!(!super::voice_read_uses_channel_rpc(PeerKind::User));
        assert!(!super::voice_read_uses_channel_rpc(PeerKind::Chat));
    }
}

#[cfg(test)]
mod birthday_rpc_tests {
    use super::birthday_rpc_result;

    #[test]
    fn birthday_rpc_errors_remain_errors_for_frontend_retry() {
        let error = grammers_client::InvocationError::Io(std::io::Error::other("connection lost"));
        let result = birthday_rpc_result::<()>(Err(error));

        assert_eq!(result.unwrap_err().code, "NETWORK");
    }
}

#[cfg(test)]
mod save_tests {
    use super::{file_name, reserve_path, unique_path};

    #[test]
    fn names_are_cleaned_or_made_up() {
        assert_eq!(file_name("a/b:c?.zip", "document", None, 7), "a_b_c_.zip");
        assert_eq!(file_name("  ", "photo", Some("jpg"), 7), "photo_7.jpg");
        assert_eq!(file_name("", "document", None, 9), "file_9.bin");
    }

    #[test]
    fn dangerous_extensions_on_non_document_media_are_defused() {
        for (input, kind, ext, expected) in [
            ("note.mp3.exe", "audio", Some("mp3"), "note.mp3.exe.mp3"),
            ("clip.mp4.LNK", "video", Some("mp4"), "clip.mp4.LNK.mp4"),
            ("voice.ogg.scr", "voice", None, "voice.ogg.scr.bin"),
            ("anim.gif.bat", "gif", Some("gif"), "anim.gif.bat.gif"),
            ("pic.jpg.ps1", "photo", Some("jpg"), "pic.jpg.ps1.jpg"),
            ("st.webp.cmd", "sticker", Some("webp"), "st.webp.cmd.webp"),
            ("round.mp4.js", "round", Some("mp4"), "round.mp4.js.mp4"),
            ("x.hta", "photo", Some("exe"), "x.hta.bin"),
            ("song.mp3", "audio", Some("mp3"), "song.mp3"),
            ("clip.mp4", "video", Some("mp4"), "clip.mp4"),
            ("installer.exe", "document", Some("exe"), "installer.exe"),
            ("script.ps1", "file", None, "script.ps1"),
        ] {
            assert_eq!(
                file_name(input, kind, ext, 7),
                expected,
                "case ({input}, {kind}, {ext:?})"
            );
        }
    }

    #[test]
    fn windows_reserved_and_overlong_names_are_defused() {
        for bad in [
            "NUL.txt", "CON", "aux.mp4", "COM1", "LPT9.log", "CONIN$", "nul .txt",
        ] {
            let name = file_name(bad, "document", None, 7);
            assert_ne!(
                name.to_ascii_lowercase(),
                bad.to_ascii_lowercase(),
                "{bad} must not stay a device name"
            );
            assert!(
                name.starts_with('_'),
                "{bad} should be prefixed, got {name}"
            );
        }
        // Windows reserves the part before the FIRST dot, not the last one.
        for bad in ["NUL.tar.gz", "CON.foo.bar", "COM1.x.y", "LPT9.a.b"] {
            let name = file_name(bad, "document", None, 7);
            assert!(
                name.starts_with('_'),
                "{bad} should be defused too, got {name}"
            );
        }
        let long = file_name(
            &format!("{}.txt", "a".repeat(300)),
            "document",
            Some("txt"),
            7,
        );
        assert!(long.chars().count() <= 255, "component must be capped");
        assert!(long.ends_with(".txt"), "extension survives the cap");
    }

    #[test]
    fn existing_files_are_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("project_alpha-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("x.txt"), b"1").unwrap();
        std::fs::write(dir.join("x (1).txt"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "x.txt"), dir.join("x (2).txt"));
        assert_eq!(unique_path(&dir, "y"), dir.join("y"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reserve_path_atomically_picks_free_names() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-reserve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (first, first_partial) = reserve_path(&dir, "x.txt").unwrap();
        let (second, second_partial) = reserve_path(&dir, "x.txt").unwrap();
        assert_eq!(first, dir.join("x.txt"));
        assert_eq!(second, dir.join("x (1).txt"));
        assert_eq!(first_partial, dir.join("x.txt.oxipart"));
        assert!(
            first_partial.is_file() && second_partial.is_file(),
            "the sidecars are reserved on disk"
        );
        assert!(
            !first.exists() && !second.exists(),
            "the final name appears only on a successful rename (R5)"
        );
        // A directory at the next candidate is a collision, not a failure.
        std::fs::create_dir_all(dir.join("x (2).txt")).unwrap();
        let (third, third_partial) = reserve_path(&dir, "x.txt").unwrap();
        assert_eq!(third, dir.join("x (3).txt"));
        assert!(third_partial.is_file());
        // A name without an extension still gets an .oxipart sidecar.
        let (plain, plain_partial) = reserve_path(&dir, "README").unwrap();
        assert_eq!(plain, dir.join("README"));
        assert_eq!(plain_partial, dir.join("README.oxipart"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod download_tests {
    use super::{expected_chunk_len, write_all_at, write_chunk};
    use crate::download::CancelToken;
    use std::sync::Arc;

    const CHUNK: u64 = 512 * 1024;

    #[test]
    fn parallel_chunks_require_exact_lengths() {
        // 1.5 chunks: the final part is a half-chunk remainder.
        let size = CHUNK + CHUNK / 2;
        let parts = size.div_ceil(CHUNK) as i32;
        assert_eq!(expected_chunk_len(size, 0, parts, CHUNK), CHUNK);
        assert_eq!(expected_chunk_len(size, 1, parts, CHUNK), CHUNK / 2);
        // An exact multiple still ends on a full chunk.
        let size = 2 * CHUNK;
        let parts = size.div_ceil(CHUNK) as i32;
        assert_eq!(expected_chunk_len(size, 1, parts, CHUNK), CHUNK);
    }

    /// The blocking-write closures share the token across threads.
    #[test]
    fn cancel_token_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<CancelToken>();
    }

    /// A fresh directory per test, uniquely named: a panicked earlier run
    /// cannot leave files (or a colliding name) for this one, and parallel
    /// tests in the same process never share a path.
    fn temp_download_dir(name: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.subsec_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-download-{name}-{}-{nanos}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn export_policy_only_allows_previously_verified_unprotected_content_offline() {
        assert!(super::check_export_policy(Some(false), Some(false)).is_ok());
        for (peer, message) in [
            (Some(true), None),
            (Some(false), Some(true)),
            (None, Some(true)),
        ] {
            assert_eq!(
                super::check_export_policy(peer, message).unwrap_err().code,
                "MEDIA_PROTECTED"
            );
        }
        assert_eq!(
            super::check_export_policy(None, Some(false))
                .unwrap_err()
                .code,
            "MEDIA_PROTECTION_UNKNOWN"
        );
    }

    #[test]
    fn export_falls_back_before_transfer_and_returns_the_real_destination() {
        let root = temp_download_dir("save-fallback");
        let downloads = root.join("Downloads");
        std::fs::write(&downloads, b"this path is a file").unwrap();
        let documents = root.join("Documents").join(env!("CARGO_PKG_NAME"));
        let folders = super::ExportFolders {
            downloads: Some(downloads.clone()),
            documents: Some(root.join("Documents")),
            view_once: false,
        };
        let (path, reservation) = super::reserve_export_path(&folders, "photo.jpg").unwrap();
        assert_eq!(path, documents.join("photo.jpg"));
        assert!(reservation.is_file());
        assert!(!path.exists());
        assert_eq!(std::fs::read(&downloads).unwrap(), b"this path is a file");
        let file_path = root.join("Documents").join("closed");
        std::fs::write(&file_path, b"closed too").unwrap();
        let folders = super::ExportFolders {
            downloads: Some(downloads),
            documents: Some(file_path),
            view_once: false,
        };
        assert_eq!(
            super::reserve_export_path(&folders, "photo.jpg")
                .unwrap_err()
                .code,
            "MEDIA_EXPORT_DIRECTORY"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Workers write through one Arc<File> with positional writes: the
    /// preallocated file must end up byte-exact, remainder included, even
    /// when the chunks land out of order.
    #[tokio::test]
    async fn positional_writes_fill_the_preallocated_file() {
        let dir = temp_download_dir("positional");
        let path = dir.join("big.part");
        let size = 2 * CHUNK + CHUNK / 2;
        let parts = size.div_ceil(CHUNK) as i32;
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(size).unwrap();
        let file = Arc::new(file);

        let write = |index: i32| {
            let file = Arc::clone(&file);
            let len = expected_chunk_len(size, index, parts, CHUNK) as usize;
            let byte = 0xA0u8 + index as u8;
            async move {
                write_chunk(
                    file,
                    None,
                    vec![byte; len],
                    u64::from(index as u32) * CHUNK,
                    None,
                )
                .await
            }
        };
        // The final remainder goes first: write order must not matter.
        tokio::try_join!(write(2), write(0), write(1)).unwrap();

        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len() as u64, size);
        assert!(
            bytes[..CHUNK as usize].iter().all(|&b| b == 0xA0),
            "chunk 0"
        );
        assert!(
            bytes[CHUNK as usize..2 * CHUNK as usize]
                .iter()
                .all(|&b| b == 0xA1),
            "chunk 1"
        );
        assert!(
            bytes[2 * CHUNK as usize..].iter().all(|&b| b == 0xA2),
            "the remainder"
        );
        drop(file);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A short positional write is completed, not treated as success: every
    /// accepted prefix advances the offset until the whole chunk is on disk;
    /// a zero-byte acceptance is a WriteZero error (never a silent hole).
    #[test]
    fn short_writes_are_retried_until_the_chunk_is_complete() {
        let chunk: Vec<u8> = (0..10).map(|i| i as u8).collect();
        let offset = 2u64;
        let mut disk = vec![0u8; offset as usize + chunk.len()];
        let mut calls = 0;
        write_all_at(
            |buf: &[u8], at: u64| {
                calls += 1;
                // The mock device accepts at most three bytes per call.
                let n = buf.len().min(3);
                let at = at as usize;
                disk[at..at + n].copy_from_slice(&buf[..n]);
                Ok(n)
            },
            &chunk,
            offset,
        )
        .unwrap();
        assert!(calls > 1, "a short write must be resumed, not dropped");
        assert_eq!(
            &disk[..offset as usize],
            &[0, 0],
            "bytes before the offset stay untouched"
        );
        assert_eq!(
            &disk[offset as usize..],
            chunk.as_slice(),
            "the chunk is complete"
        );

        let err = write_all_at(|_: &[u8], _: u64| Ok(0usize), &chunk, 0)
            .expect_err("no progress can never complete the chunk");
        assert_eq!(err.kind(), std::io::ErrorKind::WriteZero);
    }

    /// A token flipped before the blocking write runs must abort it: the
    /// preallocated bytes stay untouched (the caller removes the partial).
    #[tokio::test]
    async fn cancelled_write_touches_no_bytes() {
        let dir = temp_download_dir("cancel-write");
        let path = dir.join("big.part");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(CHUNK).unwrap();
        let file = Arc::new(file);
        let token = Arc::new(CancelToken::new());
        token.cancel();
        let err = write_chunk(
            Arc::clone(&file),
            Some(token),
            vec![0xFF; CHUNK as usize],
            0,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "CANCELLED");
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            bytes.iter().all(|&b| b == 0),
            "a cancelled write must not reach the disk"
        );
        drop(file);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod cache_tests {
    use super::trim_cache;

    #[test]
    fn trim_keeps_only_the_exact_path_and_excludes_partial_bytes() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-names-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let keep = dir.join("кадр 🖼.jpg");
        let fresh = dir.join("видео.oxipart");
        std::fs::write(&keep, [0; 17]).unwrap();
        std::fs::write(&fresh, [0; 100]).unwrap();
        std::fs::write(dir.join("other"), [0; 3]).unwrap();
        trim_cache(&dir, 20, &keep);
        assert!(
            dir.join("other").exists(),
            "active partials do not consume the budget"
        );
        trim_cache(&dir, 19, &keep);
        assert!(!dir.join("other").exists());
        assert!(keep.exists());
        trim_cache(
            &dir,
            0,
            &dir.join("another").join(keep.file_name().unwrap()),
        );
        assert!(
            !keep.exists(),
            "the same name in a different directory is not protected"
        );
        assert!(fresh.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn trim_counts_bytes_only_after_a_successful_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-locked-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let oldest = dir.join("oldest");
        let keep = dir.join("keep");
        std::fs::write(&oldest, [0; 10]).unwrap();
        let locked = std::fs::File::options()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&oldest)
            .unwrap();
        locked
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000))
            .unwrap();
        std::fs::write(&keep, [0; 10]).unwrap();
        std::fs::write(dir.join("next"), [0; 10]).unwrap();
        trim_cache(&dir, 20, &keep);
        drop(locked);
        assert!(oldest.exists() && keep.exists());
        assert!(
            !dir.join("next").exists(),
            "a failed delete must leave the cache over budget"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn oldest_files_go_first_and_the_new_one_stays() {
        let dir = std::env::temp_dir().join(format!("project_alpha-trim-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(dir.join(name), [0u8; 10]).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        trim_cache(&dir, 15, &dir.join("c"));
        assert!(!dir.join("a").exists());
        assert!(!dir.join("b").exists());
        assert!(dir.join("c").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn touch_refreshes_mtime_so_hits_stay_in_the_lru() {
        let dir = std::env::temp_dir().join(format!("project_alpha-touch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("hit");
        std::fs::write(&path, [0u8; 10]).unwrap();
        // Age the file far into the past: by mtime the LRU would evict it
        // first, so a hit must visibly bump the timestamp.
        let ancient =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(ancient)
            .unwrap();
        assert!(
            path.metadata().unwrap().modified().unwrap()
                < ancient + std::time::Duration::from_secs(2),
            "setup: the mtime must sit in the past"
        );
        let before_touch = std::time::SystemTime::now();
        super::touch(&path);
        let refreshed = path.metadata().unwrap().modified().unwrap();
        assert!(refreshed > ancient, "the hit must refresh the mtime");
        assert!(refreshed >= before_touch, "the refreshed mtime is fresh");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn touch_skips_a_hit_younger_than_a_day() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-touch-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fresh");
        std::fs::write(&path, [0u8; 10]).unwrap();
        let before = path.metadata().unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        super::touch(&path);
        let after = path.metadata().unwrap().modified().unwrap();
        assert_eq!(
            before, after,
            "a young hit must not pay an fs write to bump its mtime"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn thumbnail_maintenance_counts_each_account_and_resets_on_logout() {
        let root =
            std::env::temp_dir().join(format!("project_alpha-trim-counter-{}", std::process::id()));
        let tg = super::Telegram::new(root.join("config"), root.join("data"), root.join("media"));
        let mut due = Vec::new();
        let mut tickets = Vec::new();
        assert!(tg.record_thumbnail_write("../bad", 0).is_none());
        for write in 1..=64 {
            for slot in ["111", "222"] {
                if let Some(ticket) = tg.record_thumbnail_write(slot, 0) {
                    tickets.push(ticket);
                    due.push((slot, write));
                }
            }
        }
        assert_eq!(due, [("111", 64), ("222", 64)]);
        for _ in 1..64 {
            assert!(tg.record_thumbnail_write("111", 0).is_none());
            assert!(tg.record_thumbnail_write("222", 0).is_none());
        }
        tg.bump_lifecycle("111");
        assert!(tickets[0].upgrade().is_none());
        assert!(tickets[1].upgrade().is_some());
        assert!(tg.record_thumbnail_write("111", 0).is_none());
        assert!(tg.record_thumbnail_write("222", 0).is_some());
        for count in 1..=64 {
            assert_eq!(tg.record_thumbnail_write("111", 1).is_some(), count == 64);
        }
        drop(tg);
        if root.exists() {
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[test]
    fn thumbnail_trim_bounds_profile_and_picker_in_the_selected_slot() {
        let root =
            std::env::temp_dir().join(format!("project_alpha-trim-art-{}", std::process::id()));
        let slot = root.join("111");
        let profile = slot.join("profile");
        let picker = slot.join("picker");
        let deleted = slot.join("deleted_media").join("7");
        let other = root.join("222").join("profile");
        for dir in [&profile, &picker, &deleted, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let keep = profile.join("99_80x80.webp");
        let fresh = profile.join("99_80x80.4242.9.webp.part");
        std::fs::write(&keep, b"cover").unwrap();
        std::fs::write(&fresh, b"pending").unwrap();
        for dir in [&profile, &picker, &deleted, &other] {
            std::fs::File::create(dir.join("old.webp"))
                .unwrap()
                .set_len(50 * 1024 * 1024 + 1)
                .unwrap();
        }
        super::trim_thumbnail_dirs(&slot, &keep);
        assert!(
            !profile.join("old.webp").exists(),
            "profile thumbnails must be bounded"
        );
        assert!(
            !picker.join("old.webp").exists(),
            "picker thumbnails must be bounded"
        );
        assert!(deleted.join("old.webp").is_file() && other.join("old.webp").is_file());
        assert_eq!(std::fs::read(&keep).unwrap(), b"cover");
        assert_eq!(std::fs::read(&fresh).unwrap(), b"pending");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn thumbnail_trim_never_reaches_deleted_media() {
        // The 4.2 limits are applied to the thumbnail dirs only; `deleted_media/`
        // is a sibling that is never enumerated, so anti-delete copies survive.
        let root =
            std::env::temp_dir().join(format!("project_alpha-trim-thumbs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let messages = root.join("messages");
        let deleted = root.join("deleted_media").join("7");
        std::fs::create_dir_all(&messages).unwrap();
        std::fs::create_dir_all(&deleted).unwrap();
        std::fs::write(messages.join("1_2.jpg"), [0u8; 10]).unwrap();
        std::fs::write(deleted.join("5.mp4"), b"preserved").unwrap();
        // A 1-byte limit evicts every non-kept thumbnail in messages/.
        trim_cache(&messages, 1, &root.join("keep"));
        assert!(
            !messages.join("1_2.jpg").exists(),
            "the thumbnail over the limit is evicted"
        );
        assert!(
            deleted.join("5.mp4").exists(),
            "deleted_media is never trimmed"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn trim_spares_an_active_partial_download() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a"), [0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join("b"), [0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        // A fresh .part is an in-flight download: eviction must never touch it.
        std::fs::write(dir.join("active.part"), [0u8; 10]).unwrap();
        trim_cache(&dir, 5, &dir.join("b"));
        assert!(!dir.join("a").exists(), "the oldest final file is evicted");
        assert!(dir.join("b").exists(), "the kept file stays");
        assert!(
            dir.join("active.part").exists(),
            "an active download must survive eviction"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_reclaims_a_stale_partial_download() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let abandoned = dir.join("abandoned.part");
        std::fs::write(&abandoned, [0u8; 10]).unwrap();
        let ancient =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options()
            .write(true)
            .open(&abandoned)
            .unwrap()
            .set_modified(ancient)
            .unwrap();
        // A high limit means no LRU eviction; the stale .part is reclaimed by age.
        trim_cache(&dir, 1000, &dir.join("none"));
        assert!(
            !abandoned.exists(),
            "an abandoned .part is reclaimed by age"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_cache_skips_deletion_when_within_or_at_limit() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-under-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a"), [0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join("b"), [0u8; 15]).unwrap();

        // Exactly at budget (25 == 25) and under budget (25 < 100): neither
        // should sort or delete any entries, even when `keep` is absent.
        trim_cache(&dir, 25, &dir.join("none"));
        assert!(dir.join("a").exists());
        assert!(dir.join("b").exists());

        trim_cache(&dir, 100, &dir.join("none"));
        assert!(dir.join("a").exists());
        assert!(dir.join("b").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trim_cache_deletes_oldest_entries_when_over_budget() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-trim-over-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["oldest", "middle", "newest"] {
            std::fs::write(dir.join(name), [0u8; 10]).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
        }

        // 30 bytes > 20 byte budget: evicts only the oldest 10-byte entry.
        trim_cache(&dir, 20, &dir.join("newest"));
        assert!(!dir.join("oldest").exists());
        assert!(dir.join("middle").exists());
        assert!(dir.join("newest").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod ghost_tests {
    use super::send_read_profile;
    use crate::settings::AccountPrivacyProfile;

    fn profile(ghost_read: bool) -> AccountPrivacyProfile {
        AccountPrivacyProfile {
            ghost_read,
            ..Default::default()
        }
    }

    #[test]
    fn ghost_read_blocks_the_read_request() {
        // Off: receipts flow as in plain Telegram.
        assert!(send_read_profile(&profile(false), 1, false));
        // On with no exception: the server must not learn about the read.
        assert!(!send_read_profile(&profile(true), 1, false));
        // On, but the chat is excepted by hand: the receipt goes out again.
        assert!(send_read_profile(&profile(true), 1, true));
    }
}

#[cfg(test)]
mod slot_tests {
    use super::{
        deleted_media_path, mark_read, message_file, message_image, save_file,
        send_message_with_options, set_muted,
    };
    use crate::tg::Telegram;

    /// N-02/N-11: the chat-side commands must route through handles_for (and
    /// its slot validation) when given an explicit slot. A fresh Telegram has
    /// no accounts, so an invalid slot fails before any membership check.
    #[tokio::test(flavor = "multi_thread")]
    async fn chat_commands_validate_the_explicit_slot() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-chat-slot-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let bad = "../x";
        let send_err =
            send_message_with_options(&tg, Some(bad), 1, "hello", None, false, None, None, false)
                .await
                .expect_err("send_message_with_options must validate the slot");
        assert_eq!(send_err.code, "SLOT_INVALID");
        let read_err = mark_read(&tg, Some(bad), 1)
            .await
            .expect_err("mark_read must validate the slot");
        assert_eq!(read_err.code, "SLOT_INVALID");
        let mute_err = set_muted(&tg, Some(bad), 1, true)
            .await
            .expect_err("set_muted must validate the slot");
        assert_eq!(mute_err.code, "SLOT_INVALID");
        let image_err = message_image(&tg, Some(bad), 1, 1)
            .await
            .expect_err("message_image must validate the slot");
        assert_eq!(image_err.code, "SLOT_INVALID");
        let file_err = message_file(&tg, Some(bad), 1, 1, |_| {})
            .await
            .expect_err("message_file must validate the slot");
        assert_eq!(file_err.code, "SLOT_INVALID");
        let deleted_err = deleted_media_path(&tg, Some(bad), 1, 1)
            .await
            .expect_err("deleted_media_path must validate the slot");
        assert_eq!(deleted_err.code, "SLOT_INVALID");
        let folders = super::ExportFolders {
            downloads: Some(dir.join("downloads")),
            documents: None,
            view_once: false,
        };
        let save_err = save_file(&tg, Some(bad), 1, 1, folders)
            .await
            .expect_err("save_file must validate the slot");
        assert_eq!(save_err.code, "SLOT_INVALID");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod ttl_tests {
    use super::{allow_ephemeral_download, local_attachment, validate_burn};
    use crate::settings::AppSettings;

    #[test]
    fn ephemeral_download_is_gated_by_save_ttl() {
        // Off: behave like plain Telegram — self-destructing media is refused.
        assert!(!allow_ephemeral_download(&AppSettings {
            save_ttl: false,
            ..Default::default()
        }));
        // On: the user opted into keeping TTL media, so the download proceeds.
        assert!(allow_ephemeral_download(&AppSettings {
            save_ttl: true,
            ..Default::default()
        }));
    }

    #[tokio::test]
    async fn local_attachment_preserves_path_and_ephemeral_flag() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-local-export-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("project_alpha.db")).unwrap();
        let preserved = dir.join("preserved.jpg");
        std::fs::write(&preserved, b"jpeg").unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path) VALUES(1,2,'',0,'','photo',0,0,0,0,'x.jpg',1,1,'[]','[]',0,1,?1)",
            [preserved.to_string_lossy().as_ref()],
        ).unwrap();

        let (path, ephemeral) = local_attachment(&db, &dir, 1, 2)
            .await
            .expect("preserved file is local");
        assert_eq!(path, preserved);
        assert!(
            ephemeral,
            "the TTL gate comes from the cached row, not a network fetch"
        );
        assert!(local_attachment(&db, &dir, 99, 99).await.is_none());
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ttl_poster_alone_must_abort_before_burn() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-ttl-poster-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("messages")).unwrap();
        std::fs::write(dir.join("messages").join("8_5.jpg"), b"poster").unwrap();
        let local = crate::media_copy::stage_cached_ttl(&dir, 8, 5, "mp4", Some(8192));
        let mut calls = 0;
        let result = super::require_preserved_original(local).map(|_| calls += 1);
        assert_eq!(result.unwrap_err().code, "MEDIA_PRESERVATION_FAILED");
        assert_eq!(calls, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn burn_rechecks_both_privacy_directions_and_account_generation() {
        for save in [false, true] {
            assert!(validate_burn(true, save, save).is_ok());
            assert_eq!(
                validate_burn(true, save, !save).unwrap_err().code,
                "SETTINGS_CHANGED"
            );
            assert_eq!(
                validate_burn(false, save, save).unwrap_err().code,
                "ACCOUNT_GONE"
            );
        }
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::download_with_recovery;
    use crate::error::UiError;
    use std::cell::Cell;
    use std::path::{Path, PathBuf};

    fn expired_reference() -> UiError {
        grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: "FILE_REFERENCE_EXPIRED".to_owned(),
            value: None,
            caused_by: None,
        })
        .into()
    }

    /// A target file path in a clean temporary directory for recovery tests.
    fn target_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-recovery-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("file.bin")
    }

    fn remaining_parts(target: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("part"))
            .collect()
    }

    fn cleanup(target: &Path) {
        let _ = std::fs::remove_dir_all(target.parent().unwrap());
    }

    #[tokio::test]
    async fn expired_reference_is_refreshed_and_retried_once() {
        let target = target_file("fresh");
        let attempts = Cell::new(0);
        let refreshes = Cell::new(0);
        let partial = download_with_recovery(
            "stale",
            &target,
            |source, partial| {
                attempts.set(attempts.get() + 1);
                async move {
                    if source == "fresh" {
                        std::fs::write(&partial, b"fresh bytes")
                            .expect("the successful retry writes the partial");
                        Ok(())
                    } else {
                        Err(expired_reference())
                    }
                }
            },
            |source| {
                assert_eq!(source, "stale", "refresh re-fetches for the stale source");
                refreshes.set(refreshes.get() + 1);
                std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh")))
            },
        )
        .await
        .expect("the refreshed retry succeeds");
        assert_eq!(attempts.get(), 2, "one initial attempt plus one retry");
        assert_eq!(refreshes.get(), 1);
        assert!(partial.is_file(), "a successful download keeps its file");
        assert_eq!(std::fs::read(&partial).unwrap(), b"fresh bytes");
        cleanup(&target);
    }

    /// Retry hardening: every retry receives a brand-new `unique_partial` path
    /// (avoiding Windows `STATUS_DELETE_PENDING` when an aborted attempt's
    /// handle is still closing), and the failed attempt's partial is unlinked.
    #[tokio::test]
    async fn a_retry_uses_a_fresh_unique_partial() {
        let target = target_file("retry-clean");
        let attempts = Cell::new(0);
        let seen_paths = std::sync::Mutex::new(Vec::<PathBuf>::new());
        let winning = download_with_recovery(
            "stale",
            &target,
            |source, partial| {
                attempts.set(attempts.get() + 1);
                seen_paths.lock().unwrap().push(partial.clone());
                async move {
                    if source == "fresh" {
                        assert!(
                            !partial.exists(),
                            "the fresh partial path is unused: no bytes of attempt N survive"
                        );
                        std::fs::write(&partial, b"retry bytes").unwrap();
                        Ok(())
                    } else {
                        std::fs::write(&partial, b"attempt one bytes").unwrap();
                        Err(expired_reference())
                    }
                }
            },
            |_| std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh"))),
        )
        .await
        .expect("the refreshed retry succeeds");
        assert_eq!(attempts.get(), 2, "one initial attempt plus one retry");
        let paths = seen_paths.into_inner().unwrap();
        assert_ne!(
            paths[0], paths[1],
            "retry must not reuse the previous partial path"
        );
        assert!(
            !paths[0].exists(),
            "attempt one's partial is cleaned up on retry"
        );
        assert_eq!(winning, paths[1]);
        assert_eq!(
            std::fs::read(&winning).unwrap(),
            b"retry bytes",
            "only the retry's bytes land: attempt N's orphaned bytes never reach the new file"
        );
        cleanup(&target);
    }

    #[tokio::test]
    async fn a_second_expired_reference_is_not_retried_again() {
        let target = target_file("twice");
        let attempts = Cell::new(0);
        let refreshes = Cell::new(0);
        let err = download_with_recovery(
            "stale",
            &target,
            |_: &str, partial: PathBuf| {
                attempts.set(attempts.get() + 1);
                let _ = std::fs::write(&partial, b"stale");
                std::future::ready(Err::<(), UiError>(expired_reference()))
            },
            |_| {
                refreshes.set(refreshes.get() + 1);
                std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh")))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "FILE_REFERENCE_EXPIRED");
        assert_eq!(
            attempts.get(),
            2,
            "exactly one retry, never a third attempt"
        );
        assert_eq!(refreshes.get(), 1, "exactly one refresh");
        assert!(
            remaining_parts(&target).is_empty(),
            "a failed download leaves no partial file"
        );
        cleanup(&target);
    }

    #[tokio::test]
    async fn arbitrary_download_errors_are_not_retried() {
        let target = target_file("network");
        let attempts = Cell::new(0);
        let refreshes = Cell::new(0);
        let err = download_with_recovery(
            "stale",
            &target,
            |_: &str, partial: PathBuf| {
                attempts.set(attempts.get() + 1);
                let _ = std::fs::write(&partial, b"stale");
                std::future::ready(Err::<(), UiError>(UiError::new("NETWORK", "offline")))
            },
            |_| {
                refreshes.set(refreshes.get() + 1);
                std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh")))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "NETWORK");
        assert_eq!(
            attempts.get(),
            1,
            "a non-reference error is returned at once"
        );
        assert_eq!(refreshes.get(), 0, "no refresh for an unrelated error");
        assert!(remaining_parts(&target).is_empty());
        cleanup(&target);
    }

    #[tokio::test]
    async fn a_missing_refresh_source_returns_the_original_error() {
        let target = target_file("gone");
        let attempts = Cell::new(0);
        let refreshes = Cell::new(0);
        let err = download_with_recovery(
            "stale",
            &target,
            |_: &str, partial: PathBuf| {
                attempts.set(attempts.get() + 1);
                let _ = std::fs::write(&partial, b"stale");
                std::future::ready(Err::<(), UiError>(expired_reference()))
            },
            |_| {
                refreshes.set(refreshes.get() + 1);
                // The message is gone server-side: nothing to retry with.
                std::future::ready(Ok::<Option<&str>, UiError>(None))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "FILE_REFERENCE_EXPIRED");
        assert_eq!(attempts.get(), 1, "no retry without a fresh source");
        assert_eq!(refreshes.get(), 1);
        assert!(remaining_parts(&target).is_empty());
        cleanup(&target);
    }
}

#[cfg(test)]
mod download_pool_tests {
    use super::cached_grouped_id;
    use crate::tg::Telegram;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("project_alpha-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn full_file_cache_lookup_preserves_order_and_skips_empty_or_non_regular_files() {
        let dir = temp_dir("full-file-extensions");
        std::fs::create_dir_all(dir.join("-7_9.mp4")).unwrap();
        std::fs::write(dir.join("-7_9.mov"), []).unwrap();
        std::fs::write(dir.join("-7_9.jpg"), b"last").unwrap();
        let registry = crate::media_cache::Registry::default();
        let lease = registry.access("slot", -7, 9).unwrap();
        let lookup = || super::cached_message_file(&dir, -7, 9, &lease);
        assert_eq!(
            lookup().await,
            Some(super::path_string(dir.join("-7_9.jpg")))
        );
        std::fs::write(dir.join("-7_9.webm"), b"first").unwrap();
        assert_eq!(
            lookup().await,
            Some(super::path_string(dir.join("-7_9.webm")))
        );
        let other_peer = registry.access("slot", 7, 9).unwrap();
        assert_eq!(super::cached_message_file(&dir, 7, 9, &other_peer).await, None);
        let other_message = registry.access("slot", -7, 10).unwrap();
        assert_eq!(
            super::cached_message_file(&dir, -7, 10, &other_message).await,
            None
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The lag fix: thumbnails must never queue behind full files, and an
    /// album "save all" must never occupy the whole full-file pool.
    #[test]
    fn permit_pools_are_split_by_media_class() {
        let dir = temp_dir("pools");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        assert_eq!(tg.thumb_downloads.available_permits(), 6);
        assert_eq!(tg.file_downloads.available_permits(), 2);
        assert_eq!(tg.album_saves.available_permits(), 1);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn album_membership_comes_from_the_cached_row() {
        let dir = temp_dir("album-row");
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("project_alpha.db")).unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,grouped_id,reactions,entities,duration,ephemeral) VALUES(1,2,'',0,'','photo',0,0,0,0,'x.jpg',1,1,'777','[]','[]',0,0)",
            [],
        ).unwrap();
        db.lock().unwrap().execute(
            "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral) VALUES(1,3,'',0,'','photo',0,0,0,0,'y.jpg',1,1,'[]','[]',0,0)",
            [],
        ).unwrap();
        assert_eq!(cached_grouped_id(&db, 1, 2).await.as_deref(), Some("777"));
        assert!(
            cached_grouped_id(&db, 1, 3).await.is_none(),
            "a plain message is not an album item"
        );
        assert!(
            cached_grouped_id(&db, 9, 9).await.is_none(),
            "a missing row is not an album item"
        );
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn file_call_tracks_owner_close_last_consumer_slot_purge_and_late_completion() {
        let dir = temp_dir("file-call-lifecycle");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        // 1. Owner close (leader dropped before publishing) notifies waiters and
        //    abandons the shared cancel token when the last consumer leaves.
        {
            let leader = tg.join_file_flight("111", 0, 1, 2);
            let follower = tg.join_file_flight("111", 0, 1, 2);
            let shared = leader.shared_cancel();
            assert!(leader.is_leader());
            assert!(!follower.is_leader());
            drop(leader);
            let err = follower
                .wait(|_| {})
                .await
                .expect_err("dropped leader must notify waiter");
            assert!(err.message.contains("leader was dropped"));
            assert!(
                !shared.is_cancelled(),
                "follower still holds interest until dropped"
            );
            drop(follower);
            assert!(
                shared.is_cancelled(),
                "last consumer drop cancels shared transfer"
            );
            assert!(!tg.cancel_download("111", 1, 2));
        }

        // 2. Last-consumer cancel flips shared cancel and removes the flight.
        {
            let only = tg.join_file_flight("111", 0, 3, 4);
            let shared = only.shared_cancel();
            assert!(tg.cancel_download("111", 3, 4));
            drop(only);
            assert!(shared.is_cancelled());
            assert!(!tg.cancel_download("111", 3, 4));
        }

        // 3. Purging slot A cancels slot A's flight while slot B stays alive.
        {
            let flight_a = tg.join_file_flight("111", 0, 5, 6);
            let flight_b = tg.join_file_flight("222", 0, 5, 6);
            let cancel_a = flight_a.shared_cancel();
            let cancel_b = flight_b.shared_cancel();
            tg.cancel_slot_downloads("111");
            assert!(cancel_a.is_cancelled());
            assert!(!cancel_b.is_cancelled(), "slot B flight must stay alive");
            assert!(
                tg.cancel_download("222", 5, 6),
                "slot B caller is still active"
            );
            drop((flight_a, flight_b));
        }

        // 4. Late completion of an abandoned flight does not remove a newer flight.
        {
            let mut first = tg.join_file_flight("111", 0, 7, 8);
            let shared = first.shared_cancel();
            let (parked_tx, parked_rx) = tokio::sync::oneshot::channel::<()>();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
            let first_task = first.run_leader(move || async move {
                let _ = parked_tx.send(());
                let _ = release_rx.await;
                Ok("files/old.mp4".to_owned())
            });
            let canceller = async {
                let _ = parked_rx.await;
                // Cancel the only caller of `first`; select! calls `abandon()`,
                // flipping `shared` and removing `first` from `file_flights`
                // while `work` is still running.
                assert!(tg.cancel_download("111", 7, 8));
                shared.cancelled().await;
                let second = tg.join_file_flight("111", 0, 7, 8);
                assert!(
                    second.is_leader(),
                    "newer request must start a fresh flight"
                );
                let _ = release_tx.send(());
                second
            };
            let (first_res, second) = tokio::join!(first_task, canceller);
            assert_eq!(first_res.unwrap_err().code, "CANCELLED");
            // `first` completed late and called `remove_file_flight`, which must
            // NOT have removed `second`.
            assert!(
                tg.cancel_download("111", 7, 8),
                "newer flight must remain registered after old flight's late completion"
            );
            drop(second);
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
pub(crate) use read_outbox_tests::test_raw_msg;

#[cfg(test)]
mod read_outbox_tests {
    use super::{publish_read_outbox, should_sync_read_outbox};
    use crate::store::chats::{self as cache, DialogRow};
    use crate::updates::{UiEventEnvelope, UiSink};
    use grammers_session::types::PeerKind;

    fn listed_dialog(peer_id: i64) -> DialogRow {
        DialogRow {
            id: peer_id,
            kind: "user".into(),
            title: "Ann".into(),
            last_text: "hi".into(),
            last_date: 100,
            last_id: 0,
            last_sender_id: None,
            last_reply_to_id: None,
            last_reply_sender_id: None,
            last_outgoing: false,
            unread: 0,
            unread_mark: false,
            pinned: false,
            server_pinned: false,
            server_pin_order: 0,
            local_pin_order: 0,
            archived: false,
            photo_id: None,
            read_outbox: 0,
            read_inbox_max_id: 0,
            unread_reactions: 0,
            muted: false,
            mute_until: 0,
            contact: false,
            bot: false,
            presence: None,
        }
    }

    #[test]
    fn outbox_is_synced_only_where_ticks_are_drawn() {
        assert!(should_sync_read_outbox(PeerKind::User));
        assert!(should_sync_read_outbox(PeerKind::Chat));
        assert!(
            !should_sync_read_outbox(PeerKind::Channel),
            "broadcast channels draw no ticks"
        );
    }

    #[test]
    fn read_outbox_snapshot_publishes_the_new_watermark() {
        let db = crate::store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[listed_dialog(1)], false).unwrap();
        }
        let ui = UiSink::with_account("42", "");
        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(
            move |body| {
                sent.send(body.deserialize::<serde_json::Value>().unwrap())
                    .unwrap();
                Ok(())
            },
        ));
        publish_read_outbox(&db, &ui, 1, 7);
        let conn = db.lock().unwrap();
        assert_eq!(cache::dialog_read_outbox(&conn, 1).unwrap(), Some(7));
        assert!(cache::read_receipts(&conn, 1, 1).unwrap().is_empty());
        assert_eq!(
            received.try_iter().collect::<Vec<_>>(),
            vec![serde_json::json!([{
                "account": "42",
                "event": { "type": "readOutbox", "peerId": 1, "maxId": 7, "source": "snapshot" }
            }])]
        );
    }

    #[test]
    fn read_outbox_snapshot_repairs_a_window_that_missed_the_first_event() {
        let db = crate::store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[listed_dialog(1)], false).unwrap();
        }
        let ui = UiSink::with_account("42", "");
        // History can update the cache before the window can receive events.
        publish_read_outbox(&db, &ui, 1, 7);

        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(
            move |body| {
                sent.send(body.deserialize::<serde_json::Value>().unwrap())
                    .unwrap();
                Ok(())
            },
        ));
        for snapshot in [7, 3, 0] {
            publish_read_outbox(&db, &ui, 1, snapshot);
            assert_eq!(
                received.try_recv().ok(),
                Some(serde_json::json!([{
                    "account": "42",
                    "event": { "type": "readOutbox", "peerId": 1, "maxId": 7, "source": "snapshot" }
                }]))
            );
        }
        let conn = db.lock().unwrap();
        assert_eq!(cache::dialog_read_outbox(&conn, 1).unwrap(), Some(7));
        assert!(cache::read_receipts(&conn, 1, 1).unwrap().is_empty());
    }

    #[test]
    fn read_outbox_publish_accepts_a_chat_with_no_cached_row() {
        let db = crate::store::open(":memory:").unwrap();
        let ui = UiSink::with_account("0", "");
        // A chat opened from search may exist only as a window stub: the
        // UPDATE touches zero rows (not an error) and the event still goes
        // out to fix that stub.
        publish_read_outbox(&db, &ui, 9, 4);
        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(
            move |body| {
                sent.send(body.deserialize::<serde_json::Value>().unwrap())
                    .unwrap();
                Ok(())
            },
        ));
        for (snapshot, expected) in [(3, 4), (0, 4), (12, 12)] {
            publish_read_outbox(&db, &ui, 9, snapshot);
            assert_eq!(
                received.try_recv().ok(),
                Some(serde_json::json!([{
                    "account": "0",
                    "event": { "type": "readOutbox", "peerId": 9, "maxId": expected, "source": "snapshot" }
                }]))
            );
        }
        let conn = db.lock().unwrap();
        assert_eq!(cache::dialog_read_outbox(&conn, 9).unwrap(), None);
        assert_eq!(cache::read_outbox_floor(&conn, 9).unwrap(), 12);
        assert!(cache::read_receipts(&conn, 9, 1).unwrap().is_empty());
    }

    #[test]
    fn reactions_populates_deduped_recent_peers_capped_at_three() {
        use grammers_client::tl;
        let mk_peer_reaction = |uid: i64, date: i32| {
            tl::enums::MessagePeerReaction::Reaction(tl::types::MessagePeerReaction {
                big: false,
                unread: false,
                my: false,
                peer_id: tl::types::PeerUser { user_id: uid }.into(),
                date,
                reaction: tl::enums::Reaction::Emoji(tl::types::ReactionEmoji {
                    emoticon: "👍".into(),
                }),
            })
        };
        let raw = tl::enums::MessageReactions::Reactions(tl::types::MessageReactions {
            min: false,
            can_see_list: true,
            reactions_as_tags: false,
            results: vec![
                tl::enums::ReactionCount::Count(tl::types::ReactionCount {
                    chosen_order: Some(0),
                    reaction: tl::enums::Reaction::Emoji(tl::types::ReactionEmoji {
                        emoticon: "👍".into(),
                    }),
                    count: 5,
                }),
                tl::enums::ReactionCount::Count(tl::types::ReactionCount {
                    chosen_order: None,
                    reaction: tl::enums::Reaction::Emoji(tl::types::ReactionEmoji {
                        emoticon: "🔥".into(),
                    }),
                    count: 1,
                }),
            ],
            recent_reactions: Some(vec![
                mk_peer_reaction(10, 100),
                mk_peer_reaction(10, 101), // duplicate peer_id
                mk_peer_reaction(20, 102),
                mk_peer_reaction(30, 103),
                mk_peer_reaction(40, 104), // 4th unique peer -> capped at 3
            ]),
            top_reactors: None,
        });
        let parsed = super::reactions(Some(&raw));
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed[0].recent,
            vec![
                cache::ReactionPeer {
                    peer_id: 10,
                    date: 100
                },
                cache::ReactionPeer {
                    peer_id: 20,
                    date: 102
                },
                cache::ReactionPeer {
                    peer_id: 30,
                    date: 103
                },
            ]
        );
        assert!(parsed[1].recent.is_empty());
        let json = serde_json::to_string(&parsed[1]).unwrap();
        assert!(
            !json.contains("recent"),
            "empty recent should be omitted: {json}"
        );
    }

    #[cfg(test)]
    pub(crate) fn test_raw_msg(
        id: i32,
        from_id: Option<grammers_client::tl::enums::Peer>,
        peer_id: grammers_client::tl::enums::Peer,
        text: &str,
        media: Option<grammers_client::tl::enums::MessageMedia>,
    ) -> grammers_client::tl::enums::Message {
        use grammers_client::tl;
        tl::enums::Message::Message(tl::types::Message {
            out: false,
            mentioned: false,
            media_unread: false,
            silent: false,
            post: from_id.is_none(),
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
            from_id,
            from_boosts_applied: None,
            from_rank: None,
            peer_id,
            saved_peer_id: None,
            fwd_from: None,
            via_bot_id: None,
            via_business_bot_id: None,
            reply_to: None,
            date: 100,
            message: text.to_owned(),
            media,
            reply_markup: None,
            entities: None,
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
    }

    #[test]
    fn raw_message_row_webpage_preserves_text_kind_and_only_falls_back_when_empty() {
        use grammers_client::tl;
        let peers = std::collections::HashMap::new();
        let channel_peer: tl::enums::Peer = tl::types::PeerChannel { channel_id: 777 }.into();
        let empty_wp = tl::enums::MessageMedia::WebPage(tl::types::MessageMediaWebPage {
            force_large_media: false,
            force_small_media: false,
            manual: false,
            safe: false,
            webpage: tl::enums::WebPage::Empty(tl::types::WebPageEmpty { id: 1, url: None }),
        });

        let text_with_wp = super::raw_message_row(
            &test_raw_msg(
                1,
                None,
                channel_peer.clone(),
                "hello https://example.com",
                Some(empty_wp.clone()),
            ),
            -1000000000777,
            &peers,
        )
        .unwrap();
        assert_eq!(text_with_wp.kind, "text");
        assert_eq!(text_with_wp.sender_id, Some(-1000000000777));

        let empty_with_none_wp = super::raw_message_row(
            &test_raw_msg(1, None, channel_peer, "", Some(empty_wp)),
            -1000000000777,
            &peers,
        )
        .unwrap();
        assert_eq!(empty_with_none_wp.kind, "media");
    }

    #[test]
    fn raw_message_row_classifies_document_attributes() {
        use grammers_client::tl;
        let peers = std::collections::HashMap::new();
        let make_doc_msg = |mime: &str, attrs: Vec<tl::enums::DocumentAttribute>| {
            let doc = tl::types::Document {
                id: 10,
                access_hash: 20,
                file_reference: vec![1],
                date: 100,
                mime_type: mime.to_owned(),
                size: 4096,
                thumbs: None,
                video_thumbs: None,
                dc_id: 2,
                attributes: attrs,
            };
            let user_peer: tl::enums::Peer = tl::types::PeerUser { user_id: 42 }.into();
            test_raw_msg(
                2,
                Some(user_peer.clone()),
                user_peer,
                "",
                Some(tl::enums::MessageMedia::Document(
                    tl::types::MessageMediaDocument {
                        nopremium: false,
                        spoiler: false,
                        video: false,
                        round: false,
                        voice: false,
                        document: Some(tl::enums::Document::Document(doc)),
                        alt_documents: None,
                        ttl_seconds: None,
                        video_cover: None,
                        video_timestamp: None,
                    },
                )),
            )
        };

        let video_row = super::raw_message_row(
            &make_doc_msg(
                "video/mp4",
                vec![tl::enums::DocumentAttribute::Video(
                    tl::types::DocumentAttributeVideo {
                        round_message: false,
                        supports_streaming: true,
                        nosound: false,
                        preload_prefix_size: None,
                        duration: 12.0,
                        w: 640,
                        h: 480,
                        video_start_ts: None,
                        video_codec: None,
                    },
                )],
            ),
            42,
            &peers,
        )
        .unwrap();
        assert_eq!(video_row.kind, "video");
        assert_eq!(video_row.duration, 12);
        assert_eq!(video_row.file_size, 4096);
        assert!(video_row.playable);

        let voice_row = super::raw_message_row(
            &make_doc_msg(
                "audio/ogg",
                vec![tl::enums::DocumentAttribute::Audio(
                    tl::types::DocumentAttributeAudio {
                        voice: true,
                        duration: 5,
                        title: None,
                        performer: None,
                        waveform: None,
                    },
                )],
            ),
            42,
            &peers,
        )
        .unwrap();
        assert_eq!(voice_row.kind, "voice");
        assert_eq!(voice_row.duration, 5);
        assert!(voice_row.playable);

        let sticker_row = super::raw_message_row(
            &make_doc_msg(
                "image/webp",
                vec![tl::enums::DocumentAttribute::Sticker(
                    tl::types::DocumentAttributeSticker {
                        mask: false,
                        alt: "🙂".into(),
                        stickerset: tl::enums::InputStickerSet::Empty,
                        mask_coords: None,
                    },
                )],
            ),
            42,
            &peers,
        )
        .unwrap();
        assert_eq!(sticker_row.kind, "sticker");
        assert_eq!(sticker_row.image_w, 512);
        assert_eq!(sticker_row.image_h, 512);
    }

    pub(super) fn base_cached_row(peer_id: i64, id: i32) -> crate::store::chats::MessageRow {
        crate::store::chats::MessageRow {
            id,
            peer_id,
            sender_id: Some(9007199254740993123_i64),
            sender_name: "Secret Sender".into(),
            date: 1700000000,
            text: "secret message body".into(),
            kind: "text".into(),
            outgoing: false,
            edited: false,
            edit_date: None,
            image_w: 0,
            image_h: 0,
            file_name: String::new(),
            file_size: 0,
            playable: false,
            duration: 0,
            grouped_id: None,
            reactions: Vec::new(),
            reply_to_id: None,
            entities: Vec::new(),
            web: None,
            deleted: false,
            deleted_at: None,
            media_path: None,
            media_identity: None,
            ephemeral: false,
            stripped: None,
            fwd_name: String::new(),
            fwd_date: 0,
            poll: None,
            comments: false,
            replies_count: 0,
            invert_media: false,
            forwards: 0,
            inline_keyboard: None,
            rich_content: None,
            service: None,
            media_spoiler: false,
            todo: None,
            export_protected: None,
            topic_id: None,
        }
    }

    #[test]
    fn message_technical_details_old_cache_row_without_tl() {
        let mut row = base_cached_row(42, 7);
        row.kind = "photo".into();
        row.edited = true;
        row.image_w = 800;
        row.image_h = 600;
        row.file_size = 4096;
        row.forwards = 0;

        let details = super::map_tl_technical_details(42, 7, None, Some(&row)).unwrap();
        assert_eq!(details.peer_id, "42");
        assert_eq!(details.message_id, 7);
        assert_eq!(details.server_edited_at, None);
        assert_eq!(details.views, None);
        assert_eq!(details.forwards, None);
        assert_eq!(details.mime_type, None);
        assert_eq!(details.dc_id, None);
        assert_eq!(details.width, Some(800));
        assert_eq!(details.height, Some(600));
        assert_eq!(details.size_bytes, Some(4096));
        assert_eq!(details.media_kind, "photo");
        assert!(!details.cached_file_available);
    }

    #[test]
    fn message_technical_details_respects_edit_hide_and_ignores_ttl() {
        use grammers_client::tl;
        let user_peer: tl::enums::Peer = tl::types::PeerUser { user_id: 42 }.into();
        let mut hidden = test_raw_msg(10, Some(user_peer.clone()), user_peer.clone(), "hi", None);
        if let tl::enums::Message::Message(ref mut m) = hidden {
            m.edit_date = Some(1700000500);
            m.edit_hide = true;
            m.ttl_period = Some(60);
        }
        let d_hidden = super::map_tl_technical_details(42, 10, Some(&hidden), None).unwrap();
        assert_eq!(d_hidden.server_edited_at, None);

        let mut visible = test_raw_msg(11, Some(user_peer.clone()), user_peer, "hi", None);
        if let tl::enums::Message::Message(ref mut m) = visible {
            m.edit_date = Some(1700000500);
            m.edit_hide = false;
            m.views = Some(15);
            m.forwards = Some(3);
            m.ttl_period = Some(60);
        }
        let d_visible = super::map_tl_technical_details(42, 11, Some(&visible), None).unwrap();
        assert_eq!(d_visible.server_edited_at, Some(1700000500));
        assert_eq!(d_visible.views, Some(15));
        assert_eq!(d_visible.forwards, Some(3));
    }

    #[test]
    fn message_technical_details_without_media_leaves_media_fields_none() {
        use grammers_client::tl;
        let user_peer: tl::enums::Peer = tl::types::PeerUser { user_id: 42 }.into();
        let msg = test_raw_msg(12, Some(user_peer.clone()), user_peer, "plain", None);
        let details = super::map_tl_technical_details(42, 12, Some(&msg), None).unwrap();
        assert_eq!(details.media_kind, "text");
        assert_eq!(details.mime_type, None);
        assert_eq!(details.dc_id, None);
        assert_eq!(details.width, None);
        assert_eq!(details.height, None);
        assert_eq!(details.duration_seconds, None);
        assert_eq!(details.size_bytes, None);
        assert_eq!(details.codec, None);
        assert_eq!(details.bitrate, None);
        assert_eq!(details.sticker_set_id, None);
        assert_eq!(details.poll_summary, None);
        assert_eq!(details.service_detail, None);
    }

    #[test]
    fn message_technical_details_poll_and_document_metadata() {
        use grammers_client::tl;
        let user_peer: tl::enums::Peer = tl::types::PeerUser { user_id: 42 }.into();
        let poll_msg = test_raw_msg(
            13,
            Some(user_peer.clone()),
            user_peer.clone(),
            "",
            Some(tl::enums::MessageMedia::Poll(Box::new(
                tl::types::MessageMediaPoll {
                    poll: tl::enums::Poll::Poll(tl::types::Poll {
                        id: 999,
                        closed: false,
                        public_voters: false,
                        multiple_choice: false,
                        quiz: true,
                        open_answers: false,
                        revoting_disabled: false,
                        shuffle_answers: false,
                        hide_results_until_close: false,
                        creator: false,
                        subscribers_only: false,
                        question: tl::enums::TextWithEntities::Entities(
                            tl::types::TextWithEntities {
                                text: "Q?".into(),
                                entities: vec![],
                            },
                        ),
                        answers: vec![tl::enums::PollAnswer::Answer(tl::types::PollAnswer {
                            text: tl::enums::TextWithEntities::Entities(
                                tl::types::TextWithEntities {
                                    text: "A".into(),
                                    entities: vec![],
                                },
                            ),
                            option: vec![1],
                            media: None,
                            added_by: None,
                            date: None,
                        })],
                        close_period: None,
                        close_date: None,
                        countries_iso2: None,
                        hash: 0,
                    }),
                    results: tl::enums::PollResults::Results(Box::new(tl::types::PollResults {
                        min: false,
                        has_unread_votes: false,
                        can_view_stats: false,
                        results: None,
                        total_voters: Some(12),
                        recent_voters: None,
                        solution: None,
                        solution_entities: None,
                        solution_media: None,
                    })),
                    attached_media: None,
                },
            ))),
        );
        let poll_details = super::map_tl_technical_details(42, 13, Some(&poll_msg), None).unwrap();
        assert_eq!(poll_details.media_kind, "poll");
        let summary = poll_details.poll_summary.unwrap();
        assert!(summary.contains("викторина"));
        assert!(summary.contains("вариантов: 1"));
        assert!(summary.contains("голосов: 12"));

        let sticker_doc = tl::types::Document {
            id: 10,
            access_hash: 987654321,
            file_reference: vec![1],
            date: 100,
            mime_type: "video/webm".into(),
            size: 16000,
            thumbs: None,
            video_thumbs: None,
            dc_id: 4,
            attributes: vec![
                tl::enums::DocumentAttribute::Sticker(tl::types::DocumentAttributeSticker {
                    mask: false,
                    alt: "🙂".into(),
                    stickerset: tl::enums::InputStickerSet::Id(tl::types::InputStickerSetId {
                        id: i64::MAX,
                        access_hash: 555555,
                    }),
                    mask_coords: None,
                }),
                tl::enums::DocumentAttribute::Video(tl::types::DocumentAttributeVideo {
                    round_message: false,
                    supports_streaming: true,
                    nosound: true,
                    preload_prefix_size: None,
                    duration: 4.0,
                    w: 512,
                    h: 512,
                    video_start_ts: None,
                    video_codec: Some("vp9".into()),
                }),
            ],
        };
        let sticker_msg = test_raw_msg(
            14,
            Some(user_peer.clone()),
            user_peer,
            "",
            Some(tl::enums::MessageMedia::Document(
                tl::types::MessageMediaDocument {
                    nopremium: false,
                    spoiler: false,
                    video: false,
                    round: false,
                    voice: false,
                    document: Some(tl::enums::Document::Document(sticker_doc)),
                    alt_documents: None,
                    ttl_seconds: None,
                    video_cover: None,
                    video_timestamp: None,
                },
            )),
        );
        let sticker_details =
            super::map_tl_technical_details(42, 14, Some(&sticker_msg), None).unwrap();
        assert_eq!(sticker_details.media_kind, "sticker");
        assert_eq!(sticker_details.mime_type.as_deref(), Some("video/webm"));
        assert_eq!(sticker_details.dc_id, Some(4));
        assert_eq!(sticker_details.sticker_set_id, Some(i64::MAX.to_string()));
        assert_eq!(sticker_details.codec.as_deref(), Some("vp9"));
        assert_eq!(sticker_details.bitrate, Some(32000));
    }

    #[test]
    fn message_technical_details_preserves_64_bit_id_precision_and_export_sanitization() {
        let large_channel_id = -1009007199254740993_i64;
        let mut row = base_cached_row(large_channel_id, 55);
        row.sender_id = Some(i64::MAX);
        row.kind = "video".into();
        row.image_w = 640;
        row.image_h = 480;
        row.file_size = 50000;
        row.duration = 10;
        row.file_name = "secret_clip.mp4".into();
        row.media_path = Some("C:/Users/Me/secret_clip.mp4".into());
        row.deleted_at = Some(1700001000);
        row.fwd_date = 1699999000;
        row.forwards = 5;

        let tech = super::map_tl_technical_details(large_channel_id, 55, None, Some(&row)).unwrap();
        assert_eq!(tech.peer_id, large_channel_id.to_string());

        let export = super::build_message_details_export(&row);
        assert_eq!(export.schema_version, 1);
        assert_eq!(export.peer_id, large_channel_id.to_string());
        assert_eq!(export.sender_id, Some(i64::MAX.to_string()));
        assert_eq!(export.deletion_observed_at, Some(1700001000));
        assert_eq!(export.forwarded_from_sent_at, Some(1699999000));
        assert_eq!(export.forwards, Some(5));
        assert!(export.media.is_some());
        let json = serde_json::to_string(&export).unwrap();
        assert!(!json.contains("secret message body"));
        assert!(!json.contains("Secret Sender"));
        assert!(!json.contains("secret_clip.mp4"));
        assert!(!json.contains("mediaPath"));
        assert!(!json.contains("accessHash"));
        assert!(!json.contains("sessionKey"));

        // Ephemeral (TTL) rows must omit media completely from export.
        row.ephemeral = true;
        let ttl_export = super::build_message_details_export(&row);
        assert_eq!(ttl_export.media, None);
    }

    #[test]
    fn raw_peer_profile_matches_warnings_and_linked_group_by_typed_id() {
        use grammers_client::tl;
        use grammers_session::types::{PeerId, PeerKind};

        let make_user = |id: i64, scam: bool, fake: bool| {
            tl::enums::User::User(tl::types::User {
                is_self: false,
                contact: false,
                mutual_contact: false,
                deleted: false,
                bot: false,
                bot_chat_history: false,
                bot_nochats: false,
                verified: false,
                restricted: false,
                min: false,
                bot_inline_geo: false,
                support: false,
                scam,
                apply_min_photo: false,
                fake,
                bot_attach_menu: false,
                premium: false,
                attach_menu_enabled: false,
                bot_can_edit: false,
                close_friend: false,
                stories_hidden: false,
                stories_unavailable: false,
                contact_require_premium: false,
                bot_business: false,
                bot_has_main_app: false,
                bot_forum_view: false,
                bot_forum_can_manage_topics: false,
                bot_can_manage_bots: false,
                bot_guestchat: false,
                bot_guard: false,
                bot_forum_sidebar: false,
                id,
                access_hash: None,
                first_name: None,
                last_name: None,
                username: None,
                phone: None,
                photo: None,
                status: None,
                bot_info_version: None,
                restriction_reason: None,
                bot_inline_placeholder: None,
                lang_code: None,
                emoji_status: None,
                usernames: None,
                stories_max_id: None,
                color: None,
                profile_color: None,
                bot_active_users: None,
                bot_verification_icon: None,
                send_paid_messages_stars: None,
                linked_community_id: None,
            })
        };

        let make_channel = |id: i64, megagroup: bool, scam: bool, fake: bool| {
            tl::enums::Chat::Channel(tl::types::Channel {
                creator: false,
                left: false,
                broadcast: !megagroup,
                verified: false,
                megagroup,
                restricted: false,
                signatures: false,
                min: false,
                scam,
                has_link: false,
                has_geo: false,
                slowmode_enabled: false,
                call_active: false,
                call_not_empty: false,
                fake,
                gigagroup: false,
                noforwards: false,
                join_to_send: false,
                join_request: false,
                forum: false,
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
                access_hash: None,
                title: "ch".into(),
                username: None,
                photo: tl::enums::ChatPhoto::Empty,
                date: 0,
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
            })
        };

        // Wrong ID -> None
        assert_eq!(
            super::extract_peer_warnings(100, PeerKind::User, &[make_user(200, true, false)], &[]),
            None
        );
        // UserEmpty -> None
        assert_eq!(
            super::extract_peer_warnings(
                100,
                PeerKind::User,
                &[tl::enums::User::Empty(tl::types::UserEmpty { id: 100 })],
                &[]
            ),
            None
        );
        // Clean user -> Some(false, false)
        assert_eq!(
            super::extract_peer_warnings(100, PeerKind::User, &[make_user(100, false, false)], &[]),
            Some(super::TelegramPeerWarnings {
                scam: false,
                fake: false
            })
        );
        // Both scam & fake flags
        assert_eq!(
            super::extract_peer_warnings(100, PeerKind::User, &[make_user(100, true, true)], &[]),
            Some(super::TelegramPeerWarnings {
                scam: true,
                fake: true
            })
        );
        // ChannelForbidden -> None
        let ch_dialog = super::dialog_id(PeerId::channel(777).unwrap());
        assert_eq!(
            super::extract_peer_warnings(
                ch_dialog,
                PeerKind::Channel,
                &[],
                &[tl::enums::Chat::ChannelForbidden(
                    tl::types::ChannelForbidden {
                        broadcast: false,
                        megagroup: true,
                        monoforum: false,
                        id: 777,
                        access_hash: 0,
                        title: "forbidden".into(),
                        until_date: None,
                    }
                )]
            ),
            None
        );
        // Supergroup Channel -> Some(scam, fake)
        assert_eq!(
            super::extract_peer_warnings(
                ch_dialog,
                PeerKind::Channel,
                &[],
                &[make_channel(777, true, true, false)]
            ),
            Some(super::TelegramPeerWarnings {
                scam: true,
                fake: false
            })
        );

        let source = PeerId::channel(100).unwrap();
        let related = [
            make_channel(100, false, false, false),
            make_channel(777, true, false, false),
        ];
        assert_eq!(super::linked_discussion(None, source, &related), None);
        assert_eq!(super::linked_discussion(Some(100), source, &related), None);
        assert_eq!(super::linked_discussion(Some(999), source, &related), None);

        // Emoji status extraction: active custom, collectible, expired, empty, and peer mismatch.
        let mut user_with_status = make_user(100, false, false);
        if let tl::enums::User::User(ref mut u) = user_with_status {
            u.emoji_status = Some(tl::enums::EmojiStatus::Status(tl::types::EmojiStatus {
                document_id: 9_007_199_254_740_993,
                until: Some(2_000_000_000),
            }));
        }
        assert_eq!(
            super::extract_peer_emoji_status(
                100,
                PeerKind::User,
                &[user_with_status.clone()],
                &[],
                1_900_000_000
            ),
            Some(super::ProfileEmojiStatus {
                document_id: "9007199254740993".into(),
                kind: "custom",
                until: Some(2_000_000_000),
                title: None,
                slug: None,
            })
        );
        // Expired status is omitted.
        assert_eq!(
            super::extract_peer_emoji_status(
                100,
                PeerKind::User,
                &[user_with_status.clone()],
                &[],
                2_000_000_000
            ),
            None
        );
        // Non-matching user ID does not leak another user's status.
        assert_eq!(
            super::extract_peer_emoji_status(
                200,
                PeerKind::User,
                &[user_with_status],
                &[],
                1_900_000_000
            ),
            None
        );
        // Collectible status on a channel preserves title and slug.
        let mut channel_with_status = make_channel(777, false, false, false);
        if let tl::enums::Chat::Channel(ref mut c) = channel_with_status {
            c.emoji_status = Some(tl::enums::EmojiStatus::Collectible(
                tl::types::EmojiStatusCollectible {
                    collectible_id: 42,
                    document_id: 5_368_324_170_671_202_286,
                    title: "Plush Pepe".into(),
                    slug: "PlushPepe-1".into(),
                    pattern_document_id: 1,
                    center_color: 0x112233,
                    edge_color: 0x223344,
                    pattern_color: 0x334455,
                    text_color: 0xffffff,
                    until: None,
                },
            ));
        }
        assert_eq!(
            super::extract_peer_emoji_status(
                ch_dialog,
                PeerKind::Channel,
                &[],
                &[channel_with_status],
                1_900_000_000
            ),
            Some(super::ProfileEmojiStatus {
                document_id: "5368324170671202286".into(),
                kind: "collectible",
                until: None,
                title: Some("Plush Pepe".into()),
                slug: Some("PlushPepe-1".into()),
            })
        );
        assert_eq!(
            super::linked_discussion(Some(100), PeerId::channel(999).unwrap(), &related),
            None,
        );
        assert_eq!(
            super::linked_discussion(Some(777), source, &related),
            Some(super::LinkedDiscussion {
                id: -1000000000777,
                title: "ch".into(),
                photo_id: None,
            }),
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn avatar_serves_cached_file_for_sleeping_slot_without_waking() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-avatar-lazy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let data = dir.join("data");
        let cache = dir.join("cache");
        let tg = crate::tg::Telegram::new(dir.join("config"), data.clone(), cache);

        // Register slot "222" on disk (sleeping lazy slot, no connection).
        std::fs::create_dir_all(crate::tg::account_dir(&data, "222")).unwrap();
        let avatar_path = tg.cache_dir_for("222").join("avatars").join("7_999.jpg");
        std::fs::create_dir_all(avatar_path.parent().unwrap()).unwrap();
        std::fs::write(&avatar_path, b"jpgbytes").unwrap();

        let served = super::avatar(&tg, Some("222"), 7, "999").await.unwrap();
        assert_eq!(served, avatar_path.to_string_lossy());

        std::fs::write(&avatar_path, []).unwrap();
        assert!(
            !super::cache_hit(&avatar_path).await,
            "empty media is a cache miss"
        );
        let err = super::avatar(&tg, Some("222"), 7, "999").await.unwrap_err();
        assert_eq!(err.code, "NOT_AUTHORIZED");

        // Missing avatar on a sleeping slot still fails without waking/connecting.
        let err = super::avatar(&tg, Some("222"), 7, "888")
            .await
            .expect_err("missing avatar must fail instead of waking lazy slot");
        assert_eq!(err.code, "NOT_AUTHORIZED");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pinned_summary_serializes_with_expected_shape() {
        let empty = super::PinnedSummary {
            total: 0,
            latest: None,
        };
        let empty_json = serde_json::to_value(&empty).unwrap();
        assert_eq!(empty_json["total"], 0);
        assert!(empty_json["latest"].is_null());

        let populated = super::PinnedSummary {
            total: 3,
            latest: Some(base_cached_row(42, 99)),
        };
        let pop_json = serde_json::to_value(&populated).unwrap();
        assert_eq!(pop_json["total"], 3);
        assert_eq!(pop_json["latest"]["id"], 99);
    }

    #[test]
    fn jump_date_requests_use_an_exclusive_date_or_id_cursor() {
        let peer = grammers_session::types::PeerId::channel(10)
            .unwrap()
            .to_ambient_ref();
        let date = super::around_request(&peer, 0, 50, Some(1_700_000_000));
        assert_eq!(
            (date.offset_id, date.offset_date, date.add_offset),
            (0, 1_700_000_000, -25)
        );
        let id = super::around_request(&peer, 42, 50, None);
        assert_eq!((id.offset_id, id.offset_date, id.add_offset), (42, 0, -25));
        assert!(super::validate_history_date(Some(1234), true).is_err());
        assert!(super::validate_history_date(Some(0), false).is_err());
        assert!(super::validate_history_date(Some(-1), false).is_err());
        assert!(super::validate_history_date(Some(1234), false).is_ok());
        assert!(super::validate_history_date(None, true).is_ok());
    }

    #[test]
    fn jump_date_cache_window_centers_on_midnight_and_keeps_neighbors() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut rows = [
            base_cached_row(42, 4),
            base_cached_row(42, 3),
            base_cached_row(42, 2),
        ];
        rows[0].date += 60;
        rows[2].date -= 1;
        let start = 1_700_000_000;
        assert_eq!(super::date_window_anchor(&[], start), None);
        assert_eq!(super::date_window_anchor(&rows, start + 90), Some(4));
        let anchor = super::date_window_anchor(&rows, start).unwrap();
        assert_eq!(anchor, 3);
        super::persist_messages_around(&mut conn, &rows).unwrap();
        let page = crate::store::chats::load_messages_around(&conn, 42, anchor, &rows, 50).unwrap();
        assert_eq!(page.iter().map(|row| row.id).collect::<Vec<_>>(), [4, 3, 2]);
    }

    #[test]
    fn messages_around_add_offset_centers_window() {
        assert_eq!(super::messages_around_add_offset(1), -1);
        assert_eq!(super::messages_around_add_offset(2), -1);
        assert_eq!(super::messages_around_add_offset(50), -25);
        assert_eq!(super::messages_around_add_offset(100), -50);
    }

    #[test]
    fn read_participants_keep_one_latest_date_in_first_seen_order() {
        assert_eq!(
            super::distinct_readers([(9, 20), (1, 40), (9, 30), (1, 10)]),
            [(9, 30), (1, 40)]
        );
    }

    #[test]
    fn read_participants_cache_prefers_contacts_then_latest_name_in_the_same_chat() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        let readers = [(1, 30), (2, 20), (3, 10)];
        assert!(super::cached_readers(&conn, 42, &readers).is_empty());
        conn.execute_batch(
            "CREATE TABLE dialogs(peer_id INTEGER PRIMARY KEY, title TEXT, photo_id TEXT);
             CREATE TABLE messages(peer_id INTEGER, id INTEGER, sender_id INTEGER, sender_name TEXT);
             INSERT INTO dialogs VALUES(1, 'Contact', 'p'), (2, '', NULL);
             INSERT INTO messages VALUES(42, 1, 1, 'Older'), (42, 2, 2, 'Old'), (42, 3, 2, 'Latest'),
                 (42, 4, 2, ''), (43, 5, 3, 'Other chat'), (42, 6, 99, 'Not a reader');",
        ).unwrap();
        let found = super::cached_readers(&conn, 42, &readers);
        assert_eq!(found.len(), 2);
        assert_eq!(found[&1], ("Contact".to_owned(), Some("p".to_owned())));
        assert_eq!(found[&2], ("Latest".to_owned(), None));
        assert!(super::cached_readers(&conn, 42, &[]).is_empty());
    }

    #[test]
    fn history_delivery_participant_offsets_use_raw_page_length() {
        assert_eq!(super::next_member_offset(0, 18, 500), Some(18));
        assert_eq!(super::next_member_offset(18, 200, 500), Some(218));
        assert_eq!(super::next_member_offset(400, 100, 500), None);
        assert_eq!(super::next_member_offset(200, 0, 500), None);
        assert_eq!(super::next_member_offset(0, 200, 0), Some(200));
        assert_eq!(super::next_member_offset(200, 50, 0), None);
    }

    #[test]
    fn history_delivery_around_keeps_newer_edits_and_omits_tombstones() {
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut latest = base_cached_row(42, 9);
        latest.text = "new".into();
        latest.edit_date = Some(123);
        latest.edited = true;
        crate::store::chats::save_messages(&mut conn, &[latest]).unwrap();
        crate::store::chats::delete_messages(&mut conn, false, Some(42), &[7]).unwrap();
        let incoming = vec![
            base_cached_row(42, 9),
            base_cached_row(42, 9),
            base_cached_row(42, 7),
        ];
        super::persist_messages_around(&mut conn, &incoming).unwrap();
        let stored = super::stored_history_rows(&conn, &incoming).unwrap();
        let around = crate::store::chats::load_messages_around(
            &conn,
            42,
            9,
            &incoming,
            super::MAX_HISTORY_PAGE,
        )
        .unwrap();
        for page in [stored, around] {
            assert_eq!(page.len(), 1);
            assert_eq!(page[0].text, "new");
        }
    }

    #[test]
    fn history_delivery_around_includes_retained_rows_only_in_the_confirmed_peer_window() {
        use crate::store::chats as cache;
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut kept = base_cached_row(42, 100);
        kept.media_path = Some("kept.jpg".into());
        let initial = [
            kept,
            base_cached_row(42, 99),
            base_cached_row(42, 126),
            base_cached_row(42, 74),
            base_cached_row(43, 98),
        ];
        cache::save_messages(&mut conn, &initial).unwrap();
        cache::delete_messages(&mut conn, true, Some(42), &[74, 100, 126]).unwrap();
        cache::delete_messages(&mut conn, true, Some(43), &[98]).unwrap();
        let incoming = [125, 101, 101, 75].map(|id| base_cached_row(42, id));
        super::persist_messages_around(&mut conn, &incoming).unwrap();
        for anchor in [101, 100] {
            let page =
                cache::load_messages_around(&conn, 42, anchor, &incoming, super::MAX_HISTORY_PAGE)
                    .unwrap();
            assert_eq!(
                page.iter().map(|r| r.id).collect::<Vec<_>>(),
                [125, 101, 100, 75]
            );
            assert!(page.iter().all(|r| r.peer_id == 42));
            assert!(page[2].deleted);
            assert_eq!(page[2].media_path.as_deref(), Some("kept.jpg"));
        }
    }

    #[test]
    fn history_delivery_around_empty_or_disjoint_page_only_finds_a_retained_anchor() {
        use crate::store::chats as cache;
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let rows = [50, 100, 150, 200].map(|id| base_cached_row(42, id));
        cache::save_messages(&mut conn, &rows).unwrap();
        cache::delete_messages(&mut conn, true, Some(42), &[50, 100, 150]).unwrap();
        for fetched in [&rows[..0], &rows[..1], &rows[2..]] {
            let page =
                cache::load_messages_around(&conn, 42, 100, fetched, super::MAX_HISTORY_PAGE)
                    .unwrap();
            assert_eq!(page.len(), 1);
            assert_eq!(page[0].id, 100);
            assert!(page[0].deleted);
        }
        assert!(
            cache::load_messages_around(&conn, 42, 200, &[], 100)
                .unwrap()
                .is_empty()
        );
        assert!(
            cache::load_messages_around(&conn, 43, 100, &rows, 100)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn history_delivery_around_dense_archive_bounds_the_window_without_internal_holes() {
        use crate::store::chats as cache;
        let db = crate::store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let kept: Vec<_> = (2..500)
            .map(|id| {
                let mut row = base_cached_row(42, id);
                row.deleted = true;
                row
            })
            .collect();
        cache::save_messages(&mut conn, &kept).unwrap();
        let fetched = [500, 1].map(|id| base_cached_row(42, id));
        super::persist_messages_around(&mut conn, &fetched).unwrap();
        let page =
            cache::load_messages_around(&conn, 42, 250, &fetched, super::MAX_HISTORY_PAGE).unwrap();
        assert_eq!(page.len(), 200);
        assert!(page.iter().map(|m| m.id).eq((151..=350).rev()));
        assert!(
            cache::get_message_checked(&conn, 42, 150)
                .unwrap()
                .unwrap()
                .deleted
        );
        assert!(
            cache::get_message_checked(&conn, 42, 351)
                .unwrap()
                .unwrap()
                .deleted
        );
    }

    #[test]
    fn persist_messages_around_is_non_destructive_and_preserves_local_state() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-around-db-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("project_alpha.db")).unwrap();
        let mut conn = db.lock().unwrap();

        let mut deleted_row = base_cached_row(42, 5);
        deleted_row.deleted = true;
        deleted_row.deleted_at = Some(1700000100);
        let mut media_row = base_cached_row(42, 50);
        media_row.media_path = Some("cached.jpg".into());
        let newer_row = base_cached_row(42, 100);
        crate::store::chats::save_messages(&mut conn, &[deleted_row, media_row, newer_row])
            .unwrap();

        let incoming = vec![
            base_cached_row(42, 51),
            base_cached_row(42, 50),
            base_cached_row(42, 49),
        ];
        super::persist_messages_around(&mut conn, &incoming).unwrap();

        let loaded = crate::store::chats::load_messages(&conn, 42, None, 20).unwrap();
        let ids: Vec<i32> = loaded.iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![100, 51, 50, 49, 5]);
        let row5 = loaded.iter().find(|r| r.id == 5).unwrap();
        assert!(row5.deleted);
        let row50 = loaded.iter().find(|r| r.id == 50).unwrap();
        assert_eq!(row50.media_path.as_deref(), Some("cached.jpg"));

        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod dialog_cursor_tests {
    use super::{load_dialogs_with_cursor, quote_previews};
    use crate::store::chats::{self as cache, DialogRow, MessageRow};
    use crate::tg::{DialogCursor, DialogCursorState, Telegram};

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-dialog-cursor-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_dialog(id: i64, title: &str) -> DialogRow {
        DialogRow {
            id,
            kind: "user".into(),
            title: title.into(),
            last_text: "hi".into(),
            last_date: 100 + id,
            last_outgoing: false,
            last_id: 1,
            last_sender_id: None,
            last_reply_to_id: None,
            last_reply_sender_id: None,
            unread: 0,
            unread_mark: false,
            pinned: false,
            server_pinned: false,
            server_pin_order: 0,
            local_pin_order: 0,
            archived: false,
            photo_id: None,
            read_outbox: 0,
            read_inbox_max_id: 0,
            unread_reactions: 0,
            muted: false,
            mute_until: 0,
            contact: true,
            bot: false,
            presence: None,
        }
    }

    fn init_cursor(
        tg: &Telegram,
        handles: &crate::tg::Handles,
        reset: bool,
    ) -> std::sync::Arc<tokio::sync::Mutex<DialogCursor>> {
        let client = handles.client.clone();
        tg.get_or_init_dialog_cursor(&handles.slot, handles.generation, reset, |dialog_gen| {
            DialogCursor {
                state: DialogCursorState::Active {
                    iter: Box::new(client.iter_dialogs()),
                    seen: Default::default(),
                    start_revs: None,
                    preserve_removed: false,
                    unlimited_pins: false,
                },
                loaded: 0,
                generation: dialog_gen,
            }
        })
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn empty_list_transitions_to_done_and_repeated_done_preserves_state() {
        let dir = temp_dir("empty-done");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let handles = tg.test_seed_connected_slot("111", 111).await;

        let cursor_arc = init_cursor(&tg, &handles, true);
        let page1 =
            load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
                Box::pin(async { Ok((Vec::new(), true)) })
            })
            .await
            .unwrap();
        assert!(page1.done);
        assert_eq!(page1.start, 0);
        assert!(page1.dialogs.is_empty());
        assert!(matches!(
            cursor_arc.lock().await.state,
            DialogCursorState::Done
        ));

        // Repeated call without reset returns Done immediately without calling fetch_page.
        let cursor_same = init_cursor(&tg, &handles, false);
        assert!(std::sync::Arc::ptr_eq(&cursor_arc, &cursor_same));
        let page2 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_same, |_, _| {
            Box::pin(async { panic!("Done cursor must not invoke fetch_page") })
        })
        .await
        .unwrap();
        assert!(page2.done);
        assert_eq!(page2.start, 0);
        assert_eq!(page2.resync_id, page1.resync_id);
        assert!(page2.dialogs.is_empty());

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn multipage_completion_frees_seen_and_repeated_done_keeps_rows() {
        let dir = temp_dir("multipage-done");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let handles = tg.test_seed_connected_slot("111", 111).await;

        let cursor_arc = init_cursor(&tg, &handles, true);
        let p1 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
            Box::pin(async {
                Ok((
                    vec![sample_dialog(1, "Alice"), sample_dialog(2, "Bob")],
                    false,
                ))
            })
        })
        .await
        .unwrap();
        assert!(!p1.done);
        assert_eq!(p1.start, 0);
        {
            let guard = cursor_arc.lock().await;
            assert_eq!(guard.loaded, 2);
            match &guard.state {
                DialogCursorState::Active { seen, .. } => assert_eq!(seen.len(), 2),
                DialogCursorState::Done => panic!("expected Active state after page 1"),
            }
        }

        let p2 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(3, "Carol")], true)) })
        })
        .await
        .unwrap();
        assert!(p2.done);
        assert_eq!(p2.start, 2);
        assert_eq!(p2.resync_id, p1.resync_id);
        assert!(
            matches!(cursor_arc.lock().await.state, DialogCursorState::Done),
            "completed cursor must drop DialogIter and seen HashSet"
        );

        // Repeated done call must NOT reconcile with empty seen or wipe rows.
        let p3 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
            Box::pin(async { panic!("Done cursor must not re-fetch") })
        })
        .await
        .unwrap();
        assert!(p3.done);
        assert_eq!(p3.start, 3);
        assert_eq!(p3.resync_id, p1.resync_id);
        assert!(p3.dialogs.is_empty());

        let persisted = super::with_db(&handles.db, |conn| cache::load_dialogs(conn)).unwrap();
        assert_eq!(
            persisted.len(),
            3,
            "existing rows must remain intact on repeated done"
        );

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn db_write_failure_forgets_cursor_so_reset_restarts_cleanly() {
        let dir = temp_dir("db-failure");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let handles = tg.test_seed_connected_slot("111", 111).await;

        let cursor_arc = init_cursor(&tg, &handles, true);
        // Break the `dialogs` table so save_dialogs_generation_page fails.
        handles
            .db
            .lock()
            .unwrap()
            .execute_batch("ALTER TABLE dialogs RENAME TO dialogs_broken;")
            .unwrap();

        let Err(err) = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc, |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(1, "Alice")], false)) })
        })
        .await
        else {
            panic!("DB failure must return error");
        };
        assert_eq!(err.code, "STORAGE");
        assert!(
            !tg.dialog_cursor.lock().unwrap().contains_key("111"),
            "DB write failure must forget the cursor"
        );

        // Restore table and start a fresh reset cursor.
        handles
            .db
            .lock()
            .unwrap()
            .execute_batch("ALTER TABLE dialogs_broken RENAME TO dialogs;")
            .unwrap();
        let fresh = init_cursor(&tg, &handles, true);
        let page = load_dialogs_with_cursor(&tg, &handles.db, "111", fresh, |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(1, "Alice")], true)) })
        })
        .await
        .unwrap();
        assert!(page.done);
        assert_eq!(page.start, 0);
        assert_eq!(page.dialogs.len(), 1);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn late_page_after_cursor_reset_is_superseded() {
        let dir = temp_dir("late-reset");
        let tg = std::sync::Arc::new(Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache"),
        ));
        let handles = std::sync::Arc::new(tg.test_seed_connected_slot("111", 111).await);

        let old_cursor = init_cursor(&tg, &handles, true);
        let tg_clone = std::sync::Arc::clone(&tg);
        let handles_clone = std::sync::Arc::clone(&handles);
        let Err(err) =
            load_dialogs_with_cursor(&tg, &handles.db, "111", old_cursor, move |_, _| {
                Box::pin(async move {
                    // Simulate a concurrent reset replacing the slot's cursor in the map.
                    let _new_cursor = init_cursor(&tg_clone, &handles_clone, true);
                    Ok((vec![sample_dialog(99, "Stale")], true))
                })
            })
            .await
        else {
            panic!("late page after reset must be superseded");
        };
        assert_eq!(err.code, "DIALOGS_SUPERSEDED");
        let persisted = super::with_db(&handles.db, |conn| cache::load_dialogs(conn)).unwrap();
        assert!(persisted.is_empty(), "superseded page must not write to DB");

        drop(handles);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn two_slots_keep_independent_dialog_cursors() {
        let dir = temp_dir("two-slots");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let h1 = tg.test_seed_connected_slot("111", 111).await;
        let h2 = tg.test_seed_connected_slot("222", 222).await;

        let c1 = init_cursor(&tg, &h1, true);
        let c2 = init_cursor(&tg, &h2, true);

        let p1 = load_dialogs_with_cursor(&tg, &h1.db, "111", c1.clone(), |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(1, "One")], true)) })
        })
        .await
        .unwrap();
        let p2 = load_dialogs_with_cursor(&tg, &h2.db, "222", c2.clone(), |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(2, "Two")], false)) })
        })
        .await
        .unwrap();

        assert!(p1.done);
        assert!(!p2.done);
        assert_ne!(p1.resync_id, p2.resync_id);
        assert!(matches!(c1.lock().await.state, DialogCursorState::Done));
        assert!(matches!(
            c2.lock().await.state,
            DialogCursorState::Active { .. }
        ));

        // Quote previews via chats::quote_previews on a seeded slot also works cleanly.
        {
            let mut conn = h1.db.lock().unwrap();
            cache::save_messages(
                &mut conn,
                &[MessageRow {
                    id: 10,
                    peer_id: 1,
                    sender_id: Some(111),
                    sender_name: "Alice".into(),
                    date: 1000,
                    text: "hello\nquote".into(),
                    kind: "text".into(),
                    outgoing: true,
                    edited: false,
                    edit_date: None,
                    image_w: 0,
                    image_h: 0,
                    file_name: String::new(),
                    file_size: 0,
                    playable: false,
                    duration: 0,
                    grouped_id: None,
                    reactions: Vec::new(),
                    reply_to_id: None,
                    entities: Vec::new(),
                    web: None,
                    deleted: false,
                    deleted_at: None,
                    media_path: None,
                    media_identity: None,
                    ephemeral: false,
                    stripped: None,
                    fwd_name: String::new(),
                    fwd_date: 0,
                    poll: None,
                    comments: false,
                    replies_count: 0,
                    invert_media: false,
                    forwards: 0,
                    inline_keyboard: None,
                    rich_content: None,
                    service: None,
                    media_spoiler: false,
                    todo: None,
                    export_protected: None,
                    topic_id: None,
                }],
            )
            .unwrap();
        }
        let empty = quote_previews(&tg, Some("111"), 1, Vec::new())
            .await
            .unwrap();
        assert!(empty.is_empty());
        let previews = quote_previews(&tg, Some("111"), 1, vec![10]).await.unwrap();
        assert_eq!(previews.len(), 1);
        assert_eq!(previews[0].text, "hello quote");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn empty_first_page_with_zero_revs_does_not_overwrite_start_revs_or_purge_live_dialog() {
        let dir = temp_dir("zero-rev-empty-page");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let handles = tg.test_seed_connected_slot("111", 111).await;

        // Seed dialogs at live_rev == 0 so dialog_live_revs() returns an empty map.
        {
            let mut conn = handles.db.lock().unwrap();
            cache::save_dialogs(
                &mut conn,
                0,
                &[
                    sample_dialog(1, "Alice"),
                    sample_dialog(2, "Bob"),
                    sample_dialog(3, "Carol"),
                ],
                false,
            )
            .unwrap();
            assert!(cache::dialog_live_revs(&conn).unwrap().is_empty());
        }

        let cursor_arc = init_cursor(&tg, &handles, true);
        // Page 1 at start == 0 commits 0 rows with done == false, leaving cursor.loaded == 0.
        let p1 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
            Box::pin(async { Ok((Vec::new(), false)) })
        })
        .await
        .unwrap();
        assert!(!p1.done);
        assert_eq!(p1.start, 0);
        {
            let guard = cursor_arc.lock().await;
            assert_eq!(guard.loaded, 0);
            match &guard.state {
                DialogCursorState::Active { start_revs, .. } => {
                    assert!(
                        matches!(start_revs, Some(map) if map.is_empty()),
                        "empty zero-rev snapshot must be recorded as Some(empty), not None"
                    );
                }
                DialogCursorState::Done => panic!("expected Active state after non-final page 1"),
            }
        }

        // Concurrent live update bumps peer 2 from live_rev 0 -> 1 before page 2 at start == 0.
        {
            let conn = handles.db.lock().unwrap();
            cache::bump_unread(&conn, 2, 1).unwrap();
            assert_eq!(cache::dialog_live_revs(&conn).unwrap().get(&2), Some(&1));
        }

        // Page 2 (still at start == 0) finishes with only peer 1; peer 2 must NOT be purged,
        // while untouched peer 3 (live_rev still 0) is purged normally.
        let p2 = load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
            Box::pin(async { Ok((vec![sample_dialog(1, "Alice")], true)) })
        })
        .await
        .unwrap();
        assert!(p2.done);

        let persisted = super::with_db(&handles.db, |conn| cache::load_dialogs(conn)).unwrap();
        let ids: Vec<i64> = persisted.iter().map(|d| d.id).collect();
        assert_eq!(
            ids,
            vec![1, 2],
            "live-mutated peer 2 must survive reconcile while untouched peer 3 is purged"
        );
        assert_eq!(persisted[1].unread, 1);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelled_first_page_at_start_zero_preserves_start_revs_across_retry_and_live_update()
    {
        let dir = temp_dir("zero-rev-cancel-retry");
        let tg = std::sync::Arc::new(Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache"),
        ));
        let handles = tg.test_seed_connected_slot("111", 111).await;

        {
            let mut conn = handles.db.lock().unwrap();
            cache::save_dialogs(
                &mut conn,
                0,
                &[
                    sample_dialog(1, "Alice"),
                    sample_dialog(2, "Bob"),
                    sample_dialog(3, "Carol"),
                ],
                false,
            )
            .unwrap();
            assert!(cache::dialog_live_revs(&conn).unwrap().is_empty());
        }

        let client = handles.client.clone();
        let cursor_arc = tg
            .get_or_init_dialog_cursor(&handles.slot, handles.generation, true, |dialog_gen| {
                DialogCursor {
                    state: DialogCursorState::Active {
                        iter: Box::new(client.iter_dialogs()),
                        seen: Default::default(),
                        start_revs: None,
                        preserve_removed: true,
                        unlimited_pins: false,
                    },
                    loaded: 0,
                    generation: dialog_gen,
                }
            })
            .unwrap();

        // Start page 1 at start == 0, wait until fetch_page is entered, then cancel/drop the task.
        let entered = std::sync::Arc::new(tokio::sync::Notify::new());
        let entered_task = std::sync::Arc::clone(&entered);
        let tg_task = std::sync::Arc::clone(&tg);
        let db_task = handles.db.clone();
        let cursor_task = cursor_arc.clone();
        let task = tokio::spawn(async move {
            load_dialogs_with_cursor(&tg_task, &db_task, "111", cursor_task, move |_, _| {
                Box::pin(async move {
                    entered_task.notify_one();
                    std::future::pending::<Result<(Vec<DialogRow>, bool), super::UiError>>().await
                })
            })
            .await
        });
        entered.notified().await;
        task.abort();
        let _ = task.await;

        // Cursor must already hold the pre-fetch start_revs = Some(empty).
        {
            let guard = cursor_arc.lock().await;
            assert_eq!(guard.loaded, 0);
            match &guard.state {
                DialogCursorState::Active { start_revs, .. } => {
                    assert!(
                        matches!(start_revs, Some(map) if map.is_empty()),
                        "start_revs must be captured before awaiting fetch_page"
                    );
                }
                DialogCursorState::Done => panic!("cancelled cursor must stay Active"),
            }
        }

        // Concurrent live update bumps peer 2 from live_rev 0 -> 1 before retry on the same cursor.
        {
            let conn = handles.db.lock().unwrap();
            cache::bump_unread(&conn, 2, 1).unwrap();
        }

        // Retry completes at start == 0 with only peer 1: peer 2 must remain live (not removed),
        // while untouched peer 3 becomes removed.
        let retried =
            load_dialogs_with_cursor(&tg, &handles.db, "111", cursor_arc.clone(), |_, _| {
                Box::pin(async { Ok((vec![sample_dialog(1, "Alice")], true)) })
            })
            .await
            .unwrap();
        assert!(retried.done);

        let all = super::with_db(&handles.db, |conn| cache::load_dialogs(conn)).unwrap();
        let removed = super::with_db(&handles.db, |conn| cache::load_removed(conn)).unwrap();
        let peer2 = all
            .iter()
            .find(|d| d.id == 2)
            .expect("peer 2 must remain in dialogs");
        assert!(
            !peer2.archived && peer2.unread == 1,
            "live-mutated peer 2 must stay live with its unread bump intact"
        );
        assert_eq!(
            removed.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![3],
            "only untouched missing peer 3 should be marked removed; live-mutated peer 2 must not"
        );

        drop(handles);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_inline_keyboard_parses_callback_url_and_copy() {
        use super::extract_inline_keyboard;
        use grammers_client::tl;

        let markup = tl::enums::ReplyMarkup::ReplyInlineMarkup(tl::types::ReplyInlineMarkup {
            force_reply: false,
            rows: vec![tl::enums::KeyboardInlineButtonRow::Row(
                tl::types::KeyboardInlineButtonRow {
                    buttons: vec![
                        tl::enums::KeyboardInlineButton::Button(tl::types::KeyboardInlineButton {
                            style: None,
                            text: "Tap".into(),
                            r#type: tl::enums::InlineButtonType::Callback(
                                tl::types::InlineButtonTypeCallback {
                                    requires_password: false,
                                    data: vec![1, 2, 3],
                                },
                            ),
                        }),
                        tl::enums::KeyboardInlineButton::Button(tl::types::KeyboardInlineButton {
                            style: None,
                            text: "Open".into(),
                            r#type: tl::enums::InlineButtonType::Url(
                                tl::types::InlineButtonTypeUrl {
                                    url: "https://example.com".into(),
                                },
                            ),
                        }),
                        tl::enums::KeyboardInlineButton::Button(tl::types::KeyboardInlineButton {
                            style: None,
                            text: "Copy".into(),
                            r#type: tl::enums::InlineButtonType::Copy(
                                tl::types::InlineButtonTypeCopy {
                                    copy_text: "ABC-123".into(),
                                },
                            ),
                        }),
                    ],
                },
            )],
        });
        let rows = extract_inline_keyboard(Some(&markup)).expect("inline rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0][0].kind, "callback");
        assert_eq!(rows[0][0].data.as_deref(), Some("AQID"));
        assert_eq!(rows[0][1].kind, "url");
        assert_eq!(rows[0][1].data.as_deref(), Some("https://example.com"));
        assert_eq!(rows[0][2].kind, "copy");
        assert_eq!(rows[0][2].data.as_deref(), Some("ABC-123"));
        assert!(extract_inline_keyboard(None).is_none());
    }

    #[test]
    fn preview_keys_separate_edits_within_one_second() {
        let first = super::preview_stem(-7, 42, Some((123, 1)));
        assert_eq!(super::preview_stem(-7, 42, None), "-7_42.preview");
        assert_eq!(first, "-7_42.preview.v123-1");
        assert_ne!(first, super::preview_stem(-7, 42, Some((123, 2))));
        assert_ne!(first, super::preview_stem(-7, 42, Some((124, 1))));
    }

    #[test]
    fn text_preview_reuses_the_read_buffer_and_ignores_partial_next_scalar() {
        let raw = b"abc\xf0\x9f\x8c".to_vec();
        let allocation = raw.as_ptr();
        let preview = super::decode_utf8_preview_bytes(raw, 3, 7, "txt").unwrap();
        assert_eq!(preview.text, "abc");
        assert_eq!(preview.text.as_ptr(), allocation);
        assert!(preview.truncated);
        let raw = vec![b'x'; super::MAX_TEXT_PREVIEW_READ_BYTES + 3];
        let allocation = raw.as_ptr();
        let preview = super::decode_utf8_preview_bytes(
            raw,
            super::MAX_TEXT_PREVIEW_READ_BYTES,
            super::MAX_TEXT_PREVIEW_FILE_BYTES,
            "txt",
        )
        .unwrap();
        assert_eq!(preview.text.len(), super::MAX_TEXT_PREVIEW_READ_BYTES);
        assert_eq!(preview.text.as_ptr(), allocation);
    }

    #[test]
    fn text_preview_rejects_malformed_scalar_cut_by_preview_limit() {
        for raw in [b"a\xc3!".as_slice(), b"a\xe2\x82", b"a\xf0\x9f\x8c!"] {
            let err = super::decode_utf8_preview_bytes(raw.to_vec(), 2, raw.len() as u64, "txt")
                .unwrap_err();
            assert_eq!(err.code, "PREVIEW_BINARY");
        }
        let split =
            super::decode_utf8_preview_bytes(b"a\xc3\xa9\xf0\x9f".to_vec(), 2, 7, "txt").unwrap();
        assert_eq!(split.text, "a");
        let raw = "a🌍!".as_bytes();
        for limit in 2..=4 {
            let preview =
                super::decode_utf8_preview_bytes(raw.to_vec(), limit, raw.len() as u64, "txt")
                    .unwrap();
            assert_eq!(preview.text, "a");
            assert!(preview.truncated);
        }
    }

    #[test]
    fn text_preview_decoder_validates_utf8_truncation_and_binaries() {
        assert_eq!(
            super::preview_extension_allowed("main.RS").as_deref(),
            Some("rs")
        );
        assert!(super::preview_extension_allowed("archive.zip").is_none());

        // Split right inside a 2-byte UTF-8 sequence ("Привет") at max_bytes=3
        let raw = "Привет мир".as_bytes();
        let ok =
            super::decode_utf8_preview_bytes(raw.to_vec(), 3, raw.len() as u64, "txt").unwrap();
        assert!(ok.truncated);
        assert_eq!(ok.text, "П");

        let bin_err =
            super::decode_utf8_preview_bytes(b"ELF\0data".to_vec(), 16, 8, "txt").unwrap_err();
        assert_eq!(bin_err.code, "PREVIEW_BINARY");

        let bad_utf8 =
            super::decode_utf8_preview_bytes(vec![0xff, 0xfe, 0x41], 16, 3, "txt").unwrap_err();
        assert_eq!(bad_utf8.code, "PREVIEW_BINARY");
    }

    #[test]
    fn schedule_date_requires_minimum_lead_time_so_telegram_does_not_deliver_immediately() {
        let now = 1_700_000_000_i64;
        assert_eq!(super::validate_schedule_date_at(None, now).unwrap(), None);
        assert_eq!(
            super::validate_schedule_date_at(Some(0), now).unwrap(),
            None
        );

        for too_soon in [
            (now - 5) as i32,
            now as i32,
            (now + 9) as i32,
            (now + 14) as i32,
        ] {
            let err = super::validate_schedule_date_at(Some(too_soon), now).unwrap_err();
            assert_eq!(err.code, "SCHEDULE_TOO_SOON");
        }

        assert_eq!(
            super::validate_schedule_date_at(Some((now + 15) as i32), now).unwrap(),
            Some((now + 15) as i32)
        );
        assert_eq!(
            super::validate_schedule_date_at(Some((now + 3600) as i32), now).unwrap(),
            Some((now + 3600) as i32)
        );
        assert!(super::validate_schedule_date_at(Some(-1), now).is_err());
    }

    #[test]
    fn prepare_plain_text_preserves_markdown_punctuation_verbatim() {
        let payload = "#project_alpha_preset test\n{\"note\":\"**важно** __keep__ `raw`\"}";
        let (plain, entities) = super::prepare_plain_text(payload).unwrap();
        assert_eq!(plain, payload);
        assert!(entities.is_empty());
    }

    #[test]
    fn text_file_preview_serializes_total_bytes_in_camel_case() {
        let preview = super::TextFilePreview {
            text: "hi".into(),
            truncated: false,
            total_bytes: 42,
            ext: "txt".into(),
        };
        let json = serde_json::to_value(&preview).unwrap();
        assert_eq!(json.get("totalBytes").and_then(|v| v.as_u64()), Some(42));
        assert!(json.get("total_bytes").is_none());
    }

    #[test]
    fn export_reservation_fits_after_collision() {
        for device in ["Com¹", "COM²", "com³", "lPt¹", "LPT²", "lpt³"] {
            assert!(super::is_windows_reserved(&format!("{device}.tar.gz")));
        }
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-export-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        std::fs::create_dir(&dir).unwrap();
        let name = format!("{}.txt", "a".repeat(251));
        let (first, _) = super::reserve_path(&dir, &name).unwrap();
        let (second, partial) = super::reserve_path(&dir, &name).unwrap();
        assert_ne!(first, second);
        assert!(
            second
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with(" (1).txt")
        );
        assert!(super::utf16_units(partial.file_name().unwrap().to_str().unwrap()) <= 255);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wave5_raw_service_discussion_root_and_replies_cursor() {
        use grammers_client::tl;
        // #059: Message::Service converts cleanly in raw_message_row.
        let svc = tl::enums::Message::Service(tl::types::MessageService {
            out: true,
            mentioned: false,
            media_unread: false,
            reactions_are_possible: false,
            silent: false,
            post: false,
            legacy: false,
            id: 44,
            from_id: Some(tl::enums::Peer::User(tl::types::PeerUser { user_id: 7 })),
            peer_id: tl::enums::Peer::Chat(tl::types::PeerChat { chat_id: 99 }),
            saved_peer_id: None,
            reply_to: None,
            date: 1_700_000_000,
            action: tl::enums::MessageAction::PinMessage,
            reactions: None,
            ttl_period: None,
        });
        let row = super::raw_message_row(&svc, -99, &std::collections::HashMap::new())
            .expect("service message must be retained in raw_message_row");
        assert_eq!(row.id, 44);
        assert_eq!(row.kind, "service");
        assert!(row.text.contains("закрепили сообщение"));

        // #066: Discussion root is picked from the END (oldest), preferring linked discussion peer.
        let make_raw = |id: i32, chan_id: i64| {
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
                id,
                from_id: None,
                from_boosts_applied: None,
                peer_id: tl::enums::Peer::Channel(tl::types::PeerChannel {
                    channel_id: chan_id,
                }),
                saved_peer_id: None,
                fwd_from: None,
                via_bot_id: None,
                via_business_bot_id: None,
                reply_to: None,
                date: 100,
                message: format!("m{id}"),
                media: None,
                reply_markup: None,
                entities: None,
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
                from_rank: None,
                guestchat_via_from: None,
            })
        };
        let disc_msgs = vec![make_raw(500, 200), make_raw(100, 200)];
        let (_, root, dpid) = super::pick_discussion_root(&disc_msgs, -1_000_000_000_100).unwrap();
        assert_eq!(
            root.id, 100,
            "oldest message at end of vector is discussion root"
        );
        assert_eq!(dpid, -1_000_000_000_200);

        // #069: Raw cursor uses ALL TL variants including Empty so filtered pages still advance.
        let slice_msgs = vec![
            tl::enums::Message::Empty(tl::types::MessageEmpty {
                id: 15,
                peer_id: None,
            }),
            svc,
        ];
        let (next, has_more) = super::compute_replies_cursor(&slice_msgs, Some(50), 100, false);
        assert_eq!(next, Some(15));
        assert!(has_more);
        let (term_next, term_more) = super::compute_replies_cursor(&slice_msgs, None, 2, true);
        assert_eq!(term_next, None);
        assert!(!term_more);
    }

    #[test]
    fn preview_extension_allows_dotfiles_and_rejects_binaries() {
        assert_eq!(
            super::preview_extension_allowed(".env").as_deref(),
            Some("env")
        );
        assert_eq!(
            super::preview_extension_allowed(".env.local").as_deref(),
            Some("env")
        );
        assert_eq!(
            super::preview_extension_allowed(".gitignore").as_deref(),
            Some("gitignore")
        );
        assert_eq!(
            super::preview_extension_allowed(".editorconfig").as_deref(),
            Some("editorconfig")
        );
        assert_eq!(
            super::preview_extension_allowed("config.toml").as_deref(),
            Some("toml")
        );
        assert_eq!(super::preview_extension_allowed("image.png"), None);
        assert_eq!(super::preview_extension_allowed("archive.bin"), None);
    }

    #[test]
    fn cap_file_name_enforces_utf8_byte_and_utf16_limits_for_cyrillic() {
        let long_cyrillic = format!("{}.pdf", "Ж".repeat(140));
        let capped = super::cap_file_name(&long_cyrillic, 255 - ".oxipart".len());
        assert!(capped.ends_with(".pdf"));
        assert!(
            capped.len() + ".oxipart".len() <= 255,
            "UTF-8 byte length with .oxipart must stay <= 255, got {}",
            capped.len() + ".oxipart".len()
        );
        assert!(super::utf16_units(&capped) + ".oxipart".len() <= 255);
    }

    #[test]
    fn publish_preserved_file_no_clobber_preserves_existing_destination_and_tracks_creation() {
        let dir =
            std::env::temp_dir().join(format!("alpha-preserve-noclobber-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let target = dir.join("preserved.jpg");
        let partial1 = dir.join("partial1.tmp");
        std::fs::write(&target, b"original-bytes").unwrap();
        std::fs::write(&partial1, b"replacement-bytes").unwrap();

        let created_existing = super::media_copy::publish_noclobber(&partial1, &target).unwrap();
        assert!(!created_existing);
        assert_eq!(std::fs::read(&target).unwrap(), b"original-bytes");
        assert!(!partial1.exists());

        let empty = dir.join("empty.jpg");
        let complete = dir.join("complete.part");
        std::fs::write(&empty, []).unwrap();
        std::fs::write(&complete, b"downloaded").unwrap();
        assert!(
            super::media_copy::publish_noclobber(&complete, &empty).is_err(),
            "an empty previous target must never count as a preserved TTL copy"
        );
        assert_eq!(std::fs::metadata(&empty).unwrap().len(), 0);

        let fresh_target = dir.join("fresh.jpg");
        let partial2 = dir.join("partial2.tmp");
        std::fs::write(&partial2, b"fresh-bytes").unwrap();
        let created_fresh = super::media_copy::publish_noclobber(&partial2, &fresh_target).unwrap();
        assert!(created_fresh);
        assert_eq!(std::fs::read(&fresh_target).unwrap(), b"fresh-bytes");
        assert!(!partial2.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn profile_counters_identify_the_returned_filter_and_match_the_page_kind() {
        use grammers_client::tl::enums::MessagesFilter as F;
        for (filter, kind) in [
            (F::InputMessagesFilterGif, "gif"),
            (F::InputMessagesFilterRoundVoice, "voice"),
            (F::InputMessagesFilterPhotoVideo, "media"),
        ] {
            let count = super::media_counter(&filter, 5).unwrap();
            assert_eq!((count.kind, count.count), (kind, 5));
            assert!(super::media_counter(&filter, 0).is_none());
        }
        assert!(super::media_counter(&F::InputMessagesFilterVoice, 1).is_none());
    }

    #[test]
    fn shared_media_omits_stripped_for_non_media_kinds_and_preserves_media_and_pinned() {
        for kind in ["file", "link", "voice", "audio"] {
            let mut row = super::read_outbox_tests::base_cached_row(-1001, 42);
            row.stripped = Some("data:image/jpeg;base64,abc".into());
            row.export_protected = Some(true);
            row.ephemeral = true;
            super::apply_shared_media_stripped_policy(kind, &mut row);
            assert_eq!(row.stripped, None, "kind={kind} should omit stripped");
            assert_eq!(row.export_protected, Some(true));
            assert!(row.ephemeral);
        }
        for kind in ["media", "gif", "pinned"] {
            let mut row = super::read_outbox_tests::base_cached_row(-1001, 42);
            row.stripped = Some("data:image/jpeg;base64,abc".into());
            super::apply_shared_media_stripped_policy(kind, &mut row);
            assert_eq!(
                row.stripped.as_deref(),
                Some("data:image/jpeg;base64,abc"),
                "kind={kind} must preserve stripped"
            );
        }
    }

    #[test]
    fn effective_mute_until_handles_silent_and_global_defaults() {
        use grammers_client::tl;
        let make_settings = |silent: Option<bool>, mute_until: Option<i32>| {
            tl::enums::PeerNotifySettings::Settings(tl::types::PeerNotifySettings {
                show_previews: None,
                silent,
                mute_until,
                ios_sound: None,
                android_sound: None,
                other_sound: None,
                stories_muted: None,
                stories_hide_sender: None,
                stories_ios_sound: None,
                stories_android_sound: None,
                stories_other_sound: None,
            })
        };
        let defaults = crate::store::chats::DefaultNotifyMutes {
            users: 0,
            chats: 2_000_000_000,
            broadcasts: 2_100_000_000,
        };

        // Explicit silent: Some(true) mutes even when mute_until is absent.
        let silent_only = make_settings(Some(true), None);
        assert_eq!(super::mute_until_ts(&silent_only), i32::MAX as i64);
        assert_eq!(super::effective_mute_until(&silent_only, "user", defaults), i32::MAX as i64);

        // Empty per-chat settings inherit account-wide default for that peer kind.
        let inherit = make_settings(None, None);
        assert_eq!(super::effective_mute_until(&inherit, "group", defaults), 2_000_000_000);
        assert_eq!(super::effective_mute_until(&inherit, "channel", defaults), 2_100_000_000);
        assert_eq!(super::effective_mute_until(&inherit, "user", defaults), 0);

        // Explicit per-chat unmute (mute_until: Some(0)) MUST NOT be overridden by global mute.
        let explicit_unmute = make_settings(None, Some(0));
        assert_eq!(super::effective_mute_until(&explicit_unmute, "group", defaults), 0);
        assert_eq!(super::effective_mute_until(&explicit_unmute, "channel", defaults), 0);

        // Explicit silent: Some(false) without mute_until also stays unmuted.
        let explicit_not_silent = make_settings(Some(false), None);
        assert_eq!(super::effective_mute_until(&explicit_not_silent, "group", defaults), 0);
    }

    #[test]
    fn pdf_size_caps_check_boundary_values() {
        let max = 1024u64;
        assert!(super::check_pdf_metadata_size(None, max).is_ok());
        assert!(super::check_pdf_metadata_size(Some(max - 1), max).is_ok());
        assert!(super::check_pdf_metadata_size(Some(max), max).is_ok());
        let over = super::check_pdf_metadata_size(Some(max + 1), max).unwrap_err();
        assert_eq!(over.code, "PDF_TOO_LARGE");

        assert_eq!(super::check_pdf_stream_size(max - 1, 0, max).unwrap(), max - 1);
        assert_eq!(super::check_pdf_stream_size(max - 1, 1, max).unwrap(), max);
        let stream_over = super::check_pdf_stream_size(max, 1, max).unwrap_err();
        assert_eq!(stream_over.code, "PDF_TOO_LARGE");
        let overflow = super::check_pdf_stream_size(u64::MAX, 1, max).unwrap_err();
        assert_eq!(overflow.code, "PDF_TOO_LARGE");
    }

    #[test]
    fn pdf_cached_hit_checks_cancel_before_returning_cached_path() {
        let handle = super::register_save_cancel("save-test-cached-pdf-hit");
        assert!(super::check_pdf_cache_hit(Some(100), 100, Some(&handle)).is_ok());
        assert!(super::cancel_save_token("save-test-cached-pdf-hit"));
        assert_eq!(
            super::check_pdf_cache_hit(Some(100), 100, Some(&handle))
                .unwrap_err()
                .code,
            "CANCELLED"
        );
        super::finish_save_cancel("save-test-cached-pdf-hit");
    }

    #[test]
    fn cached_pdf_header_probe_accepts_header_in_prefix_and_rejects_corruption() {
        let dir = std::env::temp_dir().join(format!("project-alpha-pdf-probe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let valid = dir.join("valid.pdf");
        let invalid = dir.join("invalid.pdf");
        std::fs::write(&valid, b"\x00\x00 %PDF-1.7\nrest").unwrap();
        std::fs::write(&invalid, b"not a PDF, but small enough").unwrap();
        assert!(super::cached_pdf_has_header(&valid));
        assert!(!super::cached_pdf_has_header(&invalid));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancellable_save_cleans_partial_and_ignores_post_completion_cancel() {
        let dir = std::env::temp_dir().join(format!("oxigram-save-cancel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("src.bin");
        let partial = dir.join("out.bin.part");
        let target = dir.join("out.bin");
        std::fs::write(&source, vec![7u8; 128 * 1024]).unwrap();

        // 1) Cancel before start.
        let tok1 = "save-test-before-start";
        let h1 = super::register_save_cancel(tok1);
        assert!(super::cancel_save_token(tok1));
        let err = super::copy_file_cancellable(&source, &partial, Some(&h1)).unwrap_err();
        assert_eq!(err.code, "CANCELLED");
        assert!(!partial.exists());
        assert!(!target.exists());
        super::finish_save_cancel(tok1);

        // 2) Cancel before final publish rename removes `.part` and never creates target.
        let tok2 = "save-test-before-rename";
        let h2 = super::register_save_cancel(tok2);
        super::copy_file_cancellable(&source, &partial, Some(&h2)).unwrap();
        assert!(partial.exists());
        assert!(super::cancel_save_token(tok2));
        let err = super::publish_export_cancellable(&partial, &target, Some(&h2)).unwrap_err();
        assert_eq!(err.code, "CANCELLED");
        assert!(!partial.exists());
        assert!(!target.exists());
        super::finish_save_cancel(tok2);

        // 3) Complete save, then cancel after completion -> no-op, target stays intact.
        let tok3 = "save-test-after-done";
        let h3 = super::register_save_cancel(tok3);
        super::copy_file_cancellable(&source, &partial, Some(&h3)).unwrap();
        super::publish_export_cancellable(&partial, &target, Some(&h3)).unwrap();
        super::finish_save_cancel(tok3);
        assert!(!super::cancel_save_token(tok3));
        assert!(target.exists());

        // 4) Cancellation IPC can beat the save IPC to the backend. The
        // tombstone must make the later registration start cancelled.
        let tok4 = "save-test-cancel-before-register";
        assert!(super::cancel_save_token(tok4));
        let h4 = super::register_save_cancel(tok4);
        assert!(h4.is_cancelled());
        let err = super::copy_file_cancellable(&source, &partial, Some(&h4)).unwrap_err();
        assert_eq!(err.code, "CANCELLED");
        assert!(!partial.exists());
        super::finish_save_cancel(tok4);
        assert!(super::cancel_save_token(tok4));

        // 5) A PDF cache promotion is not terminal until the command has
        // materialized its bounded bytes for IPC. Uncancelled reads complete;
        // cancellation during the following read still wins.
        let pdf_partial = dir.join("pdf.bin.part");
        let pdf_cache = dir.join("pdf.bin");
        let h5 = super::register_save_cancel("save-test-pdf-read");
        std::fs::write(&pdf_partial, b"%PDF-1.4\n").unwrap();
        h5.publish_for_read(&pdf_partial, &pdf_cache).unwrap();
        assert!(!h5.is_cancelled());
        assert!(h5.complete());
        assert!(!super::cancel_save_token("save-test-pdf-read"));
        super::finish_save_cancel("save-test-pdf-read");

        let h6 = super::register_save_cancel("save-test-pdf-cancel-during-read");
        assert!(super::cancel_save_token("save-test-pdf-cancel-during-read"));
        assert!(!h6.complete());
        super::finish_save_cancel("save-test-pdf-cancel-during-read");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
