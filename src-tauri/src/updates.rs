//! Live updates: one task reads Telegram's update stream, keeps the local
//! cache in step and forwards what the window needs to redraw.

use parking_lot::Mutex;
use rustc_hash::FxHashSet;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use grammers_client::sender::{UpdatesBatchMeta, UpdatesConfiguration, UpdatesSyncEvent};
use grammers_client::update::Update;
use grammers_client::{Client, InvocationError, tl};
use grammers_session::Session;
use grammers_session::types::{PeerId, UpdateState, UpdatesState};
use grammers_session::updates::{MessageBox, State, UpdatesLike};
use rusqlite::OptionalExtension;
use serde::Serialize;
use tauri::ipc::Channel;
use tokio::sync::{Semaphore, mpsc};
use tokio::time::sleep;

use crate::chats::{self, PeerSummary};
use crate::media_copy;
use crate::moderation::{self, BlockList, BlockedPeersSnapshot};
use crate::settings::Settings;
use crate::store::Db;
use crate::store::auto_mute;
use crate::store::chats::{self as cache, MessageRow, Presence};
use crate::store::session::{SqliteSession, write_update_state_in_tx};
use crate::welcome::{self, EphemeralChatMessage};

/// Updates arriving within this window travel to the window as one batch,
/// so a burst costs one IPC hop and one redraw.
const BATCH_WINDOW: Duration = Duration::from_millis(30);
const MAX_BATCH: usize = 100;
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// A message older than this is catch-up replay, not live news. Switching back
/// to an account after a lazy period (E1) replays everything it missed while
/// offline; a toast per stale message would spam the user. Live messages arrive
/// with date ≈ now, so they always pass this gate unchanged.
const NOTIFY_MAX_AGE_SECS: i64 = 60;

/// One live event, tagged with the account (slot) it belongs to. The window
/// shows the active account's events and uses the others' only for badges
/// and notifications.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiEventEnvelope {
    pub account: String,
    pub event: UiEvent,
}

/// The read watermark can come from a dialog snapshot or the update stream.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ReadOutboxSource {
    Snapshot,
    Live,
}

#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum UiEvent {
    /// A message was sent or received in `message.peer_id`.
    Message {
        message: Box<MessageRow>,
        /// Enough to show a chat that is not in the list yet.
        peer: Box<PeerSummary>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        topic_id: Option<i32>,
        /// Local visibility projection. The full message still goes to history.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        hidden_by_block_list: Option<bool>,
        /// True when Telegram marked the incoming message as silent (#042).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        silent: Option<bool>,
        // Keep unloaded archived chats out of the main list.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        archived: Option<bool>,
        // Cached dialog mute flag for this peer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        muted: Option<bool>,
    },
    Edited {
        message: Box<MessageRow>,
    },
    BlockedPeers {
        peers: Vec<i64>,
        revision: u64,
        ready: bool,
    },
    EphemeralMessage {
        message: EphemeralChatMessage,
        edited: bool,
    },
    EphemeralMessagesDeleted {
        peer_id: i64,
        ids: Vec<i32>,
    },
    ForumTopicsChanged {
        peer_id: i64,
        topic_ids: Vec<i32>,
    },
    /// Local actions and channel updates include the exact peer. Other
    /// Telegram updates may only carry account-wide, non-channel IDs.
    Deleted {
        peer_id: Option<i64>,
        ids: Vec<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        keep_locally: Option<bool>,
    },
    Connection {
        online: bool,
    },
    ProxyHealth {
        proxy_id: String,
        latency_ms: Option<i32>,
        status: crate::net::proxy_health::ProxyHealthStatus,
        checked_at: i64,
    },
    OutgoingQueue {
        peer_id: i64,
        messages: Vec<MessageRow>,
        topic_id: Option<i32>,
    },
    /// The other side read own messages in `peer_id` up to `max_id`.
    ReadOutbox {
        peer_id: i64,
        max_id: i32,
        source: ReadOutboxSource,
    },
    /// The user read this chat on another device: the badge drops to the
    /// server's remaining unread count (a partial read must not wipe it).
    ReadInbox {
        peer_id: i64,
        still_unread: i32,
    },
    /// The reactions under a message changed.
    Reactions {
        peer_id: i64,
        id: i32,
        reactions: Vec<cache::Reaction>,
    },
    /// Someone in `peer_id` is typing (or recording, uploading…); "cancel"
    /// when they stopped. Shown for a few seconds unless repeated.
    Typing {
        peer_id: i64,
        user_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        topic_id: Option<i32>,
        // Closed value set: see `typing_action` below.
        #[ts(
            type = "\"typing\" | \"cancel\" | \"voice\" | \"round\" | \"video\" | \"photo\" | \"file\" | \"sticker\""
        )]
        action: &'static str,
    },
    /// The pinned messages of `peer_id` changed.
    Pinned {
        peer_id: i64,
    },
    /// A dialog's server-side pin flag changed remotely.
    DialogPinned {
        peer_id: i64,
        pinned: bool,
    },
    /// The server-side pinned dialogs order changed remotely.
    PinnedDialogs {
        order: Vec<i64>,
    },
    /// Bytes of an outgoing file uploaded so far.
    Upload {
        token: String,
        bytes: u64,
    },
    /// A user's online status changed; `peer_id` is their private chat.
    Presence {
        peer_id: i64,
        presence: Presence,
    },
    /// Anti-delete preserved a deleted message's media to a local file; the
    /// open chat can now show the chip instead of a dead network URL.
    MediaPreserved {
        peer_id: i64,
        id: i32,
        path: String,
    },
    /// The forward counter of a channel message changed.
    Forwards {
        peer_id: i64,
        id: i32,
        forwards: i32,
    },
    /// Server reported `updates.differenceTooLong`: the window should reload dialogs
    /// and the active chat's head history (#013).
    ResyncRequired,
    /// A dialog's manual "mark as unread" badge changed remotely (#017).
    UnreadMark {
        peer_id: i64,
        unread_mark: bool,
    },
    /// A dialog was moved into or out of the Archive folder on another client (#021).
    DialogArchived {
        peer_id: i64,
        archived: bool,
    },
    /// A dialog's notification mute state changed on another client (#022).
    DialogMuted {
        peer_id: i64,
        muted: bool,
    },
    /// Server dialog filters (folders) were added, edited, deleted, or reordered (#046).
    FoldersChanged,
    /// A cloud draft was updated or cleared on another client.
    Draft {
        peer_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        topic_id: Option<i32>,
        text: String,
        date: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reply_to_id: Option<i32>,
    },
}

/// The window's end of the event stream. One channel is attached by
/// `subscribe` and every account's sink writes its tagged batches into it;
/// with no window attached, events are simply not sent and the cache alone
/// keeps up.
/// Chat tails visible in the main window. The split pane has no topic filter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ActiveView {
    pub(crate) peer_id: Option<i64>,
    pub(crate) topic_id: Option<i32>,
    pub(crate) secondary_peer_id: Option<i64>,
}

impl ActiveView {
    pub(crate) fn new(peer_id: Option<i64>, topic_id: Option<i32>) -> Self {
        match peer_id {
            Some(pid) if pid != 0 => Self {
                peer_id: Some(pid),
                topic_id,
                secondary_peer_id: None,
            },
            _ => Self::default(),
        }
    }

    pub(crate) fn with_secondary(mut self, peer_id: Option<i64>) -> Self {
        self.secondary_peer_id = peer_id.filter(|id| *id != 0 && Some(*id) != self.peer_id);
        self
    }
}

/// Returns true iff `view` is actively viewing the chat (and topic, when a
/// specific forum topic is open) of an incoming message (#041).
pub(crate) fn view_covers_message(view: ActiveView, peer_id: i64, topic_id: Option<i32>) -> bool {
    view.secondary_peer_id == Some(peer_id)
        || (view.peer_id == Some(peer_id)
            && view
                .topic_id
                .is_none_or(|id| id == topic_id.unwrap_or(crate::forum::GENERAL_TOPIC)))
}

struct LocalDeletion {
    peer_id: i64,
    ids: HashSet<i32>,
    save: bool,
}

/// A Telegram deletion may arrive before the corresponding RPC completes.
/// The override lives only as long as that call, including cancellation/error.
#[must_use]
pub(crate) struct LocalDeletionGuard<'a> {
    sink: &'a UiSink,
    request: Arc<LocalDeletion>,
}

impl Drop for LocalDeletionGuard<'_> {
    fn drop(&mut self) {
        let mut pending = self.sink.local_deletions.lock();
        pending.retain(|request| !Arc::ptr_eq(request, &self.request));
        if pending.is_empty() {
            *pending = Vec::new();
        }
    }
}

const UPLOAD_PROGRESS_COALESCE_INTERVAL: Duration = Duration::from_millis(75);

#[derive(Default)]
struct UploadProgressState {
    last_sent: Option<std::time::Instant>,
    pending_bytes: Option<u64>,
    timer_scheduled: bool,
}

struct UiTransport {
    account: String,
    channel: Mutex<Option<Channel<Vec<UiEventEnvelope>>>>,
    window_active: std::sync::atomic::AtomicBool,
}

impl UiTransport {
    fn send(&self, events: Vec<UiEvent>) {
        if events.is_empty() {
            return;
        }
        // Filtering happens HERE, after apply() and notify(): every
        // account's cache and notifications must still see every event.
        if !self
            .window_active
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let mut slot = self.channel.lock();
        if slot.is_none() {
            return;
        }
        // The account tag travels with every event, so the window can tell
        // its own chats from another account's.
        let batch: Vec<UiEventEnvelope> = events
            .into_iter()
            .map(|event| UiEventEnvelope {
                account: self.account.clone(),
                event,
            })
            .collect();
        // A failed send means the window is gone: stop trying until it returns.
        if slot
            .as_ref()
            .is_some_and(|channel| channel.send(batch).is_err())
        {
            *slot = None;
        }
    }
}

pub struct UiSink {
    pub(crate) mute_serial: tokio::sync::Mutex<()>,
    local_deletions: Mutex<Vec<Arc<LocalDeletion>>>,
    /// Which account this sink speaks for (slot and display name).
    account: String,
    name: String,
    transport: Arc<UiTransport>,
    upload_progress: Arc<Mutex<HashMap<String, UploadProgressState>>>,
    /// The app, for system notifications; set once at start-up.
    app: std::sync::OnceLock<tauri::AppHandle>,
    /// The chat + optional forum topic open in the window: its messages need
    /// no notification while the window has focus (#041).
    active_view: Mutex<ActiveView>,
    security: std::sync::OnceLock<Arc<crate::security::SecurityStore>>,
    settings: std::sync::OnceLock<Arc<crate::settings::Settings>>,
    pub(crate) block_list: BlockList,
}

fn auto_mute_account_current(ui: &UiSink, generation: u64) -> bool {
    use tauri::Manager;
    ui.app
        .get()
        .and_then(|app| app.try_state::<crate::tg::Telegram>())
        .is_some_and(|tg| tg.slot_is_current(&ui.account, generation))
}

async fn db_blocking<T, F>(db: &Db, f: F) -> Result<T, crate::error::UiError>
where
    T: Send + 'static,
    F: FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T> + Send + 'static,
{
    chats::with_db_async(db, f).await
}

/// The queue is durable, but its runner belongs to the account's update task.
/// Switching the visible slot keeps using these captured account handles;
/// logout/forget invalidates the generation and aborts the runner.
fn unix_now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// Waits for either a policy/queue event or the next persisted retry deadline.
/// A bounded retry is used only after a local database error.
async fn wait_auto_mute(
    wake: &mut tokio::sync::watch::Receiver<u64>,
    deadline: Option<i64>,
) -> bool {
    match deadline {
        Some(deadline) => {
            let remaining = deadline.saturating_sub(unix_now_seconds());
            if remaining <= 0 {
                return true;
            }
            tokio::select! {
                changed = wake.changed() => changed.is_ok(),
                _ = tokio::time::sleep(Duration::from_secs(remaining as u64)) => true,
            }
        }
        None => wake.changed().await.is_ok(),
    }
}

async fn run_auto_mute(
    client: Client,
    db: Db,
    session: Arc<SqliteSession>,
    ui: Arc<UiSink>,
    settings: Arc<Settings>,
    generation: u64,
) {
    let mut wake = settings.subscribe_auto_mute_wake();
    let mut baseline_retry_at = 0;
    loop {
        if !auto_mute_account_current(&ui, generation) {
            return;
        }
        let enabled = settings.snapshot().auto_mute_new_chats;
        if let Err(err) = db_blocking(&db, move |conn| auto_mute::sync_policy(conn, enabled)).await
        {
            tracing::warn!("automatic mute policy sync failed: {}", err.message);
            if !wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(5))).await {
                return;
            }
            continue;
        }

        let mut baseline_ready = match db_blocking(&db, |conn| auto_mute::baseline_ready(conn))
            .await
        {
            Ok(ready) => ready,
            Err(err) => {
                tracing::warn!("automatic mute baseline check failed: {}", err.message);
                if !wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(5))).await {
                    return;
                }
                continue;
            }
        };

        if enabled
            && settings.network_allowed()
            && !baseline_ready
            && unix_now_seconds() >= baseline_retry_at
        {
            // The visible list is paginated. Establish a full baseline without
            // requiring the user to scroll every existing dialog first.
            let mut dialogs = client.iter_dialogs();
            let mut retry_baseline = false;
            'baseline: loop {
                if !auto_mute_account_current(&ui, generation) {
                    return;
                }
                if !settings.snapshot().auto_mute_new_chats || !settings.network_allowed() {
                    break;
                }
                match db_blocking(&db, |conn| auto_mute::baseline_ready(conn)).await {
                    Ok(true) => break,
                    Ok(false) => {}
                    Err(err) => {
                        tracing::warn!("automatic mute baseline check failed: {}", err.message);
                        retry_baseline = true;
                        break;
                    }
                }

                let next_dialog = {
                    let next = tokio::time::timeout(Duration::from_secs(30), dialogs.next());
                    tokio::pin!(next);
                    loop {
                        tokio::select! {
                            changed = wake.changed() => {
                                if changed.is_err() {
                                    return;
                                }
                                if !settings.snapshot().auto_mute_new_chats || !settings.network_allowed() {
                                    break 'baseline;
                                }
                                if db_blocking(&db, |conn| auto_mute::baseline_ready(conn))
                                    .await
                                    .unwrap_or(false)
                                {
                                    break 'baseline;
                                }
                            }
                            result = &mut next => break result,
                        }
                    }
                };
                match next_dialog {
                    Ok(Ok(Some(dialog))) => {
                        if !auto_mute_account_current(&ui, generation) {
                            return;
                        }
                        let peer_id = chats::dialog_id(dialog.peer_id());
                        if let Err(err) = db_blocking(&db, move |conn| {
                            auto_mute::remember_existing(conn, peer_id)
                        })
                        .await
                        {
                            tracing::warn!("automatic mute baseline write failed: {}", err.message);
                            retry_baseline = true;
                            break;
                        }
                    }
                    Ok(Ok(None)) => {
                        if auto_mute_account_current(&ui, generation) {
                            if let Err(err) =
                                db_blocking(&db, |conn| auto_mute::finish_baseline(conn)).await
                            {
                                tracing::warn!(
                                    "automatic mute baseline commit failed: {}",
                                    err.message
                                );
                                retry_baseline = true;
                            }
                        }
                        break;
                    }
                    _ => {
                        retry_baseline = true;
                        break;
                    }
                }
            }
            if retry_baseline {
                baseline_retry_at = unix_now_seconds().saturating_add(30);
            }
            baseline_ready = match db_blocking(&db, |conn| auto_mute::baseline_ready(conn)).await {
                Ok(ready) => ready,
                Err(err) => {
                    tracing::warn!("automatic mute baseline check failed: {}", err.message);
                    if !wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(5))).await
                    {
                        return;
                    }
                    continue;
                }
            };
        }

        let enabled_now = settings.snapshot().auto_mute_new_chats;
        let now = unix_now_seconds();
        let queued = db_blocking(&db, move |conn| {
            // Baseline requests may have awaited while the user changed the
            // switch; never replay the value captured before that network work.
            auto_mute::sync_policy(conn, enabled_now)?;
            auto_mute::due(conn, now)
        })
        .await;
        let peers = match queued {
            Ok(peers) => peers,
            Err(err) => {
                tracing::warn!("automatic mute queue: {}", err.message);
                if !wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(5))).await {
                    return;
                }
                continue;
            }
        };
        let mut retry_storage = false;
        if settings.snapshot().auto_mute_new_chats && settings.network_allowed() {
            for peer_id in peers {
                let _guard = ui.mute_serial.lock().await;
                if !auto_mute_account_current(&ui, generation) {
                    return;
                }
                if !settings.snapshot().auto_mute_new_chats || !settings.network_allowed() {
                    continue;
                }
                match db_blocking(&db, move |conn| auto_mute::pending(conn, peer_id)).await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(err) => {
                        tracing::warn!("automatic mute pending check failed: {}", err.message);
                        retry_storage = true;
                        break;
                    }
                }
                let result = tokio::time::timeout(Duration::from_secs(30), async {
                    let id = PeerId::from_bot_api_dialog_id(peer_id).ok_or_else(|| {
                        crate::error::UiError::new("PEER_UNKNOWN", "unknown chat")
                    })?;
                    let peer = session
                        .peer_ref(id)
                        .await
                        .map_err(crate::error::UiError::internal)?
                        .ok_or_else(|| {
                            crate::error::UiError::new("PEER_UNKNOWN", "unknown chat")
                        })?;
                    chats::update_notify_mute(&client, peer, true).await
                })
                .await;
                if !auto_mute_account_current(&ui, generation) {
                    return;
                }
                if matches!(result, Ok(Ok(()))) {
                    let settings_bg = settings.clone();
                    match db_blocking(&db, move |conn| {
                        if !settings_bg.snapshot().auto_mute_new_chats
                            || !auto_mute::pending(conn, peer_id)?
                        {
                            return Ok(false);
                        }
                        let tx = conn.transaction()?;
                        cache::set_muted(&tx, peer_id, true)?;
                        auto_mute::cancel(&tx, peer_id)?;
                        tx.commit()?;
                        Ok(true)
                    })
                    .await
                    {
                        Ok(true) => {
                            ui.send(vec![UiEvent::DialogMuted {
                                peer_id,
                                muted: true,
                            }]);
                            use tauri::Manager;
                            if let Some(tg) = ui
                                .app
                                .get()
                                .and_then(|app| app.try_state::<crate::tg::Telegram>())
                            {
                                tg.recompute_unread();
                            }
                        }
                        Ok(false) => {}
                        Err(err) => {
                            tracing::warn!(
                                "automatic mute result could not be saved: {}",
                                err.message
                            );
                            retry_storage = true;
                            break;
                        }
                    }
                } else {
                    // This includes missing peer refs and temporary disconnects.
                    // Retry with bounded exponential delay, preserving the queue on disk.
                    let wait_seconds = match &result {
                        Ok(Err(err)) => err.wait_seconds.unwrap_or(0),
                        _ => 0,
                    };
                    let failed_at = unix_now_seconds();
                    if let Err(err) = db_blocking(&db, move |conn| {
                        auto_mute::failed(conn, peer_id, failed_at, wait_seconds)
                    })
                    .await
                    {
                        tracing::warn!("automatic mute retry could not be saved: {}", err.message);
                        retry_storage = true;
                        break;
                    }
                    tracing::warn!(
                        "automatic mute deferred after an unsuccessful Telegram request"
                    );
                    if wait_seconds > 0 {
                        break;
                    }
                }
            }
        }

        if retry_storage {
            if !wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(5))).await {
                return;
            }
            continue;
        }

        let mut next_deadline = None;
        if settings.snapshot().auto_mute_new_chats && settings.network_allowed() {
            if baseline_ready {
                match db_blocking(&db, |conn| auto_mute::next_due(conn)).await {
                    Ok(deadline) => next_deadline = deadline,
                    Err(err) => {
                        tracing::warn!("automatic mute deadline check failed: {}", err.message);
                        next_deadline = Some(unix_now_seconds().saturating_add(5));
                    }
                }
            }
            if !baseline_ready {
                let baseline_deadline = baseline_retry_at.max(unix_now_seconds());
                next_deadline = match next_deadline {
                    Some(current) => Some(current.min(baseline_deadline)),
                    None => Some(baseline_deadline),
                };
            }
        }

        if !wait_auto_mute(&mut wake, next_deadline).await {
            return;
        }
    }
}

/// How many accounts are registered right now. Notification titles carry
/// the account's name only with more than one, so a single-account install
/// keeps the old, shorter titles.
static ACCOUNTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Called by the manager whenever the account set changes.
pub fn set_account_count(count: usize) {
    ACCOUNTS.store(count, std::sync::atomic::Ordering::Relaxed);
}

impl UiSink {
    /// The sink of one account: `account` is the slot its envelopes carry,
    /// `name` is what notifications prefix the chat with.
    pub fn with_account(account: &str, name: &str) -> Self {
        Self {
            mute_serial: tokio::sync::Mutex::new(()),
            account: account.to_owned(),
            name: name.to_owned(),
            transport: Arc::new(UiTransport {
                account: account.to_owned(),
                channel: Mutex::new(None),
                window_active: std::sync::atomic::AtomicBool::new(true),
            }),
            upload_progress: Arc::new(Mutex::new(HashMap::new())),
            local_deletions: Mutex::new(Vec::new()),
            app: std::sync::OnceLock::new(),
            active_view: Mutex::new(ActiveView::default()),
            security: std::sync::OnceLock::new(),
            settings: std::sync::OnceLock::new(),
            block_list: BlockList::default(),
        }
    }

    /// Telegram supplies a peer for channels. Other message IDs share one
    /// account-wide namespace, so a scoped match can recover the exact peer.
    fn buffer_deletion(
        &self,
        ops: &mut Vec<CacheOp>,
        media: &mut Vec<(Option<i64>, Vec<i32>)>,
        events: &mut Vec<UiEvent>,
        peer: Option<i64>,
        ids: Vec<i32>,
        default: bool,
    ) {
        let mut enqueue = |peer_id: Option<i64>, ids: Vec<i32>, keep_locally: Option<bool>| {
            if keep_locally.unwrap_or(default) {
                ops.push(CacheOp::MarkDeleted {
                    peer_id,
                    ids: ids.clone(),
                });
                media.push((peer_id, ids.clone()));
            } else {
                ops.push(CacheOp::Delete {
                    peer_id,
                    ids: ids.clone(),
                });
            }
            events.push(UiEvent::Deleted {
                peer_id,
                ids,
                keep_locally,
            });
        };
        let requests = self.local_deletions.lock().clone();
        if requests.is_empty() {
            return enqueue(peer, ids, None);
        }
        let mut groups = Vec::new();
        let mut indices = HashMap::new();
        for id in ids {
            let request = requests.iter().rev().find(|request| {
                let in_scope = match peer {
                    Some(peer_id) => request.peer_id == peer_id,
                    None => request.peer_id > cache::CHANNEL_ID_CEILING,
                };
                in_scope && request.ids.contains(&id)
            });
            let key = request.map_or((peer, None), |req| (Some(req.peer_id), Some(req.save)));
            let index = *indices.entry(key).or_insert_with(|| {
                groups.push((key.0, key.1, Vec::new()));
                groups.len() - 1
            });
            groups[index].2.push(id);
        }
        for (peer_id, keep_locally, ids) in groups {
            enqueue(peer_id, ids, keep_locally);
        }
    }

    pub(crate) fn track_local_deletion(
        &self,
        peer_id: i64,
        ids: &[i32],
        save: bool,
    ) -> LocalDeletionGuard<'_> {
        let request = Arc::new(LocalDeletion {
            peer_id,
            ids: ids.iter().copied().collect(),
            save,
        });
        self.local_deletions.lock().push(Arc::clone(&request));
        LocalDeletionGuard {
            sink: self,
            request,
        }
    }

    /// Forward only confirmed IDs, after the preview and badge are durable.
    #[cfg(test)]
    pub(crate) fn commit_local_deletion(
        &self,
        db: &Db,
        peer_id: i64,
        ids: &[i32],
        save: bool,
    ) -> Result<(), crate::error::UiError> {
        self.commit_local_deletion_with_snapshots(db, peer_id, ids, save, &[])
    }

    #[cfg(test)]
    pub(crate) fn commit_local_deletion_with_snapshots(
        &self,
        db: &Db,
        peer_id: i64,
        ids: &[i32],
        save: bool,
        snapshots: &[MessageRow],
    ) -> Result<(), crate::error::UiError> {
        if ids.is_empty() {
            return Ok(());
        }
        let events = chats::with_db(db, |conn| {
            let tx = conn.transaction()?;
            if save && !snapshots.is_empty() {
                // Cleaner searches can reach far beyond the live cache. Never
                // replace a newer edit, an existing copy or a hard deletion.
                let mut pending: HashSet<_> = ids.iter().copied().collect();
                let mut exists =
                    tx.prepare_cached("SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ?2")?;
                for row in snapshots {
                    if row.peer_id == peer_id
                        && row.outgoing
                        && !row.ephemeral
                        && pending.remove(&row.id)
                        && !exists.exists((peer_id, row.id))?
                    {
                        cache::save_messages_inner(&tx, std::slice::from_ref(row))?;
                    }
                }
            }
            let changed = cache::apply_deletion_inner(&tx, save, Some(peer_id), ids)?;
            let events = deletion_events(&tx, peer_id, ids.to_vec(), save, changed)?;
            tx.commit()?;
            Ok(events)
        })?;
        self.send(events);
        Ok(())
    }

    /// Async callers must not wait for the SQLite mutex on a Tokio worker.
    pub(crate) async fn commit_local_deletion_with_snapshots_async(
        &self,
        db: &Db,
        peer_id: i64,
        ids: &[i32],
        save: bool,
        snapshots: &[MessageRow],
    ) -> Result<(), crate::error::UiError> {
        if ids.is_empty() {
            return Ok(());
        }
        let ids = ids.to_vec();
        let snapshots = snapshots.to_vec();
        let events = chats::with_db_async(db, move |conn| {
            let tx = conn.transaction()?;
            if save && !snapshots.is_empty() {
                // Cleaner searches can reach far beyond the live cache. Never
                // replace a newer edit, an existing copy or a hard deletion.
                let mut pending: HashSet<_> = ids.iter().copied().collect();
                let mut exists =
                    tx.prepare_cached("SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ?2")?;
                for row in &snapshots {
                    if row.peer_id == peer_id
                        && row.outgoing
                        && !row.ephemeral
                        && pending.remove(&row.id)
                        && !exists.exists((peer_id, row.id))?
                    {
                        cache::save_messages_inner(&tx, std::slice::from_ref(row))?;
                    }
                }
            }
            let changed = cache::apply_deletion_inner(&tx, save, Some(peer_id), &ids)?;
            let events = deletion_events(&tx, peer_id, ids, save, changed)?;
            tx.commit()?;
            Ok(events)
        })
        .await?;
        self.send(events);
        Ok(())
    }

    pub fn set_security(&self, security: Arc<crate::security::SecurityStore>) {
        let _ = self.security.set(security);
    }

    pub fn set_settings(&self, settings: Arc<crate::settings::Settings>) {
        let _ = self.settings.set(settings);
    }

    /// The manager marks exactly the shown account's sink active; the rest
    /// stop serializing events the window would only discard.
    pub fn set_window_active(&self, on: bool) {
        self.transport
            .window_active
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    pub(crate) fn set_active_view(&self, view: ActiveView) {
        *self.active_view.lock() = view;
    }

    #[allow(dead_code)]
    pub fn set_active_chat(&self, peer_id: Option<i64>) {
        self.set_active_view(ActiveView::new(peer_id, None));
    }

    /// Shows a system notification for an incoming message unless the chat
    /// is muted or the user is looking at it right now. Works with the window
    /// closed to the tray too.
    fn notify(
        &self,
        db: &Db,
        message: &MessageRow,
        peer: &PeerSummary,
        topic_id: Option<i32>,
        sender: &str,
        alert_epoch: u64,
    ) {
        use tauri::Manager;

        if message.outgoing || crate::tray::notification_epoch() != Some(alert_epoch) {
            return;
        }
        if let Some(sec) = self.security.get() {
            if sec.should_hide_notifications(&self.account) || sec.is_slot_hidden_now(&self.account)
            {
                return;
            }
        }
        let Some(app) = self.app.get() else { return };
        let main = app.get_webview_window("main");
        let active_account = self
            .transport
            .window_active
            .load(std::sync::atomic::Ordering::Relaxed);
        let looking = main.as_ref().is_some_and(|window| {
            window.is_visible().unwrap_or(false)
                && window.is_focused().unwrap_or(false)
                && !window.is_minimized().unwrap_or(true)
        });
        let active = *self.active_view.lock();
        if looking && view_covers_message(active, message.peer_id, topic_id) && active_account {
            return;
        }
        // One query serves mute, title, and avatar photo_id. Fail closed if the
        // DB lock fails so a muted private chat never leaks a notification.
        let (muted, listed_title, listed_photo_id) = match db.lock() {
            Ok(conn) => match auto_mute::pending(&conn, message.peer_id).and_then(|pending| {
                if pending {
                    Ok((Some(true), None, None))
                } else {
                    cache::muted_title_and_photo_checked(&conn, message.peer_id)
                }
            }) {
                Ok(meta) => meta,
                Err(_) => return,
            },
            Err(_) => return,
        };
        // A chat missing from the list: private chats ring, others stay quiet.
        if muted.unwrap_or(message.peer_id < 0) {
            return;
        }
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        let (is_streamer_mode, is_spoiler_chat, is_ghost_read) = self
            .settings
            .get()
            .map(|s| {
                let priv_cfg = s.privacy_for(&self.account);
                (
                    s.snapshot().streamer_mode,
                    priv_cfg.spoiler_chat_ids.contains(&message.peer_id),
                    priv_cfg.ghost_read,
                )
            })
            .unwrap_or((false, false, false));
        if is_streamer_mode {
            return;
        }
        #[cfg(windows)]
        crate::tray::pulse(app, alert_epoch);
        let redacted = is_spoiler_chat || passcode_locked;
        // Updates do not always carry the chat's details; the list has its
        // name, and in a private chat the sender is the chat.
        #[allow(unused_mut)]
        let mut title = if passcode_locked {
            "project_alpha".to_owned()
        } else if is_spoiler_chat {
            "Скрытый чат".to_owned()
        } else if peer.kind == "saved" {
            "Избранное".to_owned()
        } else if !peer.title.is_empty() {
            peer.title.clone()
        } else if let Some(title) = listed_title {
            title
        } else if !sender.is_empty() {
            sender.to_owned()
        } else {
            "Новое сообщение".to_owned()
        };
        let multi_account = ACCOUNTS.load(std::sync::atomic::Ordering::Relaxed) > 1;
        // With several accounts signed in, put the account name in attribution on
        // Windows Toasts (and in title on fallback platforms).
        let attribution = if !redacted && multi_account {
            format!("project_alpha · {}", self.name)
        } else {
            "project_alpha".to_owned()
        };
        #[cfg(not(windows))]
        if !redacted && multi_account {
            title = format!("{} · {title}", self.name);
        }
        let body = if passcode_locked {
            "Новое сообщение (приложение заблокировано)".to_owned()
        } else if is_spoiler_chat {
            "Новое сообщение".to_owned()
        } else {
            let text = notification_text(message);
            let in_group = peer.kind == "group" || (peer.kind.is_empty() && message.peer_id < 0);
            if in_group && !sender.is_empty() && sender != title {
                format!("{sender}: {text}")
            } else {
                text
            }
        };
        let avatar_path = if !redacted {
            let photo_id = peer
                .photo_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(listed_photo_id.as_deref());
            photo_id.and_then(|pid| {
                let tg = app.try_state::<crate::tg::Telegram>()?;
                let candidate = tg
                    .cache_dir_for(&self.account)
                    .join("avatars")
                    .join(format!("{}_{}.jpg", message.peer_id, pid));
                candidate.is_file().then_some(candidate)
            })
        } else {
            None
        };
        let can_reply = !redacted && peer.kind != "channel" && peer.kind != "saved";
        let allow_mark_read = !redacted && !is_ghost_read;
        let title = sanitize_notification_text(&title);
        let body = sanitize_notification_text(&body);
        // Only the active account's events reach Web Audio. A tray-only session
        // and other accounts still need the system sound unless explicitly muted.
        let web_audio = active_account && main.is_some() && self.transport.channel.lock().is_some();
        let silent = self
            .settings
            .get()
            .is_some_and(|s| s.silence_native_sound(web_audio));
        crate::windows_notify::show_chat(
            app,
            alert_epoch,
            crate::windows_notify::ChatNotification {
                slot: self.account.clone(),
                peer_id: message.peer_id,
                topic_id,
                message_id: message.id,
                title,
                body,
                attribution: sanitize_notification_text(&attribution),
                avatar_path,
                can_reply,
                allow_mark_read,
                redacted,
                silent,
            },
        );
    }

    pub fn attach(&self, channel: Channel<Vec<UiEventEnvelope>>) {
        *self.transport.channel.lock() = Some(channel);
    }

    /// Reports how much of an outgoing file is uploaded, coalescing non-terminal
    /// updates per token to at most once every 75 ms while keeping the latest byte count.
    pub fn upload_progress(&self, token: &str, bytes: u64) {
        let now = std::time::Instant::now();
        let delay = {
            let mut map = self.upload_progress.lock();
            if map.len() > 16 {
                map.retain(|_, state| {
                    state.timer_scheduled
                        || state.pending_bytes.is_some()
                        || state.last_sent.is_some_and(|t| {
                            now.saturating_duration_since(t) < UPLOAD_PROGRESS_COALESCE_INTERVAL
                        })
                });
            }
            let entry = map.entry(token.to_owned()).or_default();
            let elapsed = entry.last_sent.map(|t| now.saturating_duration_since(t));
            if elapsed.is_none_or(|d| d >= UPLOAD_PROGRESS_COALESCE_INTERVAL) {
                entry.last_sent = Some(now);
                entry.pending_bytes = None;
                drop(map);
                self.send(vec![UiEvent::Upload {
                    token: token.to_owned(),
                    bytes,
                }]);
                return;
            }
            entry.pending_bytes = Some(bytes);
            if entry.timer_scheduled {
                return;
            }
            entry.timer_scheduled = true;
            UPLOAD_PROGRESS_COALESCE_INTERVAL.saturating_sub(elapsed.unwrap_or(Duration::ZERO))
        };
        let transport = Arc::clone(&self.transport);
        let progress = Arc::clone(&self.upload_progress);
        let token_owned = token.to_owned();
        let flush = move || {
            let bytes = {
                let mut map = progress.lock();
                let Some(entry) = map.get_mut(&token_owned) else {
                    return;
                };
                entry.timer_scheduled = false;
                let Some(bytes) = entry.pending_bytes.take() else {
                    return;
                };
                entry.last_sent = Some(std::time::Instant::now());
                bytes
            };
            transport.send(vec![UiEvent::Upload {
                token: token_owned,
                bytes,
            }]);
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                tokio::time::sleep(delay).await;
                flush();
            });
        } else {
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                flush();
            });
        }
    }

    /// Immediately flushes a terminal upload state (final/100%, done, error, cancel)
    /// with zero delay and clears any pending coalesced progress for `token`.
    pub fn upload_progress_terminal(&self, token: &str, bytes: Option<u64>) {
        self.upload_progress.lock().remove(token);
        if let Some(bytes) = bytes {
            self.send(vec![UiEvent::Upload {
                token: token.to_owned(),
                bytes,
            }]);
        }
    }

    /// Sends one tagged batch; visible to the manager's tests.
    pub(crate) fn send(&self, events: Vec<UiEvent>) {
        self.transport.send(events);
    }

    fn network_recovered(&self) {
        use tauri::Manager;
        if let Some(tg) = self
            .app
            .get()
            .and_then(|app| app.try_state::<crate::tg::Telegram>())
        {
            tg.net.proxy_health.reset();
        }
    }
}

