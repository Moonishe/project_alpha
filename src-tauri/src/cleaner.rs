//! Self-message cleaner: counts and purges the signed-in user's own messages
//! in a chat in bounded batches with flood-wait handling and cancellation.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex as StdMutex};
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
use crate::tg::Telegram;
use tokio::sync::watch;

const BATCH_SIZE: i32 = 100;
const BATCH_PACE: Duration = Duration::from_millis(300);
const MAX_FLOOD_SLEEP_SECS: u32 = 120;

struct ActiveRun {
    slot: Option<String>,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
struct CleanerRegistry {
    next_id: u64,
    runs: HashMap<u64, ActiveRun>,
}

impl CleanerRegistry {
    fn register(&mut self, slot: Option<&str>) -> Result<(u64, watch::Receiver<bool>), UiError> {
        if let Some(slot) = slot {
            if self.runs.values().any(|run| run.slot.as_deref() == Some(slot)) {
                return Err(UiError::new(
                    "CLEANER_BUSY",
                    "message cleaner is already running",
                ));
            }
        }
        self.next_id = self.next_id.wrapping_add(1);
        let id = self.next_id;
        let (tx, rx) = watch::channel(false);
        self.runs.insert(
            id,
            ActiveRun {
                slot: slot.map(str::to_owned),
                cancel: tx,
            },
        );
        Ok((id, rx))
    }

    fn bind_slot(&mut self, id: u64, slot: &str) -> Result<bool, UiError> {
        if self
            .runs
            .iter()
            .any(|(&other_id, run)| other_id != id && run.slot.as_deref() == Some(slot))
        {
            return Err(UiError::new(
                "CLEANER_BUSY",
                "message cleaner is already running",
            ));
        }
        let Some(run) = self.runs.get_mut(&id) else {
            return Ok(true);
        };
        run.slot = Some(slot.to_owned());
        Ok(*run.cancel.borrow())
    }

    fn cancel_all(&self) {
        for run in self.runs.values() {
            let _ = run.cancel.send(true);
        }
    }

    fn cancel_slot(&self, slot: Option<&str>) {
        match slot {
            None => self.cancel_all(),
            Some(target) => {
                for run in self.runs.values() {
                    if run.slot.as_deref() == Some(target) || run.slot.is_none() {
                        let _ = run.cancel.send(true);
                    }
                }
            }
        }
    }

