//! Self-message cleaner: counts and purges the signed-in user's own messages
//! in a chat in bounded batches with flood-wait handling and cancellation.

use std::sync::LazyLock;
use std::time::Duration;

use grammers_client::InvocationError;
use grammers_client::tl;
use grammers_session::types::{PeerKind, PeerRef};
use parking_lot::Mutex as SyncMutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use tauri::ipc::Channel;

use crate::actions::handles_for_action;
use crate::chats::resolve_peer;
use crate::error::UiError;
use crate::store::chats::MessageRow;
use crate::tg::Telegram;
use tokio::sync::watch;

const BATCH_SIZE: i32 = 100;
const BATCH_PACE: Duration = Duration::from_millis(300);
const MAX_FLOOD_SLEEP_SECS: u32 = 120;

struct ActiveRun {
    slot: Option<String>,
    cancel: watch::Sender<bool>,
    // Cancellation may arrive before an optional slot has been resolved.
    cancelled_slots: std::collections::HashSet<String>,
}

#[derive(Default)]
struct CleanerRegistry {
    next_id: u64,
    runs: FxHashMap<u64, ActiveRun>,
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
                cancelled_slots: Default::default(),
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
        Ok(*run.cancel.borrow() || run.cancelled_slots.contains(slot))
    }

    fn cancel_all(&self) {
        for run in self.runs.values() {
            let _ = run.cancel.send(true);
        }
    }

    fn cancel_slot(&mut self, slot: Option<&str>) {
        match slot {
            None => self.cancel_all(),
            Some(target) => {
                for run in self.runs.values_mut() {
                    if run.slot.as_deref() == Some(target) {
                        let _ = run.cancel.send(true);
                    } else if run.slot.is_none() {
                        run.cancelled_slots.insert(target.to_owned());
                    }
                }
            }
        }
    }

    fn remove(&mut self, id: u64) {
        self.runs.remove(&id);
    }
}

static ACTIVE_RUNS: LazyLock<SyncMutex<CleanerRegistry>> =
    LazyLock::new(|| SyncMutex::new(CleanerRegistry::default()));

struct ActiveRunGuard {
    id: u64,
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        let mut guard = ACTIVE_RUNS.lock();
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
    let mut guard = ACTIVE_RUNS.lock();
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

#[derive(Default)]
struct SearchPage {
    messages: Vec<tl::enums::Message>,
    users: Vec<tl::enums::User>,
    chats: Vec<tl::enums::Chat>,
    total: u32,
}

fn own_in_chat(message: &tl::enums::Message, peer_id: i64) -> bool {
    matches!(message, tl::enums::Message::Message(m)
        if m.out && crate::chats::raw_peer_dialog_id(&m.peer_id) == peer_id)
}

impl SearchPage {
    fn from_response(response: tl::enums::messages::Messages) -> Self {
        use tl::enums::messages::Messages;
        let (messages, users, chats, total) = match response {
            Messages::Messages(m) => {
                // Plain messages.messages is the entire result, unlike a slice.
                let total = m.messages.len() as u32;
                (m.messages, m.users, m.chats, total)
            }
            Messages::Slice(m) => (m.messages, m.users, m.chats, m.count.max(0) as u32),
            Messages::ChannelMessages(m) => (m.messages, m.users, m.chats, m.count.max(0) as u32),
            Messages::NotModified(_) => return Self::default(),
        };
        Self { messages, users, chats, total }
    }