/// Reads one account's update stream. `ui` is that account's sink, tagged
/// with its slot at construction, so every envelope says whose event it is;
/// `online` mirrors the task's liveness for the account list; `on_unread`
/// fires whenever a batch may have moved the unread count, so the manager
/// can recompute the tray total (throttled on its side).
pub async fn run(
    client: Client,
    receiver: mpsc::Receiver<UpdatesLike>,
    db: Db,
    session: Arc<SqliteSession>,
    self_id: i64,
    ui: Arc<UiSink>,
    settings: Arc<Settings>,
    cache_dir: PathBuf,
    downloads: Arc<Semaphore>,
    online: Arc<std::sync::atomic::AtomicBool>,
    generation: u64,
    slot_generation: crate::tg::SlotGenerationGuard,
    message_cache: crate::media_cache::Registry,
    on_unread: impl Fn() + Send + 'static,
) {
    let media_epoch = current_media_copy_epoch(&ui.account);
    // Catch up on what arrived while offline: the message box loads the
    // stored update state and replays the difference, so the cache (and the
    // tray counters) stay honest without opening every chat. The batched
    // writes below absorb the replay flood in one transaction per window.
    let (sync_tx, mut sync_rx) = mpsc::unbounded_channel::<UpdatesSyncEvent>();
    let (meta_tx, mut meta_rx) = mpsc::unbounded_channel::<UpdatesBatchMeta>();
    let configuration = UpdatesConfiguration {
        catch_up: true,
        sync_events: Some(sync_tx),
        batch_meta: Some(meta_tx),
    };
    let mut stream = match client.stream_updates(receiver, configuration).await {
        Ok(stream) => stream,
        Err(_) => {
            online.store(false, Ordering::Relaxed);
            ui.send(vec![UiEvent::Connection { online: false }]);
            return;
        }
    };

    struct AbortOnDrop(tokio::task::JoinHandle<()>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            self.0.abort();
        }
    }

    let _auto_mute = AbortOnDrop(tokio::spawn(run_auto_mute(
        client.clone(),
        db.clone(),
        session.clone(),
        ui.clone(),
        settings.clone(),
        generation,
    )));

    enum ForwardedRaw<T> {
        Batch {
            items: Vec<T>,
            alert_epoch: Option<u64>,
            atomic: bool,
            final_state: Option<UpdatesState>,
        },
        Sync(UpdatesSyncEvent),
        Disconnected,
        Dropped,
    }

    let (raw_tx, mut raw_rx) = tokio::sync::mpsc::channel(MAX_BATCH);
    let _forwarder = AbortOnDrop(tokio::spawn(async move {
        let initial_backoff = Duration::from_secs(1);
        let mut backoff = initial_backoff;
        let mut in_error = false;
        let mut sync_closed = false;
        loop {
            // Pin `stream.next_raw()` inside an inner block so waking on `sync_rx`
            // never cancels an in-flight update fetch, while releasing the mutable
            // borrow of `stream` before reading subsequent items of a multi-item batch.
            let next_res = {
                let next_fut = stream.next_raw();
                tokio::pin!(next_fut);
                loop {
                    tokio::select! {
                        biased;
                        maybe_sync = sync_rx.recv(), if !sync_closed => {
                            match maybe_sync {
                                Some(ev) => {
                                    if raw_tx.send(ForwardedRaw::Sync(ev)).await.is_err() {
                                        return;
                                    }
                                }
                                None => sync_closed = true,
                            }
                        }
                        res = &mut next_fut => break res,
                    }
                }
            };
            match next_res {
                Ok(first_item) => {
                    let alert_epoch = crate::tray::notification_epoch();
                    in_error = false;
                    backoff = initial_backoff;
                    // Drain any sync event emitted before this batch yielded so
                    // checkpoints never overtake the batch that follows them.
                    while !sync_closed {
                        match sync_rx.try_recv() {
                            Ok(ev) => {
                                if raw_tx.send(ForwardedRaw::Sync(ev)).await.is_err() {
                                    return;
                                }
                            }
                            Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                                sync_closed = true;
                                break;
                            }
                        }
                    }
                    let meta = meta_rx.try_recv().ok();
                    let expected_count = meta.as_ref().map_or(1, |m| m.count.max(1));
                    let atomic = meta.as_ref().is_some_and(|m| m.atomic);
                    let final_state = meta.map(|m| m.state);
                    let mut items = Vec::with_capacity(expected_count);
                    items.push(first_item);
                    let mut stream_err = None;
                    for _ in 1..expected_count {
                        match stream.next_raw().await {
                            Ok(next_item) => items.push(next_item),
                            Err(err) => {
                                stream_err = Some(err);
                                break;
                            }
                        }
                    }
                    let incomplete = stream_err.is_some() && items.len() < expected_count;
                    // Never commit a truncated atomic GetDifference batch or its final PTS cursor;
                    // discard incomplete atomic batches and strip final_state on partial non-atomic
                    // batches so reconnect resyncs the gap instead of silently skipping updates.
                    if !(incomplete && atomic) {
                        let safe_final_state = if incomplete { None } else { final_state };
                        if raw_tx
                            .send(ForwardedRaw::Batch {
                                items,
                                alert_epoch,
                                atomic,
                                final_state: safe_final_state,
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    if let Some(err) = stream_err {
                        match err {
                            InvocationError::Dropped(_) => {
                                let _ = raw_tx.send(ForwardedRaw::Dropped).await;
                                break;
                            }
                            other => {
                                if !in_error {
                                    if raw_tx.send(ForwardedRaw::Disconnected).await.is_err() {
                                        break;
                                    }
                                    in_error = true;
                                }
                                let wait = flood_wait_delay(&other).unwrap_or(backoff);
                                tokio::select! {
                                    _ = sleep(wait) => {}
                                    _ = raw_tx.closed() => break,
                                }
                                backoff = (backoff * 2).min(MAX_BACKOFF);
                            }
                        }
                    }
                }
                Err(InvocationError::Dropped(_)) => {
                    let _ = raw_tx.send(ForwardedRaw::Dropped).await;
                    break;
                }
                Err(err) => {
                    if !in_error {
                        if raw_tx.send(ForwardedRaw::Disconnected).await.is_err() {
                            break;
                        }
                        in_error = true;
                    }
                    let wait = flood_wait_delay(&err).unwrap_or(backoff);
                    tokio::select! {
                        _ = sleep(wait) => {}
                        _ = raw_tx.closed() => break,
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
        }
    }));

    let mut online_state = true;
    let mut first_batch = true;
    let mut stashed = None;
    let mut refresh_block_list = true;
    let mut next_block_refresh = tokio::time::Instant::now();
    loop {
        let next_item = if let Some(item) = stashed.take() {
            Some(item)
        } else {
            raw_rx.recv().await
        };

        if let Some(ForwardedRaw::Sync(sync_ev)) = next_item {
            let (state, needs_resync) = match sync_ev {
                UpdatesSyncEvent::SyncAlive { state } => (state, false),
                UpdatesSyncEvent::DifferenceTooLong { state } => (state, true),
            };
            // Persist empty-difference / GetState cursor advances (#026) and
            // restore online status on silent reconnects (#028) without waiting for
            // a non-empty user message. Because `Sync` travels on the same FIFO
            // channel as `Batch`, preceding updates are guaranteed durable first.
            let db_bg = db.clone();
            let state_bg = UpdateState::All(state);
            let generation = slot_generation.clone();
            // Keep the slot generation read-locked while waiting for SQLite
            // and committing. Checking only before the blocking task starts
            // lets an old reconnect advance the cursor after logout.
            let durable = match tokio::task::spawn_blocking(move || {
                generation.run_if_current(|| match db_bg.lock() {
                    Ok(mut conn) => {
                        let mut empty_events = Vec::new();
                        commit_batch(&mut conn, Vec::new(), &[state_bg], &mut empty_events)
                    }
                    Err(err) => {
                        tracing::warn!("sync state persist could not lock db: {err}");
                        false
                    }
                })
            })
            .await
            {
                Ok(Some(durable)) => durable,
                Ok(None) => false,
                Err(err) => {
                    tracing::warn!(%err, "sync state blocking task failed");
                    false
                }
            };
            if !durable {
                return;
            }
            let mut evs = Vec::new();
            if first_batch || !online_state {
                if !online_state {
                    ui.network_recovered();
                }
                first_batch = false;
                online_state = true;
                online.store(true, Ordering::Relaxed);
                refresh_block_list = true;
                next_block_refresh = tokio::time::Instant::now();
                evs.push(UiEvent::Connection { online: true });
            }
            if needs_resync {
                evs.push(UiEvent::ResyncRequired);
            }
            if !evs.is_empty() {
                ui.send(evs);
            }
            continue;
        }

        let (first_items, first_atomic, first_final_state, alert_epoch) = match next_item {
            Some(ForwardedRaw::Batch {
                items,
                atomic,
                final_state,
                alert_epoch,
            }) => (items, atomic, final_state, alert_epoch),
            // The network task is gone (sign-out or shutdown): nothing to read.
            Some(ForwardedRaw::Dropped) | None => {
                online.store(false, Ordering::Relaxed);
                return;
            }
            Some(ForwardedRaw::Disconnected) => {
                if online_state {
                    online_state = false;
                    online.store(false, Ordering::Relaxed);
                    ui.send(vec![UiEvent::Connection { online: false }]);
                }
                continue;
            }
            Some(ForwardedRaw::Sync(_)) => unreachable!(),
        };

        let mut watermark = BatchWatermark::default();
        let mut events = Vec::new();
        let mut ops = Vec::new();
        let mut media = Vec::new();
        let mut block_changes = Vec::new();
        let mut batch_updates = first_items.len();
        if first_batch || !online_state {
            if !online_state {
                ui.network_recovered();
            }
            first_batch = false;
            online_state = true;
            online.store(true, Ordering::Relaxed);
            refresh_block_list = true;
            next_block_refresh = tokio::time::Instant::now();
            events.push(UiEvent::Connection { online: true });
        }
        for (raw, state, peers) in first_items {
            watermark.observe(&state);
            let update = Update::from_raw(&client, raw, state, peers);
            apply(
                &mut ops,
                &mut media,
                &mut block_changes,
                &mut events,
                update,
                &settings,
                &ui,
                self_id,
            );
        }
        // An atomic difference response (`GetDifference` / `GetChannelDifference`) commits
        // ALL of its rows together with its exact final state in ONE transaction (#025),
        // never splitting mid-response across `MAX_BATCH`. Non-atomic live socket packets
        // still coalesce within `BATCH_WINDOW` up to `MAX_BATCH`.
        let mut final_full_state = if first_atomic {
            first_final_state
        } else {
            None
        };
        if !first_atomic {
            let deadline = tokio::time::Instant::now() + BATCH_WINDOW;
            while batch_updates < MAX_BATCH {
                match tokio::time::timeout_at(deadline, raw_rx.recv()).await {
                    Ok(Some(ForwardedRaw::Batch {
                        items,
                        atomic: false,
                        alert_epoch: next_epoch,
                        ..
                    })) if next_epoch == alert_epoch => {
                        batch_updates += items.len();
                        for (raw, state, peers) in items {
                            watermark.observe(&state);
                            let update = Update::from_raw(&client, raw, state, peers);
                            apply(
                                &mut ops,
                                &mut media,
                                &mut block_changes,
                                &mut events,
                                update,
                                &settings,
                                &ui,
                                self_id,
                            );
                        }
                    }
                    Ok(Some(edge)) => {
                        stashed = Some(edge);
                        break;
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
        if first_atomic {
            filter_difference_activity(&mut ops, &mut events);
        }
        // Coalesce/dedup the batch's cache ops, preserving arrival order for
        // everything that is not merged (see `coalesce_ops` for the per-type
        // safety rules: adjacent bumps/disjoint Saves, max ReadOutbox per peer).
        let merged = coalesce_ops(ops);
        let may_change_auto_mute = auto_mute_may_change(&merged);
        let mut auto_mute_changed = false;
        // The watermark of EVERY message box the batch touched (F-1: a mixed
        // private+channel batch must not leave a box behind). For an atomic
        // difference response, persist its exact post-response `UpdatesState`
        // so all rows commit atomically with the final cursor (#025).
        let states = if let Some(full) = final_full_state.take() {
            vec![UpdateState::All(full)]
        } else {
            watermark.into_states()
        };
        // One transaction for the whole batch, operations in arrival order: a
        // burst costs one commit, not one per message. The watermark writes
        // ride the SAME transaction, so a rollback rewinds the state too and
        // the same updates are retried on the next connection instead of being
        // skipped. CRITICAL: an empty `merged` with a non-empty watermark still
        // needs the transaction (a box advance can produce no cache op), hence
        // `||` — not `!merged.is_empty()` alone.
        let mut durable = true;
        let mut edited_media = Vec::new();
        if !merged.is_empty() || !states.is_empty() {
            let db_bg = db.clone();
            let generation = slot_generation.clone();
            let auto_mute_enabled = settings.snapshot().auto_mute_new_chats;
            let mut events_bg = std::mem::take(&mut events);
            // The generation guard must cover the entire SQLite wait and
            // transaction; otherwise a stale update batch can write after
            // logout while queued on the DB mutex.
            match tokio::task::spawn_blocking(move || {
                generation.run_if_current(|| {
                    let (ok, auto_mute_changed, media_edits) = match db_bg.lock() {
                        Ok(mut conn) => match auto_mute::sync_policy(&conn, auto_mute_enabled) {
                            Ok(()) => {
                                let may_wake = if may_change_auto_mute {
                                    match auto_mute_wake_needed(&conn, &merged) {
                                        Ok(may_wake) => may_wake,
                                        Err(err) => {
                                            tracing::warn!(%err, "could not check automatic mute queue wake");
                                            true
                                        }
                                    }
                                } else {
                                    false
                                };
                                let (committed, media_edits) = commit_batch_with_media_edits(
                                    &mut conn,
                                    merged,
                                    &states,
                                    &mut events_bg,
                                );
                                if committed {
                                    enrich_message_peer_flags_conn(&conn, &mut events_bg);
                                }
                                (committed, committed && may_wake, media_edits)
                            }
                            Err(err) => {
                                tracing::warn!(%err, "could not sync automatic mute policy");
                                (false, false, Vec::new())
                            }
                        },
                        Err(err) => {
                            tracing::warn!("update batch could not lock the database: {err}");
                            (false, false, Vec::new())
                        }
                    };
                    (ok, events_bg, auto_mute_changed, media_edits)
                })
            })
            .await
            {
                Ok(Some((ok, evs, wake_auto_mute, media_edits))) => {
                    durable = ok;
                    events = evs;
                    auto_mute_changed = wake_auto_mute;
                    edited_media = media_edits;
                }
                Ok(None) => durable = false,
                Err(err) => {
                    durable = false;
                    tracing::warn!("update batch blocking task failed: {err}");
                }
            }
        }
        if !durable {
            // The in-memory message box has already advanced past this batch.
            // Continuing would let a later sync persist state covering work
            // that was never committed (N-02). Drop the connection so the
            // supervisor rebuilds it and catch_up resumes from the last
            // durable watermark instead of skipping the failed batch.
            //
            // Do not publish `online: false` during the immediate rebuild.
            // The new task publishes `online: true` with its first durable batch.
            return;
        }
        cleanup_edited_message_cache(
            &cache_dir,
            &ui.account,
            &message_cache,
            &slot_generation,
            edited_media,
        );
        if auto_mute_changed {
            settings.wake_auto_mute();
        }
        // Transient indicators (presence/typing) collapse to the last value
        // per peer within the batch window; every other event keeps its place.
        dedup_ephemeral_events(&mut events);
        // Preservation tasks and UI events are published only for durable
        // rows. A rolled-back batch is replayed later, so its effects must not
        // leak into the window as if it had been saved. (The !durable case
        // returned above, so everything below is durable by construction.)
        spawn_media_copies(
            &db,
            &client,
            &session,
            &cache_dir,
            &downloads,
            &ui,
            generation,
            media_epoch,
            media,
        );
        // Notifications also wait for durability: a rolled-back message
        // must not ring as if it had been stored.
        let mut block_snapshot = apply_block_changes(&ui.block_list, block_changes);
        let privacy = settings.snapshot();
        if privacy.hide_blocked_messages
            && refresh_block_list
            && tokio::time::Instant::now() >= next_block_refresh
        {
            next_block_refresh = tokio::time::Instant::now() + Duration::from_secs(30);
            if let Ok(Ok(snapshot)) =
                tokio::time::timeout(Duration::from_secs(3), ui.block_list.refresh(&client, true))
                    .await
            {
                block_snapshot = Some(snapshot);
                refresh_block_list = false;
            }
        }
        if let Some(snapshot) = block_snapshot {
            // The window applies the same list before projecting this batch's messages.
            events.insert(0, snapshot.into());
        }
        let notify_epoch = (!privacy.streamer_mode)
            .then(|| alert_epoch.filter(|_| alert_epoch == crate::tray::notification_epoch()))
            .flatten();
        let needs_classify = privacy.hide_blocked_messages;
        let has_fresh_alerts = notify_epoch.is_some()
            && !fresh_message_notifications(
                &events,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0),
            )
            .is_empty();
        if needs_classify || has_fresh_alerts {
            let db_bg = db.clone();
            let ui_bg = ui.clone();
            let mut events_bg = std::mem::take(&mut events);
            let hide_replies = privacy.hide_blocked_replies;
            if let Ok(evs) = tokio::task::spawn_blocking(move || {
                if needs_classify {
                    classify_blocked_messages(
                        &ui_bg.block_list,
                        &db_bg,
                        &mut events_bg,
                        hide_replies,
                    );
                }
                if let Some(epoch) = notify_epoch {
                    notify_new(&ui_bg, &db_bg, &events_bg, epoch);
                }
                events_bg
            })
            .await
            {
                events = evs;
            }
        }
        if privacy.streamer_mode
            || alert_epoch.is_none()
            || alert_epoch != crate::tray::notification_epoch()
        {
            silence_delayed_alerts(&mut events);
        }
        // Messages arriving, being read or deleted move the unread count.
        let unread_moved = events.iter().any(changed_unread);
        ui.send(events);
        if unread_moved {
            on_unread();
        }
    }
}

/// Replays the batch's cache ops and persists every touched message box's
/// watermark inside ONE transaction on the already-locked connection. Returns
/// `false` (rolling the whole transaction back) if any op, any watermark write
/// or the commit fails: the watermark advances only together with the committed
/// cache work, never ahead of it. `events` collects the replay-produced refresh
/// events (poll updates); on failure the caller drops them with the batch.
fn remove_edited_message_cache_files(
    root: &Path,
    slot: &str,
    registry: &crate::media_cache::Registry,
    edits: &[(i64, i32)],
) -> Result<(), crate::error::UiError> {
    let mut by_peer = HashMap::<i64, Vec<i32>>::new();
    for &(peer_id, message_id) in edits {
        by_peer.entry(peer_id).or_default().push(message_id);
    }
    for (peer_id, mut message_ids) in by_peer {
        message_ids.sort_unstable();
        message_ids.dedup();
        let lease = registry.evict(slot, peer_id, &message_ids)?;
        let _lease = lease;
        let removed = crate::media_cache::remove(root, slot, peer_id, message_ids)?;
        if removed.failed_paths > 0 {
            tracing::warn!(
                slot,
                peer_id,
                failed_paths = removed.failed_paths,
                "some edited message media cache paths could not be removed"
            );
        }
    }
    Ok(())
}

fn cleanup_edited_message_cache(
    cache_dir: &Path,
    slot: &str,
    registry: &crate::media_cache::Registry,
    generation: &crate::tg::SlotGenerationGuard,
    edits: Vec<(i64, i32)>,
) {
    if edits.is_empty() {
        return;
    }
    let Some(root) = cache_dir.parent().map(Path::to_path_buf) else {
        tracing::warn!(slot, "edited message cache directory has no media root");
        return;
    };
    let slot = slot.to_owned();
    let registry = registry.clone();
    let generation = generation.clone();
    tokio::spawn(async move {
        // A media request may have acquired the cache key just before the
        // remote edit arrived. Retry briefly after its lease drops instead of
        // serving the old bytes on the next open.
        for _ in 0..100 {
            let root = root.clone();
            let slot = slot.clone();
            let registry = registry.clone();
            let generation = generation.clone();
            let edits = edits.clone();
            let slot_for_task = slot.clone();
            match tokio::task::spawn_blocking(move || {
                generation.run_if_current(|| {
                    remove_edited_message_cache_files(&root, &slot_for_task, &registry, &edits)
                })
            })
            .await
            {
                Ok(Some(Ok(()))) | Ok(None) => return,
                Ok(Some(Err(error))) if error.code == "MEDIA_CACHE_BUSY" => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Ok(Some(Err(error))) => {
                    tracing::warn!(
                        slot,
                        code = error.code,
                        "could not remove edited message media cache"
                    );
                    return;
                }
                Err(error) => {
                    tracing::warn!(%error, slot, "edited message cache cleanup task failed");
                    return;
                }
            }
        }
        tracing::warn!(slot, "edited message cache remained busy during cleanup");
    });
}

fn commit_batch(
    conn: &mut rusqlite::Connection,
    merged: Vec<CacheOp>,
    states: &[UpdateState],
    events: &mut Vec<UiEvent>,
) -> bool {
    commit_batch_with_media_edits(conn, merged, states, events).0
}

fn commit_batch_with_media_edits(
    conn: &mut rusqlite::Connection,
    merged: Vec<CacheOp>,
    states: &[UpdateState],
    events: &mut Vec<UiEvent>,
) -> (bool, Vec<(i64, i32)>) {
    let tx = match conn.transaction() {
        Ok(tx) => tx,
        Err(err) => {
            tracing::warn!("update batch could not start a transaction: {err}");
            return (false, Vec::new());
        }
    };
    let mut ctx = ReplayContext::default();
    let mut touched_outbox: HashSet<i64> = HashSet::new();
    for op in &merged {
        match op {
            CacheOp::ReadOutbox { peer_id, .. } | CacheOp::Receipt { peer_id, .. } => {
                touched_outbox.insert(*peer_id);
            }
            _ => {}
        }
    }
    for ev in events.iter() {
        if let UiEvent::ReadOutbox { peer_id, .. } = ev {
            touched_outbox.insert(*peer_id);
        }
    }
    for peer_id in touched_outbox {
        let floor = match cache::read_outbox_floor(&tx, peer_id) {
            Ok(floor) => floor,
            Err(err) => {
                tracing::warn!("read_outbox floor lookup failed; batch rolled back: {err}");
                return (false, Vec::new());
            }
        };
        ctx.outbox_floor.insert(peer_id, floor);
    }
    for op in merged {
        // Poll updates produce their refresh HERE, after the merge is written:
        // the event is the re-read row.
        match replay_with_ctx(&tx, op, &mut ctx) {
            Ok(mut replayed) => events.append(&mut replayed),
            Err(err) => {
                tracing::warn!("update replay failed; batch rolled back: {err}");
                return (false, Vec::new());
            }
        }
    }
    // Deduplicate repeated / non-advancing read-outbox events per peer so
    // the UI never bumps last-read timestamps without a genuinely new read.
    if !events.is_empty() {
        let mut emitted_outbox_max: HashMap<i64, i32> = HashMap::new();
        events.retain(|ev| {
            let UiEvent::ReadOutbox {
                peer_id, max_id, ..
            } = ev
            else {
                return true;
            };
            let floor = ctx.outbox_floor.get(peer_id).copied().unwrap_or(0);
            let emitted = emitted_outbox_max.get(peer_id).copied().unwrap_or(floor);
            if *max_id <= emitted {
                return false;
            }
            emitted_outbox_max.insert(*peer_id, *max_id);
            true
        });
    }
    // Incoming receipts are generated one-to-one with ReadInbox ops, before
    // replay. Skip only the obsolete ones and keep all accepted event positions.
    if !ctx.stale_inbox.is_empty() {
        let mut index = 0;
        events.retain(|ev| {
            if !matches!(ev, UiEvent::ReadInbox { .. }) {
                return true;
            }
            let keep = !ctx.stale_inbox.contains(&index);
            index += 1;
            keep
        });
    }
    // Each Save/Edit row has one Message/Edited event, in arrival order even
    // after Save coalescing. Poll refreshes are appended after those events.
    // Match by occurrence, not by message ID or text: a stale edit can come
    // before or after an accepted version of the very same message.
    if !ctx.stale_rows.is_empty() {
        let mut index = 0;
        events.retain(|ev| {
            if !matches!(ev, UiEvent::Message { .. } | UiEvent::Edited { .. }) {
                return true;
            }
            let keep = !ctx.stale_rows.contains(&index);
            index += 1;
            keep
        });
    }
    if let Err(err) = resolve_deletion_events(&tx, events) {
        tracing::warn!("local deletion lookup failed; batch rolled back: {err}");
        return (false, Vec::new());
    }
    if let Err(err) = append_deletion_badges(&tx, ctx.deletion_badges, events) {
        tracing::warn!("update deletion badge lookup failed; batch rolled back: {err}");
        return (false, Vec::new());
    }
    // The watermark rides the same transaction: a failure here rolls back the
    // ops above too (dropping `tx` without a commit rolls back).
    for state in states {
        if let Err(err) = write_update_state_in_tx(&tx, state) {
            tracing::warn!("update watermark write failed; batch rolled back: {err}");
            return (false, Vec::new());
        }
    }
    if let Err(err) = tx.commit() {
        tracing::warn!("update batch commit failed: {err}");
        return (false, Vec::new());
    }
    ctx.media_edits.sort_unstable();
    ctx.media_edits.dedup();
    (true, ctx.media_edits)
}

/// Local operations and history reconciliation must publish the same retention
/// choices and absolute badges. Prepare them before committing any changes.
pub(crate) fn deletion_events(
    conn: &rusqlite::Connection,
    peer_id: i64,
    ids: Vec<i32>,
    save: bool,
    changed: Vec<i64>,
) -> rusqlite::Result<Vec<UiEvent>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut events = vec![UiEvent::Deleted {
        peer_id: Some(peer_id),
        ids,
        keep_locally: Some(save),
    }];
    resolve_deletion_events(conn, &mut events)?;
    append_deletion_badges(conn, changed, &mut events)?;
    Ok(events)
}

/// Consult the final transaction state for replays. The UI holding a stale
/// history page may have missed the original command entirely.
fn resolve_deletion_events(
    conn: &rusqlite::Connection,
    events: &mut Vec<UiEvent>,
) -> rusqlite::Result<()> {
    if !events
        .iter()
        .any(|ev| matches!(ev, UiEvent::Deleted { .. }))
    {
        return Ok(());
    }
    let mut updated = Vec::with_capacity(events.len());
    let mut deleted = HashSet::new();
    for event in std::mem::take(events) {
        let UiEvent::Deleted {
            peer_id,
            ids,
            keep_locally,
        } = event
        else {
            // A duplicate after its deletion can match an earlier accepted
            // message byte-for-byte. Preserve only the pre-delete event.
            if let UiEvent::Message { message, .. } | UiEvent::Edited { message } = &event
                && (deleted.contains(&(Some(message.peer_id), message.id))
                    || (message.peer_id > cache::CHANNEL_ID_CEILING
                        && deleted.contains(&(None, message.id))))
            {
                continue;
            }
            updated.push(event);
            continue;
        };
        let choices = cache::deletion_choices(conn, peer_id, &ids)?;
        // Group only within this event. Keep all unrelated events, including
        // edits and receipts for other peers, in their original positions.
        let mut groups: Vec<(Option<bool>, Vec<i32>)> = Vec::with_capacity(3);
        for id in ids {
            deleted.insert((peer_id, id));
            let keep = choices.get(&id).copied().or(keep_locally);
            if let Some((_, batch)) = groups.iter_mut().find(|(choice, _)| *choice == keep) {
                batch.push(id);
            } else {
                groups.push((keep, vec![id]));
            }
        }
        updated.extend(
            groups
                .into_iter()
                .map(|(keep_locally, ids)| UiEvent::Deleted {
                    peer_id,
                    ids,
                    keep_locally,
                }),
        );
    }
    *events = updated;
    Ok(())
}

/// A deletion can reduce unread without touching the preview. Publish the
/// absolute count after all reads and incoming messages in this batch. This
/// is UI-only and must never advance read_inbox_max_id or clear ghost mode.
fn append_deletion_badges(
    conn: &rusqlite::Connection,
    peers: impl IntoIterator<Item = i64>,
    events: &mut Vec<UiEvent>,
) -> rusqlite::Result<()> {
    let mut peers = peers.into_iter().peekable();
    if peers.peek().is_none() {
        return Ok(());
    }
    let mut query =
        conn.prepare_cached("SELECT unread, unread_mark FROM dialogs WHERE peer_id = ?1")?;
    for peer_id in peers {
        let badge = query
            .query_row([peer_id], |row| {
                Ok((row.get::<_, i32>(0)?, row.get::<_, bool>(1)?))
            })
            .optional()?;
        if let Some((still_unread, marked)) = badge {
            events.push(UiEvent::ReadInbox {
                peer_id,
                still_unread,
            });
            // Main clears the manual mark on ReadInbox(0). A deletion keeps it.
            if still_unread == 0 && marked {
                events.push(UiEvent::UnreadMark {
                    peer_id,
                    unread_mark: true,
                });
            }
        }
    }
    Ok(())
}

/// Coalesces and deduplicates a batch's cache ops WITHOUT changing the final
/// database state or the arrival order of anything that is not merged:
///
/// * adjacent per-peer `BumpUnread` bumps sum into one UPDATE (a ReadInbox or
///   mark between bumps keeps its place — see the Read* dedup below);
/// * adjacent `Save`s merge ONLY when their `(peer_id, id)` sets are disjoint:
///   the upserts and the per-row preview guards are then independent, so the
///   merged op replays identically. Same-id adjacency is kept separate (the
///   replay-time `known` set picks a different preview guard), and an edit
///   series is made of distinct edit ops, so it is NEVER merged —
///   merging would let a later capture read a stale row and lose a version.
/// * Inbox receipts stay in order. A stale position must be rejected at its
///   actual replay point, including its paired event, and an earlier full
///   read can clear a manual mark before a later partial read.
/// * `ReadOutbox` per peer keeps the LAST occurrence carrying the MAX of the
///   duplicates: the replay is `MAX(read_outbox, ?)`, so the merged value gives
///   the same final column even if the pushes arrived out of order.
///
/// `LastSeen` and `Receipt` are deliberately NOT deduplicated: `note_last_seen`
/// keeps a precise timestamp against a later fuzzy (at=0) status, so dropping
/// an intermediate update loses it; `log_read_receipt` is an append-only spy
/// history. `Edit`, `PollUpdate`, `MarkDeleted`/`Delete`, `Reactions`
/// and `Archive` are never merged (order/identity sensitive).
fn coalesce_ops(ops: Vec<CacheOp>) -> Vec<CacheOp> {
    if ops.len() < 2 {
        return ops;
    }
    // Pass 1 — per-peer outbox dedup, last occurrence carries the maximum.
    let mut last_outbox: HashMap<i64, (usize, i32)> = HashMap::new();
    for (index, op) in ops.iter().enumerate() {
        if let CacheOp::ReadOutbox { peer_id, max_id } = op {
            let slot = last_outbox.entry(*peer_id).or_insert((index, *max_id));
            slot.0 = index;
            slot.1 = slot.1.max(*max_id);
        }
    }
    // Pass 2 — contiguous Save/BumpUnread coalescing.
    // `Save` writes `messages` + `dialogs.last_*` and `BumpUnread` updates only
    // `dialogs.unread`, so they commute across a contiguous Save/BumpUnread run:
    // alternating `[Save, BumpUnread, Save, BumpUnread]` coalesces into one
    // disjoint `Save` plus one summed `BumpUnread` per peer.
    let mut merged: Vec<CacheOp> = Vec::with_capacity(ops.len());
    // Index and accumulated `(peer_id, id)` keys of the active `Save` op in the
    // current contiguous `Save`/`BumpUnread` run, kept in step as `Save`s merge
    // so a run of N Saves stays O(total rows).
    let mut active_save_idx: Option<usize> = None;
    let mut save_keys: std::collections::HashSet<(i64, i32)> = std::collections::HashSet::new();
    // Per-peer index of the active `BumpUnread` op in the current contiguous
    // `Save`/`BumpUnread` run.
    let mut bump_indices: HashMap<i64, usize> = HashMap::new();
    for (index, mut op) in ops.into_iter().enumerate() {
        if let CacheOp::ReadOutbox { peer_id, max_id } = &mut op {
            let (last, max) = last_outbox[peer_id];
            if last != index {
                continue;
            }
            *max_id = max;
        }
        match op {
            CacheOp::BumpUnread {
                peer_id,
                delta,
                msg_ids,
            } => {
                if let Some(&idx) = bump_indices.get(&peer_id) {
                    if let CacheOp::BumpUnread {
                        delta: sum,
                        msg_ids: prev_ids,
                        ..
                    } = &mut merged[idx]
                    {
                        if prev_ids.is_empty() == msg_ids.is_empty() {
                            *sum += delta;
                            prev_ids.extend(msg_ids);
                            continue;
                        }
                    }
                }
                bump_indices.insert(peer_id, merged.len());
                merged.push(CacheOp::BumpUnread {
                    peer_id,
                    delta,
                    msg_ids,
                });
            }
            CacheOp::Save(rows) => {
                let merge_idx = active_save_idx.filter(|_| {
                    rows.iter()
                        .all(|row| !save_keys.contains(&(row.peer_id, row.id)))
                });
                if let Some(idx) = merge_idx {
                    save_keys.extend(rows.iter().map(|row| (row.peer_id, row.id)));
                    if let CacheOp::Save(prev_rows) = &mut merged[idx] {
                        // Move, not clone: the merged payload owns its rows.
                        prev_rows.extend(rows);
                    }
                    continue;
                }
                save_keys.clear();
                save_keys.extend(rows.iter().map(|row| (row.peer_id, row.id)));
                active_save_idx = Some(merged.len());
                merged.push(CacheOp::Save(rows));
            }
            other => {
                active_save_idx = None;
                save_keys.clear();
                bump_indices.clear();
                merged.push(other);
            }
        }
    }
    merged
}

/// Collapses transient presence/typing indicators to their LAST value within
/// the batch: Presence per peer, Typing per `(peer, topic, user)` (a group has several
/// typists — per-peer alone would drop the others). The last occurrence keeps
/// its place; earlier duplicates are removed and every other event keeps its
/// arrival order. These indicators are ephemeral: only the latest value can
/// still be on screen when the batch lands, so the skipped intermediates are
/// invisible. Message/Edited/Deleted/Read*/poll events are never touched.
fn dedup_ephemeral_events(events: &mut Vec<UiEvent>) {
    if events.len() < 2 {
        return;
    }
    let mut last_presence: HashMap<i64, usize> = HashMap::new();
    let mut last_typing: HashMap<(i64, Option<i32>, i64), usize> = HashMap::new();
    for (index, event) in events.iter().enumerate() {
        match event {
            UiEvent::Presence { peer_id, .. } => {
                last_presence.insert(*peer_id, index);
            }
            UiEvent::Typing {
                peer_id,
                user_id,
                topic_id,
                ..
            } => {
                last_typing.insert((*peer_id, *topic_id, *user_id), index);
            }
            _ => {}
        }
    }
    let mut index = 0;
    events.retain(|event| {
        let keep = match event {
            UiEvent::Presence { peer_id, .. } => last_presence.get(peer_id) == Some(&index),
            UiEvent::Typing {
                peer_id,
                user_id,
                topic_id,
                ..
            } => last_typing.get(&(*peer_id, *topic_id, *user_id)) == Some(&index),
            _ => true,
        };
        index += 1;
        keep
    });
}

/// The durable watermark carried by one raw update: the state up to and
/// including that update, suitable for `Session::set_update_state`. Updates
/// without a message-box change (typing, presence, …) carry no pts/qts advance
/// and return `None`, so they never push the persisted state past committed
/// message work.
fn update_watermark(state: &State) -> Option<UpdateState> {
    match state.message_box {
        Some(MessageBox::Common { pts }) => Some(UpdateState::Primary {
            pts,
            date: state.date,
            seq: state.seq,
        }),
        Some(MessageBox::Secondary { qts }) => Some(UpdateState::Secondary { qts }),
        Some(MessageBox::Channel { channel_id, pts }) => Some(UpdateState::Channel {
            id: channel_id,
            pts,
        }),
        None => None,
    }
}

/// Accumulates the durable watermark of every message box touched by a batch.
/// Each raw update advances exactly ONE box (or none); persisting only the
/// last one would leave the others behind and replay them on reconnect (F-1).
#[derive(Default)]
struct BatchWatermark {
    primary: Option<UpdateState>,
    secondary: Option<UpdateState>,
    channels: HashMap<i64, UpdateState>,
}

impl BatchWatermark {
    fn observe(&mut self, state: &State) {
        match update_watermark(state) {
            Some(UpdateState::Primary { pts, date, seq }) => {
                self.primary = Some(UpdateState::Primary { pts, date, seq });
            }
            Some(UpdateState::Secondary { qts }) => {
                self.secondary = Some(UpdateState::Secondary { qts });
            }
            Some(UpdateState::Channel { id, pts }) => {
                self.channels.insert(id, UpdateState::Channel { id, pts });
            }
            _ => {}
        }
    }

    fn into_states(self) -> Vec<UpdateState> {
        let mut states = Vec::new();
        if let Some(state) = self.primary {
            states.push(state);
        }
        if let Some(state) = self.secondary {
            states.push(state);
        }
        states.extend(self.channels.into_values());
        states
    }
}

/// Whether an event can move the unread number of any account.
fn changed_unread(event: &UiEvent) -> bool {
    matches!(
        event,
        UiEvent::Message { .. }
            | UiEvent::Deleted { .. }
            | UiEvent::ReadOutbox { .. }
            | UiEvent::ReadInbox { .. }
            | UiEvent::UnreadMark { .. }
            | UiEvent::DialogArchived { .. }
            | UiEvent::DialogMuted { .. }
    )
}

/// Whether an incoming message is fresh enough to ring. Catch-up replay can
/// deliver messages minutes or hours old (the account was lazy/offline); only
/// recent ones deserve a toast. A future date (clock skew) counts as fresh, so
/// a slightly-ahead server never silences a live message.
fn message_is_fresh(date: i64, now: i64) -> bool {
    date >= now - NOTIFY_MAX_AGE_SECS
}

/// The incoming messages of a batch that are fresh enough to notify, in arrival
/// order. This is the catch-up age-gate: grammers replays the offline difference
/// through the SAME stream as live updates (no phase marker), so freshness by
/// `message.date` is what separates a stale replay from live news. Non-message
/// events are ignored here (only new messages ring).
fn fresh_message_notifications(
    events: &[UiEvent],
    now: i64,
) -> Vec<(&MessageRow, &PeerSummary, Option<i32>)> {
    // A difference may contain creation, edits, a repeated creation and a
    // deletion in one batch. Only the final visible version should ring.
    let mut deleted = HashSet::new();
    let mut latest = HashMap::new();
    for event in events {
        match event {
            UiEvent::Deleted { peer_id, ids, .. } => {
                deleted.extend(ids.iter().map(|id| (*peer_id, *id)));
            }
            UiEvent::Edited { message } => {
                latest.insert((message.peer_id, message.id), message);
            }
            _ => {}
        }
    }
    let mut seen = FxHashSet::default();
    events
        .iter()
        .filter_map(|event| match event {
            UiEvent::Message {
                message,
                peer,
                topic_id,
                hidden_by_block_list,
                silent,
                archived,
                muted,
            } if silent != &Some(true)
                && archived != &Some(true)
                && muted != &Some(true)
                && hidden_by_block_list != &Some(true)
                && message_is_fresh(message.date, now) =>
            {
                let key = (message.peer_id, message.id);
                if !seen.insert(key)
                    || deleted.contains(&(Some(message.peer_id), message.id))
                    || (message.peer_id > cache::CHANNEL_ID_CEILING
                        && deleted.contains(&(None, message.id)))
                {
                    return None;
                }
                let current = latest
                    .get(&key)
                    .copied()
                    .map(Box::as_ref)
                    .unwrap_or(message.as_ref());
                (!current.outgoing && !current.deleted).then_some((
                    current,
                    peer.as_ref(),
                    *topic_id,
                ))
            }
            _ => None,
        })
        .collect()
}

fn silence_delayed_alerts(events: &mut [UiEvent]) {
    for event in events {
        if let UiEvent::Message { silent, .. } = event {
            *silent = Some(true);
        }
    }
}

fn notify_new(ui: &UiSink, db: &Db, events: &[UiEvent], alert_epoch: u64) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Skip stale catch-up replays and silent messages (#042); live fresh
    // messages ring with topic awareness (#041).
    for (message, peer, topic_id) in fresh_message_notifications(events, now) {
        ui.notify(
            db,
            message,
            peer,
            topic_id,
            &message.sender_name,
            alert_epoch,
        );
    }
}

fn classify_blocked_messages(
    list: &BlockList,
    db: &Db,
    events: &mut [UiEvent],
    hide_replies: bool,
) {
    let Ok(conn) = db.lock() else { return };
    for event in events {
        if let UiEvent::Message {
            message,
            hidden_by_block_list,
            ..
        } = event
        {
            *hidden_by_block_list = list.hides(&conn, message, hide_replies).then_some(true);
        }
    }
}

fn enrich_message_peer_flags_conn(conn: &rusqlite::Connection, events: &mut [UiEvent]) {
    let mut peer_ids: Vec<i64> = events
        .iter()
        .filter_map(|e| match e {
            UiEvent::Message { message, .. } => Some(message.peer_id),
            _ => None,
        })
        .collect();
    if peer_ids.is_empty() {
        return;
    }
    peer_ids.sort_unstable();
    peer_ids.dedup();
    let Ok(meta) = cache::dialog_message_meta(conn, &peer_ids) else {
        return;
    };
    for event in events {
        if let UiEvent::Message {
            message,
            archived,
            muted,
            ..
        } = event
        {
            if let Some(&(is_archived, is_muted)) = meta.get(&message.peer_id) {
                *archived = Some(is_archived);
                *muted =
                    Some(is_muted || auto_mute::pending(conn, message.peer_id).unwrap_or(false));
            }
        }
    }
}

fn apply_block_changes(
    list: &BlockList,
    changes: Vec<(i64, bool)>,
) -> Option<BlockedPeersSnapshot> {
    let mut snapshot = None;
    for (peer, blocked) in changes {
        if let Some(next) = list.set(peer, blocked) {
            snapshot = Some(next);
        }
    }
    snapshot
}

pub(crate) fn sanitize_notification_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len());
    let mut mark_run = 0u8;
    let mut zwj_run = 0u8;
    let mut vs_run = 0u8;
    let mut wide_run = 0u8;

    for ch in raw.chars() {
        let cp = ch as u32;
        if matches!(cp, 0x09 | 0x0A | 0x0D | 0x2028 | 0x2029 | 0x2800) {
            mark_run = 0;
            zwj_run = 0;
            vs_run = 0;
            wide_run = 0;
            if !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }
        if cp < 0x20
            || (0x7F..=0x9F).contains(&cp)
            || matches!(
                cp,
                0x00AD
                    | 0x034F
                    | 0x061C
                    | 0x115F
                    | 0x1160
                    | 0x17B4..=0x17B5
                    | 0x180B..=0x180F
                    | 0x200B..=0x200C
                    | 0x200E..=0x200F
                    | 0x202A..=0x202E
                    | 0x2060..=0x206F
                    | 0x3164
                    | 0xFDD0..=0xFDEF
                    | 0xFEFF
                    | 0xFFA0
                    | 0xFFF9..=0xFFFB
                    | 0xFFFE..=0xFFFF
                    | 0x1D173..=0x1D17A
                    | 0xE0000..=0xE007F
            )
        {
            continue;
        }
        if (0x12000..=0x1254F).contains(&cp)
            || (0x13000..=0x1467F).contains(&cp)
            || matches!(
                cp,
                0xFDFA | 0xFDFB | 0xFDFD | 0xA9C1..=0xA9C5 | 0x0BF5 | 0x0BF8 | 0x0C7F | 0x102A
            )
        {
            mark_run = 0;
            zwj_run = 0;
            vs_run = 0;
            if wide_run < 3 {
                out.push('□');
                wide_run += 1;
            }
            continue;
        }
        if matches!(cp, 0x2E3A | 0x2E3B) {
            mark_run = 0;
            zwj_run = 0;
            vs_run = 0;
            if wide_run < 3 {
                out.push('—');
                wide_run += 1;
            }
            continue;
        }
        if cp == 0x200D {
            wide_run = 0;
            if zwj_run < 1 {
                out.push(ch);
                zwj_run += 1;
            }
            continue;
        }
        if matches!(cp, 0xFE0E | 0xFE0F) {
            wide_run = 0;
            if vs_run < 1 {
                out.push(ch);
                vs_run += 1;
            }
            continue;
        }
        if matches!(
            cp,
            0x0300..=0x036F
                | 0x0483..=0x0489
                | 0x0591..=0x05C7
                | 0x0610..=0x061A
                | 0x064B..=0x065F
                | 0x0670
                | 0x06D6..=0x06ED
                | 0x0711
                | 0x0730..=0x074A
                | 0x0900..=0x0903
                | 0x093A..=0x0957
                | 0x0962..=0x0963
                | 0x0981..=0x0983
                | 0x09BC..=0x09CD
                | 0x0C3E..=0x0C4D
                | 0x0C55..=0x0C56
                | 0x0E31
                | 0x0E34..=0x0E3A
                | 0x0E47..=0x0E4E
                | 0x0F18..=0x0F19
                | 0x0F35
                | 0x0F37
                | 0x0F39
                | 0x0F71..=0x0F84
                | 0x0F8D..=0x0FBC
                | 0x102B..=0x103E
                | 0x1056..=0x108F
                | 0x109A..=0x109D
                | 0x17B6..=0x17D3
                | 0x17DD
                | 0x1AB0..=0x1AFF
                | 0x1DC0..=0x1DFF
                | 0x20D0..=0x20FF
                | 0x2DE0..=0x2DFF
                | 0xA66F..=0xA67F
                | 0xFE00..=0xFE0D
                | 0xFE20..=0xFE2F
                | 0x1D165..=0x1D1AD
                | 0xE0100..=0xE01EF
        ) {
            wide_run = 0;
            if mark_run < 2 {
                out.push(ch);
                mark_run += 1;
            }
            continue;
        }
        out.push(ch);
        mark_run = 0;
        zwj_run = 0;
        vs_run = 0;
        wide_run = 0;
    }
    out
}

pub(crate) use crate::store::chats::mask_spoiler_text;

/// The body of a notification: the text (with spoilers masked), or what kind of message it is.
fn notification_text(message: &MessageRow) -> String {
    const MAX_CHARS: usize = 160;
    let masked = mask_spoiler_text(&message.text, &message.entities);
    let text: String = masked.chars().take(MAX_CHARS).collect();
    if !text.trim().is_empty() {
        return text;
    }
    if message.kind == "todo" {
        if let Some(todo) = message.todo.as_ref() {
            let masked_title = mask_spoiler_text(&todo.title, &todo.title_entities);
            let title: String = masked_title.chars().take(MAX_CHARS).collect();
            if !title.trim().is_empty() {
                return title;
            }
        }
        return "Список дел".to_owned();
    }
    match message.kind.as_str() {
        "photo" => "Фотография",
        "video" => "Видео",
        "round" => "Видеосообщение",
        "voice" => "Голосовое сообщение",
        "audio" => "Аудио",
        "sticker" => "Стикер",
        "gif" => "GIF",
        "document" => "Файл",
        "contact" => "Контакт",
        "poll" => "Опрос",
        "location" => "Геопозиция",
        _ => "Новое сообщение",
    }
    .to_owned()
}

/// Difference batches are isolated from socket updates. Keep read watermarks
/// and server-dated offline statuses, without assigning replay time to them or
/// reviving transient `"online"` indicators from stale snapshots.
fn filter_difference_activity(ops: &mut Vec<CacheOp>, events: &mut Vec<UiEvent>) {
    ops.retain(|op| match op {
        CacheOp::Receipt { .. } => false,
        CacheOp::LastSeen { kind, .. } => kind != "online",
        _ => true,
    });
    events.retain_mut(|event| match event {
        UiEvent::Typing { .. } => false,
        UiEvent::Presence { presence, .. } => presence.kind != "online",
        UiEvent::ReadOutbox { source, .. } => {
            *source = ReadOutboxSource::Snapshot;
            true
        }
        _ => true,
    });
}

/// Buffers one update's cache mutations (replayed in arrival order at the
/// batch's end) and returns the event for the window. Media preservation is
/// deferred to `spawn_media_copies` — it must run after the batch commit.
fn apply(
    ops: &mut Vec<CacheOp>,
    media: &mut Vec<(Option<i64>, Vec<i32>)>,
    block_changes: &mut Vec<(i64, bool)>,
    events: &mut Vec<UiEvent>,
    update: Update,
    settings: &Settings,
    ui: &UiSink,
    self_id: i64,
) {
    let account = &ui.account;
    match update {
        Update::NewMessage(message) => {
            let message = message.into_inner();
            let peer_id = chats::dialog_id(message.peer_id());
            let row = chats::message_row(&message, peer_id);
            let peer = chats::peer_summary(message.peer());
            let outgoing = message.outgoing();
            ops.push(CacheOp::Save(vec![row.clone()]));
            ops.push(CacheOp::EnsureDialog {
                peer_id,
                peer: peer.clone(),
                message_id: row.id,
            });
            // The tray reads the cached counter while the window is
            // closed; an incoming message makes the chat unread again
            // (and ends any ghost-read state). Own sends do not count.
            if !outgoing {
                ops.push(CacheOp::BumpUnread {
                    peer_id,
                    delta: 1,
                    msg_ids: vec![row.id],
                });
            }
            let topic_id = crate::forum::message_topic_id(&message.raw);
            let silent = match &message.raw {
                tl::enums::Message::Message(raw) if raw.silent => Some(true),
                tl::enums::Message::Service(raw) if raw.silent => Some(true),
                _ => None,
            };
            events.push(UiEvent::Message {
                message: Box::new(row),
                peer: Box::new(peer),
                topic_id,
                hidden_by_block_list: None,
                silent,
                archived: None,
                muted: None,
            });
        }
        Update::MessageEdited(message) => {
            let peer_id = chats::dialog_id(message.peer_id());
            let row = chats::message_row(&message, peer_id);
            // AyuMode edit history: the PREVIOUS version is captured at
            // REPLAY time, inside the batch transaction and in arrival
            // order. Reading it here (before the batch commits) would miss
            // versions saved earlier in the same batch: NewMessage+Edit
            // would lose v1, Edit+Edit would duplicate v0 and lose v1.
            // One edit operation checks freshness before recording a revision.
            ops.push(CacheOp::Edit(Box::new(row.clone())));
            events.push(UiEvent::Edited {
                message: Box::new(row),
            });
        }
        Update::MessageDeleted(deletion) => {
            let peer_id = deletion
                .channel_id()
                .and_then(PeerId::channel)
                .map(chats::dialog_id);
            ui.buffer_deletion(
                ops,
                media,
                events,
                peer_id,
                deletion.into_messages(),
                settings.privacy_for(account).save_deleted,
            );
        }
        Update::Raw(raw) => raw_event(
            ops,
            block_changes,
            events,
            raw.raw,
            settings,
            account,
            self_id,
        ),
        _ => {}
    }
}

/// Updates grammers has no wrapper for yet.
fn raw_event(
    ops: &mut Vec<CacheOp>,
    block_changes: &mut Vec<(i64, bool)>,
    events: &mut Vec<UiEvent>,
    update: tl::enums::Update,
    settings: &Settings,
    account: &str,
    self_id: i64,
) {
    use tl::enums::Update as U;
    let single: Option<UiEvent> = (|| match update {
        U::PeerBlocked(change) => {
            block_changes.push(moderation::main_block_delta(&change));
            None
        }
        U::NewEphemeralMessage(update) => welcome::received(update.message, self_id, false),
        U::EditEphemeralMessage(update) => welcome::received(update.message, self_id, true),
        U::DeleteEphemeralMessages(update) => welcome::removed(update),
        U::DialogUnreadMark(mark) => {
            if let tl::enums::DialogPeer::Peer(dp) = mark.peer {
                let peer_id = chats::dialog_id(PeerId::from(dp.peer));
                ops.push(CacheOp::UnreadMark {
                    peer_id,
                    marked: mark.unread,
                });
                Some(UiEvent::UnreadMark {
                    peer_id,
                    unread_mark: mark.unread,
                })
            } else {
                None
            }
        }
        U::FolderPeers(update) => {
            for fp in update.folder_peers {
                let tl::enums::FolderPeer::Peer(fp) = fp;
                let peer_id = chats::dialog_id(PeerId::from(fp.peer));
                let archived = fp.folder_id == 1;
                ops.push(CacheOp::SetArchived { peer_id, archived });
                events.push(UiEvent::DialogArchived { peer_id, archived });
            }
            None
        }
        U::NotifySettings(update) => {
            match update.peer {
                tl::enums::NotifyPeer::Peer(np) => {
                    let peer_id = chats::dialog_id(PeerId::from(np.peer));
                    let tl::enums::PeerNotifySettings::Settings(ref s) = update.notify_settings;
                    if s.silent.is_none() && s.mute_until.is_none() {
                        ops.push(CacheOp::InheritNotifyMute { peer_id });
                        None
                    } else {
                        let mute_until = chats::mute_until_ts(&update.notify_settings);
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);
                        ops.push(CacheOp::SetMuteUntil {
                            peer_id,
                            mute_until,
                        });
                        Some(UiEvent::DialogMuted {
                            peer_id,
                            muted: mute_until > now,
                        })
                    }
                }
                tl::enums::NotifyPeer::NotifyUsers => {
                    let mute_until = chats::mute_until_ts(&update.notify_settings);
                    ops.push(CacheOp::SetDefaultNotifyMute {
                        scope: "users",
                        mute_until,
                    });
                    None
                }
                tl::enums::NotifyPeer::NotifyChats => {
                    let mute_until = chats::mute_until_ts(&update.notify_settings);
                    ops.push(CacheOp::SetDefaultNotifyMute {
                        scope: "chats",
                        mute_until,
                    });
                    None
                }
                tl::enums::NotifyPeer::NotifyBroadcasts => {
                    let mute_until = chats::mute_until_ts(&update.notify_settings);
                    ops.push(CacheOp::SetDefaultNotifyMute {
                        scope: "broadcasts",
                        mute_until,
                    });
                    None
                }
                _ => None,
            }
        }
        U::DialogFilter(_) | U::DialogFilterOrder(_) | U::DialogFilters => {
            Some(UiEvent::FoldersChanged)
        }
        U::DraftMessage(upd) => {
            if upd.saved_peer_id.is_some() {
                return None;
            }
            let peer_id = chats::dialog_id(PeerId::from(upd.peer));
            let topic_id = upd.top_msg_id;
            let (text, date, reply_to_id) = match upd.draft {
                tl::enums::DraftMessage::Message(draft) => {
                    let reply_id = match draft.reply_to {
                        Some(tl::enums::InputReplyTo::Message(r))
                            if topic_id != Some(r.reply_to_msg_id) =>
                        {
                            Some(r.reply_to_msg_id)
                        }
                        _ => None,
                    };
                    (draft.message, draft.date, reply_id)
                }
                tl::enums::DraftMessage::Empty(empty) => {
                    (String::new(), empty.date.unwrap_or(0), None)
                }
            };
            Some(UiEvent::Draft {
                peer_id,
                topic_id,
                text,
                date,
                reply_to_id,
            })
        }
        U::ReadHistoryOutbox(read) => {
            let peer_id = chats::dialog_id(PeerId::from(read.peer));
            ops.push(CacheOp::ReadOutbox {
                peer_id,
                max_id: read.max_id,
            });
            // AyuMode spy: log WHEN the other side read our messages.
            let at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            ops.push(CacheOp::Receipt {
                peer_id,
                max_id: i64::from(read.max_id),
                at,
            });
            Some(UiEvent::ReadOutbox {
                peer_id,
                max_id: read.max_id,
                source: ReadOutboxSource::Live,
            })
        }
        U::ReadHistoryInbox(read) => {
            // The user read this chat on another device: the server knows,
            // so the cached counter and the ghost marker reset, and the
            // window's badge clears right away.
            let peer_id = chats::dialog_id(PeerId::from(read.peer));
            let still_unread = read.still_unread_count;
            ops.push(CacheOp::ReadInbox {
                peer_id,
                still_unread,
                max_id: read.max_id,
            });
            Some(UiEvent::ReadInbox {
                peer_id,
                still_unread,
            })
        }
        U::ReadMessagesContents(_) | U::ChannelReadMessagesContents(_) => None,
        U::ReadChannelInbox(read) => {
            // Same for channels read on another device.
            let peer_id = chats::dialog_id(PeerId::channel(read.channel_id)?);
            let still_unread = read.still_unread_count;
            ops.push(CacheOp::ReadInbox {
                peer_id,
                still_unread,
                max_id: read.max_id,
            });
            Some(UiEvent::ReadInbox {
                peer_id,
                still_unread,
            })
        }
        U::ReadChannelOutbox(read) => {
            let peer_id = chats::dialog_id(PeerId::channel(read.channel_id)?);
            ops.push(CacheOp::ReadOutbox {
                peer_id,
                max_id: read.max_id,
            });
            // AyuMode spy: reads of own-channel posts are worth logging too.
            let at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            ops.push(CacheOp::Receipt {
                peer_id,
                max_id: i64::from(read.max_id),
                at,
            });
            Some(UiEvent::ReadOutbox {
                peer_id,
                max_id: read.max_id,
                source: ReadOutboxSource::Live,
            })
        }
        U::MessageReactions(update) => {
            // Saved Messages tags are not shown; forum topic reactions (top_msg_id) apply normally.
            if update.saved_peer_id.is_some() {
                return None;
            }
            let peer_id = chats::dialog_id(PeerId::from(update.peer));
            let reactions = chats::reactions(Some(&update.reactions));
            ops.push(CacheOp::Reactions {
                peer_id,
                id: update.msg_id,
                reactions: reactions.clone(),
            });
            Some(UiEvent::Reactions {
                peer_id,
                id: update.msg_id,
                reactions,
            })
        }
        U::ChannelMessageForwards(fwd) => {
            let peer_id = chats::dialog_id(PeerId::channel(fwd.channel_id)?);
            ops.push(CacheOp::Forwards {
                peer_id,
                id: fwd.id,
                forwards: fwd.forwards,
            });
            Some(UiEvent::Forwards {
                peer_id,
                id: fwd.id,
                forwards: fwd.forwards,
            })
        }
        U::UserTyping(typing) => {
            let peer_id = chats::dialog_id(PeerId::user(typing.user_id)?);
            Some(UiEvent::Typing {
                peer_id,
                user_id: peer_id,
                topic_id: typing.top_msg_id,
                action: typing_action(&typing.action)?,
            })
        }
        U::ChatUserTyping(typing) => Some(UiEvent::Typing {
            peer_id: chats::dialog_id(PeerId::chat(typing.chat_id)?),
            user_id: chats::dialog_id(PeerId::from(typing.from_id)),
            topic_id: None,
            action: typing_action(&typing.action)?,
        }),
        U::ChannelUserTyping(typing) => Some(UiEvent::Typing {
            peer_id: chats::dialog_id(PeerId::channel(typing.channel_id)?),
            user_id: chats::dialog_id(PeerId::from(typing.from_id)),
            topic_id: typing.top_msg_id,
            action: typing_action(&typing.action)?,
        }),
        U::PinnedMessages(pinned) => Some(UiEvent::Pinned {
            peer_id: chats::dialog_id(PeerId::from(pinned.peer)),
        }),
        U::PinnedChannelMessages(pinned) => Some(UiEvent::Pinned {
            peer_id: chats::dialog_id(PeerId::channel(pinned.channel_id)?),
        }),
        U::PinnedForumTopic(topic) => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::from(topic.peer)),
            topic_ids: vec![topic.topic_id],
        }),
        U::PinnedForumTopics(topics) => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::from(topics.peer)),
            topic_ids: Vec::new(),
        }),
        U::EditForumTopic(topic) => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::from(topic.peer)),
            topic_ids: vec![topic.topic_id],
        }),
        U::ReadChannelDiscussionInbox(read) if read.broadcast_id.is_none() => {
            Some(UiEvent::ForumTopicsChanged {
                peer_id: chats::dialog_id(PeerId::channel(read.channel_id)?),
                topic_ids: vec![read.top_msg_id],
            })
        }
        U::ReadChannelDiscussionOutbox(read) => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::channel(read.channel_id)?),
            topic_ids: vec![read.top_msg_id],
        }),
        // #011: Always keep server_pinned / server_pin_order updated even in unlimited_pins mode.
        U::DialogPinned(upd) if upd.folder_id.unwrap_or(0) == 0 => {
            if let tl::enums::DialogPeer::Peer(dp) = upd.peer {
                let peer_id = chats::dialog_id(PeerId::from(dp.peer));
                let unlimited = settings.snapshot().unlimited_pins;
                ops.push(CacheOp::ServerPin {
                    peer_id,
                    pinned: upd.pinned,
                    unlimited,
                });
                Some(UiEvent::DialogPinned {
                    peer_id,
                    pinned: upd.pinned,
                })
            } else {
                None
            }
        }
        U::PinnedDialogs(upd) if upd.folder_id.unwrap_or(0) == 0 => {
            let order = pinned_dialog_order(upd.order)?;
            let unlimited = settings.snapshot().unlimited_pins;
            ops.push(CacheOp::ServerPinnedOrder {
                order: order.clone(),
                unlimited,
            });
            Some(UiEvent::PinnedDialogs { order })
        }
        U::UserStatus(status) => {
            let peer_id = chats::dialog_id(PeerId::user(status.user_id)?);
            let presence = chats::presence(&status.status);
            // AyuMode last-seen tracker: keep the history even when the
            // live presence expires or the user hides it later.
            ops.push(CacheOp::LastSeen {
                peer_id,
                kind: presence.kind.to_owned(),
                at: presence.at,
            });
            Some(UiEvent::Presence { peer_id, presence })
        }
        U::ChatParticipants(participants) => {
            // `chatParticipantsForbidden` is what a kick from a basic group
            // looks like: the server no longer shares the list with us. With
            // chat caching on, archive the chat so its history stays readable
            // (the next dialog sync would otherwise drop it from the list).
            if settings.privacy_for(account).cache_removed_chats {
                if let tl::enums::ChatParticipants::Forbidden(forbidden) =
                    &participants.participants
                {
                    if forbidden.self_participant.is_none() {
                        if let Some(peer_id) = PeerId::chat(forbidden.chat_id).map(chats::dialog_id)
                        {
                            ops.push(CacheOp::Archive { peer_id });
                        }
                    }
                }
            }
            None
        }
        U::ChannelParticipant(upd) => {
            // Kicked from (or left) a channel/supergroup: the participant
            // update names us and drops or bans our membership. The plain
            // updateChannel carries only an id in this TL layer, so THIS is
            // the kick signal — archiving on every channel event would be
            // wrong.
            let removed = match &upd.new_participant {
                None | Some(tl::enums::ChannelParticipant::Left(_)) => true,
                Some(tl::enums::ChannelParticipant::Banned(row)) => {
                    row.left
                        || matches!(
                            row.banned_rights,
                            tl::enums::ChatBannedRights::Rights(ref r) if r.view_messages
                        )
                }
                _ => false,
            };
            if upd.user_id == self_id && upd.prev_participant.is_none() && !removed {
                if let Some(peer_id) = PeerId::channel(upd.channel_id).map(chats::dialog_id) {
                    ops.push(CacheOp::ObservePeer {
                        peer_id,
                        kind: "channel",
                    });
                }
            }
            if settings.privacy_for(account).cache_removed_chats
                && upd.user_id == self_id
                && upd.prev_participant.is_some()
                && removed
            {
                if let Some(peer_id) = PeerId::channel(upd.channel_id).map(chats::dialog_id) {
                    ops.push(CacheOp::Archive { peer_id });
                }
            }
            None
        }
        U::ChatParticipant(upd) => {
            if upd.user_id == self_id
                && upd.prev_participant.is_none()
                && upd.new_participant.is_some()
            {
                if let Some(peer_id) = PeerId::chat(upd.chat_id).map(chats::dialog_id) {
                    ops.push(CacheOp::ObservePeer {
                        peer_id,
                        kind: "group",
                    });
                }
            }
            // Same for basic groups: our membership vanished.
            if settings.privacy_for(account).cache_removed_chats
                && upd.user_id == self_id
                && upd.prev_participant.is_some()
                && upd.new_participant.is_none()
            {
                if let Some(peer_id) = PeerId::chat(upd.chat_id).map(chats::dialog_id) {
                    ops.push(CacheOp::Archive { peer_id });
                }
            }
            None
        }
        U::ChatParticipantDelete(upd) => {
            // The legacy removal update for basic groups.
            if settings.privacy_for(account).cache_removed_chats && upd.user_id == self_id {
                if let Some(peer_id) = PeerId::chat(upd.chat_id).map(chats::dialog_id) {
                    ops.push(CacheOp::Archive { peer_id });
                }
            }
            None
        }
        U::MessagePoll(update) => {
            // Results (and sometimes the whole poll) changed. The window
            // refresh is emitted at REPLAY time, after the merged payload
            // is written and re-read — see the PollUpdate arm.
            let tl::enums::PollResults::Results(results) = update.results;
            ops.push(CacheOp::PollUpdate {
                peer_id: update.peer.map(|peer| chats::dialog_id(PeerId::from(peer))),
                msg_id: update.msg_id,
                poll_id: update.poll_id,
                poll: update.poll.map(|poll| {
                    let tl::enums::Poll::Poll(poll) = poll;
                    Box::new(poll)
                }),
                results: Some(results),
                vote: None,
            });
            None
        }
        U::MessagePollVote(update) => {
            // `update.peer` is the voter, not the chat: only our own vote
            // (possibly from another device) updates local `chosen` flags, and
            // `peer_id: None` resolves every cached copy via `poll_id`.
            if chats::dialog_id(PeerId::from(update.peer)) == self_id {
                ops.push(CacheOp::PollUpdate {
                    peer_id: None,
                    msg_id: None,
                    poll_id: update.poll_id,
                    poll: None,
                    results: None,
                    vote: Some(update.options),
                });
            }
            None
        }
        _ => None,
    })();
    if let Some(ev) = single {
        events.push(ev);
    }
}
/// What the other side is doing, as the window words it.
fn typing_action(action: &tl::enums::SendMessageAction) -> Option<&'static str> {
    use tl::enums::SendMessageAction as A;
    Some(match action {
        A::SendMessageTypingAction => "typing",
        A::SendMessageCancelAction => "cancel",
        A::SendMessageRecordAudioAction | A::SendMessageUploadAudioAction(_) => "voice",
        A::SendMessageRecordRoundAction | A::SendMessageUploadRoundAction(_) => "round",
        A::SendMessageRecordVideoAction | A::SendMessageUploadVideoAction(_) => "video",
        A::SendMessageUploadPhotoAction(_) => "photo",
        A::SendMessageUploadDocumentAction(_) => "file",
        A::SendMessageChooseStickerAction => "sticker",
        // This event also carries actions unrelated to composing a message.
        // Leave unsupported actions out of the indicator and Looker entirely.
        _ => return None,
    })
}

