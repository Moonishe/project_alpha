//! Live updates: one task reads Telegram's update stream, keeps the local
//! cache in step and forwards what the window needs to redraw.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use grammers_client::update::Update;
use grammers_client::{Client, InvocationError, tl};
use grammers_client::sender::{UpdatesBatchMeta, UpdatesConfiguration, UpdatesSyncEvent};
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
use crate::store::session::{SqliteSession, write_update_state_in_tx};
use crate::store::chats::{self as cache, MessageRow, Presence};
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
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum UiEvent {
    /// A message was sent or received in `message.peer_id`.
    Message {
        message: MessageRow,
        /// Enough to show a chat that is not in the list yet.
        peer: PeerSummary,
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
    },
    Edited {
        message: MessageRow,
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
    /// `peer_id` is only known for channels and supergroups.
    Deleted {
        peer_id: Option<i64>,
        ids: Vec<i32>,
    },
    Connection {
        online: bool,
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
        #[ts(type = "\"typing\" | \"cancel\" | \"voice\" | \"round\" | \"video\" | \"photo\" | \"file\" | \"sticker\"")]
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
/// Currently focused chat + optional forum topic in the main window (#041).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ActiveView {
    pub(crate) peer_id: Option<i64>,
    pub(crate) topic_id: Option<i32>,
}

impl ActiveView {
    pub(crate) fn new(peer_id: Option<i64>, topic_id: Option<i32>) -> Self {
        match peer_id {
            Some(pid) if pid != 0 => Self {
                peer_id: Some(pid),
                topic_id,
            },
            _ => Self::default(),
        }
    }
}

/// Returns true iff `view` is actively viewing the chat (and topic, when a
/// specific forum topic is open) of an incoming message (#041).
pub(crate) fn view_covers_message(view: ActiveView, peer_id: i64, topic_id: Option<i32>) -> bool {
    view.peer_id == Some(peer_id) && (view.topic_id.is_none() || view.topic_id == topic_id)
}

pub struct UiSink {
    /// Which account this sink speaks for (slot and display name).
    account: String,
    name: String,
    channel: Mutex<Option<Channel<Vec<UiEventEnvelope>>>>,
    /// The app, for system notifications; set once at start-up.
    app: std::sync::OnceLock<tauri::AppHandle>,
    /// The chat + optional forum topic open in the window: its messages need
    /// no notification while the window has focus (#041).
    active_view: Mutex<ActiveView>,
    /// Whether the window currently shows this account. Foreign accounts'
    /// events are dropped at SEND time (the window discards them anyway);
    /// the cache and the backend notifications still process everything.
    /// Defaults to true: a sink without a manager (tests) behaves as active.
    window_active: std::sync::atomic::AtomicBool,
    security: std::sync::OnceLock<Arc<crate::security::SecurityStore>>,
    settings: std::sync::OnceLock<Arc<crate::settings::Settings>>,
    pub(crate) block_list: BlockList,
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
            account: account.to_owned(),
            name: name.to_owned(),
            channel: Mutex::new(None),
            app: std::sync::OnceLock::new(),
            active_view: Mutex::new(ActiveView::default()),
            window_active: std::sync::atomic::AtomicBool::new(true),
            security: std::sync::OnceLock::new(),
            settings: std::sync::OnceLock::new(),
            block_list: BlockList::default(),
        }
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
        self.window_active
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    pub(crate) fn set_active_view(&self, view: ActiveView) {
        if let Ok(mut guard) = self.active_view.lock() {
            *guard = view;
        }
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
    ) {
        use tauri::Manager;
        use tauri_plugin_notification::NotificationExt;

        if message.outgoing {
            return;
        }
        if let Some(sec) = self.security.get() {
            if sec.should_hide_notifications(&self.account) {
                return;
            }
        }
        let Some(app) = self.app.get() else { return };
        let looking = app.get_webview_window("main").is_some_and(|window| {
            window.is_focused().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
        });
        let active = self
            .active_view
            .lock()
            .map(|g| *g)
            .unwrap_or_default();
        if looking
            && view_covers_message(active, message.peer_id, topic_id)
            && self.window_active.load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        // One query serves both: the cache connection is shared, so the
        // shorter it stays locked, the less sends and loads stall behind it.
        let (muted, listed_title) = match db.lock() {
            Ok(conn) => cache::muted_and_title(&conn, message.peer_id),
            Err(_) => (None, None),
        };
        // A chat missing from the list: private chats ring, others stay quiet.
        if muted.unwrap_or(message.peer_id < 0) {
            return;
        }
        #[cfg(windows)]
        crate::tray::pulse(app);
        let (is_streamer_mode, is_spoiler_chat) = self
            .settings
            .get()
            .map(|s| {
                (
                    s.get().streamer_mode,
                    s.privacy_for(&self.account).spoiler_chat_ids.contains(&message.peer_id),
                )
            })
            .unwrap_or((false, false));
        // Updates do not always carry the chat's details; the list has its
        // name, and in a private chat the sender is the chat.
        let mut title = if is_streamer_mode {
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
        // With several accounts signed in, the name tells whose message it is.
        if !is_streamer_mode && ACCOUNTS.load(std::sync::atomic::Ordering::Relaxed) > 1 {
            title = format!("{} · {title}", self.name);
        }
        let body = if is_streamer_mode {
            "Новое сообщение (режим стримера)".to_owned()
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
        let title = sanitize_notification_text(&title);
        let body = sanitize_notification_text(&body);
        let _ = app.notification().builder().title(title).body(body).show();
    }

    pub fn attach(&self, channel: Channel<Vec<UiEventEnvelope>>) {
        if let Ok(mut slot) = self.channel.lock() {
            *slot = Some(channel);
        }
    }

    /// Reports how much of an outgoing file is uploaded.
    pub fn upload_progress(&self, token: &str, bytes: u64) {
        self.send(vec![UiEvent::Upload {
            token: token.to_owned(),
            bytes,
        }]);
    }

    /// Sends one tagged batch; visible to the manager's tests.
    pub(crate) fn send(&self, events: Vec<UiEvent>) {
        if events.is_empty() {
            return;
        }
        // Filtering happens HERE, after apply() and notify(): every
        // account's cache and notifications must still see every event.
        if !self.window_active.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let Ok(mut slot) = self.channel.lock() else {
            return;
        };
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
        if slot.as_ref().is_some_and(|channel| channel.send(batch).is_err()) {
            *slot = None;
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
    on_unread: impl Fn() + Send + 'static,
) {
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

    enum ForwardedRaw<T> {
        Batch {
            items: Vec<T>,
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
            let durable = tokio::task::spawn_blocking(move || match db_bg.lock() {
                Ok(mut conn) => {
                    let mut empty_events = Vec::new();
                    commit_batch(&mut conn, Vec::new(), &[state_bg], &mut empty_events)
                }
                Err(err) => {
                    tracing::warn!("sync state persist could not lock db: {err}");
                    false
                }
            })
            .await
            .unwrap_or(false);
            if !durable {
                return;
            }
            let mut evs = Vec::new();
            if first_batch || !online_state {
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

        let (first_items, first_atomic, first_final_state) = match next_item {
            Some(ForwardedRaw::Batch { items, atomic, final_state }) => {
                (items, atomic, final_state)
            }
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
                &ui.account,
                self_id,
            );
        }
        // An atomic difference response (`GetDifference` / `GetChannelDifference`) commits
        // ALL of its rows together with its exact final state in ONE transaction (#025),
        // never splitting mid-response across `MAX_BATCH`. Non-atomic live socket packets
        // still coalesce within `BATCH_WINDOW` up to `MAX_BATCH`.
        let mut final_full_state = if first_atomic { first_final_state } else { None };
        if !first_atomic {
            let deadline = tokio::time::Instant::now() + BATCH_WINDOW;
            while batch_updates < MAX_BATCH {
                match tokio::time::timeout_at(deadline, raw_rx.recv()).await {
                    Ok(Some(ForwardedRaw::Batch {
                        items,
                        atomic: false,
                        ..
                    })) => {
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
                                &ui.account,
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
        // Coalesce/dedup the batch's cache ops, preserving arrival order for
        // everything that is not merged (see `coalesce_ops` for the per-type
        // safety rules: adjacent bumps/disjoint Saves, last Read* per peer).
        let merged = coalesce_ops(ops);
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
        if !merged.is_empty() || !states.is_empty() {
            let db_bg = db.clone();
            let mut events_bg = std::mem::take(&mut events);
            match tokio::task::spawn_blocking(move || {
                let ok = match db_bg.lock() {
                    Ok(mut conn) => commit_batch(&mut conn, merged, &states, &mut events_bg),
                    Err(err) => {
                        tracing::warn!("update batch could not lock the database: {err}");
                        false
                    }
                };
                (ok, events_bg)
            })
            .await
            {
                Ok((ok, evs)) => {
                    durable = ok;
                    events = evs;
                }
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
            media,
        );
        // Notifications also wait for durability: a rolled-back message
        // must not ring as if it had been stored.
        let mut block_snapshot = apply_block_changes(&ui.block_list, block_changes);
        let privacy = settings.get();
        if privacy.hide_blocked_messages && refresh_block_list && tokio::time::Instant::now() >= next_block_refresh {
            next_block_refresh = tokio::time::Instant::now() + Duration::from_secs(30);
            if let Ok(Ok(snapshot)) = tokio::time::timeout(
                Duration::from_secs(3), ui.block_list.refresh(&client, true),
            ).await {
                block_snapshot = Some(snapshot);
                refresh_block_list = false;
            }
        }
        if let Some(snapshot) = block_snapshot {
            // The window applies the same list before projecting this batch's messages.
            events.insert(0, snapshot.into());
        }
        if privacy.hide_blocked_messages {
            classify_blocked_messages(&ui.block_list, &db, &mut events, privacy.hide_blocked_replies);
        }
        notify_new(&ui, &db, &events);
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
fn commit_batch(
    conn: &mut rusqlite::Connection,
    merged: Vec<CacheOp>,
    states: &[UpdateState],
    events: &mut Vec<UiEvent>,
) -> bool {
    let tx = match conn.transaction() {
        Ok(tx) => tx,
        Err(err) => {
            tracing::warn!("update batch could not start a transaction: {err}");
            return false;
        }
    };
    let mut ctx = ReplayContext::default();
    for op in merged {
        // Poll updates produce their refresh HERE, after the merge is written:
        // the event is the re-read row.
        match replay_with_ctx(&tx, op, &mut ctx) {
            Ok(mut replayed) => events.append(&mut replayed),
            Err(err) => {
                tracing::warn!("update replay failed; batch rolled back: {err}");
                return false;
            }
        }
    }
    // Drop UI events for rows that the transaction rejected (tombstoned or stale edits) (#002).
    // When a key had both an accepted save and a rejected stale edit in the same batch,
    // keep only the event whose edit_date matches the accepted row so stale edits cannot
    // overwrite newer UI state.
    if !ctx.rejected.is_empty() {
        events.retain(|ev| match ev {
            UiEvent::Message { message, .. } | UiEvent::Edited { message } => {
                let key = (message.peer_id, message.id);
                if !ctx.rejected.contains(&key) {
                    true
                } else {
                    ctx.accepted
                        .get(&key)
                        .is_some_and(|(ed, text)| *ed == message.edit_date && *text == message.text)
                }
            }
            _ => true,
        });
    }
    // The watermark rides the same transaction: a failure here rolls back the
    // ops above too (dropping `tx` without a commit rolls back).
    for state in states {
        if let Err(err) = write_update_state_in_tx(&tx, state) {
            tracing::warn!("update watermark write failed; batch rolled back: {err}");
            return false;
        }
    }
    if let Err(err) = tx.commit() {
        tracing::warn!("update batch commit failed: {err}");
        return false;
    }
    true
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
///   series is separated by its `CaptureRevision` ops, so it is NEVER merged —
///   merging would let a later capture read a stale row and lose a version.
/// * `ReadInbox` per peer keeps the LAST occurrence in place: it absolutely
///   sets `unread` and clears the ghost marker, wiping every intermediate bump
///   between the duplicates, so the final state is identical.
/// * `ReadOutbox` per peer keeps the LAST occurrence carrying the MAX of the
///   duplicates: the replay is `MAX(read_outbox, ?)`, so the merged value gives
///   the same final column even if the pushes arrived out of order.
///
/// `LastSeen` and `Receipt` are deliberately NOT deduplicated: `note_last_seen`
/// keeps a precise timestamp against a later fuzzy (at=0) status, so dropping
/// an intermediate update loses it; `log_read_receipt` is an append-only spy
/// history. `CaptureRevision`, `PollUpdate`, `MarkDeleted`/`Delete`, `Reactions`
/// and `Archive` are never merged (order/identity sensitive).
fn coalesce_ops(ops: Vec<CacheOp>) -> Vec<CacheOp> {
    // Pass 1 — per-peer Read* dedup, last occurrence wins (in place).
    let mut last_inbox: HashMap<i64, (usize, i32)> = HashMap::new();
    let mut last_outbox: HashMap<i64, (usize, i32)> = HashMap::new();
    for (index, op) in ops.iter().enumerate() {
        match op {
            CacheOp::ReadInbox { peer_id, max_id, .. } => {
                let slot = last_inbox.entry(*peer_id).or_insert((index, *max_id));
                slot.0 = index;
                slot.1 = slot.1.max(*max_id);
            }
            CacheOp::ReadOutbox { peer_id, max_id } => {
                let slot = last_outbox.entry(*peer_id).or_insert((index, *max_id));
                slot.0 = index;
                slot.1 = slot.1.max(*max_id);
            }
            _ => {}
        }
    }
    let mut deduped: Vec<CacheOp> = Vec::with_capacity(ops.len());
    for (index, op) in ops.into_iter().enumerate() {
        match &op {
            CacheOp::ReadInbox { peer_id, still_unread, .. } => {
                if let Some(&(last, max_id)) = last_inbox.get(peer_id) {
                    if last != index {
                        continue;
                    }
                    deduped.push(CacheOp::ReadInbox {
                        peer_id: *peer_id,
                        still_unread: *still_unread,
                        max_id,
                    });
                    continue;
                }
            }
            CacheOp::ReadOutbox { peer_id, .. } => {
                if let Some(&(last, max)) = last_outbox.get(peer_id) {
                    if last != index {
                        continue;
                    }
                    deduped.push(CacheOp::ReadOutbox { peer_id: *peer_id, max_id: max });
                    continue;
                }
            }
            _ => {}
        }
        deduped.push(op);
    }
    // Pass 2 — contiguous Save/BumpUnread coalescing.
    // `Save` writes `messages` + `dialogs.last_*` and `BumpUnread` updates only
    // `dialogs.unread`, so they commute across a contiguous Save/BumpUnread run:
    // alternating `[Save, BumpUnread, Save, BumpUnread]` coalesces into one
    // disjoint `Save` plus one summed `BumpUnread` per peer.
    let mut merged: Vec<CacheOp> = Vec::with_capacity(deduped.len());
    // Index and accumulated `(peer_id, id)` keys of the active `Save` op in the
    // current contiguous `Save`/`BumpUnread` run, kept in step as `Save`s merge
    // so a run of N Saves stays O(total rows).
    let mut active_save_idx: Option<usize> = None;
    let mut save_keys: std::collections::HashSet<(i64, i32)> =
        std::collections::HashSet::new();
    // Per-peer index of the active `BumpUnread` op in the current contiguous
    // `Save`/`BumpUnread` run.
    let mut bump_indices: HashMap<i64, usize> = HashMap::new();
    for op in deduped {
        match op {
            CacheOp::BumpUnread { peer_id, delta, msg_ids } => {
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
                merged.push(CacheOp::BumpUnread { peer_id, delta, msg_ids });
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
    let mut last_presence: HashMap<i64, usize> = HashMap::new();
    let mut last_typing: HashMap<(i64, Option<i32>, i64), usize> = HashMap::new();
    for (index, event) in events.iter().enumerate() {
        match event {
            UiEvent::Presence { peer_id, .. } => {
                last_presence.insert(*peer_id, index);
            }
            UiEvent::Typing { peer_id, user_id, topic_id, .. } => {
                last_typing.insert((*peer_id, *topic_id, *user_id), index);
            }
            _ => {}
        }
    }
    let mut index = 0;
    events.retain(|event| {
        let keep = match event {
            UiEvent::Presence { peer_id, .. } => last_presence.get(peer_id) == Some(&index),
            UiEvent::Typing { peer_id, user_id, topic_id, .. } => {
                last_typing.get(&(*peer_id, *topic_id, *user_id)) == Some(&index)
            }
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
        Some(MessageBox::Channel { channel_id, pts }) => {
            Some(UpdateState::Channel { id: channel_id, pts })
        }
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
    events
        .iter()
        .filter_map(|event| match event {
            UiEvent::Message {
                message,
                peer,
                topic_id,
                hidden_by_block_list,
                silent,
            } if silent != &Some(true)
                && hidden_by_block_list != &Some(true)
                && message_is_fresh(message.date, now) =>
            {
                Some((message, peer, *topic_id))
            }
            _ => None,
        })
        .collect()
}

fn notify_new(ui: &UiSink, db: &Db, events: &[UiEvent]) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Skip stale catch-up replays and silent messages (#042); live fresh
    // messages ring with topic awareness (#041).
    for (message, peer, topic_id) in fresh_message_notifications(events, now) {
        ui.notify(db, message, peer, topic_id, &message.sender_name);
    }
}

fn classify_blocked_messages(list: &BlockList, db: &Db, events: &mut [UiEvent], hide_replies: bool) {
    let Ok(conn) = db.lock() else { return };
    for event in events {
        if let UiEvent::Message { message, hidden_by_block_list, .. } = event {
            *hidden_by_block_list = list.hides(&conn, message, hide_replies).then_some(true);
        }
    }
}

fn apply_block_changes(list: &BlockList, changes: Vec<(i64, bool)>) -> Option<BlockedPeersSnapshot> {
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
            || matches!(cp, 0xFDFA | 0xFDFB | 0xFDFD | 0xA9C1..=0xA9C5 | 0x0BF5 | 0x0BF8 | 0x0C7F | 0x102A)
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

/// The body of a notification: the text, or what kind of message it is.
fn notification_text(message: &MessageRow) -> String {
    const MAX_CHARS: usize = 160;
    let text: String = message.text.chars().take(MAX_CHARS).collect();
    if !text.trim().is_empty() {
        return text;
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
    account: &str,
    self_id: i64,
) {
    match update {
        Update::NewMessage(message) => {
            let message = message.into_inner();
            let peer_id = chats::dialog_id(message.peer_id());
            let row = chats::message_row(&message, peer_id);
            let peer = chats::peer_summary(message.peer());
            let outgoing = message.outgoing();
            ops.push(CacheOp::EnsureDialog {
                peer_id,
                peer: peer.clone(),
                row: Box::new(row.clone()),
            });
            ops.push(CacheOp::Save(vec![row.clone()]));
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
                _ => None,
            };
            events.push(UiEvent::Message {
                message: row,
                peer,
                topic_id,
                hidden_by_block_list: None,
                silent,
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
            // The noise filter (real text/entities change only) lives in
            // the replay arm too.
            ops.push(CacheOp::CaptureRevision {
                peer_id,
                message_id: row.id,
                new_text: row.text.clone(),
                new_entities: row.entities.clone(),
            });
            ops.push(CacheOp::Save(vec![row.clone()]));
            events.push(UiEvent::Edited { message: row });
        }
        Update::MessageDeleted(deletion) => {
            let peer_id = deletion
                .channel_id()
                .and_then(PeerId::channel)
                .map(chats::dialog_id);
            let ids = deletion.into_messages();
            if settings.privacy_for(account).save_deleted {
                ops.push(CacheOp::MarkDeleted { peer_id, ids: ids.clone() });
                media.push((peer_id, ids.clone()));
            } else {
                ops.push(CacheOp::Delete { peer_id, ids: ids.clone() });
            }
            events.push(UiEvent::Deleted { peer_id, ids });
        }
        Update::Raw(raw) => raw_event(ops, block_changes, events, raw.raw, settings, account, self_id),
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
            if let tl::enums::NotifyPeer::Peer(np) = update.peer {
                let peer_id = chats::dialog_id(PeerId::from(np.peer));
                let mute_until = chats::mute_until_ts(&update.notify_settings);
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                ops.push(CacheOp::SetMuteUntil { peer_id, mute_until });
                Some(UiEvent::DialogMuted {
                    peer_id,
                    muted: mute_until > now,
                })
            } else {
                None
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
            ops.push(CacheOp::ReadOutbox { peer_id, max_id: read.max_id });
            // AyuMode spy: log WHEN the other side read our messages.
            let at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            ops.push(CacheOp::Receipt { peer_id, max_id: i64::from(read.max_id), at });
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
            Some(UiEvent::ReadInbox { peer_id, still_unread })
        }
        U::ReadChannelInbox(read) => {
            // Same for channels read on another device.
            let peer_id = chats::dialog_id(PeerId::channel(read.channel_id)?);
            let still_unread = read.still_unread_count;
            ops.push(CacheOp::ReadInbox {
                peer_id,
                still_unread,
                max_id: read.max_id,
            });
            Some(UiEvent::ReadInbox { peer_id, still_unread })
        }
        U::ReadChannelOutbox(read) => {
            let peer_id = chats::dialog_id(PeerId::channel(read.channel_id)?);
            ops.push(CacheOp::ReadOutbox { peer_id, max_id: read.max_id });
            // AyuMode spy: reads of own-channel posts are worth logging too.
            let at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            ops.push(CacheOp::Receipt { peer_id, max_id: i64::from(read.max_id), at });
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
            ops.push(CacheOp::Reactions { peer_id, id: update.msg_id, reactions: reactions.clone() });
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
                action: typing_action(&typing.action),
            })
        }
        U::ChatUserTyping(typing) => Some(UiEvent::Typing {
            peer_id: chats::dialog_id(PeerId::chat(typing.chat_id)?),
            user_id: chats::dialog_id(PeerId::from(typing.from_id)),
            topic_id: None,
            action: typing_action(&typing.action),
        }),
        U::ChannelUserTyping(typing) => Some(UiEvent::Typing {
            peer_id: chats::dialog_id(PeerId::channel(typing.channel_id)?),
            user_id: chats::dialog_id(PeerId::from(typing.from_id)),
            topic_id: typing.top_msg_id,
            action: typing_action(&typing.action),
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
        U::ReadChannelDiscussionInbox(read) if read.broadcast_id.is_none() => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::channel(read.channel_id)?),
            topic_ids: vec![read.top_msg_id],
        }),
        U::ReadChannelDiscussionOutbox(read) => Some(UiEvent::ForumTopicsChanged {
            peer_id: chats::dialog_id(PeerId::channel(read.channel_id)?),
            topic_ids: vec![read.top_msg_id],
        }),
        // #011: Always keep server_pinned / server_pin_order updated even in unlimited_pins mode.
        U::DialogPinned(upd) if upd.folder_id.unwrap_or(0) == 0 => {
            if let tl::enums::DialogPeer::Peer(dp) = upd.peer {
                let peer_id = chats::dialog_id(PeerId::from(dp.peer));
                let unlimited = settings.get().unlimited_pins;
                ops.push(CacheOp::ServerPin { peer_id, pinned: upd.pinned, unlimited });
                Some(UiEvent::DialogPinned { peer_id, pinned: upd.pinned })
            } else {
                None
            }
        }
        U::PinnedDialogs(upd) if upd.folder_id.unwrap_or(0) == 0 => {
            let order = pinned_dialog_order(upd.order)?;
            let unlimited = settings.get().unlimited_pins;
            ops.push(CacheOp::ServerPinnedOrder { order: order.clone(), unlimited });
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
                if let tl::enums::ChatParticipants::Forbidden(forbidden) = &participants.participants {
                    if forbidden.self_participant.is_none() {
                        if let Some(peer_id) = PeerId::chat(forbidden.chat_id).map(chats::dialog_id) {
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
                    poll
                }),
                results: Some(*results),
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
fn typing_action(action: &tl::enums::SendMessageAction) -> &'static str {
    use tl::enums::SendMessageAction as A;
    match action {
        A::SendMessageTypingAction => "typing",
        A::SendMessageCancelAction => "cancel",
        A::SendMessageRecordAudioAction | A::SendMessageUploadAudioAction(_) => "voice",
        A::SendMessageRecordRoundAction | A::SendMessageUploadRoundAction(_) => "round",
        A::SendMessageRecordVideoAction | A::SendMessageUploadVideoAction(_) => "video",
        A::SendMessageUploadPhotoAction(_) => "photo",
        A::SendMessageUploadDocumentAction(_) => "file",
        A::SendMessageChooseStickerAction => "sticker",
        _ => "typing",
    }
}

/// One cache mutation produced by an update. The batch replays these in
/// ARRIVAL ORDER inside one transaction: a save replayed after its deletion
/// mark would resurrect the row unflagged, so the order is the invariant.
enum CacheOp {
    EnsureDialog {
        peer_id: i64,
        peer: PeerSummary,
        row: Box<MessageRow>,
    },
    Save(Vec<MessageRow>),
    MarkDeleted { peer_id: Option<i64>, ids: Vec<i32> },
    Delete { peer_id: Option<i64>, ids: Vec<i32> },
    Reactions { peer_id: i64, id: i32, reactions: Vec<cache::Reaction> },
    Forwards { peer_id: i64, id: i32, forwards: i32 },
    ReadOutbox { peer_id: i64, max_id: i32 },
    BumpUnread { peer_id: i64, delta: i32, msg_ids: Vec<i32> },
    ReadInbox { peer_id: i64, still_unread: i32, max_id: i32 },
    UnreadMark { peer_id: i64, marked: bool },
    SetArchived { peer_id: i64, archived: bool },
    SetMuteUntil { peer_id: i64, mute_until: i64 },
    Archive { peer_id: i64 },
    ServerPin { peer_id: i64, pinned: bool, unlimited: bool },
    ServerPinnedOrder { order: Vec<i64>, unlimited: bool },
    Receipt { peer_id: i64, max_id: i64, at: i64 },
    LastSeen { peer_id: i64, kind: String, at: i64 },
    /// Captures the previous version of an edited message at replay time
    /// (inside the batch transaction, in arrival order — see the apply arm).
    CaptureRevision { peer_id: i64, message_id: i32, new_text: String, new_entities: Vec<cache::Entity> },
    /// A poll's results changed (updateMessagePoll) or the user voted on
    /// another device (updateMessagePollVote). Applied at replay time like
    /// CaptureRevision: the row is read, merged and re-read INSIDE the
    /// batch transaction, then refreshed through UiEvent::Edited. peer and
    /// msg_id are optional — the poll_id index finds the row without them.
    PollUpdate {
        peer_id: Option<i64>,
        msg_id: Option<i32>,
        poll_id: i64,
        poll: Option<tl::types::Poll>,
        results: Option<tl::types::PollResults>,
        vote: Option<Vec<Vec<u8>>>,
    },
}

#[derive(Default)]
struct ReplayContext {
    accepted: HashMap<(i64, i32), (Option<i64>, String)>,
    rejected: HashSet<(i64, i32)>,
    already_cached_before_save: HashSet<(i64, i32)>,
}

/// Replays one buffered operation inside the batch transaction. Any error
/// aborts the whole surrounding batch. Poll updates return one re-read Edited
/// event per affected cached copy; every other op's event was produced at
/// apply time.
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
        CacheOp::PollUpdate { peer_id, msg_id, poll_id, poll, results, vote } => {
            poll_update(conn, peer_id, msg_id, poll_id, poll, results, vote)
        }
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
    poll: Option<tl::types::Poll>,
    results: Option<tl::types::PollResults>,
    vote: Option<Vec<Vec<u8>>>,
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
        if let Some(event) = poll_update_one(
            conn,
            peer_id,
            id,
            poll.as_ref(),
            results.as_ref(),
            vote.as_deref(),
        )? {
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
                                    base64::engine::general_purpose::STANDARD.encode(&v.option) == answer.option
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
                            if base64::engine::general_purpose::STANDARD.encode(&entry.option) == answer.option =>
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
    Ok(cache::get_message(conn, peer_id, id).map(|message| UiEvent::Edited { message }))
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
        raw_event(&mut ops, &mut block_changes, &mut events, update, settings, &ui.account, self_id);
    }
    // The same durability rule as the live stream: if any op or the commit
    // fails, the transaction rolls back and no event is published as saved.
    let mut durable = true;
    if !ops.is_empty() {
        match db.lock() {
            Ok(mut conn) => match conn.transaction() {
                Ok(tx) => {
                    for op in ops {
                        match replay(&tx, op) {
                            Ok(mut replayed) => events.append(&mut replayed),
                            Err(err) => {
                                durable = false;
                                tracing::warn!("raw update replay failed; batch rolled back: {err}");
                                break;
                            }
                        }
                    }
                    if durable {
                        if let Err(err) = tx.commit() {
                            durable = false;
                            tracing::warn!("raw update batch commit failed: {err}");
                        }
                    }
                }
                Err(err) => {
                    durable = false;
                    tracing::warn!("raw update batch could not start a transaction: {err}");
                }
            },
            Err(err) => {
                durable = false;
                tracing::warn!("raw update batch could not lock the database: {err}");
            }
        }
    }
    if durable {
        if let Some(snapshot) = apply_block_changes(&ui.block_list, block_changes) {
            events.insert(0, snapshot.into());
        }
        ui.send(events);
    }
}

fn replay_cache_op(
    conn: &rusqlite::Connection,
    op: CacheOp,
    ctx: &mut ReplayContext,
) -> rusqlite::Result<()> {
    match op {
        // The replay wrapper routes poll updates to poll_update instead.
        CacheOp::PollUpdate { .. } => unreachable!("poll updates replay through poll_update"),
        CacheOp::EnsureDialog { peer_id, peer, row } => cache::ensure_live_dialog_inner(
            conn,
            peer_id,
            &peer.kind,
            &peer.title,
            peer.photo_id.as_deref(),
            &row,
        ),
        CacheOp::Save(rows) => {
            // Whether this is a NEW row or an edit of a known one changes the
            // preview guard: a delayed same-id arrival must not move it, but
            // editing the current last message must refresh its text.
            // Propagate DB errors (`?`) instead of silently treating them as unknown.
            let mut known = std::collections::HashSet::with_capacity(rows.len());
            let mut exists_stmt =
                conn.prepare_cached("SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ?2")?;
            for row in &rows {
                let found = exists_stmt
                    .query_row(rusqlite::params![row.peer_id, row.id], |_| Ok(()))
                    .optional()?
                    .is_some();
                if found {
                    known.insert((row.peer_id, row.id));
                    ctx.already_cached_before_save.insert((row.peer_id, row.id));
                }
            }
            let outcome = cache::save_messages_live_inner(conn, &rows)?;
            for accepted in &outcome.accepted {
                let key = (accepted.peer_id, accepted.id);
                ctx.accepted
                    .insert(key, (accepted.edit_date, accepted.text.clone()));
                ctx.rejected.remove(&key);
            }
            ctx.rejected.extend(outcome.rejected);
            // Update dialog previews ONLY from rows actually accepted by SQLite (#002).
            update_dialog_previews(conn, &outcome.accepted, &known)
        }
        CacheOp::MarkDeleted { peer_id, ids } => {
            cache::mark_messages_deleted_inner(conn, peer_id, &ids)?;
            refresh_deleted_previews(conn, peer_id, &ids)
        }
        CacheOp::Delete { peer_id, ids } => {
            cache::delete_messages_inner(conn, peer_id, &ids)?;
            refresh_deleted_previews(conn, peer_id, &ids)
        }
        CacheOp::Reactions { peer_id, id, reactions } => {
            cache::set_reactions(conn, peer_id, id, &reactions)
        }
        CacheOp::Forwards { peer_id, id, forwards } => {
            cache::update_message_forwards(conn, peer_id, id, forwards)
        }
        CacheOp::ReadOutbox { peer_id, max_id } => cache::set_read_outbox(conn, peer_id, max_id),
        CacheOp::BumpUnread { peer_id, delta, msg_ids } => {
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
        CacheOp::ReadInbox { peer_id, still_unread, max_id } => {
            cache::note_read_inbox_with_max_id(conn, peer_id, still_unread, max_id)
        }
        CacheOp::UnreadMark { peer_id, marked } => cache::set_unread_mark(conn, peer_id, marked),
        CacheOp::SetArchived { peer_id, archived } => cache::set_dialog_archived(conn, peer_id, archived),
        CacheOp::SetMuteUntil { peer_id, mute_until } => {
            cache::set_dialog_mute_until(conn, peer_id, mute_until)
        }
        CacheOp::Archive { peer_id } => cache::mark_dialog_removed(conn, peer_id),
        CacheOp::ServerPin { peer_id, pinned, unlimited } => {
            cache::set_server_pin_with_mode(conn, peer_id, pinned, unlimited)
        }
        CacheOp::ServerPinnedOrder { order, unlimited } => {
            cache::sync_server_pinned_order_with_mode(conn, &order, unlimited)
        }
        CacheOp::Receipt { peer_id, max_id, at } => cache::log_read_receipt(conn, peer_id, max_id, at),
        CacheOp::LastSeen { peer_id, kind, at } => cache::note_last_seen(conn, peer_id, &kind, at),
        CacheOp::CaptureRevision { peer_id, message_id, new_text, new_entities } => {
            // Read-modify-write INSIDE the batch transaction: the row here
            // already reflects every earlier op of this batch. Only a real
            // text/entities change is an edit worth keeping (the server
            // also re-sends rows for link-preview refreshes and the like).
            // The `?` is deliberate: like every other arm, a read error
            // aborts the batch (the watermark stays put, catch-up replays
            // it) instead of silently dropping the edit from history.
            if let Some((old_text, old_entities, old_date)) =
                cache::revision_snapshot(conn, peer_id, message_id)?
            {
                if old_text != new_text || old_entities != new_entities {
                    let saved_at = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    // Fast path mirroring chats::to_json: the stored form of
                    // "no entities" is literally "[]", no serializer needed.
                    let old_entities_json = if old_entities.is_empty() {
                        "[]".to_owned()
                    } else {
                        serde_json::to_string(&old_entities).unwrap_or_else(|_| "[]".to_owned())
                    };
                    cache::save_revision(
                        conn,
                        peer_id,
                        message_id,
                        &old_text,
                        &old_entities_json,
                        old_date,
                        saved_at,
                    )?;
                }
            }
            Ok(())
        }
    }
}

/// New and edited live messages maintain the dialog's cached preview. The
/// last_id guard makes the operation monotonic: an older edit or delayed new
/// message cannot replace a newer preview, while editing the current last
/// message still refreshes its text/date/outgoing fields.
fn update_dialog_previews(
    conn: &rusqlite::Connection,
    rows: &[MessageRow],
    known: &std::collections::HashSet<(i64, i32)>,
) -> rusqlite::Result<()> {
    let mut newer = conn.prepare_cached(
        "UPDATE dialogs SET last_text = ?2, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                            last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
         WHERE peer_id = ?1 AND last_id < ?5",
    )?;
    let mut edit = conn.prepare_cached(
        "UPDATE dialogs SET last_text = ?2, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                            last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
         WHERE peer_id = ?1 AND last_id <= ?5",
    )?;
    for row in rows {
        let params = rusqlite::params![row.peer_id, row.text, row.date, row.outgoing, row.id, row.sender_id, row.reply_to_id];
        if known.contains(&(row.peer_id, row.id)) {
            edit.execute(params)?;
        } else {
            newer.execute(params)?;
        }
    }
    Ok(())
}

/// If a deletion removed the current preview, select the newest remaining
/// live cached row. Preserved anti-delete/burn rows are not live successors.
/// An empty result is represented by last_id = 0 and an empty preview, the
/// refetch marker used until the next server dialog sync supplies the truth.
pub(crate) fn refresh_deleted_previews(
    conn: &rusqlite::Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut targets = Vec::new();
    match channel_peer_id {
        Some(peer_id) => {
            let last_id = conn
                .prepare_cached("SELECT last_id FROM dialogs WHERE peer_id = ?1")?
                .query_row([peer_id], |row| row.get::<_, i32>(0))
                .optional()?;
            if last_id.is_some_and(|last_id| ids.contains(&last_id)) {
                targets.push(peer_id);
            }
        }
        None => {
            let mut stmt = conn.prepare_cached(
                "SELECT peer_id FROM dialogs WHERE peer_id > ?1 AND last_id = ?2",
            )?;
            let mut seen = std::collections::HashSet::new();
            for id in ids {
                let rows = stmt.query_map(rusqlite::params![cache::CHANNEL_ID_CEILING, id], |row| {
                    row.get::<_, i64>(0)
                })?;
                for row in rows {
                    let peer_id = row?;
                    if seen.insert(peer_id) {
                        targets.push(peer_id);
                    }
                }
            }
        }
    }
    for peer_id in targets {
        let latest = conn
            .prepare_cached(
                "SELECT id, text, kind, file_name, date, outgoing, sender_id, reply_to_id FROM messages
                 WHERE peer_id = ?1 AND deleted = 0
                 ORDER BY id DESC LIMIT 1",
            )?
            .query_row([peer_id], |row| {
                let id: i32 = row.get(0)?;
                let text: String = row.get(1)?;
                let kind: String = row.get(2)?;
                let file_name: String = row.get(3)?;
                let date: i64 = row.get(4)?;
                let outgoing: bool = row.get(5)?;
                let sender_id: Option<i64> = row.get(6)?;
                let reply_to_id: Option<i32> = row.get(7)?;
                Ok((
                    id,
                    crate::actions::fallback_deleted_preview_text(&text, &kind, &file_name),
                    date,
                    outgoing,
                    sender_id,
                    reply_to_id,
                ))
            })
            .optional()?;
        let (last_id, last_text, last_date, last_outgoing, last_sender, last_reply):
            (i32, String, i64, bool, Option<i64>, Option<i32>) =
            latest.unwrap_or((0, String::new(), 0, false, None, None));
        conn.prepare_cached(
            "UPDATE dialogs SET last_text = ?2, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                                last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
             WHERE peer_id = ?1",
        )?
        .execute(rusqlite::params![peer_id, last_text, last_date, last_outgoing, last_id, last_sender, last_reply])?;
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
        let sql = format!("SELECT id, peer_id FROM messages WHERE id IN ({placeholders}) AND peer_id > ?");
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

static IN_FLIGHT_MEDIA_COPIES: OnceLock<Mutex<HashSet<(String, u64, i64, i32)>>> =
    OnceLock::new();

struct MediaCopyInFlightGuard {
    keys: Vec<(String, u64, i64, i32)>,
}

impl Drop for MediaCopyInFlightGuard {
    fn drop(&mut self) {
        if self.keys.is_empty() {
            return;
        }
        if let Some(set) = IN_FLIGHT_MEDIA_COPIES.get() {
            let mut guard = set.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            for key in &self.keys {
                guard.remove(key);
            }
        }
    }
}

fn claim_media_copy_ids(
    slot: &str,
    generation: u64,
    peer_id: i64,
    ids: &[i32],
) -> Option<(Vec<i32>, MediaCopyInFlightGuard)> {
    let set = IN_FLIGHT_MEDIA_COPIES.get_or_init(|| Mutex::new(HashSet::new()));
    let mut guard = set.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut claimed_ids = Vec::new();
    let mut keys = Vec::new();
    for &id in ids {
        let key = (slot.to_owned(), generation, peer_id, id);
        if guard.insert(key.clone()) {
            claimed_ids.push(id);
            keys.push(key);
        }
    }
    if claimed_ids.is_empty() {
        None
    } else {
        Some((claimed_ids, MediaCopyInFlightGuard { keys }))
    }
}

type MediaCopyTaskMap =
    HashMap<String, (u64, HashMap<u64, tauri::async_runtime::JoinHandle<()>>)>;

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
        if let Ok(mut guard) = media_copy_tasks().lock() {
            if let Some((_, tasks)) = guard.get_mut(&self.slot) {
                tasks.remove(&self.task_id);
            }
        }
    }
}

fn current_media_copy_epoch(slot: &str) -> u64 {
    media_copy_tasks()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(slot)
        .map(|(epoch, _)| *epoch)
        .unwrap_or(0)
}

/// Aborts all in-flight anti-delete media-copy tasks for `slot` on logout/forget/adopt
/// so they release their `Db` handle and cannot resurrect erased cache files.
pub(crate) fn cancel_media_copies(slot: &str) {
    let handles: Vec<tauri::async_runtime::JoinHandle<()>> = {
        let mut guard = media_copy_tasks().lock().unwrap_or_else(|p| p.into_inner());
        let entry = guard.entry(slot.to_owned()).or_insert_with(|| (0, HashMap::new()));
        entry.0 = entry.0.wrapping_add(1);
        entry.1.drain().map(|(_, h)| h).collect()
    };
    for handle in handles {
        handle.abort();
    }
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
    pending: Vec<(Option<i64>, Vec<i32>)>,
) {
    let slot_epoch = current_media_copy_epoch(&ui.account);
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
            let Some((claimed_ids, in_flight_guard)) =
                claim_media_copy_ids(&ui.account, generation, target_peer, &target_ids)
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
            let mut guard = media_copy_tasks().lock().unwrap_or_else(|p| p.into_inner());
            let entry = guard
                .entry(slot_key)
                .or_insert_with(|| (slot_epoch, HashMap::new()));
            if entry.0 != slot_epoch {
                continue;
            }
            let handle = crate::tg::spawn_logged("media-copy", async move {
                let _in_flight = in_flight_guard;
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
                        let snap = s.get();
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
                    &claimed_ids,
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
            CacheOp::CaptureRevision {
                peer_id: 7,
                message_id: 1,
                new_text: "v2".into(),
                new_entities: Vec::new(),
            },
            CacheOp::Save(vec![row(1, "v2")]),
        ];
        for op in ops {
            replay(&conn, op).unwrap();
        }
        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 1, "v1 must be captured even though it was saved in this batch");
        assert_eq!(revs[0].text, "v1");

        replay(
            &conn,
            CacheOp::CaptureRevision {
                peer_id: 7,
                message_id: 1,
                new_text: "v3".into(),
                new_entities: Vec::new(),
            },
        )
        .unwrap();
        replay(&conn, CacheOp::Save(vec![row(1, "v3")])).unwrap();
        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 2);
        assert_eq!(revs[0].text, "v2", "the second edit captures v2, newest first");
        assert_eq!(revs[1].text, "v1");

        // A no-op re-send (link-preview refresh) archives nothing.
        replay(
            &conn,
            CacheOp::CaptureRevision {
                peer_id: 7,
                message_id: 1,
                new_text: "v3".into(),
                new_entities: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(cache::load_revisions(&conn, 7, 1).unwrap().len(), 2);
    }

    /// Non-empty entities survive the archive, and a change of ONLY entities
    /// (same text) counts as a real edit: the noise filter looks at both.
    #[test]
    fn revision_capture_archives_non_empty_entities_and_entities_only_edits() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let bold = cache::Entity { kind: "bold".into(), offset: 0, length: 2, target: None };
        let italic = cache::Entity { kind: "italic".into(), offset: 0, length: 2, target: None };

        replay(
            &conn,
            CacheOp::Save(vec![MessageRow { entities: vec![bold.clone()], ..row(1, "v1") }]),
        )
        .unwrap();
        replay(
            &conn,
            CacheOp::CaptureRevision {
                peer_id: 7,
                message_id: 1,
                new_text: "v1".into(),
                new_entities: vec![italic],
            },
        )
        .unwrap();

        let revs = cache::load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revs.len(), 1, "entities-only change is a real edit");
        assert_eq!(revs[0].text, "v1");
        assert_eq!(revs[0].entities, vec![bold], "non-empty entities survive the archive");
    }

    fn poll_payload() -> cache::PollData {
        cache::PollData {
            poll_id: 42,
            question: "Tea or coffee?".into(),
            answers: vec![
                cache::PollAnswer { text: "Tea".into(), option: "AA==".into(), voters: 3, chosen: false, correct: false },
                cache::PollAnswer { text: "Coffee".into(), option: "AQ==".into(), voters: 9, chosen: true, correct: false },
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
            CacheOp::Save(vec![MessageRow { kind: "poll".into(), poll: Some(poll_payload()), ..row(1, "") }]),
        )
        .unwrap();

        let event = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: None,
                msg_id: None,
                poll_id: 42,
                poll: None,
                results: Some(results(vec![voters(vec![0], 5, true)], 14)),
                vote: None,
            },
        )
        .unwrap();
        let [UiEvent::Edited { message }] = event.as_slice() else {
            panic!("a poll update must emit the Edited refresh with the full row");
        };
        assert_eq!(message.id, 1);
        let poll = message.poll.as_ref().expect("the refreshed row carries the poll");
        assert_eq!(poll.total_voters, 14);
        assert_eq!(poll.answers[0].voters, 5);
        assert!(poll.answers[0].chosen);
        assert_eq!(poll.answers[1].voters, 0, "an option absent from a full results list has no votes");
        assert!(!poll.answers[1].chosen);
        // The DB holds the same payload the event carried.
        assert_eq!(cache::get_message(&conn, 7, 1).unwrap().poll, Some(poll.clone()));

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
        let [UiEvent::Edited { message }] = event.as_slice() else { panic!("vote echo refresh") };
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
                results: Some(results(vec![], 0)),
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
            CacheOp::Save(vec![MessageRow { kind: "poll".into(), poll: Some(poll_payload()), ..row(1, "") }]),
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
                poll: Some(tl_poll()),
                results: Some(min_results),
                vote: None,
            },
        )
        .unwrap();
        let [UiEvent::Edited { message }] = event.as_slice() else { panic!("refresh") };
        let poll = message.poll.as_ref().unwrap();
        assert_eq!(poll.answers[0].voters, 5);
        assert_eq!(poll.answers[1].voters, 9, "a MIN push must not zero the unlisted option");
        assert_eq!(poll.total_voters, 14);
    }

    fn edited_messages(events: impl IntoIterator<Item = UiEvent>) -> Vec<MessageRow> {
        events
            .into_iter()
            .map(|event| match event {
                UiEvent::Edited { message } => message,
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
            CacheOp::Save(vec![MessageRow { kind: "poll".into(), poll: Some(payload), ..row(1, "") }]),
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
        assert_eq!(poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(), [4, 10]);
        assert_eq!(poll.total_voters, 13, "one voter selecting two options is still one voter");

        let events = replay(&conn, vote(vec![vec![1]])).unwrap();
        let refreshed = edited_messages(events);
        let poll = refreshed[0].poll.as_ref().unwrap();
        assert_eq!(poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(), [3, 10]);
        assert_eq!(poll.total_voters, 13, "dropping one of two choices keeps the voter");

        let events = replay(&conn, vote(vec![])).unwrap();
        let refreshed = edited_messages(events);
        let poll = refreshed[0].poll.as_ref().unwrap();
        assert_eq!(poll.answers.iter().map(|a| a.voters).collect::<Vec<_>>(), [3, 9]);
        assert_eq!(poll.total_voters, 12, "only the any-chosen transition removes the voter");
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
        replay(&conn, CacheOp::Save(vec![poll_row(7, 1), poll_row(7, 2), poll_row(8, 1)])).unwrap();

        let events = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: None,
                poll_id: 42,
                poll: None,
                results: Some(results(vec![voters(vec![0], 5, true)], 14)),
                vote: None,
            },
        )
        .unwrap();
        let refreshed = edited_messages(events);
        assert_eq!(refreshed.iter().map(|m| (m.peer_id, m.id)).collect::<Vec<_>>(), [(7, 1), (7, 2)]);
        for id in [1, 2] {
            assert_eq!(cache::get_message(&conn, 7, id).unwrap().poll.unwrap().total_voters, 14);
        }
        assert_eq!(cache::get_message(&conn, 8, 1).unwrap().poll.unwrap().total_voters, 12);

        let events = replay(
            &conn,
            CacheOp::PollUpdate {
                peer_id: Some(7),
                msg_id: Some(2),
                poll_id: 42,
                poll: None,
                results: Some(results(vec![voters(vec![0], 6, true)], 20)),
                vote: None,
            },
        )
        .unwrap();
        let refreshed = edited_messages(events);
        assert_eq!(refreshed.iter().map(|m| (m.peer_id, m.id)).collect::<Vec<_>>(), [(7, 2)]);
        assert_eq!(cache::get_message(&conn, 7, 1).unwrap().poll.unwrap().total_voters, 14);
        assert_eq!(cache::get_message(&conn, 7, 2).unwrap().poll.unwrap().total_voters, 20);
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
    fn live_message_ops_keep_the_dialog_preview_monotonic() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 2)], false).unwrap();
        replay(&conn, CacheOp::Save(vec![row(1, "one"), row(2, "two")])).unwrap();
        assert_eq!(preview(&conn, 7), ("cached".into(), 100, false, 2));

        replay(&conn, CacheOp::Save(vec![MessageRow { text: "two edited".into(), ..row(2, "two") }])).unwrap();
        assert_eq!(preview(&conn, 7).0, "two edited", "editing the preview message refreshes its text");
        replay(&conn, CacheOp::Save(vec![MessageRow { text: "late old edit".into(), ..row(1, "one") }])).unwrap();
        assert_eq!(preview(&conn, 7).0, "two edited", "an older edit cannot move the preview backwards");

        replay(&conn, CacheOp::Save(vec![MessageRow { outgoing: true, ..row(3, "three") }])).unwrap();
        assert_eq!(preview(&conn, 7), ("three".into(), 1003, true, 3));
        replay(&conn, CacheOp::MarkDeleted { peer_id: Some(7), ids: vec![3] }).unwrap();
        assert_eq!(preview(&conn, 7), ("two edited".into(), 1002, false, 2));
        replay(&conn, CacheOp::Delete { peer_id: Some(7), ids: vec![2, 1] }).unwrap();
        assert_eq!(preview(&conn, 7), (String::new(), 0, false, 0), "no cached successor means refetch");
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
            sent.send(body.deserialize::<serde_json::Value>().unwrap()).unwrap();
            Ok(())
        }));
        let settings = Settings::new(std::env::temp_dir());
        let channel_read = tl::enums::Update::ReadChannelOutbox(tl::types::UpdateReadChannelOutbox {
            channel_id: 17,
            max_id: 6,
        });
        apply_raw_updates(&db, &ui, &settings, 42, vec![raw_read_outbox(5), channel_read]);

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
                    seen.lock().unwrap().extend(serde_json::from_str::<Vec<serde_json::Value>>(&json).unwrap());
                }
                Ok(())
            })
        };
        let ui = UiSink::with_account("test", "Test");
        ui.attach(channel);
        let settings = Settings::new(std::env::temp_dir().join(format!("project_alpha-update-test-{}", std::process::id())));

        let _ = apply_raw_updates(
            &db,
            &ui,
            &settings,
            7,
            vec![raw_read_outbox(1), raw_read_outbox(2)],
        );

        assert!(seen.lock().unwrap().is_empty(), "a rolled-back batch emits no UI events");
        let conn = db.lock().unwrap();
        let read_outbox: i32 = conn
            .query_row("SELECT read_outbox FROM dialogs WHERE peer_id = 7", [], |row| row.get(0))
            .unwrap();
        assert_eq!(read_outbox, 0, "the first operation rolls back with the failing second one");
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
    fn catch_up_notifications_skip_stale_messages() {
        let now = 1_700_000_000i64;
        let peer = PeerSummary { kind: "user".into(), title: "Ann".into(), photo_id: None };
        let msg = |id: i32, date: i64| UiEvent::Message {
            message: MessageRow { date, ..row(id, "hi") },
            peer: peer.clone(),
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
        };
        let events = vec![
            msg(1, now - 120),                      // stale catch-up: skip
            msg(2, now - 5),                        // live fresh: ring
            msg(3, now - NOTIFY_MAX_AGE_SECS),      // boundary: ring
            msg(4, now - NOTIFY_MAX_AGE_SECS - 1),  // just over: skip
            msg(5, now + 10),                       // clock skew ahead: ring
            UiEvent::Connection { online: true },   // not a message: ignored
        ];
        let ids: Vec<i32> = fresh_message_notifications(&events, now)
            .iter()
            .map(|(message, _, _)| message.id)
            .collect();
        assert_eq!(ids, vec![2, 3, 5], "only fresh messages ring; stale catch-up is skipped");
    }

    #[test]
    fn notification_text_sanitizes_oversized_bidi_and_zalgo_floods() {
        let dirty = format!("User\u{202E} 𒐫𒐫 𒐫𒐫﷽ﷺ A{}\u{E0041}B\u{2800}\u{2800}!", "\u{0301}".repeat(20));
        assert_eq!(super::sanitize_notification_text(&dirty), "User □□ □□□ A\u{0301}\u{0301}B !");
        assert_eq!(
            super::sanitize_notification_text("Привет 👨‍👩‍👧‍👦 ёжик ❤️"),
            "Привет 👨‍👩‍👧‍👦 ёжик ❤️"
        );
    }

    #[test]
    fn message_freshness_boundary_and_clock_skew() {
        let now = 1_700_000_000i64;
        assert!(message_is_fresh(now, now), "a just-arrived message is fresh");
        assert!(message_is_fresh(now - NOTIFY_MAX_AGE_SECS, now), "the 60s boundary still rings");
        assert!(!message_is_fresh(now - NOTIFY_MAX_AGE_SECS - 1, now), "older than 60s is stale");
        assert!(message_is_fresh(now + 30, now), "a future date (clock skew) counts as fresh");
    }

    #[test]
    fn update_watermark_maps_the_committed_message_box_state() {
        let common = State { date: 10, seq: 20, message_box: Some(MessageBox::Common { pts: 30 }) };
        match update_watermark(&common) {
            Some(UpdateState::Primary { pts, date, seq }) => {
                assert_eq!((pts, date, seq), (30, 10, 20));
            }
            _ => panic!("expected Primary watermark"),
        }

        let secondary = State { date: 1, seq: 2, message_box: Some(MessageBox::Secondary { qts: 7 }) };
        assert!(matches!(update_watermark(&secondary), Some(UpdateState::Secondary { qts: 7 })));

        let channel = State {
            date: 3,
            seq: 4,
            message_box: Some(MessageBox::Channel { channel_id: 99, pts: 5 }),
        };
        assert!(matches!(update_watermark(&channel), Some(UpdateState::Channel { id: 99, pts: 5 })));

        let typing = State { date: 8, seq: 9, message_box: None };
        assert!(update_watermark(&typing).is_none(), "no message-box advance must not persist a watermark");
    }

    #[test]
    fn mixed_batch_watermark_keeps_every_box() {
        // F-1: a batch touching private + channel + secondary state must
        // persist all of them, not just the last update's box.
        let mut watermark = BatchWatermark::default();
        watermark.observe(&State { date: 1, seq: 2, message_box: Some(MessageBox::Common { pts: 10 }) });
        watermark.observe(&State { date: 3, seq: 4, message_box: Some(MessageBox::Channel { channel_id: 99, pts: 5 }) });
        watermark.observe(&State { date: 5, seq: 6, message_box: Some(MessageBox::Secondary { qts: 7 }) });
        watermark.observe(&State { date: 7, seq: 8, message_box: None });
        let states = watermark.into_states();
        assert!(states.iter().any(|s| matches!(s, UpdateState::Primary { pts: 10, .. })));
        assert!(states.iter().any(|s| matches!(s, UpdateState::Secondary { qts: 7 })));
        assert!(states.iter().any(|s| matches!(s, UpdateState::Channel { id: 99, pts: 5 })));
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
            UpdateState::Primary { pts: 30, date: 10, seq: 20 },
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
            .query_row("SELECT pts FROM channel_state WHERE peer_id = 99", [], |r| r.get(0))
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
            write_update_state_in_tx(&tx, &UpdateState::Primary { pts: 1, date: 1, seq: 1 })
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
            CacheOp::ReadOutbox { peer_id: 7, max_id: 1 },
            CacheOp::Receipt { peer_id: 7, max_id: 1, at: 10 },
            CacheOp::ReadOutbox { peer_id: 7, max_id: 2 },
            CacheOp::Receipt { peer_id: 7, max_id: 2, at: 11 },
        ]);
        let states = vec![UpdateState::Primary { pts: 99, date: 99, seq: 99 }];
        let mut events = Vec::new();
        assert!(!commit_batch(&mut conn, ops, &states, &mut events));
        let read_outbox: i32 = conn
            .query_row("SELECT read_outbox FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
            .unwrap();
        // The two pushes coalesce into ONE ReadOutbox carrying MAX=2; this
        // asserts that the single coalesced op rolled back as well.
        assert_eq!(read_outbox, 0, "the coalesced ReadOutbox (MAX=2) rolls back too");
        assert_eq!(cache::read_receipts(&conn, 7, 10).unwrap().len(), 0);
        let pts: i64 = conn.query_row("SELECT pts FROM update_state", [], |r| r.get(0)).unwrap();
        assert_eq!(pts, 1, "the watermark rolls back to the last durable value, not 99");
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
            write_update_state_in_tx(&tx, &UpdateState::Primary { pts: 1, date: 1, seq: 1 })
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
            CacheOp::ReadOutbox { peer_id: 7, max_id: 5 },
            CacheOp::BumpUnread { peer_id: 7, delta: 3, msg_ids: vec![] },
        ];
        let states = vec![UpdateState::Primary { pts: 99, date: 99, seq: 99 }];
        let mut events = Vec::new();
        assert!(!commit_batch(&mut conn, ops, &states, &mut events));
        let (read_outbox, unread): (i32, i32) = conn
            .query_row("SELECT read_outbox, unread FROM dialogs WHERE peer_id = 7", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(read_outbox, 0, "the replayed ReadOutbox rolls back with the watermark");
        assert_eq!(unread, 0, "the replayed BumpUnread rolls back with the watermark");
        let pts: i64 = conn.query_row("SELECT pts FROM update_state", [], |row| row.get(0)).unwrap();
        assert_eq!(pts, 1, "the rejected watermark write leaves the durable pts untouched");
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
                UiEvent::Typing { peer_id, user_id, action, .. } => Some((*peer_id, *user_id, *action)),
                _ => None,
            })
            .collect();
        assert_eq!(typings, vec![(9, 100, "typing"), (7, 7, "cancel"), (9, 200, "voice")]);
        assert!(matches!(events.last(), Some(UiEvent::Connection { online: true })));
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
            CacheOp::MarkDeleted { peer_id: Some(7), ids: vec![1] },
            CacheOp::Save(vec![MessageRow { text: "v2".into(), ..row(1, "v1") }]),
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 3, "the two disjoint new Saves merge; the mark keeps its place");
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 2));
        assert!(matches!(&merged[1], CacheOp::MarkDeleted { .. }));
        assert!(matches!(&merged[2], CacheOp::Save(rows) if rows.len() == 1));
        let tx = conn.transaction().unwrap();
        for op in merged {
            replay(&tx, op).unwrap();
        }
        tx.commit().unwrap();
        let one = cache::get_message(&conn, 7, 1).unwrap();
        assert!(one.deleted, "the deleted row stays flagged despite the later Save");
        assert_eq!(one.text, "v2", "the later edit's text still lands");
        assert!(!cache::get_message(&conn, 7, 2).unwrap().deleted);
    }

    /// An edit series is separated by CaptureRevision ops, so coalescing never
    /// merges it — every intermediate version is still captured in order.
    #[test]
    fn coalescing_never_merges_an_edit_series_across_capture_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let ops = vec![
            CacheOp::Save(vec![row(1, "v1")]),
            CacheOp::CaptureRevision { peer_id: 7, message_id: 1, new_text: "v2".into(), new_entities: Vec::new() },
            CacheOp::Save(vec![row(1, "v2")]),
            CacheOp::CaptureRevision { peer_id: 7, message_id: 1, new_text: "v3".into(), new_entities: Vec::new() },
            CacheOp::Save(vec![row(1, "v3")]),
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 5, "an edit series is never coalesced");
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

    /// ReadInbox keeps the last absolute count; ReadOutbox keeps the MAX even
    /// when pushes arrive out of order; the bumps around a dropped ReadInbox
    /// merge — and the final state matches replaying every op in order.
    #[test]
    fn read_dedup_keeps_the_last_inbox_and_the_max_outbox() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog(7, 0)], false).unwrap();
        let ops = vec![
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![] },
            CacheOp::ReadInbox { peer_id: 7, still_unread: 5, max_id: 0 },
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![] },
            CacheOp::ReadInbox { peer_id: 7, still_unread: 2, max_id: 0 },
            CacheOp::ReadOutbox { peer_id: 7, max_id: 9 },
            CacheOp::ReadOutbox { peer_id: 7, max_id: 4 },
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 3);
        assert!(matches!(&merged[0], CacheOp::BumpUnread { delta: 2, .. }));
        assert!(matches!(&merged[1], CacheOp::ReadInbox { still_unread: 2, .. }));
        assert!(matches!(&merged[2], CacheOp::ReadOutbox { max_id: 9, .. }));
        let tx = conn.transaction().unwrap();
        for op in merged {
            replay(&tx, op).unwrap();
        }
        tx.commit().unwrap();
        let unread: i32 = conn
            .query_row("SELECT unread FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(unread, 2);
        let read_outbox: i32 = conn
            .query_row("SELECT read_outbox FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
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
        assert_eq!(merged.len(), 2, "A+B merge; C overlaps A's key set and stays separate");
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 2));
        assert!(matches!(&merged[1], CacheOp::Save(rows) if rows.len() == 1));
    }

    #[test]
    fn alternating_save_and_bump_unread_coalesce() {
        let ops = vec![
            CacheOp::Save(vec![row(1, "m1")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![] },
            CacheOp::Save(vec![row(2, "m2")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![] },
            CacheOp::Save(vec![MessageRow { peer_id: 8, ..row(3, "m3") }]),
            CacheOp::BumpUnread { peer_id: 8, delta: 1, msg_ids: vec![] },
            CacheOp::Save(vec![row(4, "m4")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![] },
        ];
        let merged = coalesce_ops(ops);
        assert_eq!(merged.len(), 3);
        assert!(matches!(&merged[0], CacheOp::Save(rows) if rows.len() == 4));
        assert!(matches!(&merged[1], CacheOp::BumpUnread { peer_id: 7, delta: 3, .. }));
        assert!(matches!(&merged[2], CacheOp::BumpUnread { peer_id: 8, delta: 1, .. }));
    }

    #[test]
    fn media_copy_dedup_releases_on_drop_and_panic() {
        let slot = "dedup-test-slot";
        // Claim [10, 11, 10] -> deduplicates within batch to [10, 11].
        let (claimed, guard) = super::claim_media_copy_ids(slot, 1, 777, &[10, 11, 10]).unwrap();
        assert_eq!(claimed, vec![10, 11]);

        // Overlapping claim on the same (slot, gen, peer) filters out in-flight ids.
        let (claimed2, guard2) = super::claim_media_copy_ids(slot, 1, 777, &[10, 12]).unwrap();
        assert_eq!(claimed2, vec![12]);
        assert!(super::claim_media_copy_ids(slot, 1, 777, &[10, 11, 12]).is_none());

        // Different generation or slot is independent.
        let (claimed_other_gen, guard_other) =
            super::claim_media_copy_ids(slot, 2, 777, &[10]).unwrap();
        assert_eq!(claimed_other_gen, vec![10]);

        drop(guard);
        drop(guard2);
        drop(guard_other);

        // Keys are released even if a task panics while holding the guard.
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let (_claimed, _panic_guard) =
                super::claim_media_copy_ids(slot, 1, 777, &[10, 11]).unwrap();
            panic!("simulated task panic");
        }));
        assert!(res.is_err());

        let (reclaimed, _guard3) =
            super::claim_media_copy_ids(slot, 1, 777, &[10, 11]).unwrap();
        assert_eq!(reclaimed, vec![10, 11]);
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
            message: row(11, "ghost deleted"),
            peer: PeerSummary { kind: "user".into(), title: "Ann".into(), photo_id: None },
            topic_id: None,
            hidden_by_block_list: None,
            silent: None,
        }];
        let ops = vec![
            CacheOp::Save(vec![row(11, "ghost deleted")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![11] },
        ];
        assert!(commit_batch(&mut conn, ops, &[], &mut events));
        assert!(events.is_empty(), "rejected tombstoned row must drop its UI event");
        let d = &cache::load_dialogs(&conn).unwrap()[0];
        assert_eq!(d.last_id, 10, "rejected row must not move dialog preview");
        assert_eq!(d.unread, 0, "rejected row must not bump unread");

        // #027: ReadHistoryInbox(max_id=50, still_unread=0) before replayed already-read msg 40
        let ops2 = vec![
            CacheOp::ReadInbox { peer_id: 7, still_unread: 0, max_id: 50 },
            CacheOp::Save(vec![row(40, "already read")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![40] },
        ];
        let mut ev2 = Vec::new();
        assert!(commit_batch(&mut conn, ops2, &[], &mut ev2));
        assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 0);

        // Newer message above read_inbox_max_id (51 > 50) DOES bump unread
        let ops3 = vec![
            CacheOp::Save(vec![row(51, "truly unread")]),
            CacheOp::BumpUnread { peer_id: 7, delta: 1, msg_ids: vec![51] },
        ];
        assert!(commit_batch(&mut conn, ops3, &[], &mut ev2));
        assert_eq!(cache::load_dialogs(&conn).unwrap()[0].unread, 1);

        // #029: first message of a brand-new conversation creates a dialog row in the same tx
        let new_row = MessageRow { peer_id: 99, id: 1, text: "hello new".into(), ..row(1, "hello new") };
        let ops4 = vec![
            CacheOp::EnsureDialog {
                peer_id: 99,
                peer: PeerSummary { kind: "user".into(), title: "New User".into(), photo_id: None },
                row: Box::new(new_row.clone()),
            },
            CacheOp::Save(vec![new_row]),
            CacheOp::BumpUnread { peer_id: 99, delta: 1, msg_ids: vec![1] },
        ];
        assert!(commit_batch(&mut conn, ops4, &[], &mut ev2));
        let all_dialogs = cache::load_dialogs(&conn).unwrap();
        let created = all_dialogs.iter().find(|d| d.id == 99).expect("new dialog row created");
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
        assert!(closed.is_none(), "aborted SenderPool must not leak resync_task keeping updates open");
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
        let peer = PeerSummary { kind: "channel".into(), title: "News".into(), photo_id: None };
        let events = vec![
            UiEvent::Message {
                message: MessageRow { date: now - 2, ..row(1, "quiet") },
                peer: peer.clone(),
                topic_id: Some(12),
                hidden_by_block_list: None,
                silent: Some(true),
            },
            UiEvent::Message {
                message: MessageRow { date: now - 2, ..row(2, "loud") },
                peer,
                topic_id: Some(13),
                hidden_by_block_list: None,
                silent: None,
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
        refresh_deleted_previews(&conn, Some(peer_id), &[2]).unwrap();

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
            let mut guard = media_copy_tasks().lock().unwrap_or_else(|p| p.into_inner());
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
                .unwrap_or_else(|p| p.into_inner())
                .get(&slot)
                .is_some_and(|(_, tasks)| tasks.contains_key(&task_id));
            if !present {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        {
            let guard = media_copy_tasks().lock().unwrap_or_else(|p| p.into_inner());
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
                message: newer.clone(),
                peer,
                topic_id: None,
                hidden_by_block_list: None,
                silent: None,
            },
            UiEvent::Edited {
                message: stale.clone(),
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
}