    fn snapshots(&self, peer_id: i64, confirmed: &[i32], save: bool) -> Vec<MessageRow> {
        if !save || confirmed.is_empty() {
            return Vec::new();
        }
        let peers = crate::chats::peer_lookup_maps(&self.users, &self.chats);
        let mut pending: FxHashSet<_> = confirmed.iter().copied().collect();
        self.messages.iter().filter_map(|message| {
            // Match the first occurrence selected by cleaner_page, even for TTL duplicates.
            if !pending.remove(&message.id()) || !own_in_chat(message, peer_id) {
                return None;
            }
            if matches!(message, tl::enums::Message::Message(m) if m.ttl_period.is_some()) {
                return None;
            }
            crate::chats::raw_message_row(message, peer_id, &peers).filter(|row| !row.ephemeral)
        }).collect()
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

fn cleaner_page(
    offset: i32,
    messages: impl Iterator<Item = (i32, bool)>,
) -> Result<(i32, u32, Vec<i32>), UiError> {
    let mut seen = FxHashSet::default();
    let mut outgoing = Vec::new();
    let mut next = None;
    for (id, own) in messages {
        if id <= 0 || (offset > 0 && id >= offset) || !seen.insert(id) {
            continue;
        }
        next = Some(next.map_or(id, |n: i32| n.min(id)));
        if own {
            outgoing.push(id);
        }
    }
    let next = next.ok_or_else(|| {
        UiError::new("CLEANER_STALLED", "Очистка остановлена — сервер повторил страницу.")
    })?;
    Ok((next, seen.len() as u32, outgoing))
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
    Ok(SearchPage::from_response(response).total)
}

/// Scans and deletes the signed-in user's own messages in `peer_id` in
/// batches of 100 with 300 ms pacing and progress updates.
pub async fn cleaner_purge_own(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    revoke: bool,
    on_progress: Channel<CleanerProgress>,
) -> Result<CleanerProgress, UiError> {
    // The channel and the command reply are delivered independently. The caller
    // needs the final status before deciding whether to process another peer.
    let finish = |scanned, deleted, total, cancelled| {
        let result = CleanerProgress {
            peer_id,
            scanned,
            deleted,
            total,
            done: true,
            cancelled,
            error: None,
        };
        let _ = on_progress.send(result.clone());
        Ok(result)
    };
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
        let mut guard = ACTIVE_RUNS.lock();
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
        return finish(0, 0, 0, true);
    };
    let handles = match handles_res {
        Ok(handles) => handles,
        Err(err) => {
            let _ = emit(0, 0, 0, true, false, Some(err.message.clone()));
            return Err(err);
        }
    };
    let already_cancelled = {
        let mut guard = ACTIVE_RUNS.lock();
        match guard.bind_slot(run_id, &handles.slot) {
            Ok(cancelled) => cancelled,
            Err(err) => {
                let _ = emit(0, 0, 0, true, false, Some(err.message.clone()));
                return Err(err);
            }
        }
    };
    if already_cancelled {
        return finish(0, 0, 0, true);
    }

    let mut offset_id = 0i32;
    let mut scanned = 0u32;
    let mut deleted = 0u32;
    let mut total = 0u32;

    let is_current = || tg.slot_is_current(&handles.slot, handles.generation);
    let Some(peer) = while_current(&mut cancel, &is_current, resolve_peer(&handles, peer_id)).await
    else {
        return finish(scanned, deleted, total, true);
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
                return finish(scanned, deleted, total, true);
            }
            Some(Ok(res)) => res,
            Some(Err(err)) => {
                let ui_err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(ui_err.message.clone()));
                return Err(ui_err);
            }
        };

        let search = SearchPage::from_response(response);
        total = total.max(search.total);

        if search.messages.is_empty() {
            return finish(scanned, deleted, total, false);
        }

        let page = cleaner_page(offset_id, search.messages.iter().map(|message| {
            (message.id(), own_in_chat(message, peer_id))
        }));
        let (next_offset, count, batch_ids) = match page {
            Ok(page) => page,
            Err(err) => {
                let _ = emit(scanned, deleted, total, true, false, Some(err.message.clone()));
                return Err(err);
            }
        };
        scanned = scanned.saturating_add(count);
        if total > 0 {
            total = total.max(scanned);
        }
        offset_id = next_offset;

        if !batch_ids.is_empty() {
            let save_deleted = tg.settings.privacy_for(&handles.slot).save_deleted;
            let _deletion = handles.ui.track_local_deletion(peer_id, &batch_ids, save_deleted);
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
                return finish(scanned, deleted, total, true);
            };
            if let Err(err) = del_res {
                let ui_err: UiError = err.into();
                let _ = emit(scanned, deleted, total, true, false, Some(ui_err.message.clone()));
                return Err(ui_err);
            }