/// One cache mutation produced by an update. The batch replays these in
/// ARRIVAL ORDER inside one transaction: a save replayed after its deletion
/// mark would resurrect the row unflagged, so the order is the invariant.
enum CacheOp {
    EnsureDialog {
        peer_id: i64,
        peer: PeerSummary,
        message_id: i32,
    },
    Save(Vec<MessageRow>),
    MarkDeleted {
        peer_id: Option<i64>,
        ids: Vec<i32>,
    },
    Delete {
        peer_id: Option<i64>,
        ids: Vec<i32>,
    },
    Reactions {
        peer_id: i64,
        id: i32,
        reactions: Vec<cache::Reaction>,
    },
    Forwards {
        peer_id: i64,
        id: i32,
        forwards: i32,
    },
    ReadOutbox {
        peer_id: i64,
        max_id: i32,
    },
    BumpUnread {
        peer_id: i64,
        delta: i32,
        msg_ids: Vec<i32>,
    },
    ReadInbox {
        peer_id: i64,
        still_unread: i32,
        max_id: i32,
    },
    UnreadMark {
        peer_id: i64,
        marked: bool,
    },
    SetArchived {
        peer_id: i64,
        archived: bool,
    },
    SetMuteUntil {
        peer_id: i64,
        mute_until: i64,
    },
    InheritNotifyMute {
        peer_id: i64,
    },
    SetDefaultNotifyMute {
        scope: &'static str,
        mute_until: i64,
    },
    ObservePeer {
        peer_id: i64,
        kind: &'static str,
    },
    Archive {
        peer_id: i64,
    },
    ServerPin {
        peer_id: i64,
        pinned: bool,
        unlimited: bool,
    },
    ServerPinnedOrder {
        order: Vec<i64>,
        unlimited: bool,
    },
    Receipt {
        peer_id: i64,
        max_id: i64,
        at: i64,
    },
    LastSeen {
        peer_id: i64,
        kind: String,
        at: i64,
    },
    /// Check freshness, capture the previous version and write one edit in order.
    Edit(Box<MessageRow>),
    /// A poll's results changed (updateMessagePoll) or the user voted on
    /// another device (updateMessagePollVote). Applied at replay time like
    /// an edit: the row is read, merged and re-read INSIDE the
    /// batch transaction, then refreshed through UiEvent::Edited. peer and
    /// msg_id are optional — the poll_id index finds the row without them.
    PollUpdate {
        peer_id: Option<i64>,
        msg_id: Option<i32>,
        poll_id: i64,
        // Keep rare payloads out of every slot in the update batch. The TL
        // decoder already boxed the results, so this also avoids a move.
        poll: Option<Box<tl::types::Poll>>,
        results: Option<Box<tl::types::PollResults>>,
        vote: Option<Vec<Vec<u8>>>,
    },
}

