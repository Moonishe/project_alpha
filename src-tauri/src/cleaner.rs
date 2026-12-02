//! Self-message cleaner: counts and purges the signed-in user's own messages
//! in a chat in bounded batches with flood-wait handling and cancellation.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::Duration;

use grammers_client::InvocationError;
use grammers_client::tl;
use grammers_session::types::{PeerKind, PeerRef};
use serde::Serialize;
use tauri::ipc::Channel;

use crate::actions::handles_for_action;
use crate::chats::{resolve_peer, with_db};
use crate::error::UiError;
use crate::store::chats as cache;
use crate::tg::{Handles, Telegram};

const BATCH_SIZE: i32 = 100;
const BATCH_PACE: Duration = Duration::from_millis(300);
const MAX_FLOOD_SLEEP_SECS: u32 = 120;

static ACTIVE_CANCELS: LazyLock<StdMutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

struct ActiveRunGuard {
    key: String,
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = ACTIVE_CANCELS.lock() {
            guard.remove(&self.key);
        }
    }
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CleanerProgress {
    pub peer_id: i64,
    pub scanned: u32,
    pub deleted: u32,
    pub total: u32,
    pub done: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

/// Requests cancellation of any active `cleaner_purge_own` runs.
pub fn cleaner_cancel() {
    if let Ok(guard) = ACTIVE_CANCELS.lock() {
        for flag in guard.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

fn search_request(peer: &PeerRef, offset_id: i32, limit: i32) -> tl::functions::messages::Search {
    tl::functions::messages::Search {
        peer: peer.into(),
        q: String::new(),
        from_id: Some(tl::enums::InputPeer::PeerSelf),
        saved_peer_id: None,
        saved_reaction: None,
        top_msg_id: None,
        filter: tl::enums::MessagesFilter::InputMessagesFilterEmpty,
        min_date: 0,
        max_date: 0,
        offset_id,
        add_offset: 0,
        limit,
        max_id: 0,
        min_id: 0,
        hash: 0,
    }
}

fn extract_messages_and_total(
    response: tl::enums::messages::Messages,
) -> (Vec<tl::enums::Message>, u32) {
    match response {
        tl::enums::messages::Messages::Messages(m) => {
            let total = m.messages.len() as u32;
            (m.messages, total)
        }
        tl::enums::messages::Messages::Slice(m) => {
            let total = u32::try_from(m.count).unwrap_or(0);
            (m.messages, total)
        }
        tl::enums::messages::Messages::ChannelMessages(m) => {
            let total = u32::try_from(m.count).unwrap_or(0);
            (m.messages, total)
        }
        tl::enums::messages::Messages::NotModified(_) => (Vec::new(), 0),
    }
}

fn flood_wait_seconds(err: &InvocationError) -> Option<u32> {
    if let InvocationError::Rpc(rpc) = err {
        if matches!(
            rpc.name.as_str(),
            "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" | "SLOWMODE_WAIT"
        ) {
            return Some(rpc.value.unwrap_or(5));
        }
    }
    let text = err.to_string();
    for prefix in ["FLOOD_WAIT_", "FLOOD_PREMIUM_WAIT_", "SLOWMODE_WAIT_"] {
        if let Some(pos) = text.find(prefix) {
            let tail = &text[pos + prefix.len()..];
            let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(secs) = digits.parse::<u32>() {
                return Some(secs);
            }
        }
    }
    None
}

async fn sleep_cancellable(duration: Duration, cancel: &AtomicBool) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        tokio::time::sleep(remaining.min(Duration::from_millis(200))).await;
    }
    !cancel.load(Ordering::SeqCst)
}

async fn invoke_with_flood_retry<R>(
    handles: &Handles,
    request: &R,
    cancel: &AtomicBool,
) -> Result<R::Return, InvocationError>
where
    R: grammers_client::tl::RemoteCall,
{
    let mut attempts = 0u8;
    loop {
        match handles.client.invoke(request).await {
            Ok(res) => return Ok(res),
            Err(err) => {
                if let Some(wait_secs) = flood_wait_seconds(&err) {
                    if wait_secs <= MAX_FLOOD_SLEEP_SECS && attempts < 4 {
                        attempts += 1;
                        let wait = Duration::from_secs(u64::from(wait_secs) + 1);
                        if !sleep_cancellable(wait, cancel).await {
                            return Err(err);
                        }
                        continue;
                    }
                }
                return Err(err);
            }
        }
    }
}

/// Counts the signed-in user's own messages in `peer_id`.
pub async fn cleaner_count_own(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<u32, UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    let req = search_request(&peer, 0, 1);
    let response = handles.client.invoke(&req).await?;
    let (_, total) = extract_messages_and_total(response);
    Ok(total)
}

/// Scans and deletes the signed-in user's own messages in `peer_id` in
/// batches of 100 with 300 ms pacing and progress updates.
pub async fn cleaner_purge_own(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    revoke: bool,
    on_progress: Channel<CleanerProgress>,
) -> Result<(), UiError> {
    let handles = handles_for_action(tg, slot).await?;
    let slot_key = handles.slot.clone();
    let cancel_flag = {
        let mut guard = ACTIVE_CANCELS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.contains_key(&slot_key) {
            return Err(UiError::new(
                "CLEANER_BUSY",
                "message cleaner is already running",
            ));
        }
        let flag = Arc::new(AtomicBool::new(false));
        guard.insert(slot_key.clone(), Arc::clone(&flag));
        flag
    };
    let _run_guard = ActiveRunGuard { key: slot_key };

    let peer = resolve_peer(&handles, peer_id).await?;

    let mut offset_id = 0i32;
    let mut scanned = 0u32;
    let mut deleted = 0u32;
    let mut total = 0u32;

    let emit = |scanned: u32,
                deleted: u32,
                total: u32,
                done: bool,
                cancelled: bool,
                error: Option<String>|
     -> bool {
        on_progress
            .send(CleanerProgress {
                peer_id,
                scanned,
                deleted,
                total,
                done,
                cancelled,
                error,
            })
            .is_ok()
    };

    let should_stop = || {
        cancel_flag.load(Ordering::SeqCst)
            || !tg.slot_is_current(&handles.slot, handles.generation)
    };

    loop {
        if should_stop() {
            let _ = emit(scanned, deleted, total, true, true, None);
            return Ok(());
        }

        let req = search_request(&peer, offset_id, BATCH_SIZE);
        let response = match invoke_with_flood_retry(&handles, &req, &cancel_flag).await {
            Ok(res) => res,
            Err(err) => {
                if should_stop() {
                    let _ = emit(scanned, deleted, total, true, true, None);
                    return Ok(());
                }
                let ui_err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(ui_err.message.clone()));
                return Err(ui_err);
            }
        };

        let (messages, reported_total) = extract_messages_and_total(response);
        if total == 0 {
            total = reported_total;
        } else {
            total = total.max(reported_total);
        }

        if messages.is_empty() {
            let _ = emit(scanned, deleted, total, true, false, None);
            return Ok(());
        }

        let mut min_id_seen = i32::MAX;
        let mut batch_ids = Vec::with_capacity(messages.len());
        for msg in &messages {
            match msg {
                tl::enums::Message::Message(m) => {
                    min_id_seen = min_id_seen.min(m.id);
                    if m.out {
                        batch_ids.push(m.id);
                    }
                }
                tl::enums::Message::Service(m) => {
                    min_id_seen = min_id_seen.min(m.id);
                    if m.out {
                        batch_ids.push(m.id);
                    }
                }
                tl::enums::Message::Empty(m) => {
                    min_id_seen = min_id_seen.min(m.id);
                }
            }
        }

        scanned = scanned.saturating_add(messages.len() as u32);
        if min_id_seen == i32::MAX || (offset_id > 0 && min_id_seen >= offset_id) {
            let _ = emit(scanned, deleted, total, true, false, None);
            return Ok(());
        }
        offset_id = min_id_seen;

        if !batch_ids.is_empty() {
            if should_stop() {
                let _ = emit(scanned, deleted, total, true, true, None);
                return Ok(());
            }

            let del_res: Result<(), InvocationError> = if peer.id.kind() == PeerKind::Channel {
                let mut attempts = 0u8;
                loop {
                    match handles.client.delete_messages(peer, &batch_ids).await {
                        Ok(_) => break Ok(()),
                        Err(err) => {
                            if let Some(wait_secs) = flood_wait_seconds(&err) {
                                if wait_secs <= MAX_FLOOD_SLEEP_SECS && attempts < 4 {
                                    attempts += 1;
                                    if !sleep_cancellable(
                                        Duration::from_secs(u64::from(wait_secs) + 1),
                                        &cancel_flag,
                                    )
                                    .await
                                    {
                                        break Err(err);
                                    }
                                    continue;
                                }
                            }
                            break Err(err);
                        }
                    }
                }
            } else {
                let del_req = tl::functions::messages::DeleteMessages {
                    revoke,
                    id: batch_ids.clone(),
                };
                invoke_with_flood_retry(&handles, &del_req, &cancel_flag)
                    .await
                    .map(|_| ())
            };

            if let Err(err) = del_res {
                if should_stop() {
                    let _ = emit(scanned, deleted, total, true, true, None);
                    return Ok(());
                }
                let ui_err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(ui_err.message.clone()));
                return Err(ui_err);
            }

            deleted = deleted.saturating_add(batch_ids.len() as u32);
            let save_deleted = tg.settings.privacy_for(&handles.slot).save_deleted;
            let _ = with_db(&handles.db, |conn| {
                cache::delete_messages(conn, save_deleted, Some(peer_id), &batch_ids)?;
                crate::actions::refresh_deleted_dialog_preview(conn, peer_id, &batch_ids)
            });
            handles.ui.send(vec![crate::updates::UiEvent::Deleted {
                peer_id: Some(peer_id),
                ids: batch_ids,
            }]);
        }

        if !emit(scanned, deleted, total, false, false, None) {
            return Ok(());
        }

        if offset_id <= 1 {
            let _ = emit(scanned, deleted, total, true, false, None);
            return Ok(());
        }

        if !sleep_cancellable(BATCH_PACE, &cancel_flag).await
            || !tg.slot_is_current(&handles.slot, handles.generation)
        {
            let _ = emit(scanned, deleted, total, true, true, None);
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::flood_wait_seconds;
    use grammers_client::InvocationError;

    #[test]
    fn flood_wait_parses_text_fallback() {
        let err = InvocationError::Dropped("FLOOD_WAIT_42");
        assert_eq!(flood_wait_seconds(&err), Some(42));
    }
}