            deleted = deleted.saturating_add(batch_ids.len() as u32);
            let snapshots = search.snapshots(peer_id, &batch_ids, save_deleted);
            let commit = || async {
                crate::actions::commit_confirmed_deletion(
                    tg, &handles, peer_id, &batch_ids, save_deleted, &snapshots,
                )
                .await
            };
            let mut db_res = commit().await;
            if db_res.is_err() && is_current() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                db_res = commit().await;
            }
            if let Err(err) = db_res {
                // The remote delete was confirmed. Report the local error
                // and remove ghost rows even if both SQLite attempts failed.
                if is_current() {
                    handles.ui.send(vec![crate::updates::UiEvent::Deleted {
                        peer_id: Some(peer_id), ids: batch_ids, keep_locally: Some(save_deleted),
                    }]);
                }
                let _ = emit(scanned, deleted, total, true, false, Some(err.message.clone()));
                return Err(err);
            }
            if *cancel.borrow() || !is_current() {
                return finish(scanned, deleted, total, true);
            }
        }

        if !emit(scanned, deleted, total, false, false, None) {
            return finish(scanned, deleted, total, true);
        }

        if offset_id <= 1 {
            return finish(scanned, deleted, total, false);
        }

        if while_current(&mut cancel, &is_current, tokio::time::sleep(BATCH_PACE))
            .await
            .is_none()
        {
            return finish(scanned, deleted, total, true);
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
    fn only_cancels_an_unbound_run_if_the_slot_matches() {
        let mut registry = CleanerRegistry::default();
        let (a, _a) = registry.register(None).unwrap();
        let (b, _b) = registry.register(None).unwrap();
        registry.cancel_slot(Some("A"));
        assert!(!registry.bind_slot(b, "B").unwrap());
        assert!(registry.bind_slot(a, "A").unwrap());
    }

    fn own_message(id: i32, user_id: i64) -> grammers_client::tl::enums::Message {
        use grammers_client::tl;
        let peer = tl::types::PeerUser { user_id }.into();
        let mut message = crate::chats::test_raw_msg(id, None, peer, "original", None);
        if let tl::enums::Message::Message(m) = &mut message {
            m.out = true;
        }
        message
    }

    #[test]
    fn cleaner_snapshots_require_opt_in_confirmation_and_matching_outgoing_peer() {
        use grammers_client::tl;
        let mut incoming = own_message(3, 7);
        if let tl::enums::Message::Message(m) = &mut incoming {
            m.out = false;
        }
        let page = super::SearchPage {
            messages: vec![own_message(5, 7), own_message(4, 8), incoming, own_message(2, 7)],
            ..Default::default()
        };
        let ids = [5, 4, 3];
        assert!(page.snapshots(7, &ids, false).is_empty());
        assert!(page.snapshots(7, &[], true).is_empty());
        let rows = page.snapshots(7, &ids, true);
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].peer_id, rows[0].id), (7, 5));
        assert!(rows[0].outgoing);
        assert_eq!(rows[0].text, "original");
    }

    #[test]
    fn cleaner_snapshots_skip_ttl_and_ephemeral_media_even_with_duplicate_ids() {
        use grammers_client::tl;
        let mut timed = own_message(5, 7);
        if let tl::enums::Message::Message(m) = &mut timed {
            m.ttl_period = Some(60);
        }
        let mut photo = own_message(4, 7);
        if let tl::enums::Message::Message(m) = &mut photo {
            m.media = Some(tl::enums::MessageMedia::Photo(tl::types::MessageMediaPhoto {
                spoiler: false,
                live_photo: false,
                photo: None,
                video: None,
                ttl_seconds: Some(1),
            }));
        }
        let page = super::SearchPage {
            messages: vec![timed, photo, own_message(5, 7)],
            ..Default::default()
        };
        assert!(page.snapshots(7, &[5, 4], true).is_empty());
    }

    #[test]
    fn overlapping_cleaner_pages_skip_repeat_ids_before_counting() {
        let page = [(9, true), (8, true), (8, true), (6, false)];
        assert_eq!(super::cleaner_page(9, page.into_iter()).unwrap(), (6, 2, vec![8]));
        let err = super::cleaner_page(6, page.into_iter()).unwrap_err();
        assert_eq!(err.code, "CLEANER_STALLED");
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