fn auto_mute_may_change(ops: &[CacheOp]) -> bool {
    ops.iter().any(|op| {
        matches!(
            op,
            CacheOp::EnsureDialog { .. }
                | CacheOp::SetMuteUntil { .. }
                | CacheOp::ObservePeer { .. }
        )
    })
}

/// Checks queue effects while the database's writer lock is held, so regular
/// messages in already-known chats do not wake every account's mute worker.
fn auto_mute_wake_needed(conn: &rusqlite::Connection, ops: &[CacheOp]) -> rusqlite::Result<bool> {
    let active: bool = conn.query_row(
        "SELECT enabled AND ready FROM auto_mute_state WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    if !active {
        return Ok(false);
    }

    let mut new_peers = HashSet::new();
    let mut canceled_peers = HashSet::new();
    for op in ops {
        match op {
            CacheOp::EnsureDialog { peer_id, peer, .. }
                if *peer_id != 0 && peer.kind != "saved" =>
            {
                new_peers.insert(*peer_id);
            }
            CacheOp::ObservePeer { peer_id, kind } if *peer_id != 0 && *kind != "saved" => {
                new_peers.insert(*peer_id);
            }
            CacheOp::SetMuteUntil { peer_id, .. } => {
                canceled_peers.insert(*peer_id);
            }
            _ => {}
        }
    }

    for peer_id in canceled_peers {
        if auto_mute::pending(conn, peer_id)? {
            return Ok(true);
        }
    }

    let mut observed =
        conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM auto_mute_peers WHERE peer_id = ?1)")?;
    for peer_id in new_peers {
        let exists: bool = observed.query_row([peer_id], |row| row.get(0))?;
        if !exists {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Default)]
struct ReplayContext {
    saved_rows: usize,
    stale_rows: HashSet<usize>,
    // Last outcome per key, used by the following EnsureDialog/BumpUnread.
    rejected: HashSet<(i64, i32)>,
    already_cached_before_save: HashSet<(i64, i32)>,
    deletion_badges: HashSet<i64>,
    /// Message caches to remove only after this batch transaction commits.
    media_edits: Vec<(i64, i32)>,
    inbox_count: usize,
    stale_inbox: HashSet<usize>,
    /// Pre-batch `dialogs.read_outbox` baseline per peer, used to suppress
    /// repeated/non-advancing watermarks and receipts.
    outbox_floor: HashMap<i64, i32>,
    /// Highest receipt `max_id` already accepted per peer in this batch.
    outbox_receipt_max: HashMap<i64, i64>,
}

/// Replays one buffered operation inside the batch transaction. Any error
/// aborts the whole surrounding batch. Poll updates return one re-read Edited
/// event per affected cached copy; every other op's event was produced at
/// apply time.
#[cfg(test)]
fn replay(conn: &rusqlite::Connection, op: CacheOp) -> rusqlite::Result<Vec<UiEvent>> {
    let mut ctx = ReplayContext::default();
    replay_with_ctx(conn, op, &mut ctx)
}

fn replay_with_ctx(
    conn: &rusqlite::Connection,
    op: CacheOp,
    ctx: &mut ReplayContext,
) -> rusqlite::Result<Vec<UiEvent>> {
    match op {
        CacheOp::PollUpdate {
            peer_id,
            msg_id,
            poll_id,
            poll,
            results,
            vote,
        } => poll_update(
            conn,
            peer_id,
            msg_id,
            poll_id,
            poll.as_deref(),
            results.as_deref(),
            vote.as_deref(),
        ),
        op => {
            replay_cache_op(conn, op, ctx)?;
            Ok(Vec::new())
        }
    }
}