    fn remove(&mut self, id: u64) {
        self.runs.remove(&id);
    }
}

static ACTIVE_RUNS: LazyLock<StdMutex<CleanerRegistry>> =
    LazyLock::new(|| StdMutex::new(CleanerRegistry::default()));

struct ActiveRunGuard {
    id: u64,
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        let mut guard = ACTIVE_RUNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(self.id);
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

/// Requests cancellation of active `cleaner_purge_own` runs for `slot`
/// (or all slots when `slot` is `None`).
pub fn cleaner_cancel(slot: Option<&str>) {
    let guard = ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.cancel_slot(slot);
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
            // MTProto: messages.search returns plain `messages.messages` only when
            // the page is the complete result set; truncated results return `Slice`.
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

async fn wait_unless_cancelled<F: std::future::Future>(
    cancel: &mut watch::Receiver<bool>,
    work: F,
) -> Option<F::Output> {
    if *cancel.borrow() {
        return None;
    }
    tokio::pin!(work);
    tokio::select! {
        biased;
        _ = cancel.changed() => None,
        result = &mut work => Some(result),
    }
}

fn validate_purge_options(kind: PeerKind, revoke: bool) -> Result<(), UiError> {
    if !revoke && kind == PeerKind::Channel {
        return Err(UiError::new(
            "CLEANER_LOCAL_DELETE_UNSUPPORTED",
            "Channel messages cannot be deleted only for you.",
        ));
    }
    Ok(())
}

async fn while_current<F: std::future::Future>(
    cancel: &mut watch::Receiver<bool>,
    is_current: &impl Fn() -> bool,
    work: F,
) -> Option<F::Output> {
    tokio::pin!(work);
    loop {
        if *cancel.borrow() || !is_current() {
            return None;
        }
        tokio::select! {
            biased;
            _ = cancel.changed() => return None,
            _ = tokio::time::sleep(Duration::from_millis(200)) => continue,
            result = &mut work => return Some(result),
        }
    }
}

async fn invoke_with_flood_retry<T, F: std::future::Future<Output = Result<T, InvocationError>>>(
    cancel: &mut watch::Receiver<bool>,
    is_current: &impl Fn() -> bool,
    mut invoke: impl FnMut() -> F,
) -> Option<Result<T, InvocationError>> {
    let mut attempts = 0u8;
    loop {
        match while_current(cancel, is_current, invoke()).await? {
            Err(err) => {
                let Some(secs) = flood_wait_seconds(&err) else {
                    return Some(Err(err));
                };
                if secs > MAX_FLOOD_SLEEP_SECS || attempts >= 4 {
                    return Some(Err(err));
                }
                attempts += 1;
                let wait = Duration::from_secs(u64::from(secs) + 1);
                while_current(cancel, is_current, tokio::time::sleep(wait)).await?;
            }
            ok => return Some(ok),
        }
    }
}

async fn invoke_commit_with_flood_retry<
    T,
    F: std::future::Future<Output = Result<T, InvocationError>>,
>(
    cancel: &mut watch::Receiver<bool>,
    is_current: &impl Fn() -> bool,
    mut invoke: impl FnMut() -> F,
) -> Option<Result<T, InvocationError>> {
    let mut attempts = 0u8;
    loop {
        if *cancel.borrow() || !is_current() {
            return None;
        }
        let outcome = match tokio::time::timeout(Duration::from_secs(60), invoke()).await {
            Ok(res) => res,
            Err(_) => return Some(Err(InvocationError::Dropped("delete RPC timed out"))),
        };
        match outcome {
            Err(err) => {
                let Some(secs) = flood_wait_seconds(&err) else {
                    return Some(Err(err));
                };
                if secs > MAX_FLOOD_SLEEP_SECS || attempts >= 4 {
                    return Some(Err(err));
                }
                attempts += 1;
                let wait = Duration::from_secs(u64::from(secs) + 1);
                while_current(cancel, is_current, tokio::time::sleep(wait)).await?;
            }
            ok => return Some(ok),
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

    let (run_id, mut cancel) = {
        let mut guard = ACTIVE_RUNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.register(slot) {
            Ok(registered) => registered,
            Err(err) => {
                let _ = emit(0, 0, 0, true, false, Some(err.message.clone()));
                return Err(err);
            }
        }
    };
    let _run_guard = ActiveRunGuard { id: run_id };

    let Some(handles_res) = wait_unless_cancelled(&mut cancel, handles_for_action(tg, slot)).await
    else {
        let _ = emit(0, 0, 0, true, true, None);
        return Ok(());
    };
    let handles = match handles_res {
        Ok(handles) => handles,
        Err(err) => {
            let _ = emit(0, 0, 0, true, false, Some(err.message.clone()));
            return Err(err);
        }
    };
    let already_cancelled = {
        let mut guard = ACTIVE_RUNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.bind_slot(run_id, &handles.slot) {
            Ok(cancelled) => cancelled,
            Err(err) => {
                let _ = emit(0, 0, 0, true, false, Some(err.message.clone()));
                return Err(err);
            }
        }
    };
    if already_cancelled {
        let _ = emit(0, 0, 0, true, true, None);
        return Ok(());
    }

    let mut offset_id = 0i32;
    let mut scanned = 0u32;
    let mut deleted = 0u32;
    let mut total = 0u32;

    let is_current = || tg.slot_is_current(&handles.slot, handles.generation);
    let Some(peer) = while_current(&mut cancel, &is_current, resolve_peer(&handles, peer_id)).await
    else {
        let _ = emit(scanned, deleted, total, true, true, None);
        return Ok(());
    };
    let peer = match peer {
        Ok(peer) => peer,
        Err(err) => {
            let _ = emit(scanned, deleted, total, true, false, Some(err.message.clone()));
            return Err(err);
        }
    };
    if let Err(err) = validate_purge_options(peer.id.kind(), revoke) {
        let _ = emit(scanned, deleted, total, true, false, Some(err.message.clone()));
        return Err(err);
    }

    loop {
        let req = search_request(&peer, offset_id, BATCH_SIZE);
        let response = match invoke_with_flood_retry(&mut cancel, &is_current, || {
            handles.client.invoke(&req)
        })
        .await
        {
            None => {
                let _ = emit(scanned, deleted, total, true, true, None);
                return Ok(());
            }
            Some(Ok(res)) => res,
            Some(Err(err)) => {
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
                }
                tl::enums::Message::Empty(m) => {
                    min_id_seen = min_id_seen.min(m.id);
                }
            }
        }

        scanned = scanned.saturating_add(messages.len() as u32);
        if total > 0 {
            total = total.max(scanned);
        }
        let stalled = min_id_seen == i32::MAX || (offset_id > 0 && min_id_seen >= offset_id);
        if !stalled {
            offset_id = min_id_seen;
        }

        if !batch_ids.is_empty() {
            let del_res = if peer.id.kind() == PeerKind::Channel {
                invoke_commit_with_flood_retry(&mut cancel, &is_current, || {
                    handles.client.delete_messages(peer, &batch_ids)
                })
                .await
                .map(|result| result.map(|_| ()))
            } else {
                let req = tl::functions::messages::DeleteMessages {
                    revoke,
                    id: batch_ids.clone(),
                };
                invoke_commit_with_flood_retry(&mut cancel, &is_current, || {
                    handles.client.invoke(&req)
                })
                .await
                .map(|result| result.map(|_| ()))
            };

            let Some(del_res) = del_res else {
                let _ = emit(scanned, deleted, total, true, true, None);
                return Ok(());
            };
            if let Err(err) = del_res {
                let ui_err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(ui_err.message.clone()));
                return Err(ui_err);
            }

            deleted = deleted.saturating_add(batch_ids.len() as u32);
            let save_deleted = tg.settings.privacy_for(&handles.slot).save_deleted;
            let mut db_res = with_db(&handles.db, |conn| {
                cache::delete_messages(conn, save_deleted, Some(peer_id), &batch_ids)?;
                crate::actions::refresh_deleted_dialog_preview(conn, peer_id, &batch_ids)
            });
            if db_res.is_err() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                db_res = with_db(&handles.db, |conn| {
                    cache::delete_messages(conn, save_deleted, Some(peer_id), &batch_ids)?;
                    crate::actions::refresh_deleted_dialog_preview(conn, peer_id, &batch_ids)
                });
            }
            // Telegram already deleted this batch: publish UiEvent::Deleted even if
            // local SQLite persistence failed so open chats do not display ghost rows.
            handles.ui.send(vec![crate::updates::UiEvent::Deleted {
                peer_id: Some(peer_id),
                ids: batch_ids,
            }]);
            if let Err(err) = db_res {
                let err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(err.message.clone()));
                return Err(err);
            }
            if *cancel.borrow() || !is_current() {
                let _ = emit(scanned, deleted, total, true, true, None);
                return Ok(());
            }
        }

        if !emit(scanned, deleted, total, false, false, None) {
            return Ok(());
        }

        if stalled || offset_id <= 1 {
            let _ = emit(scanned, deleted, total, true, false, None);
            return Ok(());
        }

        if while_current(&mut cancel, &is_current, tokio::time::sleep(BATCH_PACE))
            .await
            .is_none()
        {
            let _ = emit(scanned, deleted, total, true, true, None);
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        flood_wait_seconds, invoke_commit_with_flood_retry, validate_purge_options,
        wait_unless_cancelled, while_current, CleanerRegistry,
    };
    use grammers_client::InvocationError;
    use grammers_session::types::PeerKind;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::sync::watch;

    #[tokio::test]
    async fn cancel_wakes_pending_cleaner_work() {
        let (tx, mut rx) = watch::channel(false);
        let (started, ready) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            while_current(&mut rx, &|| true, async move {
                started.send(()).unwrap();
                std::future::pending::<()>().await
            })
            .await
        });
        ready.await.unwrap();
        tx.send(true).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap(),
            None
        );
    }

    #[test]
    fn flood_wait_parses_text_fallback() {
        let err = InvocationError::Dropped("FLOOD_WAIT_42");
        assert_eq!(flood_wait_seconds(&err), Some(42));
    }

    #[tokio::test]
    async fn cancel_while_waiting_for_handles_stops_before_start() {
        let registry = Arc::new(Mutex::new(CleanerRegistry::default()));
        let (id, mut rx) = registry.lock().unwrap().register(Some("acc1")).unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();

        let task = tokio::spawn(async move {
            wait_unless_cancelled(&mut rx, async move {
                let _ = started_tx.send(());
                std::future::pending::<()>().await
            })
            .await
        });

        started_rx.await.unwrap();
        registry.lock().unwrap().cancel_all();

        let res = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res, None);
        registry.lock().unwrap().remove(id);
    }

    #[test]
    fn bind_slot_rejects_duplicate_and_cancels_only_target_slot() {
        let mut registry = CleanerRegistry::default();
        let (acc1_id, acc1_rx) = registry.register(Some("acc1")).unwrap();
        let (acc2_id, acc2_rx) = registry.register(Some("acc2")).unwrap();
        let (pending_id, _pending_rx) = registry.register(None).unwrap();

        let err = registry.bind_slot(pending_id, "acc1").unwrap_err();
        assert_eq!(err.code, "CLEANER_BUSY");

        registry.cancel_slot(Some("acc1"));
        assert!(*acc1_rx.borrow());
        assert!(!*acc2_rx.borrow());

        registry.remove(pending_id);
        registry.remove(acc2_id);
        registry.remove(acc1_id);
    }

    #[test]
    fn validate_purge_options_rejects_local_only_channel_delete() {
        let err = validate_purge_options(PeerKind::Channel, false).unwrap_err();
        assert_eq!(err.code, "CLEANER_LOCAL_DELETE_UNSUPPORTED");
        assert!(validate_purge_options(PeerKind::Channel, true).is_ok());
        assert!(validate_purge_options(PeerKind::User, false).is_ok());
        assert!(validate_purge_options(PeerKind::Chat, false).is_ok());
    }

    #[tokio::test]
    async fn cancel_during_in_flight_delete_still_commits_result() {
        let (tx, mut rx) = watch::channel(false);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = tokio::sync::oneshot::channel::<()>();
        let started_tx = Arc::new(Mutex::new(Some(started_tx)));
        let finish_rx = Arc::new(tokio::sync::Mutex::new(Some(finish_rx)));

        let task = tokio::spawn(async move {
            invoke_commit_with_flood_retry(&mut rx, &|| true, || {
                let started_tx = Arc::clone(&started_tx);
                let finish_rx = Arc::clone(&finish_rx);
                async move {
                    if let Some(tx) = started_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let rx = finish_rx.lock().await.take().unwrap();
                    let _ = rx.await;
                    Ok::<(), InvocationError>(())
                }
            })
            .await
        });

        started_rx.await.unwrap();
        tx.send(true).unwrap();
        tokio::task::yield_now().await;
        finish_tx.send(()).unwrap();

        let res = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(res, Some(Ok(()))));
    }
}