/// Merges a live poll update into every cached row it names and re-reads each
/// one for the window. Exact (peer,msg) identity updates one row; otherwise a
/// peer-scoped update refreshes every copy in that peer, and an update with no
/// peer refreshes every copy in this account's database. Runs inside the batch
/// transaction, so earlier ops (a NewMessage introducing a poll) are visible.
fn poll_update(
    conn: &rusqlite::Connection,
    peer_id: Option<i64>,
    msg_id: Option<i32>,
    poll_id: i64,
    poll: Option<&tl::types::Poll>,
    results: Option<&tl::types::PollResults>,
    vote: Option<&[Vec<u8>]>,
) -> rusqlite::Result<Vec<UiEvent>> {
    let targets: Vec<(i64, i32)> = match (peer_id, msg_id) {
        (Some(peer_id), Some(id)) => conn
            .prepare_cached(
                "SELECT peer_id, id FROM messages WHERE poll_id = ?1 AND peer_id = ?2 AND id = ?3",
            )?
            .query_row(rusqlite::params![poll_id, peer_id, id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?
            .into_iter()
            .collect(),
        _ => {
            let map_row = |row: &rusqlite::Row<'_>| Ok((row.get(0)?, row.get(1)?));
            match peer_id {
                Some(peer_id) => conn
                    .prepare_cached(
                        "SELECT peer_id, id FROM messages WHERE poll_id = ?1 AND peer_id = ?2 ORDER BY id",
                    )?
                    .query_map(rusqlite::params![poll_id, peer_id], map_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
                None => conn
                    .prepare_cached(
                        "SELECT peer_id, id FROM messages WHERE poll_id = ?1 ORDER BY peer_id, id",
                    )?
                    .query_map([poll_id], map_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            }
        }
    };
    let mut events = Vec::with_capacity(targets.len());
    for (peer_id, id) in targets {
        if let Some(event) = poll_update_one(conn, peer_id, id, poll, results, vote)? {
            events.push(event);
        }
    }
    Ok(events)
}

fn poll_update_one(
    conn: &rusqlite::Connection,
    peer_id: i64,
    id: i32,
    poll: Option<&tl::types::Poll>,
    results: Option<&tl::types::PollResults>,
    vote: Option<&[Vec<u8>]>,
) -> rusqlite::Result<Option<UiEvent>> {
    use base64::Engine as _;
    let Some(old) = cache::get_message(conn, peer_id, id) else {
        return Ok(None);
    };
    let mut data = match (poll, results, &old.poll) {
        // A full poll rebuilds the payload (flags may have changed too).
        (Some(poll), Some(results), _) => {
            let mut rebuilt = chats::poll_data(poll, results);
            if results.min {
                // A MIN list names only the changed options: keep the cached
                // counts of the rest instead of zeroing them.
                if let Some(old_data) = &old.poll {
                    for answer in &mut rebuilt.answers {
                        let listed = results.results.as_ref().is_some_and(|list| {
                            list.iter().any(|entry| match entry {
                                tl::enums::PollAnswerVoters::Voters(v) => {
                                    base64::engine::general_purpose::STANDARD.encode(&v.option)
                                        == answer.option
                                }
                            })
                        });
                        if let Some(old_answer) =
                            old_data.answers.iter().find(|a| a.option == answer.option)
                        {
                            if !listed {
                                answer.voters = old_answer.voters;
                            }
                            answer.chosen = old_answer.chosen;
                            answer.correct |= old_answer.correct;
                        }
                    }
                }
            }
            rebuilt
        }
        (_, _, Some(data)) => data.clone(),
        // Nothing cached and no full poll to start from.
        _ => return Ok(None),
    };
    if poll.is_none() {
        if let Some(results) = &results {
            if let Some(list) = &results.results {
                for answer in &mut data.answers {
                    let entry = list.iter().find_map(|entry| match entry {
                        tl::enums::PollAnswerVoters::Voters(entry)
                            if base64::engine::general_purpose::STANDARD.encode(&entry.option)
                                == answer.option =>
                        {
                            Some(entry)
                        }
                        _ => None,
                    });
                    match entry {
                        Some(entry) => {
                            answer.voters = entry.voters.unwrap_or(0);
                            if results.min {
                                answer.correct |= entry.correct;
                            } else {
                                answer.chosen = entry.chosen;
                                answer.correct = entry.correct;
                            }
                        }
                        // A full results list names every option with votes;
                        // a MIN list only the changed ones — keep the rest.
                        None if !results.min => {
                            answer.voters = 0;
                            answer.chosen = false;
                            answer.correct = false;
                        }
                        None => {}
                    }
                }
                data.has_results = !list.is_empty();
            }
            if let Some(total) = results.total_voters {
                data.total_voters = total;
            }
            if let Some(solution) = &results.solution {
                data.solution = solution.clone();
            }
        }
        if let Some(options) = &vote {
            let chosen: Vec<String> = options
                .iter()
                .map(|option| base64::engine::general_purpose::STANDARD.encode(option))
                .collect();
            let any_chosen_before = data.answers.iter().any(|answer| answer.chosen);
            for answer in &mut data.answers {
                let now_chosen = chosen.contains(&answer.option);
                if now_chosen != answer.chosen {
                    // Local approximation until the companion results push
                    // lands with the real counts: each option's counter moves
                    // with its own flag, but total_voters counts PEOPLE, so a
                    // multiple-choice voter is added/removed only when they
                    // cross the no-choice ↔ any-choice boundary.
                    let delta = if now_chosen { 1 } else { -1 };
                    answer.voters = (answer.voters + delta).max(0);
                    answer.chosen = now_chosen;
                }
            }
            let any_chosen_after = data.answers.iter().any(|answer| answer.chosen);
            if any_chosen_before != any_chosen_after {
                let delta = if any_chosen_after { 1 } else { -1 };
                data.total_voters = (data.total_voters + delta).max(0);
            }
        }
    }
    cache::set_poll(conn, peer_id, id, &data)?;
    Ok(
        cache::get_message(conn, peer_id, id).map(|message| UiEvent::Edited {
            message: Box::new(message),
        }),
    )
}

/// Replays raw TL updates an action's RPC returned (send_vote) through the
/// SAME path the live stream uses: raw_event buffers the cache ops, they
/// replay in one transaction, and the window gets the same events — so a
/// vote echo lands in the DB and the UI exactly like a server push.
pub(crate) fn apply_raw_updates(
    db: &Db,
    ui: &UiSink,
    settings: &Settings,
    self_id: i64,
    updates: Vec<tl::enums::Update>,
) {
    let mut ops = Vec::new();
    let mut events = Vec::new();
    let mut block_changes = Vec::new();
    for update in updates {
        raw_event(
            &mut ops,
            &mut block_changes,
            &mut events,
            update,
            settings,
            &ui.account,
            self_id,
        );
    }
    let may_change_auto_mute = auto_mute_may_change(&ops);
    // The same durability rule as the live stream: if any op or the commit
    // fails, the transaction rolls back and no event is published as saved.
    // Commands can return the same stale receipt as the live update stream.
    // Keep the common transactional filters but preserve every raw operation.
    let (durable, auto_mute_changed) = if ops.is_empty() {
        (true, false)
    } else {
        match db.lock() {
            Ok(mut conn) => {
                match auto_mute::sync_policy(&conn, settings.snapshot().auto_mute_new_chats) {
                    Ok(()) => {
                        let may_wake = if may_change_auto_mute {
                            match auto_mute_wake_needed(&conn, &ops) {
                                Ok(may_wake) => may_wake,
                                Err(err) => {
                                    tracing::warn!(%err, "could not check automatic mute queue wake");
                                    true
                                }
                            }
                        } else {
                            false
                        };
                        let committed = commit_batch(&mut conn, ops, &[], &mut events);
                        (committed, committed && may_wake)
                    }
                    Err(err) => {
                        tracing::warn!(%err, "could not sync automatic mute policy");
                        (false, false)
                    }
                }
            }
            Err(err) => {
                tracing::warn!("raw update batch could not lock the database: {err}");
                (false, false)
            }
        }
    };
    if durable {
        if auto_mute_changed {
            settings.wake_auto_mute();
        }
        if let Some(snapshot) = apply_block_changes(&ui.block_list, block_changes) {
            events.insert(0, snapshot.into());
        }
        ui.send(events);
    }
}

fn message_has_media(row: &MessageRow) -> bool {
    matches!(
        row.kind.as_str(),
        "photo"
            | "video"
            | "document"
            | "animation"
            | "gif"
            | "audio"
            | "voice"
            | "round"
            | "sticker"
    )
}

/// The edit timestamp and caption can change without replacing the attachment.
/// Use the Telegram-visible media fields to decide whether a cached file is
/// still valid; a refreshed stripped thumbnail alone does not invalidate it.
fn same_media_identity(previous: &MessageRow, next: &MessageRow) -> bool {
    if !message_has_media(previous)
        || !message_has_media(next)
        || previous.kind != next.kind
        || previous.ephemeral != next.ephemeral
    {
        return false;
    }
    match (&previous.media_identity, &next.media_identity) {
        (Some(previous), Some(next)) => previous == next,
        (None, None) => {
            previous.file_name == next.file_name
                && previous.file_size == next.file_size
                && previous.image_w == next.image_w
                && previous.image_h == next.image_h
                && previous.playable == next.playable
                && previous.grouped_id == next.grouped_id
                && previous.duration == next.duration
        }
        // If only one side has a stable ID, reusing the old file is unsafe.
        _ => false,
    }
}

fn is_deleted_media_path(path: Option<&str>) -> bool {
    path.is_some_and(|path| {
        Path::new(path)
            .components()
            .any(|component| component.as_os_str() == "deleted_media")
    })
}

fn replay_cache_op(
    conn: &rusqlite::Connection,
    op: CacheOp,
    ctx: &mut ReplayContext,
) -> rusqlite::Result<()> {
    match op {
        CacheOp::ObservePeer { peer_id, kind } => auto_mute::observe(conn, peer_id, kind),
        // The replay wrapper routes poll updates to poll_update instead.
        CacheOp::PollUpdate { .. } => unreachable!("poll updates replay through poll_update"),
        CacheOp::EnsureDialog {
            peer_id,
            peer,
            message_id,
        } => {
            if ctx.rejected.contains(&(peer_id, message_id)) {
                return Ok(());
            }
            cache::ensure_live_dialog_inner(
                conn,
                peer_id,
                &peer.kind,
                &peer.title,
                peer.photo_id.as_deref(),
                message_id,
            )?;
            auto_mute::observe(conn, peer_id, &peer.kind)
        }
        CacheOp::Save(rows) => {
            let outcome = cache::save_messages_live_inner(conn, &rows)?;
            update_dialog_previews(conn, &rows, outcome, ctx)
        }
        CacheOp::Edit(row) => {
            let previous = cache::get_message_checked(conn, row.peer_id, row.id)?;
            let has_media =
                previous.as_ref().is_some_and(message_has_media) || message_has_media(&row);
            let same_media = previous
                .as_ref()
                .is_some_and(|message| same_media_identity(message, &row));
            // Preserved anti-delete rows and paths remain sacred. The generic
            // cache remover only targets generated files, but keep the DB
            // pointer and thumbnail too when this row owns retained media.
            let retained = row.deleted
                || previous.as_ref().is_some_and(|message| {
                    message.deleted || is_deleted_media_path(message.media_path.as_deref())
                });
            let outcome = cache::save_live_edit_inner(conn, &row)?;
            if has_media && !retained && !outcome.accepted.is_empty() {
                if same_media {
                    if let Some(previous) = previous.as_ref() {
                        // The SQL upsert treats a newer edit_date as a possible
                        // replacement and clears these columns. Restore the
                        // file for caption-only edits, keeping a new thumbnail
                        // when Telegram sent one and otherwise retaining the
                        // previous blur.
                        conn.execute(
                            "UPDATE messages SET media_path = ?3, stripped = COALESCE(?4, ?5) WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
                            rusqlite::params![row.peer_id, row.id, previous.media_path, row.stripped, previous.stripped],
                        )?;
                    }
                } else {
                    conn.execute(
                        "UPDATE messages SET media_path = NULL, stripped = ?3 WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
                        rusqlite::params![row.peer_id, row.id, row.stripped],
                    )?;
                    ctx.media_edits.push((row.peer_id, row.id));
                }
            } else if retained && !outcome.accepted.is_empty() {
                if let Some(previous) = previous.as_ref() {
                    // The generic upsert also invalidates on edit_date. If an
                    // anti-delete row/path owns this attachment, restore its
                    // pointer and thumbnail even when the Telegram edit has
                    // different media metadata.
                    conn.execute(
                        "UPDATE messages SET media_path = ?3, stripped = ?4 WHERE peer_id = ?1 AND id = ?2",
                        rusqlite::params![row.peer_id, row.id, previous.media_path, previous.stripped],
                    )?;
                }
            }
            update_dialog_previews(conn, std::slice::from_ref(&row), outcome, ctx)
        }
        CacheOp::MarkDeleted { peer_id, ids } => {
            ctx.deletion_badges
                .extend(cache::apply_deletion_inner(conn, true, peer_id, &ids)?);
            Ok(())
        }
        CacheOp::Delete { peer_id, ids } => {
            ctx.deletion_badges
                .extend(cache::apply_deletion_inner(conn, false, peer_id, &ids)?);
            Ok(())
        }
        CacheOp::Reactions {
            peer_id,
            id,
            reactions,
        } => cache::set_reactions(conn, peer_id, id, &reactions),
        CacheOp::Forwards {
            peer_id,
            id,
            forwards,
        } => cache::update_message_forwards(conn, peer_id, id, forwards),
        CacheOp::ReadOutbox { peer_id, max_id } => {
            let _ = cache::set_read_outbox_checked(conn, peer_id, max_id)?;
            Ok(())
        }
        CacheOp::BumpUnread {
            peer_id,
            delta,
            msg_ids,
        } => {
            if msg_ids.is_empty() {
                cache::bump_unread(conn, peer_id, delta)
            } else {
                let eligible: Vec<i32> = msg_ids
                    .into_iter()
                    .filter(|&id| {
                        !ctx.rejected.contains(&(peer_id, id))
                            && !ctx.already_cached_before_save.contains(&(peer_id, id))
                    })
                    .collect();
                let _ = cache::bump_unread_above_read_inbox(conn, peer_id, &eligible)?;
                Ok(())
            }
        }
        CacheOp::ReadInbox {
            peer_id,
            still_unread,
            max_id,
        } => {
            if !cache::note_read_inbox_with_max_id(conn, peer_id, still_unread, max_id)? {
                ctx.stale_inbox.insert(ctx.inbox_count);
            }
            ctx.inbox_count += 1;
            Ok(())
        }
        CacheOp::UnreadMark { peer_id, marked } => cache::set_unread_mark(conn, peer_id, marked),
        CacheOp::SetArchived { peer_id, archived } => {
            cache::set_dialog_archived(conn, peer_id, archived)
        }
        CacheOp::SetMuteUntil {
            peer_id,
            mute_until,
        } => {
            cache::set_dialog_mute_until(conn, peer_id, mute_until)?;
            // A choice arriving from another Telegram client wins too.
            auto_mute::cancel(conn, peer_id)
        }
        CacheOp::InheritNotifyMute { peer_id } => {
            let defaults = cache::default_notify_mutes(conn);
            let mute_until = cache::dialog_kind(conn, peer_id)
                .map(|kind| defaults.for_kind(&kind))
                .unwrap_or(0);
            cache::set_dialog_mute_until(conn, peer_id, mute_until)?;
            Ok(())
        }
        CacheOp::SetDefaultNotifyMute { scope, mute_until } => {
            cache::set_default_notify_mute(conn, scope, mute_until)
        }
        CacheOp::Archive { peer_id } => cache::mark_dialog_removed(conn, peer_id),
        CacheOp::ServerPin {
            peer_id,
            pinned,
            unlimited,
        } => cache::set_server_pin_with_mode(conn, peer_id, pinned, unlimited),
        CacheOp::ServerPinnedOrder { order, unlimited } => {
            cache::sync_server_pinned_order_with_mode(conn, &order, unlimited)
        }
        CacheOp::Receipt {
            peer_id,
            max_id,
            at,
        } => {
            let floor = i64::from(ctx.outbox_floor.get(&peer_id).copied().unwrap_or(0));
            let prev = ctx
                .outbox_receipt_max
                .get(&peer_id)
                .copied()
                .unwrap_or(floor);
            if max_id <= prev {
                return Ok(());
            }
            cache::log_read_receipt(conn, peer_id, max_id, at)?;
            ctx.outbox_receipt_max.insert(peer_id, max_id);
            Ok(())
        }
        CacheOp::LastSeen { peer_id, kind, at } => cache::note_last_seen(conn, peer_id, &kind, at),
    }
}

/// New and edited live messages maintain the dialog's cached preview. The
/// last_id guard makes the operation monotonic: an older edit or delayed new
/// message cannot replace a newer preview, while editing the current last
/// message still refreshes its text/date/outgoing fields.
fn update_dialog_previews(
    conn: &rusqlite::Connection,
    rows: &[MessageRow],
    outcome: cache::SaveMessagesOutcome,
    ctx: &mut ReplayContext,
) -> rusqlite::Result<()> {
    if !outcome.rejected.is_empty() {
        let mut next = 0;
        for &(index, _) in &outcome.accepted {
            ctx.stale_rows
                .extend(ctx.saved_rows + next..ctx.saved_rows + index);
            next = index + 1;
        }
        ctx.stale_rows
            .extend(ctx.saved_rows + next..ctx.saved_rows + rows.len());
        ctx.rejected.extend(outcome.rejected);
    }
    ctx.saved_rows += rows.len();
    if outcome.accepted.is_empty() {
        return Ok(());
    }
    let mut newer = conn.prepare_cached(
        "UPDATE dialogs SET last_text = ?2, preview_unverified = 0, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                            last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
         WHERE peer_id = ?1 AND last_id < ?5",
    )?;
    let mut edit = conn.prepare_cached(
        "UPDATE dialogs SET last_text = ?2, preview_unverified = 0, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                            last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
         WHERE peer_id = ?1 AND last_id <= ?5",
    )?;
    for (index, known) in outcome.accepted {
        // The upsert already checked the old row. Reuse its result instead of
        // another primary-key lookup and a second clone of the message body.
        let row = &rows[index];
        let key = (row.peer_id, row.id);
        ctx.rejected.remove(&key);
        let preview_text = mask_spoiler_text(&row.text, &row.entities);
        let params = rusqlite::params![
            row.peer_id,
            preview_text,
            row.date,
            row.outgoing,
            row.id,
            row.sender_id,
            row.reply_to_id
        ];
        if known {
            ctx.already_cached_before_save.insert(key);
            edit.execute(params)?;
        } else {
            newer.execute(params)?;
        }
    }
    Ok(())
}

/// Resolves account-wide deletion ids to their peers in chunked batched
/// queries, grouped by peer (the cached rows know their peer). Grouping lets
/// each peer's whole batch go through a single preservation task / candidate
/// query / fetch instead of one task per id. Channel-range ids (<= ceiling)
/// are excluded.
fn deletion_targets(conn: &rusqlite::Connection, ids: &[i32]) -> Vec<(i64, Vec<i32>)> {
    if ids.is_empty() {
        return Vec::new();
    }
    let ceiling = cache::CHANNEL_ID_CEILING;
    let mut order: Vec<i64> = Vec::new();
    let mut groups: std::collections::HashMap<i64, Vec<i32>> = std::collections::HashMap::new();
    // Chunk the IN list well under SQLite's variable limit; a failed chunk is
    // logged and skipped rather than dropping the whole update's targets.
    for chunk in ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, peer_id FROM messages WHERE id IN ({placeholders}) AND peer_id > ?"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        for id in chunk {
            params.push(id);
        }
        params.push(&ceiling);
        match conn.prepare(&sql) {
            Ok(mut stmt) => {
                let rows = stmt.query_map(params.as_slice(), |row| {
                    Ok((row.get::<_, i32>(0)?, row.get::<_, i64>(1)?))
                });
                match rows {
                    Ok(rows) => {
                        for (id, peer) in rows.flatten() {
                            if !groups.contains_key(&peer) {
                                order.push(peer);
                            }
                            groups.entry(peer).or_default().push(id);
                        }
                    }
                    Err(err) => tracing::warn!("deleted media target batch lookup failed: {err}"),
                }
            }
            Err(err) => tracing::warn!("deleted media target batch lookup failed: {err}"),
        }
    }
    order
        .into_iter()
        .map(|peer| (peer, groups.remove(&peer).unwrap_or_default()))
        .collect()
}

type MediaCopyGroup = (Arc<str>, u64, i64); // account, lifecycle generation, peer
static IN_FLIGHT_MEDIA_COPIES: OnceLock<Mutex<HashMap<MediaCopyGroup, HashSet<i32>>>> =
    OnceLock::new();

struct MediaCopyInFlightGuard {
    group: MediaCopyGroup,
    ids: Vec<i32>,
}

impl Drop for MediaCopyInFlightGuard {
    fn drop(&mut self) {
        if let Some(groups) = IN_FLIGHT_MEDIA_COPIES.get() {
            let mut groups = groups.lock();
            if let Some(active) = groups.get_mut(&self.group) {
                for id in &self.ids {
                    active.remove(id);
                }
                if active.is_empty() {
                    groups.remove(&self.group);
                    if groups.is_empty() && groups.capacity() > 16 {
                        groups.shrink_to_fit();
                    }
                }
            }
        }
    }
}

fn claim_media_copy_ids(
    slot: &str,
    generation: u64,
    peer_id: i64,
    mut ids: Vec<i32>,
) -> Option<MediaCopyInFlightGuard> {
    if ids.is_empty() {
        return None;
    }
    let group = (Arc::<str>::from(slot), generation, peer_id);
    let groups = IN_FLIGHT_MEDIA_COPIES.get_or_init(Default::default);
    let mut groups = groups.lock();
    let active = groups.entry(group.clone()).or_default();
    // Reuse the pending batch for both the download and the cancellation guard.
    ids.retain(|&id| active.insert(id));
    if ids.is_empty() {
        None
    } else {
        Some(MediaCopyInFlightGuard { group, ids })
    }
}

type MediaCopyTaskMap = HashMap<String, (u64, HashMap<u64, tauri::async_runtime::JoinHandle<()>>)>;

static MEDIA_COPY_TASKS: std::sync::OnceLock<Mutex<MediaCopyTaskMap>> = std::sync::OnceLock::new();
static NEXT_MEDIA_COPY_TASK_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn media_copy_tasks() -> &'static Mutex<MediaCopyTaskMap> {
    MEDIA_COPY_TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn flood_wait_delay(err: &InvocationError) -> Option<Duration> {
    match err {
        InvocationError::Rpc(rpc)
            if matches!(
                rpc.name.as_str(),
                "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" | "SLOWMODE_WAIT"
            ) =>
        {
            let secs = u64::from(rpc.value.unwrap_or(1).max(1)).min(3600);
            Some(Duration::from_secs(secs))
        }
        _ => None,
    }
}

struct MediaCopyTaskGuard {
    slot: String,
    task_id: u64,
}

impl Drop for MediaCopyTaskGuard {
    fn drop(&mut self) {
        let mut guard = media_copy_tasks().lock();
        if let Some((_, tasks)) = guard.get_mut(&self.slot) {
            tasks.remove(&self.task_id);
        }
    }
}

fn current_media_copy_epoch(slot: &str) -> u64 {
    media_copy_tasks()
        .lock()
        .get(slot)
        .map(|(epoch, _)| *epoch)
        .unwrap_or(0)
}

/// Aborts all in-flight anti-delete media-copy tasks for `slot` on logout/forget/adopt
/// so they release their `Db` handle and cannot resurrect erased cache files.
pub(crate) fn cancel_media_copies(slot: &str) {
    let handles: Vec<tauri::async_runtime::JoinHandle<()>> = {
        let mut guard = media_copy_tasks().lock();
        let entry = guard
            .entry(slot.to_owned())
            .or_insert_with(|| (0, HashMap::new()));
        entry.0 = entry.0.wrapping_add(1);
        entry.1.drain().map(|(_, h)| h).collect()
    };
    for handle in handles {
        handle.abort();
    }
}

/// A successful local delete might never receive an echo from Telegram.
/// Reuse the same keyed task registry and download limits as server updates.
pub(crate) fn preserve_confirmed_media(
    tg: &crate::tg::Telegram,
    handles: &crate::tg::Handles,
    peer_id: i64,
    ids: &[i32],
) {
    // Capture the cancellation epoch before checking the handle. Logout
    // between this check and registration will invalidate the captured epoch.
    let epoch = current_media_copy_epoch(&handles.slot);
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return;
    }
    spawn_media_copies(
        &handles.db,
        handles.media_client(),
        &handles.session,
        &tg.cache_dir_for(&handles.slot),
        &tg.file_downloads,
        &handles.ui,
        handles.generation,
        epoch,
        vec![(Some(peer_id), ids.to_vec())],
    );
}

/// Resolves the chats of deleted messages (outside channels the update
/// carries only account-wide ids; the cached rows know their peer) and
/// starts the preservation tasks. Runs AFTER the batch commit so the
/// marked rows are visible to the copies' `media_path IS NULL` lookup.
#[allow(clippy::too_many_arguments)]
fn spawn_media_copies(
    db: &Db,
    client: &Client,
    session: &Arc<SqliteSession>,
    cache_dir: &Path,
    downloads: &Arc<Semaphore>,
    ui: &Arc<UiSink>,
    generation: u64,
    slot_epoch: u64,
    pending: Vec<(Option<i64>, Vec<i32>)>,
) {
    for (peer_id, ids) in pending {
        let mut targets = Vec::new();
        if let Some(peer_id) = peer_id {
            targets.push((peer_id, ids));
        } else {
            match db.lock() {
                Ok(conn) => targets.extend(deletion_targets(&conn, &ids)),
                Err(err) => tracing::warn!("deleted media target lock failed: {err}"),
            }
        }
        for (target_peer, target_ids) in targets {
            let Some(in_flight_guard) =
                claim_media_copy_ids(&ui.account, generation, target_peer, target_ids)
            else {
                continue;
            };
            let client = client.clone();
            let db = Arc::clone(db);
            let session = Arc::clone(session);
            let cache_dir = cache_dir.to_path_buf();
            let downloads = Arc::clone(downloads);
            let ui = Arc::clone(ui);
            let slot_for_task = ui.account.clone();
            let slot_key = ui.account.clone();
            let task_id = NEXT_MEDIA_COPY_TASK_ID.fetch_add(1, Ordering::Relaxed);
            // Spawn and register the JoinHandle under the registry mutex so neither
            // cancellation nor a fast-finishing MediaCopyTaskGuard::drop can race
            // with handle registration.
            let mut guard = media_copy_tasks().lock();
            let entry = guard
                .entry(slot_key)
                .or_insert_with(|| (slot_epoch, HashMap::new()));
            if entry.0 != slot_epoch {
                continue;
            }
            let handle = crate::tg::spawn_logged("media-copy", async move {
                let in_flight = in_flight_guard;
                let _task_guard = MediaCopyTaskGuard {
                    slot: slot_for_task.clone(),
                    task_id,
                };
                if current_media_copy_epoch(&slot_for_task) != slot_epoch {
                    return;
                }
                let (block_dangerous, block_archives) = ui
                    .settings
                    .get()
                    .map(|s| {
                        let snap = s.snapshot();
                        (
                            snap.block_dangerous_auto_download,
                            snap.block_archive_auto_download,
                        )
                    })
                    .unwrap_or((true, false));
                let preserved = media_copy::copy_deleted_media(
                    &client,
                    &cache_dir,
                    &db,
                    &session,
                    &downloads,
                    target_peer,
                    &in_flight.ids,
                    block_dangerous,
                    block_archives,
                )
                .await;
                if current_media_copy_epoch(&slot_for_task) != slot_epoch {
                    return;
                }
                // Tell the open chat the preserved paths so deleted rows show
                // a local chip instead of retrying a dead network source.
                if !preserved.is_empty() {
                    ui.send(
                        preserved
                            .into_iter()
                            .map(|p| UiEvent::MediaPreserved {
                                peer_id: p.peer_id,
                                id: p.id,
                                path: p.path.to_string_lossy().into_owned(),
                            })
                            .collect(),
                    );
                }
            });
            entry.1.insert(task_id, handle);
            drop(guard);
        }
    }
}

fn pinned_dialog_order(order: Option<Vec<tl::enums::DialogPeer>>) -> Option<Vec<i64>> {
    let peers = order?;
    Some(
        peers
            .into_iter()
            .filter_map(|p| match p {
                tl::enums::DialogPeer::Peer(dp) => Some(chats::dialog_id(PeerId::from(dp.peer))),
                _ => None,
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    #[test]
    fn notification_text_bounds_unicode_captions_and_labels_blank_media() {
        let prefix = "Ж🙂".repeat(80);
        let mut message = row(1, &format!("{prefix}лишнее"));
        message.kind = "photo".into();
        assert_eq!(notification_text(&message), prefix);
        message.text = " \t\n".into();
        for (kind, expected) in [
            ("photo", "Фотография"),
            ("voice", "Голосовое сообщение"),
            ("round", "Видеосообщение"),
            ("document", "Файл"),
            ("poll", "Опрос"),
            ("unknown", "Новое сообщение"),
        ] {
            message.kind = kind.into();
            assert_eq!(notification_text(&message), expected, "{kind}");
        }
    }

    #[test]
    fn notification_text_masks_spoiler_entities_with_utf16_offsets() {
        let mut message = row(1, "🎉 Secret word and hidden code");
        message.entities = vec![
            cache::Entity {
                kind: "spoiler".into(),
                offset: 3, // after "🎉 " (2 UTF-16 units + space)
                length: 11,
                target: None,
            },
            cache::Entity {
                kind: "spoiler".into(),
                offset: 19,
                length: 11,
                target: None,
            },
        ];
        assert_eq!(notification_text(&message), "🎉 •••••• •••• and •••••• ••••");

        // Todo message with spoiler in title uses masked title when text is empty.
        let mut todo_msg = row(2, "");
        todo_msg.kind = "todo".into();
        todo_msg.todo = Some(cache::TodoData {
            title: "Plan: OTP".into(),
            title_entities: vec![cache::Entity {
                kind: "spoiler".into(),
                offset: 6,
                length: 3,
                target: None,
            }],
            items: Vec::new(),
        });
        assert_eq!(notification_text(&todo_msg), "Plan: •••");

        todo_msg.todo = None;
        assert_eq!(notification_text(&todo_msg), "Список дел");

        // Spoiler crossing the 160-char truncation boundary stays completely masked.
        let prefix = "A".repeat(155);
        let mut long_msg = row(3, &format!("{prefix}SUPERSECRET"));
        long_msg.entities = vec![cache::Entity {
            kind: "spoiler".into(),
            offset: 155,
            length: 11,
            target: None,
        }];
        let preview = notification_text(&long_msg);
        assert_eq!(preview.chars().count(), 160);
        assert_eq!(preview, format!("{prefix}•••••"));
        assert!(!preview.contains("SUPER"));
    }

    #[test]
    fn difference_keeps_watermarks_and_server_dates_without_fresh_activity() {
        let mut ops = vec![
            CacheOp::ReadOutbox { peer_id: 7, max_id: 12 },
            CacheOp::Receipt { peer_id: 7, max_id: 12, at: 500 },
            CacheOp::LastSeen { peer_id: 7, kind: "online".into(), at: 550 },
            CacheOp::LastSeen { peer_id: 7, kind: "offline".into(), at: 400 },
        ];
        let mut events = vec![
            UiEvent::Typing { peer_id: 7, user_id: 7, topic_id: None, action: "typing" },
            UiEvent::Presence {
                peer_id: 7,
                presence: Presence { kind: "online", at: 550 },
            },
            UiEvent::Presence {
                peer_id: 8,
                presence: Presence { kind: "offline", at: 400 },
            },
            UiEvent::ReadOutbox { peer_id: 7, max_id: 12, source: ReadOutboxSource::Live },
        ];
        filter_difference_activity(&mut ops, &mut events);
        assert!(matches!(ops.as_slice(), [CacheOp::ReadOutbox { max_id: 12, .. }, CacheOp::LastSeen { at: 400, .. }]));
        assert!(matches!(
            events.as_slice(),
            [
                UiEvent::Presence { peer_id: 8, presence: Presence { kind: "offline", at: 400 } },
                UiEvent::ReadOutbox { max_id: 12, source: ReadOutboxSource::Snapshot, .. }
            ]
        ));
    }

    #[test]
    fn read_outbox_deduplicates_non_advancing_watermarks_in_same_and_later_batches() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 0), dialog(8, 0)], false).unwrap();
        let rev = |c: &rusqlite::Connection, peer_id: i64| -> i64 {
            c.query_row(
                "SELECT live_rev FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap()
        };
        let rev7 = rev(&conn, 7);

        // Same-batch duplicate (7, 5) produces 1 receipt, 1 event, and 1 live_rev bump.
        let mut events1 = vec![
            UiEvent::ReadOutbox { peer_id: 7, max_id: 5, source: ReadOutboxSource::Live },
            UiEvent::ReadOutbox { peer_id: 7, max_id: 5, source: ReadOutboxSource::Live },
        ];
        let ops1 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 7, max_id: 5 },
            CacheOp::Receipt { peer_id: 7, max_id: 5, at: 100 },
            CacheOp::ReadOutbox { peer_id: 7, max_id: 5 },
            CacheOp::Receipt { peer_id: 7, max_id: 5, at: 101 },
        ]);
        assert!(commit_batch(&mut conn, ops1, &[], &mut events1));
        assert_eq!(rev(&conn, 7), rev7 + 1);
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 1);
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap()[0].at, 100);
        assert_eq!(events1.len(), 1);

        // Repeated (7, 5) and older (7, 3) in a later batch produce zero receipts/events/rev bumps.
        let mut events2 = vec![
            UiEvent::ReadOutbox { peer_id: 7, max_id: 5, source: ReadOutboxSource::Live },
            UiEvent::ReadOutbox { peer_id: 7, max_id: 3, source: ReadOutboxSource::Live },
            UiEvent::ReadOutbox { peer_id: 8, max_id: 5, source: ReadOutboxSource::Live },
        ];
        let ops2 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 7, max_id: 5 },
            CacheOp::Receipt { peer_id: 7, max_id: 5, at: 200 },
            CacheOp::ReadOutbox { peer_id: 7, max_id: 3 },
            CacheOp::Receipt { peer_id: 7, max_id: 3, at: 201 },
            CacheOp::ReadOutbox { peer_id: 8, max_id: 5 },
            CacheOp::Receipt { peer_id: 8, max_id: 5, at: 202 },
        ]);
        assert!(commit_batch(&mut conn, ops2, &[], &mut events2));
        assert_eq!(rev(&conn, 7), rev7 + 1);
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 1);
        assert_eq!(cache::read_receipts(&conn, 8, 10).unwrap().len(), 1);
        assert!(matches!(events2.as_slice(), [UiEvent::ReadOutbox { peer_id: 8, max_id: 5, .. }]));

        // Advancing (7, 6) emits and logs normally.
        let mut events3 = vec![UiEvent::ReadOutbox { peer_id: 7, max_id: 6, source: ReadOutboxSource::Live }];
        let ops3 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 7, max_id: 6 },
            CacheOp::Receipt { peer_id: 7, max_id: 6, at: 300 },
        ]);
        assert!(commit_batch(&mut conn, ops3, &[], &mut events3));
        assert_eq!(rev(&conn, 7), rev7 + 2);
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 2);
        assert_eq!(events3.len(), 1);

        // Stub dialog (no row in `dialogs`): falls back to MAX(read_receipts.max_id).
        let mut stub_events1 = vec![UiEvent::ReadOutbox { peer_id: 99, max_id: 5, source: ReadOutboxSource::Live }];
        let stub_ops1 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 99, max_id: 5 },
            CacheOp::Receipt { peer_id: 99, max_id: 5, at: 400 },
        ]);
        assert!(commit_batch(&mut conn, stub_ops1, &[], &mut stub_events1));
        assert_eq!(cache::read_receipts(&conn, 99, 10).unwrap().len(), 1);
        assert_eq!(stub_events1.len(), 1);

        let mut stub_events2 = vec![UiEvent::ReadOutbox { peer_id: 99, max_id: 5, source: ReadOutboxSource::Live }];
        let stub_ops2 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 99, max_id: 5 },
            CacheOp::Receipt { peer_id: 99, max_id: 5, at: 401 },
        ]);
        assert!(commit_batch(&mut conn, stub_ops2, &[], &mut stub_events2));
        assert_eq!(cache::read_receipts(&conn, 99, 10).unwrap().len(), 1);
        assert!(stub_events2.is_empty());

        let mut stub_events3 = vec![UiEvent::ReadOutbox { peer_id: 99, max_id: 6, source: ReadOutboxSource::Live }];
        let stub_ops3 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id: 99, max_id: 6 },
            CacheOp::Receipt { peer_id: 99, max_id: 6, at: 402 },
        ]);
        assert!(commit_batch(&mut conn, stub_ops3, &[], &mut stub_events3));
        assert_eq!(cache::read_receipts(&conn, 99, 10).unwrap().len(), 2);
        assert_eq!(stub_events3.len(), 1);
    }

    #[test]
    fn read_outbox_stub_to_dialog_transition_does_not_duplicate_receipt_or_event() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 199;

        // 1. Stub peer logs a receipt before any `dialogs` row exists.
        let mut ev1 = vec![UiEvent::ReadOutbox {
            peer_id,
            max_id: 10,
            source: ReadOutboxSource::Live,
        }];
        let ops1 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 10 },
            CacheOp::Receipt { peer_id, max_id: 10, at: 500 },
        ]);
        assert!(commit_batch(&mut conn, ops1, &[], &mut ev1));
        assert_eq!(ev1.len(), 1);
        assert_eq!(cache::read_receipts(&conn, peer_id, 10).unwrap().len(), 1);
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), None);

        // 2. Live message creates a `dialogs` row via EnsureDialog, inheriting
        // the durable watermark (10) instead of regressing to 0.
        let mut msg = row(11, "Hello");
        msg.peer_id = peer_id;
        let peer = PeerSummary {
            kind: "user".into(),
            title: "Stub Peer".into(),
            photo_id: None,
        };
        let mut ev_msg = Vec::new();
        assert!(commit_batch(
            &mut conn,
            vec![
                CacheOp::Save(vec![msg]),
                CacheOp::EnsureDialog {
                    peer_id,
                    peer,
                    message_id: 11,
                },
            ],
            &[],
            &mut ev_msg,
        ));
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), Some(10));

        // Even if cached `dialogs.read_outbox` is stale (0), a stale event must
        // never poison the floor by populating a positive but smaller watermark.
        conn.execute(
            "UPDATE dialogs SET read_outbox = 0 WHERE peer_id = ?1",
            [peer_id],
        )
        .unwrap();
        let mut stale = vec![UiEvent::ReadOutbox {
            peer_id,
            max_id: 5,
            source: ReadOutboxSource::Live,
        }];
        assert!(commit_batch(&mut conn, coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 5 },
            CacheOp::Receipt { peer_id, max_id: 5, at: 501 },
        ]), &[], &mut stale));
        assert!(stale.is_empty());
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), Some(10));

        // 3. Repeated watermark (10) after stub-to-dialog transition must NOT emit
        // a duplicate event or receipt, while syncing `dialogs.read_outbox` to 10.
        let mut ev2 = vec![UiEvent::ReadOutbox {
            peer_id,
            max_id: 10,
            source: ReadOutboxSource::Live,
        }];
        let ops2 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 10 },
            CacheOp::Receipt { peer_id, max_id: 10, at: 501 },
        ]);
        assert!(commit_batch(&mut conn, ops2, &[], &mut ev2));
        assert!(ev2.is_empty(), "repeated watermark must not re-emit ReadOutbox");
        let receipts = cache::read_receipts(&conn, peer_id, 10).unwrap();
        assert_eq!(receipts.len(), 1, "repeated watermark must not log duplicate receipt");
        assert_eq!(receipts[0].at, 500);
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), Some(10));

        // 4. Advancing watermark (11) still emits and logs normally.
        let mut ev3 = vec![UiEvent::ReadOutbox {
            peer_id,
            max_id: 11,
            source: ReadOutboxSource::Live,
        }];
        let ops3 = coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 11 },
            CacheOp::Receipt { peer_id, max_id: 11, at: 502 },
        ]);
        assert!(commit_batch(&mut conn, ops3, &[], &mut ev3));
        assert_eq!(ev3.len(), 1);
        assert_eq!(cache::read_receipts(&conn, peer_id, 10).unwrap().len(), 2);
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), Some(11));
    }

    #[test]
    fn evicting_list_only_read_watermark_does_not_make_a_late_replay_fresh() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 199;
        let mut listed = dialog(peer_id, 12);
        listed.read_outbox = 12;
        cache::save_dialogs_generation_page(&mut conn, 0, &[listed], false, false).unwrap();
        // This is also the v53 -> v54 state: the accepted watermark exists
        // only in the dialog row, not in the newly introduced side table.
        let durable: i64 = conn.query_row(
            "SELECT count(*) FROM outbox_watermarks WHERE peer_id = ?1",
            [peer_id], |r| r.get(0),
        ).unwrap();
        assert_eq!(durable, 0);
        cache::reconcile_dialog_generation(&conn, &Default::default(), false, false).unwrap();
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), None);
        assert_eq!(cache::read_outbox_floor(&conn, peer_id).unwrap(), 12);
        for (max_id, at, expected_events) in [(12, 200, 0), (13, 300, 1)] {
            let mut events = vec![UiEvent::ReadOutbox {
                peer_id, max_id, source: ReadOutboxSource::Live,
            }];
            let ops = coalesce_ops(vec![
                CacheOp::ReadOutbox { peer_id, max_id },
                CacheOp::Receipt { peer_id, max_id: i64::from(max_id), at },
            ]);
            assert!(commit_batch(&mut conn, ops, &[], &mut events));
            assert_eq!(events.len(), expected_events);
        }
        let receipts = cache::read_receipts(&conn, peer_id, 10).unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!((receipts[0].max_id, receipts[0].at), (13, 300));
    }

    #[test]
    fn read_outbox_snapshot_without_dialog_persists_floor_but_not_time() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 199;
        let mut snapshot = vec![UiEvent::ReadOutbox {
            peer_id, max_id: 12, source: ReadOutboxSource::Snapshot,
        }];
        assert!(commit_batch(&mut conn, coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 12 },
        ]), &[], &mut snapshot));
        assert_eq!(snapshot.len(), 1);
        assert!(cache::read_receipts(&conn, peer_id, 10).unwrap().is_empty());
        assert_eq!(cache::dialog_read_outbox(&conn, peer_id).unwrap(), None);
        let mut stale = vec![UiEvent::ReadOutbox {
            peer_id, max_id: 8, source: ReadOutboxSource::Live,
        }];
        assert!(commit_batch(&mut conn, coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 8 },
            CacheOp::Receipt { peer_id, max_id: 8, at: 200 },
        ]), &[], &mut stale));
        assert!(stale.is_empty());
        assert!(cache::read_receipts(&conn, peer_id, 10).unwrap().is_empty());

        let mut fresh = vec![UiEvent::ReadOutbox {
            peer_id, max_id: 13, source: ReadOutboxSource::Live,
        }];
        assert!(commit_batch(&mut conn, coalesce_ops(vec![
            CacheOp::ReadOutbox { peer_id, max_id: 13 },
            CacheOp::Receipt { peer_id, max_id: 13, at: 300 },
        ]), &[], &mut fresh));
        assert_eq!(fresh.len(), 1);
        let receipts = cache::read_receipts(&conn, peer_id, 10).unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!((receipts[0].max_id, receipts[0].at), (13, 300));
        assert_eq!(cache::read_outbox_floor(&conn, peer_id + 1).unwrap(), 0);
    }

    #[test]
    fn update_dialog_previews_masks_spoiler_entities() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
        let mut msg = row(10, "Code: 123456");
        msg.entities = vec![cache::Entity {
            kind: "spoiler".into(),
            offset: 6,
            length: 6,
            target: None,
        }];
        let mut events = Vec::new();
        assert!(commit_batch(&mut conn, vec![CacheOp::Save(vec![msg])], &[], &mut events));
        let last_text: String = conn
            .query_row("SELECT last_text FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(last_text, "Code: ••••••");
    }

    #[test]
    fn typing_action_distinguishes_recording_uploads_and_cancellation() {
        use tl::enums::SendMessageAction as A;
        for (action, expected) in [
            (A::SendMessageTypingAction, "typing"),
            (A::SendMessageCancelAction, "cancel"),
            (A::SendMessageRecordAudioAction, "voice"),
            (A::SendMessageRecordRoundAction, "round"),
            (A::SendMessageRecordVideoAction, "video"),
            (A::SendMessageChooseStickerAction, "sticker"),
            (
                tl::types::SendMessageUploadPhotoAction { progress: 50 }.into(),
                "photo",
            ),
            (
                tl::types::SendMessageUploadDocumentAction { progress: 80 }.into(),
                "file",
            ),
        ] {
            assert_eq!(typing_action(&action), Some(expected));
        }
        for unsupported in [
            A::SendMessageGeoLocationAction,
            A::SendMessageChooseContactAction,
            A::SendMessageGamePlayAction,
        ] {
            assert_eq!(typing_action(&unsupported), None);
        }
    }

    #[test]
    fn media_read_updates_are_not_forwarded_over_ipc() {
        let settings = Settings::new(std::env::temp_dir());
        let mut ops = Vec::new();
        let mut blocks = Vec::new();
        let mut events = Vec::new();
        let update = tl::enums::Update::ReadMessagesContents(
            tl::types::UpdateReadMessagesContents {
                messages: vec![4, 8],
                pts: 1,
                pts_count: 1,
                date: Some(1_700_000_123),
            },
        );
        super::raw_event(&mut ops, &mut blocks, &mut events, update, &settings, "42", 99);
        assert!(ops.is_empty());
        assert!(events.is_empty());

        super::raw_event(
            &mut ops,
            &mut blocks,
            &mut events,
            tl::enums::Update::ChannelReadMessagesContents(
                tl::types::UpdateChannelReadMessagesContents {
                    channel_id: 77,
                    top_msg_id: None,
                    saved_peer_id: None,
                    messages: vec![12],
                },
            ),
            &settings,
            "42",
            99,
        );
        assert!(ops.is_empty());
        assert!(events.is_empty());
    }

    #[test]
    fn automatic_mute_observations_follow_committed_updates_and_remote_manual_choices() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        auto_mute::sync_policy(&conn, true).unwrap();
        auto_mute::finish_baseline(&conn).unwrap();
        let ops = vec![CacheOp::ObservePeer {
            peer_id: -1000000000007,
            kind: "channel",
        }];
        assert!(commit_batch(&mut conn, ops, &[], &mut Vec::new()));
        assert!(auto_mute::pending(&conn, -1000000000007).unwrap());
        let ops = vec![CacheOp::SetMuteUntil {
            peer_id: -1000000000007,
            mute_until: 0,
        }];
        assert!(commit_batch(&mut conn, ops, &[], &mut Vec::new()));
        assert!(!auto_mute::pending(&conn, -1000000000007).unwrap());
    }

    #[test]
    fn automatic_mute_wakeup_tracks_queue_mutations() {
        assert!(auto_mute_may_change(&[CacheOp::ObservePeer {
            peer_id: 7,
            kind: "user",
        }]));
        assert!(auto_mute_may_change(&[CacheOp::EnsureDialog {
            peer_id: 8,
            peer: PeerSummary {
                kind: "channel".into(),
                title: "Channel".into(),
                photo_id: None,
            },
            message_id: 1,
        }]));
        assert!(auto_mute_may_change(&[CacheOp::SetMuteUntil {
            peer_id: 7,
            mute_until: 0,
        }]));
        assert!(!auto_mute_may_change(&[CacheOp::ReadOutbox {
            peer_id: 7,
            max_id: 1,
        }]));
    }

    #[test]
    fn automatic_mute_does_not_wake_for_already_observed_peers() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        auto_mute::sync_policy(&conn, true).unwrap();
        auto_mute::finish_baseline(&conn).unwrap();
        auto_mute::observe(&conn, 7, "user").unwrap();

        let existing_message = [CacheOp::EnsureDialog {
            peer_id: 7,
            peer: PeerSummary {
                kind: "user".into(),
                title: "User".into(),
                photo_id: None,
            },
            message_id: 1,
        }];
        assert!(!auto_mute_wake_needed(&conn, &existing_message).unwrap());

        let first_observation = [CacheOp::ObservePeer {
            peer_id: 8,
            kind: "channel",
        }];
        assert!(auto_mute_wake_needed(&conn, &first_observation).unwrap());

        let remote_manual_choice = [CacheOp::SetMuteUntil {
            peer_id: 7,
            mute_until: 0,
        }];
        assert!(auto_mute_wake_needed(&conn, &remote_manual_choice).unwrap());
        auto_mute::cancel(&conn, 7).unwrap();
        assert!(!auto_mute_wake_needed(&conn, &remote_manual_choice).unwrap());
    }

    #[tokio::test]
    async fn automatic_mute_wait_is_woken_by_events_and_retry_deadlines() {
        let (sender, mut wake) = tokio::sync::watch::channel(0);
        sender.send_modify(|revision| *revision += 1);
        assert!(wait_auto_mute(&mut wake, None).await);

        let (sender, mut wake) = tokio::sync::watch::channel(0);
        let waiting = tokio::spawn(async move {
            wait_auto_mute(&mut wake, Some(unix_now_seconds().saturating_add(600))).await
        });
        sender.send_modify(|revision| *revision += 1);
        assert!(waiting.await.unwrap());

        let (_sender, mut wake) = tokio::sync::watch::channel(0);
        assert!(wait_auto_mute(&mut wake, Some(unix_now_seconds() - 1)).await);
    }

    fn row(id: i32, text: &str) -> MessageRow {
        MessageRow {
            id,
            peer_id: 7,
            sender_id: Some(7),
            sender_name: "Ann".into(),
            date: 1000 + i64::from(id),
            text: text.into(),
            kind: "text".into(),
            outgoing: false,
            edited: false,
            edit_date: None,
            image_w: 0,
            image_h: 0,
            file_name: String::new(),
            file_size: 0,
            playable: false,
            grouped_id: None,
            reactions: Vec::new(),
            reply_to_id: None,
            entities: Vec::new(),
            web: None,
            duration: 0,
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

    /// The revision capture must see the ops replayed BEFORE it in the same
    /// batch: NewMessage(v1)+Edit(v2) keeps v1; a second Edit(v3) keeps v2
    /// (not a duplicate of v0/v1). Reading the old row at apply time — before
    /// the batch commits — would lose both intermediate versions.
    #[test]
    fn revision_capture_sees_earlier_ops_of_the_same_batch() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();

        let ops = vec![
            CacheOp::Save(vec![row(1, "v1")]),
            CacheOp::Edit(Box::new(row(1, "v2"))),
        ];
        for op in ops {
            replay(&conn, op).unwrap();
        }
        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(
            revs.len(),
            1,
            "v1 must be captured even though it was saved in this batch"
        );
        assert_eq!(revs[0].text, "v1");

        replay(&conn, CacheOp::Edit(Box::new(row(1, "v3")))).unwrap();
        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 2);
        assert_eq!(
            revs[0].text, "v2",
            "the second edit captures v2, newest first"
        );
        assert_eq!(revs[1].text, "v1");

        // A no-op re-send (link-preview refresh) archives nothing.
        replay(&conn, CacheOp::Edit(Box::new(row(1, "v3")))).unwrap();
        assert_eq!(cache::load_revisions(&conn, 7, 1).unwrap().len(), 2);
    }

    #[test]
    fn remote_media_edit_clears_cached_metadata_and_queues_cache_eviction() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old = MessageRow {
            kind: "photo".into(),
            file_name: "old.jpg".into(),
            file_size: 12,
            media_path: Some("cache/messages/7_1.jpg".into()),
            stripped: Some("old-thumbnail".into()),
            edited: true,
            edit_date: Some(1),
            ..row(1, "before")
        };
        cache::save_messages(&mut conn, &[old]).unwrap();

        let replacement = MessageRow {
            kind: "document".into(),
            file_name: "new.bin".into(),
            file_size: 24,
            media_path: None,
            stripped: None,
            edited: true,
            edit_date: Some(2),
            ..row(1, "after")
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(replacement)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 1).unwrap().unwrap();
        assert_eq!(saved.kind, "document");
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped, None);
        assert_eq!(ctx.media_edits, [(7, 1)]);
    }

    #[test]
    fn caption_only_media_edit_keeps_cached_file_and_thumbnail() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old = MessageRow {
            kind: "photo".into(),
            media_identity: Some("photo:701".into()),
            file_name: "photo.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            media_path: Some("cache/messages/7_1.jpg".into()),
            stripped: Some("original-thumbnail".into()),
            edited: true,
            edit_date: Some(1),
            ..row(1, "caption before")
        };
        cache::save_messages(&mut conn, std::slice::from_ref(&old)).unwrap();

        let caption_edit = MessageRow {
            text: "caption after".into(),
            media_path: None,
            stripped: None,
            edit_date: Some(2),
            ..old.clone()
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(caption_edit)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 1).unwrap().unwrap();
        assert_eq!(saved.text, "caption after");
        assert_eq!(saved.media_path.as_deref(), Some("cache/messages/7_1.jpg"));
        assert_eq!(saved.stripped.as_deref(), Some("original-thumbnail"));
        assert!(ctx.media_edits.is_empty());
    }

    #[test]
    fn replacement_media_with_matching_metadata_invalidates_cached_file() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old = MessageRow {
            kind: "photo".into(),
            media_identity: Some("photo:701".into()),
            file_name: "photo.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            media_path: Some("cache/messages/7_1.jpg".into()),
            stripped: Some("old-thumbnail".into()),
            edited: true,
            edit_date: Some(1),
            ..row(1, "caption before")
        };
        cache::save_messages(&mut conn, std::slice::from_ref(&old)).unwrap();

        let replacement = MessageRow {
            text: "caption before".into(),
            media_identity: Some("photo:702".into()),
            media_path: None,
            stripped: Some("new-thumbnail".into()),
            edit_date: Some(2),
            ..old
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(replacement)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 1).unwrap().unwrap();
        assert_eq!(saved.media_identity.as_deref(), Some("photo:702"));
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped.as_deref(), Some("new-thumbnail"));
        assert_eq!(ctx.media_edits, [(7, 1)]);
        assert_eq!(cache::load_revisions(&conn, 7, 1).unwrap().len(), 1);
    }

    #[test]
    fn media_edit_keeps_retained_deleted_media_pointer() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let retained_path = "deleted_media/111/messages/7_1.jpg";
        let old = MessageRow {
            kind: "photo".into(),
            media_identity: Some("photo:801".into()),
            file_name: "photo.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            media_path: Some(retained_path.into()),
            stripped: Some("retained-thumbnail".into()),
            edited: true,
            edit_date: Some(1),
            ..row(1, "caption")
        };
        cache::save_messages(&mut conn, std::slice::from_ref(&old)).unwrap();

        let replacement = MessageRow {
            kind: "document".into(),
            media_identity: Some("document:802".into()),
            file_name: "replacement.pdf".into(),
            file_size: 240,
            media_path: None,
            stripped: None,
            edited: true,
            edit_date: Some(2),
            ..old
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(replacement)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 1).unwrap().unwrap();
        assert_eq!(saved.kind, "document");
        assert_eq!(saved.media_path.as_deref(), Some(retained_path));
        assert_eq!(saved.stripped.as_deref(), Some("retained-thumbnail"));
        assert!(ctx.media_edits.is_empty());
    }

    #[test]
    fn live_edit_on_deleted_row_preserves_media_path_and_stripped() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let retained_path = "deleted_media/111/messages/7_2.jpg";
        let deleted_row = MessageRow {
            kind: "photo".into(),
            media_identity: None,
            file_name: "photo.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            deleted: true,
            deleted_at: Some(10),
            media_path: Some(retained_path.into()),
            stripped: Some("retained-thumbnail".into()),
            edited: true,
            edit_date: Some(1),
            ..row(2, "deleted caption")
        };
        cache::save_messages(&mut conn, std::slice::from_ref(&deleted_row)).unwrap();

        // First edit: NULL -> Some("photo:901") backfills identity without
        // clearing media_path or overwriting stripped.
        let backfill_edit = MessageRow {
            text: "edited after delete 1".into(),
            media_identity: Some("photo:901".into()),
            deleted: false,
            deleted_at: None,
            media_path: None,
            stripped: Some("new-thumbnail-1".into()),
            edited: true,
            edit_date: Some(2),
            ..deleted_row.clone()
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(backfill_edit)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 2).unwrap().unwrap();
        assert!(saved.deleted);
        assert_eq!(saved.media_identity.as_deref(), Some("photo:901"));
        assert_eq!(saved.media_path.as_deref(), Some(retained_path));
        assert_eq!(saved.stripped.as_deref(), Some("retained-thumbnail"));
        assert!(ctx.media_edits.is_empty());

        // Second edit: different non-null media_identity keeps existing
        // identity, media_path, and stripped intact on the deleted row.
        let replacement_edit = MessageRow {
            text: "edited after delete 2".into(),
            media_identity: Some("photo:902".into()),
            deleted: false,
            deleted_at: None,
            media_path: None,
            stripped: Some("new-thumbnail-2".into()),
            edited: true,
            edit_date: Some(3),
            ..deleted_row
        };
        let mut ctx = ReplayContext::default();
        replay_with_ctx(&conn, CacheOp::Edit(Box::new(replacement_edit)), &mut ctx).unwrap();

        let saved = cache::get_message_checked(&conn, 7, 2).unwrap().unwrap();
        assert!(saved.deleted);
        assert_eq!(saved.media_identity.as_deref(), Some("photo:901"));
        assert_eq!(saved.media_path.as_deref(), Some(retained_path));
        assert_eq!(saved.stripped.as_deref(), Some("retained-thumbnail"));
        assert!(ctx.media_edits.is_empty());
    }

    #[test]
    fn media_edit_cache_cleanup_removes_only_generated_slot_files() {
        let root = std::env::temp_dir().join(format!(
            "project-alpha-edited-media-cache-{}",
            std::process::id()
        ));
        let slot_root = root.join("111");
        let message_cache = slot_root.join("messages");
        let file_cache = slot_root.join("files");
        let preserved = slot_root.join("deleted_media");
        std::fs::create_dir_all(&message_cache).unwrap();
        std::fs::create_dir_all(&file_cache).unwrap();
        std::fs::create_dir_all(&preserved).unwrap();
        let image = message_cache.join("7_1.jpg");
        let document = file_cache.join("7_1.mp4");
        let keep = file_cache.join("7_2.mp4");
        let retained = preserved.join("7_1.jpg");
        for path in [&image, &document, &keep, &retained] {
            std::fs::write(path, b"fixture").unwrap();
        }

        let registry = crate::media_cache::Registry::default();
        remove_edited_message_cache_files(&root, "111", &registry, &[(7, 1)]).unwrap();

        assert!(!image.exists());
        assert!(!document.exists());
        assert!(keep.exists());
        assert!(retained.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    /// Non-empty entities survive the archive, and a change of ONLY entities
    /// (same text) counts as a real edit: the noise filter looks at both.
    #[test]
    fn revision_capture_archives_non_empty_entities_and_entities_only_edits() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let bold = cache::Entity {
            kind: "bold".into(),
            offset: 0,
            length: 2,
            target: None,
        };
        let italic = cache::Entity {
            kind: "italic".into(),
            offset: 0,
            length: 2,
            target: None,
        };

        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                entities: vec![bold.clone()],
                ..row(1, "v1")
            }]),
        )
        .unwrap();
        replay(
            &conn,
            CacheOp::Edit(Box::new(MessageRow {
                entities: vec![italic],
                ..row(1, "v1")
            })),
        )
        .unwrap();

        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 1, "entities-only change is a real edit");
        assert_eq!(revs[0].text, "v1");
        assert_eq!(
            revs[0].entities,
            vec![bold],
            "non-empty entities survive the archive"
        );
    }

    #[test]
    fn compact_storage_keeps_rare_polls_out_of_every_batch_slot() {
        let bytes = std::mem::size_of::<CacheOp>();
        eprintln!("CacheOp={bytes}");
        // Reserve room for IDs, small peer metadata and owned Vec/String handles.
        assert!(bytes <= 192, "per-operation storage: {bytes} bytes");
    }

    fn poll_payload() -> cache::PollData {
        cache::PollData {
            poll_id: 42,
            question: "Tea or coffee?".into(),
            answers: vec![
                cache::PollAnswer {
                    text: "Tea".into(),
                    option: "AA==".into(),
                    voters: 3,
                    chosen: false,
                    correct: false,
                },
                cache::PollAnswer {
                    text: "Coffee".into(),
                    option: "AQ==".into(),
                    voters: 9,
                    chosen: true,
                    correct: false,
                },
            ],
            total_voters: 12,
            closed: false,
            public_voters: true,
            multiple_choice: false,
            quiz: false,
            hide_results_until_close: false,
            creator: false,
            has_results: true,
            solution: String::new(),
        }
    }

    fn voters(option: Vec<u8>, count: i32, chosen: bool) -> tl::enums::PollAnswerVoters {
        tl::enums::PollAnswerVoters::Voters(tl::types::PollAnswerVoters {
            chosen,
            correct: false,
            option,
            voters: Some(count),
            recent_voters: None,
        })
    }

    fn results(list: Vec<tl::enums::PollAnswerVoters>, total: i32) -> tl::types::PollResults {
        tl::types::PollResults {
            min: false,
            has_unread_votes: false,
            can_view_stats: false,
            results: Some(list),
            total_voters: Some(total),
            recent_voters: None,
            solution: None,
            solution_entities: None,
            solution_media: None,
        }
    }

    /// A results-only push (no peer/msg_id) finds the cached row through
    /// the poll_id index, merges the counts, and refreshes the window with
    /// the SAME Edited event the edit path emits — re-read from the DB.
    #[test]
    fn poll_update_merges_results_and_refreshes_the_row() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                kind: "poll".into(),
                poll: Some(poll_payload()),
                ..row(1, "")
            }]),
        )
        .unwrap();

        let event = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: None,
                msg_id: None,
                poll_id: 42,
                poll: None,
                results: Some(Box::new(results(vec![voters(vec![0], 5, true)], 14))),
                vote: None,
            },
        )
        .unwrap();
        let [UiEvent::Edited { message }] = event.as_slice() else {
            panic!("a poll update must emit the Edited refresh with the full row");
        };
        assert_eq!(message.id, 1);
        let poll = message
            .poll
            .as_ref()
            .expect("the refreshed row carries the poll");
        assert_eq!(poll.total_voters, 14);
        assert_eq!(poll.answers[0].voters, 5);
        assert!(poll.answers[0].chosen);
        assert_eq!(
            poll.answers[1].voters, 0,
            "an option absent from a full results list has no votes"
        );
        assert!(!poll.answers[1].chosen);
        // The DB holds the same payload the event carried.
        assert_eq!(
            cache::get_message(&conn, 7, 1).unwrap().poll,
            Some(poll.clone())
        );

        // A vote echo from another device flips the chosen flags.
        let event = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: None,
                poll_id: 42,
                poll: None,
                results: None,
                vote: Some(vec![vec![1]]),
            },
        )
        .unwrap();
        let [UiEvent::Edited { message }] = event.as_slice() else {
            panic!("vote echo refresh")
        };
        let poll = message.poll.as_ref().unwrap();
        assert!(!poll.answers[0].chosen);
        assert!(poll.answers[1].chosen);

        // An unknown poll is a quiet no-op, not an error.
        let event = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: None,
                msg_id: None,
                poll_id: 99,
                poll: None,
                results: Some(Box::new(results(vec![], 0))),
                vote: None,
            },
        )
        .unwrap();
        assert!(event.is_empty());
    }

    fn tl_poll() -> tl::types::Poll {
        let text = |s: &str| {
            tl::enums::TextWithEntities::Entities(tl::types::TextWithEntities {
                text: s.into(),
                entities: vec![],
            })
        };
        let answer = |s: &str, option: Vec<u8>| {
            tl::enums::PollAnswer::Answer(tl::types::PollAnswer {
                text: text(s),
                option,
                media: None,
                added_by: None,
                date: None,
            })
        };
        tl::types::Poll {
            id: 42,
            closed: false,
            public_voters: true,
            multiple_choice: false,
            quiz: false,
            open_answers: false,
            revoting_disabled: false,
            shuffle_answers: false,
            hide_results_until_close: false,
            creator: false,
            subscribers_only: false,
            question: text("Tea or coffee?"),
            answers: vec![answer("Tea", vec![0]), answer("Coffee", vec![1])],
            close_period: None,
            close_date: None,
            countries_iso2: None,
            hash: 0,
        }
    }

    /// A push carrying BOTH a full poll and MIN results must not zero the
    /// options the min list omits — their cached counts survive.
    #[test]
    fn min_results_with_a_full_poll_keep_unlisted_counts() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                kind: "poll".into(),
                poll: Some(poll_payload()),
                ..row(1, "")
            }]),
        )
        .unwrap();
        let mut min_results = results(vec![voters(vec![0], 5, true)], 14);
        min_results.min = true;
        let event = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: Some(1),
                poll_id: 42,
                poll: Some(Box::new(tl_poll())),
                results: Some(Box::new(min_results)),
                vote: None,
            },
        )
        .unwrap();
        let [UiEvent::Edited { message }] = event.as_slice() else {
            panic!("refresh")
        };
        let poll = message.poll.as_ref().unwrap();
        assert_eq!(poll.answers[0].voters, 5);
        assert_eq!(
            poll.answers[1].voters, 9,
            "a MIN push must not zero the unlisted option"
        );
        assert_eq!(poll.total_voters, 14);
    }

    fn edited_messages(events: impl IntoIterator<Item = UiEvent>) -> Vec<MessageRow> {
        events
            .into_iter()
            .map(|event| match event {
                UiEvent::Edited { message } => *message,
                _ => panic!("poll replay must emit Edited events"),
            })
            .collect()
    }

    #[test]
    fn multiple_choice_vote_echo_counts_the_voter_once() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let mut payload = poll_payload();
        payload.multiple_choice = true;
        for answer in &mut payload.answers {
            answer.chosen = false;
        }
        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                kind: "poll".into(),
                poll: Some(payload),
                ..row(1, "")
            }]),
        )
        .unwrap();
        let vote = |options| CacheOp::PollUpdate {
            peer_id: Some(7),
            msg_id: None,
            poll_id: 42,
            poll: None,
            results: None,
            vote: Some(options),
        };

        let events = replay(&conn, vote(vec![vec![0], vec![1]])).unwrap();
        let refreshed = edited_messages(events);
        let poll = refreshed[0].poll.as_ref().unwrap();
        assert_eq!(
            poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(),
            [4, 10]
        );
        assert_eq!(
            poll.total_voters, 13,
            "one voter selecting two options is still one voter"
        );

        let events = replay(&conn, vote(vec![vec![1]])).unwrap();
        let refreshed = edited_messages(events);
        let poll = refreshed[0].poll.as_ref().unwrap();
        assert_eq!(
            poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(),
            [3, 10]
        );
        assert_eq!(
            poll.total_voters, 13,
            "dropping one of two choices keeps the voter"
        );

        let events = replay(&conn, vote(vec![])).unwrap();
        let refreshed = edited_messages(events);
        let poll = refreshed[0].poll.as_ref().unwrap();
        assert_eq!(
            poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(),
            [3, 9]
        );
        assert_eq!(
            poll.total_voters, 12,
            "only the any-chosen transition removes the voter"
        );
    }

    #[test]
    fn poll_updates_refresh_every_matching_copy_or_one_exact_message() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let poll_row = |peer_id, id| MessageRow {
            peer_id,
            id,
            kind: "poll".into(),
            poll: Some(poll_payload()),
            ..row(id, "")
        };
        replay(
            &conn,
            CacheOp::Save(vec![poll_row(7, 1), poll_row(7, 2), poll_row(8, 1)]),
        )
        .unwrap();

        let events = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: None,
                poll_id: 42,
                poll: None,
                results: Some(Box::new(results(vec![voters(vec![0], 5, true)], 14))),
                vote: None,
            },
        )
        .unwrap();
        let refreshed = edited_messages(events);
        assert_eq!(
            refreshed
                .iter()
                .map(|m| (m.peer_id, m.id))
                .collect::<Vec<_>>(),
            [(7, 1), (7, 2)]
        );
        for id in [1, 2] {
            assert_eq!(
                cache::get_message(&conn, 7, id)
                    .unwrap()
                    .poll
                    .unwrap()
                    .total_voters,
                14
            );
        }
        assert_eq!(
            cache::get_message(&conn, 8, 1)
                .unwrap()
                .poll
                .unwrap()
                .total_voters,
            12
        );

        let events = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: Some(2),
                poll_id: 42,
                poll: None,
                results: Some(Box::new(results(vec![voters(vec![0], 6, true)], 20))),
                vote: None,
            },
        )
        .unwrap();
        let refreshed = edited_messages(events);
        assert_eq!(
            refreshed
                .iter()
                .map(|m| (m.peer_id, m.id))
                .collect::<Vec<_>>(),
            [(7, 2)]
        );
        assert_eq!(
            cache::get_message(&conn, 7, 1)
                .unwrap()
                .poll
                .unwrap()
                .total_voters,
            14
        );
        assert_eq!(
            cache::get_message(&conn, 7, 2)
                .unwrap()
                .poll
                .unwrap()
                .total_voters,
            20
        );
    }

    fn dialog(peer_id: i64, last_id: i32) -> cache::DialogRow {
        cache::DialogRow {
            id: peer_id,
            kind: "user".into(),
            title: "Ann".into(),
            last_text: "cached".into(),
            last_date: 100,
            last_outgoing: false,
            last_id,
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
            contact: false,
            bot: false,
            presence: None,
        }
    }

    fn preview(conn: &rusqlite::Connection, peer_id: i64) -> (String, i64, bool, i32) {
        conn.query_row(
            "SELECT last_text, last_date, last_outgoing, last_id FROM dialogs WHERE peer_id = ?1",
            [peer_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap()
    }

    #[test]
    fn rejected_incoming_message_does_not_create_a_phantom_dialog() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            cache::delete_messages(&mut conn, save, None, &[12]).unwrap();
            let incoming = row(12, "already deleted");
            let ops = vec![
                CacheOp::Save(vec![incoming]),
                CacheOp::EnsureDialog {
                    peer_id: 7,
                    peer: PeerSummary {
                        kind: "user".into(),
                        title: "Ann".into(),
                        photo_id: None,
                    },
                    message_id: 12,
                },
                CacheOp::BumpUnread {
                    peer_id: 7,
                    delta: 1,
                    msg_ids: vec![12],
                },
            ];
            assert!(commit_batch(
                &mut conn,
                coalesce_ops(ops),
                &[],
                &mut Vec::new()
            ));
            assert!(cache::load_dialogs(&conn).unwrap().is_empty());
            assert_eq!(
                cache::get_message(&conn, 7, 12).map(|m| m.deleted),
                save.then_some(true)
            );
        }
    }

    #[test]
    fn rejected_edit_before_a_newer_one_is_not_published() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let edit = |date, text| MessageRow {
            edited: true,
            edit_date: Some(date),
            ..row(5, text)
        };
        cache::save_messages_live_inner(&conn, &[edit(200, "current")]).unwrap();
        let edits = [edit(100, "stale"), edit(300, "latest")];
        let ops = edits
            .iter()
            .cloned()
            .map(|m| CacheOp::Edit(Box::new(m)))
            .collect();
        let mut events = edits
            .into_iter()
            .map(|message| UiEvent::Edited {
                message: Box::new(message),
            })
            .collect();
        assert!(commit_batch(&mut conn, coalesce_ops(ops), &[], &mut events));
        assert_eq!(cache::get_message(&conn, 7, 5).unwrap().text, "latest");
        assert!(matches!(&events[..], [UiEvent::Edited { message }] if message.text == "latest"));
    }

    #[test]
    fn rejected_raw_receipt_does_not_overwrite_the_badge() {
        let db = store::open(":memory:").unwrap();
        cache::save_dialogs(&mut db.lock().unwrap(), 0, &[dialog(7, 10)], false).unwrap();
        let ui = UiSink::with_account("42", "");
        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(Channel::<Vec<UiEventEnvelope>>::new(move |body| {
            sent.send(body.deserialize::<serde_json::Value>().unwrap())
                .unwrap();
            Ok(())
        }));
        let receipt = |max_id, still_unread_count| {
            tl::enums::Update::ReadHistoryInbox(tl::types::UpdateReadHistoryInbox {
                folder_id: None,
                peer: tl::enums::Peer::User(tl::types::PeerUser { user_id: 7 }),
                top_msg_id: None,
                max_id,
                still_unread_count,
                pts: max_id,
                pts_count: 1,
            })
        };
        let settings = Settings::new(std::env::temp_dir());
        apply_raw_updates(&db, &ui, &settings, 42, vec![receipt(10, 0), receipt(6, 4)]);
        assert_eq!(
            cache::load_dialogs(&db.lock().unwrap()).unwrap()[0].unread,
            0
        );
        assert_eq!(
            received.try_recv().unwrap(),
            serde_json::json!([{
                "account": "42",
                "event": { "type": "readInbox", "peerId": 7, "stillUnread": 0 }
            }])
        );
    }

    #[test]
    fn rejected_older_edit_does_not_create_a_phantom_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let current = MessageRow {
            edited: true,
            edit_date: Some(200),
            ..row(5, "current")
        };
        cache::save_messages_live_inner(&conn, std::slice::from_ref(&current)).unwrap();
        let incoming = MessageRow {
            edited: true,
            edit_date: Some(100),
            ..row(5, "stale")
        };
        let ops = vec![CacheOp::Edit(Box::new(incoming))];
        assert!(commit_batch(
            &mut conn,
            coalesce_ops(ops),
            &[],
            &mut Vec::new()
        ));
        assert_eq!(cache::get_message(&conn, 7, 5).unwrap().text, current.text);
        assert!(cache::load_revisions(&conn, 7, 5).unwrap().is_empty());
    }

    #[test]
    fn inbox_receipts_ignore_lower_watermarks_without_reverting_new_arrivals_or_manual_marks() {
        for same_batch in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[dialog(7, 10)], false).unwrap();
            let mut ops = vec![CacheOp::ReadInbox {
                peer_id: 7,
                still_unread: 0,
                max_id: 10,
            }];
            let mut events = vec![UiEvent::ReadInbox {
                peer_id: 7,
                still_unread: 0,
            }];
            if !same_batch {
                assert!(commit_batch(
                    &mut conn,
                    std::mem::take(&mut ops),
                    &[],
                    &mut events
                ));
                events.clear();
            }
            ops.extend([
                CacheOp::UnreadMark {
                    peer_id: 7,
                    marked: true,
                },
                CacheOp::Save(vec![row(11, "new")]),
                CacheOp::BumpUnread {
                    peer_id: 7,
                    delta: 1,
                    msg_ids: vec![11],
                },
                CacheOp::ReadInbox {
                    peer_id: 7,
                    still_unread: 5,
                    max_id: 6,
                },
            ]);
            events.push(UiEvent::ReadInbox {
                peer_id: 7,
                still_unread: 5,
            });
            assert!(commit_batch(&mut conn, coalesce_ops(ops), &[], &mut events));
            let dialog = &cache::load_dialogs(&conn).unwrap()[0];
            assert_eq!(
                (dialog.read_inbox_max_id, dialog.unread, dialog.unread_mark),
                (10, 1, true)
            );
            assert!(!events.iter().any(|e| matches!(
                e,
                UiEvent::ReadInbox {
                    still_unread: 5,
                    ..
                }
            )));
        }
    }

    #[test]
    fn live_message_ops_keep_the_dialog_preview_monotonic() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 2)], false).unwrap();
        replay(&conn, CacheOp::Save(vec![row(1, "one"), row(2, "two")])).unwrap();
        assert_eq!(preview(&conn, 7), ("cached".into(), 100, false, 2));

        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                text: "two edited".into(),
                ..row(2, "two")
            }]),
        )
        .unwrap();
        assert_eq!(
            preview(&conn, 7).0,
            "two edited",
            "editing the preview message refreshes its text"
        );
        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                text: "late old edit".into(),
                ..row(1, "one")
            }]),
        )
        .unwrap();
        assert_eq!(
            preview(&conn, 7).0,
            "two edited",
            "an older edit cannot move the preview backwards"
        );

        replay(
            &conn,
            CacheOp::Save(vec![MessageRow {
                outgoing: true,
                ..row(3, "three")
            }]),
        )
        .unwrap();
        assert_eq!(preview(&conn, 7), ("three".into(), 1003, true, 3));
        replay(
            &conn,
            CacheOp::MarkDeleted {
                peer_id: Some(7),
                ids: vec![3],
            },
        )
        .unwrap();
        assert_eq!(preview(&conn, 7), ("two edited".into(), 1002, false, 2));
        replay(
            &conn,
            CacheOp::Delete {
                peer_id: Some(7),
                ids: vec![2, 1],
            },
        )
        .unwrap();
        assert_eq!(
            preview(&conn, 7),
            (String::new(), 0, false, 0),
            "no cached successor means refetch"
        );
    }

    fn raw_read_outbox(max_id: i32) -> tl::enums::Update {
        tl::enums::Update::ReadHistoryOutbox(tl::types::UpdateReadHistoryOutbox {
            peer: tl::enums::Peer::User(tl::types::PeerUser { user_id: 7 }),
            max_id,
            pts: max_id,
            pts_count: 1,
        })
    }

    #[test]
    fn read_outbox_updates_publish_live_events_and_store_receipts() {
        let db = store::open(":memory:").unwrap();
        let ui = UiSink::with_account("42", "");
        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(Channel::<Vec<UiEventEnvelope>>::new(move |body| {
            sent.send(body.deserialize::<serde_json::Value>().unwrap())
                .unwrap();
            Ok(())
        }));
        let settings = Settings::new(std::env::temp_dir());
        let channel_read =
            tl::enums::Update::ReadChannelOutbox(tl::types::UpdateReadChannelOutbox {
                channel_id: 17,
                max_id: 6,
            });
        apply_raw_updates(
            &db,
            &ui,
            &settings,
            42,
            vec![raw_read_outbox(5), channel_read],
        );

        assert_eq!(
            received.try_recv().unwrap(),
            serde_json::json!([
                {
                    "account": "42",
                    "event": { "type": "readOutbox", "peerId": 7, "maxId": 5, "source": "live" }
                },
                {
                    "account": "42",
                    "event": { "type": "readOutbox", "peerId": -1_000_000_000_017i64, "maxId": 6, "source": "live" }
                }
            ])
        );
        let conn = db.lock().unwrap();
        for (peer_id, max_id) in [(7, 5), (-1_000_000_000_017, 6)] {
            let receipts = cache::read_receipts(&conn, peer_id, 2).unwrap();
            assert_eq!(receipts.len(), 1);
            assert_eq!(receipts[0].max_id, max_id);
            assert!(receipts[0].at > 0);
        }
    }

    #[test]
    fn replay_failure_rolls_back_every_op_and_suppresses_ui_events() {
        let db = store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_second_receipt BEFORE INSERT ON read_receipts
                 WHEN NEW.max_id = 2 BEGIN SELECT RAISE(ABORT, 'replay failpoint'); END;",
            )
            .unwrap();
        }
        let seen = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let channel = {
            let seen = Arc::clone(&seen);
            Channel::<Vec<UiEventEnvelope>>::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    seen.lock()
                        .extend(serde_json::from_str::<Vec<serde_json::Value>>(&json).unwrap());
                }
                Ok(())
            })
        };
        let ui = UiSink::with_account("test", "Test");
        ui.attach(channel);
        let settings = Settings::new(
            std::env::temp_dir().join(format!("project_alpha-update-test-{}", std::process::id())),
        );

        apply_raw_updates(
            &db,
            &ui,
            &settings,
            7,
            vec![raw_read_outbox(1), raw_read_outbox(2)],
        );

        assert!(
            seen.lock().is_empty(),
            "a rolled-back batch emits no UI events"
        );
        let conn = db.lock().unwrap();
        let read_outbox: i32 = conn
            .query_row(
                "SELECT read_outbox FROM dialogs WHERE peer_id = 7",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            read_outbox, 0,
            "the first operation rolls back with the failing second one"
        );
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 0);
    }

    #[test]
    fn deletion_targets_groups_ids_by_peer() {
        let db = store::open(":memory:").unwrap();
        let below_ceiling = cache::CHANNEL_ID_CEILING - 1;
        {
            let conn = db.lock().unwrap();
            // (id, peer): 1,2,4 -> peer 7; 3 -> peer 8; 6 -> channel range (excluded).
            for (id, peer) in [(1i32, 7i64), (2, 7), (3, 8), (4, 7), (6, below_ceiling)] {
                conn.execute(
                    "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral)
                     VALUES(?1,?2,'',0,'','photo',0,0,0,0,'',0,0,'[]','[]',0,0)",
                    rusqlite::params![peer, id],
                )
                .unwrap();
            }
        }
        let conn = db.lock().unwrap();
        // id 5 is absent; id 6 is in the channel range and must be excluded.
        let mut targets = super::deletion_targets(&conn, &[1, 2, 3, 4, 5, 6]);
        targets.sort_by_key(|(peer, _)| *peer);
        for (_, ids) in &mut targets {
            ids.sort();
        }
        assert_eq!(targets, vec![(7, vec![1, 2, 4]), (8, vec![3])]);
        assert!(super::deletion_targets(&conn, &[]).is_empty());
    }

    /// Item 4 — catch-up age-gate: switching back after a lazy period replays
    /// stale messages; only fresh ones (<= 60s old) may ring. Live fresh
    /// messages pass unchanged; non-message events never notify.
    #[test]
    fn history_delivery_notifications_respect_edits_deletions_and_duplicates() {
        let msg = |peer_id, id| UiEvent::Message {
            message: Box::new(MessageRow {
                peer_id,
                ..row(id, "old")
            }),
            peer: Box::new(PeerSummary {
                kind: "group".into(),
                title: "Group".into(),
                photo_id: None,
            }),
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
            archived: None,
            muted: None,
        };
        let channel = cache::CHANNEL_ID_CEILING - 23;
        let events = vec![
            msg(7, 10),
            msg(7, 10),
            msg(7, 11),
            msg(channel, 11),
            msg(channel, 12),
            UiEvent::Edited {
                message: Box::new(row(10, "latest")),
            },
            UiEvent::Deleted {
                peer_id: None,
                ids: vec![11],
                keep_locally: None,
            },
            UiEvent::Deleted {
                peer_id: Some(channel),
                ids: vec![12],
                keep_locally: None,
            },
        ];
        let alerts: Vec<_> = fresh_message_notifications(&events, 1015)
            .into_iter()
            .map(|(m, _, _)| (m.peer_id, m.id, m.text.as_str()))
            .collect();
        assert_eq!(alerts, vec![(7, 10, "latest"), (channel, 11, "old")]);
    }

    #[test]
    fn catch_up_notifications_skip_stale_messages() {
        let now = 1_700_000_000i64;
        let peer = PeerSummary {
            kind: "user".into(),
            title: "Ann".into(),
            photo_id: None,
        };
        let msg = |id: i32, date: i64| UiEvent::Message {
            message: Box::new(MessageRow {
                date,
                ..row(id, "hi")
            }),
            peer: Box::new(peer.clone()),
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
            archived: None,
            muted: None,
        };
        let events = vec![
            msg(1, now - 120),                     // stale catch-up: skip
            msg(2, now - 5),                       // live fresh: ring
            msg(3, now - NOTIFY_MAX_AGE_SECS),     // boundary: ring
            msg(4, now - NOTIFY_MAX_AGE_SECS - 1), // just over: skip
            msg(5, now + 10),                      // clock skew ahead: ring
            UiEvent::Connection { online: true },  // not a message: ignored
        ];
        let ids: Vec<i32> = fresh_message_notifications(&events, now)
            .iter()
            .map(|(message, _, _)| message.id)
            .collect();
        assert_eq!(
            ids,
            vec![2, 3, 5],
            "only fresh messages ring; stale catch-up is skipped"
        );
    }

    #[test]
    fn notification_text_sanitizes_oversized_bidi_and_zalgo_floods() {
        let dirty = format!(
            "User\u{202E} 𒐫𒐫 𒐫𒐫﷽ﷺ A{}\u{E0041}B\u{2800}\u{2800}!",
            "\u{0301}".repeat(20)
        );
        assert_eq!(
            super::sanitize_notification_text(&dirty),
            "User □□ □□□ A\u{0301}\u{0301}B !"
        );
        assert_eq!(
            super::sanitize_notification_text("Привет 👨‍👩‍👧‍👦 ёжик ❤️"),
            "Привет 👨‍👩‍👧‍👦 ёжик ❤️"
        );
    }

    #[test]
    fn message_freshness_boundary_and_clock_skew() {
        let now = 1_700_000_000i64;
        assert!(
            message_is_fresh(now, now),
            "a just-arrived message is fresh"
        );
        assert!(
            message_is_fresh(now - NOTIFY_MAX_AGE_SECS, now),
            "the 60s boundary still rings"
        );
        assert!(
            !message_is_fresh(now - NOTIFY_MAX_AGE_SECS - 1, now),
            "older than 60s is stale"
        );
        assert!(
            message_is_fresh(now + 30, now),
            "a future date (clock skew) counts as fresh"
        );
    }

    #[test]
    fn update_watermark_maps_the_committed_message_box_state() {
        let common = State {
            date: 10,
            seq: 20,
            message_box: Some(MessageBox::Common { pts: 30 }),
        };
        match update_watermark(&common) {
            Some(UpdateState::Primary { pts, date, seq }) => {
                assert_eq!((pts, date, seq), (30, 10, 20));
            }
            _ => panic!("expected Primary watermark"),
        }

        let secondary = State {
            date: 1,
            seq: 2,
            message_box: Some(MessageBox::Secondary { qts: 7 }),
        };
        assert!(matches!(
            update_watermark(&secondary),
            Some(UpdateState::Secondary { qts: 7 })
        ));

        let channel = State {
            date: 3,
            seq: 4,
            message_box: Some(MessageBox::Channel {
                channel_id: 99,
                pts: 5,
            }),
        };
        assert!(matches!(
            update_watermark(&channel),
            Some(UpdateState::Channel { id: 99, pts: 5 })
        ));

        let typing = State {
            date: 8,
            seq: 9,
            message_box: None,
        };
        assert!(
            update_watermark(&typing).is_none(),
            "no message-box advance must not persist a watermark"
        );
    }

    #[test]
    fn mixed_batch_watermark_keeps_every_box() {
        // F-1: a batch touching private + channel + secondary state must
        // persist all of them, not just the last update's box.
        let mut watermark = BatchWatermark::default();
        watermark.observe(&State {
            date: 1,
            seq: 2,
            message_box: Some(MessageBox::Common { pts: 10 }),
        });
        watermark.observe(&State {
            date: 3,
            seq: 4,
            message_box: Some(MessageBox::Channel {
                channel_id: 99,
                pts: 5,
            }),
        });
        watermark.observe(&State {
            date: 5,
            seq: 6,
            message_box: Some(MessageBox::Secondary { qts: 7 }),
        });
        watermark.observe(&State {
            date: 7,
            seq: 8,
            message_box: None,
        });
        let states = watermark.into_states();
        assert!(
            states
                .iter()
                .any(|s| matches!(s, UpdateState::Primary { pts: 10, .. }))
        );
        assert!(
            states
                .iter()
                .any(|s| matches!(s, UpdateState::Secondary { qts: 7 }))
        );
        assert!(
            states
                .iter()
                .any(|s| matches!(s, UpdateState::Channel { id: 99, pts: 5 }))
        );
        assert_eq!(states.len(), 3);
    }

    /// (a) The critical trap: an empty `merged` with a non-empty watermark (a
    /// box advance that produced no cache op) must STILL run the transaction
    /// and persist the state. `commit_batch` is the exact tx body `run` uses.
    #[test]
    fn empty_batch_with_a_watermark_still_commits_the_state() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let states = vec![
            UpdateState::Primary {
                pts: 30,
                date: 10,
                seq: 20,
            },
            UpdateState::Channel { id: 99, pts: 5 },
        ];
        let mut events = Vec::new();
        assert!(commit_batch(&mut conn, Vec::new(), &states, &mut events));
        assert!(events.is_empty());
        let (pts, date, seq): (i64, i64, i64) = conn
            .query_row("SELECT pts, date, seq FROM update_state", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        assert_eq!((pts, date, seq), (30, 10, 20));
        let channel_pts: i64 = conn
            .query_row(
                "SELECT pts FROM channel_state WHERE peer_id = 99",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(channel_pts, 5);
    }

    /// (b) The batch and its watermark are atomic: a failing op rolls back BOTH
    /// the cache work and the watermark advance (the state stays at the last
    /// durable value, so catch_up replays the failed batch instead of skipping).
    #[test]
    fn batch_and_watermark_roll_back_together() {
        let db = store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
            // A durable starting watermark the failed batch must not pass.
            let tx = conn.transaction().unwrap();
            write_update_state_in_tx(
                &tx,
                &UpdateState::Primary {
                    pts: 1,
                    date: 1,
                    seq: 1,
                },
            )
            .unwrap();
            tx.commit().unwrap();
            // Failpoint: a receipt inside the batch aborts the transaction.
            conn.execute_batch(
                "CREATE TRIGGER fail_receipt BEFORE INSERT ON read_receipts
                 WHEN NEW.max_id = 2 BEGIN SELECT RAISE(ABORT, 'replay failpoint'); END;",
            )
            .unwrap();
        }
        let mut conn = db.lock().unwrap();
        let ops = coalesce_ops(vec![
            CacheOp::ReadOutbox {
                peer_id: 7,
                max_id: 1,
            },
            CacheOp::Receipt {
                peer_id: 7,
                max_id: 1,
                at: 10,
            },
            CacheOp::ReadOutbox {
                peer_id: 7,
                max_id: 2,
            },
            CacheOp::Receipt {
                peer_id: 7,
                max_id: 2,
                at: 11,
            },
        ]);
        let states = vec![UpdateState::Primary {
            pts: 99,
            date: 99,
            seq: 99,
        }];
        let mut events = Vec::new();
        assert!(!commit_batch(&mut conn, ops, &states, &mut events));
        let read_outbox: i32 = conn
            .query_row(
                "SELECT read_outbox FROM dialogs WHERE peer_id = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // The two pushes coalesce into ONE ReadOutbox carrying MAX=2; this
        // asserts that the single coalesced op rolled back as well.
        assert_eq!(
            read_outbox, 0,
            "the coalesced ReadOutbox (MAX=2) rolls back too"
        );
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 0);
        let pts: i64 = conn
            .query_row("SELECT pts FROM update_state", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            pts, 1,
            "the watermark rolls back to the last durable value, not 99"
        );
    }

    /// (b2) The reverse direction: every cache op replays first, then the
    /// watermark write itself fails. The ops must roll back with it, so the
    /// durable pts stays put and catch_up replays the batch.
    #[test]
    fn failing_watermark_write_rolls_back_the_batch_ops() {
        let db = store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
            let tx = conn.transaction().unwrap();
            write_update_state_in_tx(
                &tx,
                &UpdateState::Primary {
                    pts: 1,
                    date: 1,
                    seq: 1,
                },
            )
            .unwrap();
            tx.commit().unwrap();
            // Failpoint on the watermark WRITE: by the time it fires, both ops
            // below have already been replayed inside the same transaction.
            conn.execute_batch(
                "CREATE TRIGGER fail_watermark BEFORE UPDATE ON update_state
                 BEGIN SELECT RAISE(ABORT, 'watermark failpoint'); END;",
            )
            .unwrap();
        }
        let mut conn = db.lock().unwrap();
        let ops = vec![
            CacheOp::ReadOutbox {
                peer_id: 7,
                max_id: 5,
            },
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 3,
                msg_ids: vec![],
            },
        ];
        let states = vec![UpdateState::Primary {
            pts: 99,
            date: 99,
            seq: 99,
        }];
        let mut events = Vec::new();
        assert!(!commit_batch(&mut conn, ops, &states, &mut events));
        let (read_outbox, unread): (i32, i32) = conn
            .query_row(
                "SELECT read_outbox, unread FROM dialogs WHERE peer_id = 7",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            read_outbox, 0,
            "the replayed ReadOutbox rolls back with the watermark"
        );
        assert_eq!(
            unread, 0,
            "the replayed BumpUnread rolls back with the watermark"
        );
        let pts: i64 = conn
            .query_row("SELECT pts FROM update_state", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            pts, 1,
            "the rejected watermark write leaves the durable pts untouched"
        );
    }

    /// (c) Presence/Typing dedup keeps the LAST value per peer (Typing per
    /// peer+user, so a group's other typists survive); order of the rest holds.
    #[test]
    fn ephemeral_event_dedup_keeps_the_last_per_peer() {
        let presence = |peer_id: i64, kind: &'static str| UiEvent::Presence {
            peer_id,
            presence: Presence { kind, at: 0 },
        };
        let typing = |peer_id: i64, user_id: i64, action: &'static str| UiEvent::Typing {
            peer_id,
            user_id,
            topic_id: None,
            action,
        };
        let mut events = vec![
            presence(7, "online"),
            typing(7, 7, "typing"),
            presence(8, "online"),
            typing(9, 100, "typing"),
            presence(7, "offline"),
            typing(7, 7, "cancel"),
            typing(9, 200, "voice"),
            UiEvent::Connection { online: true },
        ];
        dedup_ephemeral_events(&mut events);
        let presences: Vec<(i64, &'static str)> = events
            .iter()
            .filter_map(|e| match e {
                UiEvent::Presence { peer_id, presence } => Some((*peer_id, presence.kind)),
                _ => None,
            })
            .collect();
        assert_eq!(presences, vec![(8, "online"), (7, "offline")]);
        let typings: Vec<(i64, i64, &'static str)> = events
            .iter()
            .filter_map(|e| match e {
                UiEvent::Typing {
                    peer_id,
                    user_id,
                    action,
                    ..
                } => Some((*peer_id, *user_id, *action)),
                _ => None,
            })
            .collect();
        assert_eq!(
            typings,
            vec![(9, 100, "typing"), (7, 7, "cancel"), (9, 200, "voice")]
        );
        assert!(matches!(
            events.last(),
            Some(UiEvent::Connection { online: true })
        ));
        assert_eq!(events.len(), 6);
    }

    /// (d) Coalescing adjacent Saves must not reorder a deletion mark: the
    /// later Save of a deleted id keeps the row flagged (anti-delete), and the
    /// disjoint new-message Saves still merge into one.
    #[test]
    fn coalescing_saves_preserves_anti_delete_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
        let ops = vec![
            CacheOp::Save(vec![row(1, "v1")]),
            CacheOp::Save(vec![row(2, "two")]),
            CacheOp::MarkDeleted {
                peer_id: Some(7),
                ids: vec![1],
            },
            CacheOp::Save(vec![MessageRow {
                text: "v2".into(),
                ..row(1, "v1")
            }]),
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(
            merged.len(),
            3,
            "the two disjoint new Saves merge; the mark keeps its place"
        );
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 2));
        assert!(matches!(&merged[1], CacheOp::MarkDeleted { .. }));
        assert!(matches!(&merged[2], CacheOp::Save(rows) if rows.len() == 1));
        let tx = conn.transaction().unwrap();
        for op in merged {
            replay(&tx, op).unwrap();
        }
        tx.commit().unwrap();
        let one = cache::get_message(&conn, 7, 1).unwrap();
        assert!(
            one.deleted,
            "the deleted row stays flagged despite the later Save"
        );
        assert_eq!(one.text, "v2", "the later edit's text still lands");
        assert!(!cache::get_message(&conn, 7, 2).unwrap().deleted);
    }

    /// Edits are never merged, so every intermediate version is captured in order.
    #[test]
    fn coalescing_never_merges_an_edit_series_across_capture_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let ops = vec![
            CacheOp::Save(vec![row(1, "v1")]),
            CacheOp::Edit(Box::new(row(1, "v2"))),
            CacheOp::Edit(Box::new(row(1, "v3"))),
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 3, "an edit series is never coalesced");
        let tx = conn.transaction().unwrap();
        for op in merged {
            replay(&tx, op).unwrap();
        }
        tx.commit().unwrap();
        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 2);
        assert_eq!(revs[0].text, "v2", "newest first");
        assert_eq!(revs[1].text, "v1");
    }

    /// Receipts retain the boundaries between unread bumps, and the newest
    /// outbox watermark wins even when pushes arrive out of order.
    #[test]
    fn read_dedup_keeps_inbox_boundaries_and_the_max_outbox() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
        let ops = vec![
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![],
            },
            CacheOp::ReadInbox {
                peer_id: 7,
                still_unread: 5,
                max_id: 0,
            },
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![],
            },
            CacheOp::ReadInbox {
                peer_id: 7,
                still_unread: 2,
                max_id: 0,
            },
            CacheOp::ReadOutbox {
                peer_id: 7,
                max_id: 9,
            },
            CacheOp::ReadOutbox {
                peer_id: 7,
                max_id: 4,
            },
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 5);
        assert!(matches!(&merged[0], CacheOp::BumpUnread { delta: 1, .. }));
        assert!(matches!(
            &merged[1],
            CacheOp::ReadInbox {
                still_unread: 5,
                ..
            }
        ));
        assert!(matches!(&merged[2], CacheOp::BumpUnread { delta: 1, .. }));
        assert!(matches!(
            &merged[3],
            CacheOp::ReadInbox {
                still_unread: 2,
                ..
            }
        ));
        assert!(matches!(&merged[4], CacheOp::ReadOutbox { max_id: 9, .. }));
        let tx = conn.transaction().unwrap();
        for op in merged {
            replay(&tx, op).unwrap();
        }
        tx.commit().unwrap();
        let unread: i32 = conn
            .query_row("SELECT unread FROM dialogs WHERE peer_id = 7", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(unread, 2);
        let read_outbox: i32 = conn
            .query_row(
                "SELECT read_outbox FROM dialogs WHERE peer_id = 7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(read_outbox, 9, "the max wins even though 4 arrived last");
    }

    /// Three adjacent disjoint Saves accumulate their keys: C merges only when
    /// it does not overlap the keys of the FIRST two. A regression that reset
    /// the key set after each merge would merge C into B here.
    #[test]
    fn save_coalescing_accumulates_every_merged_key() {
        let ops = vec![
            CacheOp::Save(vec![row(1, "a")]),
            CacheOp::Save(vec![row(2, "b")]),
            // C overlaps A's key (slot 1) but not B's: with an accumulating key
            // set it stays separate; with a reset one it would merge.
            CacheOp::Save(vec![row(1, "a2")]),
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(
            merged.len(),
            2,
            "A+B merge; C overlaps A's key set and stays separate"
        );
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 2));
        assert!(matches!(&merged[1], CacheOp::Save(rows) if rows.len() == 1));
    }

    #[test]
    fn alternating_save_and_bump_unread_coalesce() {
        let ops = vec![
            CacheOp::Save(vec![row(1, "m1")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![],
            },
            CacheOp::Save(vec![row(2, "m2")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![],
            },
            CacheOp::Save(vec![MessageRow {
                peer_id: 8,
                ..row(3, "m3")
            }]),
            CacheOp::BumpUnread {
                peer_id: 8,
                delta: 1,
                msg_ids: vec![],
            },
            CacheOp::Save(vec![row(4, "m4")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![],
            },
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 3);
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 4));
        assert!(matches!(
            &merged[1],
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 3,
                ..
            }
        ));
        assert!(matches!(
            &merged[2],
            CacheOp::BumpUnread {
                peer_id: 8,
                delta: 1,
                ..
            }
        ));
    }

    #[test]
    fn media_copy_dedup_releases_on_drop_and_panic() {
        let slot = "dedup-test-slot";
        assert!(claim_media_copy_ids(slot, 1, 777, vec![]).is_none());
        // Claim [10, 11, 10] -> deduplicates within batch to [10, 11].
        let guard = claim_media_copy_ids(slot, 1, 777, vec![10, 11, 10]).unwrap();
        assert_eq!(guard.ids, [10, 11]);

        // Overlapping claim on the same (slot, gen, peer) filters out in-flight ids.
        let guard2 = claim_media_copy_ids(slot, 1, 777, vec![10, 12]).unwrap();
        assert_eq!(guard2.ids, [12]);
        assert!(claim_media_copy_ids(slot, 1, 777, vec![10, 11, 12]).is_none());

        let other_gen = claim_media_copy_ids(slot, 2, 777, vec![10]).unwrap();
        let other_peer = claim_media_copy_ids(slot, 1, 778, vec![10]).unwrap();
        let other_slot = claim_media_copy_ids("dedup-other-slot", 1, 777, vec![10]).unwrap();

        drop(guard);
        assert_eq!(
            claim_media_copy_ids(slot, 1, 777, vec![12, 10])
                .unwrap()
                .ids,
            [10]
        );
        assert!(claim_media_copy_ids(slot, 2, 777, vec![10]).is_none());
        assert!(claim_media_copy_ids(slot, 1, 778, vec![10]).is_none());
        assert!(claim_media_copy_ids("dedup-other-slot", 1, 777, vec![10]).is_none());
        drop((other_gen, other_peer, other_slot));
        let group = guard2.group.clone();
        drop(guard2);
        assert!(
            !IN_FLIGHT_MEDIA_COPIES
                .get()
                .unwrap()
                .lock()
                .contains_key(&group)
        );

        // Keys are released even if a task panics while holding the guard.
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _panic_guard = claim_media_copy_ids(slot, 1, 777, vec![10, 11]).unwrap();
            panic!("simulated task panic");
        }));
        assert!(res.is_err());

        let reclaimed = claim_media_copy_ids(slot, 1, 777, vec![10, 11]).unwrap();
        assert_eq!(reclaimed.ids, [10, 11]);
    }

    #[tokio::test]
    async fn media_copy_abort_releases_pending_batch() {
        let slot = "dedup-aborted-batch";
        let ids: Vec<_> = (0..1000).collect();
        let claim = claim_media_copy_ids(slot, 1, 777, ids.clone()).unwrap();
        let task = tokio::spawn(async move {
            let _claim = claim;
            std::future::pending::<()>().await;
        });
        assert!(claim_media_copy_ids(slot, 1, 777, vec![1, 3]).is_none());
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(
            claim_media_copy_ids(slot, 1, 777, ids.clone()).unwrap().ids,
            ids
        );
    }

    #[test]
    fn forum_topic_reactions_update_cache_and_ui() {
        let mut ops = Vec::new();
        let mut block_changes = Vec::new();
        let settings = Settings::new(std::env::temp_dir());
        let update = tl::types::UpdateMessageReactions {
            peer: tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 10 }),
            msg_id: 42,
            top_msg_id: Some(7),
            saved_peer_id: None,
            reactions: tl::enums::MessageReactions::Reactions(tl::types::MessageReactions {
                min: false,
                can_see_list: false,
                reactions_as_tags: false,
                results: vec![tl::enums::ReactionCount::Count(tl::types::ReactionCount {
                    chosen_order: Some(0),
                    reaction: tl::enums::Reaction::Emoji(tl::types::ReactionEmoji {
                        emoticon: "👍".into(),
                    }),
                    count: 3,
                })],
                recent_reactions: None,
                top_reactors: None,
            }),
        };
        let mut events = Vec::new();
        super::raw_event(
            &mut ops,
            &mut block_changes,
            &mut events,
            tl::enums::Update::MessageReactions(update),
            &settings,
            "42",
            0,
        );
        assert!(matches!(
            events.first(),
            Some(UiEvent::Reactions { id: 42, .. })
        ));
        assert!(matches!(
            ops.first(),
            Some(CacheOp::Reactions { id: 42, .. })
        ));
    }

    #[test]
    fn sanitize_preview_preserves_consecutive_shan_digits() {
        let digits: String = ('\u{1090}'..='\u{1099}').collect();
        assert_eq!(sanitize_notification_text(&digits), digits);
    }

    #[test]
    fn missing_pin_order_is_not_an_explicit_clear() {
        assert_eq!(pinned_dialog_order(None), None);
        assert_eq!(pinned_dialog_order(Some(vec![])), Some(vec![]));
    }

    #[test]
    fn wave1_rejected_updates_do_not_leak_preview_or_events_and_read_inbox_blocks_false_unread() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 10)], false).unwrap();
        // #002: tombstone msg 11, then replay Save(11) + UiEvent::Message(11)
        cache::delete_messages(&mut conn, false, Some(7), &[11]).unwrap();
        let mut events = vec![UiEvent::Message {
            message: Box::new(row(11, "ghost deleted")),
            peer: Box::new(PeerSummary {
                kind: "user".into(),
                title: "Ann".into(),
                photo_id: None,
            }),
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
            archived: None,
            muted: None,
        }];
        let ops = vec![
            CacheOp::Save(vec![row(11, "ghost deleted")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![11],
            },
        ];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(
            events.is_empty(),
            "rejected tombstoned row must drop its UI event"
        );
        let d = &cache::load_dialogs(&conn).unwrap()[0];
        assert_eq!(d.last_id, 10, "rejected row must not move dialog preview");
        assert_eq!(d.unread, 0, "rejected row must not bump unread");

        // #027: ReadHistoryInbox(max_id=50, still_unread=0) before replayed already-read msg 40
        let ops2 = vec![
            CacheOp::ReadInbox {
                peer_id: 7,
                still_unread: 0,
                max_id: 50,
            },
            CacheOp::Save(vec![row(40, "already read")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![40],
            },
        ];
        let mut ev2 = Vec::new();
        assert!(commit_batch(&mut conn, ops2, &[], &mut ev2));
        assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 0);

        // Newer message above read_inbox_max_id (51 > 50) DOES bump unread
        let ops3 = vec![
            CacheOp::Save(vec![row(51, "truly unread")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![51],
            },
        ];
        assert!(commit_batch(&mut conn, ops3, &[], &mut ev2));
        assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 1);

        // #029: first message of a brand-new conversation creates a dialog row in the same tx
        let new_row = MessageRow {
            peer_id: 99,
            id: 1,
            text: "hello new".into(),
            ..row(1, "hello new")
        };
        let ops4 = vec![
            CacheOp::Save(vec![new_row]),
            CacheOp::EnsureDialog {
                peer_id: 99,
                peer: PeerSummary {
                    kind: "user".into(),
                    title: "New User".into(),
                    photo_id: None,
                },
                message_id: 1,
            },
            CacheOp::BumpUnread {
                peer_id: 99,
                delta: 1,
                msg_ids: vec![1],
            },
        ];
        assert!(commit_batch(&mut conn, ops4, &[], &mut ev2));
        let all_dialogs = cache::load_dialogs(&conn).unwrap();
        let created = all_dialogs
            .iter()
            .find(|d| d.id == 99)
            .expect("new dialog row created");
        assert_eq!(created.title, "New User");
        assert_eq!(created.last_text, "hello new");
        assert_eq!(created.unread, 1);
    }

    #[tokio::test]
    async fn wave1_sender_pool_abort_closes_updates_channel() {
        // #005 + Section 3 integration regression inside project_alpha cargo test --lib
        let session = Arc::new(grammers_session::storages::MemorySession::default());
        let pool = grammers_client::sender::SenderPool::new(session, 12345);
        let mut updates = pool.updates;
        let runner_handle = tokio::spawn(pool.runner.run());
        tokio::task::yield_now().await;
        runner_handle.abort();
        let _ = runner_handle.await;
        let closed = tokio::time::timeout(Duration::from_secs(1), updates.recv())
            .await
            .expect("updates receiver must close promptly when SenderPoolRunner is aborted");
        assert!(
            closed.is_none(),
            "aborted SenderPool must not leak resync_task keeping updates open"
        );
    }

    #[test]
    fn notification_view_split_is_independent_of_the_primary_topic() {
        let view = ActiveView::new(Some(-100123), Some(12)).with_secondary(Some(7));
        assert!(view_covers_message(view, 7, None));
        assert!(view_covers_message(view, 7, Some(11)));
        assert!(!view_covers_message(view, -100123, Some(11)));
        assert!(!view_covers_message(view, 9, None));
        assert!(view_covers_message(
            ActiveView::default().with_secondary(Some(7)),
            7,
            None
        ));
        let duplicate = ActiveView::new(Some(7), Some(12)).with_secondary(Some(7));
        assert!(!view_covers_message(duplicate, 7, Some(11)));
        assert_eq!(
            ActiveView::default().with_secondary(Some(0)),
            ActiveView::default()
        );
    }

    #[test]
    fn streamer_delayed_batch_stays_silent_and_keeps_its_message() {
        let message = || UiEvent::Message {
            message: Box::new(row(10, "late")),
            peer: Box::new(PeerSummary {
                kind: "group".into(),
                title: "Group".into(),
                photo_id: None,
            }),
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
            archived: None,
            muted: None,
        };
        let mut events = [message(), UiEvent::Connection { online: true }];
        silence_delayed_alerts(&mut events);
        assert!(fresh_message_notifications(&events, 1015).is_empty());
        assert!(
            matches!(&events[0], UiEvent::Message { message, silent: Some(true), .. } if message.id == 10)
        );
        assert!(matches!(events[1], UiEvent::Connection { online: true }));
        assert_eq!(fresh_message_notifications(&[message()], 1015).len(), 1);
    }

    #[test]
    fn notification_view_general_accepts_implicit_topic() {
        let view = ActiveView::new(Some(-100123), Some(crate::forum::GENERAL_TOPIC));
        assert!(view_covers_message(view, -100123, None));
        assert!(!view_covers_message(view, -100123, Some(12)));
    }

    #[test]
    fn wave3_forum_topic_view_and_silent_message_notification_filters() {
        // #041: Viewing topic 12 suppresses ONLY topic 12, not topic 13 or unknown topic.
        let view_t12 = ActiveView::new(Some(-100123), Some(12));
        assert!(view_covers_message(view_t12, -100123, Some(12)));
        assert!(!view_covers_message(view_t12, -100123, Some(13)));
        assert!(!view_covers_message(view_t12, -100123, None));
        assert!(!view_covers_message(view_t12, -100999, Some(12)));

        // Viewing forum "All topics" (topic_id = None) suppresses any topic in that forum.
        let view_all = ActiveView::new(Some(-100123), None);
        assert!(view_covers_message(view_all, -100123, Some(12)));
        assert!(view_covers_message(view_all, -100123, Some(13)));
        assert!(!view_covers_message(view_all, -100999, Some(12)));

        // #042: Fresh silent message must not notify; non-silent fresh message notifies with topic.
        let now = 1_700_000_000i64;
        let peer = PeerSummary {
            kind: "channel".into(),
            title: "News".into(),
            photo_id: None,
        };
        let events = vec![
            UiEvent::Message {
                message: Box::new(MessageRow {
                    date: now - 2,
                    ..row(1, "quiet")
                }),
                peer: Box::new(peer.clone()),
                topic_id: Some(12),
                hidden_by_block_list: None,
                silent: Some(true),
                archived: None,
                muted: None,
            },
            UiEvent::Message {
                message: Box::new(MessageRow {
                    date: now - 2,
                    ..row(2, "loud")
                }),
                peer: Box::new(peer),
                topic_id: Some(13),
                hidden_by_block_list: None,
                silent: None,
                archived: None,
                muted: None,
            },
        ];
        let notifies = fresh_message_notifications(&events, now);
        assert_eq!(notifies.len(), 1);
        assert_eq!(notifies[0].0.id, 2);
        assert_eq!(notifies[0].2, Some(13));
    }

    #[test]
    fn flood_wait_delay_parses_rpc_seconds_and_caps() {
        let flood = InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 420,
            name: "FLOOD_WAIT".to_owned(),
            value: Some(42),
            caused_by: None,
        });
        assert_eq!(flood_wait_delay(&flood), Some(Duration::from_secs(42)));

        let huge = InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 420,
            name: "FLOOD_PREMIUM_WAIT".to_owned(),
            value: Some(9_999),
            caused_by: None,
        });
        assert_eq!(flood_wait_delay(&huge), Some(Duration::from_secs(3600)));

        let other = InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: "PEER_ID_INVALID".to_owned(),
            value: None,
            caused_by: None,
        });
        assert_eq!(flood_wait_delay(&other), None);
    }

    fn local_deletion_sink() -> (UiSink, std::sync::mpsc::Receiver<serde_json::Value>) {
        let ui = UiSink::with_account("42", "");
        let (sent, received) = std::sync::mpsc::channel();
        ui.attach(Channel::<Vec<UiEventEnvelope>>::new(move |body| {
            sent.send(body.deserialize::<serde_json::Value>().unwrap())
                .unwrap();
            Ok(())
        }));
        (ui, received)
    }

    #[test]
    fn history_prefetch_commits_deletions_and_badges_without_returning_messages() {
        use crate::chats::{HistoryRead::Prefetch, commit_history_page};
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let d = cache::DialogRow {
                unread: 1,
                ..dialog(7, 9)
            };
            cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
            cache::save_messages_live_inner(&conn, &[row(9, "gone")]).unwrap();
            let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
            let (page, events) = commit_history_page(
                &mut conn,
                save,
                7,
                Prefetch,
                5,
                &[row(8, "cached")],
                snapshot,
            )
            .unwrap();
            assert!(page.messages.is_empty());
            assert_eq!(cache::get_message(&conn, 7, 8).unwrap().text, "cached");
            assert_eq!(
                cache::get_message(&conn, 7, 9).map(|m| m.deleted),
                save.then_some(true)
            );
            assert_eq!(
                serde_json::to_value(events).unwrap(),
                serde_json::json!([
                    {"type":"deleted", "peerId":7, "ids":[9], "keepLocally":save},
                    {"type":"readInbox", "peerId":7, "stillUnread":0}
                ])
            );
        }
    }

    #[test]
    fn history_reconcile_spares_delayed_rows_below_the_previous_maximum() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        for save in [false, true] {
            for before in [None, Some(101)] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                cache::save_messages_live_inner(&conn, &[row(100, "head"), row(98, "removed")])
                    .unwrap();
                let snapshot = cache::history_snapshot(&conn, 7, before).unwrap();
                cache::save_messages_live_inner(&conn, &[row(99, "late")]).unwrap();
                cache::set_local_message_pin(&mut conn, 7, 99, true, 1).unwrap();
                cache::save_translation(&conn, 7, 99, "ru", "google", "перевод", &[], 1).unwrap();
                let (_, events) = commit_history_page(
                    &mut conn,
                    save,
                    7,
                    Page(before),
                    2,
                    &[row(100, "head"), row(97, "older")],
                    snapshot,
                )
                .unwrap();
                assert!(
                    !cache::get_message(&conn, 7, 99)
                        .expect("late arrival lost")
                        .deleted
                );
                assert!(cache::get_message(&conn, 7, 98).is_none_or(|message| message.deleted));
                assert_eq!(cache::list_local_message_pins(&conn, 7).unwrap().len(), 1);
                assert!(
                    cache::cached_translation(&conn, 7, 99, "ru", "google")
                        .unwrap()
                        .is_some()
                );
                assert_eq!(
                    serde_json::to_value(events).unwrap(),
                    serde_json::json!([
                        {"type":"deleted", "peerId":7, "ids":[98], "keepLocally":save}
                    ])
                );
            }
        }
    }

    #[test]
    fn history_reconcile_repairs_a_dialog_before_its_first_message_is_cached() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        for save in [false, true] {
            for (outgoing, read_max, expected) in [(false, 0, 0), (true, 0, 1), (false, 9, 1)] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let d = cache::DialogRow {
                    unread: 1,
                    last_outgoing: outgoing,
                    read_inbox_max_id: read_max,
                    ..dialog(7, 9)
                };
                cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
                let fresh = [row(8, "successor")];
                let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
                let (_, events) =
                    commit_history_page(&mut conn, save, 7, Page(None), 5, &fresh, snapshot)
                        .unwrap();
                assert_eq!(preview(&conn, 7).3, 8);
                let unread = conn
                    .query_row("SELECT unread FROM dialogs WHERE peer_id = 7", [], |r| {
                        r.get::<_, i32>(0)
                    })
                    .unwrap();
                assert_eq!(unread, expected);
                assert!(matches!(&events[0], UiEvent::Deleted { ids, .. } if ids == &[9]));
                assert_eq!(events.len(), if expected == 0 { 2 } else { 1 });
                assert_eq!(
                    cache::deletion_choices(&conn, Some(7), &[9])
                        .unwrap()
                        .get(&9),
                    Some(&save)
                );
            }
        }
    }

    #[test]
    fn history_reconcile_only_retires_an_unchanged_preview_within_the_server_page() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        for save in [false, true] {
            for case in ["live", "newer", "older page", "below range", "returned"] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let d = cache::DialogRow {
                    unread: 1,
                    ..dialog(7, 9)
                };
                cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
                let before = (case == "older page").then_some(9);
                let snapshot = cache::history_snapshot(&conn, 7, before).unwrap();
                let mut rows = vec![row(8, "older")];
                match case {
                    "live" => {
                        cache::save_messages_live_inner(&conn, &[row(9, "live")]).unwrap();
                    }
                    "newer" => {
                        conn.execute("UPDATE dialogs SET last_id=10 WHERE peer_id=7", [])
                            .unwrap();
                    }
                    "below range" => rows = vec![row(12, "newer"), row(11, "page floor")],
                    "returned" => rows.insert(0, row(9, "original")),
                    _ => {}
                }
                let (_, events) =
                    commit_history_page(&mut conn, save, 7, Page(before), 2, &rows, snapshot)
                        .unwrap();
                assert!(events.is_empty(), "{case}");
                assert_eq!(
                    preview(&conn, 7).3,
                    if case == "newer" { 10 } else { 9 },
                    "{case}"
                );
                assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 1);
                assert!(
                    cache::deletion_choices(&conn, Some(7), &[9])
                        .unwrap()
                        .is_empty()
                );
            }
        }
    }

    #[test]
    fn history_reconcile_merges_badge_changes_and_ignores_a_replayed_snapshot() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let d = cache::DialogRow {
                unread: 2,
                ..dialog(7, 9)
            };
            cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
            cache::save_messages_live_inner(&conn, &[row(8, "removed"), row(7, "kept")]).unwrap();
            let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
            let replay = cache::history_snapshot(&conn, 7, None).unwrap();
            let fresh = [row(7, "kept")];
            let (_, events) =
                commit_history_page(&mut conn, save, 7, Page(None), 5, &fresh, snapshot).unwrap();
            assert_eq!(preview(&conn, 7).3, 7);
            assert_eq!(
                serde_json::to_value(events).unwrap(),
                serde_json::json!([
                    {"type":"deleted", "peerId":7, "ids":[8,9], "keepLocally":save},
                    {"type":"readInbox", "peerId":7, "stillUnread":0}
                ])
            );
            let (_, repeated) =
                commit_history_page(&mut conn, save, 7, Page(None), 5, &fresh, replay).unwrap();
            assert!(repeated.is_empty());
        }
    }

    #[test]
    fn history_cursor_follows_hidden_rows_and_keeps_overflow_reachable() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::delete_messages(&mut conn, false, Some(7), &[99, 98, 97]).unwrap();
        let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
        let (page, events) = commit_history_page(
            &mut conn,
            false,
            7,
            Page(None),
            2,
            &[row(100, "first"), row(99, "hidden")],
            snapshot,
        )
        .unwrap();
        assert!(events.is_empty());
        assert_eq!(page.messages.len(), 1);
        assert_eq!(page.next_before_id, Some(99));
        let snapshot = cache::history_snapshot(&conn, 7, page.next_before_id).unwrap();
        let (hidden, _) = commit_history_page(
            &mut conn,
            false,
            7,
            Page(page.next_before_id),
            2,
            &[row(98, "x"), row(97, "y")],
            snapshot,
        )
        .unwrap();
        assert!(hidden.messages.is_empty());
        assert_eq!(
            serde_json::to_value(&hidden).unwrap(),
            serde_json::json!({
                "messages": [], "nextBeforeId": 97, "serverHeadId": 98,
            })
        );
        let snapshot = cache::history_snapshot(&conn, 7, hidden.next_before_id).unwrap();
        let (last, _) = commit_history_page(
            &mut conn,
            false,
            7,
            Page(hidden.next_before_id),
            2,
            &[row(96, "oldest")],
            snapshot,
        )
        .unwrap();
        assert_eq!(last.messages[0].id, 96);
        assert_eq!(last.next_before_id, None);

        // Newer live delivery fills part of a full page. Using the raw server
        // offset here would lose the last row that didn't fit on screen.
        let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
        cache::save_messages_live_inner(&conn, &[row(103, "live")]).unwrap();
        let (head, _) = commit_history_page(
            &mut conn,
            false,
            7,
            Page(None),
            2,
            &[row(102, "a"), row(101, "b")],
            snapshot,
        )
        .unwrap();
        assert_eq!(
            head.messages.iter().map(|r| r.id).collect::<Vec<_>>(),
            [103, 102]
        );
        assert_eq!(head.next_before_id, Some(102));
        assert_eq!(head.server_head_id, Some(102));
        let snapshot = cache::history_snapshot(&conn, 7, head.next_before_id).unwrap();
        let (tail, _) = commit_history_page(
            &mut conn,
            false,
            7,
            Page(head.next_before_id),
            2,
            &[row(101, "b"), row(100, "first")],
            snapshot,
        )
        .unwrap();
        assert_eq!(tail.messages[0].id, 101);
    }

    #[test]
    fn history_reconcile_publishes_committed_retention_and_manual_badge_once() {
        use crate::chats::{HistoryRead::Page, commit_history_page};
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let d = cache::DialogRow {
                unread: 1,
                ..dialog(7, 9)
            };
            cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
            cache::set_unread_mark(&conn, 7, true).unwrap();
            cache::save_messages_live_inner(&conn, &[row(9, "gone")]).unwrap();
            let (ui, received) = local_deletion_sink();
            let fresh = [row(8, "older")];
            let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
            let (_, events) =
                commit_history_page(&mut conn, save, 7, Page(None), 5, &fresh, snapshot).unwrap();
            assert_eq!(preview(&conn, 7).3, 8);
            ui.send(events);
            assert_eq!(
                received.try_recv().unwrap(),
                serde_json::json!([
                    {"account":"42", "event":{"type":"deleted", "peerId":7, "ids":[9], "keepLocally":save}},
                    {"account":"42", "event":{"type":"readInbox", "peerId":7, "stillUnread":0}},
                    {"account":"42", "event":{"type":"unreadMark", "peerId":7, "unreadMark":true}},
                ])
            );
            let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
            let (_, events) =
                commit_history_page(&mut conn, save, 7, Page(None), 5, &fresh, snapshot).unwrap();
            assert!(events.is_empty());
            conn.execute_batch(
                "CREATE TRIGGER reject_preview BEFORE UPDATE OF last_id ON dialogs
                                BEGIN SELECT RAISE(ABORT, 'rollback'); END;",
            )
            .unwrap();
            let snapshot = cache::history_snapshot(&conn, 7, None).unwrap();
            assert!(commit_history_page(&mut conn, save, 7, Page(None), 5, &[], snapshot).is_err());
            assert_eq!(preview(&conn, 7).3, 8);
            assert!(!cache::get_message(&conn, 7, 8).unwrap().deleted);
        }
    }

    #[test]
    fn local_deletion_publishes_only_the_committed_prefix_and_remaining_badge() {
        let db = store::open(":memory:").unwrap();
        let (ui, received) = local_deletion_sink();
        {
            let mut conn = db.lock().unwrap();
            let d = cache::DialogRow {
                unread: 2,
                ..dialog(7, 2)
            };
            cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
            cache::save_messages_live_inner(&conn, &[row(1, "first"), row(2, "second")]).unwrap();
        }
        let _first = ui.track_local_deletion(7, &[1], false);
        let failed = ui.track_local_deletion(7, &[2], false);
        drop(failed);
        ui.commit_local_deletion(&db, 7, &[1], false).unwrap();
        assert_eq!(
            received.try_recv().unwrap(),
            serde_json::json!([
                {"account":"42", "event":{"type":"deleted", "peerId":7, "ids":[1], "keepLocally":false}},
                {"account":"42", "event":{"type":"readInbox", "peerId":7, "stillUnread":1}},
            ])
        );
        {
            let conn = db.lock().unwrap();
            assert_eq!(preview(&conn, 7).3, 2);
            assert!(cache::get_message(&conn, 7, 1).is_none());
            assert!(!cache::get_message(&conn, 7, 2).unwrap().deleted);
            conn.execute_batch(
                "CREATE TRIGGER reject_preview BEFORE UPDATE OF last_id ON dialogs
                                BEGIN SELECT RAISE(ABORT, 'rollback'); END;",
            )
            .unwrap();
        }
        assert!(ui.commit_local_deletion(&db, 7, &[2], false).is_err());
        assert!(received.try_recv().is_err());
        let conn = db.lock().unwrap();
        assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 1);
        assert!(!cache::get_message(&conn, 7, 2).unwrap().deleted);
    }

    #[test]
    fn local_deletion_early_and_late_pushes_respect_both_overrides() {
        for save in [true, false] {
            let db = store::open(":memory:").unwrap();
            let (ui, received) = local_deletion_sink();
            {
                let mut conn = db.lock().unwrap();
                let d = cache::DialogRow {
                    unread: 2,
                    ..dialog(7, 2)
                };
                cache::save_dialogs(&mut conn, 0, &[d], false).unwrap();
                cache::save_messages_live_inner(&conn, &[row(1, "older"), row(2, "latest")])
                    .unwrap();
            }
            let guard = ui.track_local_deletion(7, &[2], save);
            let mut ops = Vec::new();
            let mut events = Vec::new();
            let mut media = Vec::new();
            ui.buffer_deletion(&mut ops, &mut media, &mut events, None, vec![2], !save);
            assert_eq!(!media.is_empty(), save);
            assert!(commit_batch(&mut db.lock().unwrap(), ops, &[], &mut events));
            assert!(matches!(events.as_slice(), [
                UiEvent::Deleted { peer_id: Some(7), keep_locally: Some(keep), .. },
                UiEvent::ReadInbox { peer_id: 7, still_unread: 1 },
            ] if *keep == save));
            ui.commit_local_deletion(&db, 7, &[2], save).unwrap();
            drop(guard);
            assert_eq!(
                received.try_recv().unwrap(),
                serde_json::json!([
                    {"account":"42", "event":{"type":"deleted", "peerId":7, "ids":[2], "keepLocally":save}},
                ])
            );
            let mut ops = Vec::new();
            events.clear();
            ui.buffer_deletion(&mut ops, &mut media, &mut events, None, vec![2], !save);
            let mut conn = db.lock().unwrap();
            assert!(commit_batch(&mut conn, ops, &[], &mut events));
            assert_eq!(
                serde_json::to_value(&events).unwrap(),
                serde_json::json!([
                    {"type":"deleted", "peerId":null, "ids":[2], "keepLocally":save},
                ])
            );
            let stale = row(2, "stale");
            let mut events = vec![UiEvent::Edited {
                message: Box::new(stale.clone()),
            }];
            assert!(commit_batch(
                &mut conn,
                vec![CacheOp::Save(vec![stale])],
                &[],
                &mut events
            ));
            assert!(events.is_empty());
            assert_eq!(
                cache::get_message(&conn, 7, 2).map(|m| m.deleted),
                save.then_some(true)
            );
            assert_eq!(preview(&conn, 7).3, 1);
            assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 1);
        }
    }

    #[test]
    fn same_batch_deletion_filters_late_identical_event_only_in_its_namespace() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let original = row(1, "same");
        let other = MessageRow {
            peer_id: cache::CHANNEL_ID_CEILING - 8,
            ..original.clone()
        };
        let mut events = vec![
            UiEvent::Edited {
                message: Box::new(original.clone()),
            },
            UiEvent::Deleted {
                peer_id: None,
                ids: vec![1],
                keep_locally: None,
            },
            UiEvent::Edited {
                message: Box::new(original.clone()),
            },
            UiEvent::Edited {
                message: Box::new(other.clone()),
            },
        ];
        let ops = vec![
            CacheOp::Save(vec![original.clone()]),
            CacheOp::MarkDeleted {
                peer_id: None,
                ids: vec![1],
            },
            CacheOp::Save(vec![original, other.clone()]),
        ];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(
            matches!(events.as_slice(), [UiEvent::Edited { .. }, UiEvent::Deleted { .. },
            UiEvent::Edited { message }] if message.peer_id == other.peer_id)
        );
    }

    #[test]
    fn cleaner_snapshots_only_restore_missing_confirmed_own_messages() {
        let db = store::open(":memory:").unwrap();
        let (ui, _rx) = local_deletion_sink();
        let own = |id| MessageRow {
            outgoing: true,
            ..row(id, "from search")
        };
        let rows = vec![
            own(1),
            own(2),
            own(3),
            own(4),
            MessageRow {
                peer_id: 8,
                ..own(5)
            },
            MessageRow {
                ephemeral: true,
                ..own(6)
            },
            MessageRow {
                outgoing: false,
                ..own(7)
            },
        ];
        {
            let mut conn = db.lock().unwrap();
            cache::save_messages(&mut conn, &[row(2, "newer")]).unwrap();
            cache::delete_messages(&mut conn, false, Some(7), &[3]).unwrap();
            // The server may confirm before the cleaner finishes its RPC.
            cache::mark_messages_deleted(&mut conn, Some(7), &[1]).unwrap();
        }
        ui.commit_local_deletion_with_snapshots(&db, 7, &[1, 2, 3, 5, 6, 7], true, &rows)
            .unwrap();
        ui.commit_local_deletion_with_snapshots(&db, 7, &[4], false, &rows)
            .unwrap();
        let conn = db.lock().unwrap();
        let copy = cache::get_message(&conn, 7, 1).unwrap();
        assert!(copy.deleted && copy.deleted_at.is_some());
        assert_eq!(copy.text, "from search");
        assert_eq!(cache::get_message(&conn, 7, 2).unwrap().text, "newer");
        for id in 3..=7 {
            assert!(cache::get_message(&conn, 7, id).is_none());
        }
        assert!(cache::get_message(&conn, 8, 5).is_none());
    }

    #[test]
    fn delayed_deletion_splits_retained_and_removed_ids_without_crossing_channels() {
        let db = store::open(":memory:").unwrap();
        let ui = UiSink::with_account("42", "");
        let channel = cache::CHANNEL_ID_CEILING - 7;
        let mut conn = db.lock().unwrap();
        let rows = [
            row(1, "keep"),
            row(2, "drop"),
            row(3, "current"),
            MessageRow {
                peer_id: channel,
                ..row(1, "different peer")
            },
            MessageRow {
                peer_id: channel,
                ..row(2, "different peer")
            },
        ];
        cache::save_messages_live_inner(&conn, &rows).unwrap();
        cache::delete_messages(&mut conn, true, Some(7), &[1]).unwrap();
        cache::delete_messages(&mut conn, false, Some(7), &[2]).unwrap();
        cache::delete_messages(&mut conn, false, Some(channel), &[1]).unwrap();
        cache::delete_messages(&mut conn, true, Some(channel), &[2]).unwrap();
        for (scope, expected) in [(None, [true, false]), (Some(channel), [false, true])] {
            let mut events = Vec::new();
            let mut ops = Vec::new();
            ui.buffer_deletion(
                &mut ops,
                &mut Vec::new(),
                &mut events,
                scope,
                vec![1, 2],
                true,
            );
            assert!(commit_batch(&mut conn, ops, &[], &mut events));
            let mut choices = std::collections::BTreeMap::new();
            for event in events {
                let UiEvent::Deleted {
                    peer_id,
                    ids,
                    keep_locally,
                } = event
                else {
                    panic!("unexpected event")
                };
                assert_eq!(peer_id, scope);
                for id in ids {
                    assert!(choices.insert(id, keep_locally).is_none());
                }
            }
            assert_eq!(
                choices,
                [(1, Some(expected[0])), (2, Some(expected[1]))].into()
            );
        }
        assert!(!cache::get_message(&conn, 7, 3).unwrap().deleted);
    }

    #[test]
    fn local_deletion_groups_only_matching_ids_and_isolates_channels_and_accounts() {
        let ui = UiSink::with_account("42", "");
        let other = UiSink::with_account("99", "");
        let channel = cache::CHANNEL_ID_CEILING - 7;
        let _channel = ui.track_local_deletion(channel, &[2, 4], false);
        let group = ui.track_local_deletion(-9, &[1], false);
        let _private = ui.track_local_deletion(7, &[2, 3], true);
        let collect = |sink: &UiSink, peer, ids| {
            let mut events = Vec::new();
            sink.buffer_deletion(
                &mut Vec::new(),
                &mut Vec::new(),
                &mut events,
                peer,
                ids,
                false,
            );
            serde_json::to_value(events).unwrap()
        };
        assert_eq!(
            collect(&ui, None, vec![2, 4, 1, 3]),
            serde_json::json!([
                {"type":"deleted", "peerId":7, "ids":[2,3], "keepLocally":true},
                {"type":"deleted", "peerId":null, "ids":[4]},
                {"type":"deleted", "peerId":-9, "ids":[1], "keepLocally":false},
            ])
        );
        assert_eq!(
            collect(&ui, Some(channel), vec![2, 3]),
            serde_json::json!([
                {"type":"deleted", "peerId":channel, "ids":[2], "keepLocally":false},
                {"type":"deleted", "peerId":channel, "ids":[3]},
            ])
        );
        drop(group);
        assert_eq!(
            collect(&ui, None, vec![1]),
            serde_json::json!([
                {"type":"deleted", "peerId":null, "ids":[1]},
            ])
        );
        assert_eq!(
            collect(&other, None, vec![2]),
            serde_json::json!([
                {"type":"deleted", "peerId":null, "ids":[2]},
            ])
        );
    }

    #[test]
    fn deletion_badges_report_final_count_for_non_head_and_preserve_manual_mark() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = cache::CHANNEL_ID_CEILING - 42;
        let dialogs = [
            cache::DialogRow {
                unread: 2,
                read_inbox_max_id: 1,
                ..dialog(7, 5)
            },
            cache::DialogRow {
                unread: 1,
                ..dialog(channel, 3)
            },
        ];
        cache::save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        cache::set_unread_mark(&conn, 7, true).unwrap();
        let rows = [
            row(1, "read"),
            row(2, "unread"),
            row(3, "unread"),
            MessageRow {
                outgoing: true,
                ..row(5, "latest")
            },
            MessageRow {
                peer_id: channel,
                ..row(3, "channel")
            },
        ];
        cache::save_messages_live_inner(&conn, &rows).unwrap();
        let ops = vec![
            CacheOp::Delete {
                peer_id: None,
                ids: vec![1, 2, 2],
            },
            CacheOp::MarkDeleted {
                peer_id: None,
                ids: vec![3],
            },
        ];
        let mut events = vec![UiEvent::Deleted {
            peer_id: None,
            ids: vec![1, 2, 3],
            keep_locally: None,
        }];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(matches!(
            events.as_slice(),
            [
                UiEvent::Deleted {
                    keep_locally: Some(false),
                    ..
                },
                UiEvent::Deleted {
                    keep_locally: Some(true),
                    ..
                },
                UiEvent::ReadInbox {
                    peer_id: 7,
                    still_unread: 0
                },
                UiEvent::UnreadMark {
                    peer_id: 7,
                    unread_mark: true
                },
            ]
        ));
        let dialogs = cache::load_dialogs_by_id(&conn, &[7, channel]).unwrap();
        assert_eq!(dialogs[0].last_id, 5);
        assert_eq!(dialogs[0].read_inbox_max_id, 1);
        assert!(dialogs[0].unread_mark);
        assert_eq!(dialogs[1].unread, 1);
        let mut events = Vec::new();
        let ops = vec![CacheOp::Delete {
            peer_id: None,
            ids: vec![1, 2, 3],
        }];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(events.is_empty());
    }

    #[test]
    fn deletion_badges_include_later_incoming_messages_in_same_batch() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let dialog = cache::DialogRow {
            unread: 1,
            ..dialog(7, 2)
        };
        cache::save_dialogs(&mut conn, 0, &[dialog], false).unwrap();
        cache::save_messages_live_inner(&conn, &[row(2, "unread")]).unwrap();
        let ops = vec![
            CacheOp::Delete {
                peer_id: Some(7),
                ids: vec![2],
            },
            CacheOp::Save(vec![row(3, "new")]),
            CacheOp::BumpUnread {
                peer_id: 7,
                delta: 1,
                msg_ids: vec![3],
            },
        ];
        let mut events = Vec::new();
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(matches!(
            events.as_slice(),
            [UiEvent::ReadInbox {
                peer_id: 7,
                still_unread: 1
            }]
        ));
    }

    #[test]
    fn refresh_deleted_previews_commits_before_delivery_and_isolates_channels() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = cache::CHANNEL_ID_CEILING - 42;
        let dialogs = [
            dialog(7, 4),
            dialog(-3, 5),
            dialog(channel, 4),
            dialog(9, 6),
        ];
        cache::save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        let rows = [
            row(1, "previous"),
            row(4, "removed"),
            MessageRow {
                peer_id: -3,
                ..row(5, "group")
            },
            MessageRow {
                peer_id: channel,
                ..row(4, "channel")
            },
        ];
        cache::save_messages_live_inner(&conn, &rows).unwrap();
        let ids = vec![4, 5, 4];
        let ops = vec![CacheOp::MarkDeleted {
            peer_id: None,
            ids: ids.clone(),
        }];
        let mut events = vec![UiEvent::Deleted {
            peer_id: None,
            ids,
            keep_locally: None,
        }];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(matches!(
            events.as_slice(),
            [UiEvent::Deleted { peer_id: None, .. }]
        ));
        let rows = cache::load_dialogs_by_id(&conn, &[7, -3, channel, 9]).unwrap();
        assert_eq!(rows[0].last_id, 1);
        assert_eq!(rows[0].last_text, "previous");
        assert_eq!(rows[1].last_id, 0);
        assert_eq!(rows[2].last_id, 4);
        assert_eq!(rows[2].last_text, "cached");
        assert_eq!(rows[3].last_id, 6);
    }

    #[test]
    fn refresh_deleted_previews_keeps_downloaded_non_deleted_media() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 777i64;
        cache::save_dialogs(&mut conn, 0, &[dialog(peer_id, 2)], false).unwrap();
        let mut photo_msg = row(1, "vacation photo");
        photo_msg.peer_id = peer_id;
        photo_msg.kind = "photo".into();
        photo_msg.date = 100;
        let mut latest_msg = row(2, "bye");
        latest_msg.peer_id = peer_id;
        latest_msg.date = 200;
        cache::save_messages_live_inner(&conn, &[photo_msg, latest_msg]).unwrap();
        conn.execute(
            "UPDATE messages SET media_path = 'cached/photo.jpg' WHERE peer_id = ?1 AND id = 1",
            rusqlite::params![peer_id],
        )
        .unwrap();

        cache::mark_messages_deleted_inner(&conn, Some(peer_id), &[2]).unwrap();

        let (last_id, last_text): (i32, String) = conn
            .query_row(
                "SELECT last_id, last_text FROM dialogs WHERE peer_id = ?1",
                rusqlite::params![peer_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(last_id, 1);
        assert_eq!(last_text, "vacation photo");
    }

    #[tokio::test]
    async fn media_copy_task_guard_does_not_leak_fast_finishing_tasks() {
        let slot = format!("test-media-copy-race-{}", std::process::id());
        let epoch = current_media_copy_epoch(&slot);
        let task_id = NEXT_MEDIA_COPY_TASK_ID.fetch_add(1, Ordering::Relaxed);
        let slot_for_task = slot.clone();
        {
            let mut guard = media_copy_tasks().lock();
            let entry = guard
                .entry(slot.clone())
                .or_insert_with(|| (epoch, HashMap::new()));
            let handle = tauri::async_runtime::spawn(async move {
                let _task_guard = MediaCopyTaskGuard {
                    slot: slot_for_task,
                    task_id,
                };
            });
            entry.1.insert(task_id, handle);
        }
        // Wait briefly for the spawned task's Drop to remove its own entry.
        for _ in 0..50 {
            let present = media_copy_tasks()
                .lock()
                .get(&slot)
                .is_some_and(|(_, tasks)| tasks.contains_key(&task_id));
            if !present {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        {
            let guard = media_copy_tasks().lock();
            let entry = guard.get(&slot).unwrap();
            assert!(
                !entry.1.contains_key(&task_id),
                "fast-finishing task must remove its JoinHandle without leaking"
            );
        }
        cancel_media_copies(&slot);
    }

    #[test]
    fn stale_rejected_edit_after_accepted_save_in_same_batch_is_dropped() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 778i64;
        cache::save_dialogs(&mut conn, 0, &[dialog(peer_id, 0)], false).unwrap();

        let mut newer = row(10, "v2 text");
        newer.peer_id = peer_id;
        newer.edit_date = Some(200);

        let mut stale = row(10, "v1 stale text");
        stale.peer_id = peer_id;
        stale.edit_date = Some(100);

        let peer = PeerSummary {
            kind: "user".into(),
            title: "Bob".into(),
            photo_id: None,
        };
        let mut events = vec![
            UiEvent::Message {
                message: Box::new(newer.clone()),
                peer: Box::new(peer),
                topic_id: None,
                hidden_by_block_list: None,
                silent: None,
                archived: None,
                muted: None,
            },
            UiEvent::Edited {
                message: Box::new(stale.clone()),
            },
        ];
        let ops = vec![CacheOp::Save(vec![newer]), CacheOp::Save(vec![stale])];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert_eq!(events.len(), 1, "stale rejected Edited must be dropped");
        match &events[0] {
            UiEvent::Message { message, .. } => assert_eq!(message.text, "v2 text"),
            _ => panic!("expected accepted v2 Message event"),
        }
    }

    #[test]
    fn ui_event_size_is_bounded() {
        assert!(
            std::mem::size_of::<UiEvent>() <= 128,
            "UiEvent grew to {} bytes; keep heavy payloads boxed",
            std::mem::size_of::<UiEvent>()
        );
    }

    #[tokio::test]
    async fn upload_progress_coalesces_per_token_and_flushes_terminal_immediately() {
        let (ui, rx) = local_deletion_sink();
        ui.upload_progress("tok-a", 100);
        ui.upload_progress("tok-a", 200);
        ui.upload_progress("tok-a", 300);
        ui.upload_progress("tok-b", 50);

        // Leading edges for tok-a (100) and tok-b (50) arrive immediately;
        // intermediate 200/300 for tok-a are coalesced.
        let mut immediate = Vec::new();
        while let Ok(batch) = rx.try_recv() {
            immediate.push(batch);
        }
        assert_eq!(immediate.len(), 2);
        assert_eq!(immediate[0][0]["event"]["token"], "tok-a");
        assert_eq!(immediate[0][0]["event"]["bytes"], 100);
        assert_eq!(immediate[1][0]["event"]["token"], "tok-b");
        assert_eq!(immediate[1][0]["event"]["bytes"], 50);

        // Terminal flush for tok-b must arrive immediately with zero delay,
        // and clear any pending coalesced progress.
        ui.upload_progress("tok-b", 75);
        ui.upload_progress_terminal("tok-b", Some(500));
        let terminal = rx.try_recv().expect("terminal flush must be immediate");
        assert_eq!(terminal[0]["event"]["token"], "tok-b");
        assert_eq!(terminal[0]["event"]["bytes"], 500);

        // Wait past the 75 ms coalesce window so tok-a's latest (300) flushes.
        tokio::time::sleep(Duration::from_millis(110)).await;
        let mut trailing = Vec::new();
        while let Ok(batch) = rx.try_recv() {
            trailing.push(batch);
        }
        assert_eq!(trailing.len(), 1, "only tok-a should flush after window");
        assert_eq!(trailing[0][0]["event"]["token"], "tok-a");
        assert_eq!(trailing[0][0]["event"]["bytes"], 300);
    }

    #[test]
    fn silent_and_muted_pin_service_messages_suppress_notifications() {
        let now = 1015_i64;
        let make_pin_event = |silent: Option<bool>, muted: Option<bool>| {
            let mut msg = row(77, "Закреплено сообщение");
            msg.kind = "service".into();
            let peer = PeerSummary {
                kind: "group".into(),
                title: "Test Group".into(),
                photo_id: None,
            };
            UiEvent::Message {
                message: Box::new(msg),
                peer: Box::new(peer),
                topic_id: None,
                hidden_by_block_list: None,
                silent,
                archived: Some(false),
                muted,
            }
        };

        // Silent pin service message -> suppressed.
        assert!(fresh_message_notifications(&[make_pin_event(Some(true), Some(false))], now).is_empty());
        // Non-silent pin in a muted group/channel -> suppressed.
        assert!(fresh_message_notifications(&[make_pin_event(Some(false), Some(true))], now).is_empty());
        // Non-silent pin in an unmuted group -> allowed.
        assert_eq!(fresh_message_notifications(&[make_pin_event(None, Some(false))], now).len(), 1);
    }
}
